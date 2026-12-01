// Ciclo de cobrança das ofertas de app (`monthly` | `yearly`): até quando um pagamento cobre o plano e o ciclo do Asaas.
// Módulo puro.

export type Cycle = "monthly" | "yearly";

export const isCycle = (v: unknown): v is Cycle => v === "monthly" || v === "yearly";

/** Ciclo da assinatura no Asaas. */
export const ASAAS_CYCLE: Record<Cycle, "MONTHLY" | "YEARLY"> = { monthly: "MONTHLY", yearly: "YEARLY" };

/** Como o app vê o ciclo (`dados.ciclo`). */
export const CYCLE_LABEL: Record<Cycle, "mensal" | "anual"> = { monthly: "mensal", yearly: "anual" };

/**
 * Fim do período coberto por um pagamento feito em `from`: um mês ou um ano depois, no mesmo horário (UTC). Dia que não
 * existe no mês de destino (31/01 + 1 mês) vira o último dia daquele mês (28 ou 29/02).
 */
export function addCycle(from: Date, cycle: Cycle): Date {
  const months = cycle === "monthly" ? 1 : 12;
  const y = from.getUTCFullYear();
  const m = from.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const d = Math.min(from.getUTCDate(), lastDay);
  return new Date(Date.UTC(y, m, d, from.getUTCHours(), from.getUTCMinutes(), from.getUTCSeconds(), from.getUTCMilliseconds()));
}
