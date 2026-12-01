// Domínio próprio do checkout (src/lib/domain): pedido, verificação por DNS (resolvedor falso), ativação atômica, troca,
// remoção, conflito entre lojas, limites, o job de reconferência e o `ask` do Caddy. Banco de verdade, DNS falso.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { ActionError, runAction, type Actor } from "@/lib/actions/core";
import { TOKEN_DENIED } from "@/lib/actions/core";
import { listActions } from "@/lib/actions/registry";
import { hasPermission, type Role } from "@/lib/actions/permissions";
import "@/lib/actions/all";
import { auditLog, rateLimit, store } from "@/lib/db/schema";
import { storeBaseUrl } from "@/lib/delivery/links";
import { getDomain, removeStoreDomain, requestStoreDomain, setDnsForTests, verifyStoreDomain } from "@/lib/domain/actions";
import { isServedHost } from "@/lib/domain/ask";
import { PENDING_TTL_MS, PROOF_PAUSE_CAP_S, PROOF_RECHECK_MS, applyDnsCheck, applyProofCheck, setDomainConfigForTests, warnActivationsBurst, type DomainConfig } from "@/lib/domain/core";
import type { DnsLookup } from "@/lib/domain/dns";
import { RECHECK_BATCH, recheckDomains } from "@/lib/domain/job";
import { log } from "@/lib/log";
import { setReadinessFetchForTests } from "@/lib/domain/readiness";
import { getStoreSettings } from "@/lib/store-settings";
import { readFileSync } from "node:fs";
import { withStore } from "@/lib/db/client";
import { resolveStore, setStoreDomain, storeCheckoutOrigins } from "@/lib/stores";
import { createTestDb, seedStore, type TestDb } from "./db";

let t: TestDb;
const CFG: DomainConfig = {
  platformDomain: "plataforma.example.com",
  panelHost: "app.plataforma.example.com",
  cardHost: null,
  cnameTarget: "cname.plataforma.example.com",
  serverIp: "203.0.113.10",
  resolvers: [],
  turnstile: true,
  activationsAlert: 20,
};
const OPTS = { mode: "multi" as const, platformDomain: CFG.platformDomain };

/** Zona de DNS falsa e mutável: o teste "publica" registros como a loja faria. */
const zone = { txt: new Map<string, string[]>(), cname: new Map<string, string>(), a: new Map<string, string[]>(), down: false };
const dns: DnsLookup = {
  async resolveTxt(name) {
    if (zone.down) throw Object.assign(new Error("t"), { code: "ETIMEOUT" });
    const v = zone.txt.get(name);
    if (!v) throw Object.assign(new Error("n"), { code: "ENODATA" });
    return v.map((x) => [x]);
  },
  async resolveCname(name) {
    if (zone.down) throw Object.assign(new Error("t"), { code: "ETIMEOUT" });
    const v = zone.cname.get(name);
    if (!v) throw Object.assign(new Error("n"), { code: "ENODATA" });
    return [v];
  },
  async resolve6() {
    if (zone.down) throw Object.assign(new Error("t"), { code: "ETIMEOUT" });
    throw Object.assign(new Error("n"), { code: "ENODATA" });
  },
  async resolve4(name) {
    if (zone.down) throw Object.assign(new Error("t"), { code: "ETIMEOUT" });
    const v = zone.a.get(name);
    if (!v) throw Object.assign(new Error("n"), { code: "ENOTFOUND" });
    return v;
  },
};

beforeAll(async () => {
  t = await createTestDb();
  setDomainConfigForTests(CFG);
  setDnsForTests(dns);
  // Nenhum teste fala com a rede: o host da plataforma da loja responde, salvo o teste que troca isto.
  setReadinessFetchForTests(async () => new Response("{}", { status: 200 }));
});
afterAll(async () => {
  setDomainConfigForTests(undefined);
  setDnsForTests(null);
  setReadinessFetchForTests(null);
  await t.drop();
});
beforeEach(async () => {
  // Cada teste começa sem lojas (os nomes de domínio se repetem entre os testes).
  await t.ownerDb.delete(store);
  zone.txt.clear();
  zone.cname.clear();
  zone.a.clear();
  zone.down = false;
});

const owner = (storeId: string) => ({ storeId, actor: { kind: "user", userId: crypto.randomUUID(), role: "owner" } as Actor, origin: "panel" as const });
const row = async (storeId: string) => (await t.ownerDb.select().from(store).where(eq(store.id, storeId)))[0]!;
const code = async (p: Promise<unknown>) => ((await p.then(() => null, (e: unknown) => e)) as ActionError | null)?.code ?? null;
const audits = async (storeId: string) => (await t.ownerDb.select().from(auditLog).where(eq(auditLog.storeId, storeId))).filter((a) => a.action.startsWith("store.") && /omain/.test(a.action));

/** Publica no DNS o que o painel mandou criar (TXT e CNAME), como a loja faria. */
function publish(domain: string, token: string, opts: { cname?: boolean } = {}) {
  zone.txt.set(`_pingapay.${domain}`, [token]);
  if (opts.cname !== false) zone.cname.set(domain, CFG.cnameTarget);
}
async function request(storeId: string, domain: string) {
  const v = await runAction(requestStoreDomain, owner(storeId), { domain });
  return v;
}
async function token(storeId: string) {
  return (await row(storeId)).pendingDomainToken!;
}

