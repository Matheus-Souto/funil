// Loja da aba do painel: `installTabStoreFetch` (usado pelo componente TabStore) e `public/admin/aba.js` (primeira carga,
// no parse do HTML) fazem o `fetch` da aba mandar a loja da tela só nas requisições para o próprio app, uma instalação
// por aba, valor lido a cada chamada. Os dois se comportam igual e respeitam a instalação um do outro.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PANEL_STORE_HEADER, TAB_STORE_GLOBAL, installTabStoreFetch } from "@/lib/auth/tab-store";

const A = "0b6f3f1e-1d1e-4a57-9a3e-6a6a8e2f1c11";
const B = "7d3c2a10-5e4f-4b6a-8c9d-0e1f2a3b4c5d";
const ABA_JS = readFileSync(join(import.meta.dir, "..", "public", "admin", "aba.js"), "utf8");

type Win = Parameters<typeof installTabStoreFetch>[0];

function tab() {
  const sent: Array<{ url: string; header: string | null; method: string; accept: string | null }> = [];
  const location = { href: "https://app.plataforma.com/admin/settings", origin: "https://app.plataforma.com" };
  const win = {
    location,
    fetch: async (i: RequestInfo | URL, o?: RequestInit) => {
      const url = typeof i === "string" ? i : i instanceof URL ? i.href : i.url;
      const headers = new Headers(o?.headers ?? (i instanceof Request ? i.headers : undefined));
      sent.push({ url, header: headers.get(PANEL_STORE_HEADER), method: o?.method ?? (i instanceof Request ? i.method : "GET"), accept: headers.get("accept") });
      return new Response("ok");
    },
  } as unknown as Win;
  /** Roda o `public/admin/aba.js` como o navegador (o <script> com `data-loja`). Só no teste: o app não usa eval. */
  const runAbaJs = (store: string | null) => {
    const currentScript = { getAttribute: (k: string) => (k === "data-loja" ? store : null) };
    new Function("window", "document", "location", ABA_JS)(win, { currentScript }, location);
  };
  return { win, sent, runAbaJs };
}

const kinds = async (win: Win) => {
  await win.fetch("/admin/settings", { method: "POST", headers: { "next-action": "abc" } });
  await win.fetch(new URL("https://app.plataforma.com/admin/api/products/upload"));
  await win.fetch(new Request("https://app.plataforma.com/admin", { method: "POST", headers: { accept: "text/x-component" } }));
  await win.fetch("https://connect.facebook.net/pixel.js");
};

describe("loja da aba no fetch do painel", () => {
  test("installTabStoreFetch: o próprio app leva a loja (texto, URL e Request, mantendo os cabeçalhos); outras origens não", async () => {
    const { win, sent } = tab();
    win[TAB_STORE_GLOBAL] = A;
    installTabStoreFetch(win);
    await kinds(win);
    expect(sent.map((x) => x.header)).toEqual([A, A, A, null]);
    expect([sent[2]!.method, sent[2]!.accept]).toEqual(["POST", "text/x-component"]);
  });

  test("public/admin/aba.js faz o mesmo, com a loja do data-loja", async () => {
    const { win, sent, runAbaJs } = tab();
    runAbaJs(A);
    await kinds(win);
    expect(sent.map((x) => x.header)).toEqual([A, A, A, null]);
    expect([sent[2]!.method, sent[2]!.accept]).toEqual(["POST", "text/x-component"]);
  });

  test("uma instalação por aba entre os dois; o valor é lido a cada chamada (o TabStore só troca a loja)", async () => {
    const { win, sent, runAbaJs } = tab();
    runAbaJs(A);
    const patched = win.fetch;
    installTabStoreFetch(win);
    runAbaJs(B);
    expect(win.fetch).toBe(patched);
    await win.fetch("/admin");
    win[TAB_STORE_GLOBAL] = A;
    await win.fetch("/admin");
    expect(sent.map((x) => x.header)).toEqual([B, A]);
  });

  test("navegação no navegador sem o aba.js (o React não executa <script> inserido): o TabStore instala", async () => {
    const { win, sent } = tab();
    const original = win.fetch;
    await win.fetch("/admin/api/products/upload");
    win[TAB_STORE_GLOBAL] = B;
    installTabStoreFetch(win);
    expect(win.fetch).not.toBe(original);
    await win.fetch("/admin/api/products/upload");
    expect(sent.map((x) => x.header)).toEqual([null, B]);
  });

  test("sem loja definida, a requisição sai sem o cabeçalho (o servidor recusa a mutação)", async () => {
    const { win, sent, runAbaJs } = tab();
    runAbaJs(null);
    await win.fetch("/admin/settings", { method: "POST" });
    expect(sent.map((x) => x.header)).toEqual([null]);
  });
});
