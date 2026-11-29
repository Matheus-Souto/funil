// Gerir a equipe (spec "Equipe e convites", seções 4.1, 4.2, 7 e 8): trocar papel, remover, sair da loja, as lojas da
// conta e a corrida entre criar token MCP e deixar de ser dono.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { ActionError, runAction, type Actor } from "@/lib/actions/core";
import type { Role } from "@/lib/actions/permissions";
import { listTeam, revokeMemberSessions } from "@/lib/auth/account";
import { hashPassword } from "@/lib/auth/password";
import { createSession, deleteSession, lookupSession } from "@/lib/auth/session";
import { sha256 } from "@/lib/crypto";
import { approvalRequest, auditLog, mcpToken, membership, session, store, teamInvite, users } from "@/lib/db/schema";
import { createMcpToken, revokeMcpToken } from "@/lib/mcp/tokens";
import { accountStores, changeRole, leaveStore, removeMember, switchStore } from "@/lib/team/members";
import { createTestDb, seedStore, type TestDb } from "./db";

let t: TestDb;
/** Senha de todo usuário do teste (promover a Dono ou Administrador pede a senha de quem promove). */
const PASSWORD = "senha-do-teste-123";
let passwordHash = "";
beforeAll(async () => {
  t = await createTestDb();
  passwordHash = await hashPassword(PASSWORD);
});
afterAll(async () => {
  await t.drop();
});

type MemberRole = "owner" | "admin" | "support" | "traffic";
type UserActor = Extract<Actor, { kind: "user" }>;
let n = 0;

async function seedUser(storeId: string, role: MemberRole) {
  const [u] = await t.ownerDb
    .insert(users)
    .values({ email: `membro${++n}-${randomUUID().slice(0, 6)}@example.com`, name: `Pessoa ${n}`, passwordHash })
    .returning({ id: users.id });
  await t.ownerDb.insert(membership).values({ userId: u!.id, storeId, role });
  return { userId: u!.id, actor: { kind: "user", userId: u!.id, role } as UserActor };
}

const panel = (storeId: string, actor: Actor) => ({ storeId, actor, origin: "panel" as const });

const code = async (p: Promise<unknown>): Promise<string> => {
  const e = await p.then(() => null, (x: unknown) => x);
  if (e === null) return "ok";
  if (!(e instanceof ActionError)) throw e;
  return e.code;
};
const failure = async (p: Promise<unknown>): Promise<ActionError> => {
  const e = await p.then(() => null, (x: unknown) => x);
  if (!(e instanceof ActionError)) throw new Error(`esperava um ActionError, veio ${String(e)}`);
  return e;
};

const roleOf = async (storeId: string, userId: string) =>
  (await t.ownerDb.select({ role: membership.role }).from(membership).where(and(eq(membership.storeId, storeId), eq(membership.userId, userId))))[0]?.role ?? null;
const owners = async (storeId: string) =>
  (await t.ownerDb.select().from(membership).where(and(eq(membership.storeId, storeId), eq(membership.role, "owner")))).length;
const sessionsOf = (userId: string) => t.ownerDb.select().from(session).where(eq(session.userId, userId));

async function tokenOf(storeId: string, createdBy: string, role: Role = "owner") {
  const [row] = await t.ownerDb
    .insert(mcpToken)
    .values({ storeId, name: "agente", role, tokenHash: sha256(randomUUID()), last4: "abcd", createdBy })
    .returning({ id: mcpToken.id });
  return row!.id;
}
async function pendingOf(storeId: string, tokenId: string) {
  const [row] = await t.ownerDb
    .insert(approvalRequest)
    .values({ storeId, tokenId, action: "products.update", inputSealed: "selado", inputSha256: sha256(randomUUID()), summary: {}, expiresAt: new Date(Date.now() + 3_600_000) })
    .returning({ id: approvalRequest.id });
  return row!.id;
}
/** Sessões do banco de teste esperando um lock do tipo dado (`advisory`, `transactionid`...). */
async function lockWaiters(locktype: string): Promise<number> {
  const rows = await t.ownerDb.execute(
    sql`select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid where l.locktype = ${locktype} and not l.granted and a.datname = current_database()`,
  );
  return rows.length;
}
async function waitUntil(cond: () => Promise<boolean>): Promise<void> {
  while (!(await cond())) await new Promise<void>((r) => setImmediate(r));
}
const waitForLockWaiter = (locktype: string) => waitUntil(async () => (await lockWaiters(locktype)) > 0);

/** Convite `pending` gravado direto no banco, mandado por `invitedBy` (sem passar pelo envio do e-mail). */
async function inviteFrom(storeId: string, invitedBy: string) {
  const email = `convidado${++n}-${randomUUID().slice(0, 6)}@example.com`;
  const [row] = await t.ownerDb
    .insert(teamInvite)
    .values({ storeId, email, emailHash: sha256(email), role: "support", tokenHash: sha256(randomUUID()), invitedBy, expiresAt: new Date(Date.now() + 86_400_000) })
    .returning({ id: teamInvite.id });
  return row!.id;
}
const inviteRow = async (id: string) => (await t.ownerDb.select().from(teamInvite).where(eq(teamInvite.id, id)))[0]!;
/** Revogado pelo afastamento de quem convidou: `revoked`, sem e-mail e com `ended_at`. */
const expectRevoked = async (id: string) => {
  const row = await inviteRow(id);
  expect([row.status, row.email, row.endedAt === null]).toEqual(["revoked", null, false]);
};
const expectPending = async (id: string) => expect((await inviteRow(id)).status).toBe("pending");

