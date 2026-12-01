// Ações do domínio próprio do checkout (painel, MODE=multi, só o dono). Regra de negócio em ./core; aqui ficam a
// entrada, a permissão, os limites de tentativa e a conferência de DNS (fora da transação, em `prepare`). Fora do MCP: a
// permissão `domain.manage` está em TOKEN_DENIED.
import { eq } from "drizzle-orm";
import { z } from "zod";
import { ActionError, defineAction } from "@/lib/actions/core";
import { db } from "@/lib/db/client";
import { store } from "@/lib/db/schema";
import { checkRateLimit } from "@/lib/payments/ratelimit";
import { applyDnsCheck, applyProofCheck, currentDomainConfig, dnsCheckPending, getDomainView, removeDomain, requestDomain, type CheckOutcome, type DomainConfig, type DomainView, type ProofOutcome } from "./core";
import { createResolver, type DnsLookup, type DnsResult } from "./dns";
import { recordSlugHostCheck } from "./readiness";

/** Pedidos de domínio e conferências manuais por loja e por hora. */
export const REQUESTS_PER_HOUR = 10;
export const VERIFIES_PER_HOUR = 12;
const HOUR = 3600;

let dnsOverride: DnsLookup | null = null;
const resolvers = new Map<string, DnsLookup>();
/** Só testes: troca o resolvedor de DNS (nulo volta ao padrão). */
export function setDnsForTests(dns: DnsLookup | null): void {
  dnsOverride = dns;
}
/** Resolvedor da conferência: o injetado (testes) ou um `Resolver` com servidores públicos (um por lista, reaproveitado). */
export function dnsFor(cfg: DomainConfig): DnsLookup {
  if (dnsOverride) return dnsOverride;
  const key = cfg.resolvers.join(",");
  let r = resolvers.get(key);
  if (!r) resolvers.set(key, (r = createResolver(cfg.resolvers)));
  return r;
}

function requireConfig(): DomainConfig {
  const cfg = currentDomainConfig();
  if (!cfg) throw new ActionError("forbidden", "Domínio próprio só existe com várias lojas (MODE=multi)");
  return cfg;
}

async function limit(key: string, max: number, what: string): Promise<void> {
  if (!(await checkRateLimit(key, max, HOUR))) {
    throw new ActionError("rate_limited", `Muitas ${what} em pouco tempo. Tente de novo em até uma hora.`);
  }
}

export const getDomain = defineAction({
  name: "store.getDomain",
  description: "Domínio próprio do checkout da loja: o ativo, o pendente (com o TXT e o CNAME/A que a loja precisa criar) e o estado da última conferência de DNS.",
  input: z.object({}),
  permission: "domain.manage",
  audit: false,
  async run(ctx): Promise<DomainView | { enabled: false }> {
    const cfg = currentDomainConfig();
    if (!cfg) return { enabled: false };
    return getDomainView(ctx.tx, ctx.storeId, cfg);
  },
});

export const requestStoreDomain = defineAction({
  name: "store.requestDomain",
  description:
    "Pede o domínio próprio do checkout (ex.: checkout.minhaloja.com.br): fica pendente, com as instruções de DNS (TXT de posse e CNAME/A). O domínio ativo atual continua valendo até o novo ser verificado.",
  input: z.object({ domain: z.string().max(2048) }),
  permission: "domain.manage",
  async prepare(call) {
    requireConfig();
    await limit(`domain:request:${call.storeId}`, REQUESTS_PER_HOUR, "tentativas de trocar o domínio");
  },
  async run(ctx, input): Promise<DomainView> {
    const cfg = requireConfig();
    await requestDomain(ctx.tx, ctx.storeId, input.domain, cfg);
    return getDomainView(ctx.tx, ctx.storeId, cfg);
  },
});

type Prepared = { kind: "pending" | "active"; checked: { domain: string; token: string }; result: DnsResult };

