"use client";

// Cobrança de uma oferta de app (fase 2): ciclo do plano, renovação automática opcional, oferta par (seletor
// Mensal/Anual no checkout), valor personalizado por cliente e preço por quantidade com faixas. Salva por
// `offers.setAppBilling` (a regra fica lá).
import { useId, useState } from "react";
import { MoneyInput } from "@/components/arc/money-input/money-input";
import { Select } from "@/components/arc/select/select";
import { Switch } from "@/components/arc/switch/switch";
import { brl } from "@/lib/format";
import { setOfferAppBillingAction } from "../../actions";
import { Live, useActionRunner } from "../../../ui";
import s from "../../../panel.module.css";

export interface AppBilling {
  id: string;
  cycle: "monthly" | "yearly" | null;
  recurrence: "none" | "optional";
  quantity: { min: number; max: number; tiers: { min: number; unitCents: number }[] } | null;
  pairOfferId: string | null;
  allowCustomPrice: boolean;
  hasOrders: boolean;
}

export interface PairOption {
  id: string;
  name: string;
}

const NONE = "nenhum";

export function AppBillingCard({ initial, pairOptions, canWrite }: { initial: AppBilling; pairOptions: PairOption[]; canWrite: boolean }) {
  const id = useId();
  const run = useActionRunner();
  const [cycle, setCycle] = useState<string>(initial.cycle ?? NONE);
  const [recurrence, setRecurrence] = useState(initial.recurrence === "optional");
  const [pair, setPair] = useState<string>(initial.pairOfferId ?? NONE);
  const [customPrice, setCustomPrice] = useState(initial.allowCustomPrice);
  const [byQuantity, setByQuantity] = useState(initial.quantity !== null);
  const [min, setMin] = useState(String(initial.quantity?.min ?? 1));
  const [max, setMax] = useState(String(initial.quantity?.max ?? 9999));
  const [tiers, setTiers] = useState(initial.quantity?.tiers ?? [{ min: 1, unitCents: 100 }]);
  const plan = cycle !== NONE;

  function save() {
    const quantity = byQuantity && !plan ? { min: Number(min), max: Number(max), tiers } : null;
    void run.run(
      () =>
        setOfferAppBillingAction({
          id: initial.id,
          cycle: plan ? cycle : null,
          recurrence: plan && recurrence ? "optional" : "none",
          quantity,
          pairOfferId: plan && pair !== NONE ? pair : null,
          allowCustomPrice: plan && customPrice,
        }),
      { ok: "Cobrança salva." },
    );
  }

  const setTier = (i: number, patch: Partial<{ min: number; unitCents: number }>) => setTiers((cur) => cur.map((t, j) => (j === i ? { ...t, ...patch } : t)));

  return (
    <section className={s.card} aria-labelledby={`${id}-title`}>
      <div className={s.cardHead}>
        <h2 id={`${id}-title`}>Cobrança no app</h2>
      </div>
      <fieldset disabled={!canWrite || run.pending} className={`${s.settingsFieldset} ${s.setCard}`}>
        <div className={s.setRow}>
          <div className={s.setText}>
            <h3 id={`${id}-ciclo-t`}>Ciclo do plano</h3>
            <p id={`${id}-ciclo-d`}>
              Quanto tempo um pagamento cobre. O app recebe o fim do período em cada aviso.
              {initial.hasOrders ? " Não muda depois da primeira venda." : ""}
            </p>
          </div>
          <Select
            className={s.arcField}
            label="Ciclo"
            value={cycle}
            onValueChange={(v) => setCycle(v)}
            disabled={initial.hasOrders}
            options={[
              { value: NONE, label: "Sem ciclo (pacote)" },
              { value: "monthly", label: "Mensal" },
              { value: "yearly", label: "Anual" },
            ]}
          />
        </div>
        {plan ? (
          <>
            <div className={s.setRowSwitch}>
              <div className={s.setText}>
                <h3 id={`${id}-renova-t`}>Renovação automática</h3>
                <p id={`${id}-renova-d`}>O comprador escolhe no checkout entre renovar sozinho (cartão ou Pix por e-mail) e pagar só o período.</p>
              </div>
              <Switch checked={recurrence} onCheckedChange={setRecurrence} aria-labelledby={`${id}-renova-t`} aria-describedby={`${id}-renova-d`} />
            </div>
            <div className={s.setRow}>
              <div className={s.setText}>
                <h3 id={`${id}-par-t`}>Oferta par</h3>
                <p id={`${id}-par-d`}>O outro período do mesmo plano. O checkout mostra o seletor Mensal/Anual.</p>
              </div>
              <Select
                className={s.arcField}
                label="Oferta par"
                value={pair}
                onValueChange={setPair}
                options={[{ value: NONE, label: "Nenhuma" }, ...pairOptions.map((o) => ({ value: o.id, label: o.name }))]}
              />
            </div>
            <div className={s.setRowSwitch}>
              <div className={s.setText}>
                <h3 id={`${id}-valor-t`}>Valor personalizado</h3>
                <p id={`${id}-valor-d`}>
                  O app pode cobrar de um cliente um valor combinado, menor que o preço, também nas renovações. O painel mostra o valor e o
                  preço da oferta.
                </p>
              </div>
              <Switch checked={customPrice} onCheckedChange={setCustomPrice} aria-labelledby={`${id}-valor-t`} aria-describedby={`${id}-valor-d`} />
            </div>
          </>
        ) : (
          <div className={s.setRowSwitch}>
            <div className={s.setText}>
              <h3 id={`${id}-qtd-t`}>Preço por quantidade</h3>
              <p id={`${id}-qtd-d`}>O app manda a quantidade e o funil calcula o total pelas faixas (a maior faixa alcançada vale).</p>
            </div>
            <Switch checked={byQuantity} onCheckedChange={setByQuantity} disabled={initial.hasOrders && initial.quantity !== null} aria-labelledby={`${id}-qtd-t`} aria-describedby={`${id}-qtd-d`} />
          </div>
        )}
        {!plan && byQuantity ? (
          <div className={s.stack}>
            <div className={s.grid2}>
              <label className={s.field}>
                <span className={s.label}>Quantidade mínima</span>
                <input className={s.input} inputMode="numeric" value={min} onChange={(e) => setMin(e.target.value.replace(/\D/g, ""))} />
              </label>
              <label className={s.field}>
                <span className={s.label}>Quantidade máxima</span>
                <input className={s.input} inputMode="numeric" value={max} onChange={(e) => setMax(e.target.value.replace(/\D/g, ""))} />
              </label>
            </div>
            {tiers.map((t, i) => (
              <div key={i} className={s.grid2}>
                <label className={s.field}>
                  <span className={s.label}>A partir de</span>
                  <input className={s.input} inputMode="numeric" value={String(t.min)} onChange={(e) => setTier(i, { min: Number(e.target.value.replace(/\D/g, "") || 0) })} />
                </label>
                <MoneyInput className={s.arcField} label="Preço de cada" value={t.unitCents} onValueChange={(v) => setTier(i, { unitCents: v ?? 0 })} />
              </div>
            ))}
            <p className={s.muted} style={{ margin: 0, fontSize: 13 }}>
              Ex.: 25 unidades na faixa de {brl(tiers.at(-1)?.unitCents ?? 0)} saem por {brl((tiers.at(-1)?.unitCents ?? 0) * 25)}.
            </p>
            <div className={s.formActions}>
              <button type="button" className={s.btn} onClick={() => setTiers((cur) => [...cur, { min: (cur.at(-1)?.min ?? 0) + 10, unitCents: cur.at(-1)?.unitCents ?? 100 }])}>
                Adicionar faixa
              </button>
              {tiers.length > 1 ? (
                <button type="button" className={s.btn} onClick={() => setTiers((cur) => cur.slice(0, -1))}>
                  Remover última faixa
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </fieldset>
      <div className={s.formActions}>
        <button type="button" className={`${s.btn} ${s.btnPrimary}`} onClick={save} disabled={!canWrite || run.pending}>
          Salvar cobrança
        </button>
        <Live msg={run.msg} />
      </div>
    </section>
  );
}
