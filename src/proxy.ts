// Proxy do Next (antigo middleware): CSP com nonce SÓ nas páginas do comprador (/c checkout e /o pedido), onde roda o
// Meta Pixel e se digita cartão/CPF (PCI DSS 4.0 6.4.3 / 11.6.1). O Next lê o nonce do header da REQUISIÇÃO e o aplica
// aos próprios scripts (as páginas são dinâmicas). API, /d e /t.js ficam fora do matcher (inclusive o upload do PDF, que não pode ter o corpo bufferizado). O painel (/admin) entra só
// para repassar o caminho pedido ao layout de /admin (redirecionamento do MODE=multi para o host do painel), sem CSP.
// Inventário e justificativa de cada script: docs/seguranca-pagamento.md.
import { NextResponse, type NextRequest } from "next/server";
import { runAction } from "@/lib/actions/core";
import { checkoutEmbedAncestors } from "@/lib/apps/embed";
import { cardServiceConfigured, env } from "@/lib/env";
import { PANEL_PATH_HEADER } from "@/lib/hosts";
import { log } from "@/lib/log";
import { resolveStore } from "@/lib/stores";

/**
 * Política das páginas do comprador. `turnstile`: o desafio da Cloudflare pode ser carregado no checkout.
 * `cardOrigin` (com o serviço de cartão configurado): o formulário do cartão vem em iframe desse domínio.
 */
/**
 * `frameAncestors`: checkout embutido (sessão criada com `embutido: true`), as origens dos Hosts de retorno do app que
 * podem emoldurar a página. Ausente ou vazio: `'none'`, como sempre.
 */
export function buyerCsp(nonce: string, opts: { dev: boolean; turnstile: boolean; cardOrigin?: string; frameAncestors?: string[] }): string {
  const scripts = ["'self'", `'nonce-${nonce}'`, "https://connect.facebook.net"];
  if (opts.turnstile) scripts.push("https://challenges.cloudflare.com");
  // Só em `next dev`: o React usa eval para as pilhas de erro (não em produção).
  if (opts.dev) scripts.push("'unsafe-eval'");
  const frames: string[] = [];
  if (opts.turnstile) frames.push("https://challenges.cloudflare.com");
  if (opts.cardOrigin) frames.push(opts.cardOrigin);
  return [
    `script-src ${scripts.join(" ")}`,
    "connect-src 'self' https://www.facebook.com https://connect.facebook.net",
    "img-src 'self' data: https://www.facebook.com",
    ...(frames.length > 0 ? [`frame-src ${frames.join(" ")}`] : []),
    `frame-ancestors ${opts.frameAncestors && opts.frameAncestors.length > 0 ? opts.frameAncestors.join(" ") : "'none'"}`,
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; ");
}

/**
 * Páginas com segredo na URL não mandam o caminho nem a query adiante (Referer): o checkout aberto pela sessão do app
 * (`/c/<slug>?s=<id>`: o `s` dá acesso ao nome e ao e-mail da sessão) e a página do pedido (`/o/<publicId>`, que no
 * pedido de app leva o link de volta ao checkout da sessão). `strict-origin`, e não `no-referrer`: só a origem sai (e só
 * em HTTPS), e o `Origin` continua no POST nativo da própria página (o Next confere o `Origin` nas Server Actions, como
 * o "Gerar novo código Pix" do pedido). `null`: política padrão.
 */
export function buyerReferrerPolicy(pathname: string, search: URLSearchParams): "strict-origin" | null {
  if (pathname.startsWith("/o/")) return "strict-origin";
  if (pathname.startsWith("/c/") && search.has("s")) return "strict-origin";
  return null;
}

/**
 * Origens que podem emoldurar esta página: só com `embed=1` e só para a sessão embutida (`/c/…?s=`) ou o pedido dela
 * (`/o/<pedido>`); a regra fica na ação `checkout.embedAncestors`. Falha ao consultar: nenhuma (fica `'none'`).
 */
export async function embedAncestors(request: NextRequest): Promise<string[]> {
  const { pathname, searchParams } = request.nextUrl;
  if (searchParams.get("embed") !== "1") return [];
  try {
    let input: { sessionId: string; slug: string } | { publicId: string } | null = null;
    if (pathname.startsWith("/c/") && searchParams.get("s")) {
      const slug = decodeURIComponent(pathname.slice(3).split("/")[0] ?? "");
      if (slug) input = { sessionId: searchParams.get("s")!, slug };
    } else if (pathname.startsWith("/o/")) {
      const publicId = decodeURIComponent(pathname.slice(3).split("/")[0] ?? "");
      if (publicId) input = { publicId };
    }
    if (!input) return [];
    const store = await resolveStore(request.headers.get("host") ?? "");
    if (!store) return [];
    return await runAction(checkoutEmbedAncestors, { storeId: store.id, actor: { kind: "public" }, origin: "public" }, input);
  } catch (e) {
    log.warn("checkout embutido: origens não conferidas; página sem moldura", { error: e });
    return [];
  }
}

export async function proxy(request: NextRequest): Promise<NextResponse> {
  // Painel: só repassa o caminho e a query pedidos (sobrescrevendo qualquer valor vindo de fora) para o layout de /admin,
  // que manda para o host do painel no MODE=multi (`adminHostRedirect`). O redirecionamento não sai daqui: o Next
  // relativiza o Location de um redirecionamento do proxy para o mesmo host em que o servidor escuta. Sem CSP aqui.
  if (request.nextUrl.pathname === "/admin" || request.nextUrl.pathname.startsWith("/admin/")) {
    const headers = new Headers(request.headers);
    headers.set(PANEL_PATH_HEADER, `${request.nextUrl.pathname}${request.nextUrl.search}`);
    return NextResponse.next({ request: { headers } });
  }
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
  const csp = buyerCsp(nonce, {
    dev: process.env.NODE_ENV === "development",
    turnstile: Boolean(env.TURNSTILE_SITE_KEY),
    cardOrigin: cardServiceConfigured(env) ? env.CARD_ORIGIN : undefined,
    frameAncestors: await embedAncestors(request),
  });
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("content-security-policy", csp);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("content-security-policy", csp);
  const referrer = buyerReferrerPolicy(request.nextUrl.pathname, request.nextUrl.searchParams);
  if (referrer) response.headers.set("referrer-policy", referrer);
  return response;
}

// `/admin/api/products/upload` fica FORA: o Next bufferiza o corpo de toda requisição que passa pelo proxy e só entrega
// os primeiros 10 MB (middlewareClientMaxBodySize), o que truncava o PDF de produto (teto de 50 MB). A rota não usa o
// cabeçalho do caminho (sessão e loja da aba vêm do host e do cabeçalho de loja), então o corpo segue direto ao handler.
export const config = {
  matcher: ["/c/:path*", "/o/:path*", "/admin", "/admin/((?!api/products/upload$).*)"],
};
