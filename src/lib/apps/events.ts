// Eventos do aviso ao app: o id estável e o registro do aviso na fila. Módulo leve de propósito: a máquina de estados
// (`orders/state.ts`) o importa e ela entra no bundle do serviço de cartão, que não leva o envio (`apps/webhook.ts`).
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { alertSeller } from "@/lib/alerts";
import { sha256 } from "@/lib/crypto";
import type { Tx } from "@/lib/db/client";
import { appCheckoutSession, appSubscription, appWebhookDelivery, integration, job, offer, orders, payment, storeAlert } from "@/lib/db/schema";
import { log } from "@/lib/log";
import { addCycle, isCycle, type Cycle } from "./cycle";
import { enqueue } from "@/lib/jobs";

export type AppPaymentEventType =
  | "pagamento.confirmado"
  | "pagamento.reembolsado"
  | "pagamento.reembolso_parcial"
  | "pagamento.contestado"
  | "pagamento.restabelecido";
export type AppSubscriptionEventType = "assinatura.criada" | "assinatura.atrasada" | "assinatura.cancelada" | "assinatura.alterada";
export type AppEventType = AppPaymentEventType | AppSubscriptionEventType | "ping";
export type SubscriptionCancelReason = "comprador" | "app" | "vendedor" | "inadimplencia";

/** Espera (s) antes de cada nova tentativa do aviso; esgotada a lista, o aviso vira `failed`. */
export const APP_WEBHOOK_BACKOFF_SECONDS = [60, 300, 1800, 7200, 21600, 86400] as const;
/** A primeira tentativa mais uma por espera da lista. */
export const APP_WEBHOOK_MAX_ATTEMPTS = APP_WEBHOOK_BACKOFF_SECONDS.length + 1;

/**
 * Id do evento: estável por (pedido, tipo, ocorrência), então o mesmo aviso reenviado (nova tentativa, job repetido,
 * "Reenviar") chega ao app com o mesmo id e ele deduplica. `seq` = quantas vezes aquele tipo já saiu para o pedido.
 */
export function appEventId(orderId: string, type: AppEventType, seq: number): string {
  return `evt_${sha256(`${orderId}:${type}:${seq}`).slice(0, 32)}`;
}

/** Id dos avisos `assinatura.*`: estável por (assinatura, tipo, ocorrência), como o dos avisos de pedido. */
export function appSubscriptionEventId(subscriptionId: string, type: AppSubscriptionEventType, seq: number): string {
  return `evt_${sha256(`sub:${subscriptionId}:${type}:${seq}`).slice(0, 32)}`;
}

const CONFIRMED = "pagamento.confirmado" as const;

/**
 * Uma liberação por sessão de pagamento: dois pedidos da mesma sessão podem ser pagos (Pix pendente e cartão, duas
 * abas), mas só um libera no app. Sob `FOR UPDATE` da sessão, o primeiro pedido que gera aviso é gravado em
 * `released_order_id`; outro pedido da mesma sessão é `duplicate` e nunca avisa o app (nem confirmação, nem reembolso,
 * contestação, restabelecimento ou estorno parcial): reembolsá-lo não mexe na compra válida. Pedido sem sessão: `ok`.
 */
async function releaseOf(tx: Tx, storeId: string, orderId: string): Promise<"ok" | "duplicate"> {
  const [o] = await tx.select({ sessionId: orders.appSessionId }).from(orders).where(eq(orders.id, orderId));
  if (!o?.sessionId) return "ok";
  const [session] = await tx
    .select({ released: appCheckoutSession.releasedOrderId })
    .from(appCheckoutSession)
    .where(and(eq(appCheckoutSession.storeId, storeId), eq(appCheckoutSession.id, o.sessionId)))
    .for("update");
  if (!session) return "ok";
  if (session.released === null) {
    await tx
      .update(appCheckoutSession)
      .set({ releasedOrderId: orderId })
      .where(and(eq(appCheckoutSession.storeId, storeId), eq(appCheckoutSession.id, o.sessionId)));
    return "ok";
  }
  return session.released === orderId ? "ok" : "duplicate";
}

/** Pagamento duplicado de uma sessão: um alerta por pedido, pedindo o reembolso (o app não é avisado). */
async function alertDuplicate(tx: Tx, storeId: string, orderId: string): Promise<void> {
  const [seen] = await tx
    .select({ id: storeAlert.id })
    .from(storeAlert)
    .where(and(eq(storeAlert.storeId, storeId), eq(storeAlert.orderId, orderId), eq(storeAlert.kind, "pagamento_duplicado_app")))
    .limit(1);
  if (!seen) await alertSeller(tx, storeId, "pagamento_duplicado_app", { orderId });
}

