// Cobrança de apps, fase 2 (docs/superpowers/specs/2026-12-01-apps-recorrencia-quantidade-embutido-design.md):
// preço por faixa, `quantidade` e `embutido` no `POST /pagamentos`, oferta par (Mensal/Anual), renovação automática no
// cartão (assinatura CREDIT_CARD criada pelo `card`) e no Pix (assinatura PIX criada depois do 1º pagamento), ciclos
// pelo webhook do Asaas (um pedido por cobrança, idempotente), atraso, cancelamento pela API e os avisos ao app.
// Asaas e app falsos, relógio dos avisos injetado; nenhuma espera real.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import fc from "fast-check";
import { and, asc, eq, sql } from "drizzle-orm";
import { ActionError, runAction, type Actor } from "@/lib/actions/core";
import { addCycle } from "@/lib/apps/cycle";
import { quantityTotal, totalFor, unitFor, type PriceTier } from "@/lib/apps/pricing";
import { createPayment, checkoutAppSession, EMBED_RETURN_MESSAGE, QUANTITY_FORBIDDEN_MESSAGE, QUANTITY_REQUIRED_MESSAGE } from "@/lib/apps/sessions";
import { checkoutEmbedAncestors } from "@/lib/apps/embed";
import { DOWNGRADE_PRICE_MESSAGE, apiCancelSubscription, apiChangeSubscription, listSubscriptions, panelCancelSubscription } from "@/lib/apps/subscriptions";
import { setAppWebhookForTests } from "@/lib/apps/webhook";
import { BILLING_LOCKED_MESSAGE, createOffer, setOfferAppBilling } from "@/lib/catalog/offers";
import { RENEW_UNAVAILABLE_MESSAGE, checkoutStart, startCheckout } from "@/lib/checkout";
import { withStore } from "@/lib/db/client";
import { appSubscription, appWebhookDelivery, job, mcpToken, orders, payment, store } from "@/lib/db/schema";
import { saveSmtp, setMailTransportForTests, type SentMail } from "@/lib/delivery/mailer";
import { runDueJobs } from "@/lib/jobs";
import { getHandlers } from "@/lib/jobs/handlers";
import { payWithCard } from "@/lib/payments/asaas/card";
import { setAsaasFetchForTests } from "@/lib/payments/asaas/client";
import { saveAsaas } from "@/lib/payments/asaas/pix";
import { handleAsaasWebhook } from "@/lib/payments/asaas/webhook";
import { verifyCardTicket } from "@/lib/payments/card-ticket";
import { POST as cancelRoute } from "@/app/api/integracao/v1/assinaturas/cancelar/route";
import { mintMcpToken } from "@/lib/mcp/tokens";
import { connectAppWebhook, startFakeApp, type FakeApp } from "./apps-helpers";
import { createTestDb, seedStore, type TestDb } from "./db";
import { createFakeAsaas } from "./fakes/asaas";

let t: TestDb;
let app: FakeApp;
let outbox: SentMail[] = [];
const clock = { now: new Date(Date.now() + 5_000) };
const TICKET_KEY = "chave-dos-bilhetes-de-teste-0123456789abcdef";

beforeAll(async () => {
  t = await createTestDb();
  app = await startFakeApp();
  setAppWebhookForTests({ allowLoopback: true, now: () => clock.now });
  setMailTransportForTests(() => ({
    async verify() {
      return true;
    },
    async sendMail(m) {
      outbox.push(m);
      return {};
    },
    close() {},
  }));
});
afterAll(async () => {
  setAppWebhookForTests();
  setAsaasFetchForTests();
  setMailTransportForTests();
  await app.close();
  await t.drop();
});
afterEach(() => {
  outbox = [];
});

const owner: Actor = { kind: "user", userId: randomUUID(), role: "owner" };
const panel = (storeId: string) => ({ storeId, actor: owner, origin: "panel" as const });
const api = (storeId: string) => ({ storeId, actor: { kind: "token", tokenId: randomUUID(), role: "integration" } as Actor, origin: "api" as const });
const pub = (storeId: string) => ({ storeId, actor: { kind: "public" } as const, origin: "public" as const });
const CPF = "52998224725";
const TIERS: PriceTier[] = [
  { min: 1, unitCents: 590 },
  { min: 25, unitCents: 548 },
  { min: 50, unitCents: 494 },
];
let ipSeq = 0;
const nextIp = () => `203.0.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`;
let pathSeq = 0;