describe("pedido de domínio", () => {
  test("normaliza, grava como PENDENTE com token e não ativa nem roteia", async () => {
    const { storeId } = await seedStore();
    const v = await request(storeId, "HTTPS://Checkout.Loja.Example.com/");
    expect(v.pending).toMatchObject({ domain: "checkout.loja.example.com", status: "waiting", apex: false, cname: CFG.cnameTarget });
    expect(v.pending!.txt.name).toBe("_pingapay.checkout.loja.example.com");
    expect(v.pending!.txt.value.length).toBeGreaterThanOrEqual(24);
    expect(v.active).toBeNull();
    const r = await row(storeId);
    expect(r.domain).toBeNull();
    expect(r.pendingDomain).toBe("checkout.loja.example.com");
    // Pendente nunca roteia, nem entra no frame-ancestors, nem nos links.
    expect(await resolveStore("checkout.loja.example.com", OPTS)).toBeNull();
    expect(await storeCheckoutOrigins(storeId, { mode: "multi", platformDomain: CFG.platformDomain, baseUrl: "https://app.plataforma.example.com" })).not.toContain("https://checkout.loja.example.com");
    expect(storeBaseUrl(r, { MODE: "multi", BASE_URL: "https://app.plataforma.example.com", PLATFORM_DOMAIN: CFG.platformDomain })).toBe(`https://${r.slug}.${CFG.platformDomain}`);
  });

  test("domínio raiz é marcado como apex (A para o IP, não CNAME)", async () => {
    const { storeId } = await seedStore();
    const v = await request(storeId, "minhaloja.com.br");
    expect(v.pending).toMatchObject({ apex: true, ip: CFG.serverIp });
  });

  test("refazer o pedido do mesmo domínio mantém o token; outro domínio troca o token", async () => {
    const { storeId } = await seedStore();
    await request(storeId, "a.loja.example.com");
    const t1 = await token(storeId);
    await request(storeId, "a.loja.example.com");
    expect(await token(storeId)).toBe(t1);
    await request(storeId, "b.loja.example.com");
    expect(await token(storeId)).not.toBe(t1);
  });

  test("recusa PLATFORM_DOMAIN, subdomínios, painel, pagar., IP, curinga e formato inválido (nada gravado)", async () => {
    const { storeId } = await seedStore();
    for (const d of ["plataforma.example.com", "outra.plataforma.example.com", "app.plataforma.example.com", "pagar.loja.example.com", "127.0.0.1", "*.loja.example.com", "loja", "https://"]) {
      expect([d, await code(request(storeId, d))]).toEqual([d, "invalid_input"]);
    }
    expect((await row(storeId)).pendingDomain).toBeNull();
  });

  test("domínio ATIVO de outra loja dá a mesma resposta de um domínio reservado (sem revelar o dono)", async () => {
    const a = await seedStore();
    const b = await seedStore();
    await t.ownerDb.update(store).set({ domain: "ocupado.example.com" }).where(eq(store.id, a.storeId));
    const reservedMsg = await runAction(requestStoreDomain, owner(b.storeId), { domain: "app.plataforma.example.com" }).catch((e: ActionError) => e.message);
    const takenMsg = await runAction(requestStoreDomain, owner(b.storeId), { domain: "Ocupado.Example.com" }).catch((e: ActionError) => e.message);
    expect(takenMsg).toBe(reservedMsg);
    expect((await row(b.storeId)).pendingDomain).toBeNull();
  });

  test("o domínio que já é o ativo da própria loja não pode ser pedido de novo", async () => {
    const { storeId } = await seedStore();
    await t.ownerDb.update(store).set({ domain: "minha.example.com" }).where(eq(store.id, storeId));
    expect(await code(request(storeId, "minha.example.com"))).toBe("invalid_input");
  });

  test("a auditoria do pedido guarda o domínio e nunca o token", async () => {
    const { storeId } = await seedStore();
    await request(storeId, "audit.loja.example.com");
    const tok = await token(storeId);
    const all = JSON.stringify(await t.ownerDb.select().from(auditLog).where(eq(auditLog.storeId, storeId)));
    expect(all).toContain("audit.loja.example.com");
    expect(all).not.toContain(tok);
  });

  test("limite: 10 pedidos por loja por hora; a 11ª dá rate_limited", async () => {
    const { storeId } = await seedStore();
    for (let i = 0; i < 10; i++) await request(storeId, `p${i}.loja.example.com`);
    expect(await code(request(storeId, "p11.loja.example.com"))).toBe("rate_limited");
    // Outra loja não é afetada.
    const o = await seedStore();
    await request(o.storeId, "livre.loja.example.com");
  });
});

describe("verificação e ativação", () => {
  test("DNS ainda vazio: segue aguardando, grava o que falta e a hora; nada muda no roteamento", async () => {
    const { storeId } = await seedStore();
    await request(storeId, "checkout.loja.example.com");
    const r = await runAction(verifyStoreDomain, owner(storeId), {});
    expect(r.outcome.state).toBe("waiting");
    expect(r.view.pending!.missing).toEqual(["txt_missing", "route_missing"]);
    expect(r.view.pending!.checkedAt).toBeInstanceOf(Date);
    const s = await row(storeId);
    expect(s.domain).toBeNull();
    expect(s.pendingDomain).toBe("checkout.loja.example.com");
    expect((await audits(storeId)).map((a) => a.action)).not.toContain("store.domainActivated");
  });

  test("só o TXT certo, sem CNAME: falta a rota; só o CNAME, sem TXT: falta a prova", async () => {
    const { storeId } = await seedStore();
    await request(storeId, "checkout.loja.example.com");
    publish("checkout.loja.example.com", await token(storeId), { cname: false });
    expect((await runAction(verifyStoreDomain, owner(storeId), {})).view.pending!.missing).toEqual(["route_missing"]);
    zone.txt.clear();
    zone.cname.set("checkout.loja.example.com", CFG.cnameTarget);
    expect((await runAction(verifyStoreDomain, owner(storeId), {})).view.pending!.missing).toEqual(["txt_missing"]);
  });

  test("TXT com o token de OUTRA loja não ativa (takeover)", async () => {
    const a = await seedStore();
    const b = await seedStore();
    await request(a.storeId, "alvo.loja.example.com");
    await request(b.storeId, "alvo.loja.example.com");
    // Só o token da loja A está no DNS: a loja B (que não controla o domínio) não ativa.
    publish("alvo.loja.example.com", await token(a.storeId));
    const rb = await runAction(verifyStoreDomain, owner(b.storeId), {});
    expect(rb.outcome.state).toBe("waiting");
    expect(rb.view.pending!.missing).toContain("txt_wrong");
    expect((await row(b.storeId)).domain).toBeNull();
    expect((await runAction(verifyStoreDomain, owner(a.storeId), {})).outcome.state).toBe("active");
  });

  test("tudo certo: ativa na mesma transação, zera o pendente, roteia, audita sem o token e avisa 'em emissão'", async () => {
    const { storeId } = await seedStore();
    await request(storeId, "checkout.loja.example.com");
    const tok = await token(storeId);
    publish("checkout.loja.example.com", tok);
    const r = await runAction(verifyStoreDomain, owner(storeId), {});
    expect(r.outcome).toMatchObject({ state: "active", domain: "checkout.loja.example.com" });
    expect(r.view.pending).toBeNull();
    expect(r.view.active).toMatchObject({ domain: "checkout.loja.example.com", issuing: true });
    const s = await row(storeId);
    expect(s).toMatchObject({ domain: "checkout.loja.example.com", pendingDomain: null, pendingDomainToken: null, pendingDomainAt: null, domainCheckError: null });
    expect(s.domainActivatedAt).toBeInstanceOf(Date);
    expect((await resolveStore("checkout.loja.example.com", OPTS))?.id).toBe(storeId);
    expect(await storeCheckoutOrigins(storeId, { mode: "multi", platformDomain: CFG.platformDomain, baseUrl: "https://app.plataforma.example.com" })).toContain("https://checkout.loja.example.com");
    const a = (await audits(storeId)).find((x) => x.action === "store.domainActivated")!;
    expect(a.input).toEqual({ domain: "checkout.loja.example.com", previous: null });
    expect(JSON.stringify(await t.ownerDb.select().from(auditLog).where(eq(auditLog.storeId, storeId)))).not.toContain(tok);
  });

  test("apex: ativa com registro A para o IP do servidor; A errado não ativa", async () => {
    const { storeId } = await seedStore();
    await request(storeId, "minhaloja.com.br");
    zone.txt.set("_pingapay.minhaloja.com.br", [await token(storeId)]);
    zone.a.set("minhaloja.com.br", ["104.16.0.1"]);
    expect((await runAction(verifyStoreDomain, owner(storeId), {})).view.pending!.missing).toEqual(["route_missing"]);
    zone.a.set("minhaloja.com.br", [CFG.serverIp!]);
    expect((await runAction(verifyStoreDomain, owner(storeId), {})).outcome.state).toBe("active");
  });

  test("DNS fora do ar: não vira 'ausente' nem ativa", async () => {
    const { storeId } = await seedStore();
    await request(storeId, "checkout.loja.example.com");
    zone.down = true;
    const r = await runAction(verifyStoreDomain, owner(storeId), {});
    expect(r.outcome.state).toBe("waiting");
    expect(r.view.pending!.missing).toContain("dns_unavailable");
    expect((await row(storeId)).domain).toBeNull();
  });

  test("sem pedido pendente: not_found", async () => {
    const { storeId } = await seedStore();
    expect(await code(runAction(verifyStoreDomain, owner(storeId), {}))).toBe("not_found");
  });

  test("limite: 12 conferências por loja por hora; a 13ª dá rate_limited", async () => {
    const { storeId } = await seedStore();
    await request(storeId, "checkout.loja.example.com");
    for (let i = 0; i < 12; i++) await runAction(verifyStoreDomain, owner(storeId), {});
    expect(await code(runAction(verifyStoreDomain, owner(storeId), {}))).toBe("rate_limited");
    expect((await t.ownerDb.select().from(rateLimit)).some((r) => r.key === `domain:verify:${storeId}`)).toBe(true);
  });

  test("pedido trocado durante a conferência: o resultado antigo não vale (conflict)", async () => {
    const { storeId } = await seedStore();
    await request(storeId, "um.loja.example.com");
    const old = { domain: "um.loja.example.com", token: await token(storeId) };
    await request(storeId, "dois.loja.example.com");
    const err = await withStore(storeId, (tx) => applyDnsCheck(tx, storeId, old, { ok: true, txt: true, route: true, problems: [] }, { actor: { kind: "system" }, origin: "system" })).catch((e: ActionError) => e);
    expect((err as ActionError).code).toBe("conflict");
    expect((await row(storeId)).domain).toBeNull();
  });
});