/**
 * Registra o aviso (`app_webhook_delivery`, `pending`) e enfileira o `notify_app` na transação `tx`: os dois existem
 * ou nenhum. Quem chama já segura a linha do pedido (o UPDATE do estado ou um `FOR UPDATE`), então a contagem da
 * ocorrência e da sequência não corre. Devolve se criou.
 *
 * Ordem dentro do pedido (`sequence`, que vai no corpo como `dados.sequencia`): o `pagamento.confirmado` é sempre o 1
 * e a ocorrência 0 (repetir a chamada não cria outro); os demais continuam do maior já gravado. Todo aviso que não é
 * a confirmação GARANTE antes a confirmação: no cartão ela nasce no worker (`enqueueAppPaid`), e um reembolso que
 * chegue antes dele não pode sair sem ela. Nos demais tipos, um id repetido seria um aviso perdido: a transação falha
 * (quem chamou tenta de novo) em vez de pular.
 *
 * `pagamento.reembolso_parcial`: `refundedCents` é a soma devolvida até agora, gravada na linha (o envio e as
 * retentativas mandam esse valor, não o do momento do envio). Só há ocorrência nova quando a soma AUMENTA: o mesmo
 * valor de novo, ou um valor menor vindo de uma reconsulta fora de ordem, não gera aviso.
 *
 * Pedido duplicado de uma sessão (ver `releaseOf`): nenhum aviso; na confirmação, o alerta `pagamento_duplicado_app`.
 */
export async function enqueueAppNotice(
  tx: Tx,
  storeId: string,
  orderId: string,
  type: AppPaymentEventType,
  opts: { refundedCents?: number } = {},
): Promise<boolean> {
  if ((await releaseOf(tx, storeId, orderId)) === "duplicate") {
    if (type === CONFIRMED) {
      await alertDuplicate(tx, storeId, orderId);
      // Pagamento em dobro com renovação automática: a assinatura dele nunca vale (seria cobrada todo ciclo).
      await dropDuplicateSubscription(tx, storeId, orderId);
    }
    return false;
  }
  const insert = async (eventType: AppPaymentEventType, occurrence: number, sequence: number, refundedCents: number | null, idempotent: boolean) => {
    const q = tx.insert(appWebhookDelivery).values({
      storeId,
      eventId: appEventId(orderId, eventType, occurrence),
      eventType,
      orderId,
      status: "pending",
      sequence,
      refundedCents,
    });
    const [created] = await (idempotent ? q.onConflictDoNothing() : q).returning({ id: appWebhookDelivery.id });
    if (!created) return false;
    await enqueue(tx, { storeId, type: "notify_app", payload: { deliveryId: created.id } });
    return true;
  };
  const confirmed = await insert(CONFIRMED, 0, 1, null, true);
  // A confirmação do 1º pedido de uma assinatura a ativa (uma vez: só quando a confirmação acabou de nascer).
  if (confirmed) await activateOnConfirmed(tx, storeId, orderId);
  if (type === CONFIRMED) return confirmed;

  const rows = await tx
    .select({ eventType: appWebhookDelivery.eventType, sequence: appWebhookDelivery.sequence, refundedCents: appWebhookDelivery.refundedCents })
    .from(appWebhookDelivery)
    .where(eq(appWebhookDelivery.orderId, orderId));
  const same = rows.filter((r) => r.eventType === type);
  let refundedCents: number | null = null;
  if (type === "pagamento.reembolso_parcial") {
    const cents = opts.refundedCents;
    if (cents === undefined || !Number.isInteger(cents) || cents <= 0) throw new Error("reembolso parcial sem o valor devolvido");
    if (cents <= Math.max(0, ...same.map((r) => r.refundedCents ?? 0))) return false;
    refundedCents = cents;
  }
  const sequence = Math.max(1, ...rows.map((r) => r.sequence ?? 0)) + 1;
  return insert(type, same.length, sequence, refundedCents, false);
}

/**
 * O aviso do pedido que "Reenviar aviso ao app" manda (e o que o painel mostra): o NÃO entregue mais antigo (`failed`
 * ou `pending` de menor sequência), porque é ele que o app ainda não tem; com tudo entregue, o último. Sem aviso, nada.
 */