const tokenRow = async (id: string) => (await t.ownerDb.select().from(mcpToken).where(eq(mcpToken.id, id)))[0]!;
const requestRow = async (id: string) => (await t.ownerDb.select().from(approvalRequest).where(eq(approvalRequest.id, id)))[0]!;
const auditsOf = (storeId: string, action: string) =>
  t.ownerDb.select().from(auditLog).where(and(eq(auditLog.storeId, storeId), eq(auditLog.action, action)));

describe("team.changeRole", () => {
  test("dono promove admin a dono; auditoria com userId, from, to e tokensRevoked", async () => {
    const { storeId } = await seedStore();
    const owner = await seedUser(storeId, "owner");
    const admin = await seedUser(storeId, "admin");
    expect(await runAction(changeRole, panel(storeId, owner.actor), { userId: admin.userId, role: "owner", password: PASSWORD })).toEqual({
      tokensRevoked: 0,
    });
    expect(await roleOf(storeId, admin.userId)).toBe("owner");
    const [a] = await auditsOf(storeId, "team.changeRole");
    expect(a!.input).toEqual({ userId: admin.userId, from: "admin", to: "owner", result: { tokensRevoked: 0 } });
  });

  test("promover a Dono ou Administrador pede a senha de quem promove; sem ela ou errada, nada muda", async () => {
    const { storeId } = await seedStore();
    const owner = await seedUser(storeId, "owner");
    const sup = await seedUser(storeId, "support");
    const traffic = await seedUser(storeId, "traffic");
    const adm = await seedUser(storeId, "admin");
    const as = panel(storeId, owner.actor);
    for (const [who, to] of [[sup, "admin"], [traffic, "admin"], [sup, "owner"], [adm, "owner"]] as const) {
      const missing = await failure(runAction(changeRole, as, { userId: who.userId, role: to }));
      expect([to, missing.code, missing.message]).toEqual([to, "forbidden", "Digite a sua senha para dar esse papel"]);
      const wrong = await failure(runAction(changeRole, as, { userId: who.userId, role: to, password: "senha-errada-123" }));
      expect([to, wrong.code, wrong.message]).toEqual([to, "forbidden", "A sua senha não confere"]);
    }
    expect([await roleOf(storeId, sup.userId), await roleOf(storeId, traffic.userId), await roleOf(storeId, adm.userId)]).toEqual(["support", "traffic", "admin"]);
    // Sem senha não gasta tentativa; com as 4 erradas acima e mais esta, são 5 em 15 min (o balde da troca de senha).
    expect(await code(runAction(changeRole, as, { userId: sup.userId, role: "admin", password: "senha-errada-456" }))).toBe("forbidden");
    expect(await code(runAction(changeRole, as, { userId: sup.userId, role: "admin", password: PASSWORD }))).toBe("rate_limited");
  });

  test("com a senha certa promove; a senha não vai para a auditoria", async () => {
    const { storeId } = await seedStore();
    const owner = await seedUser(storeId, "owner");
    const sup = await seedUser(storeId, "support");
    await runAction(changeRole, panel(storeId, owner.actor), { userId: sup.userId, role: "admin", password: PASSWORD });
    expect(await roleOf(storeId, sup.userId)).toBe("admin");
    const [a] = await auditsOf(storeId, "team.changeRole");
    expect(a!.input).toEqual({ userId: sup.userId, from: "support", to: "admin", result: { tokensRevoked: 0 } });
    expect(JSON.stringify(a)).not.toContain(PASSWORD);
  });

  test("rebaixar e trocar entre Atendimento e Tráfego não pedem senha", async () => {
    const { storeId } = await seedStore();
    const a = await seedUser(storeId, "owner");
    await seedUser(storeId, "owner");
    const adm = await seedUser(storeId, "admin");
    const sup = await seedUser(storeId, "support");
    await runAction(changeRole, panel(storeId, a.actor), { userId: adm.userId, role: "support" });
    await runAction(changeRole, panel(storeId, a.actor), { userId: sup.userId, role: "traffic" });
    // Deixar de ser dono (para Administrador) também não.
    await runAction(changeRole, panel(storeId, a.actor), { userId: a.userId, role: "admin" });
    expect([await roleOf(storeId, adm.userId), await roleOf(storeId, sup.userId), await roleOf(storeId, a.userId)]).toEqual(["support", "traffic", "admin"]);
  });

  test("dono tenta rebaixar outro dono: forbidden, e nada muda", async () => {
    const { storeId } = await seedStore();
    const a = await seedUser(storeId, "owner");
    const b = await seedUser(storeId, "owner");
    const e = await failure(runAction(changeRole, panel(storeId, a.actor), { userId: b.userId, role: "admin" }));
    expect(e.code).toBe("forbidden");
    expect(e.message).toBe("Um dono não muda o papel de outro dono");
    expect(await roleOf(storeId, b.userId)).toBe("owner");
  });

  test("único dono se rebaixa: conflict", async () => {
    const { storeId } = await seedStore();
    const a = await seedUser(storeId, "owner");
    const e = await failure(runAction(changeRole, panel(storeId, a.actor), { userId: a.userId, role: "admin" }));
    expect(e.code).toBe("conflict");
    expect(e.message).toBe("A loja precisa de pelo menos um dono");
    expect(await roleOf(storeId, a.userId)).toBe("owner");
  });

  test("dois donos se rebaixam em paralelo: um passa, o outro dá conflict e sobra um dono", async () => {
    const { storeId } = await seedStore();
    const a = await seedUser(storeId, "owner");
    const b = await seedUser(storeId, "owner");
    const codes = await Promise.all([
      code(runAction(changeRole, panel(storeId, a.actor), { userId: a.userId, role: "admin" })),
      code(runAction(changeRole, panel(storeId, b.actor), { userId: b.userId, role: "support" })),
    ]);
    expect(codes.sort()).toEqual(["conflict", "ok"]);
    expect(await owners(storeId)).toBe(1);
  });

  test("rebaixar a si mesmo com outro dono restando revoga os tokens que criou e cancela os pedidos pendentes deles", async () => {
    const { storeId } = await seedStore();
    const other = await seedStore("Outra");
    const a = await seedUser(storeId, "owner");
    const b = await seedUser(storeId, "owner");
    await t.ownerDb.insert(membership).values({ userId: a.userId, storeId: other.storeId, role: "owner" });
    const mine1 = await tokenOf(storeId, a.userId);
    const mine2 = await tokenOf(storeId, a.userId, "reader");
    const theirs = await tokenOf(storeId, b.userId);
    const elsewhere = await tokenOf(other.storeId, a.userId);
    const req = await pendingOf(storeId, mine1);

    expect(await runAction(changeRole, panel(storeId, a.actor), { userId: a.userId, role: "admin" })).toEqual({ tokensRevoked: 2 });
    expect(await roleOf(storeId, a.userId)).toBe("admin");
    expect((await tokenRow(mine1)).revokedAt).not.toBeNull();
    expect((await tokenRow(mine2)).revokedAt).not.toBeNull();
    expect((await tokenRow(theirs)).revokedAt).toBeNull();
    expect((await tokenRow(elsewhere)).revokedAt).toBeNull();
    expect(await requestRow(req)).toMatchObject({ status: "canceled", inputSealed: null });
  });

  test("dono que se rebaixa tem os convites pendentes que mandou revogados; os dos outros e de outra loja seguem", async () => {
    const { storeId } = await seedStore();
    const other = await seedStore("Outra");
    const a = await seedUser(storeId, "owner");
    const b = await seedUser(storeId, "owner");
    await t.ownerDb.insert(membership).values({ userId: a.userId, storeId: other.storeId, role: "owner" });
    const mine = await inviteFrom(storeId, a.userId);
    const theirs = await inviteFrom(storeId, b.userId);
    const elsewhere = await inviteFrom(other.storeId, a.userId);
    await runAction(changeRole, panel(storeId, a.actor), { userId: a.userId, role: "admin" });
    await expectRevoked(mine);
    await expectPending(theirs);
    await expectPending(elsewhere);
  });

  test("promover alguém não revoga os convites que essa pessoa mandou", async () => {
    const { storeId } = await seedStore();
    const owner = await seedUser(storeId, "owner");
    const adm = await seedUser(storeId, "admin");
    const inv = await inviteFrom(storeId, adm.userId);
    await runAction(changeRole, panel(storeId, owner.actor), { userId: adm.userId, role: "owner", password: PASSWORD });
    await expectPending(inv);
  });

  test("trocar papel não apaga a sessão, e lookupSession devolve o papel novo", async () => {
    const { storeId } = await seedStore();
    const owner = await seedUser(storeId, "owner");
    const sup = await seedUser(storeId, "support");
    const cookie = await createSession(sup.userId, storeId);
    await runAction(changeRole, panel(storeId, owner.actor), { userId: sup.userId, role: "traffic" });
    expect(await sessionsOf(sup.userId)).toHaveLength(1);
    expect((await lookupSession(cookie))?.actor).toEqual({ kind: "user", userId: sup.userId, role: "traffic" });
  });

  test("membro de outra loja: not_found; papel fora da lista (reader): invalid_input", async () => {
    const { storeId } = await seedStore();
    const other = await seedStore("Outra");
    const owner = await seedUser(storeId, "owner");
    const stranger = await seedUser(other.storeId, "support");
    expect(await code(runAction(changeRole, panel(storeId, owner.actor), { userId: stranger.userId, role: "admin" }))).toBe("not_found");
    const sup = await seedUser(storeId, "support");
    expect(await code(runAction(changeRole, panel(storeId, owner.actor), { userId: sup.userId, role: "reader" }))).toBe("invalid_input");
  });

  test("ator com papel antigo (já rebaixado) não gere mais a equipe: forbidden", async () => {
    const { storeId } = await seedStore();
    const a = await seedUser(storeId, "owner");
    const b = await seedUser(storeId, "owner");
    const sup = await seedUser(storeId, "support");
    await runAction(changeRole, panel(storeId, a.actor), { userId: a.userId, role: "admin" });
    // `a.actor` ainda diz `owner` (sessão lida antes do rebaixamento).
    expect(await code(runAction(changeRole, panel(storeId, a.actor), { userId: sup.userId, role: "admin" }))).toBe("forbidden");
    expect(await code(runAction(removeMember, panel(storeId, a.actor), { userId: sup.userId }))).toBe("forbidden");
    expect(await roleOf(storeId, sup.userId)).toBe("support");
    expect(await roleOf(storeId, b.userId)).toBe("owner");
  });
});