/** Loja de app: Asaas e e-mail falsos, webhook do app, Hosts de retorno, planos mensal/anual (par) e créditos. */
async function seedShop() {
  const fake = createFakeAsaas();
  setAsaasFetchForTests(fake.fetch);
  const { storeId } = await seedStore("App Jurídico");
  await t.ownerDb.update(store).set({ domain: `${randomUUID().slice(0, 8)}.checkout.exemplo.com.br` }).where(eq(store.id, storeId));
  const saved = await runAction(saveAsaas, panel(storeId), { env: "sandbox", apiKey: fake.apiKey });
  await runAction(saveSmtp, panel(storeId), { host: "smtp.exemplo.com", port: 587, secure: false, user: "loja@exemplo.com", password: "senha-smtp", from: "contato@loja.com" });
  const path = `/avisos/${++pathSeq}`;
  await connectAppWebhook(storeId, `${app.base}${path}`, "segredo-do-webhook-de-teste-0123456789");
  await withStore(storeId, (tx) =>
    tx.execute(sql`update integration set config = config || '{"returnHosts":["app.exemplo.com.br"]}'::jsonb where kind = 'app_webhook'`),
  );
  const mk = (slug: string, appCode: string, priceCents: number) =>
    runAction(createOffer, panel(storeId), { slug, name: `Plano ${slug}`, delivery: "app", appCode, productIds: [], priceCents, methods: ["pix", "card"], pixMode: "asaas" });
  const mensal = await mk("plus-mensal", "plus_mensal", 23_700);
  const anual = await mk("plus-anual", "plus_anual", 237_000);
  const creditos = await mk("creditos", "creditos", 590);
  await runAction(setOfferAppBilling, panel(storeId), { id: mensal.id, cycle: "monthly", recurrence: "optional", quantity: null, pairOfferId: null });
  await runAction(setOfferAppBilling, panel(storeId), { id: anual.id, cycle: "yearly", recurrence: "optional", quantity: null, pairOfferId: mensal.id });
  await runAction(setOfferAppBilling, panel(storeId), { id: creditos.id, cycle: null, recurrence: "none", quantity: { min: 1, max: 9999, tiers: TIERS }, pairOfferId: null });
  return { storeId, fake, webhookToken: saved.webhookToken, path, mensal, anual, creditos };
}
type Shop = Awaited<ReturnType<typeof seedShop>>;

const pay = (over: Record<string, unknown> = {}) => ({ conta: "escritorio-9", oferta: "plus-mensal", email: `dra.lima.${pathSeq}@exemplo.com`, nome: "Dra. Lima", telefone: "11987654321", ...over });
const sessionOf = (url: string) => new URL(url).searchParams.get("s")!;

function startInput(slug: string, sessionId: string, over: Record<string, unknown> = {}) {
  return {
    slug,
    sessionId,
    withBump: false,
    method: "card",
    customer: { cpf: CPF },
    touch: { first: null, last: null },
    clientIp: nextIp(),
    userAgent: "bun-test",
    ...over,
  };
}

/** Número de cartão válido (Luhn) e diferente a cada chamada: o limite por cartão (3 por hora) não junta testes. */
let cardSeq = 0;
function cardNumber(): string {
  const body = `411111${String(100_000_000 + ++cardSeq).slice(-9)}`;
  let sum = 0;
  for (let i = 0; i < body.length; i++) {
    let d = Number(body[body.length - 1 - i]);
    if (i % 2 === 0) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return `${body}${(10 - (sum % 10)) % 10}`;
}

const cardInput = (publicId: string) => ({
  orderPublicId: publicId,
  idempotencyKey: randomUUID(),
  installments: 1,
  card: { holderName: "DRA LIMA", number: cardNumber(), expiryMonth: "08", expiryYear: "2034", ccv: "123" },
  holder: { cpf: CPF, postalCode: "01310-100", addressNumber: "100" },
  clientIp: nextIp(),
});

/** Roda os jobs vencidos dos tipos dados (como o worker), até a fila deles esvaziar. */
async function runJobs(types: string[]): Promise<void> {
  const handlers = getHandlers();
  for (let i = 0; i < 20; i++) {
    const n = await runDueJobs(handlers, 50, () => clock.now, { types: types as never });
    if (n === 0) return;
  }
}
const runAll = () => runJobs(["deliver_order", "app_subscription_start", "app_subscription_pix", "app_subscription_cancel", "app_subscription_change", "notify_app"]);

const webhook = (s: Shop, paymentId: string, event = "PAYMENT_UPDATED") =>
  handleAsaasWebhook(s.storeId, new Headers({ "asaas-access-token": s.webhookToken }), { event, payment: { id: paymentId } });

const bodies = (s: Shop) => app.hitsOf(s.path).map((h) => JSON.parse(h.body) as { id: string; tipo: string; dados: Record<string, unknown> });
const subsOf = (storeId: string) => withStore(storeId, (tx) => tx.select().from(appSubscription).orderBy(asc(appSubscription.createdAt)));
const ordersOf = (storeId: string) => withStore(storeId, (tx) => tx.select().from(orders).orderBy(asc(orders.createdAt)));

/** Renovação automática no cartão até a assinatura ativa e os avisos entregues. */
async function cardSubscription(s: Shop) {
  const r = await runAction(createPayment, api(s.storeId), pay());
  const started = await startCheckout({ storeId: s.storeId }, startInput("plus-mensal", sessionOf(r.url), { renew: true, expectedTotalCents: 23_700 }), { cardTicketKey: TICKET_KEY });
  const ticket = verifyCardTicket(started.cardTicket!, TICKET_KEY)!;
  const out = await payWithCard({ storeId: s.storeId, subscription: ticket.subscription }, cardInput(started.publicId));
  expect(out.status).toBe("approved");
  await runAll();
  const [sub] = await subsOf(s.storeId);
  return { ticket, sub: sub!, publicId: started.publicId };
}

// ---------------------------------------------------------------------------------------------------------------------

describe("preço por faixa (puro)", () => {
  test("maior faixa com min ≤ quantidade vence; total = quantidade × unitário", () => {
    expect(unitFor(TIERS, 1)).toBe(590);
    expect(unitFor(TIERS, 24)).toBe(590);
    expect(unitFor(TIERS, 25)).toBe(548);
    expect(unitFor(TIERS, 9999)).toBe(494);
    expect(totalFor(TIERS, 25)).toBe(13_700);
    expect(totalFor(TIERS, 0)).toBeNull();
    expect(totalFor(TIERS, 2.5)).toBeNull();
    expect(quantityTotal({ quantityMin: 1, quantityMax: 9999, priceTiers: TIERS }, 10_000)).toEqual({ error: "A quantidade precisa ser de 1 a 9999" });
  });

  test("propriedade: total é inteiro, cresce com a quantidade dentro da faixa e nunca usa o preço de uma faixa maior", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 9999 }), (q) => {
        const total = totalFor(TIERS, q)!;
        const unit = unitFor(TIERS, q)!;
        expect(Number.isInteger(total)).toBe(true);
        expect(total).toBe(unit * q);
        expect(TIERS.filter((x) => x.min <= q).at(-1)!.unitCents).toBe(unit);
      }),
    );
  });

  test("addCycle: um mês ou um ano depois; dia inexistente vira o último do mês", () => {
    expect(addCycle(new Date("2026-01-31T12:00:00Z"), "monthly").toISOString()).toBe("2026-02-28T12:00:00.000Z");
    expect(addCycle(new Date("2026-12-15T00:00:00Z"), "monthly").toISOString()).toBe("2027-01-15T00:00:00.000Z");
    expect(addCycle(new Date("2028-02-29T10:00:00Z"), "yearly").toISOString()).toBe("2029-02-28T10:00:00.000Z");
  });
});

