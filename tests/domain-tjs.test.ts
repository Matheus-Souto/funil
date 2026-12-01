// `/t.js` dinâmico: para loja com domínio ativado pelo painel, a rota injeta a cada resposta os hosts públicos VÁLIDOS (o
// domínio só com a prova confirmada, mais o host da plataforma); snippet antigo (data-checkout com o domínio) continua
// funcionando enquanto o domínio é válido e para de decorar quando a prova se perde. Loja sem domínio do painel (CLI, single):
// o script de sempre, com cache longo. Banco de verdade; MODE=single nos testes (a única loja do banco é a resolvida).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Window } from "happy-dom";
import { GET, tJsResponse } from "@/app/t.js/route";
import { store } from "@/lib/db/schema";
import { tScript } from "@/lib/tracking/tjs";
import { createTestDb, seedStore, type TestDb } from "./db";

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
const HOUR = 3600_000;
const OWN = "checkout.loja.example.com";
let storeId: string;
beforeEach(async () => {
  await t.ownerDb.delete(store);
  storeId = (await seedStore()).storeId;
});

const fetchJs = async () => {
  const res = await GET(new Request("http://localhost:3000/t.js", { headers: { host: "localhost:3000" } }));
  return { res, body: await res.text() };
};
const hostsIn = (body: string) => JSON.parse(/\}\)\((\[.*\])\);\s*$/.exec(body)![1]!) as string[];
const panel = (set: Record<string, unknown> = {}) =>
  t.ownerDb.update(store).set({ domain: OWN, domainByPanel: true, domainProofOkAt: new Date(), domainToken: "t".repeat(32), ...set }).where(eq(store.id, storeId));

describe("GET /t.js", () => {
  test("loja com domínio do painel e prova válida: injeta o domínio e o host da plataforma; cache curto, Vary e CORS/CORP", async () => {
    await panel();
    const { res, body } = await fetchJs();
    expect(hostsIn(body)).toEqual([OWN, "localhost:3000"]);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(res.headers.get("vary")).toBe("Host");
    expect(res.headers.get("content-type")).toMatch(/^text\/javascript/);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(body.length).toBeLessThan(3072);
  });

  test("prova velha (>18 h), falhando ou suspenso: só o host da plataforma", async () => {
    for (const set of [{ domainProofOkAt: new Date(Date.now() - 19 * HOUR) }, { domainProofFailedAt: new Date() }, { domainSuspendedAt: new Date() }, { domainProofOkAt: null }]) {
      await panel({ domainProofFailedAt: null, domainSuspendedAt: null, domainProofOkAt: new Date(), ...set });
      const { res, body } = await fetchJs();
      expect([JSON.stringify(set), hostsIn(body)]).toEqual([JSON.stringify(set), ["localhost:3000"]]);
      expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    }
  });

  test("loja sem domínio do painel (sem domínio ou domínio da CLI): script de sempre, sem injeção, cache longo", async () => {
    for (const set of [{}, { domain: OWN }]) {
      await t.ownerDb.update(store).set({ domain: null, domainByPanel: false, ...set }).where(eq(store.id, storeId));
      const { res, body } = await fetchJs();
      expect(hostsIn(body)).toEqual([]);
      expect(body).toBe(tScript());
      expect(res.headers.get("cache-control")).toBe("public, max-age=86400, stale-while-revalidate=604800");
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
    }
  });

  test("sem loja resolvida: o mesmo script de sempre (nunca erro)", async () => {
    await t.ownerDb.delete(store);
    const { res, body } = await fetchJs();
    expect(res.status).toBe(200);
    expect(body).toBe(tScript());
  });
});

// O script rodando numa página de vendas com o snippet ANTIGO (data-checkout com o domínio).
const open: Window[] = [];
afterEach(async () => {
  for (const w of open.splice(0)) await w.happyDOM.close();
});
function run(src: string, links: string[], attr: string): Window {
  const w = new Window({ url: "https://vendas.example.org/p?utm_source=ig", settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } as never });
  open.push(w);
  w.document.body.innerHTML = links.map((h, i) => `<a id="l${i}" href="${h}">x</a>`).join("");
  const s = w.document.createElement("script");
  s.setAttribute("data-checkout", attr);
  s.textContent = src;
  w.document.body.appendChild(s);
  return w;
}
const decorated = (w: Window, i: number) => new URL(w.document.getElementById(`l${i}`)!.getAttribute("href")!).searchParams.get("utm_source") === "ig";