describe("team.remove", () => {
  test("dono tenta remover outro dono: forbidden; remover a si mesmo: conflict", async () => {
    const { storeId } = await seedStore();
    const a = await seedUser(storeId, "owner");
    const b = await seedUser(storeId, "owner");
    expect(await code(runAction(removeMember, panel(storeId, a.actor), { userId: b.userId }))).toBe("forbidden");
    const e = await failure(runAction(removeMember, panel(storeId, a.actor), { userId: a.userId }));
    expect(e.code).toBe("conflict");
    expect(e.message).toBe("Use Sair da loja");
    expect(await owners(storeId)).toBe(2);
  });

  test("apaga o vínculo e só as sessões desta loja; a sessão removida não abre mais", async () => {
    const { storeId } = await seedStore();
    const other = await seedStore("Outra");
    const owner = await seedUser(storeId, "owner");
    const adm = await seedUser(storeId, "admin");
    await t.ownerDb.insert(membership).values({ userId: adm.userId, storeId: other.storeId, role: "support" });
    const here1 = await createSession(adm.userId, storeId);
    await createSession(adm.userId, storeId);
    const there = await createSession(adm.userId, other.storeId);

    expect(await runAction(removeMember, panel(storeId, owner.actor), { userId: adm.userId })).toEqual({ sessionsEnded: 2, tokensRevoked: 0 });
    expect(await roleOf(storeId, adm.userId)).toBeNull();
    expect(await roleOf(other.storeId, adm.userId)).toBe("support");
    expect(await lookupSession(here1)).toBeNull();
    expect((await lookupSession(there))?.storeId).toBe(other.storeId);
    expect(await sessionsOf(adm.userId)).toHaveLength(1);
    const [a] = await auditsOf(storeId, "team.remove");
    expect(a!.input).toEqual({ userId: adm.userId, role: "admin", result: { sessionsEnded: 2, tokensRevoked: 0 } });
  });

  test("revoga os tokens que a pessoa criou nesta loja", async () => {
    const { storeId } = await seedStore();
    const owner = await seedUser(storeId, "owner");
    const adm = await seedUser(storeId, "admin");
    // Token que sobrou de quando a pessoa era dona.
    const tok = await tokenOf(storeId, adm.userId);
    expect(await runAction(removeMember, panel(storeId, owner.actor), { userId: adm.userId })).toEqual({ sessionsEnded: 0, tokensRevoked: 1 });
    expect((await tokenRow(tok)).revokedAt).not.toBeNull();
  });

  test("revoga os convites pendentes que a pessoa mandou nesta loja; os do dono seguem", async () => {
    const { storeId } = await seedStore();
    const owner = await seedUser(storeId, "owner");
    const adm = await seedUser(storeId, "admin");
    // Convite que sobrou de quando a pessoa era dona.
    const hers = await inviteFrom(storeId, adm.userId);
    const ownerInvite = await inviteFrom(storeId, owner.userId);
    await runAction(removeMember, panel(storeId, owner.actor), { userId: adm.userId });
    await expectRevoked(hers);
    await expectPending(ownerInvite);
  });
});

