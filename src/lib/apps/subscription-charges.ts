// Cobranças de assinatura que chegam pelo webhook do Asaas (`payment.subscription`): não têm o pedido no
// `externalReference` (têm o da assinatura do funil). Este módulo descobre a que pedido a cobrança pertence, criando o
// pedido do ciclo quando é uma cobrança nova. Roda na transação do `payments.applyAsaasPayment` (papel `app`: o
// serviço `card` nunca chega aqui, ver `reconcileWithAsaas`). Só banco: o HTTP (reconsulta) já foi feito antes.
import { and, eq } from "drizzle-orm";
import type { Ctx } from "@/lib/actions/core";
import { randomToken } from "@/lib/crypto";
import { appSubscription, offer, orders, payment, type PreviousValue } from "@/lib/db/schema";
import { enqueue } from "@/lib/jobs";
import { log } from "@/lib/log";
import { addCycle, isCycle } from "./cycle";
import { currentAsaasAccountKey, ensureSubscriptionCancelEnqueued } from "./events";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SubscriptionChargeInput {
  paymentId: string;
  status: string;
  valueCents: number;
  /** Id da assinatura no Asaas (`payment.subscription`, reconsultado). */
  subscription: string;
  /** `externalReference` da assinatura no Asaas (reconsultada): o id da assinatura do funil. */
  subscriptionRef: string | null;
  /** Vencimento da cobrança (YYYY-MM-DD do Asaas), quando veio. */
  dueDate?: string | null;
}

/** O Pix do ciclo vai ao comprador até tantos dias antes do vencimento (o Asaas pode gerar a cobrança bem antes). */
export const CYCLE_PIX_NOTICE_DAYS = 5;