describe("POST /pagamentos: quantidade e embutido", () => {
  test("quantidade obrigatória na oferta de quantidade, proibida nas outras, dentro dos limites; total no servidor", async () => {
    const s = await seedShop();
    const fail = async (body: Record<string, unknown>) => {
      try {
        await runAction(createPayment, api(s.storeId), body);
      } catch (e) {
        return e as ActionError;
      }
      throw new Error("devia falhar");
    };
    expect((await fail(pay({ oferta: "creditos" }))).message).toBe(QUANTITY_REQUIRED_MESSAGE);
    expect((await fail(pay({ quantidade: 3 }))).message).toBe(QUANTITY_FORBIDDEN_MESSAGE);
    const out = await fail(pay({ oferta: "creditos", quantidade: 10_000 }));
    expect([out.code, out.details]).toEqual(["invalid_input", [{ path: ["quantidade"], message: "A quantidade precisa ser de 1 a 9999" }]]);
    const a = await runAction(createPayment, api(s.storeId), pay({ oferta: "creditos", quantidade: 25 }));
    expect([a.total_centavos, a.criado]).toEqual([13_700, true]);
    // Repetição segura compara a quantidade: igual devolve a mesma sessão; outra quantidade, sessão nova.
    const again = await runAction(createPayment, api(s.storeId), pay({ oferta: "creditos", quantidade: 25 }));
    expect([again.url, again.criado]).toEqual([a.url, false]);
    const other = await runAction(createPayment, api(s.storeId), pay({ oferta: "creditos", quantidade: 50 }));
    expect([other.criado, other.total_centavos]).toEqual([true, 24_700]);
    expect((await runAction(createPayment, api(s.storeId), pay())).total_centavos).toBe(23_700);
  });

  test("embutido: exige retorno num Host de retorno; a url leva embed=1 e a sessão dá a origem do postMessage", async () => {
    const s = await seedShop();
    await expect(runAction(createPayment, api(s.storeId), pay({ embutido: true }))).rejects.toThrow(EMBED_RETURN_MESSAGE);
    const r = await runAction(createPayment, api(s.storeId), pay({ embutido: true, retorno: "https://app.exemplo.com.br/planos?x=1" }));
    expect(new URL(r.url).searchParams.get("embed")).toBe("1");
    const info = await runAction(checkoutAppSession, pub(s.storeId), { slug: "plus-mensal", sessionId: sessionOf(r.url) });
    expect(info.embedOrigin).toBe("https://app.exemplo.com.br");
    expect(info.plan).toEqual({ cycle: "monthly", recurrence: "optional", pair: { slug: "plus-anual", name: "Plano plus-anual", priceCents: 237_000, cycle: "yearly", recurrence: "optional" } });
    // Sem embutido, a mesma chamada é outra sessão (o embutido entra na repetição segura).
    const plain = await runAction(createPayment, api(s.storeId), pay({ retorno: "https://app.exemplo.com.br/planos?x=1" }));
    expect(plain.url).not.toBe(r.url);
  });
});

