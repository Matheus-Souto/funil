// Checkout embutido (`embutido: true` no `POST /pagamentos`): quem pode emoldurar a página. Só a sessão criada como
// embutida, e só as origens dos Hosts de retorno da conexão do app (`https://<host>`). O proxy (src/proxy.ts) troca o
// `frame-ancestors 'none'` por estas origens no `/c/<oferta>?s=…&embed=1` (mesmo critério do gate da página: sessão
// aberta, não expirada, não encerrada e compatível com a oferta/par do slug) e no `/o/<pedido>?embed=1` do pedido dessa
// sessão. Fora disso, lista vazia: continua `'none'`.
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { defineAction, type Ctx } from "@/lib/actions/core";
import { appCheckoutSession, offer, orders } from "@/lib/db/schema";
import { readAppWebhookConfig } from "./config";
import { isQuantityOffer, quantityTotal } from "./pricing";
import { loadCheckoutSession, sessionCoversOffer } from "./sessions";

/** Origens dos Hosts de retorno da loja (`https://<host>`), na ordem da configuração. */
export async function returnHostOrigins(tx: Ctx["tx"], storeId: string): Promise<string[]> {
  return ((await readAppWebhookConfig(tx, storeId))?.returnHosts ?? []).map((h) => `https://${h}`);
}

export const checkoutEmbedAncestors = defineAction({
  name: "checkout.embedAncestors",
  description: "Origens que podem emoldurar o checkout ou a página do pedido de uma sessão embutida (Hosts de retorno do app).",
  input: z.union([
    z.object({ sessionId: z.string().max(64), slug: z.string().min(1).max(100) }),
    z.object({ publicId: z.string().max(64) }),
  ]),
  permission: "public",
  // Anônima e a cada carregamento de página: sem auditoria.
  audit: false,
  async run(ctx, input, _prepared: undefined, server?: { now?: Date }): Promise<string[]> {
    if ("sessionId" in input) {
      // Mesmo critério do gate da página (`/c/[slug]`): oferta de app ativa, sessão aberta (não expirada nem paga),
      // pertencente à oferta ou à oferta par, quantidade compatível, e retorno ainda na lista atual de Hosts de retorno.
      const [o] = await ctx.tx
        .select()
        .from(offer)
        .where(and(eq(offer.slug, input.slug), eq(offer.active, true), eq(offer.delivery, "app")));
      if (!o) return [];
      const s = await loadCheckoutSession(ctx.tx, ctx.storeId, input.sessionId, { now: server?.now });
      if (!s || !s.embed || !s.returnUrl || !sessionCoversOffer(s, o)) return [];
      if (isQuantityOffer(o)) {
        const q = s.quantity === null ? null : quantityTotal(o, s.quantity);
        if (!q || "error" in q) return [];
      }
      const origins = await returnHostOrigins(ctx.tx, ctx.storeId);
      const retOrigin = new URL(s.returnUrl).origin;
      return origins.includes(retOrigin) ? origins : [];
    }
    // `/o/[publicId]`: continua autorizado para o pedido da sessão embutida (mesmo após o pagamento/encerramento)
    // enquanto a origem de retorno ainda estiver nos Hosts de retorno da loja.
    const [o] = await ctx.tx.select({ sessionId: orders.appSessionId }).from(orders).where(eq(orders.publicId, input.publicId));
    if (!o?.sessionId) return [];
    const [s] = await ctx.tx
      .select({ embed: appCheckoutSession.embed, returnUrl: appCheckoutSession.returnUrl })
      .from(appCheckoutSession)
      .where(and(eq(appCheckoutSession.storeId, ctx.storeId), eq(appCheckoutSession.id, o.sessionId)));
    if (!s?.embed || !s.returnUrl) return [];
    const origins = await returnHostOrigins(ctx.tx, ctx.storeId);
    const retOrigin = new URL(s.returnUrl).origin;
    return origins.includes(retOrigin) ? origins : [];
  },
});