export const verifyStoreDomain = defineAction({
  name: "store.verifyDomain",
  description:
    "Confere agora o DNS do domínio pendente (TXT de posse e CNAME/A): se tudo confere, vira o ativo. Sem pedido pendente, reconfere a prova do domínio ativo (reativa um domínio suspenso por prova perdida).",
  /** `pending` (pedido em andamento) ou `active` (prova do domínio ativo). Omitido: o pendente, se houver, senão o ativo. */
  input: z.object({ target: z.enum(["pending", "active"]).optional() }),
  permission: "domain.manage",
  // Ativação, suspensão e reativação têm a trilha própria (`store.domain*`); a conferência em si é rotina.
  audit: false,
  async prepare(call, input): Promise<Prepared> {
    const cfg = requireConfig();
    await limit(`domain:verify:${call.storeId}`, VERIFIES_PER_HOUR, "verificações");
    const [row] = await db
      .select({ pending: store.pendingDomain, pendingToken: store.pendingDomainToken, domain: store.domain, token: store.domainToken })
      .from(store)
      .where(eq(store.id, call.storeId))
      .limit(1);
    let kind: Prepared["kind"];
    let checked: Prepared["checked"];
    if (input.target !== "active" && row?.pending && row.pendingToken) {
      kind = "pending";
      checked = { domain: row.pending, token: row.pendingToken };
    } else if (input.target !== "pending" && row?.domain && row.token) {
      kind = "active";
      checked = { domain: row.domain, token: row.token };
    } else throw new ActionError("not_found", "Nenhum domínio para verificar");
    return { kind, checked, result: await dnsCheckPending(checked, cfg, dnsFor(cfg)) };
  },
  async run(ctx, _input, prepared): Promise<{ outcome: CheckOutcome; proof: ProofOutcome | null; view: DomainView }> {
    const cfg = requireConfig();
    const who = { actor: ctx.actor, origin: ctx.origin };
    if (prepared.kind === "active") {
      const proof = await applyProofCheck(ctx.tx, ctx.storeId, prepared.checked, prepared.result, who);
      const outcome: CheckOutcome = { state: "waiting", domain: proof.domain, problems: prepared.result.problems };
      return { outcome, proof, view: await getDomainView(ctx.tx, ctx.storeId, cfg) };
    }
    const outcome = await applyDnsCheck(ctx.tx, ctx.storeId, prepared.checked, prepared.result, who);
    return { outcome, proof: null, view: await getDomainView(ctx.tx, ctx.storeId, cfg) };
  },
  // Depois do commit (rede fora da transação): ativou ou reativou → o host da plataforma da loja, que serve os links com
  // segredo, está atendido? Só o host da PLATAFORMA; falha vira aviso no card e log de operador, sem desfazer a ativação.
  async afterCommit(call, _input, output) {
    const cfg = currentDomainConfig();
    if (!cfg || !(output.outcome.state === "active" || output.proof?.state === "reactivated")) return;
    const [s] = await db.select({ slug: store.slug }).from(store).where(eq(store.id, call.storeId)).limit(1);
    if (s) await recordSlugHostCheck(call.storeId, s.slug, cfg.platformDomain);
  },
});

export const removeStoreDomain = defineAction({
  name: "store.removeDomain",
  description:
    "Remove o domínio pendente (which=pending) ou o ativo (which=active). Tirar o ativo faz o checkout deixar de abrir no endereço antigo (links já enviados por e-mail incluídos); a loja segue no endereço da plataforma.",
  input: z.object({ which: z.enum(["pending", "active"]) }),
  permission: "domain.manage",
  // A auditoria (`store.domainRemoved`) é gravada dentro da ação, com o domínio removido.
  audit: false,
  async run(ctx, input): Promise<DomainView> {
    const cfg = requireConfig();
    await removeDomain(ctx.tx, ctx.storeId, input.which, { actor: ctx.actor, origin: ctx.origin });
    return getDomainView(ctx.tx, ctx.storeId, cfg);
  },
});