describe("conflito entre lojas", () => {
  test("a mesma pendência nas duas lojas: só uma ativa; a outra vira 'taken' (e duas ativações simultâneas dão uma só)", async () => {
    const a = await seedStore();
    const b = await seedStore();
    await request(a.storeId, "disputa.loja.example.com");
    await request(b.storeId, "disputa.loja.example.com");
    zone.txt.set("_pingapay.disputa.loja.example.com", [await token(a.storeId), await token(b.storeId)]);
    zone.cname.set("disputa.loja.example.com", CFG.cnameTarget);
    const rs = await Promise.all([runAction(verifyStoreDomain, owner(a.storeId), {}), runAction(verifyStoreDomain, owner(b.storeId), {})]);
    expect(rs.map((r) => r.outcome.state).sort()).toEqual(["active", "taken"]);
    const sa = await row(a.storeId);
    const sb = await row(b.storeId);
    expect([sa.domain, sb.domain].filter(Boolean)).toEqual(["disputa.loja.example.com"]);
    const loser = sa.domain ? sb : sa;
    expect(loser.domainCheckError).toBe("taken");
    expect(loser.pendingDomain).toBe("disputa.loja.example.com");
  });
});

describe("trocar e remover", () => {
  test("trocar de domínio não derruba a loja: o antigo segue ativo até o novo verificar", async () => {
    const { storeId } = await seedStore();
    await t.ownerDb.update(store).set({ domain: "antigo.example.com" }).where(eq(store.id, storeId));
    await request(storeId, "novo.loja.example.com");
    let s = await row(storeId);
    expect(s).toMatchObject({ domain: "antigo.example.com", pendingDomain: "novo.loja.example.com" });
    expect((await resolveStore("antigo.example.com", OPTS))?.id).toBe(storeId);
    // Conferência falhando: o antigo continua.
    await runAction(verifyStoreDomain, owner(storeId), {});
    expect((await row(storeId)).domain).toBe("antigo.example.com");
    // Verificou: troca de uma vez.
    publish("novo.loja.example.com", await token(storeId));
    await runAction(verifyStoreDomain, owner(storeId), {});
    s = await row(storeId);
    expect(s.domain).toBe("novo.loja.example.com");
    expect(await resolveStore("antigo.example.com", OPTS)).toBeNull();
    expect((await audits(storeId)).find((a) => a.action === "store.domainActivated")!.input).toEqual({ domain: "novo.loja.example.com", previous: "antigo.example.com" });
  });

  test("cancelar o pedido não mexe no ativo", async () => {
    const { storeId } = await seedStore();
    await t.ownerDb.update(store).set({ domain: "ativo.example.com" }).where(eq(store.id, storeId));
    await request(storeId, "novo.loja.example.com");
    const v = await runAction(removeStoreDomain, owner(storeId), { which: "pending" });
    expect(v.pending).toBeNull();
    expect(v.active?.domain).toBe("ativo.example.com");
    expect((await audits(storeId)).find((a) => a.action === "store.domainRemoved")!.input).toEqual({ domain: "novo.loja.example.com", kind: "pending" });
  });

  test("remover o ativo: a loja volta ao endereço da plataforma, o antigo deixa de rotear, auditado", async () => {
    const { storeId } = await seedStore();
    const slug = (await row(storeId)).slug;
    await t.ownerDb.update(store).set({ domain: "ativo.example.com", domainActivatedAt: new Date() }).where(eq(store.id, storeId));
    const v = await runAction(removeStoreDomain, owner(storeId), { which: "active" });
    expect(v.active).toBeNull();
    expect(await resolveStore("ativo.example.com", OPTS)).toBeNull();
    expect((await resolveStore(`${slug}.${CFG.platformDomain}`, OPTS))?.id).toBe(storeId);
    expect((await audits(storeId)).find((a) => a.action === "store.domainRemoved")!.input).toEqual({ domain: "ativo.example.com", kind: "active" });
    // Idempotente: remover de novo não falha nem audita outra vez.
    await runAction(removeStoreDomain, owner(storeId), { which: "active" });
    expect((await audits(storeId)).filter((a) => a.action === "store.domainRemoved")).toHaveLength(1);
  });

  test("depois de removido, o domínio pode ser pedido por outra loja", async () => {
    const a = await seedStore();
    const b = await seedStore();
    await t.ownerDb.update(store).set({ domain: "livre.example.com" }).where(eq(store.id, a.storeId));
    expect(await code(request(b.storeId, "livre.example.com"))).toBe("invalid_input");
    await runAction(removeStoreDomain, owner(a.storeId), { which: "active" });
    await request(b.storeId, "livre.example.com");
  });
});

describe("papéis, MODE e MCP", () => {
  test("só o dono: admin, suporte, tráfego, leitor e token (qualquer papel) recebem forbidden", async () => {
    const { storeId } = await seedStore();
    for (const role of ["admin", "support", "traffic", "reader"] as Role[]) {
      expect(hasPermission(role, "domain.manage")).toBe(false);
      const call = { storeId, actor: { kind: "user", userId: crypto.randomUUID(), role } as Actor, origin: "panel" as const };
      const attempts: [string, () => Promise<unknown>][] = [
        [getDomain.name, () => runAction(getDomain, call, {})],
        [requestStoreDomain.name, () => runAction(requestStoreDomain, call, { domain: "x.example.com" })],
        [verifyStoreDomain.name, () => runAction(verifyStoreDomain, call, {})],
        [removeStoreDomain.name, () => runAction(removeStoreDomain, call, { which: "pending" })],
      ];
      for (const [name, attempt] of attempts) expect([role, name, await code(attempt())]).toEqual([role, name, "forbidden"]);
    }
    const token = { storeId, actor: { kind: "token", tokenId: crypto.randomUUID(), role: "owner" } as Actor, origin: "mcp" as const };
    expect(await code(runAction(getDomain, token, {}))).toBe("forbidden");
    expect(TOKEN_DENIED).toContain("domain.manage");
    expect((await row(storeId)).pendingDomain).toBeNull();
  });

  test("as quatro ações são do catálogo com a permissão domain.manage (negada a token: fora do MCP)", () => {
    const names = ["store.getDomain", "store.requestDomain", "store.verifyDomain", "store.removeDomain"];
    const byName = new Map(listActions().map((a) => [a.name, a]));
    for (const n of names) expect([n, byName.get(n)?.permission]).toEqual([n, "domain.manage"]);
  });

  test("fora do MODE=multi (sem configuração): getDomain avisa e as demais recusam", async () => {
    const { storeId } = await seedStore();
    setDomainConfigForTests(null);
    try {
      expect(await runAction(getDomain, owner(storeId), {})).toEqual({ enabled: false });
      expect(await code(runAction(requestStoreDomain, owner(storeId), { domain: "x.loja.example.com" }))).toBe("forbidden");
      expect(await code(runAction(verifyStoreDomain, owner(storeId), {}))).toBe("forbidden");
      expect((await recheckDomains(dns)).checked).toBe(0);
    } finally {
      setDomainConfigForTests(CFG);
    }
  });
});