describe("team.leave", () => {
  test("suporte sai: vínculo e sessões desta loja apagados, a outra loja continua", async () => {
    const { storeId } = await seedStore();
    const other = await seedStore("Outra");
    await seedUser(storeId, "owner");
    const sup = await seedUser(storeId, "support");
    await t.ownerDb.insert(membership).values({ userId: sup.userId, storeId: other.storeId, role: "admin" });
    const here = await createSession(sup.userId, storeId);
    const there = await createSession(sup.userId, other.storeId);

    expect(await runAction(leaveStore, panel(storeId, sup.actor), {})).toEqual({ sessionsEnded: 1, tokensRevoked: 0 });
    expect(await roleOf(storeId, sup.userId)).toBeNull();
    expect(await lookupSession(here)).toBeNull();
    expect((await lookupSession(there))?.storeId).toBe(other.storeId);
    const [a] = await auditsOf(storeId, "team.leave");
    expect(a!.input).toEqual({ userId: sup.userId, role: "support", result: { sessionsEnded: 1, tokensRevoked: 0 } });
  });

  test("único dono não sai: conflict", async () => {
    const { storeId } = await seedStore();
    const a = await seedUser(storeId, "owner");
    const e = await failure(runAction(leaveStore, panel(storeId, a.actor), {}));
    expect(e.code).toBe("conflict");
    expect(e.message).toBe("A loja precisa de pelo menos um dono");
    expect(await roleOf(storeId, a.userId)).toBe("owner");
  });

  test("dono sai com outro dono restando e os tokens que criou são revogados", async () => {
    const { storeId } = await seedStore();
    const a = await seedUser(storeId, "owner");
    await seedUser(storeId, "owner");
    const tok = await tokenOf(storeId, a.userId);
    expect(await runAction(leaveStore, panel(storeId, a.actor), {})).toEqual({ sessionsEnded: 0, tokensRevoked: 1 });
    expect((await tokenRow(tok)).revokedAt).not.toBeNull();
    expect(await owners(storeId)).toBe(1);
  });

  test("dono sai e os convites pendentes que mandou são revogados; os do outro dono seguem", async () => {
    const { storeId } = await seedStore();
    const a = await seedUser(storeId, "owner");
    const b = await seedUser(storeId, "owner");
    const mine = await inviteFrom(storeId, a.userId);
    const theirs = await inviteFrom(storeId, b.userId);
    await runAction(leaveStore, panel(storeId, a.actor), {});
    await expectRevoked(mine);
    await expectPending(theirs);
  });
});

