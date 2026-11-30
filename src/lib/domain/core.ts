// Domínio próprio do checkout: estado no banco (colunas de `store`, tabela global sem RLS: toda consulta filtra pela loja)
// e a ativação atômica. `store.domain` é o ÚNICO domínio que roteia; o pendente (`pending_domain`) só vira ativo depois
// de a conferência de DNS passar (TXT com o token da loja + CNAME/A para a plataforma). O token nunca vai a log nem a
// auditoria.
import { and, eq, ne, sql } from "drizzle-orm";
import { ActionError, type Actor, type Origin } from "@/lib/actions/core";
import { randomToken } from "@/lib/crypto";
import type { Tx } from "@/lib/db/client";
import { auditLog, store } from "@/lib/db/schema";
import { env } from "@/lib/env";
import { normalizeHost } from "@/lib/hosts";
import { log } from "@/lib/log";
import { checkDomainDns, resolversFrom, type DnsFailure, type DnsLookup, type DnsResult, type DnsTarget } from "./dns";
import { DOMAIN_PROBLEM_TEXT, TXT_LABEL, displayDomain, isApexDomain, validateDomain, type DomainContext } from "./rules";

/** Prazo para a loja concluir o DNS; passado isso, a conferência automática para (a manual continua valendo). */
export const PENDING_TTL_MS = 72 * 60 * 60 * 1000;
/** O certificado sai no primeiro acesso ao domínio ativo; por este tempo depois da ativação o cartão avisa "em emissão". */
export const ISSUING_WINDOW_MS = 15 * 60 * 1000;

export interface DomainConfig extends DomainContext {
  serverIp: string | null;
  resolvers: string[];
  turnstile: boolean;
}

/** Configuração do domínio próprio; `null` fora do MODE=multi (o recurso não existe no single). */
export function domainConfig(e: Pick<typeof env, "MODE" | "PLATFORM_DOMAIN" | "BASE_URL" | "CARD_ORIGIN" | "DOMAIN_CNAME_TARGET" | "DOMAIN_SERVER_IP" | "DOMAIN_RESOLVERS" | "TURNSTILE_SITE_KEY"> = env): DomainConfig | null {
  if (e.MODE !== "multi" || !e.PLATFORM_DOMAIN) return null;
  const platform = normalizeHost(e.PLATFORM_DOMAIN);
  let panelHost = "";
  try {
    panelHost = normalizeHost(new URL(e.BASE_URL).hostname);
  } catch {
    /* BASE_URL inválida: o env já recusa */
  }
  let cardHost: string | null = null;
  try {
    cardHost = e.CARD_ORIGIN ? normalizeHost(new URL(e.CARD_ORIGIN).hostname) : null;
  } catch {
    cardHost = null;
  }
  return {
    platformDomain: platform,
    panelHost,
    cardHost,
    cnameTarget: normalizeHost(e.DOMAIN_CNAME_TARGET ?? `cname.${platform}`),
    serverIp: e.DOMAIN_SERVER_IP ?? null,
    resolvers: resolversFrom(e.DOMAIN_RESOLVERS),
    turnstile: Boolean(e.TURNSTILE_SITE_KEY),
  };
}

let cfgOverride: DomainConfig | null | undefined;
/** Só testes: fixa a configuração (o `env` é lido uma vez por processo e os testes rodam todos no mesmo). `undefined` volta ao env. */
export function setDomainConfigForTests(c: DomainConfig | null | undefined): void {
  cfgOverride = c;
}
/** Configuração em vigor: a injetada pelos testes ou a do ambiente (`null` fora do MODE=multi). */
export function currentDomainConfig(): DomainConfig | null {
  return cfgOverride !== undefined ? cfgOverride : domainConfig();
}

export const dnsTargetOf = (cfg: DomainConfig): DnsTarget => ({ cname: cfg.cnameTarget, ip: cfg.serverIp });

const STALE = "O domínio pendente mudou durante a conferência. Verifique de novo.";

interface Row {
  id: string;
  slug: string;
  domain: string | null;
  pendingDomain: string | null;
  pendingDomainToken: string | null;
  pendingDomainAt: Date | null;
  domainCheckedAt: Date | null;
  domainCheckError: string | null;
  domainActivatedAt: Date | null;
}

const cols = {
  id: store.id,
  slug: store.slug,
  domain: store.domain,
  pendingDomain: store.pendingDomain,
  pendingDomainToken: store.pendingDomainToken,
  pendingDomainAt: store.pendingDomainAt,
  domainCheckedAt: store.domainCheckedAt,
  domainCheckError: store.domainCheckError,
  domainActivatedAt: store.domainActivatedAt,
};

/** Linha da loja, travada para escrita (serializa pedido, verificação, ativação e remoção da mesma loja). */
async function lockStore(tx: Tx, storeId: string): Promise<Row> {
  const [row] = await tx.select(cols).from(store).where(eq(store.id, storeId)).for("update").limit(1);
  if (!row) throw new ActionError("not_found", "Loja não encontrada");
  return row;
}

