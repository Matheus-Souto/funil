import { notFound } from "next/navigation";
import { runAction } from "@/lib/actions/core";
import { hasPermission } from "@/lib/actions/permissions";
import { listSubscriptions } from "@/lib/apps/subscriptions";
import { requirePanelActor } from "@/lib/auth/session";
import { dateTimeShortSP } from "@/lib/format";
import { Art, PageHead } from "../../blocks";
import s from "../../panel.module.css";
import { SubscriptionsTable, type SubscriptionTableRow } from "./subscriptions-table";

export const dynamic = "force-dynamic";
export const metadata = { title: "Assinaturas" };

/** Assinaturas dos apps (renovação automática): status, próxima cobrança e cancelar. Sem dados do comprador. */
export default async function SubscriptionsPage() {
  const panel = await requirePanelActor();
  if (!hasPermission(panel.actor.role, "orders.read")) notFound();
  const call = { ...panel, origin: "panel" as const };
  const list = await runAction(listSubscriptions, call, { limit: 200 });
  const rows: SubscriptionTableRow[] = list.map((x) => ({
    id: x.id,
    publicId: x.publicId,
    offerName: x.offerName,
    accountHash: x.accountHash,
    method: x.method === "card" ? "Cartão" : "Pix",
    cycle: x.cycle === "yearly" ? "Anual" : "Mensal",
    cents: x.valueCents,
    offerCents: x.customValue ? x.offerPriceCents : null,
    status: x.status,
    paidCycles: x.paidCycles,
    nextText: x.status === "cancelled" || !x.nextDueAt ? "—" : dateTimeShortSP(new Date(x.nextDueAt)),
    createdTs: new Date(x.createdAt).getTime(),
  }));
  return (
    <>
      <PageHead title="Assinaturas" />
      {rows.length === 0 ? (
        <section className={`${s.card} ${s.empty}`}>
          <Art name="pedidos" />
          <h2>Nenhuma assinatura ainda</h2>
          <p>Quando um comprador escolher a renovação automática num plano do app, a assinatura aparece aqui.</p>
        </section>
      ) : (
        <SubscriptionsTable rows={rows} canCancel={hasPermission(panel.actor.role, "orders.refund")} />
      )}
    </>
  );
}