describe("account.stores", () => {
  const multi = { env: { MODE: "multi" as const, PLATFORM_DOMAIN: "lojas.example.com", BASE_URL: "https://base.example.com" } };
  const single = { env: { MODE: "single" as const, PLATFORM_DOMAIN: undefined, BASE_URL: "https://base.example.com/" } };

  test("MODE=multi: só as lojas com vínculo, com a atual marcada", async () => {
    const a = await seedStore("Loja A");
    const b = await seedStore("Loja B");
    const c = await seedStore("Loja Sem Vínculo");
    await t.ownerDb.update(store).set({ domain: "loja-b.example.com" }).where(eq(store.id, b.storeId));
    const me = await seedUser(a.storeId, "support");
    await t.ownerDb.insert(membership).values({ userId: me.userId, storeId: b.storeId, role: "owner" });
    await seedUser(c.storeId, "owner");

    const out = await runAction(accountStores, { ...panel(a.storeId, me.actor), server: multi }, {});
    expect(out).toEqual([
      { storeId: a.storeId, name: "Loja A", current: true, canLeave: true },
      // Única dona da Loja B: não pode sair.
      { storeId: b.storeId, name: "Loja B", current: false, canLeave: false },
    ]);
    expect(JSON.stringify(out)).not.toContain(c.storeId);
    expect(await auditsOf(a.storeId, "account.stores")).toHaveLength(0);
  });

  test("MODE=single: só a loja atual", async () => {
    const a = await seedStore("Única");
    const b = await seedStore("Outra");
    const me = await seedUser(a.storeId, "traffic");
    await t.ownerDb.insert(membership).values({ userId: me.userId, storeId: b.storeId, role: "owner" });
    expect(await runAction(accountStores, { ...panel(a.storeId, me.actor), server: single }, {})).toEqual([
      { storeId: a.storeId, name: "Única", current: true, canLeave: true },
    ]);
  });

  test("canLeave: a única dona não sai; com outro dono, sai", async () => {
    const { storeId } = await seedStore();
    const a = await seedUser(storeId, "owner");
    const leave = async () => (await runAction(accountStores, { ...panel(storeId, a.actor), server: single }, {}))[0]!.canLeave;
    expect(await leave()).toBe(false);
    await seedUser(storeId, "owner");
    expect(await leave()).toBe(true);
  });
});

