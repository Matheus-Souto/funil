// Assinatura pendente criada no checkout (o comprador escolheu "Renovação automática"). Módulo leve, só banco: o
// `checkout.start` o importa. Ela vira `active` quando o 1º pedido é confirmado (`events.ts`, `activateOnConfirmed`).
import { and, eq } from "drizzle-orm";
import type { Ctx } from "@/lib/actions/core";
import { randomToken } from "@/lib/crypto";
import { appSubscription, integration, orders, type offer } from "@/lib/db/schema";

type OfferRow = typeof offer.$inferSelect;
type OrderRow = typeof orders.$inferSelect;

/** Id público da assinatura (o que o app recebe em `dados.assinatura` e manda no cancelamento). */
export const newSubscriptionPublicId = (): string => `ass_${randomToken(16)}`;

/** Cria a assinatura `pending` do pedido e liga o pedido a ela, na transação do checkout. */
export async function createPendingSubscription(
  tx: Ctx["tx"],
  storeId: string,
  p: { order: OrderRow; offer: OfferRow; account: string; method: "pix" | "card" },
): Promise<{ id: string; cycle: "monthly" | "yearly" }> {
  const cycle = p.offer.cycle === "yearly" ? "yearly" : "monthly";
  const [conn] = await tx
    .select({ config: integration.config })
    .from(integration)
    .where(and(eq(integration.storeId, storeId), eq(integration.kind, "asaas")));
  const rawKey = (conn?.config as { accountKey?: unknown } | undefined)?.accountKey;
  const asaasAccountKey = typeof rawKey === "string" && rawKey ? rawKey : null;
  const [row] = await tx
    .insert(appSubscription)
    .values({
      storeId,
      publicId: newSubscriptionPublicId(),
      offerId: p.offer.id,
      account: p.account,
      customerId: p.order.customerId,
      firstOrderId: p.order.id,
      method: p.method,
      cycle,
      valueCents: p.order.totalCents,
      // Valor personalizado do 1º pedido: as renovações saem com ele (até o app mudar ou uma troca de plano).
      customValueCents: p.order.customPrice ? p.order.totalCents : null,
      status: "pending",
      asaasAccountKey,
    })
    .returning({ id: appSubscription.id });
  await tx.update(orders).set({ appSubscriptionId: row!.id }).where(eq(orders.id, p.order.id));
  return { id: row!.id, cycle };
}
