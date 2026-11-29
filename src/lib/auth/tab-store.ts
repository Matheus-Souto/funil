// Loja da aba do painel: compartilhado entre o navegador (`(panel)/tab-store.tsx` e `public/admin/aba.js`, que mandam a
// loja em que a tela foi renderizada) e o servidor (`assertTabStore`, que compara com a loja da sessão). Sem dependência
// de servidor: vai para o bundle do navegador.

/** Cabeçalho com a loja em que a tela do painel foi renderizada (requisições `fetch` da aba). */
export const PANEL_STORE_HEADER = "x-funil-loja";

/** Campo (formulário nativo) ou parâmetro (link de download) com a loja em que a tela foi renderizada. */
export const TAB_STORE_FIELD = "loja_da_tela";

/** Recusa de uma mutação feita numa tela de outra loja (troca de loja em outra aba) ou sem a loja da tela. */
export const STALE_TAB_MESSAGE = "Você trocou de loja em outra aba. Recarregue a página.";

/** Onde a aba guarda a loja em que foi renderizada (`window.__funilLoja`). `public/admin/aba.js` usa os mesmos nomes. */
export const TAB_STORE_GLOBAL = "__funilLoja";
const INSTALLED = "__funilFetch";

type TabWindow = { fetch: typeof fetch; location: { href: string; origin: string } } & Record<string, unknown>;

function sameOrigin(input: RequestInfo | URL, location: TabWindow["location"]): boolean {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  try {
    return new URL(url, location.href).origin === location.origin;
  } catch {
    return false;
  }
}

/**
 * Faz o `fetch` da aba mandar `PANEL_STORE_HEADER` com `win.__funilLoja` (lido a cada chamada) nas requisições para o
 * próprio app. Uma instalação por aba (marca `__funilFetch`, a mesma do `public/admin/aba.js`); chamar de novo não faz
 * nada. Sem a loja definida, a requisição sai sem o cabeçalho (e o servidor recusa a mutação).
 */
export function installTabStoreFetch(win: TabWindow): void {
  if (win[INSTALLED]) return;
  win[INSTALLED] = true;
  const original = win.fetch.bind(win);
  const patched = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const store = win[TAB_STORE_GLOBAL];
    if (typeof store !== "string" || !store || !sameOrigin(input, win.location)) return original(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set(PANEL_STORE_HEADER, store);
    return original(input, { ...init, headers });
  };
  win.fetch = patched as typeof fetch;
}
