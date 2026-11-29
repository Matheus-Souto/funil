"use client";

// Loja da aba: toda requisição do painel feita por esta aba (server actions, navegação, upload) leva no cabeçalho
// `PANEL_STORE_HEADER` a loja em que a tela foi renderizada. O cookie de sessão é um só por navegador: depois de trocar
// de loja em outra aba, o servidor compara esse valor com a loja da sessão e recusa a mutação (`assertTabStore`) ou manda
// a aba recarregar (`requirePanelActor`). O valor só é comparado, nunca usado para escolher a loja.
// Quem instala o `fetch` com o cabeçalho é o script inline do layout (`tabStoreScript`), que roda no parse do HTML,
// antes da hidratação. Mas um `<script>` que o React insere numa navegação no navegador não roda (ex.: vindo de
// /admin/senha, fora do grupo, pelo "Ir para o painel"): aqui o mesmo script roda de novo a cada renderização do layout.
// Ele é idempotente: instala o `fetch` uma vez por aba e, nas outras vezes, só troca o valor.
import { useLayoutEffect } from "react";
import { TAB_STORE_GLOBAL, tabStoreScript } from "@/lib/auth/tab-store";

type WithTabStore = { [TAB_STORE_GLOBAL]?: string };

/** Loja em que esta aba foi renderizada (para quem não usa `fetch`, como o upload por XMLHttpRequest). */
export const currentTabStore = (): string | null => (window as WithTabStore)[TAB_STORE_GLOBAL] ?? null;

export function TabStore({ storeId }: { storeId: string }) {
  // Antes da pintura: quando o painel aparece, o `fetch` da aba já manda a loja.
  useLayoutEffect(() => {
    new Function(tabStoreScript(storeId))();
  }, [storeId]);
  return null;
}
