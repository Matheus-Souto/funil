import { describe, expect, test } from "bun:test";
import { checkDomainDns, resolversFrom, type DnsLookup } from "@/lib/domain/dns";

const TOKEN = "tok-abc_123";
const TARGET = { cname: "cname.plataforma.example.com", ip: "203.0.113.10" };

type Zone = { aaaa?: Record<string, string[]>; servfail?: Set<string>; txt?: Record<string, string[][]>; cname?: Record<string, string>; a?: Record<string, string[]>; fail?: "timeout" };
function fakeDns(z: Zone): DnsLookup & { calls: string[] } {
  const calls: string[] = [];
  const err = (code: string) => Object.assign(new Error(code), { code });
  return {
    calls,
    async resolveTxt(name) {
      calls.push(`TXT ${name}`);
      if (z.fail) throw err("ETIMEOUT");
      if (z.servfail?.has(name)) throw err("ESERVFAIL");
      const v = z.txt?.[name];
      if (!v) throw err("ENODATA");
      return v;
    },
    async resolveCname(name) {
      calls.push(`CNAME ${name}`);
      if (z.fail) throw err("ETIMEOUT");
      const v = z.cname?.[name];
      if (!v) throw err("ENODATA");
      return [v];
    },
    async resolve6(name) {
      calls.push(`AAAA ${name}`);
      if (z.fail) throw err("ETIMEOUT");
      if (z.servfail?.has(`6:${name}`)) throw err("ESERVFAIL");
      const v = z.aaaa?.[name];
      if (!v) throw err("ENODATA");
      return v;
    },
    async resolve4(name) {
      calls.push(`A ${name}`);
      if (z.fail) throw err("ETIMEOUT");
      if (z.servfail?.has(name)) throw err("ESERVFAIL");
      const v = z.a?.[name];
      if (!v) throw err("ENOTFOUND");
      return v;
    },
  };
}
const D = "checkout.loja.example.com";
const TXT = `_pingapay.${D}`;

