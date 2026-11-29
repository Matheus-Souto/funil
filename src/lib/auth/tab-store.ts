// Loja da aba do painel: compartilhado entre o navegador (`(panel)/tab-store.tsx`, que manda o cabeçalho) e o servidor
// (`assertTabStore`, que compara com a loja da sessão). Sem dependência de servidor: pode ir para o bundle do navegador.

/** Cabeçalho com a loja em que a tela do painel foi renderizada. */
export const PANEL_STORE_HEADER = "x-funil-loja";

/** Recusa de uma mutação feita numa tela de outra loja (troca de loja em outra aba). */
export const STALE_TAB_MESSAGE = "Você trocou de loja em outra aba. Recarregue a página.";

/** Onde a aba guarda a loja em que foi renderizada (`window[TAB_STORE_GLOBAL]`). */
export const TAB_STORE_GLOBAL = "__funilLoja";

/**
 * Script inline do layout do painel: roda no parse do HTML, antes de qualquer outro script da página, e faz o `fetch` do
 * navegador mandar `PANEL_STORE_HEADER` com a loja da aba nas requisições para o próprio app (server actions,
 * navegação, upload). Instala uma vez por aba; numa nova renderização do layout só o valor muda (`TabStore`). Os
 * valores entram por `JSON.stringify` (sem injeção de HTML: `<` vira escape).
 */
export function tabStoreScript(storeId: string): string {
  const j = (v: string) => JSON.stringify(v).replace(/</g, "\\u003c");
  return (
    `(function(s,h,g){window[g]=s;if(window.__funilFetch)return;window.__funilFetch=1;var f=window.fetch.bind(window);` +
    `window.fetch=function(i,o){try{var u=typeof i==="string"?i:i instanceof URL?i.href:i.url;` +
    `if(window[g]&&new URL(u,location.href).origin===location.origin){var d=new Headers((o&&o.headers)||(i instanceof Request?i.headers:undefined));` +
    `d.set(h,window[g]);o=Object.assign({},o,{headers:d});}}catch(e){}return f(i,o);};})(${j(storeId)},${j(PANEL_STORE_HEADER)},${j(TAB_STORE_GLOBAL)});`
  );
}