describe("checkout de quantidade e oferta par", () => {
  test("pedido de créditos: total pelas faixas, quantidade gravada e no aviso", async () => {
    const s = await seedShop();
    const r = await runAction(createPayment, api(s.storeId), pay({ oferta: "creditos", quantidade: 25 }));
    const out = await runAction(checkoutStart, { ...pub(s.storeId) }, startInput("creditos", sessionOf(r.url), { method: "pix", expectedTotalCents: 13_700 }));
    const [o] = await withStore(s.storeId, (tx) => tx.select().from(orders).where(eq(orders.id, out.orderId)));
    expect([o!.totalCents, o!.quantity]).toEqual([13_700, 25]);
    // Total que a tela mostrou diferente do das faixas: PRICE_CHANGED, sem pedido.
    await expect(runAction(checkoutStart, pub(s.storeId), startInput("creditos", sessionOf(r.url), { method: "card", expectedTotalCents: 14_750 }))).rejects.toMatchObject({
      details: { code: "PRICE_CHANGED", totalCents: 13_700 },
    });
  });

  test("a sessão do plano mensal vale para o anual (par), não para outra oferta de app", async () => {
    const s = await seedShop();
    const r = await runAction(createPayment, api(s.storeId), pay());
    const out = await runAction(checkoutStart, pub(s.storeId), startInput("plus-anual", sessionOf(r.url), { method: "pix", expectedTotalCents: 237_000 }));
    const [o] = await withStore(s.storeId, (tx) => tx.select().from(orders).where(eq(orders.id, out.orderId)));
    expect([o!.offerId, o!.totalCents]).toEqual([s.anual.id, 237_000]);
    await expect(runAction(checkoutStart, pub(s.storeId), startInput("creditos", sessionOf(r.url), { method: "pix", expectedTotalCents: 590 }))).rejects.toMatchObject({
      details: { code: "SESSION_INVALID" },
    });
  });

  test("renovação só em oferta com recorrência opcional; ciclo não muda depois do primeiro pedido", async () => {
    const s = await seedShop();
    const r = await runAction(createPayment, api(s.storeId), pay({ oferta: "creditos", quantidade: 2 }));
    await expect(runAction(checkoutStart, pub(s.storeId), startInput("creditos", sessionOf(r.url), { renew: true, expectedTotalCents: 1180 }))).rejects.toThrow(RENEW_UNAVAILABLE_MESSAGE);
    await runAction(checkoutStart, pub(s.storeId), startInput("creditos", sessionOf(r.url), { method: "pix", expectedTotalCents: 1180 }));
    await expect(runAction(setOfferAppBilling, panel(s.storeId), { id: s.creditos.id, cycle: null, recurrence: "none", quantity: null, pairOfferId: null })).rejects.toThrow(
      BILLING_LOCKED_MESSAGE,
    );
  });
});