async function audit(tx: Tx, storeId: string, actor: Actor, origin: Origin, action: string, input: Record<string, unknown>): Promise<void> {
  await tx.insert(auditLog).values({ storeId, actor, origin, action, input, ok: true });
}

/** Domínio ativo de OUTRA loja (a tabela `store` não tem RLS: a consulta enxerga todas). */
async function takenByOther(tx: Tx, storeId: string, domain: string): Promise<boolean> {
  const [other] = await tx
    .select({ id: store.id })
    .from(store)
    .where(and(ne(store.id, storeId), sql`lower(${store.domain}) = ${domain}`))
    .limit(1);
  return other !== undefined;
}

export interface PendingView {
  domain: string;
  display: string;
  status: "waiting" | "expired" | "taken";
  checkedAt: Date | null;
  expiresAt: Date;
  /** O que ainda falta no DNS (da última conferência); vazio antes da primeira. */
  missing: DnsFailure[];
  txt: { name: string; value: string };
  /** Domínio raiz não aceita CNAME: usa registro A para o IP do servidor (quando configurado). */
  apex: boolean;
  cname: string;
  ip: string | null;
}
export interface DomainView {
  enabled: true;
  active: { domain: string; display: string; activatedAt: Date | null; issuing: boolean } | null;
  pending: PendingView | null;
  platformDomain: string;
  turnstile: boolean;
}

function problemsOf(error: string | null): DnsFailure[] {
  return (error ?? "")
    .split(",")
    .filter((c): c is DnsFailure => c === "txt_missing" || c === "txt_wrong" || c === "route_missing" || c === "dns_unavailable");
}

export function viewOf(row: Row, cfg: DomainConfig, now: Date = new Date()): DomainView {
  const active = row.domain
    ? {
        domain: row.domain,
        display: displayDomain(row.domain),
        activatedAt: row.domainActivatedAt,
        issuing: row.domainActivatedAt !== null && now.getTime() - row.domainActivatedAt.getTime() < ISSUING_WINDOW_MS,
      }
    : null;
  let pending: PendingView | null = null;
  if (row.pendingDomain && row.pendingDomainToken) {
    const startedAt = row.pendingDomainAt ?? now;
    const expiresAt = new Date(startedAt.getTime() + PENDING_TTL_MS);
    const err = row.domainCheckError;
    pending = {
      domain: row.pendingDomain,
      display: displayDomain(row.pendingDomain),
      status: err === "taken" ? "taken" : err === "expired" || now >= expiresAt ? "expired" : "waiting",
      checkedAt: row.domainCheckedAt,
      expiresAt,
      missing: problemsOf(err),
      txt: { name: `${TXT_LABEL}.${row.pendingDomain}`, value: row.pendingDomainToken },
      apex: isApexDomain(row.pendingDomain),
      cname: cfg.cnameTarget,
      ip: cfg.serverIp,
    };
  }
  return { enabled: true, active, pending, platformDomain: cfg.platformDomain, turnstile: cfg.turnstile };
}

export async function getDomainView(tx: Tx, storeId: string, cfg: DomainConfig): Promise<DomainView> {
  const [row] = await tx.select(cols).from(store).where(eq(store.id, storeId)).limit(1);
  if (!row) throw new ActionError("not_found", "Loja não encontrada");
  return viewOf(row, cfg);
}

/**
 * Pede um domínio (ou renova o pedido do mesmo): grava como PENDENTE com um token novo (ou o mesmo, se o domínio é o
 * mesmo). O domínio ativo continua valendo até o pendente verificar. Domínio de outra loja e domínio reservado dão a
 * mesma resposta (não revela quem usa o quê).
 */
export async function requestDomain(tx: Tx, storeId: string, raw: string, cfg: DomainConfig, now: Date = new Date()): Promise<void> {
  const v = validateDomain(raw, cfg);
  if (!v.ok) throw new ActionError("invalid_input", DOMAIN_PROBLEM_TEXT[v.problem], [{ path: ["domain"], message: DOMAIN_PROBLEM_TEXT[v.problem] }]);
  const row = await lockStore(tx, storeId);
  if (row.domain === v.domain) {
    const message = "Este já é o domínio ativo da loja.";
    throw new ActionError("invalid_input", message, [{ path: ["domain"], message }]);
  }
  if (await takenByOther(tx, storeId, v.domain)) {
    throw new ActionError("invalid_input", DOMAIN_PROBLEM_TEXT.reserved, [{ path: ["domain"], message: DOMAIN_PROBLEM_TEXT.reserved }]);
  }
  const token = row.pendingDomain === v.domain && row.pendingDomainToken ? row.pendingDomainToken : randomToken(24);
  await tx
    .update(store)
    .set({ pendingDomain: v.domain, pendingDomainToken: token, pendingDomainAt: now, domainCheckedAt: null, domainCheckError: null })
    .where(eq(store.id, storeId));
}