describe("job de reconferência", () => {
  test("ativa sozinho o que ficou pronto e pula quem foi conferido há pouco", async () => {
    const a = await seedStore();
    const b = await seedStore();
    await request(a.storeId, "pronto.loja.example.com");
    await request(b.storeId, "naopronto.loja.example.com");
    publish("pronto.loja.example.com", await token(a.storeId));
    const r = await recheckDomains(dns);
    expect(r).toEqual({ checked: 2, activated: 1, suspended: 0, reactivated: 0 });
    expect((await row(a.storeId)).domain).toBe("pronto.loja.example.com");
    expect((await audits(a.storeId)).find((x) => x.action === "store.domainActivated")!.actor).toEqual({ kind: "system" });
    // b foi conferido agora: a rodada seguinte (sem passar o intervalo) pula.
    expect((await recheckDomains(dns)).checked).toBe(0);
    // Passado o intervalo, volta a conferir.
    expect((await recheckDomains(dns, new Date(Date.now() + 5 * 60 * 1000))).checked).toBeGreaterThanOrEqual(1);
  });

  test("passadas 72 h, marca como expirado e para a conferência automática (a manual continua)", async () => {
    const { storeId } = await seedStore();
    await request(storeId, "lento.loja.example.com");
    await t.ownerDb.update(store).set({ pendingDomainAt: new Date(Date.now() - PENDING_TTL_MS - 60_000) }).where(eq(store.id, storeId));
    await recheckDomains(dns);
    const s = await row(storeId);
    expect(s.domainCheckError).toBe("expired");
    const v = await runAction(getDomain, owner(storeId), {});
    expect(v.enabled && v.pending?.status).toBe("expired");
    // Não é mais conferido pelo job.
    await t.ownerDb.update(store).set({ domainCheckedAt: new Date(0) }).where(eq(store.id, storeId));
    expect((await recheckDomains(dns)).checked).toBe(0);
    // A conferência manual ainda ativa se o DNS ficou pronto.
    publish("lento.loja.example.com", s.pendingDomainToken!);
    expect((await runAction(verifyStoreDomain, owner(storeId), {})).outcome.state).toBe("active");
  });

  test("limite por rodada", async () => {
    expect(RECHECK_BATCH).toBe(25);
  });
});

describe("ask do Caddy (isServedHost)", () => {
  const e = { MODE: "multi" as const, PLATFORM_DOMAIN: CFG.platformDomain, BASE_URL: "https://app.plataforma.example.com" };
  test("sim só para o que o app serve: painel, plataforma, slug de loja existente e domínio ATIVO; pendente e desconhecido não", async () => {
    const { storeId } = await seedStore();
    const slug = (await row(storeId)).slug;
    await request(storeId, "pendente.loja.example.com");
    await t.ownerDb.update(store).set({ domain: "ativo.loja.example.com" }).where(eq(store.id, storeId));
    expect(await isServedHost("app.plataforma.example.com", e)).toBe(true);
    expect(await isServedHost("plataforma.example.com", e)).toBe(true);
    expect(await isServedHost(`${slug}.plataforma.example.com`, e)).toBe(true);
    expect(await isServedHost("ATIVO.loja.example.com:443", e)).toBe(true);
    expect(await isServedHost("pendente.loja.example.com", e)).toBe(false);
    expect(await isServedHost("naoexiste.plataforma.example.com", e)).toBe(false);
    expect(await isServedHost("outro.example.org", e)).toBe(false);
  });
  test("entradas malformadas dão não (sem consultar nada de estranho)", async () => {
    for (const h of ["", " ", null, undefined, "a b.com", "x.com/../y", "*.loja.example.com", "ativo.loja.example.com@evil.com", `${"a".repeat(300)}.com`, "..", "-x.com"]) {
      expect([h, await isServedHost(h as string, e)]).toEqual([h, false]);
    }
  });
  test("MODE=single: só o host do BASE_URL", async () => {
    const single = { MODE: "single" as const, PLATFORM_DOMAIN: undefined, BASE_URL: "https://checkout.minha.example.com" };
    expect(await isServedHost("checkout.minha.example.com", single)).toBe(true);
    expect(await isServedHost("ativo.loja.example.com", single)).toBe(false);
  });
});

/** Ativa um domínio pelo fluxo real (pedido + DNS + verificação) e devolve o token da prova. */
async function activate(storeId: string, domain: string): Promise<string> {
  await request(storeId, domain);
  const tok = await token(storeId);
  publish(domain, tok);
  await runAction(verifyStoreDomain, owner(storeId), {});
  expect((await row(storeId)).domain).toBe(domain);
  return tok;
}
const HOUR = 3600_000;

/** Ativa, apaga o TXT do DNS e deixa a 1ª falha acontecer: devolve o relógio da falha e o token antigo e o novo. */
async function loseProof(storeId: string, domain: string) {
  const oldToken = await activate(storeId, domain);
  zone.txt.clear();
  const at = new Date(Date.now() + PROOF_RECHECK_MS + 1000);
  expect((await recheckDomains(dns, at)).suspended).toBe(0);
  const s = await row(storeId);
  return { at, oldToken, newToken: s.domainToken! };
}
/** Passa a tolerância sem o TXT e devolve o instante da suspensão. */
async function suspend(storeId: string, at: Date) {
  const later = new Date(at.getTime() + 7 * HOUR);
  let now = later;
  for (let i = 0; i < 11 && !(await row(storeId)).domainSuspendedAt; i++, now = new Date(now.getTime() + 7 * HOUR)) await recheckDomains(dns, now);
  expect((await row(storeId)).domainSuspendedAt).toBeInstanceOf(Date);
  return now;
}


