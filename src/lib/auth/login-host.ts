import { ActionError } from "@/lib/actions/core";
import { env } from "@/lib/env";
import { isPanelHost, resolveStore } from "@/lib/stores";
import { login, loginOnPanelHost } from "./session";

export type LoginHostOptions = { mode: "single" | "multi"; platformDomain?: string; baseUrl: string };

/**
 * Login pelo host da requisição. MODE=multi: só no host do painel (o do BASE_URL); qualquer outro host (o de uma loja)
 * dá `null` sem consultar credenciais nem emitir sessão (o `/admin` de lá vai para o painel). No host do painel: se ele
 * também é de uma loja (quem passou de `single` mantendo o domínio do checkout), entra nela; senão, numa loja da pessoa
 * (`loginOnPanelHost`). MODE=single: a loja da instalação. Credencial errada também dá `null`: quem chama mostra o mesmo
 * erro genérico.
 */
export async function loginForHost(
  host: string,
  credentials: { email: string; password: string },
  opts: LoginHostOptions = { mode: env.MODE, platformDomain: env.PLATFORM_DOMAIN, baseUrl: env.BASE_URL },
): Promise<string | null> {
  const panel = isPanelHost(host, { mode: opts.mode, baseUrl: opts.baseUrl });
  if (opts.mode === "multi" && !panel) return null;
  const found = await resolveStore(host, { mode: opts.mode, platformDomain: opts.platformDomain });
  if (!found && !panel) return null;
  try {
    return found ? await login({ ...credentials, storeId: found.id }) : await loginOnPanelHost(credentials);
  } catch (e) {
    if (e instanceof ActionError) return null;
    throw e;
  }
}
