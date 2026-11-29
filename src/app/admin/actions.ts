"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { ActionError, runAction } from "@/lib/actions/core";
import { loginForHost } from "@/lib/auth/login-host";
import { authStartedAt, createSession, destroySession, MAX_EMAIL_LENGTH, MAX_PASSWORD_LENGTH, panelUrl, sessionHostAllowed, setSessionCookie } from "@/lib/auth/session";
import { clientIpFrom } from "@/lib/client-ip";
import { env } from "@/lib/env";
import { inviteStoreFor, setupFirstRun } from "@/lib/stores";
import { acceptInvite, NO_INVITE_STORE } from "@/lib/team/accept";
import { inviteAcceptUrl } from "@/lib/team/invites";

const field = (f: FormData, k: string) => (typeof f.get(k) === "string" ? (f.get(k) as string) : "");

export async function loginAction(form: FormData): Promise<void> {
  // Limites de tamanho antes de qualquer consulta ou hash.
  if (field(form, "email").length > MAX_EMAIL_LENGTH || field(form, "password").length > MAX_PASSWORD_LENGTH) {
    redirect("/admin/login?erro=credenciais");
  }
  const h = await headers();
  // MODE=multi: login só no host do painel (o proxy já manda o /admin dos hosts de loja para lá).
  if (!sessionHostAllowed(h.get("host") ?? "")) redirect(panelUrl("/admin/login"));
  const token = await loginForHost(h.get("host") ?? "", { email: field(form, "email"), password: field(form, "password") });
  if (!token) redirect("/admin/login?erro=credenciais");
  await setSessionCookie(token);
  redirect("/admin");
}

export async function setupAction(form: FormData): Promise<void> {
  if (
    field(form, "email").length > MAX_EMAIL_LENGTH ||
    field(form, "password").length > MAX_PASSWORD_LENGTH ||
    field(form, "name").length > 100 ||
    field(form, "storeName").length > 100 ||
    field(form, "setupToken").length > 200
  ) {
    redirect("/admin/setup?erro=dados");
  }
  let target = "/admin";
  try {
    const start = await authStartedAt();
    const { storeId, userId } = await setupFirstRun({
      storeName: field(form, "storeName"),
      name: field(form, "name"),
      email: field(form, "email"),
      password: field(form, "password"),
      setupToken: field(form, "setupToken"),
    });
    await setSessionCookie(await createSession(userId, storeId, start));
  } catch (e) {
    if (!(e instanceof ActionError)) throw e;
    target = e.code === "invalid_input" ? "/admin/setup?erro=dados" : e.code === "forbidden" ? "/admin/setup?erro=codigo" : "/admin/login";
  }
  redirect(target);
}

/**
 * Estado do formulário de aceite do convite (`useActionState`): os erros voltam para a própria página, sem ir para a URL
 * (nome e senha nunca aparecem no endereço). `gone`: o convite não vale mais; `hasAccount`: o e-mail já tem conta, e a
 * página passa ao formulário de senha.
 */
export type AcceptState = { error?: string; gone?: boolean; hasAccount?: boolean; name?: string } | null;

const ACCEPT_ERROR: Record<string, string> = {
  forbidden: "Senha incorreta. Depois de 5 tentativas erradas, o acesso fica bloqueado por 15 minutos.",
  rate_limited: "Muitas tentativas. Espere alguns minutos e tente de novo.",
  invalid_input: "Confira os dados: nome de 1 a 100 caracteres e senha de 10 a 256.",
};
const ACCEPT_FAILED = "Não foi possível aceitar o convite agora. Tente de novo em alguns minutos.";

/**
 * POST da página /admin/convite/<token>. A regra fica toda em `team.acceptInvite`; aqui só a sessão, como no login: a
 * sessão anterior deste navegador (de quem quer que seja) é apagada e a nova pertence a quem aceitou. A loja vem do campo
 * `loja` no host do painel (MODE=multi) e do host nos demais casos (`inviteStoreFor`).
 */
export async function acceptInviteAction(_prev: AcceptState, form: FormData): Promise<AcceptState> {
  const token = field(form, "token");
  const mode = field(form, "mode") === "existing" ? "existing" : "new";
  const password = field(form, "password");
  const name = field(form, "name");
  // Limites de tamanho antes de qualquer consulta ou hash.
  // O nome volta para o formulário depois de um erro (as senhas, nunca).
  const keep = mode === "new" && name.length <= 100 ? { name } : {};
  if (token.length > 200 || password.length > MAX_PASSWORD_LENGTH || name.length > 100) return { error: ACCEPT_ERROR.invalid_input, ...keep };
  if (mode === "new" && password !== field(form, "confirmPassword")) return { error: "As senhas não conferem.", ...keep };
  const h = await headers();
  const where = await inviteStoreFor(h.get("host") ?? "", field(form, "loja") || undefined);
  // Host de loja no MODE=multi (página aberta antes do painel único): o aceite é no host do painel. Nada é consumido
  // nem nenhum cookie emitido aqui.
  if (where?.moveToPanel) redirect(inviteAcceptUrl({ id: where.store.id, domain: null, slug: where.store.slug }, token));
  let out: { userId: string; storeId: string };
  // Antes de conferir a senha (no `prepare` do aceite): o instante da autenticação da sessão nova.
  const start = await authStartedAt();
  try {
    out = await runAction(
      acceptInvite,
      // Sem loja: o mesmo caminho (validação e limite por IP) numa loja sem convites, com a mesma recusa (`NO_INVITE_STORE`).
      { storeId: where?.store.id ?? NO_INVITE_STORE, actor: { kind: "public" }, origin: "public", server: { ip: clientIpFrom(h, env.TRUST_PROXY) } },
      mode === "new" ? { token, mode, name, password } : { token, mode, password },
    );
  } catch (e) {
    if (!(e instanceof ActionError)) throw e;
    if (e.code === "not_found") return { gone: true };
    if (e.code === "conflict" && (e.details as { hasAccount?: boolean } | undefined)?.hasAccount) {
      return { hasAccount: true, error: "Você já tem conta na plataforma. Entre com a sua senha para aceitar." };
    }
    return { error: ACCEPT_ERROR[e.code] ?? ACCEPT_FAILED, ...(mode === "existing" ? { hasAccount: true } : keep) };
  }
  await destroySession();
  await setSessionCookie(await createSession(out.userId, out.storeId, start));
  redirect("/admin");
}