export async function noticeToResend(tx: Tx, orderId: string): Promise<typeof appWebhookDelivery.$inferSelect | undefined> {
  const [open] = await tx
    .select()
    .from(appWebhookDelivery)
    .where(and(eq(appWebhookDelivery.orderId, orderId), inArray(appWebhookDelivery.status, ["failed", "pending"])))
    .orderBy(asc(appWebhookDelivery.sequence))
    .limit(1);
  if (open) return open;
  const [last] = await tx.select().from(appWebhookDelivery).where(eq(appWebhookDelivery.orderId, orderId)).orderBy(desc(appWebhookDelivery.sequence)).limit(1);
  return last;
}

/**
 * Pedido de app que acabou de ser pago. O serviço de cartão roda com o papel `card` do banco, que não grava em
 * `app_webhook_delivery` nem enfileira `notify_app` (o papel não ganha permissão nova): ali sai o `deliver_order`, que
 * ele já pode enfileirar, e o worker do app (papel `app`) o troca pelo aviso (`deliverOrderJob`). Nos demais caminhos
 * (webhook do Asaas, conferência) o aviso nasce aqui, na transação do pagamento.
 */
export async function enqueueAppPaid(tx: Tx, storeId: string, orderId: string): Promise<void> {
  const rows = (await tx.execute(sql`select has_table_privilege(current_user, 'app_webhook_delivery', 'INSERT') as ok`)) as unknown as { ok: boolean }[];
  if (rows[0]?.ok === true) await enqueueAppNotice(tx, storeId, orderId, CONFIRMED);
  else await enqueue(tx, { storeId, type: "deliver_order", payload: { orderId } });
}

// ---- assinaturas ---------------------------------------------------------------------------------------------------

/** `accountKey` atual da conexão Asaas da loja (`null` se não houver ou em conexão antiga). */
export async function currentAsaasAccountKey(tx: Tx, storeId: string): Promise<string | null> {
  const [conn] = await tx
    .select({ config: integration.config })
    .from(integration)
    .where(and(eq(integration.storeId, storeId), eq(integration.kind, "asaas")));
  const key = (conn?.config as { accountKey?: unknown } | undefined)?.accountKey;
  return typeof key === "string" && key ? key : null;
}

/** Enfileira `app_subscription_cancel` para `subscriptionId` se ainda não houver um aberto na fila. */
export async function ensureSubscriptionCancelEnqueued(tx: Tx, storeId: string, subscriptionId: string): Promise<void> {
  const [open] = await tx
    .select({ id: job.id })
    .from(job)
    .where(
      and(
        eq(job.storeId, storeId),
        eq(job.type, "app_subscription_cancel"),
        inArray(job.status, ["queued", "running"]),
        sql`${job.payload}->>'subscriptionId' = ${subscriptionId}`,
      ),
    )
    .limit(1);
  if (!open) await enqueue(tx, { storeId, type: "app_subscription_cancel", payload: { subscriptionId } });
}

/**
 * Registra um aviso `assinatura.*` (sem pedido) e enfileira o `notify_app`, na transação `tx`. A sequência é por
 * assinatura (trava a linha dela). `nextChargeAt`, `reason`, `offerId` e `cycle` ficam fixados na linha (as
 * retentativas mandam os mesmos, sem reconstruir a partir da oferta atual da assinatura).
 */
