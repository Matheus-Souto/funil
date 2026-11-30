// O que sai por cada host quando a loja tem domínio próprio (puro, sem banco): URLs públicas x tudo que carrega segredo ou
// código executável. Regra: domínio ativado PELO PAINEL nunca recebe segredo (`/d/<token>`, `/sair/<token>`, convite, t.js);
// as páginas públicas só o usam com a prova confirmada há até 18 h; domínio da CLI (sem prova) segue como sempre.
import { describe, expect, test } from "bun:test";
import { PROOF_VALID_MS, ownDomainInUse, storeBaseUrl, storeSecretBaseUrl, type StoreAddr } from "@/lib/delivery/links";
import { inviteAcceptUrl } from "@/lib/team/invites";
import { trackingSnippet } from "@/lib/tracking/touch";

const MULTI = { MODE: "multi" as const, BASE_URL: "https://app.plataforma.example.com", PLATFORM_DOMAIN: "plataforma.example.com" };
const SINGLE = { MODE: "single" as const, BASE_URL: "https://checkout.minha.example.com", PLATFORM_DOMAIN: undefined };
const NOW = new Date("2026-12-01T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const H = 3600_000;
const base: StoreAddr = { domain: "checkout.loja.example.com", slug: "minhaloja", domainByPanel: true, domainProofOkAt: ago(H), domainProofFailedAt: null, domainSuspendedAt: null };
const cli: StoreAddr = { ...base, domainByPanel: false, domainProofOkAt: null };
const PLATFORM = "https://minhaloja.plataforma.example.com";
const OWN = "https://checkout.loja.example.com";

describe("storeBaseUrl (páginas públicas) e ownDomainInUse", () => {
  test("domínio do painel com a prova confirmada há até 18 h: usa o domínio", () => {
    expect(storeBaseUrl(base, MULTI, NOW)).toBe(OWN);
    expect(storeBaseUrl({ ...base, domainProofOkAt: ago(PROOF_VALID_MS) }, MULTI, NOW)).toBe(OWN); // limite: ainda vale
    expect(PROOF_VALID_MS).toBe(18 * H);
  });
  test("prova velha (mais de 18 h), nunca confirmada, falhando ou suspenso: host da plataforma", () => {
    for (const s of [
      { ...base, domainProofOkAt: ago(PROOF_VALID_MS + 1000) },
      { ...base, domainProofOkAt: null },
      { ...base, domainProofFailedAt: ago(H) },
      { ...base, domainSuspendedAt: ago(H) },
    ]) {
      expect([JSON.stringify(s), storeBaseUrl(s, MULTI, NOW)]).toEqual([JSON.stringify(s), PLATFORM]);
      expect(ownDomainInUse(s, NOW)).toBe(false);
    }
  });
  test("domínio da CLI (sem prova): sempre o próprio domínio, como hoje (mesmo sem prova confirmada)", () => {
    expect(storeBaseUrl(cli, MULTI, NOW)).toBe(OWN);
    expect(ownDomainInUse(cli, NOW)).toBe(true);
  });
  test("sem domínio: o host da plataforma (multi) ou o BASE_URL (single)", () => {
    expect(storeBaseUrl({ ...base, domain: null }, MULTI, NOW)).toBe(PLATFORM);
    expect(storeBaseUrl({ ...base, domain: null }, SINGLE, NOW)).toBe("https://checkout.minha.example.com");
  });
});

describe("storeSecretBaseUrl (segredo e código executável)", () => {
  test("domínio do painel: SEMPRE o host da plataforma, mesmo com a prova perfeita", () => {
    expect(storeSecretBaseUrl(base, MULTI)).toBe(PLATFORM);
    expect(storeSecretBaseUrl({ ...base, domainProofOkAt: ago(1000) }, MULTI)).toBe(PLATFORM);
  });
  test("domínio da CLI: inalterado (o próprio domínio)", () => {
    expect(storeSecretBaseUrl(cli, MULTI)).toBe(OWN);
  });
  test("sem domínio: plataforma (multi) ou BASE_URL (single)", () => {
    expect(storeSecretBaseUrl({ ...base, domain: null }, MULTI)).toBe(PLATFORM);
    expect(storeSecretBaseUrl({ ...base, domain: null, domainByPanel: false }, SINGLE)).toBe("https://checkout.minha.example.com");
  });
});

describe("t.js e convite", () => {
  test("snippet: o src do script vem do host da plataforma e o data-checkout é o host público; sem o 2º argumento, o mesmo", () => {
    const sn = trackingSnippet(storeSecretBaseUrl(base, MULTI), storeBaseUrl(base, MULTI, NOW));
    expect(sn).toBe('<script src="https://minhaloja.plataforma.example.com/t.js" data-checkout="checkout.loja.example.com" defer></script>');
    expect(sn).not.toContain("https://checkout.loja.example.com/t.js");
    expect(trackingSnippet("https://x.example.com")).toBe('<script src="https://x.example.com/t.js" data-checkout="x.example.com" defer></script>');
    // Domínio da CLI: o snippet de sempre.
    expect(trackingSnippet(storeSecretBaseUrl(cli, MULTI), storeBaseUrl(cli, MULTI, NOW))).toBe('<script src="https://checkout.loja.example.com/t.js" data-checkout="checkout.loja.example.com" defer></script>');
    // Domínio do painel sem prova: o script segue no host da plataforma e o data-checkout cai para ele também.
    const stale = { ...base, domainProofOkAt: ago(20 * H) };
    expect(trackingSnippet(storeSecretBaseUrl(stale, MULTI), storeBaseUrl(stale, MULTI, NOW))).toContain('src="https://minhaloja.plataforma.example.com/t.js" data-checkout="minhaloja.plataforma.example.com"');
  });
  test("convite: no multi vai para o painel (BASE_URL); fora dele, o convite nunca usa domínio do painel", () => {
    expect(inviteAcceptUrl({ id: "i", ...base }, "tok", MULTI)).toBe("https://app.plataforma.example.com/admin/convite/tok?loja=i");
    expect(inviteAcceptUrl({ id: "i", ...base }, "tok", { ...MULTI, MODE: "single", BASE_URL: "https://b.example.com" })).toBe("https://b.example.com/admin/convite/tok");
    expect(inviteAcceptUrl({ id: "i", domain: "x.example.com", slug: "s" }, "tok", { ...MULTI, MODE: "single", BASE_URL: "https://b.example.com" })).toBe("https://x.example.com/admin/convite/tok");
  });
});
