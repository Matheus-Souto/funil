// Hosts da instalação, sem banco: usado também pelo proxy do Next (src/proxy.ts), que não deve carregar o cliente do
// banco. `resolveStore` (a loja de um host) fica em src/lib/stores.ts.
import { env } from "@/lib/env";

/** Minúsculas, sem porta e sem ponto final. */
export function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
}

/**
 * Host do painel da plataforma: no MODE=multi, o host do BASE_URL (ex.: `app.plataforma.com.br`). É o único host do
 * painel e do login no MODE=multi (`/admin` nos outros vai para ele: `panelHostRedirect`). Quem resolve a loja confere
 * antes o `resolveStore`: se o host também é de uma loja (instalação que passou de `single` mantendo o domínio do
 * checkout), vale a loja.
 */
export function isPanelHost(host: string, opts: { mode: "single" | "multi"; baseUrl: string } = { mode: env.MODE, baseUrl: env.BASE_URL }): boolean {
  if (opts.mode !== "multi") return false;
  const h = normalizeHost(host);
  if (!h) return false;
  try {
    return h === normalizeHost(new URL(opts.baseUrl).hostname);
  } catch {
    return false;
  }
}

/**
 * Cabeçalho de requisição com o caminho e a query pedidos, posto pelo proxy (src/proxy.ts) em toda requisição de
 * `/admin` (sobrescrevendo qualquer valor vindo de fora): o layout de `/admin` não recebe o caminho do Next.
 */
export const PANEL_PATH_HEADER = "x-funil-caminho";

/**
 * Destino do redirecionamento de uma requisição de `/admin` (layout de `/admin`): o caminho vem de `PANEL_PATH_HEADER`.
 * O redirecionamento é feito pelo app (`redirect()` do layout), não pelo proxy: o Next transforma em relativo o
 * `Location` de um redirecionamento do proxy cujo host é o mesmo em que o servidor escuta (adapter.js), e com o BASE_URL
 * igual a esse endereço o navegador voltaria ao host da loja, em laço.
 */
export function adminHostRedirect(headers: Headers, e: { MODE: "single" | "multi"; BASE_URL: string } = env): string | null {
  let url: URL;
  try {
    url = new URL(headers.get(PANEL_PATH_HEADER) || "/admin", "http://caminho.invalid");
  } catch {
    url = new URL("http://caminho.invalid/admin");
  }
  return panelHostRedirect({ pathname: url.pathname, search: url.search }, headers.get("host") ?? "", e);
}

/**
 * MODE=multi: o painel inteiro fica no host do painel. `/admin` e subpáginas em qualquer outro host (o de uma loja) vão
 * para o mesmo caminho e a mesma query no BASE_URL (redirecionamento temporário: o BASE_URL pode mudar). Fica
 * de fora só a página do convite (`/admin/convite/<token>`): ela precisa da loja do host para montar o `?loja=` e
 * redireciona sozinha. Instalação que passou de `single` mantendo o domínio do checkout como BASE_URL: aquele host É o
 * do painel, nada muda. MODE=single, BASE_URL inválido ou caminho fora do painel: `null`.
 */
export function panelHostRedirect(url: { pathname: string; search: string }, host: string, e: { MODE: "single" | "multi"; BASE_URL: string } = env): string | null {
  if (e.MODE !== "multi") return null;
  const p = url.pathname;
  if (p !== "/admin" && !p.startsWith("/admin/")) return null;
  if (p.startsWith("/admin/convite/")) return null;
  if (isPanelHost(host, { mode: e.MODE, baseUrl: e.BASE_URL })) return null;
  try {
    return `${new URL(e.BASE_URL).origin}${p}${url.search}`;
  } catch {
    return null;
  }
}
