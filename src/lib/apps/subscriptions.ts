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
// - `apps.cancelSubscription` e `apps.changeSubscription` (API do app), `subscriptions.list` e `subscriptions.cancel`
//   (painel e MCP).
//
// Nenhum HTTP dentro de transação. Nada de dado pessoal no log (só ids).
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { ActionError, defineAction, type Ctx } from "@/lib/actions/core";
import { sha256 } from "@/lib/crypto";
import { withStore, type Tx } from "@/lib/db/client";
import { appSubscription, customer, offer, orders, payment, store } from "@/lib/db/schema";
import { storeAddrCols, storeBaseUrl } from "@/lib/delivery/links";
import { sendMail } from "@/lib/delivery/mailer";
import { cyclePixEmail } from "@/lib/delivery/templates";
import { enqueue, type JobHandler } from "@/lib/jobs";
import { log } from "@/lib/log";
import { transitionOrder } from "@/lib/orders/state";
import { asaasClientFor, asaasDueDate, centsToReais } from "@/lib/payments/asaas/client";
import { buyerOf, ensureAsaasCustomer } from "@/lib/payments/asaas/pix";
import { accountSchema } from "./trials";
import { ASAAS_CYCLE, addCycle, isCycle } from "./cycle";
import { enqueueSubscriptionNotice, type SubscriptionCancelReason } from "./events";
import { asaasDateToDate } from "./subscription-charges";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SUBSCRIPTION_NOT_FOUND_MESSAGE = "Assinatura não encontrada";
export const PLAN_OFFER_NOT_FOUND_MESSAGE = "Oferta de plano não encontrada";
export const DOWNGRADE_PRICE_MESSAGE = "A oferta da troca agendada precisa ter preço menor que o plano atual";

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
  const open = await ctx.tx
    .select({ id: orders.id })
    .from(orders)
    .where(and(eq(orders.appSubscriptionId, sub.id), eq(orders.renewal, true), eq(orders.status, "pending")))
    .for("update");
  for (const o of open) await transitionOrder(ctx, o.id, "expired", "assinatura cancelada");
  if (announced) await enqueueSubscriptionNotice(ctx.tx, ctx.storeId, sub.id, "assinatura.cancelada", { reason });
  if (sub.asaasSubscriptionId) await enqueue(ctx.tx, { storeId: ctx.storeId, type: "app_subscription_cancel", payload: { subscriptionId: sub.id } });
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
  status: "pending" | "active" | "overdue" | "cancelled";
  nextDueAt: string | null;
  cancelReason: string | null;
  cancelledAt: string | null;
  createdAt: string;
  paidCycles: number;
}

