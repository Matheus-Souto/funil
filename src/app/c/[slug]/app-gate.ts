// Qual tela o checkout mostra diante do `?s=` (sessão de pagamento do app), decidido antes de qualquer formulário ou
// analytics. Só chama `runAction` (a regra fica em `checkout.appSession`, src/lib/apps/sessions.ts).
import { ActionError, runAction } from "@/lib/actions/core";
import { SESSION_INVALID_MESSAGE, checkoutAppSession, type AppSessionInfo } from "@/lib/apps/sessions";
import { APP_SESSION_REQUIRED_MESSAGE } from "@/lib/checkout";

/** Dados travados da sessão que o formulário mostra (o mesmo formato de `AppSession` em checkout-form.tsx). */
export interface AppSessionView {
  sessionId: string;
  name: string;
  email: string;
  hasPhone: boolean;
  /** Oferta de quantidade: a quantidade da sessão, o unitário da faixa e o total. */
  quantity: AppSessionInfo["quantity"];
  /** Ciclo, renovação opcional e a oferta par (seletor Mensal/Anual). */
  plan: AppSessionInfo["plan"];
  /** Sessão embutida: a origem do app (destino do `postMessage`). */
  embedOrigin: string | null;
  /** Upgrade: a diferença proporcional cobrada agora. */
  upgrade: AppSessionInfo["upgrade"];
  /** Valor personalizado combinado com o cliente: o preço do plano nesta sessão. */
  customPrice: AppSessionInfo["customPrice"];
}

/**
 * - Oferta de app: só abre com a sessão válida. Sem `s`: "Abra o pagamento pelo app"; `s` vencido, pago, de outra
 *   oferta ou malformado: link vencido. Válida: os dados travados.
 * - Oferta de download com `s` (link trocado ou copiado): link vencido, sem formulário e sem Pixel (que mandaria a URL
 *   com o `s` ao Meta).
 * - Oferta de download sem `s`: `null` (checkout normal).
 */
export async function appGate(
  storeId: string,
  slug: string,
  delivery: "download" | "app",
  s: string | undefined,
  now?: Date,
): Promise<{ session: AppSessionView } | { blocked: string } | null> {
  if (delivery !== "app") return s === undefined ? null : { blocked: SESSION_INVALID_MESSAGE };
  if (!s) return { blocked: APP_SESSION_REQUIRED_MESSAGE };
  try {
    const call = { storeId, actor: { kind: "public" } as const, origin: "public" as const, ...(now ? { server: { now } } : {}) };
    const r = await runAction(checkoutAppSession, call, { slug, sessionId: s });
    return {
      session: { sessionId: s, name: r.buyerName, email: r.buyerEmail, hasPhone: r.hasPhone, quantity: r.quantity, plan: r.plan, embedOrigin: r.embedOrigin, upgrade: r.upgrade, customPrice: r.customPrice },
    };
  } catch (e) {
    if (e instanceof ActionError && (e.code === "conflict" || e.code === "invalid_input")) return { blocked: SESSION_INVALID_MESSAGE };
    throw e;
  }
}
