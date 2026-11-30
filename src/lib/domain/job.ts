// Job `domain_recheck` (a cada 5 min, global): reconfere o DNS dos domínios pendentes e ativa o que ficou pronto, sem a loja
// precisar voltar ao painel. Limite por rodada (25 lojas, as conferidas há mais tempo primeiro) e folga entre conferências
// da mesma loja; depois de 72 h sem ficar pronto o pendente vira "expirado" e a conferência automática para (a manual
// continua valendo). Só DNS (nunca HTTP para o domínio). Log só com a loja e o resultado.
import { and, asc, isNotNull, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import { ActionError } from "@/lib/actions/core";
import { db, withStore } from "@/lib/db/client";
import { store } from "@/lib/db/schema";
import type { JobHandler } from "@/lib/jobs";
import { log } from "@/lib/log";
import { dnsFor } from "./actions";
import { applyDnsCheck, currentDomainConfig, dnsCheckPending } from "./core";
import type { DnsLookup } from "./dns";

export const RECHECK_BATCH = 25;
/** Não reconfere uma loja conferida há menos que isto (a conferência manual e a automática não se atropelam). */
export const RECHECK_GAP_MS = 4 * 60 * 1000;

export async function recheckDomains(dns?: DnsLookup, now: Date = new Date()): Promise<{ checked: number; activated: number }> {
  const cfg = currentDomainConfig();
  if (!cfg) return { checked: 0, activated: 0 };
  const rows = await db
    .select({ id: store.id, domain: store.pendingDomain, token: store.pendingDomainToken })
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
  let checked = 0;
  let activated = 0;
  let failed = 0;
  for (const r of rows) {
    if (!r.domain || !r.token) continue;
    try {
      const pending = { domain: r.domain, token: r.token };
      const result = await dnsCheckPending(pending, cfg, dns ?? dnsFor(cfg));
      const outcome = await withStore(r.id, (tx) => applyDnsCheck(tx, r.id, pending, result, { actor: { kind: "system" }, origin: "system" }, now));
      checked++;
      if (outcome.state === "active") activated++;
      log.info("domínio próprio conferido", { storeId: r.id, state: outcome.state });
    } catch (e) {
      // Pedido trocado/removido durante a conferência: o próximo ciclo pega o novo.
      if (e instanceof ActionError && e.code === "conflict") continue;
      failed++;
      log.error("falha ao conferir o domínio próprio da loja", { storeId: r.id, error: e });
    }
  }
  if (failed > 0) throw new Error(`domain_recheck falhou em ${failed} loja(s)`);
  return { checked, activated };
}

export const domainRecheckJob: JobHandler = async () => {
  await recheckDomains();
};
