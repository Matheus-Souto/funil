// Preço por faixa das ofertas de quantidade (créditos): o app manda a `quantidade` e o funil calcula o total. Faixas
// `[{min, unitCents}]`: vale a de maior `min` que não passa da quantidade; total = quantidade × preço unitário. Também os
// limites do valor personalizado dos planos. Tudo em centavos inteiros. Módulo puro (o checkout no navegador mostra o
// mesmo cálculo; quem cobra é sempre o servidor).
import { z } from "zod";

export interface PriceTier {
  /** Quantidade mínima a partir da qual esta faixa vale (≥ 1). */
  min: number;
  /** Preço de cada item nesta faixa, em centavos (> 0). */
  unitCents: number;
}

/** Teto do total de um pedido (o mesmo do bilhete do cartão e do iframe). */
export const MAX_TOTAL_CENTS = 100_000_000;
/** Teto da quantidade de uma oferta (CHECK `offer_quantity_check`). */
export const MAX_QUANTITY = 100_000;
export const MAX_TIERS = 20;

export const priceTierSchema = z.object({
  min: z.number().int().min(1).max(MAX_QUANTITY),
  unitCents: z.number().int().min(1).max(MAX_TOTAL_CENTS),
});

/**
 * Faixas válidas: de 1 a 20, `min` estritamente crescente e a primeira faixa começando em `quantity_min` (assim toda
 * quantidade aceita tem preço). Devolve as faixas em ordem.
 */
export const priceTiersSchema = z
  .array(priceTierSchema)
  .min(1, "Informe ao menos uma faixa de preço")
  .max(MAX_TIERS, `No máximo ${MAX_TIERS} faixas`)
  .superRefine((tiers, ctx) => {
    for (let i = 1; i < tiers.length; i++) {
      if (tiers[i]!.min <= tiers[i - 1]!.min) ctx.addIssue({ code: "custom", path: [i, "min"], message: "As faixas precisam começar em quantidades crescentes" });
    }
  });

/** Lê as faixas gravadas na oferta (jsonb); qualquer defeito vira `null` (oferta sem preço por quantidade). */
export function readTiers(raw: unknown): PriceTier[] | null {
  const r = priceTiersSchema.safeParse(raw);
  return r.success ? r.data : null;
}

/** Preço unitário da quantidade: a faixa de maior `min` ≤ quantidade; `null` se nenhuma faixa cobre. */
export function unitFor(tiers: readonly PriceTier[], quantity: number): number | null {
  let unit: number | null = null;
  for (const t of tiers) if (t.min <= quantity) unit = t.unitCents;
  return unit;
}

/** Total da quantidade (centavos), ou `null` se a quantidade não tem faixa ou o total passa do teto. */
export function totalFor(tiers: readonly PriceTier[], quantity: number): number | null {
  if (!Number.isInteger(quantity) || quantity < 1) return null;
  const unit = unitFor(tiers, quantity);
  if (unit === null) return null;
  const total = unit * quantity;
  return Number.isSafeInteger(total) && total <= MAX_TOTAL_CENTS ? total : null;
}

export interface QuantityOffer {
  quantityMin: number | null;
  quantityMax: number | null;
  priceTiers: unknown;
}

/** A oferta é de quantidade (tem faixas e limites gravados). */
export const isQuantityOffer = (o: QuantityOffer): boolean => o.priceTiers !== null && o.quantityMin !== null && o.quantityMax !== null;

/**
 * Total do pedido de uma oferta de quantidade: confere os limites da oferta e calcula pelas faixas. Erro de quantidade
 * fora dos limites devolve a mensagem para o app (422 no campo `quantidade`).
 */
export function quantityTotal(o: QuantityOffer, quantity: number): { totalCents: number; unitCents: number } | { error: string } {
  const tiers = readTiers(o.priceTiers);
  if (!tiers || o.quantityMin === null || o.quantityMax === null) return { error: "Oferta sem preço por quantidade" };
  if (!Number.isInteger(quantity) || quantity < o.quantityMin || quantity > o.quantityMax) {
    return { error: `A quantidade precisa ser de ${o.quantityMin} a ${o.quantityMax}` };
  }
  const total = totalFor(tiers, quantity);
  const unit = unitFor(tiers, quantity);
  if (total === null || unit === null) return { error: "Quantidade sem preço nesta oferta" };
  return { totalCents: total, unitCents: unit };
}

/** Valor personalizado mínimo de um plano (o Asaas não cobra menos de R$ 5,00). */
export const CUSTOM_PRICE_MIN_CENTS = 500;

/**
 * Valor personalizado aceito numa oferta de preço `priceCents`: inteiro de R$ 5,00 até o preço da oferta (o valor
 * combinado é um desconto; mais que o preço pede outra oferta).
 */
export const customPriceInRange = (cents: number, priceCents: number): boolean =>
  Number.isSafeInteger(cents) && cents >= CUSTOM_PRICE_MIN_CENTS && cents <= priceCents;
