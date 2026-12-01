import { runAction } from "@/lib/actions/core";
import { handleIntegrationRequest } from "@/lib/apps/http";
import { apiCancelSubscription } from "@/lib/apps/subscriptions";

export const dynamic = "force-dynamic";

/** Cancela a renovação automática de uma assinatura da conta (chave `integration`): 200 `{ status: "cancelada" }`, idempotente. */
export const POST = (req: Request): Promise<Response> =>
  handleIntegrationRequest(req, async (call, body) => {
    const r = await runAction(apiCancelSubscription, call, body);
    return { status: 200, body: r };
  });
