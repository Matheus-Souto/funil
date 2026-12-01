// Checkout embutido (`embutido: true` no `POST /pagamentos`): quem pode emoldurar a página. Só a sessão criada como
// embutida, e só as origens dos Hosts de retorno da conexão do app (`https://<host>`). O proxy (src/proxy.ts) troca o
// `frame-ancestors 'none'` por estas origens no `/c/<oferta>?s=…&embed=1` e no `/o/<pedido>?embed=1` do pedido dessa
// sessão. Fora disso, lista vazia: continua `'none'`.
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { defineAction, type Ctx } from "@/lib/actions/core";
import { appCheckoutSession, orders } from "@/lib/db/schema";
import { readAppWebhookConfig } from "./config";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Origens dos Hosts de retorno da loja (`https://<host>`), na ordem da configuração. */
export async function returnHostOrigins(tx: Ctx["tx"], storeId: string): Promise<string[]> {
  return ((await readAppWebhookConfig(tx, storeId))?.returnHosts ?? []).map((h) => `https://${h}`);
}

export const checkoutEmbedAncestors = defineAction({
  name: "checkout.embedAncestors",
  description: "Origens que podem emoldurar o checkout ou a página do pedido de uma sessão embutida (Hosts de retorno do app).",
  input: z.union([z.object({ sessionId: z.string().max(64) }), z.object({ publicId: z.string().max(64) })]),
  permission: "public",
  // Anônima e a cada carregamento de página: sem auditoria.
  audit: false,
  async run(ctx, input): Promise<string[]> {
    let sessionId: string | null = null;
    if ("sessionId" in input) sessionId = UUID.test(input.sessionId) ? input.sessionId : null;
    else {
      const [o] = await ctx.tx.select({ sessionId: orders.appSessionId }).from(orders).where(eq(orders.publicId, input.publicId));
      sessionId = o?.sessionId ?? null;
    }
    if (!sessionId) return [];
    const [s] = await ctx.tx
      .select({ embed: appCheckoutSession.embed })
      .from(appCheckoutSession)
      .where(and(eq(appCheckoutSession.storeId, ctx.storeId), eq(appCheckoutSession.id, sessionId)));
    if (!s?.embed) return [];
    return returnHostOrigins(ctx.tx, ctx.storeId);
  },
});
