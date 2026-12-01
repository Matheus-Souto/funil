// Cartão "Domínio do checkout" (Configurações → Domínio): estados e textos. Renderiza no servidor (sem DOM): os estados
// vêm das props; as server actions e o roteador do Next são trocados por dublês. `mock.module` vale para o processo
// inteiro (e o `bun test tests/` usa um só): por isso os casos rodam num processo próprio, como em dialog-escape.test.tsx.
import { describe, expect, mock, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { renderToStaticMarkup } from "react-dom/server";
import type { DomainView } from "@/lib/domain/core";

const ISOLATED = process.env.DOMAIN_CARD_ISOLATED === "1";

if (!ISOLATED) {
  test("DomainCard: estados do cartão (em processo próprio, com os dublês de next/navigation e das ações)", () => {
    const run = spawnSync(process.execPath, ["test", import.meta.path], { env: { ...process.env, DOMAIN_CARD_ISOLATED: "1" }, encoding: "utf8" });
    if (run.status !== 0) console.error(run.stdout, run.stderr);
    expect(run.status).toBe(0);
    expect(run.stderr).toMatch(/\b17 pass\b/);
  }, 60_000);
} else {
  await suite();
}

async function suite() {
  mock.module("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined, push: () => undefined }) }));
  mock.module("@/app/admin/(panel)/actions", () => ({}));
  const actionsPath = new URL("../src/app/admin/(panel)/actions.ts", import.meta.url).pathname;
  mock.module(actionsPath, () => ({ requestDomainAction: async () => ({ ok: true }), verifyDomainAction: async () => ({ ok: true }), removeDomainAction: async () => ({ ok: true }) }));

  const { DomainCard } = await import("@/app/admin/(panel)/settings/domain-card");

  type View = Extract<DomainView, { enabled: true }>;
  const NOW = new Date("2026-11-30T12:00:00Z");
  const base: View = { enabled: true, active: null, pending: null, platformDomain: "plataforma.example.com", turnstile: false };
  const pending = (over: Partial<NonNullable<View["pending"]>> = {}): NonNullable<View["pending"]> => ({
    domain: "checkout.loja.example.com",
    display: "checkout.loja.example.com",
    status: "waiting",
    checkedAt: null,
    expiresAt: new Date(NOW.getTime() + 72 * 3600_000),
    missing: [],
    txt: { name: "_pingapay.checkout.loja.example.com", value: "token-de-teste-123" },
    apex: false,
    cname: "cname.plataforma.example.com",
    ip: "203.0.113.10",
    ...over,
  });
  const html = (view: Partial<View>) => renderToStaticMarkup(<DomainCard view={{ ...base, ...view }} checkoutHost="minhaloja.plataforma.example.com" slug="minhaloja" />);
  const activeOf = (over: Partial<NonNullable<View["active"]>> = {}): NonNullable<View["active"]> => ({
    domain: "checkout.loja.example.com",
    display: "checkout.loja.example.com",
    activatedAt: new Date(0),
    issuing: false,
    inUse: true,
    slugHostUnreachable: false,
    suspended: false,
    proofFailing: false,
    txt: { name: "_pingapay.checkout.loja.example.com", value: "token-ativo-456" },
    cname: "cname.plataforma.example.com",
    ip: "203.0.113.10",
    ...over,
  });
  const text = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

  describe("DomainCard", () => {
    test("sem domínio: mostra o endereço da plataforma e o formulário (sem instruções de DNS)", () => {
      const h = html({});
      const t = text(h);
      expect(t).toContain("Endereço da plataforma");
      expect(t).toContain("minhaloja.plataforma.example.com");
      expect(t).toContain("Usar este domínio");
      expect(t).not.toContain("Aguardando DNS");
      expect(t).not.toContain("Remover domínio");
      expect(h).toContain('placeholder="checkout.minhaloja.com.br"');
    });

    test("ativo: selo Ativo, botão de remover e o formulário de troca avisa que o atual segue valendo", () => {
      const t = text(html({ active: activeOf({ domain: "checkout.loja.example.com", display: "checkout.loja.example.com", activatedAt: new Date(0), issuing: false }) }));
      expect(t).toContain("Ativo");
      expect(t).toContain("Remover domínio");
      expect(t).toContain("Trocar de domínio");
      expect(t).toContain("O domínio atual continua ativo até o novo ser verificado.");
      expect(t).not.toContain("Certificado em emissão");
    });

    test("recém-ativado: 'Certificado em emissão' com a orientação de abrir o endereço", () => {
      const t = text(html({ active: activeOf({ domain: "checkout.loja.example.com", display: "checkout.loja.example.com", activatedAt: NOW, issuing: true }) }));
      expect(t).toContain("Certificado em emissão");
      expect(t).toContain("emitido no primeiro acesso");
    });

    test("Turnstile ligado: avisa que o endereço precisa ser liberado no antibot", () => {
      const active = activeOf({ activatedAt: NOW });
      expect(text(html({ active, turnstile: true }))).toContain("Turnstile");
      expect(text(html({ active, turnstile: false }))).not.toContain("Turnstile");
    });

    test("aguardando DNS, antes da primeira conferência: TXT e CNAME com valores, aviso da Cloudflare, sem selos de falta", () => {
      const h = html({ pending: pending() });
      const t = text(h);
      expect(t).toContain("Aguardando DNS");
      expect(t).toContain("_pingapay.checkout.loja.example.com");
      expect(t).toContain("token-de-teste-123");
      expect(t).toContain("CNAME");
      expect(t).toContain("cname.plataforma.example.com");
      expect(t).toContain("nuvem cinza");
      expect(t).toContain("Ainda não conferimos");
      expect(t).toContain("Verificar agora");
      expect(t).toContain("Cancelar pedido");
      expect(t).not.toContain("Não encontrado");
      // Botões de copiar (nome e valor dos dois registros).
      expect((h.match(/Copiar (nome|valor)/g) ?? []).length).toBeGreaterThanOrEqual(4);
    });

    test("depois da conferência: diz o que falta (TXT, rota) e quando foi", () => {
      const t = text(html({ pending: pending({ checkedAt: NOW, missing: ["txt_missing", "route_missing"] }) }));
      expect(t.match(/Não encontrado/g)).toHaveLength(2);
      expect(t).toContain("Última conferência");
    });

    test("TXT com valor diferente e rota certa", () => {
      const t = text(html({ pending: pending({ checkedAt: NOW, missing: ["txt_wrong"] }) }));
      expect(t).toContain("Valor diferente");
      expect(t).toContain("Conferido");
    });

    test("DNS indisponível: avisa que tenta de novo sozinho", () => {
      expect(text(html({ pending: pending({ checkedAt: NOW, missing: ["dns_unavailable"] }) }))).toContain("Não foi possível consultar o DNS agora");
    });

    test("domínio raiz: registro A com o IP do servidor; sem IP configurado, orienta CNAME achatado ou subdomínio", () => {
      const withIp = text(html({ pending: pending({ domain: "minhaloja.com.br", display: "minhaloja.com.br", apex: true }) }));
      expect(withIp).toContain("203.0.113.10");
      expect(withIp).toContain("registro é do tipo A");
      const noIp = text(html({ pending: pending({ domain: "minhaloja.com.br", display: "minhaloja.com.br", apex: true, ip: null }) }));
      expect(noIp).toContain("Prefira um subdomínio");
    expect(noIp).not.toContain("achatado");
      expect(noIp).not.toContain("203.0.113.10");
    });

    test("prova perdida: selo, texto de como reativar, TXT com o token e Verificar agora; a loja segue na plataforma", () => {
    const t = text(html({ active: activeOf({ suspended: true, proofFailing: true }) }));
    expect(t).toContain("Prova perdida");
    expect(t).toContain("Domínio suspenso");
    expect(t).toContain("minhaloja.plataforma.example.com");
    expect(t).toContain("_pingapay.checkout.loja.example.com");
    expect(t).toContain("token-ativo-456");
    expect(t).toContain("Verificar agora");
    expect(t).toContain("Remover domínio");
    expect(t).not.toContain("Certificado em emissão");
  });

  test("sem prova confirmada nas últimas 18 h (domínio fora de uso): avisa que a loja usa o endereço da plataforma", () => {
    const t = text(html({ active: activeOf({ inUse: false }) }));
    expect(t).toContain("não foi confirmada nas últimas 18 horas");
    expect(t).toContain("minhaloja.plataforma.example.com");
    expect(text(html({ active: activeOf({ inUse: true }) }))).not.toContain("18 horas");
  });

  test("host da plataforma não atendido: avisa que os links de entrega não abrem e pede o suporte", () => {
    const t = text(html({ active: activeOf({ slugHostUnreachable: true }) }));
    expect(t).toContain("minhaloja.plataforma.example.com");
    expect(t).toContain("ainda não está atendido");
    expect(t).toContain("Fale com o suporte");
    expect(text(html({ active: activeOf() }))).not.toContain("ainda não está atendido");
  });

  test("prova falhando dentro da tolerância: só um aviso (ainda ativo)", () => {
    const t = text(html({ active: activeOf({ proofFailing: true }) }));
    expect(t).toContain("Ativo");
    expect(t).toContain("mais de 3 dias");
    // O desafio foi invalidado: o card mostra o TXT NOVO e avisa que o antigo não vale mais.
    expect(t).toContain("_pingapay.checkout.loja.example.com");
    expect(t).toContain("token-ativo-456");
    expect(t).toContain("o antigo não vale mais");
    expect(t).not.toContain("Domínio suspenso");
  });

  test("expirado: selo, explicação e a conferência manual continua", () => {
      const t = text(html({ pending: pending({ status: "expired", checkedAt: NOW, missing: ["route_missing"] }) }));
      expect(t).toContain("Prazo encerrado");
      expect(t).toContain("Verificar agora");
      expect(t).toContain("faça um novo pedido");
    });

    test("outra loja ativou primeiro: selo, sem Verificar agora, só cancelar", () => {
      const t = text(html({ pending: pending({ status: "taken" }) }));
      expect(t).toContain("Já em uso por outra loja");
      expect(t).not.toContain("Verificar agora");
      expect(t).toContain("Cancelar pedido");
    });

    test("troca em andamento: o ativo aparece junto do pendente", () => {
      const t = text(html({ active: activeOf({ domain: "antigo.example.com", display: "antigo.example.com", activatedAt: new Date(0), issuing: false }), pending: pending() }));
      expect(t).toContain("antigo.example.com");
      expect(t).toContain("Aguardando DNS");
      expect(t).toContain("Remover domínio");
    });

    test("IDN: mostra a forma legível, os registros usam o punycode", () => {
      const t = text(html({ pending: pending({ domain: "xn--loj-gla.example.com", display: "lojá.example.com", txt: { name: "_pingapay.xn--loj-gla.example.com", value: "t" } }) }));
      expect(t).toContain("lojá.example.com");
      expect(t).toContain("_pingapay.xn--loj-gla.example.com");
    });
  });

}