export async function enqueueSubscriptionNotice(
  tx: Tx,
  storeId: string,
  subscriptionId: string,
  type: AppSubscriptionEventType,
  opts: { reason?: SubscriptionCancelReason; nextChargeAt?: Date | null; change?: { offerId: string; cycle?: Cycle; effectiveAt: Date } } = {},
): Promise<boolean> {
  const [sub] = await tx
    .select({
      id: appSubscription.id,
      offerId: appSubscription.offerId,
      cycle: appSubscription.cycle,
      valueCents: appSubscription.valueCents,
      customValueCents: appSubscription.customValueCents,
    })
    .from(appSubscription)
    .where(eq(appSubscription.id, subscriptionId))
    .for("update");
  if (!sub) return false;
  const rows = await tx
    .select({ eventType: appWebhookDelivery.eventType, sequence: appWebhookDelivery.sequence })
    .from(appWebhookDelivery)
    .where(eq(appWebhookDelivery.subscriptionId, subscriptionId));
  // `criada` e `cancelada` só uma vez por assinatura.
  if ((type === "assinatura.criada" || type === "assinatura.cancelada") && rows.some((r) => r.eventType === type)) return false;
  const occurrence = rows.filter((r) => r.eventType === type).length;
  const sequence = Math.max(0, ...rows.map((r) => r.sequence ?? 0)) + 1;
  let snapshotOfferId = sub.offerId;
  let snapshotCycle = sub.cycle;
  // O valor das cobranças no momento do aviso: o da assinatura; numa troca para outra oferta ainda não aplicada (downgrade
  // agendado), o preço da oferta nova, que vale a partir de `a_partir_de`.
  let snapshotValue = sub.valueCents;
  let snapshotCustom = sub.customValueCents !== null;
  if (type === "assinatura.alterada") {
    snapshotOfferId = opts.change!.offerId;
    const [o] = await tx.select({ cycle: offer.cycle, priceCents: offer.priceCents }).from(offer).where(eq(offer.id, snapshotOfferId));
    if (opts.change!.cycle) {
      snapshotCycle = opts.change!.cycle;
    } else if (o?.cycle && isCycle(o.cycle)) snapshotCycle = o.cycle;
    if (snapshotOfferId !== sub.offerId && o) {
      snapshotValue = o.priceCents;
      snapshotCustom = false;
    }
  }
  const [created] = await tx
    .insert(appWebhookDelivery)
    .values({
      storeId,
      eventId: appSubscriptionEventId(subscriptionId, type, occurrence),
      eventType: type,
      subscriptionId,
      status: "pending",
      sequence,
      reason: type === "assinatura.cancelada" ? (opts.reason ?? "vendedor") : null,
      nextChargeAt: type === "assinatura.cancelada" ? null : (opts.nextChargeAt ?? null),
      offerId: snapshotOfferId,
      cycle: snapshotCycle,
      effectiveAt: type === "assinatura.alterada" ? opts.change!.effectiveAt : null,
      valueCents: snapshotValue,
      customValue: snapshotCustom,
    })
    .returning({ id: appWebhookDelivery.id });
  await enqueue(tx, { storeId, type: "notify_app", payload: { deliveryId: created!.id } });
  return true;
}

/** Id da assinatura do Asaas gravado pelo `card` na cobrança aprovada do pedido (`payment.raw.subscription`). */
async function asaasSubscriptionOf(tx: Tx, orderId: string): Promise<string | null> {
  const rows = await tx.select({ raw: payment.raw }).from(payment).where(and(eq(payment.orderId, orderId), eq(payment.provider, "asaas")));
  for (const r of rows) {
    const id = (r.raw as { subscription?: unknown } | null)?.subscription;
    if (typeof id === "string" && id) return id;
  }
  return null;
}

const cycleOrderTime = (o: { cycleDueAt: Date | null; createdAt: Date }) => (o.cycleDueAt ?? o.createdAt).getTime();

/**
 * O 1º pedido de uma assinatura acabou de ser confirmado. Cartão: a assinatura do Asaas já existe (o `card` a criou e
 * gravou o id na cobrança): vira `active`, com a próxima cobrança um ciclo depois do pagamento, e sai
 * `assinatura.criada`. Pix: o job `app_subscription_start` cria a assinatura PIX no Asaas (HTTP, fora daqui) e faz o
 * mesmo. Assinatura já cancelada (antes ou durante a 1ª cobrança): vincula o id remoto e agenda o cancelamento lá.
 */
