// Assinaturas dos apps (renovação automática): jobs que falam com o Asaas e as ações de listar e cancelar.
//
// - `app_subscription_start` {subscriptionId}: Pix. Depois do 1º pagamento, cria no Asaas a assinatura PIX com o 1º
//   vencimento no fim do período pago (`externalReference` = id daqui). Idempotente: reaproveita a assinatura do Asaas
//   que já tiver essa referência. Ativa e manda `assinatura.criada`.
// - `app_subscription_pix` {orderId}: guarda o QR do Pix do ciclo e manda ao comprador o e-mail com o link do pedido
//   (provedor de e-mail da loja). Pedido que já não está pendente: nada a fazer.
// - `app_subscription_cancel` {subscriptionId}: remove a assinatura no Asaas (DELETE tira as cobranças pendentes).
// - `app_subscription_change` {subscriptionId, offerId, mode}: troca de plano no Asaas (PUT da assinatura). `upgrade`:
//   depois do pagamento da diferença, vale na hora (valor e, se o ciclo muda, ciclo e próximo vencimento) e sai
//   `assinatura.alterada`. `downgrade`: agendado; o valor e o ciclo novos valem a partir da próxima cobrança.
// - `app_subscription_change` com `mode: "price"`: valor personalizado (`apps.setSubscriptionPrice`). Só o valor muda no
//   Asaas, sem mexer nas cobranças já geradas (`updatePendingPayments: false`): vale a partir da próxima cobrança.
// - `apps.cancelSubscription`, `apps.changeSubscription` e `apps.setSubscriptionPrice` (API do app),
//   `subscriptions.list` e `subscriptions.cancel` (painel e MCP).
//
// Nenhum HTTP dentro de transação. Nada de dado pessoal no log (só ids).
import { and, desc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { ActionError, defineAction, runAction, type Ctx } from "@/lib/actions/core";
import { alertSeller } from "@/lib/alerts";
import { sha256 } from "@/lib/crypto";
import { db, withStore, type Tx } from "@/lib/db/client";
import { appSubscription, customer, job, offer, orders, payment, store, storeAlert } from "@/lib/db/schema";
import { storeAddrCols, storeSecretBaseUrl } from "@/lib/delivery/links";
import { sendMail } from "@/lib/delivery/mailer";
import { cyclePixEmail } from "@/lib/delivery/templates";
import { enqueue, type JobHandler } from "@/lib/jobs";
import { log } from "@/lib/log";
import { transitionOrder } from "@/lib/orders/state";
import { asaasConnectionFor, asaasDueDate, centsToReais, reaisToCents } from "@/lib/payments/asaas/client";
import { buyerOf, ensureAsaasCustomer } from "@/lib/payments/asaas/pix";
import { applyAsaasPayment } from "@/lib/payments/asaas/webhook";
import { accountSchema } from "./trials";
import { ASAAS_CYCLE, addCycle, isCycle } from "./cycle";
import { customPriceInRange } from "./pricing";
import { enqueueSubscriptionNotice, ensureSubscriptionCancelEnqueued, type SubscriptionCancelReason } from "./events";
import { asaasDateToDate, withPreviousValue } from "./subscription-charges";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SUBSCRIPTION_NOT_FOUND_MESSAGE = "Assinatura não encontrada";
export const PLAN_OFFER_NOT_FOUND_MESSAGE = "Oferta de plano não encontrada";
export const DOWNGRADE_PRICE_MESSAGE = "A oferta da troca agendada precisa ter preço menor que o plano atual";
export const SUBSCRIPTION_CUSTOM_PRICE_OFFER_MESSAGE = "O plano desta assinatura não aceita valor personalizado";
export const SUBSCRIPTION_CUSTOM_PRICE_RANGE_MESSAGE = "O valor personalizado precisa ser de R$ 5,00 até o preço do plano";
export const SUBSCRIPTION_PENDING_CHANGE_MESSAGE = "Desfaça a troca de plano agendada antes de mudar o valor";

type Sub = typeof appSubscription.$inferSelect;

/** Status do Asaas que dizem "esta assinatura não cobra mais". */
const isGone = (s: { deleted?: unknown; status?: unknown }) => s.deleted === true || s.status === "INACTIVE" || s.status === "EXPIRED";

/** 404 do Asaas: a assinatura já não existe lá (cancelada antes, ou nunca criada nesta conta). */
const notFoundAtAsaas = (e: unknown) =>
  e instanceof ActionError && e.code === "provider_error" && (e.details as { status?: unknown } | undefined)?.status === 404;

// ---- cancelar -------------------------------------------------------------------------------------------------------

/**
 * Cancela a assinatura `sub` (linha já travada): `cancelled` com o motivo, o pedido pendente de um ciclo expira (sem
 * aviso de atraso), o app recebe `assinatura.cancelada` se já tinha recebido `assinatura.criada`, e o job remove a
 * assinatura no Asaas. Já cancelada: nada muda (idempotente).
 */
export async function cancelSubscription(ctx: Ctx, sub: Sub, reason: SubscriptionCancelReason): Promise<{ changed: boolean }> {
  if (sub.status === "cancelled") return { changed: false };
  const announced = sub.status === "active" || sub.status === "overdue";
  await ctx.tx.update(appSubscription).set({ status: "cancelled", cancelReason: reason, cancelledAt: new Date() }).where(eq(appSubscription.id, sub.id));
  // Expira todos os pedidos pendentes da assinatura (inclusive o 1º, se ainda pendente, impedindo cobrança posterior).
  const open = await ctx.tx
    .select({ id: orders.id })
    .from(orders)
    .where(and(eq(orders.appSubscriptionId, sub.id), eq(orders.status, "pending")))
    .for("update");
  for (const o of open) await transitionOrder(ctx, o.id, "expired", "assinatura cancelada");
  if (announced) await enqueueSubscriptionNotice(ctx.tx, ctx.storeId, sub.id, "assinatura.cancelada", { reason });
  if (sub.asaasSubscriptionId && sub.asaasCancelledAt === null) await ensureSubscriptionCancelEnqueued(ctx.tx, ctx.storeId, sub.id);
  return { changed: true };
}

export const apiCancelSubscription = defineAction({
  name: "apps.cancelSubscription",
  description: "Cancela a renovação automática de uma assinatura da conta do app (sem novas cobranças; o período pago continua com o app).",
  input: z.object({ conta: accountSchema, assinatura: z.string().regex(/^ass_[A-Za-z0-9_-]{8,64}$/, "Assinatura inválida") }),
  permission: "integration.use",
  // Nunca a conta em claro.
  auditInput: (i) => ({ assinatura: i.assinatura, conta_hash: sha256(i.conta) }),
  async run(ctx, input) {
    const [sub] = await ctx.tx
      .select()
      .from(appSubscription)
      .where(and(eq(appSubscription.storeId, ctx.storeId), eq(appSubscription.publicId, input.assinatura), eq(appSubscription.account, input.conta)))
      .for("update");
    // Assinatura que o app não conhece ainda (o 1º pagamento não confirmou) conta como inexistente.
    if (!sub || sub.status === "pending") throw new ActionError("not_found", SUBSCRIPTION_NOT_FOUND_MESSAGE);
    await cancelSubscription(ctx, sub, "app");
    return { status: "cancelada" as const };
  },
});

export const panelCancelSubscription = defineAction({
  name: "subscriptions.cancel",
  description: "Cancela a renovação automática de uma assinatura (motivo: vendedor). O app é avisado; o período pago continua valendo no app.",
  input: z.object({ id: z.uuid() }),
  permission: "orders.refund",
  sensitive: true,
  async run(ctx, input) {
    const [sub] = await ctx.tx.select().from(appSubscription).where(eq(appSubscription.id, input.id)).for("update");
    if (!sub) throw new ActionError("not_found", SUBSCRIPTION_NOT_FOUND_MESSAGE);
    const r = await cancelSubscription(ctx, sub, "vendedor");
    return { id: sub.id, changed: r.changed };
  },
});

export interface SubscriptionRow {
  id: string;
  publicId: string;
  offerName: string;
  appCode: string | null;
  /** Os 8 primeiros caracteres do sha256 da conta: identifica sem expor o id do app. */
  accountHash: string;
  method: "pix" | "card";
  cycle: "monthly" | "yearly";
  valueCents: number;
  /** O valor das cobranças é personalizado (combinado pelo app); `offerPriceCents` é o preço da oferta, ao lado. */
  customValue: boolean;
  offerPriceCents: number;
  status: "pending" | "active" | "overdue" | "cancelled";
  nextDueAt: string | null;
  cancelReason: string | null;
  cancelledAt: string | null;
  createdAt: string;
  paidCycles: number;
}

export const listSubscriptions = defineAction({
  name: "subscriptions.list",
  description:
    "Lista as assinaturas (renovação automática) da loja, mais recentes primeiro: plano, método, ciclo, valor (e se é personalizado, com o preço da oferta), status e próxima cobrança. Sem dados do comprador.",
  input: z.object({ status: z.enum(["pending", "active", "overdue", "cancelled"]).optional(), limit: z.number().int().min(1).max(200).default(100) }),
  permission: "orders.read",
  audit: false,
  async run(ctx, input): Promise<SubscriptionRow[]> {
    const rows = await ctx.tx
      .select({ s: appSubscription, offerName: offer.name, appCode: offer.appCode, offerPriceCents: offer.priceCents })
      .from(appSubscription)
      .innerJoin(offer, eq(offer.id, appSubscription.offerId))
      .where(and(eq(appSubscription.storeId, ctx.storeId), input.status ? eq(appSubscription.status, input.status) : undefined))
      .orderBy(desc(appSubscription.createdAt))
      .limit(input.limit);
    const ids = rows.map((r) => r.s.id);
    const paid = ids.length
      ? await ctx.tx
          .select({ id: orders.appSubscriptionId, n: sql<number>`count(*)::int` })
          .from(orders)
          .where(and(inArray(orders.appSubscriptionId, ids), sql`${orders.paidAt} is not null`))
          .groupBy(orders.appSubscriptionId)
      : [];
    const paidOf = new Map(paid.map((p) => [p.id, p.n]));
    return rows.map(({ s, offerName, appCode, offerPriceCents }) => ({
      id: s.id,
      publicId: s.publicId,
      offerName,
      appCode,
      accountHash: sha256(s.account).slice(0, 8),
      method: s.method as "pix" | "card",
      cycle: s.cycle as "monthly" | "yearly",
      valueCents: s.valueCents,
      customValue: s.customValueCents !== null,
      offerPriceCents,
      status: s.status as SubscriptionRow["status"],
      nextDueAt: s.nextDueAt?.toISOString() ?? null,
      cancelReason: s.cancelReason,
      cancelledAt: s.cancelledAt?.toISOString() ?? null,
      createdAt: s.createdAt.toISOString(),
      paidCycles: paidOf.get(s.id) ?? 0,
    }));
  },
});

// ---- jobs -----------------------------------------------------------------------------------------------------------

function idOf(payload: unknown, key: "subscriptionId" | "orderId"): string | null {
  const v = (payload as Record<string, unknown> | null)?.[key];
  return typeof v === "string" && UUID.test(v) ? v : null;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("job cancelado");
}

/** Job `app_subscription_start`: cria a assinatura PIX no Asaas depois do 1º pagamento e a ativa. */
export const appSubscriptionStartJob: JobHandler = async (j, signal) => {
  const storeId = j.storeId;
  const subscriptionId = idOf(j.payload, "subscriptionId");
  if (!storeId || !subscriptionId) {
    log.error("app_subscription_start: payload inválido; job descartado", { id: j.id });
    return;
  }
  const pre = await withStore(storeId, async (tx) => {
    const [sub] = await tx.select().from(appSubscription).where(eq(appSubscription.id, subscriptionId));
    if (!sub || sub.method !== "pix" || sub.status !== "pending" || !isCycle(sub.cycle)) return null;
    const [first] = await tx.select().from(orders).where(eq(orders.id, sub.firstOrderId));
    if (!first || first.status !== "paid" || !first.paidAt) return null;
    const conn = await asaasConnectionFor(tx, storeId);
    return { sub, first, cycle: sub.cycle, ...conn };
  });
  if (!pre) return;
  throwIfAborted(signal);
  const { sub, first, cycle, client, accountKey } = pre;
  const nextDueAt = addCycle(first.paidAt!, cycle);
  // Idempotente: reaproveita assinatura já criada no Asaas (e limpa excedentes de tentativas anteriores).
  const aliveRemote = (await client.listSubscriptionsByExternalReference(sub.id)).filter((s) => !isGone(s));
  let asaasId = sub.asaasSubscriptionId ?? aliveRemote[0]?.id ?? null;
  const extraRemoteIds = aliveRemote.map((s) => s.id).filter((id) => id !== asaasId);
  if (!asaasId) {
    throwIfAborted(signal);
    const asaasCustomer = await ensureAsaasCustomer({ storeId }, first.customerId, buyerOf(first));
    throwIfAborted(signal);
    asaasId = (
      await client.createSubscription({
        customer: asaasCustomer,
        billingType: "PIX",
        value: centsToReais(sub.valueCents),
        nextDueDate: asaasDueDate(nextDueAt),
        cycle: ASAAS_CYCLE[cycle],
        externalReference: sub.id,
      })
    ).id;
  }
  for (const extraId of extraRemoteIds) {
    await client.deleteSubscription(extraId).catch((e: unknown) => {
      if (!notFoundAtAsaas(e)) log.warn("app_subscription_start: falha ao remover assinatura excedente no Asaas", { subscriptionId: sub.id, asaasId: extraId, error: e });
    });
  }
  const res = await withStore(storeId, async (tx) => {
    const [now] = await tx.select().from(appSubscription).where(eq(appSubscription.id, sub.id)).for("update");
    if (!now) return { cancelled: true, surplusId: asaasId };
    // Corrida: outra execução concorrente já vinculou outra assinatura no Asaas — removemos a excedente fora da transação.
    if (now.asaasSubscriptionId !== null && now.asaasSubscriptionId !== asaasId) {
      if (now.status === "cancelled" && now.asaasCancelledAt === null) {
        await ensureSubscriptionCancelEnqueued(tx, storeId, sub.id);
      }
      return { cancelled: now.status === "cancelled", surplusId: asaasId };
    }
    if (now.status === "cancelled") {
      // Cancelada enquanto o Asaas criava: a assinatura de lá também sai.
      if (!now.asaasSubscriptionId) {
        await tx
          .update(appSubscription)
          .set({ asaasSubscriptionId: asaasId, ...(accountKey ? { asaasAccountKey: accountKey } : {}) })
          .where(eq(appSubscription.id, sub.id));
      }
      if (now.asaasCancelledAt === null) await ensureSubscriptionCancelEnqueued(tx, storeId, sub.id);
      return { cancelled: true, surplusId: null as string | null };
    }
    if (now.status !== "pending") return { cancelled: false, surplusId: null as string | null };
    await tx
      .update(appSubscription)
      .set({ status: "active", asaasSubscriptionId: asaasId, ...(accountKey ? { asaasAccountKey: accountKey } : {}), nextDueAt })
      .where(eq(appSubscription.id, sub.id));
    await enqueueSubscriptionNotice(tx, storeId, sub.id, "assinatura.criada", { nextChargeAt: nextDueAt });
    return { cancelled: false, surplusId: null as string | null };
  });
  if (res.surplusId) {
    await client.deleteSubscription(res.surplusId).catch((e: unknown) => {
      if (!notFoundAtAsaas(e)) log.warn("app_subscription_start: falha ao remover assinatura excedente após corrida", { subscriptionId: sub.id, asaasId: res.surplusId, error: e });
    });
  }
  log.info("assinatura Pix criada no Asaas", { subscriptionId: sub.id, cancelled: res.cancelled, deduplicated: res.surplusId !== null });
};

/** Job `app_subscription_pix`: QR do Pix do ciclo guardado e e-mail ao comprador com o link do pedido. */
export const appSubscriptionPixJob: JobHandler = async (j, signal) => {
  const storeId = j.storeId;
  const orderId = idOf(j.payload, "orderId");
  if (!storeId || !orderId) {
    log.error("app_subscription_pix: payload inválido; job descartado", { id: j.id });
    return;
  }
  const due = asaasDateToDate((j.payload as { dueDate?: string | null } | null)?.dueDate ?? null);
  const pre = await withStore(storeId, async (tx: Tx) => {
    const [o] = await tx
      .select({ o: orders, offerName: offer.name, email: customer.email, name: customer.name })
      .from(orders)
      .innerJoin(offer, eq(offer.id, orders.offerId))
      .innerJoin(customer, eq(customer.id, orders.customerId))
      .where(eq(orders.id, orderId));
    if (!o || o.o.status !== "pending" || o.o.method !== "pix_asaas" || !o.o.renewal || o.o.renewalEmailSentAt !== null) return null;
    const [p] = await tx.select().from(payment).where(and(eq(payment.orderId, orderId), eq(payment.provider, "asaas"), eq(payment.status, "PENDING")));
    if (!p?.providerId) return null;
    const [st] = await tx.select({ ...storeAddrCols, name: store.name, brandColor: store.brandColor }).from(store).where(eq(store.id, storeId));
    const conn = await asaasConnectionFor(tx, storeId);
    return { ...o, paymentRowId: p.id, providerId: p.providerId, hasQr: Boolean(p.pixCopyPaste), st: st!, client: conn.client };
  });
  if (!pre) return;
  throwIfAborted(signal);
  if (!pre.hasQr) {
    const qr = await pre.client.getPixQrCode(pre.providerId);
    await withStore(storeId, (tx) => tx.update(payment).set({ pixCopyPaste: qr.payload, pixQrImage: qr.encodedImage }).where(eq(payment.id, pre.paymentRowId)));
  }
  throwIfAborted(signal);
  const msg = cyclePixEmail({
    storeName: pre.st.name,
    brandColor: pre.st.brandColor,
    buyerName: pre.o.buyerName ?? pre.name,
    planName: pre.offerName,
    totalCents: pre.o.totalCents,
    dueDate: due,
    // Link de pagamento em e-mail usa sempre o endereço seguro (domínio do painel nunca recebe link em e-mail).
    payUrl: `${storeSecretBaseUrl(pre.st)}/o/${encodeURIComponent(pre.o.publicId)}`,
  });
  await sendMail(storeId, { to: pre.email, ...msg }, { signal, idempotencyKey: `cycle-pix:${orderId}` });
  await withStore(storeId, (tx) =>
    tx.update(orders).set({ renewalEmailSentAt: new Date() }).where(and(eq(orders.id, orderId), isNull(orders.renewalEmailSentAt))),
  );
  log.info("Pix do ciclo enviado ao comprador", { orderId });
};

/** Job `app_subscription_cancel`: remove a assinatura no Asaas (uma vez; 404 lá só conta na mesma conta Asaas). */
export const appSubscriptionCancelJob: JobHandler = async (j, signal) => {
  const storeId = j.storeId;
  const subscriptionId = idOf(j.payload, "subscriptionId");
  if (!storeId || !subscriptionId) {
    log.error("app_subscription_cancel: payload inválido; job descartado", { id: j.id });
    return;
  }
  const pre = await withStore(storeId, async (tx) => {
    const [sub] = await tx.select().from(appSubscription).where(eq(appSubscription.id, subscriptionId));
    if (!sub || sub.status !== "cancelled" || !sub.asaasSubscriptionId || sub.asaasCancelledAt) return null;
    const conn = await asaasConnectionFor(tx, storeId);
    // Conta Asaas diferente daquela em que a assinatura foi criada: nunca chamar DELETE nem marcar `asaasCancelledAt`.
    if (sub.asaasAccountKey !== null && sub.asaasAccountKey !== conn.accountKey) {
      const [existingAlert] = await tx
        .select({ id: storeAlert.id })
        .from(storeAlert)
        .where(
          and(
            eq(storeAlert.storeId, storeId),
            eq(storeAlert.orderId, sub.firstOrderId),
            eq(storeAlert.kind, "evento_conta_asaas_anterior"),
            isNull(storeAlert.acknowledgedAt),
          ),
        )
        .limit(1);
      if (!existingAlert) {
        await alertSeller(tx, storeId, "evento_conta_asaas_anterior", { orderId: sub.firstOrderId });
      }
      return { mismatch: true as const, firstOrderId: sub.firstOrderId };
    }
    return { mismatch: false as const, asaasId: sub.asaasSubscriptionId, client: conn.client };
  });
  if (!pre) return;
  if (pre.mismatch) {
    log.error("app_subscription_cancel: conta Asaas atual difere da conta da assinatura; cancelamento não aplicado", {
      storeId,
      subscriptionId,
    });
    throw new Error("conta Asaas da loja difere da conta da assinatura; cancele na conta anterior");
  }
  throwIfAborted(signal);
  try {
    await pre.client.deleteSubscription(pre.asaasId);
  } catch (e) {
    if (!notFoundAtAsaas(e)) throw e;
  }
  await withStore(storeId, (tx) => tx.update(appSubscription).set({ asaasCancelledAt: new Date() }).where(eq(appSubscription.id, subscriptionId)));
  log.info("assinatura removida no Asaas", { subscriptionId });
};

/**
 * Reconciliação periódica segura das cobranças `PENDING` de assinaturas Pix ativas/atrasadas de uma loja:
 * consulta `listSubscriptionPayments` no Asaas e roteia cobranças pendentes perdidas (ex.: quando `PAYMENT_CREATED`
 * falhou ou ainda não foi marcado no webhook do Asaas), de forma idempotente pelo id da cobrança.
 */
export async function reconcileStorePixSubscriptions(storeId: string, signal?: AbortSignal): Promise<{ checked: number; routed: number }> {
  const prep = await withStore(storeId, async (tx) => {
    const subs = await tx
      .select({ id: appSubscription.id, asaasSubscriptionId: appSubscription.asaasSubscriptionId, asaasAccountKey: appSubscription.asaasAccountKey })
      .from(appSubscription)
      .where(
        and(
          eq(appSubscription.storeId, storeId),
          eq(appSubscription.method, "pix"),
          inArray(appSubscription.status, ["active", "overdue"]),
          isNotNull(appSubscription.asaasSubscriptionId),
        ),
      );
    if (subs.length === 0) return null;
    try {
      const conn = await asaasConnectionFor(tx, storeId);
      return { subs, ...conn };
    } catch {
      return null;
    }
  });
  if (!prep) return { checked: 0, routed: 0 };
  let checked = 0;
  let routed = 0;
  let failedSubs = 0;
  for (const sub of prep.subs) {
    throwIfAborted(signal);
    if (sub.asaasAccountKey !== null && sub.asaasAccountKey !== prep.accountKey) continue;
    checked++;
    try {
      const payments = await prep.client.listSubscriptionPayments(sub.asaasSubscriptionId!);
      for (const p of payments) {
        if (p.deleted === true || p.status !== "PENDING") continue;
        const valueCents = reaisToCents(Number(p.value));
        if (!Number.isInteger(valueCents) || valueCents <= 0) continue;
        await runAction(
          applyAsaasPayment,
          { storeId, actor: { kind: "system" }, origin: "system" },
          {
            paymentId: p.id,
            status: "PENDING",
            valueCents,
            chargeCents: valueCents,
            externalReference: typeof p.externalReference === "string" ? p.externalReference : null,
            installment: null,
            refunds: [],
            subscription: sub.asaasSubscriptionId!,
            subscriptionRef: sub.id,
            dueDate: typeof p.dueDate === "string" ? p.dueDate.slice(0, 20) : null,
          },
        );
        routed++;
      }
    } catch (e) {
      if (notFoundAtAsaas(e)) {
        log.warn("app_subscription_reconcile_pix: assinatura ausente no Asaas (404); pulada", { storeId, subscriptionId: sub.id });
        continue;
      }
      failedSubs++;
      log.warn("app_subscription_reconcile_pix: falha ao reconciliar assinatura Pix", { storeId, subscriptionId: sub.id, error: e });
    }
  }
  if (failedSubs > 0) throw new Error(`falha ao reconciliar ${failedSubs} assinatura(s) Pix`);
  return { checked, routed };
}

/** Job global `app_subscription_reconcile_pix`: reconcilia cobranças pendentes de assinaturas Pix em todas as lojas. */
export const appSubscriptionReconcilePixJob: JobHandler = async (_j, signal) => {
  const stores = await db.select({ id: store.id }).from(store);
  let failed = 0;
  for (const { id: storeId } of stores) {
    throwIfAborted(signal);
    try {
      await reconcileStorePixSubscriptions(storeId, signal);
    } catch (e) {
      failed++;
      log.warn("app_subscription_reconcile_pix: falha ao reconciliar assinaturas Pix da loja", { storeId, error: e });
    }
  }
  if (failed > 0) throw new Error(`app_subscription_reconcile_pix falhou em ${failed} loja(s)`);
};

// ---- troca de plano ------------------------------------------------------------------------------------------------

const planOfferInput = z.string().regex(/^[a-z0-9-]{3,60}$/, "Use 3 a 60 caracteres: letras minúsculas, números e hífen");

/**
 * Downgrade agendado (§7.2 do contrato): a partir da próxima cobrança, a assinatura usa o valor e o ciclo da oferta
 * nova. Idempotente (a mesma oferta de novo não muda nada); outra oferta substitui a pendente; a oferta atual desfaz.
 * O Asaas é atualizado pelo job (`app_subscription_change`, versionado por `change_version`); o app recebe
 * `assinatura.alterada` com `a_partir_de` = a próxima cobrança.
 */
export const apiChangeSubscription = defineAction({
  name: "apps.changeSubscription",
  description: "Agenda a troca de plano de uma assinatura da conta do app para a próxima cobrança (ou desfaz, com a oferta atual).",
  input: z.object({ conta: accountSchema, assinatura: z.string().regex(/^ass_[A-Za-z0-9_-]{8,64}$/, "Assinatura inválida"), oferta: planOfferInput }),
  permission: "integration.use",
  auditInput: (i) => ({ assinatura: i.assinatura, oferta: i.oferta, conta_hash: sha256(i.conta) }),
  async run(ctx, input): Promise<{ status: "agendada"; a_partir_de: string | null } | { status: "desfeita"; a_partir_de: null }> {
    const [sub] = await ctx.tx
      .select()
      .from(appSubscription)
      .where(and(eq(appSubscription.storeId, ctx.storeId), eq(appSubscription.publicId, input.assinatura), eq(appSubscription.account, input.conta)))
      .for("update");
    if (!sub || (sub.status !== "active" && sub.status !== "overdue")) throw new ActionError("not_found", SUBSCRIPTION_NOT_FOUND_MESSAGE);
    const [o] = await ctx.tx
      .select({ id: offer.id, priceCents: offer.priceCents, cycle: offer.cycle })
      .from(offer)
      .where(and(eq(offer.slug, input.oferta), eq(offer.active, true), eq(offer.delivery, "app")));
    if (!o || !isCycle(o.cycle)) throw new ActionError("not_found", PLAN_OFFER_NOT_FOUND_MESSAGE);
    const at = sub.nextDueAt;
    if (o.id === sub.offerId) {
      // Desfazer: só se havia troca pendente (senão, nada a fazer).
      if (sub.pendingOfferId) {
        const nextVersion = sub.changeVersion + 1;
        await ctx.tx.update(appSubscription).set({ pendingOfferId: null, changeVersion: nextVersion }).where(eq(appSubscription.id, sub.id));
        await enqueue(ctx.tx, {
          storeId: ctx.storeId,
          type: "app_subscription_change",
          payload: { subscriptionId: sub.id, offerId: o.id, mode: "revert", changeVersion: nextVersion },
        });
        await enqueueSubscriptionNotice(ctx.tx, ctx.storeId, sub.id, "assinatura.alterada", {
          nextChargeAt: at,
          change: { offerId: o.id, cycle: o.cycle, effectiveAt: at ?? new Date() },
        });
      }
      return { status: "desfeita", a_partir_de: null };
    }
    // Com valor personalizado, "plano menor" é pelo preço da oferta atual (o valor combinado não muda o plano).
    let currentPlanCents = sub.valueCents;
    if (sub.customValueCents !== null) {
      const [cur] = await ctx.tx.select({ priceCents: offer.priceCents }).from(offer).where(eq(offer.id, sub.offerId));
      currentPlanCents = cur?.priceCents ?? sub.valueCents;
    }
    if (o.priceCents >= currentPlanCents) throw new ActionError("invalid_input", DOWNGRADE_PRICE_MESSAGE);
    if (sub.pendingOfferId !== o.id) {
      const nextVersion = sub.changeVersion + 1;
      await ctx.tx.update(appSubscription).set({ pendingOfferId: o.id, changeVersion: nextVersion }).where(eq(appSubscription.id, sub.id));
      await enqueue(ctx.tx, {
        storeId: ctx.storeId,
        type: "app_subscription_change",
        payload: { subscriptionId: sub.id, offerId: o.id, mode: "downgrade", changeVersion: nextVersion },
      });
      await enqueueSubscriptionNotice(ctx.tx, ctx.storeId, sub.id, "assinatura.alterada", {
        nextChargeAt: at,
        change: { offerId: o.id, cycle: o.cycle, effectiveAt: at ?? new Date() },
      });
    }
    return { status: "agendada", a_partir_de: at?.toISOString() ?? null };
  },
});

const priceFieldError = (message: string) => new ActionError("invalid_input", message, [{ path: ["valor_centavos"], message }]);

/**
 * Valor personalizado da assinatura (preço combinado com o cliente): as próximas cobranças saem com `valor_centavos`
 * (ou com o preço da oferta, com `null`). Cobrança já gerada no Asaas e pedido de ciclo pendente não mudam. Idempotente
 * (o mesmo valor de novo não muda nada). O Asaas é atualizado pelo job `app_subscription_change` (`mode: "price"`,
 * versionado por `change_version`, serializado com as trocas de plano). Sem aviso novo ao app: a resposta já diz o valor.
 */
export const apiSetSubscriptionPrice = defineAction({
  name: "apps.setSubscriptionPrice",
  description:
    "Muda o valor das próximas cobranças de uma assinatura da conta do app (valor personalizado, em centavos) ou volta ao preço da oferta (null). Cobrança já gerada não muda.",
  input: z.object({
    conta: accountSchema,
    assinatura: z.string().regex(/^ass_[A-Za-z0-9_-]{8,64}$/, "Assinatura inválida"),
    valor_centavos: z.number().int().min(1).max(100_000_000).nullable(),
  }),
  permission: "integration.use",
  auditInput: (i) => ({ assinatura: i.assinatura, valor_centavos: i.valor_centavos, conta_hash: sha256(i.conta) }),
  async run(
    ctx,
    input,
  ): Promise<{ status: "atualizada"; valor_centavos: number; valor_personalizado: boolean; valor_oferta_centavos: number; a_partir_de: string | null }> {
    const [sub] = await ctx.tx
      .select()
      .from(appSubscription)
      .where(and(eq(appSubscription.storeId, ctx.storeId), eq(appSubscription.publicId, input.assinatura), eq(appSubscription.account, input.conta)))
      .for("update");
    if (!sub || (sub.status !== "active" && sub.status !== "overdue")) throw new ActionError("not_found", SUBSCRIPTION_NOT_FOUND_MESSAGE);
    const [o] = await ctx.tx
      .select({ priceCents: offer.priceCents, allowCustomPrice: offer.allowCustomPrice })
      .from(offer)
      .where(eq(offer.id, sub.offerId));
    if (!o) throw new ActionError("not_found", SUBSCRIPTION_NOT_FOUND_MESSAGE);
    // A troca agendada já mandou ao Asaas o valor da oferta nova: o valor personalizado espera ela ser desfeita.
    if (sub.pendingOfferId !== null) throw priceFieldError(SUBSCRIPTION_PENDING_CHANGE_MESSAGE);
    const custom = input.valor_centavos;
    if (custom !== null) {
      if (!o.allowCustomPrice) throw priceFieldError(SUBSCRIPTION_CUSTOM_PRICE_OFFER_MESSAGE);
      if (!customPriceInRange(custom, o.priceCents)) throw priceFieldError(SUBSCRIPTION_CUSTOM_PRICE_RANGE_MESSAGE);
    }
    const target = custom ?? o.priceCents;
    if (sub.customValueCents !== custom || sub.valueCents !== target) {
      const nextVersion = sub.changeVersion + 1;
      await ctx.tx
        .update(appSubscription)
        .set({
          valueCents: target,
          customValueCents: custom,
          // A cobrança que o Asaas já gerou com o valor de antes continua valendo por ele (`routeSubscriptionCharge`).
          previousValues: sub.valueCents !== target ? withPreviousValue(sub, sub.valueCents, new Date()) : sub.previousValues,
          changeVersion: nextVersion,
        })
        .where(eq(appSubscription.id, sub.id));
      await enqueue(ctx.tx, {
        storeId: ctx.storeId,
        type: "app_subscription_change",
        payload: { subscriptionId: sub.id, offerId: sub.offerId, mode: "price", changeVersion: nextVersion },
      });
    }
    // Com o pedido do próximo ciclo já gerado (pendente), ele mantém o valor antigo: o novo vale a partir do seguinte.
    const [open] = await ctx.tx
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.appSubscriptionId, sub.id), eq(orders.renewal, true), eq(orders.status, "pending")))
      .limit(1);
    const from = sub.nextDueAt && open && isCycle(sub.cycle) ? addCycle(sub.nextDueAt, sub.cycle) : sub.nextDueAt;
    return {
      status: "atualizada",
      valor_centavos: target,
      valor_personalizado: custom !== null,
      valor_oferta_centavos: o.priceCents,
      a_partir_de: from?.toISOString() ?? null,
    };
  },
});

