// Script inline do layout do painel (`tabStoreScript`): o `fetch` da aba manda a loja em que ela foi renderizada só nas
// requisições para o próprio app, uma instalação por aba, valor atualizável.
import { describe, expect, test } from "bun:test";
import { PANEL_STORE_HEADER, TAB_STORE_GLOBAL, tabStoreScript } from "@/lib/auth/tab-store";

type Win = Record<string, unknown> & { fetch: (i: RequestInfo | URL, o?: RequestInit) => Promise<Response> };

function tab() {
  const sent: Array<{ url: string; header: string | null; method: string }> = [];
  const win: Win = {
    fetch: async (i, o) => {
      const url = typeof i === "string" ? i : i instanceof URL ? i.href : i.url;
      const headers = new Headers(o?.headers ?? (i instanceof Request ? i.headers : undefined));
      sent.push({ url, header: headers.get(PANEL_STORE_HEADER), method: o?.method ?? (i instanceof Request ? i.method : "GET") });
      return new Response("ok");
    },
  };
  const location = { href: "https://app.plataforma.com/admin/settings", origin: "https://app.plataforma.com" };
  const run = (storeId: string) => new Function("window", "location", tabStoreScript(storeId))(win, location);
  return { win, run, sent };
}

describe("tabStoreScript", () => {
  const A = "0b6f3f1e-1d1e-4a57-9a3e-6a6a8e2f1c11";
  const B = "7d3c2a10-5e4f-4b6a-8c9d-0e1f2a3b4c5d";

  test("requisições para o próprio app levam a loja da aba (texto, URL e Request, mantendo os cabeçalhos); outras origens não", async () => {
    const { win, run, sent } = tab();
    run(A);
    await win.fetch("/admin/settings", { method: "POST", headers: { "next-action": "abc" } });
    await win.fetch(new URL("https://app.plataforma.com/admin/api/products/upload"));
    await win.fetch(new Request("https://app.plataforma.com/admin", { method: "POST", headers: { accept: "text/x-component" } }));
    await win.fetch("https://connect.facebook.net/pixel.js");
    expect(sent.map((x) => x.header)).toEqual([A, A, A, null]);
    expect(sent[2]!.method).toBe("POST");
  });

  test("uma instalação por aba: o layout renderizado de novo (ou o TabStore) só troca o valor", async () => {
    const { win, run, sent } = tab();
    run(A);
    const patched = win.fetch;
    run(B);
    expect(win.fetch).toBe(patched);
    expect(win[TAB_STORE_GLOBAL]).toBe(B);
    await win.fetch("/admin");
    win[TAB_STORE_GLOBAL] = A;
    await win.fetch("/admin");
    expect(sent.map((x) => x.header)).toEqual([B, A]);
  });

  test("navegação no navegador sem o script inline (o React não executa <script> inserido): a primeira execução pelo TabStore instala", async () => {
    const { win, run, sent } = tab();
    const original = win.fetch;
    await win.fetch("/admin/api/products/upload");
    run(B); // o que o efeito do TabStore faz ao montar o layout
    expect(win.fetch).not.toBe(original);
    await win.fetch("/admin/api/products/upload");
    expect(sent.map((x) => x.header)).toEqual([null, B]);
  });

  test("o valor entra como texto JSON, sem fechar o <script>", () => {
    expect(tabStoreScript("</script><script>alert(1)</script>")).not.toContain("</script>");
  });
});
