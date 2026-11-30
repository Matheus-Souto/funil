import { describe, expect, test } from "bun:test";
import { DOMAIN_PROBLEM_TEXT, displayDomain, domainPolicy, isApexDomain, normalizeDomainInput, validateDomain, type DomainContext } from "@/lib/domain/rules";

const ctx: DomainContext = {
  platformDomain: "plataforma.example.com",
  panelHost: "app.plataforma.example.com",
  cardHost: "pagar.plataforma.example.com",
  cnameTarget: "cname.plataforma.example.com",
};
const ok = (raw: string) => {
  const r = normalizeDomainInput(raw);
  if (!r.ok) throw new Error(`esperava ok para ${raw}: ${r.problem}`);
  return r.domain;
};
const problem = (raw: string) => {
  const r = normalizeDomainInput(raw);
  return r.ok ? null : r.problem;
};

describe("normalizeDomainInput", () => {
  test("minúsculas, sem esquema, caminho, consulta, porta e ponto final", () => {
    expect(ok("Checkout.Loja.Example.COM")).toBe("checkout.loja.example.com");
    expect(ok("https://checkout.loja.example.com/")).toBe("checkout.loja.example.com");
    expect(ok("HTTP://checkout.loja.example.com:8443/c/oferta?x=1#y")).toBe("checkout.loja.example.com");
    expect(ok("  checkout.loja.example.com.  ")).toBe("checkout.loja.example.com");
    expect(ok("loja.example.com:443")).toBe("loja.example.com");
  });

  test("IDN vira punycode (e volta para exibição)", () => {
    expect(ok("lojá.example.com")).toBe("xn--loj-gla.example.com");
    expect(displayDomain("xn--loj-gla.example.com")).toBe("lojá.example.com");
    expect(displayDomain("loja.example.com")).toBe("loja.example.com");
  });

  test("homógrafo cirílico não vira o domínio latino: fica em punycode distinto", () => {
    const fake = ok("аррӏе.example.com"); // letras cirílicas
    expect(fake.startsWith("xn--")).toBe(true);
    expect(fake).not.toBe("apple.example.com");
  });

  test("recusa vazio, curinga, usuário@, espaços, IP, localhost e terminações especiais", () => {
    expect(problem("")).toBe("empty");
    expect(problem("   ")).toBe("empty");
    expect(problem("*.loja.example.com")).toBe("wildcard");
    expect(problem("https://*.loja.example.com")).toBe("wildcard");
    expect(problem("user@loja.example.com")).toBe("format");
    expect(problem("loja example.com")).toBe("format");
    expect(problem("10.0.0.1")).toBe("ip");
    expect(problem("http://127.0.0.1:3000")).toBe("ip");
    expect(problem("[::1]")).toBe("ip");
    expect(problem("::1")).toBe("ip");
    expect(problem("localhost")).toBe("format");
    expect(problem("loja.localhost")).toBe("tld");
    expect(problem("loja.local")).toBe("tld");
    expect(problem("loja.internal")).toBe("tld");
    expect(problem("loja.test")).toBe("tld");
    expect(problem("loja")).toBe("format");
    expect(problem("loja.c")).toBe("tld");
    expect(problem("loja.123")).toBe("format"); // terminação numérica: a URL tenta ler IPv4 e falha
  });

  test("recusa rótulos inválidos e tamanhos acima do limite", () => {
    expect(problem("-loja.example.com")).toBe("format");
    expect(problem("loja-.example.com")).toBe("format");
    expect(problem("lo_ja.example.com")).toBe("format");
    expect(problem("loja..example.com")).toBe("format");
    expect(problem(`${"a".repeat(64)}.example.com`)).toBe("length");
    const long = `${["a".repeat(60), "b".repeat(60), "c".repeat(60), "d".repeat(60), "e".repeat(20)].join(".")}.com`;
    expect(long.length).toBeGreaterThan(253);
    expect(problem(long)).toBe("length");
  });
});

describe("domainPolicy / validateDomain", () => {
  test("recusa o PLATFORM_DOMAIN e qualquer subdomínio dele, o painel, o cartão, o alvo do CNAME e pagar.*", () => {
    for (const d of ["plataforma.example.com", "loja.plataforma.example.com", "app.plataforma.example.com", "pagar.plataforma.example.com", "cname.plataforma.example.com", "a.b.plataforma.example.com", "pagar.outra.com.br"]) {
      expect([d, domainPolicy(d, ctx)]).toEqual([d, "reserved"]);
    }
  });
  test("recusa o host do painel mesmo fora do PLATFORM_DOMAIN, e o CNAME configurado", () => {
    const c = { ...ctx, panelHost: "painel.outro.com", cnameTarget: "alvo.outro.com" };
    expect(domainPolicy("painel.outro.com", c)).toBe("reserved");
    expect(domainPolicy("x.painel.outro.com", c)).toBe("reserved");
    expect(domainPolicy("alvo.outro.com", c)).toBe("reserved");
  });
  test("aceita o domínio da loja, inclusive com sufixo parecido com o da plataforma", () => {
    expect(domainPolicy("checkout.loja.com.br", ctx)).toBeNull();
    expect(domainPolicy("xplataforma.example.com", ctx)).toBeNull();
    expect(domainPolicy("plataforma.example.com.br", ctx)).toBeNull();
  });
  test("validateDomain junta normalização e reservas, com texto para a pessoa", () => {
    expect(validateDomain("HTTPS://Checkout.Loja.com.br/", ctx)).toEqual({ ok: true, domain: "checkout.loja.com.br" });
    expect(validateDomain("app.plataforma.example.com", ctx)).toEqual({ ok: false, problem: "reserved" });
    expect(DOMAIN_PROBLEM_TEXT.reserved).toMatch(/não pode ser usado/);
  });
});

describe("isApexDomain", () => {
  test("raiz (sem CNAME) x subdomínio", () => {
    for (const d of ["loja.com", "loja.com.br", "loja.net.br", "loja.org"]) expect([d, isApexDomain(d)]).toEqual([d, true]);
    for (const d of ["checkout.loja.com", "checkout.loja.com.br", "a.b.loja.com.br"]) expect([d, isApexDomain(d)]).toEqual([d, false]);
  });
});