async function activateOnConfirmed(tx: Tx, storeId: string, orderId: string): Promise<void> {
  const [o] = await tx
    .select({
      subscriptionId: orders.appSubscriptionId,
      renewal: orders.renewal,
      paidAt: orders.paidAt,
      createdAt: orders.createdAt,
      cycleDueAt: orders.cycleDueAt,
      upgradeOf: orders.upgradeSubscriptionId,
      offerId: orders.offerId,
    })
    .from(orders)
    .where(eq(orders.id, orderId));
  // Upgrade de quem tem renovação automática: versiona e agenda a troca na assinatura do Asaas (HTTP no job).
  if (o?.upgradeOf) {
    const [upSub] = await tx.select().from(appSubscription).where(eq(appSubscription.id, o.upgradeOf)).for("update");
    if (upSub && upSub.status !== "cancelled" && upSub.status !== "pending") {
      const nextVersion = upSub.changeVersion + 1;
      await tx.update(appSubscription).set({ changeVersion: nextVersion }).where(eq(appSubscription.id, upSub.id));
      await enqueue(tx, {
        storeId,
        type: "app_subscription_change",
        payload: { subscriptionId: upSub.id, offerId: o.offerId, orderId, mode: "upgrade", changeVersion: nextVersion },
      });
    }
    return;
  }
  if (!o?.subscriptionId) return;
  const [sub] = await tx.select().from(appSubscription).where(eq(appSubscription.id, o.subscriptionId)).for("update");
  if (o.renewal) {
    if (!sub || !isCycle(sub.cycle)) return;
    if (sub.status === "pending") {
      // 1ª cobrança nunca confirmou, mas entrou pagamento efetivo de uma cobrança da assinatura: ativa e anuncia.
      const asaasId = sub.asaasSubscriptionId ?? (await asaasSubscriptionOf(tx, orderId));
      const accountKey = sub.asaasAccountKey ?? (asaasId ? await currentAsaasAccountKey(tx, storeId) : null);
      const nextDueAt = addCycle(o.cycleDueAt ?? o.paidAt ?? new Date(), sub.cycle);
      await tx
        .update(appSubscription)
        .set({
          status: "active",
          ...(asaasId && !sub.asaasSubscriptionId ? { asaasSubscriptionId: asaasId } : {}),
          ...(accountKey && !sub.asaasAccountKey ? { asaasAccountKey: accountKey } : {}),
          nextDueAt,
        })
        .where(eq(appSubscription.id, sub.id));
      await enqueueSubscriptionNotice(tx, storeId, sub.id, "assinatura.criada", { nextChargeAt: nextDueAt });
      return;
    }
    if (sub.status === "cancelled") {
      if (sub.asaasSubscriptionId && sub.asaasCancelledAt === null) await ensureSubscriptionCancelEnqueued(tx, storeId, sub.id);
      return;
    }
    // Pagar um ciclo antigo não marca `active` se houver ciclo posterior vencido/overdue, nem empurra `nextDueAt`.
    const renewals = await tx
      .select({ id: orders.id, status: orders.status, cycleDueAt: orders.cycleDueAt, createdAt: orders.createdAt })
      .from(orders)
      .where(and(eq(orders.appSubscriptionId, sub.id), eq(orders.renewal, true)));
    const thisDue = cycleOrderTime(o);
    const later = renewals.filter((r) => r.id !== orderId && cycleOrderTime(r) > thisDue);
    const hasLaterExpired = later.some((r) => r.status === "expired");
    const nextStatus = hasLaterExpired ? sub.status : "active";
    const oldRelativeToNextDue = o.cycleDueAt !== null && sub.nextDueAt !== null && o.cycleDueAt.getTime() < sub.nextDueAt.getTime() - 2 * 86_400_000;
    const baseDue =
      sub.nextDueAt && o.cycleDueAt
        ? o.cycleDueAt.getTime() > sub.nextDueAt.getTime()
          ? o.cycleDueAt
          : sub.nextDueAt
        : (o.cycleDueAt ?? sub.nextDueAt ?? o.paidAt ?? new Date());
    const nextDueAt = later.length > 0 || oldRelativeToNextDue ? sub.nextDueAt : addCycle(baseDue, sub.cycle);
    await tx.update(appSubscription).set({ status: nextStatus, nextDueAt }).where(eq(appSubscription.id, sub.id));
    return;
  }
  if (!sub || sub.firstOrderId !== orderId) return;
  if (sub.status === "cancelled") {
    // Cancelada antes/durante a 1ª cobrança: garante vínculo do id remoto e cancelamento no Asaas.
    const asaasId = sub.asaasSubscriptionId ?? (await asaasSubscriptionOf(tx, orderId));
    if (asaasId && !sub.asaasSubscriptionId) {
      const accountKey = sub.asaasAccountKey ?? (await currentAsaasAccountKey(tx, storeId));
      await tx
        .update(appSubscription)
        .set({ asaasSubscriptionId: asaasId, ...(accountKey ? { asaasAccountKey: accountKey } : {}) })
        .where(eq(appSubscription.id, sub.id));
    }
    if (asaasId && sub.asaasCancelledAt === null) {
      await ensureSubscriptionCancelEnqueued(tx, storeId, sub.id);
    }
    return;
  }
  if (sub.status !== "pending") return;
  if (sub.method === "pix") {
    await enqueue(tx, { storeId, type: "app_subscription_start", payload: { subscriptionId: sub.id } });
    return;
  }
  const asaasId = sub.asaasSubscriptionId ?? (await asaasSubscriptionOf(tx, orderId));
  if (!asaasId || !isCycle(sub.cycle)) {
    // Não deveria acontecer (o `card` sempre grava o id): o vendedor confere no Asaas.
    log.error("assinatura de cartão sem o id do Asaas na cobrança; não ativada", { subscriptionId: sub.id, orderId });
    await alertSeller(tx, storeId, "app_webhook_falhou", { orderId });
    return;
  }
  const accountKey = sub.asaasAccountKey ?? (await currentAsaasAccountKey(tx, storeId));
  const nextDueAt = addCycle(o.paidAt ?? new Date(), sub.cycle);
  await tx
    .update(appSubscription)
    .set({ status: "active", asaasSubscriptionId: asaasId, ...(accountKey ? { asaasAccountKey: accountKey } : {}), nextDueAt })
    .where(eq(appSubscription.id, sub.id));
  await enqueueSubscriptionNotice(tx, storeId, sub.id, "assinatura.criada", { nextChargeAt: nextDueAt });
}