/** Data (meia-noite de São Paulo, 03:00 UTC) do `dueDate` do Asaas; `null` se não for uma data. */
export function asaasDateToDate(due: string | null | undefined): Date | null {
  if (!due || !/^\d{4}-\d{2}-\d{2}$/.test(due)) return null;
  const d = new Date(`${due}T03:00:00.000Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Quantos valores anteriores a assinatura guarda (cada mudança de valor acrescenta um; os de janela vencida saem). */
const MAX_PREVIOUS_VALUES = 6;

/**
 * Valores anteriores depois de uma mudança de valor personalizado em `now`: o valor de antes (`fromCents`) vale para as
 * cobranças que o Asaas já pode ter emitido, isto é, com vencimento até um ciclo depois do próximo vencimento (o Asaas
 * gera a cobrança com antecedência), com a folga de 2 dias usada no resto do módulo. Janelas já vencidas saem.
 */
export function withPreviousValue(
  sub: { previousValues: PreviousValue[]; nextDueAt: Date | null; cycle: string },
  fromCents: number,
  now: Date,
): PreviousValue[] {
  const base = sub.nextDueAt && sub.nextDueAt.getTime() > now.getTime() ? sub.nextDueAt : now;
  const dueUntil = new Date(addCycle(base, isCycle(sub.cycle) ? sub.cycle : "monthly").getTime() + 2 * 86_400_000).toISOString();
  const kept = sub.previousValues.filter((e) => Date.parse(e.dueUntil) >= now.getTime() && e.cents !== fromCents);
  return [...kept, { cents: fromCents, dueUntil }].slice(-MAX_PREVIOUS_VALUES);
}

/** Status que justificam abrir o pedido de um ciclo novo (o resto, numa cobrança desconhecida, é ignorado). */
const OPENS_CYCLE = new Set(["PENDING", "CONFIRMED", "RECEIVED", "RECEIVED_IN_CASH", "OVERDUE"]);

/**
 * O pedido da cobrança de assinatura `p`, ou o motivo para ignorá-la:
 * - assinatura desconhecida nesta loja (outra loja na mesma conta Asaas) → `assinatura_desconhecida`;
 * - cobrança já conhecida (linha `payment` com o mesmo id) → o pedido dela;
 * - 1º pedido da assinatura ainda sem pagamento → ele (a 1ª cobrança do cartão pode chegar antes do `card` gravar);
 * - senão, cobrança de um ciclo: cria o pedido do ciclo (`renewal`) e a linha da cobrança, idempotente pelo id da
 *   cobrança (índice único `payment_provider_id_unique`). Pix pendente: enfileira o envio do Pix ao comprador.
 * Liga a assinatura do Asaas à do funil (pela referência reconsultada) na primeira cobrança que chegar.
 */
export async function routeSubscriptionCharge(ctx: Ctx, p: SubscriptionChargeInput): Promise<{ orderId: string } | { skip: string }> {
  const { tx, storeId } = ctx;
  let [sub] = await tx
    .select()
    .from(appSubscription)
    .where(and(eq(appSubscription.storeId, storeId), eq(appSubscription.asaasSubscriptionId, p.subscription)))
    .for("update");
  if (!sub && p.subscriptionRef && UUID.test(p.subscriptionRef)) {
    const [byRef] = await tx
      .select()
      .from(appSubscription)
      .where(and(eq(appSubscription.storeId, storeId), eq(appSubscription.id, p.subscriptionRef)))
      .for("update");
    if (byRef && (byRef.asaasSubscriptionId === null || byRef.asaasSubscriptionId === p.subscription)) {
      const accountKey = byRef.asaasAccountKey ?? (await currentAsaasAccountKey(tx, storeId));
      if (byRef.asaasSubscriptionId === null) {
        await tx
          .update(appSubscription)
          .set({ asaasSubscriptionId: p.subscription, ...(accountKey ? { asaasAccountKey: accountKey } : {}) })
          .where(eq(appSubscription.id, byRef.id));
      }
      sub = { ...byRef, asaasSubscriptionId: p.subscription, asaasAccountKey: accountKey };
    }
  }
  // Assinatura já cancelada com id remoto ainda não removido no Asaas: garante o agendamento do DELETE na mesma transação.
  if (sub && sub.status === "cancelled" && sub.asaasSubscriptionId && sub.asaasCancelledAt === null) {
    await ensureSubscriptionCancelEnqueued(tx, storeId, sub.id);
  }

  // Pagamento já conhecido localmente: sempre aplica nele (inclusive estorno/chargeback após cancelamento/404 da assinatura).
  const [known] = await tx.select({ orderId: payment.orderId }).from(payment).where(and(eq(payment.provider, "asaas"), eq(payment.providerId, p.paymentId)));
  if (known) return { orderId: known.orderId };
  if (!sub) return { skip: "assinatura_desconhecida" };

  const [first] = await tx.select().from(orders).where(eq(orders.id, sub.firstOrderId));
  if (!first) return { skip: "assinatura_sem_pedido" };
  const due = asaasDateToDate(p.dueDate);
  // 1ª cobrança do cartão pode chegar antes do `card` gravar o `payment`: só casa com o 1º pedido quando o método é
  // cartão, o 1º pedido segue sem pagamento e o vencimento é compatível com a janela do 1º pedido (não outro ciclo).
  if (first.paidAt === null && sub.method === "card") {
    const compatibleDue =
      due !== null
        ? due.getTime() >= first.createdAt.getTime() - 2 * 86_400_000 &&
          due.getTime() <= (first.expiresAt?.getTime() ?? first.createdAt.getTime() + 86_400_000) + 2 * 86_400_000
        : Math.abs(Date.now() - first.createdAt.getTime()) <= 3 * 86_400_000;
    if (compatibleDue) return { orderId: first.id };
  }

  if (!OPENS_CYCLE.has(p.status)) return { skip: "cobranca_de_assinatura_ignorada" };
  // Assinatura encerrada ou ainda pendente (fora da janela do 1º pedido): só um pagamento de fato (dinheiro que entrou)
  // ainda vira pedido, para não perder pagamento real nem criar ciclo pendente/vencido para assinatura inativa.
  if (sub.status === "cancelled" && !["CONFIRMED", "RECEIVED", "RECEIVED_IN_CASH"].includes(p.status)) return { skip: "assinatura_cancelada" };
  if (sub.status === "pending" && !["CONFIRMED", "RECEIVED", "RECEIVED_IN_CASH"].includes(p.status)) return { skip: "assinatura_pendente" };
  if (!Number.isInteger(p.valueCents) || p.valueCents <= 0) return { skip: "valor_invalido" };

  // Valor contratado esperado (nunca copiar `p.valueCents` para `orders.totalCents`, para o webhook detectar valor menor).
  // Downgrade agendado só é consumido quando já foi sincronizado no Asaas e a cobrança corresponde à vigência e valor novos.
  let expectedCents = sub.valueCents;
  // Valor personalizado mudou depois de o Asaas gerar esta cobrança: ela continua valendo pelo valor de antes (a mudança
  // só vale para as próximas). Só um valor anterior exato, e com o vencimento dentro da janela gravada pela própria
  // mudança, é aceito no lugar do atual; sem vencimento não há como ligar a cobrança à mudança.
  let usesPrevious =
    p.valueCents !== sub.valueCents && due !== null && sub.previousValues.some((e) => e.cents === p.valueCents && due.getTime() <= Date.parse(e.dueUntil));
  if (usesPrevious) expectedCents = p.valueCents;
  if (sub.pendingOfferId && sub.syncedChangeVersion === sub.changeVersion) {
    const [next] = await tx.select({ priceCents: offer.priceCents, cycle: offer.cycle }).from(offer).where(eq(offer.id, sub.pendingOfferId));
    const dueOk = !due || !sub.nextDueAt || due.getTime() >= sub.nextDueAt.getTime() - 2 * 86_400_000;
    if (next && dueOk && p.valueCents === next.priceCents) {
      await tx
        .update(appSubscription)
        .set({ offerId: sub.pendingOfferId, pendingOfferId: null, valueCents: next.priceCents, customValueCents: null, ...(next.cycle ? { cycle: next.cycle } : {}) })
        .where(eq(appSubscription.id, sub.id));
      sub = { ...sub, offerId: sub.pendingOfferId, pendingOfferId: null, valueCents: next.priceCents, customValueCents: null, ...(next.cycle ? { cycle: next.cycle } : {}) };
      expectedCents = next.priceCents;
      usesPrevious = false;
    }
  }
  // Assinatura com valor personalizado (atual ou anterior) e cobrança acima de todo valor válido para ela: o pedido nunca
  // nasce com outro valor (o app seria avisado de menos do que foi pago). Fica no log; abaixo, o webhook barra (valor menor).
  if (p.valueCents > expectedCents && (sub.customValueCents !== null || sub.previousValues.length > 0)) {
    log.warn("cobrança de assinatura com valor acima do contratado; pedido não criado", {
      subscriptionId: sub.id,
      charged: p.valueCents,
      expected: expectedCents,
    });
    return { skip: "valor_divergente" };
  }
  // O pedido do ciclo é "valor personalizado" quando cobra o valor combinado (o atual, ou o anterior que não era o preço).
  const [current] = await tx.select({ priceCents: offer.priceCents }).from(offer).where(eq(offer.id, sub.offerId));
  const customPrice =
    (sub.customValueCents !== null && expectedCents === sub.customValueCents) || (usesPrevious && current !== undefined && expectedCents !== current.priceCents);
  const method = sub.method === "card" ? "card_asaas" : "pix_asaas";
  const [cycleOrder] = await tx
    .insert(orders)
    .values({
      storeId,
      publicId: randomToken(16),
      offerId: sub.offerId,
      customerId: sub.customerId,
      buyerName: first.buyerName,
      buyerPhone: first.buyerPhone,
      buyerCpf: first.buyerCpf,
      status: "pending",
      method,
      subtotalCents: expectedCents,
      totalCents: expectedCents,
      // Ciclo não expira pelo relógio do funil: quem diz que venceu é o Asaas (OVERDUE).
      expiresAt: null,
      cycleDueAt: due,
      // A origem do ciclo é a da compra original (campanha que trouxe o cliente).
      firstTouch: first.firstTouch,
      lastTouch: first.lastTouch,
      ref: first.ref,
      fbc: first.fbc,
      fbp: first.fbp,
      clientIp: first.clientIp,
      userAgent: first.userAgent,
      appAccount: sub.account,
      appSubscriptionId: sub.id,
      renewal: true,
      customPrice,
    })
    .returning({ id: orders.id });
  await tx
    .insert(payment)
    .values({ storeId, orderId: cycleOrder!.id, provider: "asaas", providerId: p.paymentId, status: p.status, amountCents: p.valueCents, raw: { subscription: p.subscription } })
    .onConflictDoNothing();
  if (method === "pix_asaas" && p.status === "PENDING") {
    // O e-mail com o Pix sai alguns dias antes do vencimento (ou já, se o vencimento estiver perto).
    const runAt = due ? new Date(Math.max(Date.now(), due.getTime() - CYCLE_PIX_NOTICE_DAYS * 86_400_000)) : undefined;
    await enqueue(tx, { storeId, type: "app_subscription_pix", payload: { orderId: cycleOrder!.id, dueDate: p.dueDate ?? null }, runAt });
  }
  log.info("cobrança de ciclo da assinatura virou pedido", { subscriptionId: sub.id, orderId: cycleOrder!.id, status: p.status });
  return { orderId: cycleOrder!.id };
}
