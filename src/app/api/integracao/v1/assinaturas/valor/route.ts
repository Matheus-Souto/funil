import { runAction } from "@/lib/actions/core";
import { handleIntegrationRequest } from "@/lib/apps/http";
import { apiSetSubscriptionPrice } from "@/lib/apps/subscriptions";

export const dynamic = "force-dynamic";

/**
 * Valor personalizado das próximas cobranças de uma assinatura (chave `integration`): 200 `{ status: "atualizada",
 * valor_centavos, valor_personalizado, valor_oferta_centavos, a_partir_de }`. `valor_centavos: null` volta ao preço da
 * oferta. Idempotente.
 */
export const POST = (req: Request): Promise<Response> =>
  handleIntegrationRequest(req, async (call, body) => ({ status: 200, body: await runAction(apiSetSubscriptionPrice, call, body) }));