export type CheckState = "active" | "waiting" | "expired" | "taken";
export interface CheckOutcome {
  state: CheckState;
  domain: string;
  problems: DnsFailure[];
}

/** Consulta o DNS do pendente da loja (fora de transação: rede lenta não segura conexão). Nulo se não há pendente. */
export async function dnsCheckPending(pending: { domain: string; token: string }, cfg: DomainConfig, dns: DnsLookup): Promise<DnsResult> {
  return checkDomainDns(pending.domain, pending.token, dnsTargetOf(cfg), dns);
}

/**
 * Grava o resultado de uma conferência de DNS feita FORA da transação. Sob o lock da loja confere que o pendente ainda é
 * o mesmo (domínio e token) e: DNS ok → ativa; senão grava o que falta e a hora; passado o prazo de 72 h marca expirado.
 * Ativação: conflito com outra loja (índice único ou consulta) → `taken`, sem derrubar nada; o ativo anterior é trocado
 * de uma vez, na mesma transação. Audita `store.domainActivated` (domínio e anterior; nunca o token).
 */
export async function applyDnsCheck(
  tx: Tx,
  storeId: string,
  checked: { domain: string; token: string },
  result: DnsResult,
  who: { actor: Actor; origin: Origin },
  now: Date = new Date(),
): Promise<CheckOutcome> {
  const row = await lockStore(tx, storeId);
  // Pedido trocado ou removido durante a conferência: o resultado é de outro pedido, não vale.
  if (!row.pendingDomain || row.pendingDomain !== checked.domain || row.pendingDomainToken !== checked.token) {
    throw new ActionError("conflict", STALE);
  }
  const base = { domain: row.pendingDomain };
  if (result.ok) {
    if (await takenByOther(tx, storeId, row.pendingDomain)) {
      await tx.update(store).set({ domainCheckedAt: now, domainCheckError: "taken" }).where(eq(store.id, storeId));
      return { state: "taken", problems: [], ...base };
    }
    try {
      // Savepoint: a violação do índice único (corrida com outra ativação) não pode abortar a transação inteira.
      await tx.transaction(async (sp) => {
        await sp
          .update(store)
          .set({
            domain: row.pendingDomain,
            domainActivatedAt: now,
            pendingDomain: null,
            pendingDomainToken: null,
            pendingDomainAt: null,
            domainCheckedAt: now,
            domainCheckError: null,
          })
          .where(eq(store.id, storeId));
      });
    } catch (e) {
      if (e instanceof Error && /unique|duplicate/i.test(`${e.message} ${String((e as { cause?: unknown }).cause)}`)) {
        await tx.update(store).set({ domainCheckedAt: now, domainCheckError: "taken" }).where(eq(store.id, storeId));
        return { state: "taken", problems: [], ...base };
      }
      throw e;
    }
    await audit(tx, storeId, who.actor, who.origin, "store.domainActivated", { domain: row.pendingDomain, previous: row.domain });
    // Aviso ao operador (não há canal próprio): o widget do Turnstile precisa do hostname novo (docs/instalacao.md, §11).
    log.warn("operador: domínio próprio ativado; adicione o hostname ao widget do Turnstile e confira o certificado", { storeId, domain: row.pendingDomain });
    return { state: "active", problems: [], ...base };
  }
  const startedAt = row.pendingDomainAt ?? now;
  const expired = now.getTime() - startedAt.getTime() >= PENDING_TTL_MS;
  const error = expired ? "expired" : result.problems.join(",");
  await tx.update(store).set({ domainCheckedAt: now, domainCheckError: error }).where(eq(store.id, storeId));
  return { state: expired ? "expired" : "waiting", problems: result.problems, ...base };
}

/**
 * Tira o domínio pendente (`which: "pending"`) ou o ativo (`"active"`). O ativo só sai por pedido explícito: a loja volta
 * para `<slug>.<PLATFORM_DOMAIN>`; links já enviados por e-mail e o checkout no endereço antigo deixam de abrir.
 */
export async function removeDomain(tx: Tx, storeId: string, which: "pending" | "active", who: { actor: Actor; origin: Origin }): Promise<{ removed: string | null }> {
  const row = await lockStore(tx, storeId);
  if (which === "pending") {
    if (!row.pendingDomain) return { removed: null };
    await tx
      .update(store)
      .set({ pendingDomain: null, pendingDomainToken: null, pendingDomainAt: null, domainCheckedAt: null, domainCheckError: null })
      .where(eq(store.id, storeId));
    await audit(tx, storeId, who.actor, who.origin, "store.domainRemoved", { domain: row.pendingDomain, kind: "pending" });
    return { removed: row.pendingDomain };
  }
  if (!row.domain) return { removed: null };
  await tx.update(store).set({ domain: null, domainActivatedAt: null }).where(eq(store.id, storeId));
  await audit(tx, storeId, who.actor, who.origin, "store.domainRemoved", { domain: row.domain, kind: "active" });
  return { removed: row.domain };
}
