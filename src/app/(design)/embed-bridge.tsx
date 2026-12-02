"use client";

// Ponte do checkout embutido (iframe no app) com a página do app: `postMessage` SEMPRE para a origem do `retorno` da
// sessão (`origin`, conferida no servidor: um Host de retorno do app), nunca `*`. Mensagens (contrato da integração):
//   { fonte: "funil", tipo: "altura", px }      a altura do conteúdo mudou (o app ajusta o iframe);
//   { fonte: "funil", tipo: "pix_gerado" }      o Pix (QR e copia e cola) está na tela;
//   { fonte: "funil", tipo: "pago", pedido }    o pedido ficou pago (só UX: quem libera é o aviso assinado);
//   { fonte: "funil", tipo: "erro", mensagem }  uma mensagem de erro apareceu para o comprador.
// Nada de dado pessoal sai por aqui (o pedido é o id público, o mesmo do aviso).
import { useEffect } from "react";
export { safeEmbedError, type EmbedErrorCode, type SafeEmbedError } from "@/lib/apps/embed-error";

export type EmbedEvent = { tipo: "pix_gerado" } | { tipo: "pago"; pedido: string } | { tipo: "erro"; codigo: string; mensagem: string };

/** Manda uma mensagem ao app que emoldura a página (só se a página está mesmo num iframe). */
export function postToParent(origin: string, msg: { tipo: string; [k: string]: unknown }): void {
  if (typeof window === "undefined" || window.parent === window) return;
  window.parent.postMessage({ fonte: "funil", ...msg }, origin);
}

/** Altura do conteúdo para o app (a cada mudança) e, quando dado, um evento (uma vez por valor). */
export function EmbedBridge({ origin, event = null }: { origin: string; event?: EmbedEvent | null }) {
  useEffect(() => {
    let last = 0;
    const send = () => {
      const px = Math.ceil(document.documentElement.scrollHeight);
      if (px === last) return;
      last = px;
      postToParent(origin, { tipo: "altura", px });
    };
    send();
    const ro = new ResizeObserver(send);
    ro.observe(document.body);
    return () => ro.disconnect();
  }, [origin]);
  const key = event ? JSON.stringify(event) : null;
  useEffect(() => {
    if (key) postToParent(origin, JSON.parse(key) as EmbedEvent);
  }, [origin, key]);
  return null;
}