describe("t.js no navegador com o snippet antigo (data-checkout = domínio)", () => {
  const links = [`https://${OWN}/c/oferta`, "https://localhost:3000/c/oferta", "https://outro.example.net/c/oferta"];
  test("prova válida: decora o domínio (compatível com o snippet antigo) e o host da plataforma, nunca outro host", async () => {
    await panel();
    const w = run((await fetchJs()).body, links, OWN);
    // Domínio e host da plataforma (localhost:3000 no BASE_URL de teste) decorados; outro host, não.
    expect([decorated(w, 0), decorated(w, 1), decorated(w, 2)]).toEqual([true, true, false]);
  });
  test("prova perdida: o domínio do snippet antigo deixa de ser decorado (o script ignora o atributo)", async () => {
    await panel({ domainProofFailedAt: new Date() });
    const w = run((await fetchJs()).body, [`https://${OWN}/c/oferta`], OWN);
    expect(decorated(w, 0)).toBe(false);
  });
  test("loja da CLI (Kids): o atributo do snippet continua mandando, como antes", async () => {
    await t.ownerDb.update(store).set({ domain: OWN, domainByPanel: false }).where(eq(store.id, storeId));
    const w = run((await fetchJs()).body, links, OWN);
    expect([decorated(w, 0), decorated(w, 1), decorated(w, 2)]).toEqual([true, false, false]);
  });
  test("prova perdida: o host da plataforma continua decorado", async () => {
    await panel({ domainProofFailedAt: new Date() });
    const w = run((await fetchJs()).body, links, OWN);
    expect([decorated(w, 0), decorated(w, 1), decorated(w, 2)]).toEqual([false, true, false]);
  });
});

describe("MODE=multi: o /t.js pelo Host do domínio próprio", () => {
  const MULTI = { MODE: "multi" as const, BASE_URL: "https://app.plataforma.example.com", PLATFORM_DOMAIN: "plataforma.example.com" };
  const ask = (host: string) => tJsResponse(host, MULTI);

  test("domínio do painel com a prova válida: script com os hosts válidos, cache curto", async () => {
    await panel();
    const slug = (await t.ownerDb.select().from(store).where(eq(store.id, storeId)))[0]!.slug;
    const res = await ask(OWN);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(hostsIn(await res.text())).toEqual([OWN, `${slug}.plataforma.example.com`]);
  });

  test("domínio do painel que PERDEU a prova (falhando, suspenso, velho, nunca confirmado): 404 sem cache, sem script, sem CORS de cache longo", async () => {
    for (const set of [{ domainProofFailedAt: new Date() }, { domainSuspendedAt: new Date() }, { domainProofOkAt: new Date(Date.now() - 19 * HOUR) }, { domainProofOkAt: null }]) {
      await panel({ domainProofFailedAt: null, domainSuspendedAt: null, domainProofOkAt: new Date(), ...set });
      const res = await ask(OWN);
      expect([JSON.stringify(set), res.status]).toEqual([JSON.stringify(set), 404]);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).toBe("");
    }
  });

  test("host desconhecido ou do painel (não resolve loja): 404 sem cache; o host da plataforma da loja segue servindo, com os hosts válidos", async () => {
    await panel({ domainProofFailedAt: new Date() });
    const slug = (await t.ownerDb.select().from(store).where(eq(store.id, storeId)))[0]!.slug;
    for (const h of ["desconhecido.example.org", "app.plataforma.example.com"]) {
      const r = await ask(h);
      expect([h, r.status, r.headers.get("cache-control")]).toEqual([h, 404, "no-store"]);
    }
    const ok = await ask(`${slug}.plataforma.example.com`);
    expect(ok.status).toBe(200);
    expect(hostsIn(await ok.text())).toEqual([`${slug}.plataforma.example.com`]);
  });

  test("loja da CLI (ex.: Kids) no multi: o script de sempre, cache longo, mesmo sem prova", async () => {
    await t.ownerDb.update(store).set({ domain: OWN, domainByPanel: false }).where(eq(store.id, storeId));
    const res = await ask(OWN);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=86400, stale-while-revalidate=604800");
    expect(await res.text()).toBe(tScript());
  });

  test("MODE=single: host qualquer recebe o script de sempre (fallback só no single)", async () => {
    const res = await tJsResponse("qualquer.example.org", { MODE: "single", BASE_URL: "http://localhost:3000", PLATFORM_DOMAIN: undefined });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(tScript());
  });
});