/** Pedidos de ciclo ainda pendentes da assinatura passam a cobrar a oferta e o valor novos (a cobrança do Asaas também). */
async function repricePendingCycles(
  tx: Tx,
  subscriptionId: string,
  offerId: string,
  valueCents: number,
  customPrice = false,
): Promise<{ count: number; refreshQr: { paymentRowId: string; providerId: string }[] }> {
  const open = await tx
    .select({ id: orders.id, method: orders.method })
    .from(orders)
    .where(and(eq(orders.appSubscriptionId, subscriptionId), eq(orders.renewal, true), eq(orders.status, "pending")))
    .for("update");
  const refreshQr: { paymentRowId: string; providerId: string }[] = [];
  for (const o of open) {
    await tx.update(orders).set({ offerId, subtotalCents: valueCents, totalCents: valueCents, customPrice }).where(eq(orders.id, o.id));
    // Limpa o QR/copia-e-cola em cache do valor antigo para não exibir código defasado em `/o/[publicId]`.
    const rows = await tx
      .update(payment)
      .set({ amountCents: valueCents, pixCopyPaste: null, pixQrImage: null })
      .where(and(eq(payment.orderId, o.id), eq(payment.provider, "asaas"), eq(payment.status, "PENDING")))
      .returning({ id: payment.id, providerId: payment.providerId });
    if (o.method === "pix_asaas") {
      for (const r of rows) {
        if (r.providerId) refreshQr.push({ paymentRowId: r.id, providerId: r.providerId });
      }
    }
  }
  return { count: open.length, refreshQr };
}