describe("renovação automática no cartão", () => {
  test("o card cria a assinatura no Asaas; a confirmação ativa e avisa (pagamento.confirmado com assinatura e periodo_fim, assinatura.criada)", async () => {
    const s = await seedShop();
    const { ticket, sub, publicId } = await cardSubscription(s);
    expect(ticket.subscription).toEqual({ id: sub.id, cycle: "monthly" });
    const [asaasSub] = [...s.fake.subscriptions.values()];
    expect(asaasSub).toMatchObject({ billingType: "CREDIT_CARD", value: 237, cycle: "MONTHLY", externalReference: sub.id });
    expect(sub).toMatchObject({ status: "active", asaasSubscriptionId: asaasSub!.id, method: "card", valueCents: 23_700 });
    const [order] = await withStore(s.storeId, (tx) => tx.select().from(orders).where(eq(orders.publicId, publicId)));
    expect(sub.nextDueAt!.toISOString()).toBe(addCycle(order!.paidAt!, "monthly").toISOString());
    const msgs = bodies(s);
    expect(msgs.map((m) => m.tipo)).toEqual(["pagamento.confirmado", "assinatura.criada"]);
    expect(msgs[0]!.dados).toMatchObject({ assinatura: sub.publicId, renovacao: false, quantidade: null, periodo_fim: sub.nextDueAt!.toISOString(), app_code: "plus_mensal" });
    expect(msgs[1]!.dados).toEqual({
      conta: "escritorio-9",
      pedido: null,
      assinatura: sub.publicId,
      app_code: "plus_mensal",
      metodo: "cartao",
      ciclo: "mensal",
      proxima_cobranca: sub.nextDueAt!.toISOString(),
      sequencia: 1,
    });
    // O cartão nunca chega ao banco do funil: só o id da assinatura na cobrança.
    const pays = await withStore(s.storeId, (tx) => tx.select().from(payment));
    expect(JSON.stringify(pays)).not.toMatch(/4111111\d{9}/);
    expect(pays.map((p) => p.raw)).toEqual([{ subscription: asaasSub!.id }]);
  });

  test("ciclo pago: um pedido novo por cobrança (idempotente), pagamento.confirmado com renovacao; vencido: atrasada", async () => {
    const s = await seedShop();
    const { sub } = await cardSubscription(s);
    const second = s.fake.chargeCycle(sub.asaasSubscriptionId!, "CONFIRMED");
    expect((await webhook(s, second.id)).status).toBe(200);
    expect((await webhook(s, second.id)).status).toBe(200);
    await runAll();
    const all = await ordersOf(s.storeId);
    expect(all.map((o) => [o.renewal, o.status, o.appSubscriptionId])).toEqual([
      [false, "paid", sub.id],
      [true, "paid", sub.id],
    ]);
    const confirmed = bodies(s).filter((m) => m.tipo === "pagamento.confirmado");
    expect(confirmed.map((m) => m.dados.renovacao)).toEqual([false, true]);
    expect(confirmed[1]!.dados.pedido).toBe(all[1]!.publicId);
    const [afterPaid] = await subsOf(s.storeId);
    expect(afterPaid!.nextDueAt!.toISOString()).toBe(addCycle(sub.nextDueAt!, "monthly").toISOString());

    const third = s.fake.chargeCycle(sub.asaasSubscriptionId!, "OVERDUE");
    expect((await webhook(s, third.id)).status).toBe(200);
    await runAll();
    const [overdue] = await subsOf(s.storeId);
    expect(overdue!.status).toBe("overdue");
    const late = bodies(s).filter((m) => m.tipo === "assinatura.atrasada");
    expect(late).toHaveLength(1);
    expect(late[0]!.dados).toMatchObject({ assinatura: sub.publicId, sequencia: 2, pedido: null });
    expect((await ordersOf(s.storeId)).at(-1)!.status).toBe("expired");
  });

  test("cobrança de assinatura de outra loja (mesma conta Asaas) é ignorada sem pedido", async () => {
    const s = await seedShop();
    const { sub } = await cardSubscription(s);
    // Outra loja conectada à MESMA conta do Asaas: o evento da cobrança chega aos dois webhooks.
    const { storeId: otherId } = await seedStore("Outra loja");
    const saved = await runAction(saveAsaas, panel(otherId), { env: "sandbox", apiKey: s.fake.apiKey });
    const charge = s.fake.chargeCycle(sub.asaasSubscriptionId!, "CONFIRMED");
    const r = await handleAsaasWebhook(otherId, new Headers({ "asaas-access-token": saved.webhookToken }), { payment: { id: charge.id } });
    expect(r.status).toBe(200);
    expect(await ordersOf(otherId)).toEqual([]);
  });
});

describe("renovação automática no Pix", () => {
  test("1º Pix normal; pago, o job cria a assinatura PIX no Asaas (1º vencimento no fim do período) e o ciclo manda o Pix por e-mail", async () => {
    const s = await seedShop();
    const r = await runAction(createPayment, api(s.storeId), pay());
    const started = await startCheckout({ storeId: s.storeId }, startInput("plus-mensal", sessionOf(r.url), { method: "pix", renew: true, expectedTotalCents: 23_700 }));
    const charge = [...s.fake.payments.values()].find((p) => p.billingType === "PIX")!;
    s.fake.setStatus(charge.id, "RECEIVED");
    expect((await webhook(s, charge.id)).status).toBe(200);
    await runAll();
    const [sub] = await subsOf(s.storeId);
    const [first] = await withStore(s.storeId, (tx) => tx.select().from(orders).where(eq(orders.publicId, started.publicId)));
    const asaasSub = [...s.fake.subscriptions.values()][0]!;
    expect(asaasSub).toMatchObject({ billingType: "PIX", cycle: "MONTHLY", externalReference: sub!.id });
    expect(sub).toMatchObject({ status: "active", asaasSubscriptionId: asaasSub.id, method: "pix" });
    expect(sub!.nextDueAt!.toISOString()).toBe(addCycle(first!.paidAt!, "monthly").toISOString());
    // O Asaas gera a cobrança do próximo ciclo: vira pedido pendente e o Pix vai por e-mail (alguns dias antes do vencimento).
    const cycle = [...s.fake.payments.values()].find((p) => p.subscription === asaasSub.id)!;
    expect((await webhook(s, cycle.id, "PAYMENT_CREATED")).status).toBe(200);
    const [pixJob] = await t.ownerDb.select().from(job).where(and(eq(job.type, "app_subscription_pix"), eq(job.storeId, s.storeId)));
    expect(pixJob).toBeDefined();
    clock.now = new Date(Math.max(clock.now.getTime(), pixJob!.runAt.getTime() + 1000));
    await runAll();
    const cycleOrder = (await ordersOf(s.storeId)).find((o) => o.renewal)!;
    expect([cycleOrder.status, cycleOrder.method]).toEqual(["pending", "pix_asaas"]);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]!.to).toBe(`dra.lima.${pathSeq}@exemplo.com`);
    expect(outbox[0]!.text).toContain(`/o/${cycleOrder.publicId}`);
    const [qr] = await withStore(s.storeId, (tx) => tx.select().from(payment).where(eq(payment.orderId, cycleOrder.id)));
    expect(qr!.pixCopyPaste).toBeTruthy();
  });
});