describe("prova de posse do domínio ativo (reverificação, suspensão e reativação)", () => {
  test("a ativação guarda o token da prova no domínio ativo (e a view mostra o TXT)", async () => {
    const { storeId } = await seedStore();
    const tok = await activate(storeId, "prova.loja.example.com");
    const s = await row(storeId);
    expect(s).toMatchObject({ domainToken: tok, pendingDomainToken: null, domainSuspendedAt: null, domainProofFailedAt: null });
    const v = await runAction(getDomain, owner(storeId), {});
    expect(v.enabled && v.active?.txt).toEqual({ name: "_pingapay.prova.loja.example.com", value: tok });
  });

  test("prova segue lá: reconfere só depois de 6 h e nada muda", async () => {
    const { storeId } = await seedStore();
    await activate(storeId, "prova.loja.example.com");
    expect((await recheckDomains(dns)).checked).toBe(0); // acabou de conferir
    const r = await recheckDomains(dns, new Date(Date.now() + PROOF_RECHECK_MS + 1000));
    expect(r).toMatchObject({ checked: 1, suspended: 0 });
    const s = await row(storeId);
    expect(s.domainProofFailedAt).toBeNull();
    expect(s.domainSuspendedAt).toBeNull();
  });

  test("TXT some: marca a falha, tolera até 72 h (continua roteando) e depois SUSPENDE (não roteia, ask nega, auditado, domínio mantido)", async () => {
    const { storeId } = await seedStore();
    const t0 = Date.now();
    const { oldToken, newToken } = await loseProof(storeId, "prova.loja.example.com");
    let s = await row(storeId);
    expect(s.domainProofFailedAt).toBeInstanceOf(Date);
    expect(s.domainSuspendedAt).toBeNull();
    // Falha em curso (mesmo dentro da tolerância): o domínio já sai de uso (host, URLs públicas, origem do cartão).
    expect(await resolveStore("prova.loja.example.com", OPTS)).toBeNull();
    // Dentro da tolerância (71 h depois da 1ª falha): ainda não suspenso.
    expect((await recheckDomains(dns, new Date(t0 + PROOF_RECHECK_MS + 71 * HOUR))).suspended).toBe(0);
    expect((await row(storeId)).domainSuspendedAt).toBeNull();
    // Passada a tolerância: suspende.
    expect((await recheckDomains(dns, new Date(t0 + PROOF_RECHECK_MS + 78 * HOUR))).suspended).toBe(1);
    s = await row(storeId);
    expect(s.domain).toBe("prova.loja.example.com"); // nunca apaga sozinho
    expect(s.domainSuspendedAt).toBeInstanceOf(Date);
    expect(await resolveStore("prova.loja.example.com", OPTS)).toBeNull();
    const e = { MODE: "multi" as const, PLATFORM_DOMAIN: CFG.platformDomain, BASE_URL: "https://app.plataforma.example.com" };
    expect(await isServedHost("prova.loja.example.com", e)).toBe(false);
    expect(await storeCheckoutOrigins(storeId, { mode: "multi", platformDomain: CFG.platformDomain, baseUrl: "https://app.plataforma.example.com" })).not.toContain("https://prova.loja.example.com");
    const a = (await audits(storeId)).find((x) => x.action === "store.domainSuspended")!;
    expect(a.actor).toEqual({ kind: "system" });
    // Auditoria sem o VALOR de nenhum token (o antigo nem o novo).
    const all = JSON.stringify(await t.ownerDb.select().from(auditLog).where(eq(auditLog.storeId, storeId)));
    expect(newToken).not.toBe(oldToken);
    expect(all).not.toContain(oldToken);
    expect(all).not.toContain(newToken);
    expect((await audits(storeId)).map((x) => x.action)).toEqual(expect.arrayContaining(["store.domainProofLost", "store.domainSuspended"]));
    const v = await runAction(getDomain, owner(storeId), {});
    expect(v.enabled && v.active).toMatchObject({ suspended: true, proofFailing: true, txt: { value: newToken } });
  });

  test("perder a prova INVALIDA o desafio: o token novo é exigido e o TXT antigo (público) nunca reativa, nem em suspensão", async () => {
    const { storeId } = await seedStore();
    const { at, oldToken, newToken } = await loseProof(storeId, "prova.loja.example.com");
    expect(newToken).not.toBe(oldToken);
    // Quem controla o domínio agora copia o TXT ANTIGO (público) e aponta para a plataforma: não reativa nada.
    zone.txt.set("_pingapay.prova.loja.example.com", [oldToken]);
    expect((await recheckDomains(dns, new Date(at.getTime() + 7 * HOUR))).reactivated).toBe(0);
    let r = await runAction(verifyStoreDomain, owner(storeId), { target: "active" });
    expect(r.proof?.state).not.toBe("ok");
    expect((await row(storeId)).domainProofFailedAt).toBeInstanceOf(Date);
    // Suspenso, o antigo continua sem valer (job e botão).
    const now = await suspend(storeId, at);
    expect((await recheckDomains(dns, new Date(now.getTime() + 7 * HOUR))).reactivated).toBe(0);
    r = await runAction(verifyStoreDomain, owner(storeId), { target: "active" });
    expect(r.proof?.state).toBe("still_suspended");
    expect(await resolveStore("prova.loja.example.com", OPTS)).toBeNull();
    // Só o token NOVO (que o card mostra) reativa.
    zone.txt.set("_pingapay.prova.loja.example.com", [newToken]);
    r = await runAction(verifyStoreDomain, owner(storeId), { target: "active" });
    expect(r.proof?.state).toBe("reactivated");
    expect(r.view.active).toMatchObject({ suspended: false, proofFailing: false, txt: { value: newToken } });
    expect((await resolveStore("prova.loja.example.com", OPTS))?.id).toBe(storeId);
    expect((await audits(storeId)).some((x) => x.action === "store.domainReactivated")).toBe(true);
  });

  test("o job reativa sozinho quando o TXT NOVO aparece; dentro da tolerância, o TXT novo só limpa a falha", async () => {
    const a = await seedStore();
    const first = await loseProof(a.storeId, "prova.loja.example.com");
    zone.txt.set("_pingapay.prova.loja.example.com", [first.newToken]);
    expect((await recheckDomains(dns, new Date(first.at.getTime() + 7 * HOUR))).reactivated).toBe(0);
    const s = await row(a.storeId);
    expect(s).toMatchObject({ domainProofFailedAt: null, domainSuspendedAt: null });
    // Suspenso e depois o TXT novo: o job reativa.
    zone.txt.clear();
    const b = await seedStore();
    const second = await loseProof(b.storeId, "outra.loja.example.com");
    const now = await suspend(b.storeId, second.at);
    zone.txt.set("_pingapay.outra.loja.example.com", [second.newToken]);
    expect((await recheckDomains(dns, new Date(now.getTime() + 7 * HOUR))).reactivated).toBe(1);
    expect((await row(b.storeId)).domainSuspendedAt).toBeNull();
  });

  test("DNS fora do ar PAUSA o relógio da tolerância: queda longa seguida de volta sem o TXT não suspende na hora", async () => {
    const { storeId } = await seedStore();
    const { at } = await loseProof(storeId, "prova.loja.example.com");
    zone.down = true;
    let now = at;
    for (let i = 0; i < 14; i++) {
      now = new Date(now.getTime() + 7 * HOUR);
      expect((await recheckDomains(dns, now)).suspended).toBe(0); // ~98 h de queda
    }
    expect((await row(storeId)).domainSuspendedAt).toBeNull();
    // O resolvedor volta e o TXT continua ausente: a contagem retoma (não conta as 98 h da queda).
    zone.down = false;
    now = new Date(now.getTime() + 7 * HOUR);
    expect((await recheckDomains(dns, now)).suspended).toBe(0);
    const s = await row(storeId);
    expect(s.domainSuspendedAt).toBeNull();
    expect(s.domainProofFailedAt).toBeInstanceOf(Date);
    // Passadas as 72 h de ausência CONFIRMADA, suspende.
    expect((await suspend(storeId, now)) > now).toBe(true);
  });

  test("DNS fora do ar sem falha anterior não marca nada", async () => {
    const { storeId } = await seedStore();
    await activate(storeId, "prova.loja.example.com");
    zone.down = true;
    expect((await recheckDomains(dns, new Date(Date.now() + PROOF_RECHECK_MS + 1000))).suspended).toBe(0);
    const s = await row(storeId);
    expect(s).toMatchObject({ domainProofFailedAt: null, domainSuspendedAt: null });
  });

  test("Verificar agora com alvo explícito: o ativo suspenso não confere o pedido pendente em paralelo (e vice-versa)", async () => {
    const { storeId } = await seedStore();
    const { at, newToken } = await loseProof(storeId, "prova.loja.example.com");
    await suspend(storeId, at);
    await request(storeId, "novo.loja.example.com");
    const pendingToken = await token(storeId);
    // A prova do ativo volta; o pendente ainda não tem DNS.
    zone.txt.set("_pingapay.prova.loja.example.com", [newToken]);
    const r = await runAction(verifyStoreDomain, owner(storeId), { target: "active" });
    expect(r.proof?.state).toBe("reactivated");
    const s = await row(storeId);
    expect(s).toMatchObject({ domainSuspendedAt: null, pendingDomain: "novo.loja.example.com", domainCheckedAt: null });
    // target=pending confere só o pendente (e publicar o pendente ativa a troca).
    publish("novo.loja.example.com", pendingToken);
    const p = await runAction(verifyStoreDomain, owner(storeId), { target: "pending" });
    expect(p.proof).toBeNull();
    expect(p.outcome.state).toBe("active");
    expect((await row(storeId)).domain).toBe("novo.loja.example.com");
  });

  test("alvo pending sem pedido pendente: not_found (não cai no ativo)", async () => {
    const { storeId } = await seedStore();
    await activate(storeId, "prova.loja.example.com");
    expect(await code(runAction(verifyStoreDomain, owner(storeId), { target: "pending" }))).toBe("not_found");
  });

  test("resultado antigo de applyProofCheck depois de remoção, troca ou invalidação do desafio é descartado (conflict)", async () => {
    const stale = (storeId: string, checked: { domain: string; token: string }) =>
      withStore(storeId, (tx) => applyProofCheck(tx, storeId, checked, { ok: true, txt: true, route: true, problems: [] }, { actor: { kind: "system" }, origin: "system" })).catch((e: ActionError) => e.code);
    // Remoção.
    const a = await seedStore();
    const tokA = await activate(a.storeId, "a.loja.example.com");
    await runAction(removeStoreDomain, owner(a.storeId), { which: "active" });
    expect(await stale(a.storeId, { domain: "a.loja.example.com", token: tokA })).toBe("conflict");
    // Troca do domínio ativo.
    const b = await seedStore();
    const tokB = await activate(b.storeId, "b.loja.example.com");
    await request(b.storeId, "b2.loja.example.com");
    publish("b2.loja.example.com", await token(b.storeId));
    await runAction(verifyStoreDomain, owner(b.storeId), { target: "pending" });
    expect(await stale(b.storeId, { domain: "b.loja.example.com", token: tokB })).toBe("conflict");
    // Desafio invalidado (token rotacionado): um "ok" calculado com o token antigo não reativa nada.
    const c = await seedStore();
    const { oldToken } = await loseProof(c.storeId, "c.loja.example.com");
    expect(await stale(c.storeId, { domain: "c.loja.example.com", token: oldToken })).toBe("conflict");
    expect((await row(c.storeId)).domainProofFailedAt).toBeInstanceOf(Date);
  });

  test("domínio da CLI (sem token) não é reverificado nem suspenso", async () => {
    const { storeId } = await seedStore();
    await t.ownerDb.update(store).set({ domain: "cli.loja.example.com" }).where(eq(store.id, storeId));
    expect((await recheckDomains(dns, new Date(Date.now() + 30 * 24 * HOUR))).checked).toBe(0);
    expect((await resolveStore("cli.loja.example.com", OPTS))?.id).toBe(storeId);
  });

  test("a CLI store-domain (setter real) troca ou remove o domínio e zera token, prova, suspensão e pedido pendente", async () => {
    const { storeId } = await seedStore();
    const slug = (await row(storeId)).slug;
    const { at } = await loseProof(storeId, "prova.loja.example.com");
    await suspend(storeId, at);
    await request(storeId, "pendente.loja.example.com");
    const cleared = { domainToken: null, domainActivatedAt: null, domainProofCheckedAt: null, domainProofFailedAt: null, domainSuspendedAt: null, pendingDomain: null, pendingDomainToken: null, pendingDomainAt: null, domainCheckedAt: null, domainCheckError: null };
    await setStoreDomain({ slug, domain: "cli.loja.example.com" }, CFG.platformDomain);
    expect(await row(storeId)).toMatchObject({ domain: "cli.loja.example.com", ...cleared });
    // O domínio novo da CLI não é reverificado nem herda a suspensão: roteia.
    expect((await resolveStore("cli.loja.example.com", OPTS))?.id).toBe(storeId);
    // Remoção pela CLI de um domínio com prova também zera tudo.
    await t.ownerDb.update(store).set({ domainToken: "x".repeat(32), domainProofFailedAt: new Date(), domainSuspendedAt: new Date() }).where(eq(store.id, storeId));
    await setStoreDomain({ slug, domain: null }, CFG.platformDomain);
    expect(await row(storeId)).toMatchObject({ domain: null, ...cleared });
  });

  test("remover o domínio suspenso limpa a prova; depois outra loja pode pedi-lo", async () => {
    const a = await seedStore();
    const b = await seedStore();
    await activate(a.storeId, "prova.loja.example.com");
    await t.ownerDb.update(store).set({ domainSuspendedAt: new Date() }).where(eq(store.id, a.storeId));
    await runAction(removeStoreDomain, owner(a.storeId), { which: "active" });
    expect(await row(a.storeId)).toMatchObject({ domain: null, domainToken: null, domainSuspendedAt: null, domainProofFailedAt: null });
    await request(b.storeId, "prova.loja.example.com");
  });
});