/**
 * Pedido duplicado de uma sessão que tinha renovação automática: a assinatura é encerrada (sem aviso ao app, que nunca
 * soube deste pedido) e, se o `card` já criou a assinatura no Asaas, o job a remove lá.
 */
async function dropDuplicateSubscription(tx: Tx, storeId: string, orderId: string): Promise<void> {
  const [o] = await tx.select({ subscriptionId: orders.appSubscriptionId }).from(orders).where(eq(orders.id, orderId));
  if (!o?.subscriptionId) return;
  const [sub] = await tx.select().from(appSubscription).where(eq(appSubscription.id, o.subscriptionId)).for("update");
  if (!sub) return;
  const asaasId = sub.asaasSubscriptionId ?? (await asaasSubscriptionOf(tx, orderId));
  const accountKey = sub.asaasAccountKey ?? (asaasId ? await currentAsaasAccountKey(tx, storeId) : null);
  if (sub.status !== "cancelled") {
    await tx
      .update(appSubscription)
      .set({
        status: "cancelled",
        cancelReason: "vendedor",
        cancelledAt: new Date(),
        ...(asaasId ? { asaasSubscriptionId: asaasId } : {}),
        ...(accountKey ? { asaasAccountKey: accountKey } : {}),
      })
      .where(eq(appSubscription.id, sub.id));
  } else if (asaasId && !sub.asaasSubscriptionId) {
    await tx
      .update(appSubscription)
      .set({ asaasSubscriptionId: asaasId, ...(accountKey ? { asaasAccountKey: accountKey } : {}) })
      .where(eq(appSubscription.id, sub.id));
  }
  if (asaasId && sub.asaasCancelledAt === null) await ensureSubscriptionCancelEnqueued(tx, storeId, sub.id);
}

/**
 * Pedido de app expirou. Se é o pedido de um ciclo (o Asaas marcou a cobrança como vencida, OVERDUE), a assinatura fica
 * `overdue` e o app recebe `assinatura.atrasada` (uma vez por pedido: a transição só acontece uma vez). Assinatura
 * cancelada não avisa atraso (o cancelamento expira o ciclo pendente de propósito). Se um ciclo posterior já foi pago,
 * evento atrasado de ciclo antigo não regride o status para `overdue`.
 */
export async function onAppOrderExpired(tx: Tx, storeId: string, orderId: string): Promise<void> {
  const [o] = await tx
    .select({ subscriptionId: orders.appSubscriptionId, renewal: orders.renewal, cycleDueAt: orders.cycleDueAt, createdAt: orders.createdAt })
    .from(orders)
    .where(eq(orders.id, orderId));
  if (!o?.subscriptionId || !o.renewal) return;
  const [sub] = await tx.select().from(appSubscription).where(eq(appSubscription.id, o.subscriptionId)).for("update");
  if (!sub || sub.status === "cancelled" || sub.status === "pending") return;
  const renewals = await tx
    .select({ id: orders.id, status: orders.status, cycleDueAt: orders.cycleDueAt, createdAt: orders.createdAt })
    .from(orders)
    .where(and(eq(orders.appSubscriptionId, sub.id), eq(orders.renewal, true)));
  const thisDue = cycleOrderTime(o);
  const hasLaterPaid = renewals.some((r) => r.id !== orderId && r.status === "paid" && cycleOrderTime(r) > thisDue);
  if (hasLaterPaid) return;
  if (sub.status === "active") await tx.update(appSubscription).set({ status: "overdue" }).where(eq(appSubscription.id, sub.id));
  await enqueueSubscriptionNotice(tx, storeId, sub.id, "assinatura.atrasada", { nextChargeAt: sub.nextDueAt });
}