describe("cancelamento", () => {
  test("API: 200 cancelada (idempotente), 404 de outra conta; assinatura.cancelada com motivo app e remoção no Asaas", async () => {
    const s = await seedShop();
    const { sub } = await cardSubscription(s);
    await expect(runAction(apiCancelSubscription, api(s.storeId), { conta: "outra-conta", assinatura: sub.publicId })).rejects.toMatchObject({ code: "not_found" });
    const token = mintMcpToken(s.storeId);
    await t.ownerDb.insert(mcpToken).values({ storeId: s.storeId, name: "App", role: "integration", tokenHash: token.hash, last4: token.last4 });
    const call = () =>
      cancelRoute(
        new Request("https://checkout.exemplo.com.br/api/integracao/v1/assinaturas/cancelar", {
          method: "POST",
          headers: { authorization: `Bearer ${token.token}`, "content-type": "application/json" },
          body: JSON.stringify({ conta: "escritorio-9", assinatura: sub.publicId }),
        }),
      );
    const first = await call();
    expect([first.status, await first.json()]).toEqual([200, { status: "cancelada" }]);
    const again = await call();
    expect([again.status, await again.json()]).toEqual([200, { status: "cancelada" }]);
    await runAll();
    const [done] = await subsOf(s.storeId);
    expect(done).toMatchObject({ status: "cancelled", cancelReason: "app" });
    expect(done!.asaasCancelledAt).not.toBeNull();
    expect(s.fake.subscriptions.get(sub.asaasSubscriptionId!)!.deleted).toBe(true);
    const cancelled = bodies(s).filter((m) => m.tipo === "assinatura.cancelada");
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]!.dados).toMatchObject({ motivo: "app", proxima_cobranca: null, sequencia: 2 });
    const rows = await withStore(s.storeId, (tx) => tx.select().from(appWebhookDelivery).where(eq(appWebhookDelivery.subscriptionId, sub.id)));
    expect(rows.map((r) => r.eventType).sort()).toEqual(["assinatura.cancelada", "assinatura.criada"]);
    // Depois do cancelamento, uma cobrança vencida do Asaas não vira pedido nem atraso.
    const late = s.fake.chargeCycle(sub.asaasSubscriptionId!, "OVERDUE");
    await webhook(s, late.id);
    expect((await ordersOf(s.storeId)).filter((o) => o.renewal)).toEqual([]);
  });

  test("painel: lista sem dado do comprador e cancela com motivo vendedor", async () => {
    const s = await seedShop();
    const { sub } = await cardSubscription(s);
    const list = await runAction(listSubscriptions, panel(s.storeId), {});
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ publicId: sub.publicId, status: "active", method: "card", cycle: "monthly", paidCycles: 1, offerName: "Plano plus-mensal" });
    expect(JSON.stringify(list)).not.toContain("escritorio-9");
    await runAction(panelCancelSubscription, panel(s.storeId), { id: sub.id });
    const [done] = await subsOf(s.storeId);
    expect(done!.cancelReason).toBe("vendedor");
  });
});


describe("checkout embutido: quem pode emoldurar", () => {
  test("só a sessão embutida (e o pedido dela) devolve as origens dos Hosts de retorno", async () => {
    const s = await seedShop();
    const embed = await runAction(createPayment, api(s.storeId), pay({ embutido: true, retorno: "https://app.exemplo.com.br/creditos", oferta: "creditos", quantidade: 10 }));
    const plain = await runAction(createPayment, api(s.storeId), pay({ oferta: "creditos", quantidade: 10 }));
    const anc = (input: { sessionId: string } | { publicId: string }) => runAction(checkoutEmbedAncestors, pub(s.storeId), input);
    expect(await anc({ sessionId: sessionOf(embed.url) })).toEqual(["https://app.exemplo.com.br"]);
    expect(await anc({ sessionId: sessionOf(plain.url) })).toEqual([]);
    expect(await anc({ sessionId: "nao-e-uuid" })).toEqual([]);
    const out = await runAction(checkoutStart, pub(s.storeId), startInput("creditos", sessionOf(embed.url), { method: "pix", expectedTotalCents: 5900 }));
    expect(await anc({ publicId: out.publicId })).toEqual(["https://app.exemplo.com.br"]);
    const other = await runAction(checkoutStart, pub(s.storeId), startInput("creditos", sessionOf(plain.url), { method: "pix", expectedTotalCents: 5900 }));
    expect(await anc({ publicId: other.publicId })).toEqual([]);
    // De outra loja: nada (RLS e filtro da loja).
    const { storeId: otherStore } = await seedStore("Outra");
    expect(await runAction(checkoutEmbedAncestors, pub(otherStore), { sessionId: sessionOf(embed.url) })).toEqual([]);
  });
});