/** Job `app_subscription_change`: troca de plano na assinatura do Asaas (upgrade na hora; downgrade e desfazer agendados). */
export const appSubscriptionChangeJob: JobHandler = async (j, signal) => {
  const storeId = j.storeId;
  const subscriptionId = idOf(j.payload, "subscriptionId");
  const p = (j.payload ?? {}) as { offerId?: unknown; orderId?: unknown; mode?: unknown; changeVersion?: unknown };
  const offerId = typeof p.offerId === "string" && UUID.test(p.offerId) ? p.offerId : null;
  const orderId = typeof p.orderId === "string" && UUID.test(p.orderId) ? p.orderId : null;
  const mode = p.mode === "upgrade" || p.mode === "downgrade" || p.mode === "revert" || p.mode === "price" ? p.mode : null;
  const changeVersion = typeof p.changeVersion === "number" && Number.isInteger(p.changeVersion) && p.changeVersion >= 0 ? p.changeVersion : null;
  if (!storeId || !subscriptionId || !offerId || !mode) {
    log.error("app_subscription_change: payload inválido; job descartado", { id: j.id });
    return;
  }
  const pre = await withStore(storeId, async (tx) => {
    const [sub] = await tx.select().from(appSubscription).where(eq(appSubscription.id, subscriptionId)).for("update");
    const [o] = await tx.select({ id: offer.id, priceCents: offer.priceCents, cycle: offer.cycle }).from(offer).where(eq(offer.id, offerId));
    if (!sub || !o || !isCycle(o.cycle) || !sub.asaasSubscriptionId || sub.status === "cancelled" || sub.status === "pending") return null;
    // Job obsoleto (já substituído por outra troca ou já sincronizado): perde efeito sem sobrescrever o provedor.
    if (changeVersion !== null && (sub.changeVersion !== changeVersion || sub.syncedChangeVersion >= changeVersion)) return null;
    if (mode === "downgrade" && sub.pendingOfferId !== offerId) return null;
    if ((mode === "revert" || mode === "price") && (sub.pendingOfferId !== null || sub.offerId !== offerId)) return null;
    // Serializa trocas de plano concorrentes da mesma assinatura entre múltiplas réplicas do worker.
    const [otherRunning] = await tx
      .select({ id: job.id })
      .from(job)
      .where(
        and(
          eq(job.type, "app_subscription_change"),
          eq(job.status, "running"),
          sql`${job.payload}->>'subscriptionId' = ${subscriptionId}`,
          ...(UUID.test(j.id) ? [ne(job.id, j.id)] : []),
        ),
      )
      .limit(1);
    if (otherRunning) throw new Error("outra troca de plano em andamento para esta assinatura");
    let paidAt: Date | null = null;
    if (mode === "upgrade") {
      const [order] = orderId ? await tx.select({ status: orders.status, paidAt: orders.paidAt }).from(orders).where(eq(orders.id, orderId)) : [];
      // Pedido de upgrade reembolsado ou contestado antes da aplicação não atualiza o Asaas.
      // Se um PUT anterior deixou `asaasDirtySeq > 0`/`restoreDueDate` ou havia mudança anterior não sincronizada,
      // agenda resincronização do estado vigente; senão avança `syncedChangeVersion` para detectar eventual PUT zumbi.
      if (!order || order.status !== "paid" || !order.paidAt) {
        const hasUnsyncedPrior = changeVersion === null || sub.syncedChangeVersion < sub.changeVersion - 1;
        if (sub.asaasDirtySeq > 0 || sub.restoreDueDate || hasUnsyncedPrior) {
          const resyncVersion = sub.changeVersion + 1;
          const targetOfferId = sub.pendingOfferId ?? sub.offerId;
          const resyncMode = sub.pendingOfferId ? "downgrade" : "revert";
          await tx.update(appSubscription).set({ changeVersion: resyncVersion }).where(eq(appSubscription.id, sub.id));
          await enqueue(tx, {
            storeId,
            type: "app_subscription_change",
            payload: { subscriptionId: sub.id, offerId: targetOfferId, mode: resyncMode, changeVersion: resyncVersion },
          });
        } else {
          await tx.update(appSubscription).set({ syncedChangeVersion: sub.changeVersion }).where(eq(appSubscription.id, sub.id));
        }
        return null;
      }
      paidAt = order.paidAt;
    }
    const conn = await asaasConnectionFor(tx, storeId);
    if (sub.asaasAccountKey !== null && sub.asaasAccountKey !== conn.accountKey) {
      throw new Error("conta Asaas da loja difere da conta da assinatura; troca não aplicada");
    }
    return {
      sub,
      offer: { ...o, cycle: o.cycle },
      paidAt,
      client: conn.client,
      dirtySeq: sub.asaasDirtySeq,
      needsRestoreDue: sub.restoreDueDate,
    };
  });
  if (!pre) return;
  throwIfAborted(signal);
  const { sub, offer: next, paidAt } = pre;
  // Valor alvo no Asaas: no plano que continua (desfazer, resincronizar ou mudar o valor), o personalizado se houver; numa
  // troca de plano, o preço da oferta nova (o valor personalizado não acompanha a troca).
  const keepsPlan = mode === "revert" || mode === "price";
  const targetCents = keepsPlan ? (sub.customValueCents ?? next.priceCents) : next.priceCents;
  const cycleChanges = next.cycle !== sub.cycle;
  // Upgrade com troca de ciclo (mensal → anual): o ciclo novo começa agora (próximo vencimento um ciclo depois do pagamento).
  // Reversão/resincronização de compensação também restaura `nextDueDate` da assinatura vigente (limitado ao piso de hoje
  // em São Paulo porque o Asaas v3 rejeita `nextDueDate` no passado com HTTP 400 `invalid_nextDueDate`).
  const nextDueAt =
    mode === "upgrade" && cycleChanges
      ? addCycle(paidAt!, next.cycle)
      : pre.needsRestoreDue && sub.nextDueAt
        ? sub.nextDueAt
        : null;
  const todayDue = asaasDueDate();
  const rawDue = nextDueAt ? asaasDueDate(nextDueAt) : null;
  const safeDue = rawDue !== null && rawDue < todayDue ? todayDue : rawDue;
  // Sempre envia o estado alvo completo (valor + ciclo), inclusive ao desfazer uma troca de ciclo pendente.
  await pre.client.updateSubscription(sub.asaasSubscriptionId!, {
    value: centsToReais(targetCents),
    cycle: ASAAS_CYCLE[next.cycle],
    // Valor personalizado vale da próxima cobrança em diante: a que o Asaas já gerou fica como está.
    updatePendingPayments: mode !== "price",
    ...(safeDue ? { nextDueDate: safeDue } : {}),
  });
  const post = await withStore(storeId, async (tx) => {
    const [now] = await tx.select().from(appSubscription).where(eq(appSubscription.id, sub.id)).for("update");
    if (!now || now.status === "cancelled") return { refreshQr: [] as { paymentRowId: string; providerId: string }[] };
    const sentDue = safeDue !== null;
    /**
     * Incrementa `asaasDirtySeq` (evitando ABA) e marca `restoreDueDate` se este PUT enviou vencimento na própria
     * linha travada de `app_subscription`. Só enfileira resync quando não há versão mais nova pendente
     * (`syncedChangeVersion < changeVersion`); quando `preserveCurrentUpgrade` é verdadeiro (guarda de zumbi durante
     * upgrade já confirmado), re-enfileira o próprio upgrade em vez de reverter para o plano anterior.
     */
    const markDirtyAndMaybeResync = async (preserveCurrentUpgrade = false) => {
      const nextDirtySeq = now.asaasDirtySeq + 1;
      const nextRestoreDue = now.restoreDueDate || sentDue;
      const needsEnqueue = now.syncedChangeVersion >= now.changeVersion || changeVersion === null || now.changeVersion === changeVersion;
      if (needsEnqueue) {
        const resyncVersion = now.changeVersion + 1;
        await tx
          .update(appSubscription)
          .set({ changeVersion: resyncVersion, asaasDirtySeq: nextDirtySeq, restoreDueDate: nextRestoreDue })
          .where(eq(appSubscription.id, now.id));
        if (preserveCurrentUpgrade && mode === "upgrade" && orderId) {
          await enqueue(tx, {
            storeId,
            type: "app_subscription_change",
            payload: { subscriptionId: now.id, offerId: next.id, orderId, mode: "upgrade", changeVersion: resyncVersion },
          });
        } else {
          const targetOfferId = now.pendingOfferId ?? now.offerId;
          const resyncMode = now.pendingOfferId ? "downgrade" : "revert";
          await enqueue(tx, {
            storeId,
            type: "app_subscription_change",
            payload: { subscriptionId: now.id, offerId: targetOfferId, mode: resyncMode, changeVersion: resyncVersion },
          });
        }
      } else {
        await tx
          .update(appSubscription)
          .set({ asaasDirtySeq: nextDirtySeq, restoreDueDate: nextRestoreDue })
          .where(eq(appSubscription.id, now.id));
      }
    };
    if (mode === "upgrade") {
      // Re-lê o pedido dentro da transação pós-PUT: se houve estorno/contestação durante o HTTP, não promove e reverte no Asaas.
      const [orderNow] = orderId
        ? await tx.select({ status: orders.status }).from(orders).where(eq(orders.id, orderId)).for("share")
        : [];
      if (!orderNow || orderNow.status !== "paid") {
        await markDirtyAndMaybeResync();
        log.warn("app_subscription_change: pedido de upgrade deixou de estar pago durante o PUT; reversão agendada", {
          subscriptionId: sub.id,
          orderId,
        });
        return { refreshQr: [] as { paymentRowId: string; providerId: string }[] };
      }
    }
    if (changeVersion !== null && now.changeVersion !== changeVersion) {
      await markDirtyAndMaybeResync();
      log.warn("app_subscription_change: PUT atrasado sobre versão mais nova; convergência garantida", {
        subscriptionId: sub.id,
        changeVersion,
        currentVersion: now.changeVersion,
      });
      return { refreshQr: [] as { paymentRowId: string; providerId: string }[] };
    }
    // Se um PUT zumbi de versão anterior avançou `asaasDirtySeq` ou marcou `restoreDueDate` durante o nosso HTTP, não
    // damos por sincronizado: re-enfileira (preservando o próprio upgrade se `mode === "upgrade"`).
    if ((now.restoreDueDate && now.nextDueAt !== null && !sentDue) || now.asaasDirtySeq !== pre.dirtySeq) {
      await markDirtyAndMaybeResync(mode === "upgrade");
      log.warn("app_subscription_change: estado sujado durante o PUT; resincronização agendada", {
        subscriptionId: sub.id,
        changeVersion,
        mode,
      });
      return { refreshQr: [] as { paymentRowId: string; providerId: string }[] };
    }
    const synced = changeVersion ?? now.changeVersion;
    if (mode === "upgrade") {
      if (now.offerId === next.id && now.syncedChangeVersion >= synced) {
        return { refreshQr: [] as { paymentRowId: string; providerId: string }[] }; // já aplicada (job repetido)
      }
      const upgradeDueAt = cycleChanges ? nextDueAt : null;
      await tx
        .update(appSubscription)
        .set({
          offerId: next.id,
          cycle: next.cycle,
          valueCents: next.priceCents,
          customValueCents: null,
          pendingOfferId: null,
          syncedChangeVersion: synced,
          asaasDirtySeq: 0,
          restoreDueDate: false,
          ...(upgradeDueAt ? { nextDueAt: upgradeDueAt } : {}),
        })
        .where(eq(appSubscription.id, sub.id));
      const repriced = await repricePendingCycles(tx, sub.id, next.id, next.priceCents);
      await enqueueSubscriptionNotice(tx, storeId, sub.id, "assinatura.alterada", {
        nextChargeAt: upgradeDueAt ?? now.nextDueAt,
        change: { offerId: next.id, cycle: next.cycle, effectiveAt: paidAt! },
      });
      return { refreshQr: repriced.refreshQr };
    }
    if (mode === "price") {
      // Só o valor das próximas cobranças: pedido de ciclo pendente e cobrança já gerada ficam como estão.
      await tx
        .update(appSubscription)
        .set({ syncedChangeVersion: synced, asaasDirtySeq: 0, restoreDueDate: false })
        .where(eq(appSubscription.id, sub.id));
      return { refreshQr: [] as { paymentRowId: string; providerId: string }[] };
    }
    if (mode === "revert") {
      await tx
        .update(appSubscription)
        .set({ syncedChangeVersion: synced, asaasDirtySeq: 0, restoreDueDate: false })
        .where(eq(appSubscription.id, sub.id));
      const keptCents = now.customValueCents ?? next.priceCents;
      const repriced = await repricePendingCycles(tx, sub.id, next.id, keptCents, now.customValueCents !== null);
      return { refreshQr: repriced.refreshQr };
    }
    if (now.pendingOfferId !== next.id) return { refreshQr: [] as { paymentRowId: string; providerId: string }[] };
    // Downgrade: se a cobrança do próximo ciclo já existe (pendente), a troca vale nela agora; senão marca sincronizado.
    const repriced = await repricePendingCycles(tx, sub.id, next.id, next.priceCents);
    if (repriced.count > 0) {
      await tx
        .update(appSubscription)
        .set({
          offerId: next.id,
          cycle: next.cycle,
          valueCents: next.priceCents,
          customValueCents: null,
          pendingOfferId: null,
          syncedChangeVersion: synced,
          asaasDirtySeq: 0,
          restoreDueDate: false,
        })
        .where(eq(appSubscription.id, sub.id));
    } else {
      await tx
        .update(appSubscription)
        .set({ syncedChangeVersion: synced, asaasDirtySeq: 0, restoreDueDate: false })
        .where(eq(appSubscription.id, sub.id));
    }
    return { refreshQr: repriced.refreshQr };
  });
  for (const item of post.refreshQr) {
    if (signal?.aborted) break;
    try {
      const qr = await pre.client.getPixQrCode(item.providerId);
      await withStore(storeId, (tx) =>
        tx
          .update(payment)
          .set({ pixCopyPaste: qr.payload, pixQrImage: qr.encodedImage })
          .where(and(eq(payment.id, item.paymentRowId), eq(payment.status, "PENDING"), eq(payment.amountCents, targetCents))),
      );
    } catch (e) {
      log.warn("app_subscription_change: falha ao atualizar QR Pix do ciclo reprecificado", {
        subscriptionId: sub.id,
        paymentRowId: item.paymentRowId,
        error: e,
      });
    }
  }
  log.info("troca de plano aplicada no Asaas", { subscriptionId: sub.id, mode });
};
