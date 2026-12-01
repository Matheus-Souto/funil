// Link de nova tentativa no checkout, a partir da página do pedido. Puro (sem banco), para testar.
import type { OrderPublic } from "@/lib/checkout";
import { storeSecretBaseUrl, type StoreAddr } from "@/lib/delivery/links";
import type { env } from "@/lib/env";

/** O pedido como a página o usa: com a origem para os links que carregam a sessão (`null`: relativo, como sempre). */
export type PageOrder = OrderPublic & { novaTentativaOrigem: string | null; embed?: boolean };

/**
 * Origem dos links com a sessão do app (`?s=<id>`, que dá nome e e-mail do comprador). Loja com domínio ativado pelo painel:
 * SEMPRE o host da plataforma, mesmo com a página aberta no domínio da loja (um domínio que mudou de dono nunca recebe `?s=`).
 * Domínio da CLI ou sem domínio: `null` (link relativo ao host da página, como antes).
 */
export function novaTentativaOrigemDe(addr: StoreAddr, e?: Pick<typeof env, "MODE" | "BASE_URL" | "PLATFORM_DOMAIN">): string | null {
  return addr.domain && addr.domainByPanel ? (e ? storeSecretBaseUrl(addr, e) : storeSecretBaseUrl(addr)) : null;
}

/**
 * Link de nova tentativa no checkout. Pedido de app: só com a sessão ainda utilizável (`?s=`); senão `null`, e a página
 * orienta reabrir o pagamento pelo app. Pedido de download: o checkout da oferta, como antes (sem segredo, relativo). Com
 * `?s=`, e `novaTentativaOrigem` definido, o link é absoluto no host da plataforma.
 */
export function novaTentativaHref(order: PageOrder, card = false): string | null {
  const q = new URLSearchParams();
  let secret = false;
  if (order.offer.delivery === "app") {
    if (!order.app?.sessionId) return null;
    q.set("s", order.app.sessionId);
    secret = true;
  }
  if (card) q.set("metodo", "cartao");
  // Checkout embutido: a nova tentativa continua dentro do iframe do app (a CSP só deixa emoldurar com `embed=1`).
  if (order.embed) q.set("embed", "1");
  const qs = q.toString();
  const path = `/c/${order.offer.slug}${qs ? `?${qs}` : ""}`;
  return secret && order.novaTentativaOrigem ? `${order.novaTentativaOrigem}${path}` : path;
}
