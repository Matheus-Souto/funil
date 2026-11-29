"use client";

// Loja da aba: toda requisição do painel feita por esta aba (server actions, navegação, upload) leva no cabeçalho
// `PANEL_STORE_HEADER` a loja em que a tela foi renderizada. O cookie de sessão é um só por navegador: depois de trocar
// de loja em outra aba, o servidor compara esse valor com a loja da sessão e recusa a mutação (`assertTabStore`) ou manda
// a aba recarregar (`requirePanelActor`). O valor só é comparado, nunca usado para escolher a loja.
// Quem instala o `fetch` com o cabeçalho é o script inline do layout (`tabStoreScript`), que roda no parse do HTML,
// antes da hidratação. Aqui só se atualiza o valor quando o layout é renderizado de novo (ex.: depois de "Suas lojas").
import { useLayoutEffect } from "react";
import { TAB_STORE_GLOBAL } from "@/lib/auth/tab-store";

type WithTabStore = { [TAB_STORE_GLOBAL]?: string };

/** Loja em que esta aba foi renderizada (para quem não usa `fetch`, como o upload por XMLHttpRequest). */
export const currentTabStore = (): string | null => (window as WithTabStore)[TAB_STORE_GLOBAL] ?? null;

export function TabStore({ storeId }: { storeId: string }) {
  useLayoutEffect(() => {
    (window as WithTabStore)[TAB_STORE_GLOBAL] = storeId;
  }, [storeId]);
  return null;
}
