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
import {
  createPayment,
  checkoutAppSession,
  CUSTOM_PRICE_OFFER_MESSAGE,
  CUSTOM_PRICE_RANGE_MESSAGE,
  CUSTOM_PRICE_UPGRADE_MESSAGE,
  EMBED_RETURN_MESSAGE,
  QUANTITY_FORBIDDEN_MESSAGE,
  QUANTITY_REQUIRED_MESSAGE,
} from "@/lib/apps/sessions";
import { checkoutEmbedAncestors } from "@/lib/apps/embed";
import { safeEmbedError } from "@/lib/apps/embed-error";
import {
  DOWNGRADE_PRICE_MESSAGE,
  apiCancelSubscription,
  apiChangeSubscription,
  apiSetSubscriptionPrice,
  appSubscriptionCancelJob,
  appSubscriptionChangeJob,
  appSubscriptionPixJob,
  appSubscriptionStartJob,
  listSubscriptions,
  panelCancelSubscription,
  reconcileStorePixSubscriptions,
  SUBSCRIPTION_CUSTOM_PRICE_OFFER_MESSAGE,
  SUBSCRIPTION_CUSTOM_PRICE_RANGE_MESSAGE,
  SUBSCRIPTION_PENDING_CHANGE_MESSAGE,
} from "@/lib/apps/subscriptions";
import { setAppWebhookForTests } from "@/lib/apps/webhook";
import { BILLING_LOCKED_MESSAGE, createOffer, setOfferAppBilling } from "@/lib/catalog/offers";
import { RENEW_UNAVAILABLE_MESSAGE, checkoutStart, renewCardTicket, startCheckout } from "@/lib/checkout";
import { withStore } from "@/lib/db/client";
import { appSubscription, appWebhookDelivery, cardAttempt, customer, job, mcpToken, orders, payment, store, storeAlert } from "@/lib/db/schema";
import { saveSmtp, setMailTransportForTests, type SentMail } from "@/lib/delivery/mailer";
import { runDueJobs, type Job } from "@/lib/jobs";
import { getHandlers } from "@/lib/jobs/handlers";
import { BUSY_MESSAGE, payWithCard } from "@/lib/payments/asaas/card";
import { cardErrorResponse } from "@/lib/payments/asaas/card-http";
import { asaasDueDate, setAsaasFetchForTests } from "@/lib/payments/asaas/client";
import { ASAAS_ACCOUNT_SWITCH_SUBSCRIPTIONS_MESSAGE, CUSTOMER_PROVIDER_ERROR_MESSAGE, ensureAsaasCustomer, saveAsaas } from "@/lib/payments/asaas/pix";
import { handleAsaasWebhook } from "@/lib/payments/asaas/webhook";
import { verifyCardTicket } from "@/lib/payments/card-ticket";
import { POST as cancelRoute } from "@/app/api/integracao/v1/assinaturas/cancelar/route";
import { POST as priceRoute } from "@/app/api/integracao/v1/assinaturas/valor/route";
import { regeneratePixRedirectPath } from "@/app/o/[publicId]/regenerate-redirect";
import { mintMcpToken } from "@/lib/mcp/tokens";
import { getOrderDetail } from "@/lib/orders/panel";
import { connectAppWebhook, startFakeApp, type FakeApp } from "./apps-helpers";
import { createTestDb, seedStore, type TestDb } from "./db";
import { createFakeAsaas } from "./fakes/asaas";