describe("job: cancelamento e orçamento", () => {
  test("signal já abortado: nenhuma loja é conferida; orçamento zerado também para", async () => {
    const { storeId } = await seedStore();
    await request(storeId, "lote.loja.example.com");
    const ctl = new AbortController();
    ctl.abort();
    expect((await recheckDomains(dns, new Date(), ctl.signal)).checked).toBe(0);
    expect((await recheckDomains(dns, new Date(), undefined, 0)).checked).toBe(0);
    expect((await row(storeId)).domainCheckedAt).toBeNull();
    expect((await recheckDomains(dns)).checked).toBe(1);
  });

  test("aborta no meio do lote: o que sobrou fica para a próxima rodada", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { storeId } = await seedStore();
      ids.push(storeId);
      await request(storeId, `lote${i}.loja.example.com`);
    }
    const ctl = new AbortController();
    let calls = 0;
    const abortAfterFirst: DnsLookup = {
      ...dns,
      async resolveTxt(name) {
        if (++calls === 1) ctl.abort();
        return dns.resolveTxt(name);
      },
    };
    expect((await recheckDomains(abortAfterFirst, new Date(), ctl.signal)).checked).toBe(1);
    expect((await recheckDomains(dns, new Date(Date.now() + 10 * 60 * 1000))).checked).toBeGreaterThanOrEqual(2);
  });
});

describe("alerta de ativações em rajada", () => {
  test("acima do limite por hora loga domain.activations_burst (sem bloquear); abaixo, não", async () => {
    const calls: unknown[][] = [];
    const orig = log.warn;
    log.warn = ((...a: unknown[]) => void calls.push(a)) as typeof log.warn;
    try {
      for (let i = 0; i < 3; i++) {
        const { storeId } = await seedStore();
        await t.ownerDb.update(store).set({ domainActivatedAt: new Date() }).where(eq(store.id, storeId));
      }
      expect(await withStore((await seedStore()).storeId, (tx) => warnActivationsBurst(tx, new Date(), 5))).toBe(3);
      expect(calls.some((c) => c[0] === "domain.activations_burst")).toBe(false);
      await withStore((await seedStore()).storeId, (tx) => warnActivationsBurst(tx, new Date(), 2));
      const burst = calls.find((c) => c[0] === "domain.activations_burst");
      expect(burst?.[1]).toEqual({ activationsLastHour: 3, limit: 2 });
    } finally {
      log.warn = orig;
    }
  });
});