describe("troca de plano (§7 do contrato)", () => {
  /** Plano Plus maior (mensal e anual) na mesma loja, para trocar para cima e para baixo. */
  async function withBigPlans(s: Shop) {
    const mk = (slug: string, appCode: string, priceCents: number) =>
      runAction(createOffer, panel(s.storeId), { slug, name: `Plano ${slug}`, delivery: "app", appCode, productIds: [], priceCents, methods: ["pix", "card"], pixMode: "asaas" });
    const firma = await mk("firma-mensal", "firma_mensal", 59_700);
    await runAction(setOfferAppBilling, panel(s.storeId), { id: firma.id, cycle: "monthly", recurrence: "optional", quantity: null, pairOfferId: null });
    return { firma };
  }

  test("upgrade: valida plano e teto; cobra a diferença; com assinatura, o Asaas muda na confirmação e sai assinatura.alterada", async () => {
    const s = await seedShop();
    const { firma } = await withBigPlans(s);
    const { sub } = await cardSubscription(s);
    expect([sub.valueCents, firma.priceCents]).toEqual([23_700, 59_700]);
    await expect(runAction(createPayment, api(s.storeId), pay({ oferta: "creditos", quantidade: 1, upgrade: { valor_centavos: 100, assinatura: null } }))).rejects.toThrow(
      "Upgrade só vale em oferta de plano",
    );
    await expect(runAction(createPayment, api(s.storeId), pay({ oferta: "firma-mensal", upgrade: { valor_centavos: 59_701, assinatura: null } }))).rejects.toThrow(
      "no máximo o preço da oferta",
    );
    await expect(
      runAction(createPayment, api(s.storeId), pay({ conta: "outra", oferta: "firma-mensal", upgrade: { valor_centavos: 18_000, assinatura: sub.publicId } })),
    ).rejects.toThrow("Assinatura não encontrada");
    const r = await runAction(createPayment, api(s.storeId), pay({ oferta: "firma-mensal", upgrade: { valor_centavos: 18_000, assinatura: sub.publicId } }));
    expect(r.total_centavos).toBe(18_000);
    const info = await runAction(checkoutAppSession, pub(s.storeId), { slug: "firma-mensal", sessionId: sessionOf(r.url) });
    expect(info.upgrade).toEqual({ totalCents: 18_000 });
    expect(info.plan.recurrence).toBe("none");
    // Sem renovação no upgrade (ela já existe) e só pela diferença.
    await expect(runAction(checkoutStart, pub(s.storeId), startInput("firma-mensal", sessionOf(r.url), { renew: true, expectedTotalCents: 18_000 }))).rejects.toThrow(
      RENEW_UNAVAILABLE_MESSAGE,
    );
    const started = await startCheckout({ storeId: s.storeId }, startInput("firma-mensal", sessionOf(r.url), { expectedTotalCents: 18_000 }), { cardTicketKey: TICKET_KEY });
    const ticket = verifyCardTicket(started.cardTicket!, TICKET_KEY)!;
    expect([ticket.totalCents, ticket.subscription]).toEqual([18_000, undefined]);
    expect((await payWithCard({ storeId: s.storeId }, cardInput(started.publicId))).status).toBe("approved");
    await runAll();
    const asaas = s.fake.subscriptions.get(sub.asaasSubscriptionId!)!;
    expect([asaas.value, asaas.cycle]).toEqual([597, "MONTHLY"]);
    const [after] = await subsOf(s.storeId);
    expect([after!.offerId, after!.valueCents]).toEqual([firma.id, 59_700]);
    const confirmed = bodies(s).filter((m) => m.tipo === "pagamento.confirmado").at(-1)!;
    expect(confirmed.dados).toMatchObject({ upgrade: true, periodo_fim: null, valor_centavos: 18_000, app_code: "firma_mensal" });
    const changed = bodies(s).filter((m) => m.tipo === "assinatura.alterada");
    expect(changed).toHaveLength(1);
    expect(changed[0]!.dados).toMatchObject({ app_code: "firma_mensal", ciclo: "mensal", assinatura: sub.publicId, pedido: null });
    expect(typeof changed[0]!.dados.a_partir_de).toBe("string");
  });

  test("upgrade mensal → anual: ciclo novo e próximo vencimento um ano depois do pagamento", async () => {
    const s = await seedShop();
    const { sub } = await cardSubscription(s);
    const r = await runAction(createPayment, api(s.storeId), pay({ oferta: "plus-anual", upgrade: { valor_centavos: 200_000, assinatura: sub.publicId } }));
    const started = await startCheckout({ storeId: s.storeId }, startInput("plus-anual", sessionOf(r.url), { expectedTotalCents: 200_000 }), { cardTicketKey: TICKET_KEY });
    expect((await payWithCard({ storeId: s.storeId }, cardInput(started.publicId))).status).toBe("approved");
    await runAll();
    const [order] = await withStore(s.storeId, (tx) => tx.select().from(orders).where(eq(orders.publicId, started.publicId)));
    const [after] = await subsOf(s.storeId);
    expect([after!.cycle, after!.valueCents, after!.nextDueAt!.toISOString()]).toEqual(["yearly", 237_000, addCycle(order!.paidAt!, "yearly").toISOString()]);
    expect(s.fake.subscriptions.get(sub.asaasSubscriptionId!)).toMatchObject({ cycle: "YEARLY", value: 2370 });
  });

  test("downgrade agendado: 200 agendada (idempotente), vale na próxima cobrança; com a oferta atual, desfaz", async () => {
    const s = await seedShop();
    const { firma } = await withBigPlans(s);
    const { sub } = await cardSubscription(s);
    await expect(runAction(apiChangeSubscription, api(s.storeId), { conta: "escritorio-9", assinatura: sub.publicId, oferta: "firma-mensal" })).rejects.toThrow(DOWNGRADE_PRICE_MESSAGE);
    // Começa no plano maior (upgrade já aplicado) para descer depois.
    await withStore(s.storeId, (tx) => tx.update(appSubscription).set({ offerId: firma.id, valueCents: 59_700 }).where(eq(appSubscription.id, sub.id)));
    s.fake.subscriptions.get(sub.asaasSubscriptionId!)!.value = 597;
    const change = (oferta: string) => runAction(apiChangeSubscription, api(s.storeId), { conta: "escritorio-9", assinatura: sub.publicId, oferta });
    await expect(runAction(apiChangeSubscription, api(s.storeId), { conta: "outra", assinatura: sub.publicId, oferta: "plus-mensal" })).rejects.toMatchObject({ code: "not_found" });
    await expect(change("creditos")).rejects.toMatchObject({ code: "not_found" });
    const first = await change("plus-mensal");
    expect(first).toEqual({ status: "agendada", a_partir_de: sub.nextDueAt!.toISOString() });
    expect(await change("plus-mensal")).toEqual(first);
    await runAll();
    expect(s.fake.subscriptions.get(sub.asaasSubscriptionId!)!.value).toBe(237);
    let [now] = await subsOf(s.storeId);
    expect([now!.offerId, now!.pendingOfferId]).toEqual([firma.id, s.mensal.id]);
    expect(bodies(s).filter((m) => m.tipo === "assinatura.alterada").map((m) => [m.dados.app_code, m.dados.a_partir_de])).toEqual([["plus_mensal", sub.nextDueAt!.toISOString()]]);
    // Na próxima cobrança, o pedido do ciclo já é da oferta nova.
    const next = s.fake.chargeCycle(sub.asaasSubscriptionId!, "CONFIRMED");
    await webhook(s, next.id);
    [now] = await subsOf(s.storeId);
    expect([now!.offerId, now!.pendingOfferId, now!.valueCents]).toEqual([s.mensal.id, null, 23_700]);
    expect((await ordersOf(s.storeId)).at(-1)).toMatchObject({ renewal: true, offerId: s.mensal.id, totalCents: 23_700 });
    // Desfazer sem troca pendente: nada muda.
    expect(await change("plus-mensal")).toEqual({ status: "desfeita", a_partir_de: null });
  });

  test("desfazer a troca agendada volta o valor no Asaas e avisa o app", async () => {
    const s = await seedShop();
    const { firma } = await withBigPlans(s);
    const { sub } = await cardSubscription(s);
    // O estado inicial representa um upgrade já concluído para a oferta maior.
    await withStore(s.storeId, (tx) => tx.update(appSubscription).set({ offerId: firma.id, valueCents: 59_700 }).where(eq(appSubscription.id, sub.id)));
    s.fake.subscriptions.get(sub.asaasSubscriptionId!)!.value = 597;
    const change = (oferta: string) => runAction(apiChangeSubscription, api(s.storeId), { conta: "escritorio-9", assinatura: sub.publicId, oferta });
    await change("plus-mensal");
    await runAll();
    expect(s.fake.subscriptions.get(sub.asaasSubscriptionId!)!.value).toBe(237);
    expect(await change("firma-mensal")).toEqual({ status: "desfeita", a_partir_de: null });
    await runAll();
    expect(s.fake.subscriptions.get(sub.asaasSubscriptionId!)!.value).toBe(597);
    const [now] = await subsOf(s.storeId);
    expect(now!.pendingOfferId).toBeNull();
    expect(bodies(s).filter((m) => m.tipo === "assinatura.alterada").map((m) => m.dados.app_code)).toEqual(["plus_mensal", "firma_mensal"]);
  });
});
