// Gerir a equipe (spec "Equipe e convites", seções 4.1, 4.2, 7 e 8): trocar papel, remover, sair da loja e as lojas da
// própria conta. Toda mutação pega `lockTeam` e relê, sob o lock, o papel ATUAL de quem age (`requireCurrentManager`).
// `users`, `membership`, `session` e `store` são globais (sem RLS): toda consulta filtra pela loja e pelo usuário.
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { ActionError, defineAction, type Actor } from "@/lib/actions/core";
import type { Role } from "@/lib/actions/permissions";
import type { Tx } from "@/lib/db/client";
import { membership, session, store, users } from "@/lib/db/schema";
import { env } from "@/lib/env";
import { isPanelHost } from "@/lib/stores";
import { revokeInvitesSentBy } from "./invites";
import { lockTeam, memberRole, requireCurrentManager } from "./lock";
import { confirmOwnPassword, MAX_PASSWORD, PASSWORD_FOR_ROLE } from "@/lib/auth/confirm";
import { createSession } from "@/lib/auth/session";
import { sha256 } from "@/lib/crypto";
import { canGrant, needsPassword, ownerCount, revokeTokensCreatedBy } from "./rules";

/** Papéis de uma pessoa na loja (o `reader` só existe para tokens: `membership_role_check`). */
export const MEMBER_ROLES = ["owner", "admin", "support", "traffic"] as const;

const LAST_OWNER = "A loja precisa de pelo menos um dono";
const ABOVE_YOURS = "Você não pode mexer num papel acima do seu";

const userIdOf = (actor: Actor): string => {
  if (actor.kind !== "user") throw new ActionError("forbidden", "Só usuários do painel");
  return actor.userId;
};

/** Apaga o vínculo e as sessões da pessoa NESTA loja e revoga os tokens MCP que ela criou e os convites pendentes que mandou aqui. */
async function dropMember(tx: Tx, storeId: string, userId: string): Promise<{ sessionsEnded: number; tokensRevoked: number }> {
  await tx.delete(membership).where(and(eq(membership.storeId, storeId), eq(membership.userId, userId)));
  const ended = await tx
    .delete(session)
    .where(and(eq(session.storeId, storeId), eq(session.userId, userId)))
    .returning({ revokedAt: session.revokedAt });
  const tokensRevoked = await revokeTokensCreatedBy(tx, storeId, userId);
  await revokeInvitesSentBy(tx, storeId, userId);
  // Sessões já giradas pela troca de loja saem junto, mas não contam como encerradas agora.
  return { sessionsEnded: ended.filter((x) => x.revokedAt === null).length, tokensRevoked };
}

/**
 * O papel que a ação leu sob o lock vai para a auditoria: `prepare` devolve esta nota vazia e `run` a preenche (a
 * auditoria é montada depois de `run`, inclusive na falha).
 */
type AuditNote = { from?: Role; userId?: string; passwordConfirmed?: boolean };
const note = async (): Promise<AuditNote> => ({});

type Removed = { sessionsEnded: number; tokensRevoked: number };
const removedResult = (o: Removed) => ({ sessionsEnded: o.sessionsEnded, tokensRevoked: o.tokensRevoked });

export const changeRole = defineAction({
  name: "team.changeRole",
  description:
    "Troca o papel de um membro da loja. Promover a Dono ou Administrador pede a senha de quem promove. Rebaixar um dono revoga os tokens MCP e os convites pendentes que ele criou.",
  input: z.object({ userId: z.uuid(), role: z.enum(MEMBER_ROLES), password: z.string().max(MAX_PASSWORD).optional() }),
  permission: "team.manage",
  sensitive: true,
  // A senha (quando vem) é conferida aqui, fora da transação; se a troca é mesmo uma promoção, só dá para saber sob o
  // lock, em `run`, que recusa a promoção sem senha conferida. A senha nunca vai para a auditoria.
  async prepare(call, input): Promise<AuditNote> {
    if (input.password !== undefined) await confirmOwnPassword(userIdOf(call.actor), input.password);
    return { passwordConfirmed: input.password !== undefined };
  },
  auditInput: (i, p?: AuditNote) => ({ userId: i.userId, from: p?.from, to: i.role }),
  auditResult: (o: { tokensRevoked: number }) => ({ tokensRevoked: o.tokensRevoked }),
  async run(ctx, input, audit): Promise<{ tokensRevoked: number }> {
    const { tx, storeId } = ctx;
    const me = await requireCurrentManager(tx, storeId, ctx.actor);
    const from = await memberRole(tx, storeId, input.userId);
    if (!from) throw new ActionError("not_found", "Membro não encontrado");
    audit.from = from;
    if (!canGrant(me.role, from) || !canGrant(me.role, input.role)) throw new ActionError("forbidden", ABOVE_YOURS);
    const self = input.userId === me.userId;
    if (from === "owner" && !self) throw new ActionError("forbidden", "Um dono não muda o papel de outro dono");
    if (from === input.role) return { tokensRevoked: 0 };
    if (needsPassword(from, input.role) && !audit.passwordConfirmed) throw new ActionError("forbidden", PASSWORD_FOR_ROLE);
    const leavesOwner = from === "owner";
    if (leavesOwner && (await ownerCount(tx, storeId)) <= 1) throw new ActionError("conflict", LAST_OWNER);
    await tx
      .update(membership)
      .set({ role: input.role })
      .where(and(eq(membership.storeId, storeId), eq(membership.userId, input.userId)));
    // A sessão da pessoa continua: `lookupSession` relê o papel a cada requisição.
    if (!leavesOwner) return { tokensRevoked: 0 };
    // Quem deixa de ser dono perde os tokens MCP e os convites pendentes que criou nesta loja.
    await revokeInvitesSentBy(tx, storeId, input.userId);
    return { tokensRevoked: await revokeTokensCreatedBy(tx, storeId, input.userId) };
  },
});