export const listSubscriptions = defineAction({
  name: "subscriptions.list",
  description: "Lista as assinaturas (renovação automática) da loja, mais recentes primeiro: plano, método, ciclo, valor, status e próxima cobrança. Sem dados do comprador.",
  input: z.object({ status: z.enum(["pending", "active", "overdue", "cancelled"]).optional(), limit: z.number().int().min(1).max(200).default(100) }),
  permission: "orders.read",
  audit: false,
  async run(ctx, input): Promise<SubscriptionRow[]> {
    const rows = await ctx.tx
      .select({ s: appSubscription, offerName: offer.name, appCode: offer.appCode })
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
    return rows.map(({ s, offerName, appCode }) => ({
      id: s.id,
      publicId: s.publicId,
      offerName,
      appCode,
      accountHash: sha256(s.account).slice(0, 8),
      method: s.method as "pix" | "card",
      cycle: s.cycle as "monthly" | "yearly",
      valueCents: s.valueCents,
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

/** Job `app_subscription_start`: cria a assinatura PIX no Asaas depois do 1º pagamento e a ativa. */
export const appSubscriptionStartJob: JobHandler = async (j) => {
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
    if (!first?.paidAt) return null;
    return { sub, first, cycle: sub.cycle, client: await asaasClientFor(tx, storeId) };
  });
  if (!pre) return;
  const { sub, first, cycle, client } = pre;
  const nextDueAt = addCycle(first.paidAt!, cycle);
  // Idempotente: uma tentativa anterior pode ter criado a assinatura e perdido a resposta.
  let asaasId = (await client.listSubscriptionsByExternalReference(sub.id)).find((s) => !isGone(s))?.id ?? null;
  if (!asaasId) {
    const asaasCustomer = await ensureAsaasCustomer({ storeId }, first.customerId, buyerOf(first));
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
  const cancelled = await withStore(storeId, async (tx) => {
    const [now] = await tx.select().from(appSubscription).where(eq(appSubscription.id, sub.id)).for("update");
    if (!now) return true;
    if (now.status === "cancelled") {
      // Cancelada enquanto o Asaas criava: a assinatura de lá também sai.
      await tx.update(appSubscription).set({ asaasSubscriptionId: asaasId }).where(eq(appSubscription.id, sub.id));
      await enqueue(tx, { storeId, type: "app_subscription_cancel", payload: { subscriptionId: sub.id } });
      return true;
    }
    if (now.status !== "pending") return false;
    await tx.update(appSubscription).set({ status: "active", asaasSubscriptionId: asaasId, nextDueAt }).where(eq(appSubscription.id, sub.id));
    await enqueueSubscriptionNotice(tx, storeId, sub.id, "assinatura.criada", { nextChargeAt: nextDueAt });
    return false;
  });
  log.info("assinatura Pix criada no Asaas", { subscriptionId: sub.id, cancelled });
};

/** Job `app_subscription_pix`: QR do Pix do ciclo guardado e e-mail ao comprador com o link do pedido. */
export const appSubscriptionPixJob: JobHandler = async (j) => {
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
    if (!o || o.o.status !== "pending" || o.o.method !== "pix_asaas" || !o.o.renewal) return null;
    const [p] = await tx.select().from(payment).where(and(eq(payment.orderId, orderId), eq(payment.provider, "asaas"), eq(payment.status, "PENDING")));
    if (!p?.providerId) return null;
    const [st] = await tx.select({ ...storeAddrCols, name: store.name, brandColor: store.brandColor }).from(store).where(eq(store.id, storeId));
    return { ...o, paymentRowId: p.id, providerId: p.providerId, hasQr: Boolean(p.pixCopyPaste), st: st!, client: await asaasClientFor(tx, storeId) };
  });
  if (!pre) return;
  if (!pre.hasQr) {
    const qr = await pre.client.getPixQrCode(pre.providerId);
    await withStore(storeId, (tx) => tx.update(payment).set({ pixCopyPaste: qr.payload, pixQrImage: qr.encodedImage }).where(eq(payment.id, pre.paymentRowId)));
  }
  const msg = cyclePixEmail({
    storeName: pre.st.name,
    brandColor: pre.st.brandColor,
    buyerName: pre.o.buyerName ?? pre.name,
    planName: pre.offerName,
    totalCents: pre.o.totalCents,
    dueDate: due,
    payUrl: `${storeBaseUrl(pre.st)}/o/${encodeURIComponent(pre.o.publicId)}`,
  });
  await sendMail(storeId, { to: pre.email, ...msg }, { idempotencyKey: `cycle-pix:${orderId}` });
  log.info("Pix do ciclo enviado ao comprador", { orderId });
};

/** Job `app_subscription_cancel`: remove a assinatura no Asaas (uma vez; 404 lá conta como removida). */
export const appSubscriptionCancelJob: JobHandler = async (j) => {
  const storeId = j.storeId;
  const subscriptionId = idOf(j.payload, "subscriptionId");
  if (!storeId || !subscriptionId) {
    log.error("app_subscription_cancel: payload inválido; job descartado", { id: j.id });
    return;
  }
  const pre = await withStore(storeId, async (tx) => {
    const [sub] = await tx.select().from(appSubscription).where(eq(appSubscription.id, subscriptionId));
    if (!sub || sub.status !== "cancelled" || !sub.asaasSubscriptionId || sub.asaasCancelledAt) return null;
    return { asaasId: sub.asaasSubscriptionId, client: await asaasClientFor(tx, storeId) };
  });
  if (!pre) return;
  try {
    await pre.client.deleteSubscription(pre.asaasId);
  } catch (e) {
    if (!notFoundAtAsaas(e)) throw e;
  }
  await withStore(storeId, (tx) => tx.update(appSubscription).set({ asaasCancelledAt: new Date() }).where(eq(appSubscription.id, subscriptionId)));
  log.info("assinatura removida no Asaas", { subscriptionId });
};

// ---- troca de plano ------------------------------------------------------------------------------------------------

const planOfferInput = z.string().regex(/^[a-z0-9-]{3,60}$/, "Use 3 a 60 caracteres: letras minúsculas, números e hífen");

/**
 * Downgrade agendado (§7.2 do contrato): a partir da próxima cobrança, a assinatura usa o valor e o ciclo da oferta
 * nova. Idempotente (a mesma oferta de novo não muda nada); outra oferta substitui a pendente; a oferta atual desfaz.
 * O Asaas é atualizado pelo job (`app_subscription_change`); o app recebe `assinatura.alterada` com `a_partir_de` = a
 * próxima cobrança.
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
    if (!o || o.cycle === null) throw new ActionError("not_found", PLAN_OFFER_NOT_FOUND_MESSAGE);
    const at = sub.nextDueAt;
    if (o.id === sub.offerId) {
      // Desfazer: só se havia troca pendente (senão, nada a fazer).
      if (sub.pendingOfferId) {
        await ctx.tx.update(appSubscription).set({ pendingOfferId: null }).where(eq(appSubscription.id, sub.id));
        await enqueue(ctx.tx, { storeId: ctx.storeId, type: "app_subscription_change", payload: { subscriptionId: sub.id, offerId: o.id, mode: "revert" } });
        await enqueueSubscriptionNotice(ctx.tx, ctx.storeId, sub.id, "assinatura.alterada", { nextChargeAt: at, change: { offerId: o.id, effectiveAt: at ?? new Date() } });
      }
      return { status: "desfeita", a_partir_de: null };
    }
    if (o.priceCents >= sub.valueCents) throw new ActionError("invalid_input", DOWNGRADE_PRICE_MESSAGE);
    if (sub.pendingOfferId !== o.id) {
      await ctx.tx.update(appSubscription).set({ pendingOfferId: o.id }).where(eq(appSubscription.id, sub.id));
      await enqueue(ctx.tx, { storeId: ctx.storeId, type: "app_subscription_change", payload: { subscriptionId: sub.id, offerId: o.id, mode: "downgrade" } });
      await enqueueSubscriptionNotice(ctx.tx, ctx.storeId, sub.id, "assinatura.alterada", { nextChargeAt: at, change: { offerId: o.id, effectiveAt: at ?? new Date() } });
    }
    return { status: "agendada", a_partir_de: at?.toISOString() ?? null };
  },
});

/** Pedidos de ciclo ainda pendentes da assinatura passam a cobrar a oferta e o valor novos (a cobrança do Asaas também). */
async function repricePendingCycles(tx: Tx, subscriptionId: string, offerId: string, valueCents: number): Promise<number> {
  const open = await tx
    .select({ id: orders.id })
    .from(orders)
    .where(and(eq(orders.appSubscriptionId, subscriptionId), eq(orders.renewal, true), eq(orders.status, "pending")))
    .for("update");
  for (const o of open) {
    await tx.update(orders).set({ offerId, subtotalCents: valueCents, totalCents: valueCents }).where(eq(orders.id, o.id));
    await tx.update(payment).set({ amountCents: valueCents }).where(and(eq(payment.orderId, o.id), eq(payment.provider, "asaas"), eq(payment.status, "PENDING")));
  }
  return open.length;
}

/** Job `app_subscription_change`: troca de plano na assinatura do Asaas (upgrade na hora; downgrade e desfazer agendados). */
export const appSubscriptionChangeJob: JobHandler = async (j) => {
  const storeId = j.storeId;
  const subscriptionId = idOf(j.payload, "subscriptionId");
  const p = (j.payload ?? {}) as { offerId?: unknown; orderId?: unknown; mode?: unknown };
  const offerId = typeof p.offerId === "string" && UUID.test(p.offerId) ? p.offerId : null;
  const mode = p.mode === "upgrade" || p.mode === "downgrade" || p.mode === "revert" ? p.mode : null;
  if (!storeId || !subscriptionId || !offerId || !mode) {
    log.error("app_subscription_change: payload inválido; job descartado", { id: j.id });
    return;
  }
  const pre = await withStore(storeId, async (tx) => {
    const [sub] = await tx.select().from(appSubscription).where(eq(appSubscription.id, subscriptionId));
    const [o] = await tx.select({ id: offer.id, priceCents: offer.priceCents, cycle: offer.cycle }).from(offer).where(eq(offer.id, offerId));
    if (!sub || !o || !isCycle(o.cycle) || !sub.asaasSubscriptionId || sub.status === "cancelled" || sub.status === "pending") return null;
    // Agendada e já substituída (ou desfeita) por outra troca: esta não vale mais.
    if (mode === "downgrade" && sub.pendingOfferId !== offerId) return null;
    if (mode === "revert" && (sub.pendingOfferId !== null || sub.offerId !== offerId)) return null;
    let paidAt: Date | null = null;
    if (mode === "upgrade") {
      const orderId = typeof p.orderId === "string" && UUID.test(p.orderId) ? p.orderId : null;
      const [order] = orderId ? await tx.select({ paidAt: orders.paidAt }).from(orders).where(eq(orders.id, orderId)) : [];
      paidAt = order?.paidAt ?? null;
      if (!paidAt) return null;
    }
    return { sub, offer: { ...o, cycle: o.cycle }, paidAt, client: await asaasClientFor(tx, storeId) };
  });
  if (!pre) return;
  const { sub, offer: next, paidAt } = pre;
  const cycleChanges = next.cycle !== sub.cycle;
  // Upgrade com troca de ciclo (mensal → anual): o ciclo novo começa agora (próximo vencimento um ciclo depois do pagamento).
  const nextDueAt = mode === "upgrade" && cycleChanges ? addCycle(paidAt!, next.cycle) : null;
  await pre.client.updateSubscription(sub.asaasSubscriptionId!, {
    value: centsToReais(next.priceCents),
    updatePendingPayments: true,
    ...(cycleChanges ? { cycle: ASAAS_CYCLE[next.cycle] } : {}),
    ...(nextDueAt ? { nextDueDate: asaasDueDate(nextDueAt) } : {}),
  });
  await withStore(storeId, async (tx) => {
    const [now] = await tx.select().from(appSubscription).where(eq(appSubscription.id, sub.id)).for("update");
    if (!now || now.status === "cancelled") return;
    if (mode === "upgrade") {
      if (now.offerId === next.id) return; // já aplicada (job repetido)
      await tx
        .update(appSubscription)
        .set({ offerId: next.id, cycle: next.cycle, valueCents: next.priceCents, pendingOfferId: null, ...(nextDueAt ? { nextDueAt } : {}) })
        .where(eq(appSubscription.id, sub.id));
      await repricePendingCycles(tx, sub.id, next.id, next.priceCents);
      await enqueueSubscriptionNotice(tx, storeId, sub.id, "assinatura.alterada", { nextChargeAt: nextDueAt ?? now.nextDueAt, change: { offerId: next.id, effectiveAt: paidAt! } });
      return;
    }
    if (mode === "revert") return;
    if (now.pendingOfferId !== next.id) return;
    // Downgrade: se a cobrança do próximo ciclo já existe (pendente), a troca vale nela agora.
    if ((await repricePendingCycles(tx, sub.id, next.id, next.priceCents)) > 0) {
      await tx.update(appSubscription).set({ offerId: next.id, cycle: next.cycle, valueCents: next.priceCents, pendingOfferId: null }).where(eq(appSubscription.id, sub.id));
    }
  });
  log.info("troca de plano aplicada no Asaas", { subscriptionId: sub.id, mode });
};
