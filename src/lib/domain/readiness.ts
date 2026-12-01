// Prontidão do host da plataforma da loja. Com domínio ativado pelo painel, os links com segredo (download, descadastro) e o
// `t.js` saem por `https://<slug>.<PLATFORM_DOMAIN>`: se o Caddy não atende esse host (ex.: lista fixa no Caddyfile.local), o
// cliente receberia um link que não abre. Ao ativar/reativar e na reconferência de 6 h o app faz UMA requisição HTTPS ao PRÓPRIO
// host da plataforma da loja (nunca ao domínio da pessoa) e grava o resultado; falha vira aviso no card e o log estruturado
// `domain.slug_host_unreachable`, sem bloquear nada.
import { eq } from "drizzle-orm";
import { withStore } from "@/lib/db/client";
import { store } from "@/lib/db/schema";
import { log } from "@/lib/log";

const TIMEOUT_MS = 4000;
type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
let fetchOverride: FetchLike | null = null;
/** Só testes: troca o `fetch` da checagem (nulo volta ao padrão). */
export function setReadinessFetchForTests(f: FetchLike | null): void {
  fetchOverride = f;
}

/** O host da plataforma da loja responde (`/api/health` 200 em HTTPS)? Só o host da PLATAFORMA; qualquer erro é "não". */
export async function slugHostReachable(slug: string, platformDomain: string): Promise<boolean> {
  const url = `https://${slug}.${platformDomain}/api/health`;
  try {
    const res = await (fetchOverride ?? fetch)(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: "application/json" } });
    return res.status === 200;
  } catch {
    return false;
  }
}

/**
 * Checa e grava. Falhou agora e antes estava bem → log de operador. Melhor esforço: nunca lança (a ativação não depende disto).
 * Devolve se o host respondeu.
 */
export async function recordSlugHostCheck(storeId: string, slug: string, platformDomain: string, now: Date = new Date()): Promise<boolean> {
  try {
    const ok = await slugHostReachable(slug, platformDomain);
    const wasFailing = await withStore(storeId, async (tx) => {
      const [row] = await tx.select({ failedAt: store.domainSlugHostFailedAt }).from(store).where(eq(store.id, storeId));
      await tx.update(store).set({ domainSlugHostFailedAt: ok ? null : (row?.failedAt ?? now) }).where(eq(store.id, storeId));
      return row?.failedAt != null;
    });
    if (!ok && !wasFailing) log.warn("domain.slug_host_unreachable", { storeId, host: `${slug}.${platformDomain}` });
    return ok;
  } catch (e) {
    log.error("falha ao checar o host da plataforma da loja", { storeId, error: e });
    return true;
  }
}