describe("domínio do painel só em uso com a prova confirmada há até 18 h", () => {
  const ORIGINS = { mode: "multi" as const, platformDomain: CFG.platformDomain, baseUrl: "https://app.plataforma.example.com" };
  test("prova velha (>18 h): host não roteia, ask nega, origem do cartão sai; prova nova: tudo volta", async () => {
    const { storeId } = await seedStore();
    await activate(storeId, "uso.loja.example.com");
    const e = { MODE: "multi" as const, PLATFORM_DOMAIN: CFG.platformDomain, BASE_URL: "https://app.plataforma.example.com" };
    expect((await resolveStore("uso.loja.example.com", OPTS))?.id).toBe(storeId);
    expect(await storeCheckoutOrigins(storeId, ORIGINS)).toContain("https://uso.loja.example.com");
    // 17 h depois da última confirmação: ainda vale.
    await t.ownerDb.update(store).set({ domainProofOkAt: new Date(Date.now() - 17 * HOUR) }).where(eq(store.id, storeId));
    expect((await resolveStore("uso.loja.example.com", OPTS))?.id).toBe(storeId);
    // 19 h: sai de uso em tudo (o host próprio deixa de ser a origem confiável do cartão).
    await t.ownerDb.update(store).set({ domainProofOkAt: new Date(Date.now() - 19 * HOUR) }).where(eq(store.id, storeId));
    expect(await resolveStore("uso.loja.example.com", OPTS)).toBeNull();
    expect(await isServedHost("uso.loja.example.com", e)).toBe(false);
    expect(await storeCheckoutOrigins(storeId, ORIGINS)).not.toContain("https://uso.loja.example.com");
    expect(await storeCheckoutOrigins(storeId, ORIGINS)).toContain(`https://${(await row(storeId)).slug}.${CFG.platformDomain}`);
    // Nunca confirmada (ex.: ativada antes da migração): também fora.
    await t.ownerDb.update(store).set({ domainProofOkAt: null }).where(eq(store.id, storeId));
    expect(await resolveStore("uso.loja.example.com", OPTS)).toBeNull();
    // O job confirma de novo e o domínio volta (a conferência acontece a cada 6 h, dentro da janela).
    await t.ownerDb.update(store).set({ domainProofCheckedAt: new Date(Date.now() - 7 * HOUR) }).where(eq(store.id, storeId));
    expect((await recheckDomains(dns)).checked).toBe(1);
    expect((await resolveStore("uso.loja.example.com", OPTS))?.id).toBe(storeId);
    expect(await storeCheckoutOrigins(storeId, ORIGINS)).toContain("https://uso.loja.example.com");
  });

  test("domínio da CLI (sem prova): roteia e fica na origem do cartão, como sempre, sem nenhuma confirmação", async () => {
    const { storeId } = await seedStore();
    await t.ownerDb.update(store).set({ domain: "cli-uso.loja.example.com" }).where(eq(store.id, storeId));
    expect((await resolveStore("cli-uso.loja.example.com", OPTS))?.id).toBe(storeId);
    expect(await storeCheckoutOrigins(storeId, ORIGINS)).toContain("https://cli-uso.loja.example.com");
  });

  test("painel: a ativação marca domain_by_panel e domain_proof_ok_at; reconferência OK renova; remover limpa", async () => {
    const { storeId } = await seedStore();
    await activate(storeId, "marca.loja.example.com");
    const s = await row(storeId);
    expect(s.domainByPanel).toBe(true);
    expect(s.domainProofOkAt).toBeInstanceOf(Date);
    await t.ownerDb.update(store).set({ domainProofOkAt: new Date(Date.now() - 10 * HOUR), domainProofCheckedAt: new Date(Date.now() - 7 * HOUR) }).where(eq(store.id, storeId));
    await recheckDomains(dns);
    expect(Date.now() - (await row(storeId)).domainProofOkAt!.getTime()).toBeLessThan(60_000);
    await runAction(removeStoreDomain, owner(storeId), { which: "active" });
    expect(await row(storeId)).toMatchObject({ domainByPanel: false, domainProofOkAt: null, domainProofPausedS: 0 });
  });

  test("TXT sumido NÃO atualiza domain_proof_ok_at (a confirmação envelhece)", async () => {
    const { storeId } = await seedStore();
    await activate(storeId, "envelhece.loja.example.com");
    const before = (await row(storeId)).domainProofOkAt!;
    zone.txt.clear();
    await recheckDomains(dns, new Date(Date.now() + PROOF_RECHECK_MS + 1000));
    expect((await row(storeId)).domainProofOkAt!.getTime()).toBe(before.getTime());
  });

  test("snippet do t.js (store.getSettings): domínio do painel → src na plataforma; da CLI → como antes", async () => {
    const a = await seedStore();
    await t.ownerDb.update(store).set({ domain: "snip-a.loja.example.com", domainByPanel: true, domainProofOkAt: new Date() }).where(eq(store.id, a.storeId));
    const sa = await runAction(getStoreSettings, { storeId: a.storeId, actor: { kind: "user", userId: crypto.randomUUID(), role: "owner" }, origin: "panel" }, {});
    // MODE=single nos testes: o endereço da plataforma é o BASE_URL; o domínio do painel nunca serve o script.
    expect(sa.trackingSnippet).toContain('src="http://localhost:3000/t.js"');
    expect(sa.trackingSnippet).not.toContain("snip-a.loja.example.com/t.js");
    expect(sa.trackingSnippet).toContain('data-checkout="snip-a.loja.example.com"');
    const b = await seedStore();
    await t.ownerDb.update(store).set({ domain: "snip-b.loja.example.com" }).where(eq(store.id, b.storeId));
    const sb = await runAction(getStoreSettings, { storeId: b.storeId, actor: { kind: "user", userId: crypto.randomUUID(), role: "owner" }, origin: "panel" }, {});
    expect(sb.trackingSnippet).toBe('<script src="https://snip-b.loja.example.com/t.js" data-checkout="snip-b.loja.example.com" defer></script>');
  });
});

describe("pausa limitada a 7 dias de indisponibilidade verificada", () => {
  test("queda total além de 7 dias: a pausa para no teto e a contagem das 72 h volta a andar", async () => {
    const { storeId } = await seedStore();
    const { at } = await loseProof(storeId, "teto.loja.example.com");
    zone.down = true;
    let now = at;
    for (let i = 0; i < 30; i++) {
      now = new Date(now.getTime() + 7 * HOUR); // 210 h de queda
      await recheckDomains(dns, now);
    }
    const s = await row(storeId);
    expect(s.domainProofPausedS).toBe(PROOF_PAUSE_CAP_S);
    expect(s.domainSuspendedAt).toBeNull();
    // Resolvedor volta, TXT ainda ausente: com a pausa limitada, a suspensão chega em ≤ 3 dias (sem teto, a falha teria sido
    // "empurrada" até agora e levaria 72 h inteiras).
    zone.down = false;
    let suspendedAfterH = 0;
    for (let i = 1; i <= 12 && !(await row(storeId)).domainSuspendedAt; i++) {
      now = new Date(now.getTime() + 7 * HOUR);
      suspendedAfterH = i * 7;
      await recheckDomains(dns, now);
    }
    expect((await row(storeId)).domainSuspendedAt).toBeInstanceOf(Date);
    expect(suspendedAfterH).toBeLessThanOrEqual(35);
  });
});

