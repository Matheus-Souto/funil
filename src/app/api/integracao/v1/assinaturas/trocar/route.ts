import { runAction } from "@/lib/actions/core";
import { handleIntegrationRequest } from "@/lib/apps/http";
import { apiChangeSubscription } from "@/lib/apps/subscriptions";

export const dynamic = "force-dynamic";

/**
 * Troca de plano agendada (chave `integration`): 200 `{ status: "agendada", a_partir_de }`; com a oferta atual, desfaz a
 * troca pendente (`{ status: "desfeita", a_partir_de: null }`). Idempotente.
 */
export const POST = (req: Request): Promise<Response> =>
  handleIntegrationRequest(req, async (call, body) => ({ status: 200, body: await runAction(apiChangeSubscription, call, body) }));