export const removeMember = defineAction({
  name: "team.remove",
  description: "Remove um membro da loja: apaga o vínculo e as sessões dele nesta loja e revoga os tokens MCP que ele criou aqui.",
  input: z.object({ userId: z.uuid() }),
  permission: "team.manage",
  sensitive: true,
  prepare: note,
  auditInput: (i, p?: AuditNote) => ({ userId: i.userId, role: p?.from }),
  auditResult: removedResult,
  async run(ctx, input, audit): Promise<Removed> {
    const { tx, storeId } = ctx;
    const me = await requireCurrentManager(tx, storeId, ctx.actor);
    if (input.userId === me.userId) throw new ActionError("conflict", "Use Sair da loja");
    const role = await memberRole(tx, storeId, input.userId);
    if (!role) throw new ActionError("not_found", "Membro não encontrado");
    audit.from = role;
    if (!canGrant(me.role, role)) throw new ActionError("forbidden", ABOVE_YOURS);
    if (role === "owner") throw new ActionError("forbidden", "Um dono não remove outro dono");
    return dropMember(tx, storeId, input.userId);
  },
});

export const leaveStore = defineAction({
  name: "team.leave",
  description: "Sai da loja: apaga o próprio vínculo e as próprias sessões desta loja. Um dono só sai se outro dono continuar.",
  input: z.object({}),
  permission: "account.self",
  // `account.self` está em TOKEN_DENIED: um token nunca chega aqui.
  sensitive: true,
  prepare: note,
  auditInput: (_i, p?: AuditNote) => ({ userId: p?.userId, role: p?.from }),
  auditResult: removedResult,
  async run(ctx, _input, audit): Promise<Removed> {
    const { tx, storeId } = ctx;
    const userId = userIdOf(ctx.actor);
    audit.userId = userId;
    await lockTeam(tx, storeId);
    const role = await memberRole(tx, storeId, userId);
    if (!role) throw new ActionError("not_found", "Você não faz parte desta loja");
    audit.from = role;
    if (role === "owner" && (await ownerCount(tx, storeId)) <= 1) throw new ActionError("conflict", LAST_OWNER);
    return dropMember(tx, storeId, userId);
  },
});

type StoresEnv = Pick<typeof env, "MODE" | "BASE_URL" | "PLATFORM_DOMAIN">;

export const accountStores = defineAction({
  name: "account.stores",
  description: "As lojas em que a própria pessoa tem vínculo (nome e se pode sair dela). No MODE=single, só a atual.",
  input: z.object({}),
  permission: "account.self",
  audit: false,
  // `server.env` só existe para o teste escolher o modo; quem chama do painel não passa nada (vale o ambiente).
  async run(ctx, _input, _prepared, server?: { env: StoresEnv }) {
    const userId = userIdOf(ctx.actor);
    const e = server?.env ?? env;
    const mine = eq(membership.userId, userId);
    const rows = await ctx.tx
      .select({
        storeId: store.id,
        name: store.name,
        domain: store.domain,
        slug: store.slug,
        role: membership.role,
        // Donos da loja (só importa quando a pessoa é dona: a única dona não pode sair).
        owners: sql<number>`(select count(*)::int from ${membership} o where o.store_id = ${store.id} and o.role = 'owner')`,
      })
      .from(membership)
      .innerJoin(store, eq(store.id, membership.storeId))
      .where(e.MODE === "single" ? and(mine, eq(membership.storeId, ctx.storeId)) : mine)
      .orderBy(asc(store.name), asc(store.id));
    return rows.map((s) => ({
      storeId: s.storeId,
      name: s.name,
      current: s.storeId === ctx.storeId,
      // "Sair da loja" no menu do usuário: qualquer membro, menos a única dona (`team.leave` recusaria).
      canLeave: s.role !== "owner" || Number(s.owners) > 1,
    }));
  },
});