describe("account.switchStore (Suas lojas, MODE=multi)", () => {
  const PANEL = "app.plataforma.com";
  const multi = { MODE: "multi" as const, BASE_URL: `https://${PANEL}` };
  type SwitchEnv = { MODE: "single" | "multi"; BASE_URL: string };
  /** Pessoa com vínculo nas lojas dadas (papel por loja) e uma sessão aberta na primeira. */
  async function personIn(stores: Array<[string, MemberRole]>) {
    const me = await seedUser(stores[0]![0], stores[0]![1]);
    for (const [storeId, role] of stores.slice(1)) await t.ownerDb.insert(membership).values({ userId: me.userId, storeId, role });
    const token = await createSession(me.userId, stores[0]![0]);
    return { ...me, token };
  }
  const switchTo = (from: string, actor: Actor, sessionToken: string, storeId: string, opts: { host?: string; env?: SwitchEnv } = {}) =>
    runAction(switchStore, { ...panel(from, actor), server: { sessionToken, host: opts.host ?? PANEL, env: opts.env ?? multi } }, { storeId });
  const lastStoreOf = async (userId: string) => (await t.ownerDb.select({ v: users.lastStoreId }).from(users).where(eq(users.id, userId)))[0]!.v;
  const sessionsIn = async (userId: string, storeId: string) => (await sessionsOf(userId)).filter((x) => x.storeId === storeId);
  async function twoStores(roleB: MemberRole = "support") {
    const a = await seedStore("Loja A");
    const b = await seedStore("Loja B");
    const me = await personIn([
      [a.storeId, "owner"],
      [b.storeId, roleB],
    ]);
    return { a: a.storeId, b: b.storeId, me };
  }

  test("loja com vínculo: sessão nova na loja escolhida, com o papel de lá; o token antigo deixa de valer", async () => {
    const { a, b, me } = await twoStores();
    const [before] = await t.ownerDb.select({ expiresAt: session.expiresAt }).from(session).where(eq(session.idHash, sha256(me.token)));

    const out = await switchTo(a, me.actor, me.token, b);
    expect(out).toMatchObject({ storeId: b, role: "support" });
    expect(out.token).not.toBe(me.token);
    expect(await lookupSession(out.token)).toMatchObject({ storeId: b, actor: { kind: "user", userId: me.userId, role: "support" } });
    // O token antigo não serve em loja nenhuma (fica revogado, guardando a família para o "Sair").
    expect(await lookupSession(me.token)).toBeNull();
    const [oldRow] = await t.ownerDb.select().from(session).where(eq(session.idHash, sha256(me.token)));
    expect(oldRow!.revokedAt).not.toBeNull();
    // A sessão nova mantém o prazo e a família da anterior (trocar não estica a sessão).
    const [newRow] = await t.ownerDb.select().from(session).where(eq(session.idHash, sha256(out.token)));
    expect(newRow!.expiresAt.getTime()).toBe(before!.expiresAt.getTime());
    expect(newRow!.family).toBe(oldRow!.family);
    expect(newRow!.revokedAt).toBeNull();
    expect(await lastStoreOf(me.userId)).toBe(b);
    // Auditoria na loja de onde a pessoa saiu: só o id da loja escolhida e o papel, nunca o token.
    const [audit] = await auditsOf(a, "account.switchStore");
    expect(audit).toMatchObject({ ok: true, input: { to: b, result: { role: "support" } } });
    expect(JSON.stringify(audit)).not.toContain(out.token);
    expect(JSON.stringify(audit)).not.toContain(me.token);
    // O token girado não gira de novo.
    expect((await failure(switchTo(a, me.actor, me.token, b))).code).toBe("forbidden");

    // De volta: a sessão nova gira de novo e o papel volta a ser o de dono.
    const back = await switchTo(b, { ...me.actor, role: "support" }, out.token, a);
    expect(await lookupSession(back.token)).toMatchObject({ storeId: a, actor: { role: "owner" } });
    expect(await lookupSession(out.token)).toBeNull();
  });

  test("loja alheia e loja inexistente: a mesma recusa, sem girar a sessão nem mudar a última loja", async () => {
    const a = await seedStore("Minha");
    const other = await seedStore("Alheia");
    await seedUser(other.storeId, "owner");
    const me = await personIn([[a.storeId, "owner"]]);
    const errs = [await failure(switchTo(a.storeId, me.actor, me.token, other.storeId)), await failure(switchTo(a.storeId, me.actor, me.token, randomUUID()))];
    expect(new Set(errs.map((e) => `${e.code}|${e.message}`)).size).toBe(1);
    expect(errs[0]!.code).toBe("forbidden");
    expect(await lookupSession(me.token)).toMatchObject({ storeId: a.storeId });
    expect(await sessionsOf(me.userId)).toHaveLength(1);
    expect(await lastStoreOf(me.userId)).toBeNull();
    // As recusas ficam na auditoria da loja atual (sem token).
    const audits = await auditsOf(a.storeId, "account.switchStore");
    expect(audits.map((x) => x.ok)).toEqual([false, false]);
  });

  test("só no host do painel: host de loja (com o cookie preso a ele) é recusado com a mesma recusa; a instalação migrada de single vale", async () => {
    const { a, b, me } = await twoStores();
    const [slugA] = await t.ownerDb.select({ slug: store.slug }).from(store).where(eq(store.id, a));
    const refusals = [];
    for (const host of [`${slugA!.slug}.plataforma.com`, "loja-a.com.br", "", "outro.example.com"]) refusals.push(await failure(switchTo(a, me.actor, me.token, b, { host })));
    expect(new Set(refusals.map((e) => `${e.code}|${e.message}`)).size).toBe(1);
    expect(await lookupSession(me.token)).toMatchObject({ storeId: a });
    expect(await sessionsOf(me.userId)).toHaveLength(1);
    // BASE_URL que também é o domínio do checkout da loja (passou de single): esse host é o do painel.
    const migrated = { MODE: "multi" as const, BASE_URL: "https://checkout.minhaloja.com" };
    const out = await switchTo(a, me.actor, me.token, b, { host: "CHECKOUT.minhaloja.com:443", env: migrated });
    expect(await lookupSession(out.token)).toMatchObject({ storeId: b });
  });

  test("vínculo removido: a troca para aquela loja é recusada", async () => {
    const { a, b, me } = await twoStores("traffic");
    await t.ownerDb.delete(membership).where(and(eq(membership.userId, me.userId), eq(membership.storeId, b)));
    expect((await failure(switchTo(a, me.actor, me.token, b))).code).toBe("forbidden");
    expect(await lookupSession(me.token)).toMatchObject({ storeId: a });
  });

  test("corrida com a remoção (remoção primeiro): a troca espera o lock da equipe da loja e é recusada; a readmissão não reativa sessão nenhuma", async () => {
    const { a, b, me } = await twoStores();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    // A remoção, como `team.remove` faz: lock da equipe da loja B, vínculo e sessões da pessoa em B apagados, commit adiado.
    const removal = t.ownerDb.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"team:" + b}))`);
      await tx.delete(membership).where(and(eq(membership.userId, me.userId), eq(membership.storeId, b)));
      await tx.delete(session).where(and(eq(session.userId, me.userId), eq(session.storeId, b)));
      locked();
      await held;
    });
    await isLocked;
    const sw = code(switchTo(a, me.actor, me.token, b));
    // A troca está parada no lock da equipe de B (sem ele, leria o vínculo ainda visível e criaria a sessão em B).
    await waitForLockWaiter("advisory");
    release();
    await removal;
    expect(await sw).toBe("forbidden");
    expect(await sessionsIn(me.userId, b)).toEqual([]);
    expect(await lookupSession(me.token)).toMatchObject({ storeId: a });
    // Readmitida em B: nenhuma sessão de B volta a valer; precisa de uma sessão nova (troca ou login).
    await t.ownerDb.insert(membership).values({ userId: me.userId, storeId: b, role: "support" });
    expect(await sessionsIn(me.userId, b)).toEqual([]);
    const again = await switchTo(a, me.actor, me.token, b);
    expect(await lookupSession(again.token)).toMatchObject({ storeId: b });
  });

  test("corrida com a remoção (troca primeiro): a remoção espera a troca e apaga também a sessão nova", async () => {
    const { a, b, me } = await twoStores();
    const owner = await seedUser(b, "owner");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    // Segura a linha da sessão de quem troca: a troca pega o lock da equipe de B e para no UPDATE da sessão.
    const holder = t.ownerDb.transaction(async (tx) => {
      await tx.execute(sql`select 1 from session where id_hash = ${sha256(me.token)} for update`);
      locked();
      await held;
    });
    await isLocked;
    const sw = switchTo(a, me.actor, me.token, b);
    await waitForLockWaiter("transactionid");
    // A remoção chega com a troca já dentro do lock da equipe de B: espera.
    let removed = false;
    const removal = runAction(removeMember, panel(b, owner.actor), { userId: me.userId }).finally(() => (removed = true));
    await waitUntil(async () => removed || (await lockWaiters("advisory")) > 0);
    expect(removed).toBe(false);
    release();
    await holder;
    const out = await sw;
    await removal;
    expect(await lookupSession(out.token)).toBeNull();
    expect((await sessionsIn(me.userId, b)).filter((x) => x.revokedAt === null)).toEqual([]);
    // Readmitida: a sessão criada pela troca não volta a valer (foi apagada pela remoção).
    await t.ownerDb.insert(membership).values({ userId: me.userId, storeId: b, role: "support" });
    expect(await lookupSession(out.token)).toBeNull();
  });

  test("Sair depois da troca, com o cookie antigo: apaga também a sessão sucessora (família)", async () => {
    const { a, b, me } = await twoStores();
    const out = await switchTo(a, me.actor, me.token, b);
    const other = await createSession(me.userId, a); // outro aparelho: outra família, continua
    await deleteSession(me.token);
    expect(await lookupSession(out.token)).toBeNull();
    expect(await t.ownerDb.select().from(session).where(eq(session.idHash, sha256(me.token)))).toEqual([]);
    expect(await lookupSession(other)).toMatchObject({ storeId: a });
  });

  test("Sair e trocar ao mesmo tempo, as duas ordens: a sucessora nunca sobra", async () => {
    // Troca primeiro (segura a linha do token até o commit); o "Sair" com o cookie antigo espera e apaga a família.
    {
      const { a, b, me } = await twoStores();
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      let locked!: () => void;
      const isLocked = new Promise<void>((r) => (locked = r));
      // Atrasa o commit da troca: ela pega o lock da equipe de B, gira a sessão e só termina depois deste lock.
      const blocker = t.ownerDb.transaction(async (tx) => {
        await tx.execute(sql`select 1 from users where id = ${me.userId} for update`);
        locked();
        await held;
      });
      await isLocked;
      const sw = switchTo(a, me.actor, me.token, b);
      await waitForLockWaiter("transactionid");
      let loggedOut = false;
      const logout = deleteSession(me.token).finally(() => (loggedOut = true));
      await waitUntil(async () => loggedOut || (await lockWaiters("transactionid")) > 1);
      expect(loggedOut).toBe(false);
      release();
      await blocker;
      const out = await sw;
      await logout;
      expect(await lookupSession(out.token)).toBeNull();
      expect(await sessionsOf(me.userId)).toEqual([]);
    }
    // "Sair" primeiro (apaga a família e faz commit): a troca com o mesmo token não acha a sessão e não cria sucessora.
    {
      const { a, b, me } = await twoStores();
      await deleteSession(me.token);
      expect((await failure(switchTo(a, me.actor, me.token, b))).code).toBe("forbidden");
      expect(await sessionsOf(me.userId)).toEqual([]);
    }
  });

  test("só gira a sessão deste navegador: token de outra pessoa, de outra loja ou vazio é recusado", async () => {
    const a = await seedStore();
    const b = await seedStore();
    const me = await personIn([
      [a.storeId, "owner"],
      [b.storeId, "owner"],
    ]);
    const someone = await personIn([[a.storeId, "admin"]]);
    const mineInB = await createSession(me.userId, b.storeId);
    for (const token of [someone.token, mineInB, ""]) {
      expect((await failure(switchTo(a.storeId, me.actor, token, b.storeId))).code).toBe("forbidden");
    }
    expect(await lookupSession(someone.token)).not.toBeNull();
    expect(await lookupSession(mineInB)).not.toBeNull();
    expect(await lookupSession(me.token)).not.toBeNull();
  });

  test("MODE=single: recusada (nada muda no modo de uma loja)", async () => {
    const { a, b, me } = await twoStores("owner");
    expect((await failure(switchTo(a, me.actor, me.token, b, { env: { MODE: "single", BASE_URL: `https://${PANEL}` } }))).code).toBe("forbidden");
    expect(await lookupSession(me.token)).toMatchObject({ storeId: a });
  });

  test("token MCP nunca troca de loja (account.self fica fora do MCP), nem com o papel de dono", async () => {
    const { a, b, me } = await twoStores("owner");
    const tokenActor: Actor = { kind: "token", tokenId: randomUUID(), role: "owner" };
    expect(await code(runAction(switchStore, { storeId: a, actor: tokenActor, origin: "mcp", server: { sessionToken: me.token, host: PANEL, env: multi } }, { storeId: b }))).toBe("forbidden");
    expect(await lookupSession(me.token)).not.toBeNull();
  });

  test("Equipe: sessão girada não conta como ativa nem como encerrada", async () => {
    const a = (await seedStore()).storeId;
    const b = (await seedStore()).storeId;
    const me = await personIn([
      [a, "support"],
      [b, "support"],
    ]);
    const owner = await seedUser(a, "owner");
    await switchTo(a, me.actor, me.token, b);
    const team = await runAction(listTeam, panel(a, owner.actor), {});
    expect(team.members.find((x) => x.userId === me.userId)).toMatchObject({ activeSessions: 0 });
    expect(await runAction(revokeMemberSessions, panel(a, owner.actor), { userId: me.userId })).toEqual({ revoked: 0 });
  });
});

