import { storeAddrCols, type StoreAddr } from "@/lib/delivery/links";
import { and, asc, desc, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { ActionError, type Actor } from "@/lib/actions/core";
import type { Role } from "@/lib/actions/permissions";
import { randomToken, sha256 } from "@/lib/crypto";
import { db } from "@/lib/db/client";
import { env } from "@/lib/env";
import { isPanelHost } from "@/lib/hosts";
import { loginAttempt, membership, session, store, users } from "@/lib/db/schema";
import { hashPassword, verifyPassword } from "./password";
import { PANEL_STORE_HEADER, STALE_TAB_MESSAGE } from "./tab-store";

export const SESSION_COOKIE = "__Host-funil_session";
const SESSION_DAYS = 30;
const MAX_FAILURES = 5;
const LOCK_MINUTES = 15;

/** Limites de entrada do login/setup, checados ANTES de qualquer hash, consulta ou gravação. */
export const MAX_EMAIL_LENGTH = 254;
export const MAX_PASSWORD_LENGTH = 256;

export type PanelActor = {
  storeId: string;
  actor: Extract<Actor, { kind: "user" }>;
  /** Senha temporária ainda não trocada: o painel só abre a tela de troca de senha. */
  mustChangePassword?: boolean;
};

/** Tela de troca de senha (fora do grupo do painel, para a troca obrigatória não entrar em laço). */
export const CHANGE_PASSWORD_PATH = "/admin/senha";

/**
 * Instante em que a autenticação começou, pelo relógio do Postgres (`clock_timestamp()`, em texto: o `Date` do JS
 * perderia os microssegundos). Quem cria sessão o lê ANTES de conferir as credenciais e o grava em `session.created_at`
 * (`createSession`): o corte de "Encerrar sessões" (`membership.sessions_revoked_at`, também `clock_timestamp()`)
 * compara com ele, então uma autenticação que começou antes da revogação fica recusada naquela loja mesmo que a sessão
 * seja gravada depois.
 */
export type AuthStart = string & { readonly __authStart: unique symbol };

export async function authStartedAt(): Promise<AuthStart> {
  const rows = await db.execute<{ t: string }>(sql`select clock_timestamp()::text as t`);
  return rows[0]!.t as AuthStart;
}

/**
 * Cria a sessão (guarda só sha256 do token) e devolve o token para o cookie. `authStart` (obrigatório, de
 * `authStartedAt()` lido antes de conferir as credenciais) vira o `created_at`: é o instante da autenticação.
 */
export async function createSession(userId: string, storeId: string, authStart: AuthStart): Promise<string> {
  const token = randomToken(32);
  await db.insert(session).values({
    idHash: sha256(token),
    userId,
    storeId,
    createdAt: sql`${authStart}::timestamptz`,
    expiresAt: sql`now() + make_interval(days => ${SESSION_DAYS})`,
  });
  return token;
}

/** Só para testes: roda entre conferir as credenciais e criar a sessão do login (para provar a corrida com a revogação). */
let loginPause: (() => Promise<void>) | null = null;
export function setLoginPauseForTests(fn: (() => Promise<void>) | null): void {
  loginPause = fn;
}

/**
 * Sessão válida e não expirada + membership ainda existente (papel atual) + autenticada depois do último "Encerrar
 * sessões" da pessoa nesta loja (`membership.sessions_revoked_at`). Senão, `null`.
 */
export async function lookupSession(token: string): Promise<PanelActor | null> {
  if (!token) return null;
  const [row] = await db
    .select({ storeId: session.storeId, userId: session.userId, role: membership.role, mustChangePassword: users.mustChangePassword })
    .from(session)
    .innerJoin(membership, and(eq(membership.userId, session.userId), eq(membership.storeId, session.storeId)))
    .innerJoin(users, eq(users.id, session.userId))
    .where(
      and(
        eq(session.idHash, sha256(token)),
        gt(session.expiresAt, sql`now()`),
        or(isNull(membership.sessionsRevokedAt), gt(session.createdAt, membership.sessionsRevokedAt)),
      ),
    )
    .limit(1);
  if (!row) return null;
  return { storeId: row.storeId, actor: { kind: "user", userId: row.userId, role: row.role as Role }, mustChangePassword: row.mustChangePassword };
}

export async function deleteSession(token: string): Promise<void> {
  await db.delete(session).where(eq(session.idHash, sha256(token)));
}

const normalizeEmail = (email: string) => email.trim().toLowerCase();
const bad = () => new ActionError("forbidden", "E-mail ou senha inválidos");

// Hash de mentira para gastar o mesmo tempo quando o e-mail não existe.
let dummyHash: Promise<string> | undefined;

/**
 * Reserva atômica de uma tentativa por e-mail: sob `pg_advisory_xact_lock` conta as 5 últimas
 * tentativas; se as 5 são de menos de 15 min, está bloqueado (o bloqueio termina 15 min após a MAIS ANTIGA dessas 5; tentativas bloqueadas não são gravadas).
 * Se não, grava a tentativa ANTES do scrypt, então tentativas paralelas não passam de 5.
 * Devolve `true` se bloqueado. Tentativas bloqueadas não são gravadas.
 */
async function reserveAttempt(emailHash: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${emailHash}))`);
    const rows = await tx
      .select({ recent: gt(loginAttempt.at, sql`now() - make_interval(mins => ${LOCK_MINUTES})`) })
      .from(loginAttempt)
      .where(eq(loginAttempt.emailHash, emailHash))
      .orderBy(desc(loginAttempt.at))
      .limit(MAX_FAILURES);
    if (rows.length === MAX_FAILURES && rows.every((r) => r.recent)) return true;
    await tx.insert(loginAttempt).values({ emailHash });
    await tx.delete(loginAttempt).where(lt(loginAttempt.at, sql`now() - interval '1 day'`));
    return false;
  });
}

const tooLong = (email: unknown, password: unknown): boolean =>
  typeof email !== "string" || typeof password !== "string" || email.length > MAX_EMAIL_LENGTH || password.length > MAX_PASSWORD_LENGTH;

/**
 * Confere e-mail e senha de uma conta (sem olhar vínculo com loja). É o caminho do login: limite de 5 tentativas
 * malsucedidas por e-mail em 15 min (a tentativa é reservada antes do scrypt) e hash de mentira quando o e-mail não
 * existe, para gastar o mesmo tempo. Devolve o usuário ou `null` (e-mail desconhecido, senha errada ou bloqueado).
 * Não apaga as tentativas no sucesso: quem chama decide (ver `clearLoginAttempts`).
 */
export async function verifyCredentials(email: string, password: string): Promise<{ userId: string } | null> {
  if (tooLong(email, password)) return null;
  const normalized = normalizeEmail(email);
  const locked = await reserveAttempt(sha256(normalized));
  const [user] = await db.select({ id: users.id, passwordHash: users.passwordHash }).from(users).where(eq(users.email, normalized)).limit(1);
  dummyHash ??= hashPassword("senha-de-mentira-só-para-o-tempo");
  const passwordOk = await verifyPassword(password, user?.passwordHash ?? (await dummyHash));
  return locked || !user || !passwordOk ? null : { userId: user.id };
}

/** Zera as tentativas de login do e-mail (depois de um login ou aceite de convite com a senha certa). */
export async function clearLoginAttempts(email: string): Promise<void> {
  await db.delete(loginAttempt).where(eq(loginAttempt.emailHash, sha256(normalizeEmail(email))));
}

/**
 * Login por e-mail e senha na loja `storeId`. Devolve o token da sessão.
 * Erro único e genérico para e-mail desconhecido, senha errada, sem vínculo e conta bloqueada.
 * Limite: 5 tentativas malsucedidas por e-mail em 15 min; sucesso apaga as tentativas do e-mail.
 */
export async function login(input: { email: string; password: string; storeId: string }): Promise<string> {
  if (tooLong(input.email, input.password)) throw bad();
  const start = await authStartedAt();
  const cred = await verifyCredentials(input.email, input.password);
  const [member] = cred
    ? await db
        .select({ role: membership.role })
        .from(membership)
        .where(and(eq(membership.userId, cred.userId), eq(membership.storeId, input.storeId)))
        .limit(1)
    : [];

  if (!cred || !member) throw bad();
  await clearLoginAttempts(input.email);
  if (loginPause) await loginPause();
  return createSession(cred.userId, input.storeId, start);
}

/**
 * Login no host do painel da plataforma (MODE=multi, host do BASE_URL que não é loja, ex.: `app.plataforma.com.br`):
 * mesmas regras do `login` (limite de tentativas, erro único e genérico), mas sem loja fixa pelo host. A sessão abre na
 * última loja que a pessoa abriu por "Suas lojas" (`users.last_store_id`) se o vínculo com ela ainda existe; senão, na
 * primeira da lista (nome, depois id). As outras abrem por "Suas lojas", sem novo login (`account.switchStore`).
 * Conta sem vínculo com nenhuma loja dá o mesmo erro de senha errada.
 */
export async function loginOnPanelHost(input: { email: string; password: string }): Promise<string> {
  if (tooLong(input.email, input.password)) throw bad();
  const start = await authStartedAt();
  const cred = await verifyCredentials(input.email, input.password);
  const [member] = cred
    ? await db
        .select({ storeId: membership.storeId })
        .from(membership)
        .innerJoin(store, eq(store.id, membership.storeId))
        .innerJoin(users, eq(users.id, membership.userId))
        .where(eq(membership.userId, cred.userId))
        // A última loja usada primeiro (só entra aqui se ainda há vínculo com ela); `coalesce`: sem última loja, a
        // comparação é nula e não pode passar na frente (no Postgres, nulo vem antes no `desc`).
        .orderBy(desc(sql`coalesce(${store.id} = ${users.lastStoreId}, false)`), asc(store.name), asc(store.id))
        .limit(1)
    : [];
  if (!cred || !member) throw bad();
  await clearLoginAttempts(input.email);
  if (loginPause) await loginPause();
  return createSession(cred.userId, member.storeId, start);
}

/** Atributos do cookie de sessão: os mesmos na emissão e na expiração (`__Host-`: Secure, Path=/ e sem Domain). */
const SESSION_COOKIE_ATTRS = { httpOnly: true, secure: true, sameSite: "lax", path: "/" } as const;

/**
 * MODE=multi: sessão do painel só no host do painel (BASE_URL). Uma sessão emitida no host de uma loja teria o mesmo
 * alcance de plataforma ("Suas lojas") presa a um host que não é o do painel. MODE=single: qualquer host.
 */
export function sessionHostAllowed(host: string, e: { mode: "single" | "multi"; baseUrl: string } = { mode: env.MODE, baseUrl: env.BASE_URL }): boolean {
  return e.mode !== "multi" || isPanelHost(host, e);
}

/** Endereço do painel no BASE_URL (MODE=multi), para mandar quem chegou por um host de loja. */
export function panelUrl(path: string): string {
  return `${new URL(env.BASE_URL).origin}${path}`;
}

/** Grava o cookie de sessão (só em server action ou route handler). MODE=multi: só no host do painel. */
export async function setSessionCookie(token: string): Promise<void> {
  if (!sessionHostAllowed((await headers()).get("host") ?? "")) {
    // Defesa além do proxy (que manda o /admin dos hosts de loja para o painel): nenhum cookie fora do host do painel.
    await deleteSession(token);
    throw new Error("sessão do painel só no host do painel (MODE=multi)");
  }
  (await cookies()).set(SESSION_COOKIE, token, { ...SESSION_COOKIE_ATTRS, maxAge: SESSION_DAYS * 86_400 });
}

/**
 * Ator do painel a partir do cookie, ou `null`. Usado por toda página e ação do painel. Uma leitura só por renderização
 * (`cache` do React): o layout (a loja da aba, `data-loja`) e a página (os dados) usam a MESMA leitura, então uma troca
 * de loja em outra aba no meio da renderização não deixa a tela com os dados de uma loja e a marca de outra. Fora de uma
 * renderização (server action), cada chamada lê de novo.
 */
async function readPanelActor(): Promise<PanelActor | null> {
  // MODE=multi: fora do host do painel não há painel (nem leitura da sessão).
  if (!sessionHostAllowed((await headers()).get("host") ?? "")) return null;
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  return token ? lookupSession(token) : null;
}
let cachedRead = cache(readPanelActor);

export function getPanelActor(): Promise<PanelActor | null> {
  return cachedRead();
}

/**
 * Só para testes: o `cache` do React só memoriza dentro de uma renderização RSC, que o teste não tem. `scope` faz o papel
 * dela (uma leitura por "renderização"); sem argumento, volta ao `cache` do React.
 */
export function setPanelActorCacheForTests(scope?: (read: typeof readPanelActor) => typeof readPanelActor): void {
  cachedRead = scope ? scope(readPanelActor) : cache(readPanelActor);
}

/**
 * Porta de entrada de TODA página e server action do painel (o layout não protege server actions):
 * sem sessão válida redireciona para /admin/login; com senha temporária ainda não trocada, para a troca de senha
 * (só a própria tela de troca passa `allowPasswordChange`); com sessão devolve a loja e o ator para `runAction`.
 */
export async function requirePanelActor(opts: { allowPasswordChange?: boolean; checksTabItself?: boolean } = {}): Promise<PanelActor> {
  // MODE=multi: o painel só existe no host do painel. O proxy já manda o /admin dos hosts de loja para lá; aqui é a
  // defesa de quem chegar mesmo assim (nem a sessão é lida).
  if (!sessionHostAllowed((await headers()).get("host") ?? "")) redirect(panelUrl("/admin"));
  const panel = await getPanelActor();
  if (!panel) redirect("/admin/login");
  if (panel.mustChangePassword && !opts.allowPasswordChange) redirect(CHANGE_PASSWORD_PATH);
  // Página pedida por uma aba renderizada noutra loja (a pessoa trocou de loja em outra aba e esta navegou): numa
  // navegação o layout do painel não é renderizado de novo, então a aba recarrega inteira (`/admin/outra-loja`). Server
  // action não passa por aqui: a recusa com mensagem fica em `assertTabStore`, antes da ação.
  const h = await headers();
  const tab = h.get(PANEL_STORE_HEADER);
  // `checksTabItself`: rota que responde a recusa ela mesma (o upload devolve 409 com a mensagem, não uma página).
  if (!opts.checksTabItself && tab !== null && tab !== panel.storeId && !h.has("next-action")) redirect(OTHER_STORE_PATH);
  return panel;
}

/** Fora do grupo (panel): recarrega a aba inteira na loja da sessão. */
export const OTHER_STORE_PATH = "/admin/outra-loja";

/**
 * Depois de trocar a senha (todas as sessões do usuário foram apagadas): sessão nova só para este navegador. `authStart`:
 * lido antes de conferir a senha atual.
 */
export async function renewSessionCookie(panel: PanelActor, authStart: AuthStart): Promise<void> {
  await setSessionCookie(await createSession(panel.actor.userId, panel.storeId, authStart));
}

/**
 * Mutação do painel vinda de uma tela renderizada noutra loja (a pessoa trocou de loja em outra aba: o cookie é um só
 * por navegador): recusa antes de qualquer gravação. A aba manda a loja em que foi renderizada no cabeçalho
 * `PANEL_STORE_HEADER` (ver `(panel)/tab-store.tsx`); o valor vem do navegador, mas só é comparado com a loja da sessão,
 * nunca usado para escolher a loja. Sem o cabeçalho também recusa (tela de fora do painel ou sem JavaScript).
 */
export async function assertTabStore(panel: PanelActor, tabStore?: string | null): Promise<void> {
  const value = tabStore === undefined ? (await headers()).get(PANEL_STORE_HEADER) : tabStore;
  if (value !== panel.storeId) throw new ActionError("conflict", STALE_TAB_MESSAGE, { staleTab: true });
}

/** Token do cookie de sessão deste navegador (vazio sem cookie). Só para quem gira a sessão (troca de loja). */
export async function currentSessionToken(): Promise<string> {
  return (await cookies()).get(SESSION_COOKIE)?.value ?? "";
}

export async function destroySession(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token) await deleteSession(token);
  // Expira com os mesmos atributos da emissão (um cookie `__Host-` sem Secure ou com outro Path não substituiria o atual).
  jar.set(SESSION_COOKIE, "", { ...SESSION_COOKIE_ATTRS, maxAge: 0, expires: new Date(0) });
}

/** Quem está no painel (usuário; nome, endereço e cor da loja) para a moldura e os links. Tabelas globais, sem RLS. */
export async function getPanelIdentity(panel: PanelActor): Promise<{
  userName: string;
  userEmail: string;
  storeName: string;
  store: StoreAddr & { brandColor: string | null };
}> {
  const [u] = await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, panel.actor.userId)).limit(1);
  const [s] = await db
    .select({ name: store.name, ...storeAddrCols, brandColor: store.brandColor })
    .from(store)
    .where(eq(store.id, panel.storeId))
    .limit(1);
  return {
    userName: u?.name ?? "",
    userEmail: u?.email ?? "",
    storeName: s?.name ?? "",
    store: {
      slug: s?.slug ?? "",
      domain: s?.domain ?? null,
      domainByPanel: s?.domainByPanel ?? false,
      domainProofOkAt: s?.domainProofOkAt ?? null,
      domainProofFailedAt: s?.domainProofFailedAt ?? null,
      domainSuspendedAt: s?.domainSuspendedAt ?? null,
      brandColor: s?.brandColor ?? null,
    },
  };
}
