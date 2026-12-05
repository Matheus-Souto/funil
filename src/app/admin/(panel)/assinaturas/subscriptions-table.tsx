"use client";

// Tabela das assinaturas (Arc). Cancelar pede confirmação: o app é avisado e a assinatura sai do Asaas.
import { useState } from "react";
import { X } from "lucide-react";
import { SortableDataTable } from "@/components/arc/sortable-data-table/sortable-data-table";
import { brl } from "@/lib/format";
import { Badge } from "../../blocks";
import s from "../../panel.module.css";
import { Dialog, Live, useActionRunner } from "../../ui";
import { cancelSubscriptionAction } from "../actions";

export interface SubscriptionTableRow extends Record<string, unknown> {
  id: string;
  publicId: string;
  offerName: string;
  accountHash: string;
  method: string;
  cycle: string;
  cents: number;
  /** Valor personalizado: o preço da oferta, mostrado ao lado do valor cobrado. */
  offerCents: number | null;
  status: "pending" | "active" | "overdue" | "cancelled";
  paidCycles: number;
  nextText: string;
  createdTs: number;
}

const STATUS: Record<SubscriptionTableRow["status"], { label: string; tone: "success" | "warning" | "neutral" | "info" }> = {
  pending: { label: "Aguardando 1º pagamento", tone: "info" },
  active: { label: "Ativa", tone: "success" },
  overdue: { label: "Atrasada", tone: "warning" },
  cancelled: { label: "Cancelada", tone: "neutral" },
};

export function SubscriptionsTable({ rows, canCancel }: { rows: SubscriptionTableRow[]; canCancel: boolean }) {
  const run = useActionRunner();
  const [target, setTarget] = useState<SubscriptionTableRow | null>(null);
  return (
    <>
      <Live msg={run.msg} />
      <div className={s.arcTable}>
        <SortableDataTable<SubscriptionTableRow>
          rows={rows}
          rowKey="id"
          caption="Assinaturas"
          emptyMessage="Nenhuma assinatura"
          defaultSort={{ key: "createdTs", direction: "desc" }}
          columns={[
            {
              key: "offerName",
              label: "Plano",
              render: (_, r) => (
                <span className={s.leadCell}>
                  <b>{r.offerName}</b>
                  <small className={s.mono}>{r.publicId}</small>
                </span>
              ),
            },
            { key: "accountHash", label: "Conta", render: (_, r) => <span className={s.mono}>{r.accountHash}</span> },
            { key: "method", label: "Método" },
            { key: "cycle", label: "Ciclo" },
            {
              key: "cents",
              label: "Valor",
              numeric: true,
              render: (_, r) =>
                r.offerCents !== null ? (
                  <span className={s.leadCell}>
                    <b className={s.nowrap}>{brl(r.cents)}</b>
                    <small className={s.nowrap}>Personalizado · oferta {brl(r.offerCents)}</small>
                  </span>
                ) : (
                  <span className={s.nowrap}>{brl(r.cents)}</span>
                ),
            },
            { key: "paidCycles", label: "Ciclos pagos", numeric: true },
            { key: "nextText", label: "Próxima cobrança", render: (_, r) => <span className={s.nowrap}>{r.nextText}</span> },
            { key: "status", label: "Status", render: (_, r) => <Badge tone={STATUS[r.status].tone}>{STATUS[r.status].label}</Badge> },
            {
              key: "id",
              label: "Ações",
              render: (_, r) =>
                r.status !== "cancelled" && canCancel ? (
                  <button type="button" className={s.iconBtn} aria-label={`Cancelar a renovação de ${r.offerName}`} onClick={() => setTarget(r)}>
                    <X size={16} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                ) : null,
            },
          ]}
        />
      </div>
      <Dialog
        open={target !== null}
        onClose={() => setTarget(null)}
        title="Cancelar a renovação?"
        tone="danger"
        footer={
          <>
            <button type="button" className={s.btn} onClick={() => setTarget(null)}>
              Manter
            </button>
            <button
              type="button"
              className={`${s.btn} ${s.btnDanger}`}
              disabled={run.pending}
              onClick={() => {
                const id = target!.id;
                setTarget(null);
                void run.run(() => cancelSubscriptionAction(id));
              }}
            >
              Cancelar renovação
            </button>
          </>
        }
      >
        <p>Não haverá novas cobranças. O app é avisado e o período já pago continua valendo nele.</p>
      </Dialog>
    </>
  );
}