describe("team.list", () => {
  test("cada membro traz quantos tokens ativos criou nesta loja", async () => {
    const { storeId } = await seedStore();
    const other = await seedStore("Outra");
    const owner = await seedUser(storeId, "owner");
    const adm = await seedUser(storeId, "admin");
    await tokenOf(storeId, owner.userId);
    await tokenOf(storeId, owner.userId, "reader");
    const revoked = await tokenOf(storeId, owner.userId);
    await t.ownerDb.update(mcpToken).set({ revokedAt: new Date() }).where(eq(mcpToken.id, revoked));
    await tokenOf(other.storeId, owner.userId);
    const { members } = await runAction(listTeam, panel(storeId, owner.actor), {});
    const by = new Map(members.map((m) => [m.userId, m.tokensCreated]));
    expect(by.get(owner.userId)).toBe(2);
    expect(by.get(adm.userId)).toBe(0);
  });
});

describe("mcpTokens.create x deixar de ser dono", () => {
  test("dono rebaixado (com outro dono restando): criar token com o ator antigo dá forbidden", async () => {
    const { storeId } = await seedStore();
    const a = await seedUser(storeId, "owner");
    await seedUser(storeId, "owner");
    await runAction(changeRole, panel(storeId, a.actor), { userId: a.userId, role: "admin" });
    expect(await code(runAction(createMcpToken, panel(storeId, a.actor), { name: "tardio", role: "owner" }))).toBe("forbidden");
    expect(await t.ownerDb.select().from(mcpToken).where(eq(mcpToken.storeId, storeId))).toHaveLength(0);
  });

  test("em paralelo: o dono se rebaixa enquanto cria um token com o mesmo ator; não sobra token ativo dele", async () => {
    const { storeId } = await seedStore();
    const a = await seedUser(storeId, "owner");
    await seedUser(storeId, "owner");
    // Ordem forçada da pior corrida: a criação lê o papel (ainda dono) e para no insert, porque a FK de `created_by`
    // precisa de `for key share` na linha do usuário, travada aqui com `for update`. O rebaixamento corre nesse meio
    // tempo. Com o lock da equipe na criação, o rebaixamento espera o token nascer e o revoga; sem ele, o rebaixamento
    // termina antes e o token nasce depois, ativo.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = t.ownerDb.transaction(async (tx) => {
      await tx.execute(sql`select 1 from users where id = ${a.userId} for update`);
      locked();
      await held;
    });
    await isLocked;
    const create = code(runAction(createMcpToken, panel(storeId, a.actor), { name: "corrida", role: "owner" }));
    await waitForLockWaiter("transactionid");
    let demoteDone = false;
    const demote = code(runAction(changeRole, panel(storeId, a.actor), { userId: a.userId, role: "admin" })).finally(() => (demoteDone = true));
    // Espera o rebaixamento terminar (sem o lock na criação) ou parar no lock da equipe (com ele).
    await waitUntil(async () => demoteDone || (await lockWaiters("advisory")) > 0);
    release();
    await holder;
    expect(await demote).toBe("ok");
    expect(["ok", "forbidden"]).toContain(await create);
    const active = await t.ownerDb
      .select()
      .from(mcpToken)
      .where(and(eq(mcpToken.storeId, storeId), eq(mcpToken.createdBy, a.userId), isNull(mcpToken.revokedAt)));
    expect(active).toHaveLength(0);
  });

  test("quem saiu da loja também não cria token", async () => {
    const { storeId } = await seedStore();
    const a = await seedUser(storeId, "owner");
    await seedUser(storeId, "owner");
    await runAction(leaveStore, panel(storeId, a.actor), {});
    expect(await code(runAction(createMcpToken, panel(storeId, a.actor), { name: "tardio", role: "reader" }))).toBe("forbidden");
  });
});