/** A mesma recusa para loja inexistente, loja sem vínculo, host que não é o do painel, MODE=single e sessão que já acabou. */
const STORE_UNAVAILABLE = "Esta loja não está disponível para você";
const unavailable = () => new ActionError("forbidden", STORE_UNAVAILABLE);

/**
 * Dados do servidor (nunca da entrada): `sessionToken` é o token do cookie de quem chama; `host`, o Host da requisição.
 * `env`: só para o teste escolher o modo e o BASE_URL.
 */
type SwitchServer = { sessionToken: string; host: string; env?: Pick<typeof env, "MODE" | "BASE_URL"> };

/**
 * Troca de loja no painel da plataforma (MODE=multi, "Suas lojas"), sem novo login. Só no host do painel (o do
 * BASE_URL): o cookie é preso ao host, e num host de loja ele passaria a operar outra loja ali. Na instalação que passou
 * de `single` mantendo o domínio do checkout como BASE_URL, esse host é o do painel e a troca vale.
 *
 * O vínculo com a loja escolhida é conferido aqui (o id vem do navegador) sob o lock da equipe DELA, segurado até o
 * commit: uma remoção concorrente (que pega o mesmo lock e apaga as sessões da pessoa naquela loja) ou termina antes, e
 * a troca é recusada, ou espera a troca terminar e apaga também a sessão nova. Sem isso, a sessão criada depois da
 * remoção voltaria a valer numa readmissão. O papel da sessão nova é o daquela loja (`lookupSession` relê o vínculo).
 *
 * A sessão gira: a de quem chama fica revogada (não abre mais nada, mas guarda a família para o "Sair") e a nova, com
 * outro token, o MESMO prazo e a mesma família, é criada na mesma transação. A atualização trava a linha do token: um
 * "Sair" simultâneo com o mesmo cookie espera e apaga a família inteira, sucessora incluída (`deleteSession`). A loja
 * escolhida vira a última usada (`users.last_store_id`). A auditoria fica na loja de onde a pessoa saiu, só com o id da
 * loja escolhida e o papel (nunca o token).
 */
export const switchStore = defineAction({
  name: "account.switchStore",
  description: "Troca a loja da sessão do painel (MODE=multi, host do painel) por outra loja em que a pessoa tem vínculo, sem novo login. A sessão atual é encerrada e uma nova é aberta na loja escolhida.",
  input: z.object({ storeId: z.uuid() }),
  permission: "account.self",
  // `account.self` está em TOKEN_DENIED: um token nunca chega aqui (e a ação não aparece no MCP).
  auditInput: (i) => ({ to: i.storeId }),
  auditResult: (o: { role: Role }) => ({ role: o.role }),
  async run(ctx, input, _prepared, server?: SwitchServer): Promise<{ token: string; storeId: string; role: Role }> {
    const userId = userIdOf(ctx.actor);
    const e = server?.env ?? env;
    if (e.MODE !== "multi" || !server?.sessionToken) throw unavailable();
    if (!isPanelHost(server.host, { mode: e.MODE, baseUrl: e.BASE_URL })) throw unavailable();
    await lockTeam(ctx.tx, input.storeId);
    const [member] = await ctx.tx
      .select({ role: membership.role })
      .from(membership)
      .innerJoin(store, eq(store.id, membership.storeId))
      .where(and(eq(membership.userId, userId), eq(membership.storeId, input.storeId)))
      .limit(1);
    if (!member) throw unavailable();
    // Só a sessão deste navegador, desta pessoa e desta loja, ainda válida: um token de outra sessão não gira nada.
    const [old] = await ctx.tx
      .update(session)
      .set({ revokedAt: sql`now()` })
      .where(
        and(
          eq(session.idHash, sha256(server.sessionToken)),
          eq(session.userId, userId),
          eq(session.storeId, ctx.storeId),
          isNull(session.revokedAt),
          gt(session.expiresAt, sql`now()`),
        ),
      )
      .returning({ idHash: session.idHash, family: session.family, expiresAt: session.expiresAt });
    if (!old) throw unavailable();
    const token = await createSession(userId, input.storeId, { tx: ctx.tx, expiresAt: old.expiresAt, family: old.family ?? old.idHash });
    await ctx.tx.update(users).set({ lastStoreId: input.storeId }).where(eq(users.id, userId));
    return { token, storeId: input.storeId, role: member.role as Role };
  },
});