let t: TestDb;
let app: FakeApp;
let outbox: SentMail[] = [];
// Relógio da fila e dos avisos: o relógio real, `aheadMs` à frente. O `run_at` padrão de um job é o `now()` do banco na
// hora em que o teste o cria; um instante fixado no carregamento do arquivo deixa de alcançar esses jobs assim que a
// suíte demora mais que a folga (máquina carregada, suíte completa). Atribuir a `now` adianta o relógio até o fim do
// teste (o `afterEach` desfaz), então nenhum teste herda o avanço de outro.
const CLOCK_AHEAD_MS = 5_000;
const clock = {
  aheadMs: CLOCK_AHEAD_MS,
  get now(): Date {
    return new Date(Date.now() + this.aheadMs);
  },
  set now(at: Date) {
    this.aheadMs = at.getTime() - Date.now();
  },
};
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
  clock.aheadMs = CLOCK_AHEAD_MS;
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
    expect(info.plan).toEqual({
      cycle: "monthly",
      recurrence: "optional",
      pair: { slug: "plus-anual", name: "Plano plus-anual", priceCents: 237_000, cycle: "yearly", recurrence: "optional", methods: ["pix", "card"] },
    });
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
      valor_centavos: 23_700,
      valor_personalizado: false,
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
    // Vencimentos relativos à próxima cobrança (uma data fixa envelhece e vira "ciclo antigo" com o passar dos dias).
    const second = s.fake.chargeCycle(sub.asaasSubscriptionId!, "CONFIRMED", asaasDueDate(sub.nextDueAt!));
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

    const third = s.fake.chargeCycle(sub.asaasSubscriptionId!, "OVERDUE", asaasDueDate(addCycle(sub.nextDueAt!, "monthly")));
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
  test("só a sessão embutida aberta e compatível com o slug (e o pedido dela) devolve as origens dos Hosts de retorno", async () => {
    const s = await seedShop();
    const embed = await runAction(createPayment, api(s.storeId), pay({ embutido: true, retorno: "https://app.exemplo.com.br/creditos", oferta: "creditos", quantidade: 10 }));
    const plain = await runAction(createPayment, api(s.storeId), pay({ oferta: "creditos", quantidade: 10 }));
    const anc = (input: { sessionId: string; slug: string } | { publicId: string }, now?: Date) =>
      runAction(checkoutEmbedAncestors, { ...pub(s.storeId), ...(now ? { server: { now } } : {}) }, input);
    const sid = sessionOf(embed.url);
    expect(await anc({ sessionId: sid, slug: "creditos" })).toEqual(["https://app.exemplo.com.br"]);
    // Slug de outra oferta de app (não é a oferta nem par): recusado.
    expect(await anc({ sessionId: sid, slug: "plus-mensal" })).toEqual([]);
    // Sessão vencida: recusada.
    expect(await anc({ sessionId: sid, slug: "creditos" }, new Date(Date.now() + 2 * 3600_000))).toEqual([]);
    expect(await anc({ sessionId: sessionOf(plain.url), slug: "creditos" })).toEqual([]);
    expect(await anc({ sessionId: "nao-e-uuid", slug: "creditos" })).toEqual([]);
    // Sessão do plano mensal vale também para o par anual.
    const planEmbed = await runAction(createPayment, api(s.storeId), pay({ embutido: true, retorno: "https://app.exemplo.com.br/planos" }));
    expect(await anc({ sessionId: sessionOf(planEmbed.url), slug: "plus-anual" })).toEqual(["https://app.exemplo.com.br"]);

    const out = await runAction(checkoutStart, pub(s.storeId), startInput("creditos", sid, { method: "pix", expectedTotalCents: 5900 }));
    expect(await anc({ publicId: out.publicId })).toEqual(["https://app.exemplo.com.br"]);
    // Depois de pago, a sessão fecha no /c/[slug], mas o /o/[publicId] continua autorizado para o iframe mostrar "Pago".
    await t.ownerDb.update(orders).set({ status: "paid", paidAt: new Date() }).where(eq(orders.id, out.orderId));
    expect(await anc({ sessionId: sid, slug: "creditos" })).toEqual([]);
    expect(await anc({ publicId: out.publicId })).toEqual(["https://app.exemplo.com.br"]);

    const other = await runAction(checkoutStart, pub(s.storeId), startInput("creditos", sessionOf(plain.url), { method: "pix", expectedTotalCents: 5900 }));
    expect(await anc({ publicId: other.publicId })).toEqual([]);
    // De outra loja: nada (RLS e filtro da loja).
    const { storeId: otherStore } = await seedStore("Outra");
    expect(await runAction(checkoutEmbedAncestors, pub(otherStore), { sessionId: sid, slug: "creditos" })).toEqual([]);

    // Host removido dos Hosts de retorno depois da sessão criada: nem embedAncestors nem checkoutAppSession autorizam (sem `?a=`).
    await withStore(s.storeId, (tx) => tx.execute(sql`update integration set config = config || '{"returnHosts":[]}'::jsonb where kind = 'app_webhook'`));
    expect(await anc({ sessionId: sessionOf(planEmbed.url), slug: "plus-mensal" })).toEqual([]);
    expect(await anc({ publicId: out.publicId })).toEqual([]);
    const infoAfterRevoke = await runAction(checkoutAppSession, pub(s.storeId), { slug: "plus-mensal", sessionId: sessionOf(planEmbed.url) });
    expect(infoAfterRevoke.embedOrigin).toBeNull();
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
    const next = s.fake.chargeCycle(sub.asaasSubscriptionId!, "CONFIRMED", asaasDueDate(sub.nextDueAt!));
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

describe("valor personalizado por cliente", () => {
  /** Liga "Valor personalizado" no plano mensal (o anual fica desligado). */
  async function allowCustom(s: Shop, on = true) {
    await runAction(setOfferAppBilling, panel(s.storeId), { id: s.mensal.id, cycle: "monthly", recurrence: "optional", quantity: null, pairOfferId: null, allowCustomPrice: on });
  }

  /** Assinatura no cartão pelo valor combinado de R$ 150,00 (o plano custa R$ 237,00). */
  async function customCardSubscription(s: Shop, cents = 15_000) {
    const r = await runAction(createPayment, api(s.storeId), pay({ valor_centavos: cents }));
    expect(r.total_centavos).toBe(cents);
    const started = await startCheckout({ storeId: s.storeId }, startInput("plus-mensal", sessionOf(r.url), { renew: true, expectedTotalCents: cents }), { cardTicketKey: TICKET_KEY });
    const ticket = verifyCardTicket(started.cardTicket!, TICKET_KEY)!;
    expect(ticket.totalCents).toBe(cents);
    expect((await payWithCard({ storeId: s.storeId, subscription: ticket.subscription }, cardInput(started.publicId))).status).toBe("approved");
    await runAll();
    const [sub] = await subsOf(s.storeId);
    return { sub: sub!, publicId: started.publicId };
  }

  const setPrice = (s: Shop, assinatura: string, valor: number | null, conta = "escritorio-9") =>
    runAction(apiSetSubscriptionPrice, api(s.storeId), { conta, assinatura, valor_centavos: valor });

  test("oferta: só plano com ciclo liga a opção; omitida mantém; desligada por padrão", async () => {
    const s = await seedShop();
    const offerOf = async (id: string) => (await withStore(s.storeId, (tx) => tx.execute(sql`select allow_custom_price from offer where id = ${id}`))) as unknown as { allow_custom_price: boolean }[];
    expect((await offerOf(s.mensal.id))[0]!.allow_custom_price).toBe(false);
    await allowCustom(s);
    expect((await offerOf(s.mensal.id))[0]!.allow_custom_price).toBe(true);
    // Salvar sem o campo (cliente antigo, MCP) não desliga.
    await runAction(setOfferAppBilling, panel(s.storeId), { id: s.mensal.id, cycle: "monthly", recurrence: "optional", quantity: null, pairOfferId: null });
    expect((await offerOf(s.mensal.id))[0]!.allow_custom_price).toBe(true);
    await expect(
      runAction(setOfferAppBilling, panel(s.storeId), { id: s.creditos.id, cycle: null, recurrence: "none", quantity: { min: 1, max: 9999, tiers: TIERS }, pairOfferId: null, allowCustomPrice: true }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  test("POST /pagamentos: valor_centavos só com a opção, sem upgrade, de R$ 5,00 ao preço; sessão só da própria oferta", async () => {
    const s = await seedShop();
    const fieldOf = (e: unknown) => ((e as ActionError).details as { path: string[] }[])[0]!.path.join(".");
    const reject = async (over: Record<string, unknown>, message: string) => {
      const e = await runAction(createPayment, api(s.storeId), pay(over)).catch((x: unknown) => x);
      expect(e).toMatchObject({ code: "invalid_input", message });
      expect(fieldOf(e)).toBe("valor_centavos");
    };
    await reject({ valor_centavos: 15_000 }, CUSTOM_PRICE_OFFER_MESSAGE);
    await allowCustom(s);
    await reject({ valor_centavos: 499 }, CUSTOM_PRICE_RANGE_MESSAGE);
    await reject({ valor_centavos: 23_701 }, CUSTOM_PRICE_RANGE_MESSAGE);
    await reject({ valor_centavos: 15_000, upgrade: { valor_centavos: 1_000, assinatura: null } }, CUSTOM_PRICE_UPGRADE_MESSAGE);
    // O anual (par) continua sem a opção.
    await reject({ oferta: "plus-anual", valor_centavos: 15_000 }, CUSTOM_PRICE_OFFER_MESSAGE);
    const r = await runAction(createPayment, api(s.storeId), pay({ valor_centavos: 15_000 }));
    expect([r.total_centavos, r.criado]).toEqual([15_000, true]);
    // Repetição segura: o mesmo valor devolve a mesma sessão; outro valor (ou sem valor) é outra sessão.
    expect((await runAction(createPayment, api(s.storeId), pay({ valor_centavos: 15_000 }))).url).toBe(r.url);
    expect((await runAction(createPayment, api(s.storeId), pay({ valor_centavos: 16_000 }))).url).not.toBe(r.url);
    expect((await runAction(createPayment, api(s.storeId), pay())).url).not.toBe(r.url);
    const info = await runAction(checkoutAppSession, pub(s.storeId), { slug: "plus-mensal", sessionId: sessionOf(r.url) });
    expect(info).toMatchObject({ customPrice: { totalCents: 15_000 }, upgrade: null, plan: { cycle: "monthly", recurrence: "optional", pair: null } });
    // O valor foi combinado para esta oferta: a par não vale com esta sessão.
    await expect(runAction(checkoutAppSession, pub(s.storeId), { slug: "plus-anual", sessionId: sessionOf(r.url) })).rejects.toMatchObject({ code: "conflict" });
    // O checkout recusa o total errado (preço cheio) e, com a opção desligada no meio, o link vence.
    await expect(
      runAction(checkoutStart, pub(s.storeId), startInput("plus-mensal", sessionOf(r.url), { method: "pix", expectedTotalCents: 23_700 })),
    ).rejects.toMatchObject({ code: "conflict" });
    await allowCustom(s, false);
    await expect(runAction(checkoutAppSession, pub(s.storeId), { slug: "plus-mensal", sessionId: sessionOf(r.url) })).rejects.toMatchObject({ code: "conflict" });
    await expect(
      runAction(checkoutStart, pub(s.storeId), startInput("plus-mensal", sessionOf(r.url), { method: "pix", expectedTotalCents: 15_000 })),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  test("cartão: assinatura, pedido, renovação e avisos com o valor combinado; painel mostra o preço da oferta ao lado", async () => {
    const s = await seedShop();
    await allowCustom(s);
    const { sub, publicId } = await customCardSubscription(s);
    const asaasSub = s.fake.subscriptions.get(sub.asaasSubscriptionId!)!;
    expect(asaasSub.value).toBe(150);
    expect(sub).toMatchObject({ status: "active", valueCents: 15_000, customValueCents: 15_000 });
    const [first] = await withStore(s.storeId, (tx) => tx.select().from(orders).where(eq(orders.publicId, publicId)));
    expect([first!.totalCents, first!.customPrice]).toEqual([15_000, true]);
    const msgs = bodies(s);
    expect(msgs[0]!.dados).toMatchObject({ valor_centavos: 15_000, valor_personalizado: true });
    expect(msgs[1]!.dados).toMatchObject({ valor_centavos: 15_000, valor_personalizado: true, app_code: "plus_mensal" });
    // Renovação: o pedido do ciclo sai com o valor combinado.
    const next = s.fake.chargeCycle(sub.asaasSubscriptionId!, "CONFIRMED");
    await webhook(s, next.id);
    await runAll();
    const cycle = (await ordersOf(s.storeId)).at(-1)!;
    expect([cycle.renewal, cycle.status, cycle.totalCents, cycle.customPrice]).toEqual([true, "paid", 15_000, true]);
    expect(bodies(s).filter((m) => m.tipo === "pagamento.confirmado").at(-1)!.dados).toMatchObject({ renovacao: true, valor_centavos: 15_000, valor_personalizado: true });
    const [row] = await runAction(listSubscriptions, panel(s.storeId), {});
    expect(row).toMatchObject({ valueCents: 15_000, customValue: true, offerPriceCents: 23_700 });
    const detail = await runAction(getOrderDetail, panel(s.storeId), { id: cycle.id });
    expect(detail.customPrice).toEqual({ offerPriceCents: 23_700 });
  });

  test("Pix: a assinatura nasce no Asaas com o valor combinado", async () => {
    const s = await seedShop();
    await allowCustom(s);
    const r = await runAction(createPayment, api(s.storeId), pay({ valor_centavos: 12_000 }));
    await startCheckout({ storeId: s.storeId }, startInput("plus-mensal", sessionOf(r.url), { method: "pix", renew: true, expectedTotalCents: 12_000 }));
    const charge = [...s.fake.payments.values()].find((p) => p.billingType === "PIX")!;
    expect(charge.value).toBe(120);
    s.fake.setStatus(charge.id, "RECEIVED");
    await webhook(s, charge.id);
    await runAll();
    const [sub] = await subsOf(s.storeId);
    expect(sub).toMatchObject({ status: "active", valueCents: 12_000, customValueCents: 12_000 });
    expect(s.fake.subscriptions.get(sub!.asaasSubscriptionId!)).toMatchObject({ billingType: "PIX", value: 120 });
  });

  test("POST /assinaturas/valor: muda só as próximas cobranças (a já gerada fica), idempotente; null volta ao preço da oferta", async () => {
    const s = await seedShop();
    await allowCustom(s);
    const { sub } = await cardSubscription(s);
    await expect(setPrice(s, sub.publicId, 15_000, "outra")).rejects.toMatchObject({ code: "not_found" });
    await expect(setPrice(s, sub.publicId, 499)).rejects.toMatchObject({ code: "invalid_input", message: SUBSCRIPTION_CUSTOM_PRICE_RANGE_MESSAGE });
    await expect(setPrice(s, sub.publicId, 23_701)).rejects.toMatchObject({ code: "invalid_input", message: SUBSCRIPTION_CUSTOM_PRICE_RANGE_MESSAGE });
    // O Asaas já gerou a cobrança do próximo ciclo (pendente) antes da mudança: ela fica com o valor antigo.
    const pending = s.fake.chargeCycle(sub.asaasSubscriptionId!, "PENDING", asaasDueDate(sub.nextDueAt!));
    await webhook(s, pending.id, "PAYMENT_CREATED");
    const out = await setPrice(s, sub.publicId, 15_000);
    expect(out).toEqual({
      status: "atualizada",
      valor_centavos: 15_000,
      valor_personalizado: true,
      valor_oferta_centavos: 23_700,
      a_partir_de: addCycle(sub.nextDueAt!, "monthly").toISOString(),
    });
    expect(await setPrice(s, sub.publicId, 15_000)).toEqual(out);
    const jobs = await t.ownerDb.select().from(job).where(and(eq(job.type, "app_subscription_change"), eq(job.storeId, s.storeId)));
    expect(jobs.map((j) => (j.payload as { mode: string }).mode)).toEqual(["price"]);
    await runAll();
    const put = s.fake.calls.filter((c) => c.method === "PUT").at(-1)!;
    expect(put.body).toMatchObject({ value: 150, updatePendingPayments: false });
    expect(s.fake.subscriptions.get(sub.asaasSubscriptionId!)!.value).toBe(150);
    expect(s.fake.payments.get(pending.id)!.value).toBe(237);
    let [now] = await subsOf(s.storeId);
    expect(now).toMatchObject({ valueCents: 15_000, customValueCents: 15_000, syncedChangeVersion: now!.changeVersion });
    expect(now!.previousValues.map((e) => e.cents)).toEqual([23_700]);
    // A cobrança já gerada é paga pelo valor de antes: libera (o pedido do ciclo cobra os R$ 237,00).
    s.fake.setStatus(pending.id, "CONFIRMED");
    await webhook(s, pending.id);
    await runAll();
    const paidOld = (await ordersOf(s.storeId)).find((o) => o.renewal)!;
    expect([paidOld.status, paidOld.totalCents, paidOld.customPrice]).toEqual(["paid", 23_700, false]);
    // A seguinte já sai com o valor novo.
    const nextCharge = s.fake.chargeCycle(sub.asaasSubscriptionId!, "CONFIRMED", asaasDueDate(addCycle(sub.nextDueAt!, "monthly")));
    expect(nextCharge.value).toBe(150);
    await webhook(s, nextCharge.id);
    await runAll();
    const paidNew = (await ordersOf(s.storeId)).at(-1)!;
    expect([paidNew.status, paidNew.totalCents, paidNew.customPrice]).toEqual(["paid", 15_000, true]);
    // Sem valor personalizado: de volta ao preço da oferta (permitido mesmo com a opção desligada).
    await allowCustom(s, false);
    await expect(setPrice(s, sub.publicId, 14_000)).rejects.toMatchObject({ message: SUBSCRIPTION_CUSTOM_PRICE_OFFER_MESSAGE });
    expect(await setPrice(s, sub.publicId, null)).toMatchObject({ valor_centavos: 23_700, valor_personalizado: false });
    await runAll();
    expect(s.fake.subscriptions.get(sub.asaasSubscriptionId!)!.value).toBe(237);
    [now] = await subsOf(s.storeId);
    expect(now).toMatchObject({ valueCents: 23_700, customValueCents: null });
    expect(now!.previousValues.map((e) => e.cents)).toEqual([23_700, 15_000]);
    // Pela rota HTTP: chave obrigatória, como os outros endpoints.
    const res = await priceRoute(new Request("https://loja.exemplo/api/integracao/v1/assinaturas/valor", { method: "POST", body: "{}" }));
    expect(res.status).toBe(401);
  });

  test("duas mudanças seguidas: a cobrança gerada antes das duas vale pelo valor de quando foi gerada", async () => {
    const s = await seedShop();
    await allowCustom(s);
    const { sub } = await cardSubscription(s);
    // O Asaas gera a cobrança do próximo ciclo (R$ 237,00), mas o aviso dela só chega depois das duas mudanças.
    const old = s.fake.chargeCycle(sub.asaasSubscriptionId!, "CONFIRMED", asaasDueDate(sub.nextDueAt!));
    expect(old.value).toBe(237);
    await setPrice(s, sub.publicId, 15_000);
    await runAll();
    await setPrice(s, sub.publicId, 12_000);
    await runAll();
    await webhook(s, old.id);
    await runAll();
    const cycle = (await ordersOf(s.storeId)).find((o) => o.renewal)!;
    expect([cycle.status, cycle.totalCents, cycle.customPrice]).toEqual(["paid", 23_700, false]);
    expect(bodies(s).filter((m) => m.tipo === "pagamento.confirmado").at(-1)!.dados).toMatchObject({ renovacao: true, valor_centavos: 23_700 });
  });

  test("o valor anterior não vale para ciclos futuros: cobrança fora da janela com valor acima do contratado não vira pedido", async () => {
    const s = await seedShop();
    await allowCustom(s);
    const { sub } = await cardSubscription(s);
    await setPrice(s, sub.publicId, 15_000);
    await runAll();
    const before = (await ordersOf(s.storeId)).length;
    // Uma cobrança de três ciclos à frente com o valor de antes da mudança (que só valia para a já gerada).
    const far = s.fake.chargeCycle(sub.asaasSubscriptionId!, "CONFIRMED", asaasDueDate(addCycle(addCycle(addCycle(sub.nextDueAt!, "monthly"), "monthly"), "monthly")));
    s.fake.payments.get(far.id)!.value = 237;
    expect(await webhook(s, far.id)).toEqual({ status: 200 });
    await runAll();
    expect((await ordersOf(s.storeId)).length).toBe(before);
    const known = await withStore(s.storeId, (tx) => tx.select().from(payment).where(eq(payment.providerId, far.id)));
    expect(known).toHaveLength(0);
    // A do próximo ciclo, gerada depois da mudança, sai com o valor novo e vira pedido normalmente.
    const next = s.fake.chargeCycle(sub.asaasSubscriptionId!, "CONFIRMED", asaasDueDate(sub.nextDueAt!));
    expect(next.value).toBe(150);
    await webhook(s, next.id);
    await runAll();
    expect((await ordersOf(s.storeId)).at(-1)).toMatchObject({ status: "paid", totalCents: 15_000, customPrice: true });
  });

  test("troca de plano: com troca agendada não muda o valor; downgrade compara pelo preço da oferta e volta ao preço; upgrade também", async () => {
    const s = await seedShop();
    await allowCustom(s);
    const mk = (slug: string, appCode: string, priceCents: number) =>
      runAction(createOffer, panel(s.storeId), { slug, name: `Plano ${slug}`, delivery: "app", appCode, productIds: [], priceCents, methods: ["pix", "card"], pixMode: "asaas" });
    const start = await mk("start-mensal", "start_mensal", 19_000);
    const firma = await mk("firma-mensal", "firma_mensal", 59_700);
    for (const o of [start, firma]) await runAction(setOfferAppBilling, panel(s.storeId), { id: o.id, cycle: "monthly", recurrence: "optional", quantity: null, pairOfferId: null });
    const { sub } = await customCardSubscription(s);
    // Start (R$ 190) é menor que o Plus (R$ 237), mesmo acima do valor combinado (R$ 150): é downgrade.
    const change = (oferta: string) => runAction(apiChangeSubscription, api(s.storeId), { conta: "escritorio-9", assinatura: sub.publicId, oferta });
    expect((await change("start-mensal")).status).toBe("agendada");
    await expect(setPrice(s, sub.publicId, 14_000)).rejects.toMatchObject({ message: SUBSCRIPTION_PENDING_CHANGE_MESSAGE });
    await runAll();
    expect(bodies(s).filter((m) => m.tipo === "assinatura.alterada").at(-1)!.dados).toMatchObject({ app_code: "start_mensal", valor_centavos: 19_000, valor_personalizado: false });
    // Desfazer volta o valor combinado no Asaas.
    expect((await change("plus-mensal")).status).toBe("desfeita");
    await runAll();
    expect(s.fake.subscriptions.get(sub.asaasSubscriptionId!)!.value).toBe(150);
    expect(bodies(s).filter((m) => m.tipo === "assinatura.alterada").at(-1)!.dados).toMatchObject({ app_code: "plus_mensal", valor_centavos: 15_000, valor_personalizado: true });
    // Downgrade aplicado na próxima cobrança: preço da oferta nova, sem valor personalizado.
    await change("start-mensal");
    await runAll();
    const next = s.fake.chargeCycle(sub.asaasSubscriptionId!, "CONFIRMED", asaasDueDate(sub.nextDueAt!));
    expect(next.value).toBe(190);
    await webhook(s, next.id);
    let [now] = await subsOf(s.storeId);
    expect(now).toMatchObject({ offerId: start.id, valueCents: 19_000, customValueCents: null });
    expect((await ordersOf(s.storeId)).at(-1)).toMatchObject({ totalCents: 19_000, customPrice: false });
    // Upgrade a partir de um valor combinado também volta ao preço da oferta nova.
    await runAction(setOfferAppBilling, panel(s.storeId), { id: start.id, cycle: "monthly", recurrence: "optional", quantity: null, pairOfferId: null, allowCustomPrice: true });
    await setPrice(s, sub.publicId, 10_000);
    await runAll();
    const r = await runAction(createPayment, api(s.storeId), pay({ oferta: "firma-mensal", upgrade: { valor_centavos: 30_000, assinatura: sub.publicId } }));
    const started = await startCheckout({ storeId: s.storeId }, startInput("firma-mensal", sessionOf(r.url), { expectedTotalCents: 30_000 }), { cardTicketKey: TICKET_KEY });
    expect((await payWithCard({ storeId: s.storeId }, cardInput(started.publicId))).status).toBe("approved");
    await runAll();
    [now] = await subsOf(s.storeId);
    expect(now).toMatchObject({ offerId: firma.id, valueCents: 59_700, customValueCents: null });
    expect(s.fake.subscriptions.get(sub.asaasSubscriptionId!)!.value).toBe(597);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Testes de segurança e confiabilidade (revisão PR #59 — achados 1 a 18)

describe("revisão de segurança: cartão, assinaturas, troca de conta e ciclos", () => {
  test("item 1: falha no GET /subscriptions/{id}/payments (429 e 404) após POST ok persiste id remoto e reconcilia sem duplicar assinatura", async () => {
    for (const status of [429, 404] as const) {
      const s = await seedShop();
      const r = await runAction(createPayment, api(s.storeId), pay());
      const started = await startCheckout(
        { storeId: s.storeId },
        startInput("plus-mensal", sessionOf(r.url), { renew: true, expectedTotalCents: 23_700 }),
        { cardTicketKey: TICKET_KEY },
      );
      const ticket = verifyCardTicket(started.cardTicket!, TICKET_KEY)!;
      const t0 = new Date("2026-12-01T12:00:00Z");

      // POST /subscriptions passa, mas GET das cobranças falha com 429 ou 404.
      s.fake.fail("GET /subscriptions/", status, `Erro ${status}`);
      const firstTry = await payWithCard({ storeId: s.storeId, subscription: ticket.subscription }, cardInput(started.publicId), { now: () => t0 });
      expect(firstTry.status).toBe("unknown");
      expect(s.fake.subscriptions.size).toBe(1);
      const [remoteSub] = [...s.fake.subscriptions.values()];
      const [att] = await withStore(s.storeId, (tx) => tx.select().from(cardAttempt));
      expect(att!.asaasSubscriptionId).toBe(remoteSub!.id);
      expect(att!.errorMessage).toBe("resultado_desconhecido");

      // Retentativa imediata (< 2 min) com outra chave é bloqueada (sem segundo POST).
      await expect(
        payWithCard({ storeId: s.storeId, subscription: ticket.subscription }, cardInput(started.publicId), { now: () => new Date(t0.getTime() + 30_000) }),
      ).rejects.toThrow(BUSY_MESSAGE);
      expect(s.fake.subscriptions.size).toBe(1);

      // Depois da janela de bloqueio (> 2 min), reconcilia a assinatura existente e liquida o pedido sem criar 2ª assinatura.
      s.fake.clearFailures();
      const secondTry = await payWithCard({ storeId: s.storeId, subscription: ticket.subscription }, cardInput(started.publicId), {
        now: () => new Date(t0.getTime() + 3 * 60_000),
      });
      expect(secondTry.status).toBe("approved");
      expect(s.fake.subscriptions.size).toBe(1);
    }
  });

  test("item 2: cancelar assinatura pending durante 1ª cobrança agenda DELETE no webhook/ativação e checkout não reaproveita nem renova bilhete", async () => {
    const s = await seedShop();
    const r = await runAction(createPayment, api(s.storeId), pay());
    const sid = sessionOf(r.url);
    const started = await startCheckout({ storeId: s.storeId }, startInput("plus-mensal", sid, { renew: true, expectedTotalCents: 23_700 }), {
      cardTicketKey: TICKET_KEY,
    });
    const [sub] = await subsOf(s.storeId);
    expect(sub!.status).toBe("pending");

    // Vendedor cancela a assinatura enquanto ainda está pending (sem asaasSubscriptionId).
    await runAction(panelCancelSubscription, panel(s.storeId), { id: sub!.id });
    const [cancelledSub] = await subsOf(s.storeId);
    expect(cancelledSub!.status).toBe("cancelled");

    // Checkout com a mesma sessão NÃO reaproveita o pedido da assinatura cancelada (cria pedido/assinatura novos).
    const fresh = await startCheckout({ storeId: s.storeId }, startInput("plus-mensal", sid, { renew: true, expectedTotalCents: 23_700 }), {
      cardTicketKey: TICKET_KEY,
    });
    expect(fresh.publicId).not.toBe(started.publicId);

    // Mesmo se o pedido original ainda estivesse pending, renovar bilhete de cartão para assinatura cancelada é bloqueado e expira o pedido.
    await t.ownerDb.update(orders).set({ status: "pending" }).where(eq(orders.publicId, started.publicId));
    await expect(renewCardTicket({ storeId: s.storeId }, { publicId: started.publicId, ticket: started.cardTicket }, TICKET_KEY)).rejects.toMatchObject({
      code: "conflict",
    });
    const [expiredOrig] = await withStore(s.storeId, (tx) => tx.select().from(orders).where(eq(orders.publicId, started.publicId)));
    expect(expiredOrig!.status).toBe("expired");

    // Simula a corrida: o cartão já tinha criado a assinatura no Asaas antes do cancelamento e o webhook da 1ª cobrança chega agora.
    await t.ownerDb.update(orders).set({ status: "pending" }).where(eq(orders.publicId, started.publicId));
    const fakeSubRes = await s.fake.fetch("https://api-sandbox.asaas.com/v3/customers", {
      method: "POST",
      headers: { access_token: s.fake.apiKey, "content-type": "application/json" },
      body: JSON.stringify({ name: "Dra. Lima", email: "x@exemplo.com", cpfCnpj: CPF }),
    });
    const cust = (await fakeSubRes.json()) as { id: string };
    const subRes = await s.fake.fetch("https://api-sandbox.asaas.com/v3/subscriptions", {
      method: "POST",
      headers: { access_token: s.fake.apiKey, "content-type": "application/json" },
      body: JSON.stringify({
        customer: cust.id,
        billingType: "CREDIT_CARD",
        value: 237,
        nextDueDate: new Date().toISOString().slice(0, 10),
        cycle: "MONTHLY",
        externalReference: sub!.id,
        creditCard: { holderName: "DRA LIMA", number: cardNumber(), expiryMonth: "08", expiryYear: "2034", ccv: "123" },
        creditCardHolderInfo: { name: "DRA LIMA", email: "x@exemplo.com", cpfCnpj: CPF, postalCode: "01310100", addressNumber: "100", phone: "11987654321" },
        remoteIp: "203.0.113.10",
      }),
    });
    const remoteSub = (await subRes.json()) as { id: string };
    const [firstPay] = [...s.fake.payments.values()].filter((p) => p.subscription === remoteSub.id);
    expect((await webhook(s, firstPay!.id)).status).toBe(200);
    await runAll();
    const [after] = await withStore(s.storeId, (tx) => tx.select().from(appSubscription).where(eq(appSubscription.id, sub!.id)));
    expect(after!.asaasSubscriptionId).toBe(remoteSub.id);
    expect(after!.asaasCancelledAt).not.toBeNull();
    expect(s.fake.subscriptions.get(remoteSub.id)!.deleted).toBe(true);
  });

  test("item 3: asaas_account_key bloqueia troca de conta com assinatura aberta e impede falso cancelamento em conta divergente", async () => {
    const s = await seedShop();
    const { sub } = await cardSubscription(s);
    expect(sub.asaasAccountKey).toBe(`sandbox:wallet:${s.fake.walletId}`);

    // Outra conta Asaas (outra carteira/chave): bloqueada enquanto a assinatura estiver aberta.
    const otherFake = createFakeAsaas({ apiKey: "other-account-key-987654", walletId: "wal_outra_conta" });
    setAsaasFetchForTests(otherFake.fetch);
    await expect(runAction(saveAsaas, panel(s.storeId), { env: "sandbox", apiKey: otherFake.apiKey })).rejects.toThrow(
      ASAAS_ACCOUNT_SWITCH_SUBSCRIPTIONS_MESSAGE,
    );

    // Mesmo cancelada localmente, enquanto `asaasCancelledAt` é nulo, a troca continua bloqueada.
    setAsaasFetchForTests(s.fake.fetch);
    await runAction(panelCancelSubscription, panel(s.storeId), { id: sub.id });
    setAsaasFetchForTests(otherFake.fetch);
    await expect(runAction(saveAsaas, panel(s.storeId), { env: "sandbox", apiKey: otherFake.apiKey })).rejects.toThrow(
      ASAAS_ACCOUNT_SWITCH_SUBSCRIPTIONS_MESSAGE,
    );

    // Simula divergência direta de conta no job de cancelamento: NÃO chama DELETE, NÃO marca asaasCancelledAt e gera alerta.
    await withStore(s.storeId, (tx) =>
      tx.update(appSubscription).set({ asaasAccountKey: "sandbox:wallet:wal_conta_antiga" }).where(eq(appSubscription.id, sub.id)),
    );
    setAsaasFetchForTests(s.fake.fetch);
    const deleteCallsBefore = s.fake.calls.filter((c) => c.method === "DELETE").length;
    const fakeJob = { id: randomUUID(), storeId: s.storeId, type: "app_subscription_cancel", payload: { subscriptionId: sub.id } } as Job;
    await expect(appSubscriptionCancelJob(fakeJob, new AbortController().signal)).rejects.toThrow(/conta Asaas/);
    expect(s.fake.calls.filter((c) => c.method === "DELETE").length).toBe(deleteCallsBefore);
    const [stillUncancelled] = await subsOf(s.storeId);
    expect(stillUncancelled!.asaasCancelledAt).toBeNull();
    const alerts = await withStore(s.storeId, (tx) => tx.select().from(storeAlert).where(eq(storeAlert.kind, "evento_conta_asaas_anterior")));
    expect(alerts.length).toBeGreaterThanOrEqual(1);

    // Restaurando a conta correta e concluindo o cancelamento, a troca de conta passa a ser permitida.
    await withStore(s.storeId, (tx) =>
      tx.update(appSubscription).set({ asaasAccountKey: `sandbox:wallet:${s.fake.walletId}` }).where(eq(appSubscription.id, sub.id)),
    );
    await runAll();
    const [done] = await subsOf(s.storeId);
    expect(done!.asaasCancelledAt).not.toBeNull();
    setAsaasFetchForTests(otherFake.fetch);
    const switched = await runAction(saveAsaas, panel(s.storeId), { env: "sandbox", apiKey: otherFake.apiKey });
    expect(switched.accountChanged).toBe(true);
  });

  test("item 4: corrida entre downgrade agendado e cobrança anterior + reversão de ciclo completa no PUT", async () => {
    const s = await seedShop();
    // Começa no plano anual (237000) para testar downgrade de ciclo (anual → mensal 23700) e reversão (mensal → anual).
    const r = await runAction(createPayment, api(s.storeId), pay({ oferta: "plus-anual" }));
    const started = await startCheckout(
      { storeId: s.storeId },
      startInput("plus-anual", sessionOf(r.url), { renew: true, expectedTotalCents: 237_000 }),
      { cardTicketKey: TICKET_KEY },
    );
    const ticket = verifyCardTicket(started.cardTicket!, TICKET_KEY)!;
    expect((await payWithCard({ storeId: s.storeId, subscription: ticket.subscription }, cardInput(started.publicId))).status).toBe("approved");
    await runAll();
    const [sub] = await subsOf(s.storeId);
    expect([sub!.cycle, sub!.valueCents]).toEqual(["yearly", 237_000]);

    // 1. Agenda downgrade anual → mensal (changeVersion = 1, syncedChangeVersion = 0).
    await runAction(apiChangeSubscription, api(s.storeId), { conta: "escritorio-9", assinatura: sub!.publicId, oferta: "plus-mensal" });
    // ANTES de o job rodar o PUT no Asaas, chega uma cobrança ainda no preço antigo (237000): NÃO consome pendingOfferId!
    const oldCycle = s.fake.chargeCycle(sub!.asaasSubscriptionId!, "CONFIRMED", "2027-12-01");
    expect((await webhook(s, oldCycle.id)).status).toBe(200);
    let [cur] = await subsOf(s.storeId);
    expect([cur!.offerId, cur!.pendingOfferId, cur!.valueCents]).toEqual([s.anual.id, s.mensal.id, 237_000]);
    expect((await ordersOf(s.storeId)).at(-1)).toMatchObject({ offerId: s.anual.id, totalCents: 237_000 });

    // Agora o job roda e sincroniza no Asaas (value: 237, cycle: MONTHLY).
    await runAll();
    expect(s.fake.subscriptions.get(sub!.asaasSubscriptionId!)).toMatchObject({ value: 237, cycle: "MONTHLY" });
    [cur] = await subsOf(s.storeId);
    expect([cur!.changeVersion, cur!.syncedChangeVersion, cur!.pendingOfferId]).toEqual([1, 1, s.mensal.id]);

    // 2. Desfaz a troca de ciclo antes da próxima cobrança: PUT precisa mandar `cycle: "YEARLY"` de volta ao Asaas!
    await runAction(apiChangeSubscription, api(s.storeId), { conta: "escritorio-9", assinatura: sub!.publicId, oferta: "plus-anual" });
    await runAll();
    expect(s.fake.subscriptions.get(sub!.asaasSubscriptionId!)).toMatchObject({ value: 2370, cycle: "YEARLY" });
    [cur] = await subsOf(s.storeId);
    expect([cur!.pendingOfferId, cur!.changeVersion, cur!.syncedChangeVersion]).toEqual([null, 2, 2]);
  });

  test("item 5: renovação usa valor contratado (barra valor menor), reconciliação de cartão confere valor e 1º pedido não absorve ciclo futuro", async () => {
    const s = await seedShop();
    const { sub } = await cardSubscription(s);
    // 5a. Cobrança de ciclo já CONFIRMED mas com valor menor (100 reais < 237 contratados): não libera!
    const underpaidCycle = s.fake.chargeCycle(sub.asaasSubscriptionId!, "CONFIRMED", "2027-01-01");
    s.fake.setValue(underpaidCycle.id, 100);
    expect((await webhook(s, underpaidCycle.id)).status).toBe(200);
    await runAll();
    const cycleOrder = (await ordersOf(s.storeId)).find((o) => o.renewal)!;
    expect(cycleOrder.totalCents).toBe(23_700);
    expect(cycleOrder.status).toBe("pending");
    expect(bodies(s).filter((m) => m.tipo === "pagamento.confirmado")).toHaveLength(1);

    // 5b. Reconciliação de cartão com valor menor no Asaas não libera o pedido.
    const r2 = await runAction(createPayment, api(s.storeId), pay({ conta: "escritorio-underpaid" }));
    const started2 = await startCheckout(
      { storeId: s.storeId },
      startInput("plus-mensal", sessionOf(r2.url), { renew: true, expectedTotalCents: 23_700 }),
      { cardTicketKey: TICKET_KEY },
    );
    const ticket2 = verifyCardTicket(started2.cardTicket!, TICKET_KEY)!;
    const t0 = new Date("2026-12-01T14:00:00Z");
    s.fake.fail("GET /subscriptions/", 500, "Falha temporária");
    const firstTry = await payWithCard({ storeId: s.storeId, subscription: ticket2.subscription }, cardInput(started2.publicId), { now: () => t0 });
    expect(firstTry.status).toBe("unknown");
    s.fake.clearFailures();
    // Altera o valor da 1ª cobrança criada no Asaas para abaixo do contratado.
    const sub2Remote = [...s.fake.subscriptions.values()].find((x) => x.externalReference === ticket2.subscription!.id)!;
    const pay2 = [...s.fake.payments.values()].find((p) => p.subscription === sub2Remote.id)!;
    s.fake.setValue(pay2.id, 50);
    await expect(
      payWithCard({ storeId: s.storeId, subscription: ticket2.subscription }, cardInput(started2.publicId), {
        now: () => new Date(t0.getTime() + 3 * 60_000),
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    const [order2] = await withStore(s.storeId, (tx) => tx.select().from(orders).where(eq(orders.publicId, started2.publicId)));
    expect(order2!.status).toBe("pending");

    // 5c. Cobrança com vencimento de outro ciclo (35 dias depois) não cai no 1º pedido só porque `first.paidAt` é nulo.
    // Em assinatura `pending`, cobrança PENDING fora da janela do 1º pedido é ignorada; cobrança CONFIRMED cria ciclo, ativa e anuncia.
    const futurePending = s.fake.chargeCycle(sub2Remote.id, "PENDING", "2027-02-05");
    expect((await webhook(s, futurePending.id)).status).toBe(200);
    const [pendingRow] = await withStore(s.storeId, (tx) => tx.select().from(payment).where(eq(payment.providerId, futurePending.id)));
    expect(pendingRow).toBeUndefined();
    const futureConfirmed = s.fake.chargeCycle(sub2Remote.id, "CONFIRMED", "2027-02-06");
    expect((await webhook(s, futureConfirmed.id)).status).toBe(200);
    await runAll();
    const [payRow] = await withStore(s.storeId, (tx) => tx.select().from(payment).where(eq(payment.providerId, futureConfirmed.id)));
    expect(payRow!.orderId).not.toBe(order2!.id);
    const [sub2Now] = await withStore(s.storeId, (tx) => tx.select().from(appSubscription).where(eq(appSubscription.id, ticket2.subscription!.id)));
    expect(sub2Now!.status).toBe("active");
    expect(bodies(s).some((m) => m.tipo === "assinatura.criada" && m.dados.assinatura === sub2Now!.publicId)).toBe(true);
  });

  test("item 6: reconciliação periódica segura de assinaturas Pix roteia cobrança PENDING perdida de forma idempotente", async () => {
    const s = await seedShop();
    const r = await runAction(createPayment, api(s.storeId), pay());
    await startCheckout({ storeId: s.storeId }, startInput("plus-mensal", sessionOf(r.url), { method: "pix", renew: true, expectedTotalCents: 23_700 }));
    const firstPix = [...s.fake.payments.values()].find((p) => p.billingType === "PIX")!;
    s.fake.setStatus(firstPix.id, "RECEIVED");
    expect((await webhook(s, firstPix.id)).status).toBe(200);
    await runAll();
    // O Asaas criou a cobrança PENDING do próximo ciclo, mas simulamos que PAYMENT_CREATED NÃO chegou.
    expect((await ordersOf(s.storeId)).filter((o) => o.renewal)).toHaveLength(0);
    const firstRec = await reconcileStorePixSubscriptions(s.storeId);
    expect(firstRec).toEqual({ checked: 1, routed: 1 });
    expect((await ordersOf(s.storeId)).filter((o) => o.renewal)).toHaveLength(1);
    const pixJobs1 = await t.ownerDb.select().from(job).where(and(eq(job.type, "app_subscription_pix"), eq(job.storeId, s.storeId)));
    expect(pixJobs1).toHaveLength(1);
    // Rodar a reconciliação de novo é totalmente idempotente (não duplica pedido nem job de e-mail).
    await reconcileStorePixSubscriptions(s.storeId);
    expect((await ordersOf(s.storeId)).filter((o) => o.renewal)).toHaveLength(1);
    const pixJobs2 = await t.ownerDb.select().from(job).where(and(eq(job.type, "app_subscription_pix"), eq(job.storeId, s.storeId)));
    expect(pixJobs2).toHaveLength(1);
  });

  test("item 7: FK composta app_subscription_customer_fk impede referenciar customer de outra loja", async () => {
    const s = await seedShop();
    const { storeId: otherStore } = await seedStore("Loja B");
    const [otherCustomer] = await t.ownerDb
      .insert(customer)
      .values({ storeId: otherStore, name: "Outro", email: "outro@exemplo.com", phone: "11999998888" })
      .returning();
    const r = await runAction(createPayment, api(s.storeId), pay());
    const out = await runAction(checkoutStart, pub(s.storeId), startInput("plus-mensal", sessionOf(r.url), { method: "pix", expectedTotalCents: 23_700 }));
    let pgErr: { code?: string; constraint_name?: string } | undefined;
    try {
      await t.ownerDb.insert(appSubscription).values({
        storeId: s.storeId,
        publicId: `ass_${randomUUID().slice(0, 12)}`,
        offerId: s.mensal.id,
        account: "conta-x",
        customerId: otherCustomer!.id,
        firstOrderId: out.orderId,
        method: "pix",
        cycle: "monthly",
        valueCents: 23_700,
      });
    } catch (e) {
      pgErr = (e as { cause?: { code?: string; constraint_name?: string } }).cause ?? (e as { code?: string; constraint_name?: string });
    }
    expect(pgErr?.code).toBe("23503");
    expect(pgErr?.constraint_name).toBe("app_subscription_customer_fk");
  });

  test("item 8: estorno e chargeback após cancelamento/404 da assinatura no Asaas continuam sendo aplicados", async () => {
    const s = await seedShop();
    const { sub, publicId } = await cardSubscription(s);
    const [payRow] = await withStore(s.storeId, (tx) => tx.select().from(payment));
    // Assinatura cancelada e GET /subscriptions/{id} agora retorna 404.
    await runAction(apiCancelSubscription, api(s.storeId), { conta: "escritorio-9", assinatura: sub.publicId });
    await runAll();
    s.fake.fail(`GET /subscriptions/${sub.asaasSubscriptionId}`, 404, "Assinatura não encontrada", "not_found");
    // Estorno no Asaas chega pelo webhook: NÃO é descartado com 200.
    s.fake.refundExternally(payRow!.providerId!);
    expect((await webhook(s, payRow!.providerId!, "PAYMENT_REFUNDED")).status).toBe(200);
    await runAll();
    const [order] = await withStore(s.storeId, (tx) => tx.select().from(orders).where(eq(orders.publicId, publicId)));
    expect(order!.status).toBe("refunded");
    expect(bodies(s).some((m) => m.tipo === "pagamento.reembolsado")).toBe(true);
  });

  test("item 9: upgrade reembolsado ou contestado antes do job não altera assinatura no Asaas", async () => {
    const s = await seedShop();
    const firma = await runAction(createOffer, panel(s.storeId), {
      slug: "firma-mensal",
      name: "Plano firma-mensal",
      delivery: "app",
      appCode: "firma_mensal",
      productIds: [],
      priceCents: 59_700,
      methods: ["pix", "card"],
      pixMode: "asaas",
    });
    await runAction(setOfferAppBilling, panel(s.storeId), { id: firma.id, cycle: "monthly", recurrence: "optional", quantity: null, pairOfferId: null });
    const { sub } = await cardSubscription(s);
    const r = await runAction(createPayment, api(s.storeId), pay({ oferta: "firma-mensal", upgrade: { valor_centavos: 18_000, assinatura: sub.publicId } }));
    const started = await startCheckout({ storeId: s.storeId }, startInput("firma-mensal", sessionOf(r.url), { expectedTotalCents: 18_000 }), {
      cardTicketKey: TICKET_KEY,
    });
    expect((await payWithCard({ storeId: s.storeId }, cardInput(started.publicId))).status).toBe("approved");
    // Roda só deliver_order (que enfileira app_subscription_change), sem rodar app_subscription_change ainda.
    await runJobs(["deliver_order"]);
    // Pedido de upgrade é reembolsado antes de app_subscription_change executar (paidAt continua preenchido, mas status = refunded).
    await t.ownerDb.update(orders).set({ status: "refunded" }).where(eq(orders.publicId, started.publicId));
    await runAll();
    expect(s.fake.subscriptions.get(sub.asaasSubscriptionId!)!.value).toBe(237);
    const [after] = await subsOf(s.storeId);
    expect([after!.offerId, after!.valueCents]).toEqual([s.mensal.id, 23_700]);
    expect(bodies(s).filter((m) => m.tipo === "assinatura.alterada")).toHaveLength(0);
  });

  test("item 10: corrida em appSubscriptionStartJob remove assinatura excedente; appSubscriptionPixJob respeita AbortSignal e não reenvia SMTP", async () => {
    const s = await seedShop();
    const r = await runAction(createPayment, api(s.storeId), pay());
    await startCheckout({ storeId: s.storeId }, startInput("plus-mensal", sessionOf(r.url), { method: "pix", renew: true, expectedTotalCents: 23_700 }));
    const firstPix = [...s.fake.payments.values()].find((p) => p.billingType === "PIX")!;
    s.fake.setStatus(firstPix.id, "RECEIVED");
    expect((await webhook(s, firstPix.id)).status).toBe(200);
    const [sub] = await subsOf(s.storeId);

    // Duas execuções concorrentes de appSubscriptionStartJob: ao final só UMA assinatura segue ativa no Asaas.
    const j1 = { id: randomUUID(), storeId: s.storeId, type: "app_subscription_start", payload: { subscriptionId: sub!.id } } as Job;
    const j2 = { id: randomUUID(), storeId: s.storeId, type: "app_subscription_start", payload: { subscriptionId: sub!.id } } as Job;
    await Promise.all([appSubscriptionStartJob(j1, new AbortController().signal), appSubscriptionStartJob(j2, new AbortController().signal)]);
    const aliveInAsaas = [...s.fake.subscriptions.values()].filter((x) => !x.deleted);
    expect(aliveInAsaas).toHaveLength(1);
    const [active] = await subsOf(s.storeId);
    expect(active!.asaasSubscriptionId).toBe(aliveInAsaas[0]!.id);

    // Cria cobrança de ciclo Pix para testar AbortSignal e marca renewal_email_sent_at.
    const cycle = [...s.fake.payments.values()].find((p) => p.subscription === active!.asaasSubscriptionId)!;
    expect((await webhook(s, cycle.id, "PAYMENT_CREATED")).status).toBe(200);
    const cycleOrder = (await ordersOf(s.storeId)).find((o) => o.renewal)!;
    const pixJob = { id: randomUUID(), storeId: s.storeId, type: "app_subscription_pix", payload: { orderId: cycleOrder.id, dueDate: cycle.dueDate } } as Job;

    // AbortSignal já abortado: falha sem enviar e-mail.
    const aborted = new AbortController();
    aborted.abort(new Error("cancelado"));
    await expect(appSubscriptionPixJob(pixJob, aborted.signal)).rejects.toThrow("cancelado");
    expect(outbox).toHaveLength(0);

    // 1ª execução envia e persiste renewal_email_sent_at; 2ª execução não reenvia.
    await appSubscriptionPixJob(pixJob, new AbortController().signal);
    expect(outbox).toHaveLength(1);
    const [afterSend] = await withStore(s.storeId, (tx) => tx.select().from(orders).where(eq(orders.id, cycleOrder.id)));
    expect(afterSend!.renewalEmailSentAt).not.toBeNull();
    await appSubscriptionPixJob(pixJob, new AbortController().signal);
    expect(outbox).toHaveLength(1);
  });

  test("item 11: ciclo antigo pago depois não limpa overdue posterior nem empurra nextDueAt; retentativa de aviso preserva oferta/ciclo originais", async () => {
    const s = await seedShop();
    // 1º aviso (pagamento.confirmado) recebe 200; 2º (assinatura.criada) falha com 500 para testar retentativa após troca de oferta/ciclo.
    app.plan(s.path, [200, 500]);
    const { sub } = await cardSubscription(s);
    const origNextDue = sub.nextDueAt!;

    // Retentativa de assinatura.criada após mudança da assinatura para anual: ainda envia plus_mensal / mensal (snapshot).
    await withStore(s.storeId, (tx) => tx.update(appSubscription).set({ offerId: s.anual.id, cycle: "yearly", valueCents: 237_000 }).where(eq(appSubscription.id, sub.id)));
    clock.now = new Date(clock.now.getTime() + 120_000);
    await runAll();
    const createdNotices = bodies(s).filter((m) => m.tipo === "assinatura.criada");
    expect(createdNotices.length).toBeGreaterThanOrEqual(2);
    expect(createdNotices.at(-1)!.dados).toMatchObject({ app_code: "plus_mensal", ciclo: "mensal" });

    // Restaura ciclo mensal para testar ciclos vencidos fora de ordem.
    await withStore(s.storeId, (tx) => tx.update(appSubscription).set({ offerId: s.mensal.id, cycle: "monthly", valueCents: 23_700 }).where(eq(appSubscription.id, sub.id)));
    const jan = s.fake.chargeCycle(sub.asaasSubscriptionId!, "OVERDUE", "2027-01-01");
    const feb = s.fake.chargeCycle(sub.asaasSubscriptionId!, "OVERDUE", "2027-02-01");
    expect((await webhook(s, jan.id)).status).toBe(200);
    expect((await webhook(s, feb.id)).status).toBe(200);
    await runAll();
    let [cur] = await subsOf(s.storeId);
    expect(cur!.status).toBe("overdue");

    // Pagar janeiro (ciclo antigo) enquanto fevereiro segue vencido: NÃO volta para active nem empurra nextDueAt!
    s.fake.setStatus(jan.id, "CONFIRMED");
    expect((await webhook(s, jan.id)).status).toBe(200);
    await runAll();
    [cur] = await subsOf(s.storeId);
    expect(cur!.status).toBe("overdue");
    expect(cur!.nextDueAt!.toISOString()).toBe(origNextDue.toISOString());
  });

  test("item 13: erros do provedor não vazam PII no cartão (cardErrorResponse, ensureAsaasCustomer) nem no postMessage (safeEmbedError)", async () => {
    // cardErrorResponse nunca ecoa mensagem de provider_error.
    const resp = cardErrorResponse(new ActionError("provider_error", "Erro Asaas: CPF 52998224725 e-mail fulano@exemplo.com"));
    expect(resp.status).toBe(502);
    expect(JSON.stringify(resp.body)).not.toContain("52998224725");
    expect(JSON.stringify(resp.body)).not.toContain("fulano@exemplo.com");

    // ensureAsaasCustomer não ecoa texto livre do Asaas (fora celular).
    const s = await seedShop();
    const r = await runAction(createPayment, api(s.storeId), pay());
    const out = await runAction(checkoutStart, pub(s.storeId), startInput("plus-mensal", sessionOf(r.url), { method: "pix", expectedTotalCents: 23_700 }));
    const [o] = await withStore(s.storeId, (tx) => tx.select().from(orders).where(eq(orders.id, out.orderId)));
    s.fake.fail("POST /customers", 400, "CPF 52998224725 rejeitado para dra@exemplo.com", "invalid_cpfCnpj");
    await expect(ensureAsaasCustomer({ storeId: s.storeId }, o!.customerId, { name: "Dra. Lima", phone: "11987654321", cpf: CPF })).rejects.toThrow(
      CUSTOMER_PROVIDER_ERROR_MESSAGE,
    );

    // safeEmbedError mapeia para códigos/mensagens próprios e nunca ecoa texto livre.
    expect(safeEmbedError("Este link de pagamento venceu. Volte ao app e tente de novo.")).toMatchObject({ codigo: "sessao_invalida" });
    expect(safeEmbedError("O valor mudou: confira o resumo")).toMatchObject({ codigo: "valor_alterado" });
    const leaked = safeEmbedError("Asaas 400: cpfCnpj 52998224725 inválido");
    expect(leaked.codigo).toBe("erro_pagamento");
    expect(leaked.mensagem).not.toContain("52998224725");
    expect(leaked.mensagem).not.toContain("Asaas");
  });

  test("item 14: e-mail de renovação Pix usa storeSecretBaseUrl quando a loja tem domínio ativado pelo painel", async () => {
    const s = await seedShop();
    const domain = `painel-${s.storeId.slice(0, 8)}.loja.example.com`;
    await t.ownerDb
      .update(store)
      .set({ domain, domainByPanel: true, domainToken: "t".repeat(32), domainActivatedAt: new Date(), domainProofOkAt: new Date() })
      .where(eq(store.id, s.storeId));
    const r = await runAction(createPayment, api(s.storeId), pay());
    await startCheckout({ storeId: s.storeId }, startInput("plus-mensal", sessionOf(r.url), { method: "pix", renew: true, expectedTotalCents: 23_700 }));
    const firstPix = [...s.fake.payments.values()].find((p) => p.billingType === "PIX")!;
    s.fake.setStatus(firstPix.id, "RECEIVED");
    expect((await webhook(s, firstPix.id)).status).toBe(200);
    await runAll();
    const cycle = [...s.fake.payments.values()].find((p) => p.subscription !== undefined)!;
    expect((await webhook(s, cycle.id, "PAYMENT_CREATED")).status).toBe(200);
    const [pixJob] = await t.ownerDb.select().from(job).where(and(eq(job.type, "app_subscription_pix"), eq(job.storeId, s.storeId)));
    clock.now = new Date(Math.max(clock.now.getTime(), pixJob!.runAt.getTime() + 1000));
    await runAll();
    expect(outbox).toHaveLength(1);
    // Domínio ativado pelo painel: o link do e-mail sai pelo host da plataforma, nunca pelo domínio da loja.
    expect(outbox[0]!.text).toContain("http://localhost:3000/o/");
    expect(outbox[0]!.text).not.toContain(domain);
    expect(outbox[0]!.html).not.toContain(domain);
  });

  test("item 15: regeneratePixRedirectPath preserva embed=1 em sucesso e erro para sessão embutida", () => {
    expect(regeneratePixRedirectPath("ord_123", { embed: true })).toBe("/o/ord_123?embed=1");
    expect(regeneratePixRedirectPath("ord_123", { embed: true, pix: "limite" })).toBe("/o/ord_123?embed=1&pix=limite");
    expect(regeneratePixRedirectPath("ord_123", { embed: true, pix: "erro" })).toBe("/o/ord_123?embed=1&pix=erro");
    expect(regeneratePixRedirectPath("ord_123", { embed: false })).toBe("/o/ord_123");
    expect(regeneratePixRedirectPath("ord_123", { embed: false, pix: "limite" })).toBe("/o/ord_123?pix=limite");
  });

  test("item 17: setOfferAppBilling exige ciclos complementares no par e checkoutAppSession expõe métodos da oferta par", async () => {
    const s = await seedShop();
    const outroMensal = await runAction(createOffer, panel(s.storeId), {
      slug: "pro-mensal",
      name: "Plano pro-mensal",
      delivery: "app",
      appCode: "pro_mensal",
      productIds: [],
      priceCents: 39_700,
      methods: ["pix"],
      pixMode: "asaas",
    });
    const outroAnual = await runAction(createOffer, panel(s.storeId), {
      slug: "pro-anual",
      name: "Plano pro-anual",
      delivery: "app",
      appCode: "pro_anual",
      productIds: [],
      priceCents: 397_000,
      methods: ["pix", "card"],
      pixMode: "asaas",
    });
    await runAction(setOfferAppBilling, panel(s.storeId), { id: outroMensal.id, cycle: "monthly", recurrence: "optional", quantity: null, pairOfferId: null });
    // Mesmo ciclo (mensal + mensal) é rejeitado.
    const outroMensal2 = await runAction(createOffer, panel(s.storeId), {
      slug: "pro-mensal-2",
      name: "Plano pro-mensal-2",
      delivery: "app",
      appCode: "pro_mensal_2",
      productIds: [],
      priceCents: 49_700,
      methods: ["pix"],
      pixMode: "asaas",
    });
    await expect(
      runAction(setOfferAppBilling, panel(s.storeId), { id: outroMensal2.id, cycle: "monthly", recurrence: "optional", quantity: null, pairOfferId: outroMensal.id }),
    ).rejects.toThrow(/ciclo complementar/i);

    // Ciclo complementar (anual + mensal) é aceito e expõe métodos próprios de cada lado.
    await runAction(setOfferAppBilling, panel(s.storeId), { id: outroAnual.id, cycle: "yearly", recurrence: "optional", quantity: null, pairOfferId: outroMensal.id });
    const r = await runAction(createPayment, api(s.storeId), pay({ oferta: "pro-mensal" }));
    const info = await runAction(checkoutAppSession, pub(s.storeId), { slug: "pro-mensal", sessionId: sessionOf(r.url) });
    expect(info.plan.pair?.methods).toEqual(["pix", "card"]);
    const infoReverse = await runAction(checkoutAppSession, pub(s.storeId), { slug: "pro-anual", sessionId: sessionOf(r.url) });
    expect(infoReverse.plan.pair?.methods).toEqual(["pix"]);
  });

  test("r2 bloqueio 1a: estorno do pedido de upgrade durante o PUT não promove assinatura e agenda reversão no Asaas", async () => {
    const s = await seedShop();
    const { sub } = await cardSubscription(s);
    const origDue = sub.nextDueAt!;
    // Cria pedido de upgrade pago (mensal → anual) e dispara job de troca.
    const up = await runAction(createPayment, api(s.storeId), pay({ oferta: "plus-anual", upgrade: { valor_centavos: 5_000, assinatura: sub.publicId } }));
    const upStarted = await startCheckout(
      { storeId: s.storeId },
      startInput("plus-anual", sessionOf(up.url), { method: "pix", expectedTotalCents: 5_000 }),
    );
    const upPix = [...s.fake.payments.values()].find((p) => p.billingType === "PIX" && p.value === 50)!;
    s.fake.setStatus(upPix.id, "RECEIVED");
    expect((await webhook(s, upPix.id)).status).toBe(200);

    const [changeJob] = await t.ownerDb.select().from(job).where(and(eq(job.type, "app_subscription_change"), eq(job.storeId, s.storeId)));
    expect(changeJob).toBeDefined();

    // Simula estorno do pedido de upgrade chegando EXATAMENTE durante o PUT /subscriptions no Asaas.
    const baseFetch = s.fake.fetch;
    let simulated = false;
    setAsaasFetchForTests((async (input: string | URL | Request, init?: RequestInit) => {
      const res = await baseFetch(input, init);
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!simulated && (init?.method ?? "GET") === "PUT" && url.includes("/subscriptions/")) {
        simulated = true;
        await withStore(s.storeId, (tx) => tx.update(orders).set({ status: "refunded" }).where(eq(orders.publicId, upStarted.publicId)));
      }
      return res;
    }) as typeof fetch);
    try {
      await appSubscriptionChangeJob(changeJob!, new AbortController().signal);
    } finally {
      setAsaasFetchForTests(baseFetch);
    }
    expect(simulated).toBe(true);
    // Assinatura local NÃO foi promovida nem enviou `assinatura.alterada` para o anual.
    const [afterAbort] = await subsOf(s.storeId);
    expect([afterAbort!.offerId, afterAbort!.cycle, afterAbort!.valueCents]).toEqual([s.mensal.id, "monthly", 23_700]);
    expect(afterAbort!.changeVersion).toBeGreaterThan(afterAbort!.syncedChangeVersion);
    // Rodar a fila executa a reversão compensatória no Asaas (volta para R$ 237 / MONTHLY e restaura vencimento).
    await t.ownerDb.update(job).set({ status: "done" }).where(eq(job.id, changeJob!.id));
    await runAll();
    const remote = s.fake.subscriptions.get(sub.asaasSubscriptionId!)!;
    expect([remote.value, remote.cycle]).toEqual([237, "MONTHLY"]);
    expect(remote.nextDueDate).toBe(asaasDueDate(origDue));
    expect(bodies(s).filter((m) => m.tipo === "assinatura.alterada")).toHaveLength(0);
  });

  test("r2 bloqueio 1b: serializa app_subscription_change concorrente e resincroniza PUT atrasado sobre versão já sincronizada", async () => {
    const s = await seedShop();
    const r = await runAction(createPayment, api(s.storeId), pay({ oferta: "plus-anual" }));
    const started = await startCheckout(
      { storeId: s.storeId },
      startInput("plus-anual", sessionOf(r.url), { renew: true, expectedTotalCents: 237_000 }),
      { cardTicketKey: TICKET_KEY },
    );
    const ticket = verifyCardTicket(started.cardTicket!, TICKET_KEY)!;
    expect((await payWithCard({ storeId: s.storeId, subscription: ticket.subscription }, cardInput(started.publicId))).status).toBe("approved");
    await runAll();
    const [sub] = await subsOf(s.storeId);

    // Agenda downgrade (v1) e marca um outro job como `running` para a mesma assinatura: v1 deve adiar com erro retentável.
    await runAction(apiChangeSubscription, api(s.storeId), { conta: "escritorio-9", assinatura: sub!.publicId, oferta: "plus-mensal" });
    const [v1Job] = await t.ownerDb.select().from(job).where(and(eq(job.type, "app_subscription_change"), eq(job.storeId, s.storeId)));
    const [blockerJob] = await t.ownerDb
      .insert(job)
      .values({ storeId: s.storeId, type: "app_subscription_change", status: "running", payload: { subscriptionId: sub!.id } })
      .returning();
    await expect(appSubscriptionChangeJob(v1Job!, new AbortController().signal)).rejects.toThrow(/em andamento/);
    await t.ownerDb.delete(job).where(eq(job.id, blockerJob!.id));

    // Simula PUT atrasado de v1 pousando DEPOIS que v2 (reversão anual) já sincronizou (synced_change_version = 2):
    // deve agendar resincronização para v3 restaurar o Asaas ao estado vigente (anual, 2370).
    const baseFetch = s.fake.fetch;
    let injected = false;
    setAsaasFetchForTests((async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!injected && (init?.method ?? "GET") === "PUT" && url.includes("/subscriptions/")) {
        injected = true;
        await withStore(s.storeId, (tx) =>
          tx
            .update(appSubscription)
            .set({ pendingOfferId: null, changeVersion: 2, syncedChangeVersion: 2 })
            .where(eq(appSubscription.id, sub!.id)),
        );
      }
      return baseFetch(input, init);
    }) as typeof fetch);
    try {
      await appSubscriptionChangeJob(v1Job!, new AbortController().signal);
    } finally {
      setAsaasFetchForTests(baseFetch);
    }
    // O PUT atrasado de v1 sobrescreveu o Asaas com 237/MONTHLY...
    expect(s.fake.subscriptions.get(sub!.asaasSubscriptionId!)).toMatchObject({ value: 237, cycle: "MONTHLY" });
    await t.ownerDb.update(job).set({ status: "done" }).where(eq(job.id, v1Job!.id));
    // ...mas o handler detectou e enfileirou v3; ao rodar a fila, o Asaas converge de volta para 2370/YEARLY.
    await runAll();
    expect(s.fake.subscriptions.get(sub!.asaasSubscriptionId!)).toMatchObject({ value: 2370, cycle: "YEARLY" });
    const [finalSub] = await subsOf(s.storeId);
    expect([finalSub!.changeVersion, finalSub!.syncedChangeVersion, finalSub!.offerId]).toEqual([3, 3, s.anual.id]);
  });

  test("r2 importante 2: 404 em uma assinatura Pix não impede reconciliar as demais assinaturas da loja", async () => {
    const s = await seedShop();
    // Cria 2 assinaturas Pix ativas na mesma loja.
    const createdSubs: string[] = [];
    for (const tag of ["a", "b"]) {
      const r = await runAction(createPayment, api(s.storeId), pay({ conta: `conta-rec-${tag}` }));
      await startCheckout({ storeId: s.storeId }, startInput("plus-mensal", sessionOf(r.url), { method: "pix", renew: true, expectedTotalCents: 23_700 }));
      const firstPix = [...s.fake.payments.values()].filter((p) => p.billingType === "PIX" && p.status === "PENDING").at(-1)!;
      s.fake.setStatus(firstPix.id, "RECEIVED");
      expect((await webhook(s, firstPix.id)).status).toBe(200);
      await runAll();
      const all = await subsOf(s.storeId);
      createdSubs.push(all.at(-1)!.asaasSubscriptionId!);
    }
    // Remove a 1ª assinatura diretamente no Asaas (retornará 404).
    s.fake.subscriptions.delete(createdSubs[0]!);
    // Reconciliação deve pular o 404 sem falhar e rotear o ciclo pendente da 2ª assinatura.
    const res = await reconcileStorePixSubscriptions(s.storeId);
    expect(res).toEqual({ checked: 2, routed: 1 });
    expect((await ordersOf(s.storeId)).filter((o) => o.renewal)).toHaveLength(1);
  });

  test("r2 importante 4: nextDueAt avança a partir do maior vencimento quando um ciclo intermediário venceu sem pagamento", async () => {
    const s = await seedShop();
    const { sub } = await cardSubscription(s);
    // Fixa nextDueAt em 2027-01-01; ciclo de 2027-01-01 vence (OVERDUE); ciclo de 2027-02-01 é pago.
    await withStore(s.storeId, (tx) =>
      tx.update(appSubscription).set({ nextDueAt: new Date("2027-01-01T12:00:00Z") }).where(eq(appSubscription.id, sub.id)),
    );
    const overdue = s.fake.chargeCycle(sub.asaasSubscriptionId!, "OVERDUE", "2027-01-01");
    expect((await webhook(s, overdue.id)).status).toBe(200);
    const febPaid = s.fake.chargeCycle(sub.asaasSubscriptionId!, "CONFIRMED", "2027-02-01");
    expect((await webhook(s, febPaid.id)).status).toBe(200);
    await runAll();
    const [after] = await subsOf(s.storeId);
    expect(after!.status).toBe("active");
    // Deve apontar para 2027-03-01 (um mês depois de 2027-02-01), não 2027-02-01!
    expect(after!.nextDueAt!.toISOString().slice(0, 10)).toBe("2027-03-01");
  });

  test("r2 importante 5: repricePendingCycles limpa QR Pix antigo em cache e atualiza com o novo QR", async () => {
    const s = await seedShop();
    const r = await runAction(createPayment, api(s.storeId), pay({ oferta: "plus-anual" }));
    await startCheckout({ storeId: s.storeId }, startInput("plus-anual", sessionOf(r.url), { method: "pix", renew: true, expectedTotalCents: 237_000 }));
    const firstPix = [...s.fake.payments.values()].find((p) => p.billingType === "PIX")!;
    s.fake.setStatus(firstPix.id, "RECEIVED");
    expect((await webhook(s, firstPix.id)).status).toBe(200);
    await runAll();
    const [sub] = await subsOf(s.storeId);
    // Chega ciclo PENDING e gera QR em cache com valor antigo (237000).
    await reconcileStorePixSubscriptions(s.storeId);
    await runAll();
    const renewalOrder = (await ordersOf(s.storeId)).find((o) => o.renewal)!;
    await withStore(s.storeId, (tx) =>
      tx
        .update(payment)
        .set({ pixCopyPaste: "qr-antigo-2370", pixQrImage: "img-antiga" })
        .where(eq(payment.orderId, renewalOrder.id)),
    );
    // Agenda downgrade anual → mensal: ao rodar o PUT, reprecifica o ciclo pendente e substitui o QR antigo!
    await runAction(apiChangeSubscription, api(s.storeId), { conta: "escritorio-9", assinatura: sub!.publicId, oferta: "plus-mensal" });
    await runAll();
    const [updatedPay] = await withStore(s.storeId, (tx) => tx.select().from(payment).where(eq(payment.orderId, renewalOrder.id)));
    expect(updatedPay!.amountCents).toBe(23_700);
    expect(updatedPay!.pixCopyPaste).not.toBe("qr-antigo-2370");
    expect(updatedPay!.pixCopyPaste).toBeTruthy();
  });

  test("r3 bloqueio 1: reversão/resync em assinatura overdue com nextDueAt no passado limita nextDueDate a hoje e converge no Asaas", async () => {
    const s = await seedShop();
    const { sub } = await cardSubscription(s);
    // Coloca assinatura em `overdue` com `nextDueAt` no passado (Asaas v3 rejeita nextDueDate < hoje com 400).
    await withStore(s.storeId, (tx) =>
      tx
        .update(appSubscription)
        .set({ status: "overdue", nextDueAt: new Date("2025-01-10T12:00:00Z") })
        .where(eq(appSubscription.id, sub.id)),
    );
    const up = await runAction(createPayment, api(s.storeId), pay({ oferta: "plus-anual", upgrade: { valor_centavos: 5_000, assinatura: sub.publicId } }));
    const upStarted = await startCheckout(
      { storeId: s.storeId },
      startInput("plus-anual", sessionOf(up.url), { method: "pix", expectedTotalCents: 5_000 }),
    );
    const upPix = [...s.fake.payments.values()].find((p) => p.billingType === "PIX" && p.value === 50)!;
    s.fake.setStatus(upPix.id, "RECEIVED");
    expect((await webhook(s, upPix.id)).status).toBe(200);
    const [changeJob] = await t.ownerDb.select().from(job).where(and(eq(job.type, "app_subscription_change"), eq(job.storeId, s.storeId)));

    // Estorno durante o PUT de upgrade com troca de ciclo (mensal → anual).
    const baseFetch = s.fake.fetch;
    let simulated = false;
    setAsaasFetchForTests((async (input: string | URL | Request, init?: RequestInit) => {
      const res = await baseFetch(input, init);
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!simulated && (init?.method ?? "GET") === "PUT" && url.includes("/subscriptions/")) {
        simulated = true;
        await withStore(s.storeId, (tx) => tx.update(orders).set({ status: "refunded" }).where(eq(orders.publicId, upStarted.publicId)));
      }
      return res;
    }) as typeof fetch);
    try {
      await appSubscriptionChangeJob(changeJob!, new AbortController().signal);
    } finally {
      setAsaasFetchForTests(baseFetch);
    }
    await t.ownerDb.update(job).set({ status: "done" }).where(eq(job.id, changeJob!.id));
    // Reversão deve passar no Asaas falso (que agora valida nextDueDate >= hoje) usando o piso de hoje.
    await runAll();
    const remote = s.fake.subscriptions.get(sub.asaasSubscriptionId!)!;
    expect([remote.value, remote.cycle, remote.nextDueDate]).toEqual([237, "MONTHLY", asaasDueDate()]);
    const [finalSub] = await subsOf(s.storeId);
    expect(finalSub!.syncedChangeVersion).toBe(finalSub!.changeVersion);
  });

  test("r3 importante 2: upgrade com troca de ciclo superado por downgrade ainda não sincronizado restaura nextDueDate no Asaas", async () => {
    const s = await seedShop();
    // Começa no plano anual (237000) com nextDueAt conhecido e agenda downgrade para mensal (23700) durante um PUT de upgrade mensal→anual.
    const { sub } = await cardSubscription(s);
    const origDue = asaasDueDate(sub.nextDueAt!);
    // Cria oferta mais barata para testar downgrade durante o PUT do upgrade.
    const basico = await runAction(createOffer, panel(s.storeId), {
      slug: "basico-mensal",
      name: "Plano básico mensal",
      delivery: "app",
      appCode: "basico_mensal",
      productIds: [],
      priceCents: 9_900,
      methods: ["pix", "card"],
      pixMode: "asaas",
    });
    await runAction(setOfferAppBilling, panel(s.storeId), { id: basico.id, cycle: "monthly", recurrence: "optional", quantity: null, pairOfferId: null });

    const up = await runAction(createPayment, api(s.storeId), pay({ oferta: "plus-anual", upgrade: { valor_centavos: 5_000, assinatura: sub.publicId } }));
    await startCheckout({ storeId: s.storeId }, startInput("plus-anual", sessionOf(up.url), { method: "pix", expectedTotalCents: 5_000 }));
    const upPix = [...s.fake.payments.values()].find((p) => p.billingType === "PIX" && p.value === 50)!;
    s.fake.setStatus(upPix.id, "RECEIVED");
    expect((await webhook(s, upPix.id)).status).toBe(200);
    const [v1Upgrade] = await t.ownerDb.select().from(job).where(and(eq(job.type, "app_subscription_change"), eq(job.storeId, s.storeId)));

    // Durante o PUT de v1 (que joga nextDueDate para +1 ano), entra um downgrade v2 ainda não sincronizado.
    const baseFetch = s.fake.fetch;
    let injected = false;
    setAsaasFetchForTests((async (input: string | URL | Request, init?: RequestInit) => {
      const res = await baseFetch(input, init);
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!injected && (init?.method ?? "GET") === "PUT" && url.includes("/subscriptions/")) {
        injected = true;
        await runAction(apiChangeSubscription, api(s.storeId), { conta: "escritorio-9", assinatura: sub.publicId, oferta: "basico-mensal" });
      }
      return res;
    }) as typeof fetch);
    try {
      await appSubscriptionChangeJob(v1Upgrade!, new AbortController().signal);
    } finally {
      setAsaasFetchForTests(baseFetch);
    }
    await t.ownerDb.update(job).set({ status: "done" }).where(eq(job.id, v1Upgrade!.id));
    await runAll();
    const remote = s.fake.subscriptions.get(sub.asaasSubscriptionId!)!;
    // Deve ter convergido para o básico mensal (99, MONTHLY) E restaurado nextDueDate para origDue (não +1 ano!).
    expect([remote.value, remote.cycle, remote.nextDueDate]).toEqual([99, "MONTHLY", origDue]);
  });

  test("r3 nit 3: repricePendingCycles em assinatura de cartão não chama getPixQrCode", async () => {
    const s = await seedShop();
    const r = await runAction(createPayment, api(s.storeId), pay({ oferta: "plus-anual" }));
    const started = await startCheckout(
      { storeId: s.storeId },
      startInput("plus-anual", sessionOf(r.url), { renew: true, expectedTotalCents: 237_000 }),
      { cardTicketKey: TICKET_KEY },
    );
    const ticket = verifyCardTicket(started.cardTicket!, TICKET_KEY)!;
    expect((await payWithCard({ storeId: s.storeId, subscription: ticket.subscription }, cardInput(started.publicId))).status).toBe("approved");
    await runAll();
    const [sub] = await subsOf(s.storeId);
    // Gera um ciclo PENDING de cartão e dispara downgrade para acionar repricePendingCycles.
    const pendingCardCycle = s.fake.chargeCycle(sub!.asaasSubscriptionId!, "PENDING", "2027-12-01");
    expect((await webhook(s, pendingCardCycle.id)).status).toBe(200);
    const qrCallsBefore = s.fake.calls.filter((c) => c.path.endsWith("/pixQrCode")).length;
    await runAction(apiChangeSubscription, api(s.storeId), { conta: "escritorio-9", assinatura: sub!.publicId, oferta: "plus-mensal" });
    await runAll();
    const qrCallsAfter = s.fake.calls.filter((c) => c.path.endsWith("/pixQrCode")).length;
    expect(qrCallsAfter).toBe(qrCallsBefore);
  });

  test("r4 bloqueio 1: v2 upgrade pago já em running não é descartado quando v1 com troca de ciclo termina e restaura nextDueDate", async () => {
    const s = await seedShop();
    const { sub } = await cardSubscription(s);
    const origDue = asaasDueDate(sub.nextDueAt!);
    const proMensal = await runAction(createOffer, panel(s.storeId), {
      slug: "pro-mensal-r4",
      name: "Plano Pro mensal",
      delivery: "app",
      appCode: "pro_mensal_r4",
      productIds: [],
      priceCents: 39_900,
      methods: ["pix", "card"],
      pixMode: "asaas",
    });
    await runAction(setOfferAppBilling, panel(s.storeId), { id: proMensal.id, cycle: "monthly", recurrence: "optional", quantity: null, pairOfferId: null });

    // v1: upgrade com troca de ciclo (mensal → anual, joga nextDueDate para +1 ano).
    const up1 = await runAction(createPayment, api(s.storeId), pay({ oferta: "plus-anual", upgrade: { valor_centavos: 5_000, assinatura: sub.publicId } }));
    await startCheckout({ storeId: s.storeId }, startInput("plus-anual", sessionOf(up1.url), { method: "pix", expectedTotalCents: 5_000 }));
    const up1Pix = [...s.fake.payments.values()].find((p) => p.billingType === "PIX" && p.value === 50)!;
    s.fake.setStatus(up1Pix.id, "RECEIVED");
    expect((await webhook(s, up1Pix.id)).status).toBe(200);
    const [v1Job] = await t.ownerDb.select().from(job).where(and(eq(job.type, "app_subscription_change"), eq(job.storeId, s.storeId)));

    // Durante o PUT de v1, chega v2 (upgrade pago mesmo ciclo → 399) e Worker B já reivindicou v2 (`status = 'running'`).
    const baseFetch = s.fake.fetch;
    let v2JobId = "";
    setAsaasFetchForTests((async (input: string | URL | Request, init?: RequestInit) => {
      const res = await baseFetch(input, init);
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!v2JobId && (init?.method ?? "GET") === "PUT" && url.includes("/subscriptions/")) {
        const up2 = await runAction(createPayment, api(s.storeId), pay({ oferta: "pro-mensal-r4", upgrade: { valor_centavos: 8_000, assinatura: sub.publicId } }));
        await startCheckout({ storeId: s.storeId }, startInput("pro-mensal-r4", sessionOf(up2.url), { method: "pix", expectedTotalCents: 8_000 }));
        const up2Pix = [...s.fake.payments.values()].find((p) => p.billingType === "PIX" && p.value === 80)!;
        s.fake.setStatus(up2Pix.id, "RECEIVED");
        expect((await webhook(s, up2Pix.id)).status).toBe(200);
        const allChange = await t.ownerDb.select().from(job).where(and(eq(job.type, "app_subscription_change"), eq(job.storeId, s.storeId)));
        const v2 = allChange.find((x) => x.id !== v1Job!.id)!;
        v2JobId = v2.id;
        // Simula Worker B já tendo dado claim em v2 (`status = 'running'`).
        await t.ownerDb.update(job).set({ status: "running" }).where(eq(job.id, v2.id));
      }
      return res;
    }) as typeof fetch);
    try {
      await appSubscriptionChangeJob(v1Job!, new AbortController().signal);
    } finally {
      setAsaasFetchForTests(baseFetch);
    }
    await t.ownerDb.update(job).set({ status: "done" }).where(eq(job.id, v1Job!.id));
    // v1 marcou asaasDirtySeq + restoreDueDate na linha de `app_subscription` SEM incrementar changeVersion nem descartar v2!
    const [mid] = await subsOf(s.storeId);
    expect([mid!.changeVersion, mid!.asaasDirtySeq, mid!.restoreDueDate]).toEqual([2, 1, true]);
    // Worker B agora executa v2 (`running`): lê `restoreDueDate = true` sob FOR UPDATE, aplica v2 (399, MONTHLY) e restaura origDue!
    const [v2Row] = await t.ownerDb.select().from(job).where(eq(job.id, v2JobId));
    await appSubscriptionChangeJob(v2Row!, new AbortController().signal);
    await t.ownerDb.update(job).set({ status: "done" }).where(eq(job.id, v2JobId));
    await runAll();
    const remote = s.fake.subscriptions.get(sub.asaasSubscriptionId!)!;
    expect([remote.value, remote.cycle, remote.nextDueDate]).toEqual([399, "MONTHLY", origDue]);
    const [finalSub] = await subsOf(s.storeId);
    expect([finalSub!.offerId, finalSub!.asaasDirtySeq, finalSub!.restoreDueDate]).toEqual([proMensal.id, 0, false]);
  });

  test("r4 importante 2: v3 chegando antes de v2 preserva restoreDueDate na assinatura e restaura nextDueDate", async () => {
    const s = await seedShop();
    const { sub } = await cardSubscription(s);
    const origDue = asaasDueDate(sub.nextDueAt!);
    const basico = await runAction(createOffer, panel(s.storeId), {
      slug: "basico-r4-v3",
      name: "Plano básico r4",
      delivery: "app",
      appCode: "basico_r4_v3",
      productIds: [],
      priceCents: 9_900,
      methods: ["pix", "card"],
      pixMode: "asaas",
    });
    await runAction(setOfferAppBilling, panel(s.storeId), { id: basico.id, cycle: "monthly", recurrence: "optional", quantity: null, pairOfferId: null });

    // v1: upgrade com troca de ciclo (mensal → anual). Durante o PUT entra v2 (downgrade) e logo depois v3 (revert).
    const up = await runAction(createPayment, api(s.storeId), pay({ oferta: "plus-anual", upgrade: { valor_centavos: 5_000, assinatura: sub.publicId } }));
    await startCheckout({ storeId: s.storeId }, startInput("plus-anual", sessionOf(up.url), { method: "pix", expectedTotalCents: 5_000 }));
    const upPix = [...s.fake.payments.values()].find((p) => p.billingType === "PIX" && p.value === 50)!;
    s.fake.setStatus(upPix.id, "RECEIVED");
    expect((await webhook(s, upPix.id)).status).toBe(200);
    const [v1Job] = await t.ownerDb.select().from(job).where(and(eq(job.type, "app_subscription_change"), eq(job.storeId, s.storeId)));

    const baseFetch = s.fake.fetch;
    let injected = false;
    setAsaasFetchForTests((async (input: string | URL | Request, init?: RequestInit) => {
      const res = await baseFetch(input, init);
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!injected && (init?.method ?? "GET") === "PUT" && url.includes("/subscriptions/")) {
        injected = true;
        // v2 downgrade + v3 revert entram antes de v2 rodar.
        await runAction(apiChangeSubscription, api(s.storeId), { conta: "escritorio-9", assinatura: sub.publicId, oferta: "basico-r4-v3" });
        await runAction(apiChangeSubscription, api(s.storeId), { conta: "escritorio-9", assinatura: sub.publicId, oferta: "plus-mensal" });
      }
      return res;
    }) as typeof fetch);
    try {
      await appSubscriptionChangeJob(v1Job!, new AbortController().signal);
    } finally {
      setAsaasFetchForTests(baseFetch);
    }
    await t.ownerDb.update(job).set({ status: "done" }).where(eq(job.id, v1Job!.id));
    await runAll();
    const remote = s.fake.subscriptions.get(sub.asaasSubscriptionId!)!;
    expect([remote.value, remote.cycle, remote.nextDueDate]).toEqual([237, "MONTHLY", origDue]);
    const [finalSub] = await subsOf(s.storeId);
    expect([finalSub!.asaasDirtySeq, finalSub!.restoreDueDate, finalSub!.syncedChangeVersion]).toEqual([0, false, finalSub!.changeVersion]);
  });

  test("r4 importante 3: v1 sem troca de ciclo superado por v2 upgrade estornado antes do pre dispara resync via asaasDirty", async () => {
    const s = await seedShop();
    const { sub } = await cardSubscription(s);
    const proMensal = await runAction(createOffer, panel(s.storeId), {
      slug: "pro-mensal-dirty",
      name: "Plano Pro mensal dirty",
      delivery: "app",
      appCode: "pro_mensal_dirty",
      productIds: [],
      priceCents: 39_900,
      methods: ["pix", "card"],
      pixMode: "asaas",
    });
    const ultraMensal = await runAction(createOffer, panel(s.storeId), {
      slug: "ultra-mensal-dirty",
      name: "Plano Ultra mensal dirty",
      delivery: "app",
      appCode: "ultra_mensal_dirty",
      productIds: [],
      priceCents: 59_900,
      methods: ["pix", "card"],
      pixMode: "asaas",
    });
    await runAction(setOfferAppBilling, panel(s.storeId), { id: proMensal.id, cycle: "monthly", recurrence: "optional", quantity: null, pairOfferId: null });
    await runAction(setOfferAppBilling, panel(s.storeId), { id: ultraMensal.id, cycle: "monthly", recurrence: "optional", quantity: null, pairOfferId: null });

    // v1: upgrade mesmo ciclo (237 → 399, sentDue = false).
    const up1 = await runAction(createPayment, api(s.storeId), pay({ oferta: "pro-mensal-dirty", upgrade: { valor_centavos: 5_000, assinatura: sub.publicId } }));
    await startCheckout({ storeId: s.storeId }, startInput("pro-mensal-dirty", sessionOf(up1.url), { method: "pix", expectedTotalCents: 5_000 }));
    const up1Pix = [...s.fake.payments.values()].find((p) => p.billingType === "PIX" && p.value === 50)!;
    s.fake.setStatus(up1Pix.id, "RECEIVED");
    expect((await webhook(s, up1Pix.id)).status).toBe(200);
    const [v1Job] = await t.ownerDb.select().from(job).where(and(eq(job.type, "app_subscription_change"), eq(job.storeId, s.storeId)));

    // Durante o PUT de v1 (Asaas foi para 399), chega v2 upgrade (599) cujo pedido é estornado ANTES do `pre` de v2.
    const baseFetch = s.fake.fetch;
    let injected = false;
    setAsaasFetchForTests((async (input: string | URL | Request, init?: RequestInit) => {
      const res = await baseFetch(input, init);
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!injected && (init?.method ?? "GET") === "PUT" && url.includes("/subscriptions/")) {
        injected = true;
        const up2 = await runAction(createPayment, api(s.storeId), pay({ oferta: "ultra-mensal-dirty", upgrade: { valor_centavos: 9_000, assinatura: sub.publicId } }));
        const up2Started = await startCheckout({ storeId: s.storeId }, startInput("ultra-mensal-dirty", sessionOf(up2.url), { method: "pix", expectedTotalCents: 9_000 }));
        const up2Pix = [...s.fake.payments.values()].find((p) => p.billingType === "PIX" && p.value === 90)!;
        s.fake.setStatus(up2Pix.id, "RECEIVED");
        expect((await webhook(s, up2Pix.id)).status).toBe(200);
        await withStore(s.storeId, (tx) => tx.update(orders).set({ status: "refunded" }).where(eq(orders.publicId, up2Started.publicId)));
      }
      return res;
    }) as typeof fetch);
    try {
      await appSubscriptionChangeJob(v1Job!, new AbortController().signal);
    } finally {
      setAsaasFetchForTests(baseFetch);
    }
    await t.ownerDb.update(job).set({ status: "done" }).where(eq(job.id, v1Job!.id));
    // Asaas estava em 399; v2 vê pedido estornado + `asaasDirty = true` e enfileira v3 revertendo Asaas para 237!
    await runAll();
    const remote = s.fake.subscriptions.get(sub.asaasSubscriptionId!)!;
    expect([remote.value, remote.cycle]).toEqual([237, "MONTHLY"]);
    const [finalSub] = await subsOf(s.storeId);
    expect([finalSub!.valueCents, finalSub!.asaasDirtySeq, finalSub!.restoreDueDate, finalSub!.syncedChangeVersion]).toEqual([
      23_700,
      0,
      false,
      finalSub!.changeVersion,
    ]);
  });

  test("r5 bloqueio 1: PUT zumbi finalizando durante HTTP de upgrade pago preserva o upgrade (não reverte para plano antigo)", async () => {
    const s = await seedShop();
    const { sub } = await cardSubscription(s);
    const proMensal = await runAction(createOffer, panel(s.storeId), {
      slug: "pro-mensal-r5b1",
      name: "Plano Pro mensal r5",
      delivery: "app",
      appCode: "pro_mensal_r5b1",
      productIds: [],
      priceCents: 39_900,
      methods: ["pix", "card"],
      pixMode: "asaas",
    });
    await runAction(setOfferAppBilling, panel(s.storeId), { id: proMensal.id, cycle: "monthly", recurrence: "optional", quantity: null, pairOfferId: null });

    const up = await runAction(createPayment, api(s.storeId), pay({ oferta: "pro-mensal-r5b1", upgrade: { valor_centavos: 8_000, assinatura: sub.publicId } }));
    await startCheckout({ storeId: s.storeId }, startInput("pro-mensal-r5b1", sessionOf(up.url), { method: "pix", expectedTotalCents: 8_000 }));
    const upPix = [...s.fake.payments.values()].find((p) => p.billingType === "PIX" && p.value === 80)!;
    s.fake.setStatus(upPix.id, "RECEIVED");
    expect((await webhook(s, upPix.id)).status).toBe(200);
    const [upgradeJob] = await t.ownerDb.select().from(job).where(and(eq(job.type, "app_subscription_change"), eq(job.storeId, s.storeId)));

    // Simula um PUT zumbi anterior sobrescrevendo o Asaas com valor antigo e incrementando `asaasDirtySeq` durante o HTTP do upgrade pago.
    const baseFetch = s.fake.fetch;
    let simulatedZombie = false;
    setAsaasFetchForTests((async (input: string | URL | Request, init?: RequestInit) => {
      const res = await baseFetch(input, init);
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!simulatedZombie && (init?.method ?? "GET") === "PUT" && url.includes("/subscriptions/")) {
        simulatedZombie = true;
        s.fake.subscriptions.get(sub.asaasSubscriptionId!)!.value = 237;
        await withStore(s.storeId, (tx) => tx.update(appSubscription).set({ asaasDirtySeq: 1 }).where(eq(appSubscription.id, sub.id)));
      }
      return res;
    }) as typeof fetch);
    try {
      await appSubscriptionChangeJob(upgradeJob!, new AbortController().signal);
    } finally {
      setAsaasFetchForTests(baseFetch);
    }
    await t.ownerDb.update(job).set({ status: "done" }).where(eq(job.id, upgradeJob!.id));
    // O resync enfileirado deve preservar o próprio upgrade (399) e emitir `assinatura.alterada`, não reverter para 237!
    await runAll();
    expect(s.fake.subscriptions.get(sub.asaasSubscriptionId!)).toMatchObject({ value: 399, cycle: "MONTHLY" });
    const [finalSub] = await subsOf(s.storeId);
    expect([finalSub!.offerId, finalSub!.valueCents, finalSub!.asaasDirtySeq, finalSub!.syncedChangeVersion]).toEqual([
      proMensal.id,
      39_900,
      0,
      finalSub!.changeVersion,
    ]);
    expect(bodies(s).some((m) => m.tipo === "assinatura.alterada" && m.dados.app_code === "pro_mensal_r5b1")).toBe(true);
  });

  test("r5 bloqueio 2: downgrade não sincronizado seguido de upgrade estornado no pre ainda converge no Asaas e avança syncedChangeVersion", async () => {
    const s = await seedShop();
    const { sub } = await cardSubscription(s);
    const basico = await runAction(createOffer, panel(s.storeId), {
      slug: "basico-r5b2",
      name: "Plano básico r5",
      delivery: "app",
      appCode: "basico_r5b2",
      productIds: [],
      priceCents: 9_900,
      methods: ["pix", "card"],
      pixMode: "asaas",
    });
    await runAction(setOfferAppBilling, panel(s.storeId), { id: basico.id, cycle: "monthly", recurrence: "optional", quantity: null, pairOfferId: null });

    // (a) v1 downgrade (changeVersion=1, synced=0) fica na fila; entra v2 upgrade (changeVersion=2) estornado antes de rodar.
    await runAction(apiChangeSubscription, api(s.storeId), { conta: "escritorio-9", assinatura: sub.publicId, oferta: "basico-r5b2" });
    const up = await runAction(createPayment, api(s.storeId), pay({ oferta: "plus-anual", upgrade: { valor_centavos: 5_000, assinatura: sub.publicId } }));
    const upStarted = await startCheckout({ storeId: s.storeId }, startInput("plus-anual", sessionOf(up.url), { method: "pix", expectedTotalCents: 5_000 }));
    const upPix = [...s.fake.payments.values()].find((p) => p.billingType === "PIX" && p.value === 50)!;
    s.fake.setStatus(upPix.id, "RECEIVED");
    expect((await webhook(s, upPix.id)).status).toBe(200);
    await withStore(s.storeId, (tx) => tx.update(orders).set({ status: "refunded" }).where(eq(orders.publicId, upStarted.publicId)));

    // Ao drenar a fila: v1 é descartado por changeVersion=2, v2 vê hasUnsyncedPrior (0 < 1) e agenda v3 aplicando o downgrade!
    await runAll();
    expect(s.fake.subscriptions.get(sub.asaasSubscriptionId!)).toMatchObject({ value: 99, cycle: "MONTHLY" });
    const [afterA] = await subsOf(s.storeId);
    expect([afterA!.pendingOfferId, afterA!.syncedChangeVersion]).toEqual([basico.id, afterA!.changeVersion]);

    // (b) Sem mudança anterior pendente: upgrade estornado no `pre` avança `syncedChangeVersion` para `changeVersion`.
    const up2 = await runAction(createPayment, api(s.storeId), pay({ oferta: "plus-anual", upgrade: { valor_centavos: 6_000, assinatura: sub.publicId } }));
    const up2Started = await startCheckout({ storeId: s.storeId }, startInput("plus-anual", sessionOf(up2.url), { method: "pix", expectedTotalCents: 6_000 }));
    const up2Pix = [...s.fake.payments.values()].find((p) => p.billingType === "PIX" && p.value === 60)!;
    s.fake.setStatus(up2Pix.id, "RECEIVED");
    expect((await webhook(s, up2Pix.id)).status).toBe(200);
    await withStore(s.storeId, (tx) => tx.update(orders).set({ status: "refunded" }).where(eq(orders.publicId, up2Started.publicId)));
    await runAll();
    const [afterB] = await subsOf(s.storeId);
    expect(afterB!.syncedChangeVersion).toBe(afterB!.changeVersion);
  });

  test("r5 importante 3: contador asaasDirtySeq evita ABA quando outro zumbi incrementa sobre dirty > 0", async () => {
    const s = await seedShop();
    const { sub } = await cardSubscription(s);
    const basico = await runAction(createOffer, panel(s.storeId), {
      slug: "basico-r5aba",
      name: "Plano básico ABA",
      delivery: "app",
      appCode: "basico_r5aba",
      productIds: [],
      priceCents: 9_900,
      methods: ["pix", "card"],
      pixMode: "asaas",
    });
    await runAction(setOfferAppBilling, panel(s.storeId), { id: basico.id, cycle: "monthly", recurrence: "optional", quantity: null, pairOfferId: null });

    await runAction(apiChangeSubscription, api(s.storeId), { conta: "escritorio-9", assinatura: sub.publicId, oferta: "basico-r5aba" });
    // Simula que já havia dirtySeq = 1 antes de este job começar (`pre.dirtySeq = 1`).
    await withStore(s.storeId, (tx) => tx.update(appSubscription).set({ asaasDirtySeq: 1 }).where(eq(appSubscription.id, sub.id)));
    const [downJob] = await t.ownerDb.select().from(job).where(and(eq(job.type, "app_subscription_change"), eq(job.storeId, s.storeId)));

    // Durante o PUT deste job, um zumbi anterior sobrescreve o Asaas para 237 e incrementa `asaasDirtySeq` de 1 → 2.
    const baseFetch = s.fake.fetch;
    let simulatedAba = false;
    setAsaasFetchForTests((async (input: string | URL | Request, init?: RequestInit) => {
      const res = await baseFetch(input, init);
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!simulatedAba && (init?.method ?? "GET") === "PUT" && url.includes("/subscriptions/")) {
        simulatedAba = true;
        s.fake.subscriptions.get(sub.asaasSubscriptionId!)!.value = 237;
        await withStore(s.storeId, (tx) => tx.update(appSubscription).set({ asaasDirtySeq: 2 }).where(eq(appSubscription.id, sub.id)));
      }
      return res;
    }) as typeof fetch);
    try {
      await appSubscriptionChangeJob(downJob!, new AbortController().signal);
    } finally {
      setAsaasFetchForTests(baseFetch);
    }
    await t.ownerDb.update(job).set({ status: "done" }).where(eq(job.id, downJob!.id));
    // Como `now.asaasDirtySeq (2) !== pre.dirtySeq (1)`, detectou ABA e enfileirou resync trazendo o Asaas para 99!
    await runAll();
    expect(s.fake.subscriptions.get(sub.asaasSubscriptionId!)).toMatchObject({ value: 99, cycle: "MONTHLY" });
    const [finalSub] = await subsOf(s.storeId);
    expect([finalSub!.asaasDirtySeq, finalSub!.syncedChangeVersion]).toEqual([0, finalSub!.changeVersion]);
  });
});
