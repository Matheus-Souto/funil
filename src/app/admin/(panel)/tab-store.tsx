"use client";

// Loja da aba: toda requisição `fetch` do painel feita por esta aba (server actions, navegação, upload) leva no
// cabeçalho `PANEL_STORE_HEADER` a loja em que a tela foi renderizada. O cookie de sessão é um só por navegador: depois
// de trocar de loja em outra aba, o servidor compara esse valor com a loja da sessão e recusa a mutação
// (`assertTabStore`) ou manda a aba recarregar (`requirePanelActor`). O valor só é comparado, nunca usado para escolher a
// loja. Aqui (a cada renderização do layout, inclusive numa navegação no navegador vinda de fora do painel) o `fetch` é
// instalado e a loja atualizada. Na primeira carga da página, `public/admin/aba.js` já fez isso no parse do HTML.
import { useLayoutEffect } from "react";
import { installTabStoreFetch, TAB_STORE_GLOBAL } from "@/lib/auth/tab-store";

type TabWindow = Parameters<typeof installTabStoreFetch>[0];

/** Loja em que esta aba foi renderizada (para quem não usa `fetch`, como o upload por XMLHttpRequest). */
export const currentTabStore = (): string | null => {
  const v = (window as unknown as TabWindow)[TAB_STORE_GLOBAL];
  return typeof v === "string" && v ? v : null;
};

export function TabStore({ storeId }: { storeId: string }) {
  // Antes da pintura: quando o painel aparece, o `fetch` da aba já manda a loja.
  useLayoutEffect(() => {
    const win = window as unknown as TabWindow;
    win[TAB_STORE_GLOBAL] = storeId;
    installTabStoreFetch(win);
  }, [storeId]);
  return null;
}
