import { expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { buyerCsp, config, proxy } from "@/proxy";
import { adminHostRedirect, PANEL_PATH_HEADER, panelHostRedirect } from "@/lib/hosts";

// CSP com nonce só nas páginas do comprador (/c e /o): o Pixel do Meta roda onde se digita cartão/CPF.
test("buyerCsp: nonce, Meta só nos destinos necessários, sem frames de fora", () => {
  const csp = buyerCsp("abc123", { dev: false, turnstile: false });
  expect(csp).toContain("script-src 'self' 'nonce-abc123' https://connect.facebook.net");
  expect(csp).toContain("connect-src 'self' https://www.facebook.com https://connect.facebook.net");
  expect(csp).toContain("img-src 'self' data: https://www.facebook.com");
  for (const d of ["frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'", "object-src 'none'"]) expect(csp).toContain(d);
  expect(csp).not.toContain("unsafe-eval");
  expect(csp).not.toContain("unsafe-inline");
  expect(buyerCsp("n", { dev: false, turnstile: true })).toContain("https://challenges.cloudflare.com");
  expect(buyerCsp("n", { dev: true, turnstile: false })).toContain("'unsafe-eval'");
});

test("buyerCsp: com cardOrigin, o iframe do cartão entra em frame-src; sem ele, igual ao de hoje", () => {
  const base = { dev: false, turnstile: false };
  expect(buyerCsp("n", { ...base, cardOrigin: "https://pagar.loja.test" })).toContain("frame-src https://pagar.loja.test");
  // Política de antes da Task 8, literal: sem cardOrigin nada muda (com e sem Turnstile).
  const before =
    "script-src 'self' 'nonce-n' https://connect.facebook.net; connect-src 'self' https://www.facebook.com https://connect.facebook.net; " +
    "img-src 'self' data: https://www.facebook.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";
  const beforeTurnstile =
    "script-src 'self' 'nonce-n' https://connect.facebook.net https://challenges.cloudflare.com; connect-src 'self' https://www.facebook.com https://connect.facebook.net; " +
    "img-src 'self' data: https://www.facebook.com; frame-src https://challenges.cloudflare.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";
  expect(buyerCsp("n", base)).toBe(before);
  expect(buyerCsp("n", { ...base, cardOrigin: undefined })).toBe(before);
  expect(buyerCsp("n", { dev: false, turnstile: true })).toBe(beforeTurnstile);
  const both = buyerCsp("n", { dev: false, turnstile: true, cardOrigin: "https://pagar.loja.test" });
  expect(both).toContain("frame-src https://challenges.cloudflare.com https://pagar.loja.test");
  expect(both.match(/frame-src/g)).toHaveLength(1);
  expect(both).toContain("frame-ancestors 'none'");
});

test("proxy: CSP com nonce novo a cada requisição, na resposta e na requisição (o Next aplica o nonce nos scripts)", async () => {
  const a = await proxy(new NextRequest("http://127.0.0.1:3000/c/oferta"));
  const b = await proxy(new NextRequest("http://127.0.0.1:3000/o/abc"));
  const cspA = a.headers.get("content-security-policy")!;
  const cspB = b.headers.get("content-security-policy")!;
  const nonce = (csp: string) => /'nonce-([A-Za-z0-9+/=]+)'/.exec(csp)?.[1];
  expect(nonce(cspA)).toBeTruthy();
  expect(nonce(cspA)!.length).toBeGreaterThanOrEqual(22);
  expect(nonce(cspA)).not.toBe(nonce(cspB));
  expect(a.headers.get("x-middleware-request-content-security-policy")).toBe(cspA);
});

test("checkout embutido: frame-ancestors com as origens dadas; sem elas, 'none' (o resto da política não muda)", () => {
  const base = buyerCsp("abc", { dev: false, turnstile: false });
  const embed = buyerCsp("abc", { dev: false, turnstile: false, frameAncestors: ["https://app.exemplo.com.br", "https://painel.exemplo.com.br"] });
  expect(embed).toContain("frame-ancestors https://app.exemplo.com.br https://painel.exemplo.com.br");
  expect(embed.replace(/frame-ancestors [^;]+/, "frame-ancestors 'none'")).toBe(base);
  expect(buyerCsp("abc", { dev: false, turnstile: false, frameAncestors: [] })).toBe(base);
});

test("proxy: embed=1 sem sessão embutida conhecida (sem loja no host) continua com frame-ancestors 'none'", async () => {
  const r = await proxy(new NextRequest("http://127.0.0.1:3000/c/oferta?s=00000000-0000-4000-8000-000000000000&embed=1"));
  expect(r.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  // Percent-encoding malformado no caminho com embed=1 nunca pode lançar URIError (500): cai em frame-ancestors 'none'.
  const malformed = await proxy(new NextRequest("http://127.0.0.1:3000/o/%E0%A4%A?embed=1"));
  expect(malformed.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
});

test("matcher: /c, /o e o painel (só para o redirecionamento do MODE=multi); API, download, t.js e o upload do PDF (corpo grande, sem buffer do proxy) ficam de fora", () => {
  const m = (url: string) => unstable_doesMiddlewareMatch({ config, url });
  for (const url of ["/c/oferta", "/o/abc123", "/admin", "/admin/login", "/admin/orders/x", "/admin/settings/x", "/admin/api/products/x/file", "/admin/api/products/upload/x"]) expect(m(url), url).toBe(true);
  for (const url of ["/api/health", "/d/token", "/t.js", "/", "/cx", "/order", "/administrar", "/admin/api/products/upload"]) expect(m(url), url).toBe(false);
});

test("proxy no painel: nunca redireciona (o Next relativizaria o Location); só repassa o caminho pedido ao layout, sobrescrevendo o de fora", async () => {
  const r = await proxy(
    new NextRequest("http://127.0.0.1:37533/admin/orders?status=paid", { headers: { host: "beta.localhost:37533", [PANEL_PATH_HEADER]: "/admin/forjado" } }),
  );
  expect(r.headers.get("location")).toBeNull();
  expect(r.status).toBe(200);
  expect(r.headers.get("content-security-policy")).toBeNull();
  expect(r.headers.get(`x-middleware-request-${PANEL_PATH_HEADER}`)).toBe("/admin/orders?status=paid");
});

test("adminHostRedirect: destino ABSOLUTO no BASE_URL mesmo quando ele é o endereço em que o servidor escuta (o laço do E2E)", () => {
  // No E2E multi, o BASE_URL é http://127.0.0.1:<porta>, o mesmo endereço do servidor; a loja é beta.localhost:<porta>.
  const e = { MODE: "multi" as const, BASE_URL: "http://127.0.0.1:37533" };
  const req = (host: string, path?: string) => new Headers({ host, ...(path === undefined ? {} : { [PANEL_PATH_HEADER]: path }) });
  expect(adminHostRedirect(req("beta.localhost:37533", "/admin/login"), e)).toBe("http://127.0.0.1:37533/admin/login");
  expect(adminHostRedirect(req("beta.localhost:37533", "/admin/orders?status=paid&q=x"), e)).toBe("http://127.0.0.1:37533/admin/orders?status=paid&q=x");
  // No host do painel, nada (sem laço); convite fica com a página; sem o cabeçalho, o início do painel.
  expect(adminHostRedirect(req("127.0.0.1:37533", "/admin/login"), e)).toBeNull();
  expect(adminHostRedirect(req("beta.localhost:37533", "/admin/convite/inv_x"), e)).toBeNull();
  expect(adminHostRedirect(req("beta.localhost:37533"), e)).toBe("http://127.0.0.1:37533/admin");
  // Caminho com outra origem (o proxy sempre põe o caminho pedido, mas o destino nunca sai do BASE_URL): sem redirecionamento aberto.
  expect(adminHostRedirect(req("beta.localhost:37533", "//evil.example/admin"), e)).toBe("http://127.0.0.1:37533/admin");
  expect(adminHostRedirect(req("beta.localhost:37533", "/admin/login"), { MODE: "single", BASE_URL: "http://127.0.0.1:37533" })).toBeNull();
});

test("panelHostRedirect: MODE=multi, /admin num host de loja vai para o mesmo caminho e query no BASE_URL; convite, host do painel e single ficam", () => {
  const multi = { MODE: "multi" as const, BASE_URL: "https://app.plataforma.com/" };
  const go = (path: string, host: string, e: { MODE: "single" | "multi"; BASE_URL: string } = multi) => {
    const u = new URL(`https://${host}${path}`);
    return panelHostRedirect({ pathname: u.pathname, search: u.search }, host, e);
  };
  expect(go("/admin", "alfa.plataforma.com")).toBe("https://app.plataforma.com/admin");
  expect(go("/admin/login", "loja-a.com")).toBe("https://app.plataforma.com/admin/login");
  expect(go("/admin/orders?status=paid&q=x", "loja-a.com:443")).toBe("https://app.plataforma.com/admin/orders?status=paid&q=x");
  expect(go("/admin/senha", "loja-a.com")).toBe("https://app.plataforma.com/admin/senha");
  // Convite: a página resolve a loja do host e redireciona com ?loja= (links antigos).
  expect(go("/admin/convite/inv_abc", "loja-a.com")).toBeNull();
  expect(go("/admin", "APP.plataforma.com")).toBeNull();
  expect(go("/administrar", "loja-a.com")).toBeNull();
  expect(go("/c/oferta", "loja-a.com")).toBeNull();
  // Instalação migrada de single: o host do BASE_URL também é loja e é o painel.
  expect(go("/admin", "checkout.minhaloja.com", { MODE: "multi", BASE_URL: "https://checkout.minhaloja.com" })).toBeNull();
  expect(go("/admin", "loja-a.com", { MODE: "single", BASE_URL: "https://loja.com.br" })).toBeNull();
  expect(go("/admin", "loja-a.com", { MODE: "multi", BASE_URL: "não é url" })).toBeNull();
});

test("painel e login: não podem ser embutidos em frame (frame-ancestors 'none' + X-Frame-Options DENY)", async () => {
  const { default: nextConfig } = await import("../next.config");
  const rules = await nextConfig.headers!();
  const admin = rules.find((r) => r.source === "/admin/:path*");
  expect(admin).toBeDefined();
  const h = Object.fromEntries(admin!.headers.map((x) => [x.key.toLowerCase(), x.value]));
  expect(h["x-frame-options"]).toBe("DENY");
  expect(h["content-security-policy"]).toBe("frame-ancestors 'none'");
  // O e2e confere a resposta real em /admin/login (o padrão :path* do Next casa /admin e /admin/...).
});