describe("migração 0045: domínios ativados pelo painel antes dela", () => {
  const stmts = readFileSync(new URL("../drizzle/0045_domain_proof_ok.sql", import.meta.url), "utf8")
    .split("--> statement-breakpoint")
    .map((x) => x.trim())
    .filter((x) => /^UPDATE/m.test(x.replace(/^--.*$/gm, "").trim()))
    .map((x) => x.replace(/^--.*$/gm, "").trim());

  test("loja ativada pelo painel (sem token) vira do painel, com token novo e sem prova confirmada; a da CLI fica isenta", async () => {
    const a = await seedStore();
    const b = await seedStore();
    const c = await seedStore();
    await t.ownerDb
      .update(store)
      .set({ domain: "painel-antigo.loja.example.com", domainActivatedAt: new Date(), domainProofOkAt: new Date(), domainProofCheckedAt: new Date() })
      .where(eq(store.id, a.storeId));
    await t.ownerDb.update(store).set({ domain: "cli-antigo.loja.example.com" }).where(eq(store.id, b.storeId));
    // Loja que o painel ativou e a CLI ANTIGA trocou depois (sem limpar o timestamp): o histórico mostra `store.setDomain`.
    const d = await seedStore();
    await t.ownerDb.update(store).set({ domain: "cli-trocou.loja.example.com", domainActivatedAt: new Date(Date.now() - 3600_000), domainToken: "x".repeat(32), domainProofOkAt: new Date(), domainProofFailedAt: new Date() }).where(eq(store.id, d.storeId));
    await t.ownerDb.insert(auditLog).values({ storeId: d.storeId, actor: { kind: "system" }, origin: "system", action: "store.setDomain", input: { domain: "cli-trocou.loja.example.com" }, ok: true });
    expect(stmts.length).toBe(3);
    for (const q of stmts) await t.ownerDb.execute(sql.raw(q));
    const ra = await row(a.storeId);
    expect(ra).toMatchObject({ domainByPanel: true, domainProofOkAt: null, domainProofCheckedAt: null });
    expect(ra.domainToken).toMatch(/^[0-9a-f]{64}$/);
    expect(await resolveStore("painel-antigo.loja.example.com", OPTS)).toBeNull();
    expect(await row(b.storeId)).toMatchObject({ domainByPanel: false, domainToken: null });
    expect((await resolveStore("cli-antigo.loja.example.com", OPTS))?.id).toBe(b.storeId);
    expect(await row(c.storeId)).toMatchObject({ domain: null, domainByPanel: false, domainToken: null });
    // Trocada pela CLI depois da ativação: NÃO vira do painel e a prova antiga é limpa; roteia como domínio da CLI.
    expect(await row(d.storeId)).toMatchObject({ domain: "cli-trocou.loja.example.com", domainByPanel: false, domainToken: null, domainActivatedAt: null, domainProofOkAt: null, domainProofFailedAt: null });
    expect((await resolveStore("cli-trocou.loja.example.com", OPTS))?.id).toBe(d.storeId);
    // O job pega primeiro quem nunca foi conferido e, com o TXT certo no DNS, confirma.
    zone.txt.set("_pingapay.painel-antigo.loja.example.com", [ra.domainToken!]);
    zone.cname.set("painel-antigo.loja.example.com", CFG.cnameTarget);
    expect((await recheckDomains(dns)).checked).toBe(1);
    expect((await resolveStore("painel-antigo.loja.example.com", OPTS))?.id).toBe(a.storeId);
  });
});

describe("prontidão do host da plataforma da loja (links com segredo)", () => {
  const warns = () => {
    const calls: unknown[][] = [];
    const orig = log.warn;
    log.warn = ((...a: unknown[]) => void calls.push(a)) as typeof log.warn;
    return { calls, restore: () => void (log.warn = orig) };
  };
  const OK = async () => new Response("{}", { status: 200 });
  afterAll(() => setReadinessFetchForTests(OK));

  test("a checagem pede SÓ o /api/health do host da plataforma da loja (nunca o domínio da pessoa), com timeout e sem seguir redirecionamento", async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    setReadinessFetchForTests(async (u, init) => {
      seen.push({ url: String(u), init });
      return new Response("{}", { status: 200 });
    });
    const { storeId } = await seedStore();
    await activate(storeId, "pronto.loja.example.com");
    const slug = (await row(storeId)).slug;
    expect(seen.map((x) => x.url)).toEqual([`https://${slug}.${CFG.platformDomain}/api/health`]);
    expect(seen[0]!.init?.redirect).toBe("manual");
    expect(seen[0]!.init?.signal).toBeInstanceOf(AbortSignal);
    expect(seen.some((x) => x.url.includes("pronto.loja.example.com"))).toBe(false);
    expect((await row(storeId)).domainSlugHostFailedAt).toBeNull();
    setReadinessFetchForTests(OK);
  });

  test("host não atendido na ativação: grava o estado, o card avisa, loga domain.slug_host_unreachable uma vez e NÃO bloqueia a ativação", async () => {
    setReadinessFetchForTests(async () => {
      throw new Error("ECONNREFUSED");
    });
    const w = warns();
    try {
      const { storeId } = await seedStore();
      await request(storeId, "fora.loja.example.com");
      publish("fora.loja.example.com", await token(storeId));
      const r = await runAction(verifyStoreDomain, owner(storeId), {});
      expect(r.outcome.state).toBe("active"); // ativou mesmo assim
      expect((await row(storeId)).domain).toBe("fora.loja.example.com");
      const s = await row(storeId);
      expect(s.domainSlugHostFailedAt).toBeInstanceOf(Date);
      const v = await runAction(getDomain, owner(storeId), {});
      expect(v.enabled && v.active?.slugHostUnreachable).toBe(true);
      expect(w.calls.filter((c) => c[0] === "domain.slug_host_unreachable")).toHaveLength(1);
      expect(w.calls.find((c) => c[0] === "domain.slug_host_unreachable")?.[1]).toMatchObject({ storeId, host: `${s.slug}.${CFG.platformDomain}` });
      // Reconferência (job) com o host ainda fora: continua marcado, sem repetir o log.
      await t.ownerDb.update(store).set({ domainProofCheckedAt: new Date(Date.now() - 7 * HOUR) }).where(eq(store.id, storeId));
      await recheckDomains(dns);
      expect(w.calls.filter((c) => c[0] === "domain.slug_host_unreachable")).toHaveLength(1);
      expect((await row(storeId)).domainSlugHostFailedAt!.getTime()).toBe(s.domainSlugHostFailedAt!.getTime());
      // O operador liga o host: a próxima reconferência limpa o aviso.
      setReadinessFetchForTests(OK);
      await t.ownerDb.update(store).set({ domainProofCheckedAt: new Date(Date.now() - 7 * HOUR) }).where(eq(store.id, storeId));
      await recheckDomains(dns);
      expect((await row(storeId)).domainSlugHostFailedAt).toBeNull();
    } finally {
      w.restore();
      setReadinessFetchForTests(OK);
    }
  });

  test("resposta que não é 200 (404, 502) também é 'não atendido'; ativação pelo job checa também", async () => {
    setReadinessFetchForTests(async () => new Response("nope", { status: 404 }));
    const { storeId } = await seedStore();
    await request(storeId, "job.loja.example.com");
    publish("job.loja.example.com", await token(storeId));
    expect((await recheckDomains(dns)).activated).toBe(1);
    expect((await row(storeId)).domainSlugHostFailedAt).toBeInstanceOf(Date);
    setReadinessFetchForTests(OK);
  });
});
