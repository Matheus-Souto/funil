// Domínio próprio do checkout (src/lib/domain): pedido, verificação por DNS (resolvedor falso), ativação atômica, troca,
// remoção, conflito entre lojas, limites, o job de reconferência e o `ask` do Caddy. Banco de verdade, DNS falso.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { ActionError, runAction, type Actor } from "@/lib/actions/core";
import { TOKEN_DENIED } from "@/lib/actions/core";
import { listActions } from "@/lib/actions/registry";
import { hasPermission, type Role } from "@/lib/actions/permissions";
import "@/lib/actions/all";
import { auditLog, rateLimit, store } from "@/lib/db/schema";
import { storeBaseUrl } from "@/lib/delivery/links";
import { getDomain, removeStoreDomain, requestStoreDomain, setDnsForTests, verifyStoreDomain } from "@/lib/domain/actions";
import { isServedHost } from "@/lib/domain/ask";
import { PENDING_TTL_MS, PROOF_RECHECK_MS, applyDnsCheck, setDomainConfigForTests, warnActivationsBurst, type DomainConfig } from "@/lib/domain/core";
import type { DnsLookup } from "@/lib/domain/dns";
import { RECHECK_BATCH, recheckDomains } from "@/lib/domain/job";
import { log } from "@/lib/log";
import { withStore } from "@/lib/db/client";
import { resolveStore, storeCheckoutOrigins } from "@/lib/stores";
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
});
afterAll(async () => {
  setDomainConfigForTests(undefined);
  setDnsForTests(null);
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
    expect(storeBaseUrl({ domain: r.domain, slug: r.slug }, { MODE: "multi", BASE_URL: "https://app.plataforma.example.com", PLATFORM_DOMAIN: CFG.platformDomain })).toBe(`https://${r.slug}.${CFG.platformDomain}`);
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
    await activate(storeId, "prova.loja.example.com");
    zone.txt.clear();
    const t0 = Date.now();
    // 1ª falha: começa a contar; ainda roteia.
    expect((await recheckDomains(dns, new Date(t0 + PROOF_RECHECK_MS + 1000))).suspended).toBe(0);
    let s = await row(storeId);
    expect(s.domainProofFailedAt).toBeInstanceOf(Date);
    expect(s.domainSuspendedAt).toBeNull();
    expect((await resolveStore("prova.loja.example.com", OPTS))?.id).toBe(storeId);
    // Dentro da tolerância (71 h depois da 1ª falha): segue ativo.
    expect((await recheckDomains(dns, new Date(t0 + PROOF_RECHECK_MS + 71 * HOUR))).suspended).toBe(0);
    expect((await resolveStore("prova.loja.example.com", OPTS))?.id).toBe(storeId);
    // Passada a tolerância: suspende.
    const r = await recheckDomains(dns, new Date(t0 + PROOF_RECHECK_MS + 78 * HOUR));
    expect(r.suspended).toBe(1);
    s = await row(storeId);
    expect(s.domain).toBe("prova.loja.example.com"); // nunca apaga sozinho
    expect(s.domainSuspendedAt).toBeInstanceOf(Date);
    expect(await resolveStore("prova.loja.example.com", OPTS)).toBeNull();
    const e = { MODE: "multi" as const, PLATFORM_DOMAIN: CFG.platformDomain, BASE_URL: "https://app.plataforma.example.com" };
    expect(await isServedHost("prova.loja.example.com", e)).toBe(false);
    expect(await storeCheckoutOrigins(storeId, { mode: "multi", platformDomain: CFG.platformDomain, baseUrl: "https://app.plataforma.example.com" })).not.toContain("https://prova.loja.example.com");
    const a = (await audits(storeId)).find((x) => x.action === "store.domainSuspended")!;
    expect(a.actor).toEqual({ kind: "system" });
    expect(JSON.stringify(a.input)).not.toMatch(/token/i);
    const v = await runAction(getDomain, owner(storeId), {});
    expect(v.enabled && v.active).toMatchObject({ suspended: true, proofFailing: true });
  });

  test("TXT volta: reativa sozinho no job (ou pelo Verificar agora), auditado", async () => {
    const { storeId } = await seedStore();
    const tok = await activate(storeId, "prova.loja.example.com");
    await t.ownerDb.update(store).set({ domainSuspendedAt: new Date(), domainProofFailedAt: new Date(Date.now() - 80 * HOUR), domainProofCheckedAt: new Date(Date.now() - 7 * HOUR) }).where(eq(store.id, storeId));
    expect(await resolveStore("prova.loja.example.com", OPTS)).toBeNull();
    // Ainda sem TXT: continua suspenso (e o suspenso segue sendo reconferido).
    zone.txt.clear();
    expect((await recheckDomains(dns)).suspended).toBe(0);
    expect((await row(storeId)).domainSuspendedAt).toBeInstanceOf(Date);
    // Volta o TXT: o botão da loja reativa na hora.
    zone.txt.set("_pingapay.prova.loja.example.com", [tok]);
    const r = await runAction(verifyStoreDomain, owner(storeId), {});
    expect(r.proof?.state).toBe("reactivated");
    expect(r.view.active).toMatchObject({ suspended: false, proofFailing: false });
    expect((await resolveStore("prova.loja.example.com", OPTS))?.id).toBe(storeId);
    expect((await audits(storeId)).some((x) => x.action === "store.domainReactivated")).toBe(true);
  });

  test("o job também reativa (TXT volta antes da loja clicar)", async () => {
    const { storeId } = await seedStore();
    const tok = await activate(storeId, "prova.loja.example.com");
    await t.ownerDb.update(store).set({ domainSuspendedAt: new Date(), domainProofFailedAt: new Date(Date.now() - 80 * HOUR), domainProofCheckedAt: new Date(Date.now() - 7 * HOUR) }).where(eq(store.id, storeId));
    zone.txt.set("_pingapay.prova.loja.example.com", [tok]);
    expect((await recheckDomains(dns)).reactivated).toBe(1);
    expect((await row(storeId)).domainSuspendedAt).toBeNull();
  });

  test("DNS fora do ar não conta como prova perdida (não suspende por falha do resolvedor)", async () => {
    const { storeId } = await seedStore();
    await activate(storeId, "prova.loja.example.com");
    await t.ownerDb.update(store).set({ domainProofFailedAt: new Date(Date.now() - 100 * HOUR) }).where(eq(store.id, storeId));
    zone.down = true;
    expect((await recheckDomains(dns, new Date(Date.now() + PROOF_RECHECK_MS + 1000))).suspended).toBe(0);
    expect((await row(storeId)).domainSuspendedAt).toBeNull();
  });

  test("domínio da CLI (sem token) não é reverificado nem suspenso", async () => {
    const { storeId } = await seedStore();
    await t.ownerDb.update(store).set({ domain: "cli.loja.example.com" }).where(eq(store.id, storeId));
    expect((await recheckDomains(dns, new Date(Date.now() + 30 * 24 * HOUR))).checked).toBe(0);
    expect((await resolveStore("cli.loja.example.com", OPTS))?.id).toBe(storeId);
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