describe("checkDomainDns", () => {
  test("TXT certo + CNAME direto para o alvo: ok", async () => {
    const r = await checkDomainDns(D, TOKEN, TARGET, fakeDns({ txt: { [TXT]: [[TOKEN]] }, cname: { [D]: "cname.plataforma.example.com." } }));
    expect(r).toEqual({ ok: true, txt: true, route: true, problems: [] });
  });

  test("CNAME em cadeia (segue os saltos) até o alvo, e TXT quebrado em pedaços", async () => {
    const dns = fakeDns({
      txt: { [TXT]: [["outro"], [TOKEN.slice(0, 4), TOKEN.slice(4)]] },
      cname: { [D]: "meio.cdn.example.net", "meio.cdn.example.net": "CNAME.Plataforma.Example.com" },
    });
    expect((await checkDomainDns(D, TOKEN, TARGET, dns)).ok).toBe(true);
  });

  test("domínio raiz com A igual ao IP do servidor: ok", async () => {
    const apex = "loja.example.com";
    const r = await checkDomainDns(apex, TOKEN, TARGET, fakeDns({ txt: { [`_pingapay.${apex}`]: [[TOKEN]] }, a: { [apex]: ["203.0.113.10"] } }));
    expect(r.ok).toBe(true);
  });

  test("CNAME que termina num nome cujo A é o IP do servidor: ok", async () => {
    const r = await checkDomainDns(D, TOKEN, TARGET, fakeDns({ txt: { [TXT]: [[TOKEN]] }, cname: { [D]: "lb.example.net" }, a: { "lb.example.net": ["203.0.113.10"] } }));
    expect(r.ok).toBe(true);
  });

  test("conjunto MISTO de A (o IP da plataforma + um A alheio) NÃO confirma; todos do servidor confirma", async () => {
    const z = (a: string[]) => fakeDns({ txt: { [TXT]: [[TOKEN]] }, a: { [D]: a, [TARGET.cname]: ["203.0.113.10", "203.0.113.11"] } });
    expect((await checkDomainDns(D, TOKEN, TARGET, z(["203.0.113.10", "198.51.100.7"]))).route).toBe(false);
    expect((await checkDomainDns(D, TOKEN, TARGET, z(["198.51.100.7", "203.0.113.10", "203.0.113.11"]))).problems).toEqual(["route_missing"]);
    expect((await checkDomainDns(D, TOKEN, TARGET, z(["203.0.113.10", "203.0.113.11"]))).ok).toBe(true);
    expect((await checkDomainDns(D, TOKEN, TARGET, z(["203.0.113.10"]))).ok).toBe(true);
  });

  test("AAAA no domínio NÃO confirma (sem lista autorizada de IPv6), mesmo com o A certo; sem AAAA, confirma", async () => {
    const withAaaa = fakeDns({ txt: { [TXT]: [[TOKEN]] }, a: { [D]: [TARGET.ip!] }, aaaa: { [D]: ["2001:db8::1"] } });
    const r = await checkDomainDns(D, TOKEN, TARGET, withAaaa);
    expect(r).toMatchObject({ ok: false, txt: true, route: false, problems: ["route_missing"] });
    // Só AAAA, sem A: também não.
    expect((await checkDomainDns(D, TOKEN, TARGET, fakeDns({ txt: { [TXT]: [[TOKEN]] }, aaaa: { [D]: ["2001:db8::1"] } }))).route).toBe(false);
    // Misto A certo + AAAA de outro servidor, atrás de um nome intermediário (cadeia de CNAME).
    const chain = fakeDns({ txt: { [TXT]: [[TOKEN]] }, cname: { [D]: "lb.example.net" }, a: { "lb.example.net": [TARGET.ip!] }, aaaa: { "lb.example.net": ["2001:db8::9"] } });
    expect((await checkDomainDns(D, TOKEN, TARGET, chain)).route).toBe(false);
    // O CNAME direto para o alvo da plataforma segue confirmando (o AAAA do alvo é da plataforma).
    expect((await checkDomainDns(D, TOKEN, TARGET, fakeDns({ txt: { [TXT]: [[TOKEN]] }, cname: { [D]: TARGET.cname }, aaaa: { [TARGET.cname]: ["2001:db8::1"] } }))).ok).toBe(true);
  });

  test("SERVFAIL na consulta AAAA: não confirma (falha fechada)", async () => {
    const dns = fakeDns({ txt: { [TXT]: [[TOKEN]] }, a: { [D]: [TARGET.ip!] }, servfail: new Set([`6:${D}`]) });
    expect((await checkDomainDns(D, TOKEN, TARGET, dns)).route).toBe(false);
  });

  test("A com outro IP (ex.: proxy da Cloudflare ligado): rota ausente", async () => {
    const r = await checkDomainDns(D, TOKEN, TARGET, fakeDns({ txt: { [TXT]: [[TOKEN]] }, a: { [D]: ["104.16.0.1"] } }));
    expect(r).toEqual({ ok: false, txt: true, route: false, problems: ["route_missing"] });
  });

  test("sem IP configurado: vale o A do próprio alvo cname.<PLATFORM_DOMAIN> (apex com A ou ALIAS/flattening); outro A não", async () => {
    const noIp = { cname: TARGET.cname, ip: null };
    const target = { [TARGET.cname]: ["203.0.113.10"] };
    const ok = await checkDomainDns(D, TOKEN, noIp, fakeDns({ txt: { [TXT]: [[TOKEN]] }, a: { [D]: ["203.0.113.10"], ...target } }));
    expect(ok.route).toBe(true);
    const bad = await checkDomainDns(D, TOKEN, noIp, fakeDns({ txt: { [TXT]: [[TOKEN]] }, a: { [D]: ["198.51.100.7"], ...target } }));
    expect(bad.route).toBe(false);
    // O alvo sem A (nada para comparar): não confirma.
    expect((await checkDomainDns(D, TOKEN, noIp, fakeDns({ txt: { [TXT]: [[TOKEN]] }, a: { [D]: ["203.0.113.10"] } }))).route).toBe(false);
  });

  test("TXT ausente: txt_missing; TXT com outro valor: txt_wrong (token de outra loja não vale)", async () => {
    const route = { cname: { [D]: TARGET.cname } };
    expect((await checkDomainDns(D, TOKEN, TARGET, fakeDns({ ...route }))).problems).toEqual(["txt_missing"]);
    const wrong = await checkDomainDns(D, TOKEN, TARGET, fakeDns({ ...route, txt: { [TXT]: [["token-de-outra-loja"]] } }));
    expect(wrong).toEqual({ ok: false, txt: false, route: true, problems: ["txt_wrong"] });
  });

  test("nada configurado: faltam as duas coisas", async () => {
    expect((await checkDomainDns(D, TOKEN, TARGET, fakeDns({}))).problems).toEqual(["txt_missing", "route_missing"]);
  });

  test("laço de CNAME termina (sem rota) em vez de travar", async () => {
    const r = await checkDomainDns(D, TOKEN, TARGET, fakeDns({ txt: { [TXT]: [[TOKEN]] }, cname: { [D]: "a.example.net", "a.example.net": D } }));
    expect(r.route).toBe(false);
  });

  test("resolvedor funcional que dá SERVFAIL só para o domínio (controle responde): prova NÃO confirmada, não 'indisponível'", async () => {
    const dns = fakeDns({ servfail: new Set([TXT]), cname: { [D]: TARGET.cname }, a: { [TARGET.cname]: [TARGET.ip!] } });
    const r = await checkDomainDns(D, TOKEN, TARGET, dns);
    expect(r.ok).toBe(false);
    expect(r.problems).toEqual(["txt_missing"]);
    expect(r.problems).not.toContain("dns_unavailable");
  });

  test("tudo fora do ar, controle incluído (todos os resolvedores falham): dns_unavailable", async () => {
    const r = await checkDomainDns(D, TOKEN, TARGET, fakeDns({ fail: "timeout" }));
    expect(r.problems).toContain("dns_unavailable");
  });

  test("a consulta de controle é um nome da plataforma (o alvo do CNAME) e só roda quando alguma consulta do domínio errou", async () => {
    const okDns = fakeDns({ txt: { [TXT]: [[TOKEN]] }, cname: { [D]: TARGET.cname } });
    await checkDomainDns(D, TOKEN, TARGET, okDns);
    expect(okDns.calls).not.toContain(`A ${TARGET.cname}`);
    const bad = fakeDns({ servfail: new Set([TXT]) });
    await checkDomainDns(D, TOKEN, TARGET, bad);
    expect(bad.calls).toContain(`A ${TARGET.cname}`);
  });

  test("DNS indisponível (tempo-limite) não vira 'ausente': dns_unavailable", async () => {
    const r = await checkDomainDns(D, TOKEN, TARGET, fakeDns({ fail: "timeout" }));
    expect(r.ok).toBe(false);
    expect(r.problems).toContain("dns_unavailable");
    expect(r.problems).not.toContain("txt_missing");
  });

  test("só consulta DNS (TXT, CNAME, A): nenhuma outra chamada", async () => {
    const dns = fakeDns({ txt: { [TXT]: [[TOKEN]] }, cname: { [D]: TARGET.cname } });
    await checkDomainDns(D, TOKEN, TARGET, dns);
    expect(dns.calls.every((c) => /^(TXT|CNAME|A|AAAA) /.test(c))).toBe(true);
  });
});

test("resolversFrom: lista separada por vírgula ou o padrão público", () => {
  expect(resolversFrom("9.9.9.9, 1.0.0.1")).toEqual(["9.9.9.9", "1.0.0.1"]);
  expect(resolversFrom(undefined)).toEqual(["1.1.1.1", "8.8.8.8"]);
  expect(resolversFrom("")).toEqual(["1.1.1.1", "8.8.8.8"]);
});
