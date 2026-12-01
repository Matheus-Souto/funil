// Job `domain_recheck` (a cada 5 min, global): (1) reconfere o DNS dos domínios PENDENTES e ativa o que ficou pronto, sem a
// loja precisar voltar ao painel; (2) reconfere a prova de posse dos domínios ATIVOS (a cada 6 h) e SUSPENDE o que perdeu a
// prova por mais de 72 h seguidas (o domínio pode ter expirado ou mudado de dono). Suspenso continua sendo reconferido e
// volta sozinho quando a prova volta; nunca é apagado. Orçamento: no máximo 25 lojas por rodada e 90 s no total, e o
// cancelamento do worker (`signal`) interrompe entre lojas. Só DNS (nunca HTTP para o domínio). Log só com loja e resultado.
import { and, asc, isNotNull, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import { ActionError } from "@/lib/actions/core";
import { db, withStore } from "@/lib/db/client";
import { store } from "@/lib/db/schema";
import type { JobHandler } from "@/lib/jobs";
import { log } from "@/lib/log";
import { dnsFor } from "./actions";
import { recordSlugHostCheck } from "./readiness";
import { PROOF_RECHECK_MS, applyDnsCheck, applyProofCheck, currentDomainConfig, dnsCheckPending } from "./core";
import type { DnsLookup } from "./dns";

export const RECHECK_BATCH = 25;
/** Não reconfere uma loja conferida há menos que isto (a conferência manual e a automática não se atropelam). */
export const RECHECK_GAP_MS = 4 * 60 * 1000;
/** Tempo total de uma rodada (o worker corta o handler em 120 s): o que sobrar fica para a próxima. */
export const RECHECK_BUDGET_MS = 90_000;

export interface RecheckResult {
  checked: number;
  activated: number;
  suspended: number;
  reactivated: number;
}

export async function recheckDomains(dns?: DnsLookup, now: Date = new Date(), signal?: AbortSignal, budgetMs: number = RECHECK_BUDGET_MS): Promise<RecheckResult> {
  const out: RecheckResult = { checked: 0, activated: 0, suspended: 0, reactivated: 0 };
  const cfg = currentDomainConfig();
  if (!cfg) return out;
  const started = Date.now();
  const stop = () => signal?.aborted === true || Date.now() - started >= budgetMs;
  const resolver = dns ?? dnsFor(cfg);
  let failed = 0;

  const pendings = await db
    .select({ id: store.id, slug: store.slug, domain: store.pendingDomain, token: store.pendingDomainToken })
    .from(store)
    .where(
      and(
        isNotNull(store.pendingDomain),
        or(isNull(store.domainCheckError), notInArray(store.domainCheckError, ["expired", "taken"])),
        or(isNull(store.domainCheckedAt), lt(store.domainCheckedAt, new Date(now.getTime() - RECHECK_GAP_MS))),
      ),
    )
    .orderBy(sql`${store.domainCheckedAt} asc nulls first`, asc(store.pendingDomainAt))
    .limit(RECHECK_BATCH);
  for (const r of pendings) {
    if (stop()) break;
    if (!r.domain || !r.token) continue;
    try {
      const pending = { domain: r.domain, token: r.token };
      const result = await dnsCheckPending(pending, cfg, resolver);
      const outcome = await withStore(r.id, (tx) => applyDnsCheck(tx, r.id, pending, result, { actor: { kind: "system" }, origin: "system" }, now));
      out.checked++;
      if (outcome.state === "active") {
        out.activated++;
        await recordSlugHostCheck(r.id, r.slug, cfg.platformDomain);
      }
      log.info("domínio próprio conferido", { storeId: r.id, state: outcome.state });
    } catch (e) {
      // Pedido trocado/removido durante a conferência: o próximo ciclo pega o novo.
      if (e instanceof ActionError && e.code === "conflict") continue;
      failed++;
      log.error("falha ao conferir o domínio próprio da loja", { storeId: r.id, error: e });
    }
  }

  // Domínios ativos com prova (ativados pelo painel): reconferência a cada 6 h, inclusive os suspensos (para reativar).
  const actives = await db
    .select({ id: store.id, slug: store.slug, domain: store.domain, token: store.domainToken })
    .from(store)
    .where(
      and(
        isNotNull(store.domain),
        isNotNull(store.domainToken),
        or(isNull(store.domainProofCheckedAt), lt(store.domainProofCheckedAt, new Date(now.getTime() - PROOF_RECHECK_MS))),
      ),
    )
    .orderBy(sql`${store.domainProofCheckedAt} asc nulls first`)
    .limit(RECHECK_BATCH);
  for (const r of actives) {
    if (stop()) break;
    if (!r.domain || !r.token) continue;
    try {
      const active = { domain: r.domain, token: r.token };
      const result = await dnsCheckPending(active, cfg, resolver);
      const outcome = await withStore(r.id, (tx) => applyProofCheck(tx, r.id, active, result, { actor: { kind: "system" }, origin: "system" }, now));
      out.checked++;
      if (outcome.state === "suspended") out.suspended++;
      if (outcome.state === "reactivated") out.reactivated++;
      // Domínio em uso (prova confirmada): mantém a checagem de prontidão do host da plataforma em dia (a cada 6 h).
      if (outcome.state === "ok" || outcome.state === "reactivated") await recordSlugHostCheck(r.id, r.slug, cfg.platformDomain);
      if (outcome.state !== "ok") log.info("prova do domínio próprio reconferida", { storeId: r.id, state: outcome.state });
    } catch (e) {
      if (e instanceof ActionError && e.code === "conflict") continue;
      failed++;
      log.error("falha ao reconferir a prova do domínio próprio da loja", { storeId: r.id, error: e });
    }
  }
  if (failed > 0) throw new Error(`domain_recheck falhou em ${failed} loja(s)`);
  return out;
}

export const domainRecheckJob: JobHandler = async (_job, signal) => {
  await recheckDomains(undefined, new Date(), signal);
};