describe("papel relido sob o lock nas outras mutações de equipe", () => {
  test("dono já rebaixado: forbidden em team.revokeSessions e mcpTokens.revoke", async () => {
    const { storeId } = await seedStore();
    const a = await seedUser(storeId, "owner");
    const b = await seedUser(storeId, "owner");
    const sup = await seedUser(storeId, "support");
    await createSession(sup.userId, storeId);
    const tok = await tokenOf(storeId, b.userId);
    await runAction(changeRole, panel(storeId, a.actor), { userId: a.userId, role: "admin" });
    expect(await code(runAction(revokeMemberSessions, panel(storeId, a.actor), { userId: sup.userId }))).toBe("forbidden");
    expect(await code(runAction(revokeMcpToken, panel(storeId, a.actor), { id: tok }))).toBe("forbidden");
    expect(await sessionsOf(sup.userId)).toHaveLength(1);
    expect((await tokenRow(tok)).revokedAt).toBeNull();
  });
});

describe("pelo MCP", () => {
  test("ator token, qualquer papel: todas forbidden", async () => {
    const { storeId } = await seedStore();
    const sup = await seedUser(storeId, "support");
    const roles: Role[] = ["owner", "admin", "support", "traffic", "reader"];
    for (const role of roles) {
      const call = { storeId, actor: { kind: "token", tokenId: randomUUID(), role } as Actor, origin: "mcp" as const };
      expect([role, await code(runAction(changeRole, call, { userId: sup.userId, role: "admin" }))]).toEqual([role, "forbidden"]);
      expect([role, await code(runAction(removeMember, call, { userId: sup.userId }))]).toEqual([role, "forbidden"]);
      expect([role, await code(runAction(leaveStore, call, {}))]).toEqual([role, "forbidden"]);
      expect([role, await code(runAction(accountStores, call, {}))]).toEqual([role, "forbidden"]);
    }
    expect(await roleOf(storeId, sup.userId)).toBe("support");
  });
});
