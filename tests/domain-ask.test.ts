// Endpoint `GET /api/internal/domain-ask` (o `ask` do TLS sob demanda do Caddy): só com Host interno, sem corpo, sem
// enumerar nada, com limite; e o caminho não é interceptado pelo proxy do Next nem pelo redirecionamento do painel.
import { beforeEach, describe, expect, test } from "bun:test";
import { GET } from "@/app/api/internal/domain-ask/route";
import { ASK_PER_MINUTE, allowAsk, isInternalRequest, resetAskLimit } from "@/lib/domain/ask";
import { panelHostRedirect } from "@/lib/hosts";
import { config as proxyConfig } from "@/proxy";

// MODE=single, BASE_URL=http://localhost:3000 (tests/setup.ts): o único host servido é `localhost`.
const ask = (host: string, domain: string | null, extra: Record<string, string> = {}) =>
  GET(new Request(`http://${host}/api/internal/domain-ask${domain === null ? "" : `?domain=${encodeURIComponent(domain)}`}`, { headers: { host, ...extra } }));

beforeEach(() => resetAskLimit());

describe("domain-ask", () => {
  test("pela rede interna (Host app): 200 para o host servido, 404 para o resto, sempre sem corpo", async () => {
    const yes = await ask("app:3000", "localhost");
    expect(yes.status).toBe(200);
    expect(await yes.text()).toBe("");
    for (const d of ["outro.example.com", "checkout.loja.example.com", "", "a b", null]) {
      const r = await ask("app:3000", d);
      expect([d, r.status]).toEqual([d, 404]);
      expect(await r.text()).toBe("");
    }
  });

  test("loopback e `app` valem como Host interno", async () => {
    for (const host of ["app", "app:3000", "localhost:3000", "127.0.0.1:3000", "[::1]:3000"]) {
      expect([host, (await ask(host, "localhost")).status]).toEqual([host, 200]);
    }
  });

  test("Host de fora (loja, painel, qualquer nome) é recusado mesmo com um domínio servido", async () => {
    for (const host of ["checkout.loja.example.com", "app.plataforma.example.com", "pagar.example.com", "outro.example.org"]) {
      const r = await ask(host, "localhost");
      expect([host, r.status]).toEqual([host, 404]);
      expect(await r.text()).toBe("");
    }
  });

  test("o Next preenche X-Forwarded-* sozinho: o Host é o que decide (chamada interna com esses cabeçalhos segue valendo)", async () => {
    // Em produção o Next acrescenta x-forwarded-for/host/proto quando faltam; exigir a ausência deles recusaria o próprio Caddy.
    const headers = { "x-forwarded-for": "172.18.0.5", "x-forwarded-host": "app:3000", "x-forwarded-proto": "http" };
    expect((await ask("app:3000", "localhost", headers)).status).toBe(200);
    expect(isInternalRequest(new Headers({ host: "app:3000", ...headers }))).toBe(true);
    // Tráfego de fora chega com o Host público (o Caddy o mantém): recusado, com ou sem os cabeçalhos.
    expect((await ask("checkout.loja.example.com", "localhost", headers)).status).toBe(404);
    expect(isInternalRequest(new Headers())).toBe(false);
  });

  test("limite por minuto: acima do teto responde 429 (o Caddy trata como 'não emita')", async () => {
    for (let i = 0; i < ASK_PER_MINUTE; i++) expect(allowAsk(1_000_000)).toBe(true);
    expect(allowAsk(1_000_000)).toBe(false);
    // Janela seguinte zera.
    expect(allowAsk(1_000_000 + 60_000)).toBe(true);
    resetAskLimit();
    for (let i = 0; i < ASK_PER_MINUTE; i++) await ask("app:3000", "x.example.com");
    expect((await ask("app:3000", "localhost")).status).toBe(429);
  });

  test("o proxy do Next e o redirecionamento do painel não interceptam o caminho", () => {
    for (const m of proxyConfig.matcher) expect([m, m.startsWith("/api")]).toEqual([m, false]);
    const e = { MODE: "multi" as const, BASE_URL: "https://app.plataforma.example.com" };
    expect(panelHostRedirect({ pathname: "/api/internal/domain-ask", search: "?domain=x.com" }, "loja.example.com", e)).toBeNull();
    expect(panelHostRedirect({ pathname: "/api/internal/domain-ask", search: "" }, "app:3000", e)).toBeNull();
  });
});
