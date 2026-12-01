import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { ActionError, runAction } from "@/lib/actions/core";
import { ackAlert, alertSeller, listAlerts, listDeliveryFailures } from "@/lib/alerts";
import { hashPassword } from "@/lib/auth/password";
import { authStartedAt, createSession, lookupSession, SESSION_COOKIE } from "@/lib/auth/session";
import { PANEL_STORE_HEADER, STALE_TAB_MESSAGE, TAB_STORE_FIELD } from "@/lib/auth/tab-store";
import { connectionsStatus } from "@/lib/connections";
import { sha256 } from "@/lib/crypto";
import { withStore } from "@/lib/db/client";
import { auditLog, downloadLink, emailLog, integration, job, mcpToken, membership, offer, offerProduct, orderItem, payment, product, rateLimit, session, store, storeAlert, teamInvite, users } from "@/lib/db/schema";
import { saveSmtp, setMailTransportForTests, type SentMail } from "@/lib/delivery/mailer";
import { centsToInput, parseBrl } from "@/lib/format";
import { createIntegrationSecrets, getIntegration, saveIntegration } from "@/lib/integrations";
import { enqueue } from "@/lib/jobs";
import { pixManualExpiry } from "@/lib/orders/labels";
import { allowedOrderActions, csvCell, exportOrders, getOrderDetail, listOrders, maskCpf, orderCounts, ordersCsv } from "@/lib/orders/panel";
import { firstParam, parseOrderFilters, parseOrderMultiFilters } from "@/lib/panel-params";
import { setAsaasFetchForTests } from "@/lib/payments/asaas/client";
import { saveAsaas } from "@/lib/payments/asaas/pix";
import { alertAsaasKeyRejected } from "@/lib/payments/asaas/webhook";
import { releaseOrder } from "@/lib/payments/manual";
import { getStoreSettings, updateStoreSettings } from "@/lib/store-settings";
import { settingsPayload, type SettingsForm } from "@/app/admin/(panel)/settings/payload";
import { resolveStore } from "@/lib/stores";
import { inviteTokenHash } from "@/lib/team/rules";
import { createTestDb, seedStore, type TestDb } from "./db";
import { seedAppOffer, seedAppOrder } from "./app-fixtures";
import { createFakeAsaas } from "./fakes/asaas";
import { panelCall, seedManyOrders, seedOrder, seedPanelStore, type PanelStore } from "./panel-helpers";

// Cookies e cabeçalhos controláveis no lugar dos do Next (que só existem dentro de uma requisição): as server actions da
// Equipe e do aceite do convite leem a sessão e gravam o cookie. O cabeçalho da loja da aba (`PANEL_STORE_HEADER`) vem,
// por padrão, da loja da sessão do cookie (a aba renderizada na loja atual); `tabStore` simula uma aba de outra loja.
const jar = new Map<string, string>();
let tabStore: string | null | undefined;
const cookieOpts = new Map<string, Record<string, unknown>>();
mock.module("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    // Cookie com maxAge 0 é a expiração: sai do jar (os atributos ficam em `cookieOpts` para o teste conferir).
    set: (name: string, value: string, opts?: Record<string, unknown>) => {
      cookieOpts.set(name, opts ?? {});
      if (opts?.maxAge === 0) jar.delete(name);
      else jar.set(name, value);
    },
    delete: (name: string) => void jar.delete(name),
  }),
  headers: async () => {
    const h = new Headers({ host: "localhost:3000", "next-action": "teste" });
    const cookie = jar.get(SESSION_COOKIE);
    const tab = tabStore !== undefined ? tabStore : cookie ? ((await lookupSession(cookie))?.storeId ?? null) : null;
    if (tab) h.set(PANEL_STORE_HEADER, tab);
    return h;
  },
}));

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  setAsaasFetchForTests();
  await t.drop();
});
afterEach(() => {
  setAsaasFetchForTests();
  tabStore = undefined;
});

const codeOf = (e: unknown) => (e instanceof ActionError ? e.code : String(e));
const fails = (p: Promise<unknown>) => p.then(() => "ok", codeOf);

describe("orders.list", () => {
  test("traffic recebe forbidden; support, admin e owner leem", async () => {
    const s = await seedPanelStore();
    expect(await fails(runAction(listOrders, panelCall(s.storeId, "traffic"), { page: 1 }))).toBe("forbidden");
    for (const role of ["support", "admin", "owner"] as const) {
      expect(await fails(runAction(listOrders, panelCall(s.storeId, role), { page: 1 }))).toBe("ok");
    }
  });

  test("50 por página, mais recentes primeiro, total e contagem por status", async () => {
    const s = await seedPanelStore();
    await seedOrder(s, { status: "pending", createdAt: new Date(Date.now() - 100 * 60_000) });
    await seedManyOrders(s, 50, new Date(Date.now() - 60 * 60_000));
    const p1 = await runAction(listOrders, panelCall(s.storeId), { page: 1 });
    expect(p1.items).toHaveLength(50);
    expect(p1.total).toBe(51);
    expect(p1.pageSize).toBe(50);
    expect(p1.items[0]!.createdAt.getTime()).toBeGreaterThan(p1.items[1]!.createdAt.getTime());
    expect(p1.counts).toMatchObject({ all: 51, paid: 50, pending: 1 });
    const p2 = await runAction(listOrders, panelCall(s.storeId), { page: 2 });
    expect(p2.items).toHaveLength(1);
    expect(p2.items[0]!.status).toBe("pending");
  });

  test("filtros de status e método; busca por e-mail ou nome (sem diferenciar maiúsculas); nada de CPF na lista", async () => {
    const s = await seedPanelStore();
    await seedOrder(s, { status: "pending", method: "pix_manual", name: "Juliana Ramos", email: "juliana.ramos@hotmail.com", cpf: "52998224725" });
    await seedOrder(s, { status: "paid", method: "card_asaas", name: "Rafael Oliveira", email: "rafa@gmail.com", cpf: "52998224725" });
    const pending = await runAction(listOrders, panelCall(s.storeId), { page: 1, status: "pending" });
    expect(pending.items.map((o) => o.buyerName)).toEqual(["Juliana Ramos"]);
    expect(pending.counts).toMatchObject({ all: 2, pending: 1, paid: 1 });
    const card = await runAction(listOrders, panelCall(s.storeId), { page: 1, method: "card_asaas" });
    expect(card.items.map((o) => o.buyerName)).toEqual(["Rafael Oliveira"]);
    expect((await runAction(listOrders, panelCall(s.storeId), { page: 1, q: "JULIANA" })).items).toHaveLength(1);
    expect((await runAction(listOrders, panelCall(s.storeId), { page: 1, q: "rafa@gm" })).items).toHaveLength(1);
    expect((await runAction(listOrders, panelCall(s.storeId), { page: 1, q: "ninguém" })).items).toHaveLength(0);
    // Curingas do LIKE são texto comum.
    expect((await runAction(listOrders, panelCall(s.storeId), { page: 1, q: "%" })).items).toHaveLength(0);
    const all = await runAction(listOrders, panelCall(s.storeId), { page: 1 });
    expect(JSON.stringify(all)).not.toContain("52998224725");
    expect(all.items[0]).not.toHaveProperty("buyerCpf");
  });

  test("vários status e métodos (statuses/methods): filtra; counts ignora o status e respeita o método", async () => {
    const s = await seedPanelStore();
    await seedOrder(s, { status: "pending", method: "pix_manual", name: "A" });
    await seedOrder(s, { status: "paid", method: "pix_manual", name: "B" });
    await seedOrder(s, { status: "expired", method: "pix_manual", name: "C" });
    await seedOrder(s, { status: "paid", method: "card_asaas", name: "D" });
    const names = (r: { items: Array<{ buyerName: string }> }) => r.items.map((o) => o.buyerName).sort();
    const r1 = await runAction(listOrders, panelCall(s.storeId), { page: 1, statuses: ["pending", "paid"] });
    expect(names(r1)).toEqual(["A", "B", "D"]);
    expect(r1.total).toBe(3);
    expect(r1.counts).toMatchObject({ all: 4, pending: 1, paid: 2, expired: 1 });
    const r2 = await runAction(listOrders, panelCall(s.storeId), { page: 1, statuses: ["paid"], methods: ["pix_manual"] });
    expect(names(r2)).toEqual(["B"]);
    expect(r2.counts).toMatchObject({ all: 3, pending: 1, paid: 1, expired: 1 });
    const r3 = await runAction(listOrders, panelCall(s.storeId), { page: 1, methods: ["pix_manual", "card_asaas"] });
    expect(r3.total).toBe(4);
    expect(await fails(runAction(listOrders, panelCall(s.storeId), { page: 1, statuses: ["pago"] } as never))).toBe("invalid_input");
  });

  test("pageSize 10/25/50/100: limite e deslocamento da página; outro tamanho é recusado", async () => {
    const s = await seedPanelStore();
    await seedManyOrders(s, 30, new Date(Date.now() - 60 * 60_000));
    const p1 = await runAction(listOrders, panelCall(s.storeId), { page: 1, pageSize: 25 });
    expect(p1.items).toHaveLength(25);
    expect(p1.pageSize).toBe(25);
    const p2 = await runAction(listOrders, panelCall(s.storeId), { page: 2, pageSize: 25 });
    expect(p2.items).toHaveLength(5);
    expect(new Set([...p1.items, ...p2.items].map((o) => o.id)).size).toBe(30);
    expect((await runAction(listOrders, panelCall(s.storeId), { page: 3, pageSize: 10 })).items).toHaveLength(10);
    expect(await fails(runAction(listOrders, panelCall(s.storeId), { page: 1, pageSize: 20 } as never))).toBe("invalid_input");
  });

  test("isolamento: não lista pedidos de outra loja", async () => {
    const a = await seedPanelStore("A");
    const b = await seedPanelStore("B");
    await seedOrder(b, {});
    expect((await runAction(listOrders, panelCall(a.storeId), { page: 1 })).total).toBe(0);
  });
});

describe("orders.counts", () => {
  test("Pix manual aguardando liberação (pendente e não vencido)", async () => {
    const s = await seedPanelStore();
    await seedOrder(s, { status: "pending", method: "pix_manual" });
    await seedOrder(s, { status: "pending", method: "pix_manual", totalCents: 991 });
    await seedOrder(s, { status: "pending", method: "pix_asaas" });
    await seedOrder(s, { status: "paid", method: "pix_manual", totalCents: 992 });
    expect(await runAction(orderCounts, panelCall(s.storeId, "support"), {})).toEqual({ pendingManual: 2 });
  });
});

describe("orders.get", () => {
  test("detalhe: itens, pagamentos com marcações, links, e-mails, CPF mascarado e histórico da auditoria", async () => {
    const s = await seedPanelStore();
    const o = await seedOrder(s, { status: "pending", method: "pix_manual", hasBump: true, cpf: "52998224725", utmSource: "ig", ref: "joao" });
    await withStore(s.storeId, (tx) => saveIntegration(tx, s.storeId, "pix_manual", { key: "contato@manakids.com.br", name: "MANA KIDS", city: "SAO PAULO" }));
    await runAction(releaseOrder, panelCall(s.storeId), { orderId: o.id });
    await t.ownerDb.insert(payment).values([
      { storeId: s.storeId, orderId: o.id, provider: "asaas", providerId: "pay_dup", status: "RECEIVED", amountCents: 2700, raw: { duplicate: true } },
      { storeId: s.storeId, orderId: o.id, provider: "asaas", providerId: "pay_old", status: "superseded", amountCents: 2700 },
    ]);
    await t.ownerDb.insert(downloadLink).values({
      storeId: s.storeId,
      orderId: o.id,
      productId: s.mainId,
      expiresAt: new Date(Date.now() + 86_400_000),
      downloads: 2,
      revokedAt: new Date(),
      revokedReason: "renewed",
    });
    await t.ownerDb.insert(emailLog).values([
      { storeId: s.storeId, orderId: o.id, toHash: "x", kind: "delivery", status: "failed", error: "ECONNREFUSED", at: new Date(Date.now() - 60_000) },
      { storeId: s.storeId, orderId: o.id, toHash: "x", kind: "delivery", status: "sent", at: new Date() },
    ]);

    const d = await runAction(getOrderDetail, panelCall(s.storeId, "support"), { id: o.id });
    expect(d.status).toBe("paid");
    expect(d.buyer.cpfMasked).toBe("***.982.247-**");
    expect(JSON.stringify(d)).not.toContain("52998224725");
    expect(d.items.map((i) => [i.names, i.kind, i.priceCents])).toEqual([
      [["Maná básica"], "main", 990],
      [["Maná completa"], "bump", 1710],
    ]);
    expect(d.pix).toEqual({ key: "contato@manakids.com.br", receiver: "MANA KIDS", amountCents: o.manualAmountCents });
    const flags = Object.fromEntries(d.payments.map((p) => [p.providerId ?? p.provider, p.flags]));
    expect(flags).toEqual({ manual: [], pay_dup: ["duplicate"], pay_old: ["superseded"] });
    expect(d.links).toEqual([expect.objectContaining({ productName: "Maná básica", downloads: 2, maxDownloads: 5, revokedReason: "renewed" })]);
    expect(d.emails.map((e) => [e.kind, e.status])).toEqual([
      ["delivery", "failed"],
      ["delivery", "sent"],
    ]);
    // Sem connections.read (support): só "falha no envio", nunca o texto do SMTP.
    expect(d.emails[0]!.error).toBe("falha no envio");
    expect(JSON.stringify(d)).not.toContain("ECONNREFUSED");
    const asOwner = await runAction(getOrderDetail, panelCall(s.storeId), { id: o.id });
    expect(asOwner.emails[0]!.error).toBe("ECONNREFUSED");
    expect(d.attribution).toMatchObject({ lastTouch: { utm_source: "ig" }, ref: "joao" });
    const release = d.timeline.find((e) => e.kind === "orders.release");
    expect(release).toMatchObject({ label: "Liberado manualmente", actorRole: "owner" });
    expect(d.timeline.some((e) => e.kind === "created")).toBe(true);
  });

  test("estorno: solicitado com job aberto; pendente sem processamento quando não há job nem pedido ao Asaas", async () => {
    const s = await seedPanelStore();
    const withJob = await seedOrder(s, { status: "paid", refundRequestedAt: new Date() });
    await withStore(s.storeId, (tx) => enqueue(tx, { storeId: s.storeId, type: "refund_order", payload: { orderId: withJob.id } }));
    const a = await runAction(getOrderDetail, panelCall(s.storeId), { id: withJob.id });
    expect(a.refund).toMatchObject({ state: "processing" });

    const sent = await seedOrder(s, { status: "paid", refundRequestedAt: new Date(Date.now() - 60_000) });
    await t.ownerDb.insert(payment).values({
      storeId: s.storeId,
      orderId: sent.id,
      provider: "asaas",
      providerId: "pay_sent",
      status: "RECEIVED",
      amountCents: 990,
      raw: { refundPost: { at: new Date().toISOString(), before: 0, acceptedAt: new Date().toISOString() } },
    });
    expect((await runAction(getOrderDetail, panelCall(s.storeId), { id: sent.id })).refund).toMatchObject({ state: "awaiting_provider" });

    // Marca sem aceite (POST sem resposta 2xx): não diz "aguardando o Asaas".
    const unaccepted = await seedOrder(s, { status: "paid", refundRequestedAt: new Date(Date.now() - 60_000) });
    await t.ownerDb.insert(payment).values({
      storeId: s.storeId,
      orderId: unaccepted.id,
      provider: "asaas",
      providerId: "pay_unaccepted",
      status: "RECEIVED",
      amountCents: 990,
      raw: { refundPost: { at: new Date().toISOString(), before: 0 } },
    });
    expect((await runAction(getOrderDetail, panelCall(s.storeId), { id: unaccepted.id })).refund).toMatchObject({ state: "stale" });

    const stale = await seedOrder(s, { status: "paid", refundRequestedAt: new Date() });
    expect((await runAction(getOrderDetail, panelCall(s.storeId), { id: stale.id })).refund).toMatchObject({ state: "stale" });

    const none = await seedOrder(s, { status: "paid" });
    expect((await runAction(getOrderDetail, panelCall(s.storeId), { id: none.id })).refund).toMatchObject({ state: "none" });
  });

  test("pedido de outra loja: not_found", async () => {
    const a = await seedPanelStore("A");
    const b = await seedPanelStore("B");
    const o = await seedOrder(b, {});
    expect(await fails(runAction(getOrderDetail, panelCall(a.storeId), { id: o.id }))).toBe("not_found");
  });
});

describe("botões do pedido por papel", () => {
  const paid = { status: "paid" as const, method: "card_asaas" as const, refund: { state: "none" as const } };
  const pendingManual = { status: "pending" as const, method: "pix_manual" as const, refund: { state: "none" as const } };
  test("support não vê Reembolsar nem Liberar; vê Reenviar", () => {
    expect(allowedOrderActions("support", paid)).toEqual({ release: false, resend: true, resendNotice: false, refund: false });
    expect(allowedOrderActions("support", pendingManual)).toEqual({ release: false, resend: false, resendNotice: false, refund: false });
  });
  test("owner e admin: Liberar só no Pix manual pendente/expirado; Reembolsar só pago e sem estorno em andamento", () => {
    expect(allowedOrderActions("owner", pendingManual)).toEqual({ release: true, resend: false, resendNotice: false, refund: false });
    expect(allowedOrderActions("admin", { ...pendingManual, status: "expired" })).toMatchObject({ release: true });
    expect(allowedOrderActions("owner", paid)).toEqual({ release: false, resend: true, resendNotice: false, refund: true });
    expect(allowedOrderActions("owner", { ...paid, refund: { state: "processing" } })).toMatchObject({ refund: false });
    expect(allowedOrderActions("owner", { ...paid, refund: { state: "stale" } })).toMatchObject({ refund: true });
    expect(allowedOrderActions("owner", { ...paid, status: "refunded" })).toEqual({ release: false, resend: false, resendNotice: false, refund: false });
  });
  test("Liberar no Pix Asaas só com cobrança da conta anterior que teve evento (comprador pode ter pago lá)", () => {
    const asaas = { status: "pending" as const, method: "pix_asaas" as const, refund: { state: "none" as const } };
    const oldPaid = { flags: ["superseded", "old_account_event"] as ("superseded" | "old_account_event")[] };
    expect(allowedOrderActions("owner", { ...asaas, payments: [oldPaid] })).toMatchObject({ release: true });
    expect(allowedOrderActions("owner", { ...asaas, status: "expired", payments: [oldPaid] })).toMatchObject({ release: true });
    expect(allowedOrderActions("owner", { ...asaas, payments: [{ flags: ["superseded"] }] })).toMatchObject({ release: false });
    expect(allowedOrderActions("owner", { ...asaas, payments: [] })).toMatchObject({ release: false });
    expect(allowedOrderActions("owner", { ...asaas, method: "card_asaas", payments: [oldPaid] })).toMatchObject({ release: false });
    expect(allowedOrderActions("support", { ...asaas, payments: [oldPaid] })).toMatchObject({ release: false });
  });
  test("traffic não vê nenhum", () => {
    expect(allowedOrderActions("traffic", paid)).toEqual({ release: false, resend: false, resendNotice: false, refund: false });
  });
});

describe("exportação CSV", () => {
  test("vários status (statuses) e métodos: a planilha sai só com eles", async () => {
    const s = await seedPanelStore();
    await seedOrder(s, { status: "pending", method: "pix_manual", name: "Pendente" });
    await seedOrder(s, { status: "paid", method: "pix_manual", name: "Pago Pix" });
    await seedOrder(s, { status: "paid", method: "card_asaas", name: "Pago cartão" });
    await seedOrder(s, { status: "expired", method: "pix_manual", name: "Expirado" });
    const rows = await runAction(exportOrders, panelCall(s.storeId), { statuses: ["pending", "paid"] });
    expect(rows.map((r) => r.name).sort()).toEqual(["Pago Pix", "Pago cartão", "Pendente"]);
    const pix = await runAction(exportOrders, panelCall(s.storeId), { statuses: ["pending", "paid"], methods: ["pix_manual"] });
    expect(pix.map((r) => r.name).sort()).toEqual(["Pago Pix", "Pendente"]);
  });

  test("colunas do brief, sem CPF; fórmulas neutralizadas; support sem orders.export", async () => {
    const s = await seedPanelStore();
    await seedOrder(s, { status: "paid", hasBump: true, name: "=HYPERLINK(\"x\")", cpf: "52998224725", utmSource: "ig", utmCampaign: "stories", ref: "joao" });
    expect(await fails(runAction(exportOrders, panelCall(s.storeId, "support"), {}))).toBe("forbidden");
    const rows = await runAction(exportOrders, panelCall(s.storeId, "admin"), {});
    const csv = ordersCsv(rows);
    const [header, line] = csv.trim().split("\r\n");
    expect(header).toBe('"data";"status";"método";"produto(s)";"valor";"nome";"e-mail";"telefone";"utm_source";"utm_campaign";"ref";"cupom";"desconto"');
    expect(csv).not.toContain("52998224725");
    expect(csv).not.toMatch(/cpf/i);
    expect(line).toContain("Maná básica + Maná completa");
    expect(line).toContain("27,00");
    expect(line).toContain(';"ig";"stories";"joao";"";"0,00"');
    expect(line).toContain("\"'=HYPERLINK(\"\"x\"\")\"");
    // Todo campo entre aspas: nenhuma vírgula ou ponto e vírgula vira separador em nenhuma configuração do Excel.
    expect(line!.split(";").every((f) => f.startsWith('"') && f.endsWith('"'))).toBe(true);
  });
});

describe("cupom no pedido e na planilha", () => {
  test("CSV: colunas cupom e desconto no mesmo formato do valor; pedido sem cupom fica com cupom vazio e desconto 0,00", async () => {
    const s = await seedPanelStore();
    await seedOrder(s, { status: "paid", totalCents: 891, coupon: { code: "KIDS10", discountCents: 99 }, name: "Com cupom" });
    await seedOrder(s, { status: "paid", totalCents: 990, name: "Sem cupom" });
    const csv = ordersCsv(await runAction(exportOrders, panelCall(s.storeId), {}));
    const lines = csv.trim().split("\r\n").slice(1);
    const com = lines.find((l) => l.includes("Com cupom"))!;
    const sem = lines.find((l) => l.includes("Sem cupom"))!;
    expect(com).toContain('"8,91"');
    expect(com.endsWith(';"KIDS10";"0,99"')).toBe(true);
    expect(sem.endsWith(';"";"0,00"')).toBe(true);
  });

  test("detalhe do pedido traz o cupom (código) e o desconto; sem cupom vem nulo", async () => {
    const s = await seedPanelStore();
    const o = await seedOrder(s, { status: "paid", totalCents: 891, coupon: { code: "KIDS10", discountCents: 99 } });
    const d = await runAction(getOrderDetail, panelCall(s.storeId), { id: o.id });
    expect(d).toMatchObject({ subtotalCents: 990, totalCents: 891, discountCents: 99, coupon: { code: "KIDS10" } });
    const plain = await seedOrder(s, { status: "paid" });
    const p = await runAction(getOrderDetail, panelCall(s.storeId), { id: plain.id });
    expect(p).toMatchObject({ discountCents: 0, coupon: null });
  });
});

describe("pedido com N itens no painel", () => {
  /** Troca os itens do pedido por `names` (produtos novos), na ordem dada, como `createOrder` grava (rateio de 2.700). */
  async function kitOrder(s: PanelStore, names: string[], prices: number[] = names.map(() => 450)) {
    const ids: string[] = [];
    for (const n of names) {
      const [p] = await t.ownerDb
        .insert(product)
        .values({ storeId: s.storeId, name: n, fileKey: `products/${s.storeId}/${crypto.randomUUID()}.pdf`, fileName: `${n}.pdf`, fileSize: 1000 })
        .returning({ id: product.id });
      ids.push(p!.id);
    }
    const o = await seedOrder(s, { status: "paid", totalCents: prices.reduce((x, y) => x + y, 0) });
    await t.ownerDb.delete(orderItem).where(eq(orderItem.orderId, o.id));
    // Inserção na ordem inversa: a leitura tem que ordenar por posição, não pela ordem de gravação.
    const rows = ids.map((productId, position) => ({ storeId: s.storeId, orderId: o.id, productId, priceCents: prices[position]!, kind: "main", position }));
    for (const r of rows.reverse()) await t.ownerDb.insert(orderItem).values(r);
    return o;
  }
  const SIX = ["Almanaque", "Kit 1", "Kit 2", "Kit 3", "Kit 4", "Kit 5"];

  test("CSV: a coluna produto(s) traz os 6 nomes, na ordem da oferta, unidos por ' + '", async () => {
    const s = await seedPanelStore();
    await kitOrder(s, SIX);
    const csv = ordersCsv(await runAction(exportOrders, panelCall(s.storeId), {}));
    const [, line] = csv.trim().split("\r\n");
    expect(line).toContain(`"${SIX.join(" + ")}"`);
    expect(line).toContain('"27,00"');
  });

  test("detalhe: itens na ordem da oferta (kind, depois posição)", async () => {
    const s = await seedPanelStore();
    const o = await kitOrder(s, SIX);
    const d = await runAction(getOrderDetail, panelCall(s.storeId), { id: o.id });
    expect(d.items).toEqual([{ kind: "main", names: SIX, priceCents: 2700 }]);
  });

  test("detalhe com sobra (1.000 em 3): uma linha de preço por grupo, nomes sem preço; nunca 3,34 / 3,33", async () => {
    const s = await seedPanelStore();
    const o = await kitOrder(s, ["A", "B", "C"], [334, 333, 333]);
    const d = await runAction(getOrderDetail, panelCall(s.storeId), { id: o.id });
    expect(d.items).toEqual([{ kind: "main", names: ["A", "B", "C"], priceCents: 1000 }]);
    expect(JSON.stringify(d)).not.toMatch(/"priceCents":33[34]\b/);
  });

  test("detalhe: links criados na mesma entrega (mesmo created_at) aparecem na ordem dos itens", async () => {
    const s = await seedPanelStore();
    const o = await kitOrder(s, SIX);
    const items = await t.ownerDb.select().from(orderItem).where(eq(orderItem.orderId, o.id));
    const at = new Date();
    for (const i of [...items].sort((a, b) => b.position - a.position)) {
      await t.ownerDb.insert(downloadLink).values({ storeId: s.storeId, orderId: o.id, productId: i.productId, expiresAt: new Date(Date.now() + 86_400_000), createdAt: at });
    }
    const d = await runAction(getOrderDetail, panelCall(s.storeId), { id: o.id });
    expect(d.links.map((l) => l.productName)).toEqual(SIX);
  });

  test("pedido antigo (principal e bump com position 0): principal antes do bump no detalhe e no CSV", async () => {
    const s = await seedPanelStore();
    const o = await seedOrder(s, { status: "paid", hasBump: true });
    // Regrava na ordem bump -> principal, as duas com a posição padrão (como os pedidos de antes da coluna).
    await t.ownerDb.delete(orderItem).where(eq(orderItem.orderId, o.id));
    await t.ownerDb.insert(orderItem).values({ storeId: s.storeId, orderId: o.id, productId: s.bumpId, priceCents: 1710, kind: "bump" });
    await t.ownerDb.insert(orderItem).values({ storeId: s.storeId, orderId: o.id, productId: s.mainId, priceCents: 990, kind: "main" });
    const d = await runAction(getOrderDetail, panelCall(s.storeId), { id: o.id });
    expect(d.items.map((i) => [i.names, i.kind])).toEqual([
      [["Maná básica"], "main"],
      [["Maná completa"], "bump"],
    ]);
    const csv = ordersCsv(await runAction(exportOrders, panelCall(s.storeId), {}));
    expect(csv).toContain('"Maná básica + Maná completa"');
  });

  test("seedPanelStore grava a lista da oferta em offer_product", async () => {
    const s = await seedPanelStore();
    const rows = await t.ownerDb.select().from(offerProduct).where(eq(offerProduct.offerId, s.offerId));
    expect(rows.map((r) => [r.productId, r.kind, r.position]).sort()).toEqual(
      [
        [s.mainId, "main", 0],
        [s.bumpId, "bump", 0],
      ].sort(),
    );
  });
});

describe("parseBrl (preço digitado no painel)", () => {
  test("vírgula decimal, milhar com ponto, inteiro e ponto decimal", () => {
    expect(parseBrl("9,90")).toBe(990);
    expect(parseBrl("R$ 1.284,70")).toBe(128470);
    expect(parseBrl("27")).toBe(2700);
    expect(parseBrl("9.9")).toBe(990);
    expect(parseBrl("1.284")).toBe(128400);
    expect(parseBrl("0,05")).toBe(5);
    for (const bad of ["", "abc", "9,999", "1,2,3", "-5"]) expect(parseBrl(bad)).toBeNull();
    expect(centsToInput(1710)).toBe("17,10");
  });
});

describe("csvCell (fórmulas neutralizadas com qualquer separador)", () => {
  test("toda célula entre aspas; apóstrofo quando começa com =,+,-,@,tab,CR ou tem um gatilho logo depois de , ou ;", () => {
    expect(csvCell("ig")).toBe('"ig"');
    expect(csvCell("=1+1")).toBe(`"'=1+1"`);
    expect(csvCell("-2")).toBe(`"'-2"`);
    expect(csvCell("Ana,=HYPERLINK(\"x\")")).toBe(`"'Ana,=HYPERLINK(""x"")"`);
    expect(csvCell("a; @SUM(A1)")).toBe(`"'a; @SUM(A1)"`);
    expect(csvCell("Maná básica + Maná completa")).toBe('"Maná básica + Maná completa"');
    expect(csvCell("27,00")).toBe('"27,00"');
  });
});

describe("parâmetros repetidos na URL", () => {
  test("pega o primeiro valor; status/método inválidos são ignorados; página inválida vira 1", () => {
    expect(firstParam(["a", "b"])).toBe("a");
    expect(firstParam("x")).toBe("x");
    expect(firstParam(undefined)).toBeUndefined();
    expect(parseOrderFilters({ q: ["ana", "bia"], status: ["paid", "pending"], method: ["pix_manual", "x"], pagina: ["2", "3"] })).toEqual({
      q: "ana",
      status: "paid",
      method: "pix_manual",
      page: 2,
    });
    expect(parseOrderFilters({ status: "nada", method: ["?"], pagina: "abc", q: "  " })).toEqual({ q: undefined, status: undefined, method: undefined, page: 1 });
  });
  test("filtros de vários valores (painel): repetidos ou separados por vírgula, sem duplicar, inválidos fora", () => {
    expect(parseOrderMultiFilters({ status: ["paid", "pending,paid", "nada"], method: "pix_manual,card_asaas,x", q: " bia ", pagina: "3" })).toEqual({
      statuses: ["paid", "pending"],
      methods: ["pix_manual", "card_asaas"],
      q: "bia",
      page: 3,
    });
    expect(parseOrderMultiFilters({})).toEqual({ statuses: [], methods: [], q: undefined, page: 1 });
  });
});

describe("Pix manual vencido", () => {
  const now = new Date("2026-11-18T12:00:00Z");
  const past = new Date("2026-11-18T11:00:00Z");
  test("expirado ou pendente com validade passada (ainda não varrido) conta como vencido, com reserva de 48 h", () => {
    expect(pixManualExpiry({ method: "pix_manual", status: "expired", expiresAt: past }, now)).toEqual({ expired: true, reservedUntil: new Date("2026-11-20T11:00:00Z") });
    expect(pixManualExpiry({ method: "pix_manual", status: "pending", expiresAt: past }, now)).toEqual({ expired: true, reservedUntil: new Date("2026-11-20T11:00:00Z") });
    expect(pixManualExpiry({ method: "pix_manual", status: "pending", expiresAt: new Date("2026-11-18T13:00:00Z") }, now)).toEqual({ expired: false, reservedUntil: null });
    expect(pixManualExpiry({ method: "pix_asaas", status: "expired", expiresAt: past }, now)).toEqual({ expired: false, reservedUntil: null });
  });
});

describe("maskCpf", () => {
  test("mostra só os dígitos do meio", () => {
    expect(maskCpf("52998224725")).toBe("***.982.247-**");
    expect(maskCpf(null)).toBeNull();
    expect(maskCpf("123")).toBe("***");
    expect(maskCpf("11222333000181")).toBe("**.222.333/****-**");
  });
});

describe("store.updateSettings / store.getSettings", () => {
  test("owner salva nome, e-mail de aviso e cor; admin recebe forbidden; cor inválida recusada", async () => {
    const s = await seedPanelStore();
    const out = await runAction(updateStoreSettings, panelCall(s.storeId), { name: " Maná Kids ", notifyEmail: "Contato@ManaKids.com.br", brandColor: "#2d55c8" });
    expect(out).toEqual({ name: "Maná Kids", notifyEmail: "contato@manakids.com.br", brandColor: "#2D55C8" });
    const [row] = await t.ownerDb.select().from(store).where(eq(store.id, s.storeId));
    expect(row).toMatchObject({ name: "Maná Kids", notifyEmail: "contato@manakids.com.br", brandColor: "#2D55C8" });
    expect(await fails(runAction(updateStoreSettings, panelCall(s.storeId, "admin"), { name: "X", notifyEmail: null }))).toBe("forbidden");
    expect(await fails(runAction(updateStoreSettings, panelCall(s.storeId), { name: "X", notifyEmail: null, brandColor: "azul" }))).toBe("invalid_input");
    // Sem e-mail e cor padrão.
    await runAction(updateStoreSettings, panelCall(s.storeId), { name: "Maná Kids", notifyEmail: null, brandColor: null });
    const got = await runAction(getStoreSettings, panelCall(s.storeId, "traffic"), {});
    expect(got).toMatchObject({ name: "Maná Kids", notifyEmail: null, brandColor: null });
    expect(got.trackingSnippet).toMatch(/^<script src="http:\/\/localhost:3000\/t\.js" data-checkout="localhost:3000" defer><\/script>$/);
    expect(got.checkoutBaseUrl).toBe("http://localhost:3000");
  });

  test("CPF ou CNPJ no checkout (acceptCnpj): desligado por padrão; só quem muda configurações liga; omitido mantém", async () => {
    const s = await seedPanelStore();
    const base = { name: "Loja", notifyEmail: null };
    expect(await runAction(getStoreSettings, panelCall(s.storeId), {})).toMatchObject({ acceptCnpj: false });
    for (const role of ["admin", "support", "traffic"] as const) {
      expect(await fails(runAction(updateStoreSettings, panelCall(s.storeId, role), { ...base, acceptCnpj: true }))).toBe("forbidden");
    }
    expect(await fails(runAction(updateStoreSettings, panelCall(s.storeId), { ...base, acceptCnpj: "sim" }))).toBe("invalid_input");
    await runAction(updateStoreSettings, panelCall(s.storeId), { ...base, acceptCnpj: true });
    expect((await t.ownerDb.select().from(store).where(eq(store.id, s.storeId)))[0]!.acceptCnpj).toBe(true);
    await runAction(updateStoreSettings, panelCall(s.storeId), base);
    expect(await runAction(getStoreSettings, panelCall(s.storeId, "traffic"), {})).toMatchObject({ acceptCnpj: true });
    await runAction(updateStoreSettings, panelCall(s.storeId), { ...base, acceptCnpj: false });
    expect(await runAction(getStoreSettings, panelCall(s.storeId), {})).toMatchObject({ acceptCnpj: false });
  });

  test("aba antiga não religa o CNPJ: o formulário só manda acceptCnpj quando o interruptor mudou; salvar só a cor mantém accept_cnpj", async () => {
    const s = await seedPanelStore();
    const form: SettingsForm = {
      name: " Loja ", notifyEmail: "", color: "", leadCapture: false, privacyEmail: "",
      recovery: { on: false, lead: true, pix: true, card: true }, acceptCnpj: true, checkoutTheme: "light",
    };
    // Outra aba liga a opção pelo interruptor (a página tinha carregado desligada).
    const toggled = settingsPayload(form, { acceptCnpj: false });
    expect(toggled).toMatchObject({ name: "Loja", acceptCnpj: true });
    await runAction(updateStoreSettings, panelCall(s.storeId), toggled);
    // Aba antiga (carregada com a opção ligada) desliga… e uma aba mais antiga ainda, só com a cor, não muda nada.
    const off = settingsPayload({ ...form, acceptCnpj: false }, { acceptCnpj: true });
    expect(off.acceptCnpj).toBe(false);
    await runAction(updateStoreSettings, panelCall(s.storeId), off);
    const stale = settingsPayload({ ...form, color: "#2d55c8" }, { acceptCnpj: true });
    expect(stale).not.toHaveProperty("acceptCnpj");
    await runAction(updateStoreSettings, panelCall(s.storeId), stale);
    const [row] = await t.ownerDb.select().from(store).where(eq(store.id, s.storeId));
    expect({ acceptCnpj: row!.acceptCnpj, brandColor: row!.brandColor }).toEqual({ acceptCnpj: false, brandColor: "#2D55C8" });
    // E o contrário: com a opção ligada no banco, salvar só a cor numa aba carregada antes (desligada) não a desliga.
    await runAction(updateStoreSettings, panelCall(s.storeId), settingsPayload({ ...form, acceptCnpj: true }, { acceptCnpj: false }));
    const colorOnly = settingsPayload({ ...form, acceptCnpj: false, color: "#123456" }, { acceptCnpj: false });
    expect(colorOnly).not.toHaveProperty("acceptCnpj");
    await runAction(updateStoreSettings, panelCall(s.storeId), colorOnly);
    const [after] = await t.ownerDb.select().from(store).where(eq(store.id, s.storeId));
    expect({ acceptCnpj: after!.acceptCnpj, brandColor: after!.brandColor }).toEqual({ acceptCnpj: true, brandColor: "#123456" });
  });

  test("captura de contato: ligar sem privacyEmail -> invalid_input no campo; com e-mail liga; getSettings devolve os dois", async () => {
    const s = await seedPanelStore();
    const base = { name: "Loja", notifyEmail: null };
    const e = await runAction(updateStoreSettings, panelCall(s.storeId), { ...base, leadCapture: true }).then(
      () => null,
      (err: unknown) => err as ActionError,
    );
    expect(e?.code).toBe("invalid_input");
    expect((e?.details as { path: string[] }[]).map((d) => d.path)).toEqual([["privacyEmail"]]);
    expect(await fails(runAction(updateStoreSettings, panelCall(s.storeId), { ...base, leadCapture: true, privacyEmail: null }))).toBe("invalid_input");
    expect(await fails(runAction(updateStoreSettings, panelCall(s.storeId), { ...base, leadCapture: true, privacyEmail: "não é e-mail" }))).toBe("invalid_input");
    expect(await runAction(getStoreSettings, panelCall(s.storeId), {})).toMatchObject({ leadCapture: false, privacyEmail: null });

    await runAction(updateStoreSettings, panelCall(s.storeId), { ...base, leadCapture: true, privacyEmail: " Privacidade@Loja.com.br " });
    expect(await runAction(getStoreSettings, panelCall(s.storeId, "admin"), {})).toMatchObject({ leadCapture: true, privacyEmail: "privacidade@loja.com.br" });

    // omitidos: mantém; apagar o e-mail com a captura ligada é recusado; desligar e apagar na mesma chamada passa
    await runAction(updateStoreSettings, panelCall(s.storeId), base);
    expect(await runAction(getStoreSettings, panelCall(s.storeId), {})).toMatchObject({ leadCapture: true, privacyEmail: "privacidade@loja.com.br" });
    expect(await fails(runAction(updateStoreSettings, panelCall(s.storeId), { ...base, privacyEmail: null }))).toBe("invalid_input");
    await runAction(updateStoreSettings, panelCall(s.storeId), { ...base, leadCapture: false, privacyEmail: null });
    expect(await runAction(getStoreSettings, panelCall(s.storeId), {})).toMatchObject({ leadCapture: false, privacyEmail: null });
  });

  test("recuperação por e-mail: ligar sem e-mail conectado -> invalid_input no campo; com SMTP salvo liga e getSettings devolve os quatro", async () => {
    const s = await seedPanelStore();
    const base = { name: "Loja", notifyEmail: null };
    const all = { on: true, lead: true, pix: true, card: true };
    const e = await runAction(updateStoreSettings, panelCall(s.storeId), { ...base, recovery: all }).then(
      () => null,
      (err: unknown) => err as ActionError,
    );
    expect(e?.code).toBe("invalid_input");
    expect(e?.details).toEqual([{ path: ["recovery", "on"], message: "Conecte o e-mail da loja em Conexões antes de ligar." }]);
    expect(await runAction(getStoreSettings, panelCall(s.storeId), {})).toMatchObject({ recovery: { on: false, lead: true, pix: true, card: true } });

    // SMTP salvo mas incompleto (sem remetente) não conta; o provedor ativo é o que vale (resend sem conexão).
    await withStore(s.storeId, (tx) => saveIntegration(tx, s.storeId, "smtp", { host: "smtp.exemplo.com", port: 587, secure: false, user: null, from: "" }, "senha"));
    expect(await fails(runAction(updateStoreSettings, panelCall(s.storeId), { ...base, recovery: all }))).toBe("invalid_input");
    await withStore(s.storeId, (tx) => saveIntegration(tx, s.storeId, "smtp", { host: "smtp.exemplo.com", port: 587, secure: false, user: null, from: "l@e.com" }, "senha"));
    await t.ownerDb.update(store).set({ emailProvider: "resend" }).where(eq(store.id, s.storeId));
    expect(await fails(runAction(updateStoreSettings, panelCall(s.storeId), { ...base, recovery: all }))).toBe("invalid_input");
    await t.ownerDb.update(store).set({ emailProvider: "smtp" }).where(eq(store.id, s.storeId));

    await runAction(updateStoreSettings, panelCall(s.storeId), { ...base, recovery: all });
    expect(await runAction(getStoreSettings, panelCall(s.storeId, "admin"), {})).toMatchObject({ recovery: all });
    // omitido: mantém
    await runAction(updateStoreSettings, panelCall(s.storeId), base);
    expect(await runAction(getStoreSettings, panelCall(s.storeId), {})).toMatchObject({ recovery: all });
  });

  test("recuperação por e-mail: desligar só o caso cartão mantém os outros; já ligada, salvar sem e-mail conectado não bloqueia", async () => {
    const s = await seedPanelStore();
    const base = { name: "Loja", notifyEmail: null };
    await withStore(s.storeId, (tx) => saveIntegration(tx, s.storeId, "smtp", { host: "smtp.exemplo.com", port: 587, secure: false, user: null, from: "l@e.com" }, "senha"));
    await runAction(updateStoreSettings, panelCall(s.storeId), { ...base, recovery: { on: true, lead: true, pix: true, card: true } });
    await runAction(updateStoreSettings, panelCall(s.storeId), { ...base, recovery: { on: true, lead: true, pix: true, card: false } });
    expect(await runAction(getStoreSettings, panelCall(s.storeId), {})).toMatchObject({ recovery: { on: true, lead: true, pix: true, card: false } });
    // a conexão some depois: manter ligada não exige reconferir; só ligar de novo exige
    await withStore(s.storeId, (tx) => tx.delete(integration).where(and(eq(integration.storeId, s.storeId), eq(integration.kind, "smtp"))));
    await runAction(updateStoreSettings, panelCall(s.storeId), { ...base, recovery: { on: true, lead: false, pix: true, card: false } });
    await runAction(updateStoreSettings, panelCall(s.storeId), { ...base, recovery: { on: false, lead: false, pix: true, card: false } });
    expect(await fails(runAction(updateStoreSettings, panelCall(s.storeId), { ...base, recovery: { on: true, lead: false, pix: true, card: false } }))).toBe("invalid_input");
  });

  test("a auditoria registra a mudança", async () => {
    const s = await seedPanelStore();
    await runAction(updateStoreSettings, panelCall(s.storeId), { name: "Loja Nova", notifyEmail: null });
    const rows = await withStore(s.storeId, (tx) => tx.select().from(auditLog).where(eq(auditLog.action, "store.updateSettings")));
    expect(rows).toHaveLength(1);
  });
});

describe("connections.status", () => {
  test("segredos nunca saem: só 'configurado'; token do webhook só para quem pode salvar conexões", async () => {
    const fake = createFakeAsaas();
    setAsaasFetchForTests(fake.fetch);
    const s = await seedPanelStore();
    const saved = await runAction(saveAsaas, panelCall(s.storeId), { env: "sandbox", apiKey: fake.apiKey });
    await withStore(s.storeId, async (tx) => {
      await saveIntegration(tx, s.storeId, "smtp", { host: "smtp.exemplo.com", port: 587, secure: false, user: "u@exemplo.com", from: "loja@exemplo.com" }, "senha-smtp-secreta");
      await saveIntegration(tx, s.storeId, "meta", { pixelId: "1234567890", testEventCode: "TEST1" }, "token-meta-secreto");
      await saveIntegration(tx, s.storeId, "pix_manual", { key: "contato@manakids.com.br", name: "MANA KIDS", city: "SAO PAULO" });
    });
    const owner = await runAction(connectionsStatus, panelCall(s.storeId), {});
    const text = JSON.stringify(owner);
    for (const secret of [fake.apiKey, "senha-smtp-secreta", "token-meta-secreto"]) expect(text).not.toContain(secret);
    expect(owner.asaas).toEqual({ env: "sandbox", apiKey: "configured", webhookUrl: saved.webhookUrl, webhookToken: saved.webhookToken });
    expect(owner.smtp).toEqual({ host: "smtp.exemplo.com", port: 587, secure: false, user: "u@exemplo.com", from: "loja@exemplo.com", password: "configured" });
    expect(owner.meta).toEqual({ pixelId: "1234567890", testEventCode: "TEST1", accessToken: "configured" });
    expect(owner.pixManual).toEqual({ key: "contato@manakids.com.br", name: "MANA KIDS", city: "SAO PAULO" });

    const traffic = await runAction(connectionsStatus, panelCall(s.storeId, "traffic"), {});
    expect(traffic.asaas).toEqual({ env: "sandbox", apiKey: "configured", webhookUrl: saved.webhookUrl, webhookToken: null });
    expect(await fails(runAction(connectionsStatus, panelCall(s.storeId, "support"), {}))).toBe("forbidden");
  });

  test("Turnstile: recomendado quando não está configurado e há oferta ativa com cartão", async () => {
    const s = await seedPanelStore(); // oferta ativa com pix e cartão; os testes rodam sem TURNSTILE_SECRET
    expect((await runAction(connectionsStatus, panelCall(s.storeId), {})).turnstile).toEqual({ configured: false, recommended: true });
    await t.ownerDb.update(offer).set({ methods: ["pix"] }).where(eq(offer.id, s.offerId));
    expect((await runAction(connectionsStatus, panelCall(s.storeId), {})).turnstile).toEqual({ configured: false, recommended: false });
    await t.ownerDb.update(offer).set({ methods: ["pix", "card"], active: false }).where(eq(offer.id, s.offerId));
    expect((await runAction(connectionsStatus, panelCall(s.storeId), {})).turnstile).toEqual({ configured: false, recommended: false });
  });

  test("chave do Asaas ilegível: o painel mostra 'unreadable', os demais tipos seguem e o dono salva uma chave nova", async () => {
    const s = await seedPanelStore();
    // a1 selado com uma ASAAS_SEAL_KEY que este processo não tem (chave trocada, removida ou rollback).
    const sealed = createIntegrationSecrets({ asaasKey: "z".repeat(40) }).seal("asaas", "chave-perdida");
    await t.ownerDb
      .insert(integration)
      .values({ storeId: s.storeId, kind: "asaas", config: { env: "sandbox", webhookToken: "tok-antigo", accountKey: "sandbox:wallet:antiga" }, secret: sealed });
    await withStore(s.storeId, (tx) => saveIntegration(tx, s.storeId, "smtp", { host: "smtp.exemplo.com", port: 587, secure: false, user: null, from: "l@e.com" }, "senha"));

    const before = await runAction(connectionsStatus, panelCall(s.storeId), {});
    expect(before.asaas).toMatchObject({ env: "sandbox", apiKey: "unreadable", webhookToken: "tok-antigo" });
    expect(before.smtp).toMatchObject({ host: "smtp.exemplo.com", password: "configured" });

    const fake = createFakeAsaas();
    setAsaasFetchForTests(fake.fetch);
    const saved = await runAction(saveAsaas, panelCall(s.storeId), { env: "sandbox", apiKey: fake.apiKey });
    expect(saved.webhookToken).toBe("tok-antigo");
    expect((await runAction(connectionsStatus, panelCall(s.storeId), {})).asaas).toMatchObject({ apiKey: "configured" });
    expect((await withStore(s.storeId, (tx) => getIntegration(tx, s.storeId, "asaas")))?.secret).toBe(fake.apiKey);
  });

  test("loja sem conexões: tudo null", async () => {
    const s = await seedPanelStore();
    expect(await runAction(connectionsStatus, panelCall(s.storeId), {})).toMatchObject({ pixManual: null, asaas: null, smtp: null, meta: null });
  });
});

describe("avisos da loja (store_alert)", () => {
  test("alertSeller grava o aviso e enfileira notify_seller na mesma transação; lista e 'ok' escondem", async () => {
    const s = await seedPanelStore();
    const o = await seedOrder(s, {});
    await withStore(s.storeId, (tx) => alertSeller(tx, s.storeId, "estorno_cancelado", { orderId: o.id }));
    await withStore(s.storeId, (tx) => alertSeller(tx, s.storeId, "chave_asaas_invalida", { httpStatus: 401 }));
    const jobs = await t.ownerDb
      .select()
      .from(job)
      .where(and(eq(job.type, "notify_seller"), eq(job.storeId, s.storeId)));
    expect(jobs.map((j) => j.payload).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([
      { httpStatus: 401, reason: "chave_asaas_invalida" },
      { orderId: o.id, reason: "estorno_cancelado" },
    ]);

    const list = await runAction(listAlerts, panelCall(s.storeId, "traffic"), {});
    expect(list.alerts.map((a) => a.kind).sort()).toEqual(["chave_asaas_invalida", "estorno_cancelado"]);
    const cancelled = list.alerts.find((a) => a.kind === "estorno_cancelado")!;
    expect(cancelled.orderId).toBe(o.id);
    expect(cancelled.title).toContain("Estorno cancelado");

    // "ok" exige connections.write: admin (só connections.read) não confirma.
    expect(await fails(runAction(ackAlert, panelCall(s.storeId, "admin"), { id: cancelled.id }))).toBe("forbidden");
    await runAction(ackAlert, panelCall(s.storeId), { id: cancelled.id });
    expect((await runAction(listAlerts, panelCall(s.storeId), {})).alerts.map((a) => a.kind)).toEqual(["chave_asaas_invalida"]);
    expect(await fails(runAction(listAlerts, panelCall(s.storeId, "support"), {}))).toBe("forbidden");
    // Outra loja não vê nem confirma.
    const other = await seedPanelStore("B");
    expect((await runAction(listAlerts, panelCall(other.storeId), {})).alerts).toEqual([]);
    const key = list.alerts.find((a) => a.kind === "chave_asaas_invalida")!;
    expect(await fails(runAction(ackAlert, panelCall(other.storeId), { id: key.id }))).toBe("not_found");
  });

  test("entregas que falharam (último e-mail de entrega com falha) aparecem até um envio dar certo", async () => {
    const s = await seedPanelStore();
    const o = await seedOrder(s, { status: "paid" });
    await t.ownerDb.insert(emailLog).values({ storeId: s.storeId, orderId: o.id, toHash: "x", kind: "delivery", status: "failed", error: "ECONNREFUSED" });
    const before = await runAction(listAlerts, panelCall(s.storeId), {});
    expect(before.failedDeliveries.map((f) => f.orderId)).toEqual([o.id]);
    // Quem tem orders.read (support, sem connections.read) também vê as entregas com falha.
    expect((await runAction(listDeliveryFailures, panelCall(s.storeId, "support"), {})).map((f) => f.orderId)).toEqual([o.id]);
    expect(await fails(runAction(listDeliveryFailures, panelCall(s.storeId, "traffic"), {}))).toBe("forbidden");
    await t.ownerDb.insert(emailLog).values({ storeId: s.storeId, orderId: o.id, toHash: "x", kind: "delivery", status: "sent", at: new Date(Date.now() + 1000) });
    expect((await runAction(listAlerts, panelCall(s.storeId), {})).failedDeliveries).toEqual([]);
    expect(await runAction(listDeliveryFailures, panelCall(s.storeId, "support"), {})).toEqual([]);
  });

  test("os caminhos que avisam o vendedor gravam o aviso do painel (ex.: chave do Asaas recusada)", async () => {
    const s = await seedPanelStore();
    await runAction(alertAsaasKeyRejected, { storeId: s.storeId, actor: { kind: "system" }, origin: "system" }, { httpStatus: 403 });
    const rows = await t.ownerDb.select().from(storeAlert).where(eq(storeAlert.storeId, s.storeId));
    expect(rows.map((r) => [r.kind, r.detail])).toEqual([["chave_asaas_invalida", { httpStatus: 403 }]]);
    const list = await runAction(listAlerts, panelCall(s.storeId), {});
    expect(list.alerts[0]!.title).toBe("O Asaas recusou a chave de API da loja (HTTP 403)");
  });

  test("aviso de chave recusada: o contador do limite usa a transação da ação (sem 2ª conexão; rollback desfaz)", async () => {
    const s = await seedPanelStore();
    const key = `asaas:key_rejected:${s.storeId}`;
    const ctx = (tx: Parameters<Parameters<typeof withStore>[1]>[0]) => ({ storeId: s.storeId, actor: { kind: "system" as const }, origin: "system" as const, tx });
    const rollback = new Error("rollback");
    await withStore(s.storeId, async (tx) => {
      expect(await alertAsaasKeyRejected.run(ctx(tx), { httpStatus: 401 }, undefined)).toEqual({ alerted: true });
      throw rollback;
    }).catch((e: unknown) => {
      if (e !== rollback) throw e;
    });
    // Contador e aviso saíram na mesma transação: o rollback desfez os dois.
    expect(await t.ownerDb.select().from(rateLimit).where(eq(rateLimit.key, key))).toHaveLength(0);
    expect(await t.ownerDb.select().from(storeAlert).where(eq(storeAlert.storeId, s.storeId))).toHaveLength(0);
    await withStore(s.storeId, async (tx) => {
      expect(await alertAsaasKeyRejected.run(ctx(tx), { httpStatus: 401 }, undefined)).toEqual({ alerted: true });
      expect(await alertAsaasKeyRejected.run(ctx(tx), { httpStatus: 401 }, undefined)).toEqual({ alerted: false });
    });
    expect((await t.ownerDb.select().from(rateLimit).where(eq(rateLimit.key, key)))[0]!.count).toBe(2);
  });

  test("store_alert tem RLS (outra loja não lê a linha)", async () => {
    const a = await seedPanelStore("A");
    const b = await seedPanelStore("B");
    await withStore(a.storeId, (tx) => alertSeller(tx, a.storeId, "disjuntor_cartao"));
    const rows = await withStore(b.storeId, (tx) => tx.select().from(storeAlert));
    expect(rows).toEqual([]);
    const count = await t.ownerDb.execute(sql`select relforcerowsecurity as f from pg_class where relname = 'store_alert'`);
    expect((count as unknown as { f: boolean }[])[0]!.f).toBe(true);
  });
});

describe("Equipe e convites: server actions", () => {
  let outbox: SentMail[] = [];
  let sendError: Error | null = null;
  const fakeSmtp = () =>
    setMailTransportForTests(() => ({
      async verify() {
        return true;
      },
      async sendMail(m) {
        if (sendError) throw sendError;
        outbox.push(m);
        return {};
      },
      close() {},
    }));
  beforeAll(fakeSmtp);
  afterEach(() => {
    outbox = [];
    sendError = null;
    jar.clear();
    fakeSmtp();
  });
  afterAll(() => setMailTransportForTests());

  const SMTP = { host: "smtp.exemplo.com", port: 587, secure: false, user: "loja@exemplo.com", password: "senha-smtp-de-teste", from: "contato@loja.com" };
  const newEmail = () => `convidado-${randomBytes(4).toString("hex")}@example.com`;

  /** Usuário com o papel na loja; com `login`, a sessão dele vai para o cookie. */
  async function member(storeId: string, role: "owner" | "admin" | "support" | "traffic", login = true) {
    const [u] = await t.ownerDb.insert(users).values({ email: newEmail(), name: `Pessoa ${role}`, passwordHash: "x" }).returning({ id: users.id });
    await t.ownerDb.insert(membership).values({ userId: u!.id, storeId, role });
    const token = await createSession(u!.id, storeId, await authStartedAt());
    if (login) jar.set(SESSION_COOKIE, token);
    return { userId: u!.id, token };
  }

  /** Chama `fn` e devolve o destino do redirect do Next (ou null se não redirecionou). */
  async function redirectOf(fn: () => unknown): Promise<string | null> {
    try {
      await fn();
      return null;
    } catch (e) {
      const digest = (e as { digest?: unknown }).digest;
      if (typeof digest !== "string" || !digest.startsWith("NEXT_REDIRECT")) throw e;
      return digest.split(";")[2] ?? null;
    }
  }

  test("inviteAction: diz se o e-mail saiu (e o motivo da falha), sem devolver o e-mail, o token nem o link", async () => {
    const { inviteAction } = await import("@/app/admin/(panel)/actions");
    const { storeId } = await seedStore("Maná Kids");
    const owner = await member(storeId, "owner");
    await runAction(saveSmtp, { storeId, actor: { kind: "user", userId: owner.userId, role: "owner" }, origin: "panel" }, SMTP);

    const ok = newEmail();
    const sent = await inviteAction({ email: ok, role: "support" });
    expect(sent).toEqual({ ok: true, data: { sent: true } });
    expect(outbox).toHaveLength(1);

    sendError = new Error("connect ECONNREFUSED");
    const badEmail = newEmail();
    const bad = await inviteAction({ email: badEmail, role: "traffic" });
    expect(bad.ok).toBe(true);
    if (!bad.ok) return;
    expect(bad.data.sent).toBe(false);
    expect(bad.data.reason).toBeTruthy();
    for (const r of [sent, bad]) {
      expect(JSON.stringify(r)).not.toContain("/admin/convite/");
      expect(JSON.stringify(r)).not.toContain("@");
    }
  });

  test("mensagens do envio montadas na tela: enviado e falha com o caminho para resolver", async () => {
    const { inviteSentText, notSentText } = await import("@/app/admin/(panel)/equipe/messages");
    expect(inviteSentText("pessoa@example.com")).toBe("Convite enviado para pessoa@example.com");
    expect(notSentText("Convite criado", "Não foi possível enviar o e-mail.")).toBe(
      "Convite criado, mas o e-mail não saiu: Não foi possível enviar o e-mail. Confira Conexões e clique em Reenviar.",
    );
    expect(notSentText("Convite criado", undefined)).toMatch(/^Convite criado, mas o e-mail não saiu: .+\. Confira Conexões e clique em Reenviar\.$/);
  });

  test("changeRoleAction: deixar de ser dono leva ao início do painel (sem recarregar a Equipe, que daria 404)", async () => {
    const { changeRoleAction } = await import("@/app/admin/(panel)/actions");
    const { storeId } = await seedStore();
    const other = await member(storeId, "support", false);
    await member(storeId, "owner", false);
    const me = await member(storeId, "owner");
    // Trocar o papel de outra pessoa: só a mensagem, sem redirect.
    expect(await changeRoleAction(other.userId, "traffic")).toMatchObject({ ok: true, message: "Papel trocado." });
    // Rebaixar a si mesmo: redirect para /admin.
    expect(await redirectOf(() => changeRoleAction(me.userId, "admin"))).toBe("/admin");
    const [row] = await t.ownerDb.select({ role: membership.role }).from(membership).where(and(eq(membership.storeId, storeId), eq(membership.userId, me.userId)));
    expect(row!.role).toBe("admin");
  });

  test("changeRoleAction e inviteAction: senha errada ou que faltou aparece como tal, não como falta de papel", async () => {
    const { changeRoleAction, inviteAction } = await import("@/app/admin/(panel)/actions");
    const { storeId } = await seedStore();
    const sup = await member(storeId, "support", false);
    const owner = await member(storeId, "owner");
    await t.ownerDb.update(users).set({ passwordHash: await hashPassword("senha-do-dono-123") }).where(eq(users.id, owner.userId));
    expect(await changeRoleAction(sup.userId, "admin")).toMatchObject({ ok: false, code: "forbidden", error: "Digite a sua senha para dar esse papel." });
    expect(await changeRoleAction(sup.userId, "admin", "senha-errada-000")).toMatchObject({ ok: false, code: "forbidden", error: "A sua senha não confere." });
    expect(await inviteAction({ email: newEmail(), role: "admin" })).toMatchObject({
      ok: false,
      code: "forbidden",
      error: "Digite a sua senha para convidar como Administrador.",
    });
    expect(await changeRoleAction(sup.userId, "admin", "senha-do-dono-123")).toMatchObject({ ok: true, message: "Papel trocado." });
    // As outras recusas `forbidden` continuam genéricas.
    jar.set(SESSION_COOKIE, sup.token);
    expect(await changeRoleAction(owner.userId, "traffic")).toMatchObject({ ok: false, code: "forbidden", error: "Seu papel na loja não permite esta ação." });
  });

  test("acceptInviteAction: apaga a sessão anterior, grava o cookie da conta nova e leva ao painel", async () => {
    const { acceptInviteAction } = await import("@/app/admin/actions");
    // O aceite usa a loja do host (no MODE=single, a primeira loja da instalação).
    const found = await resolveStore("localhost:3000");
    const storeId = found ? found.id : (await seedStore()).storeId;
    const before = await member(storeId, "support");

    const token = "inv" + "_" + randomBytes(32).toString("base64url");
    const email = newEmail();
    await t.ownerDb.insert(teamInvite).values({ storeId, email, emailHash: sha256(email), role: "traffic", tokenHash: inviteTokenHash(token), expiresAt: new Date(Date.now() + 86_400_000) });

    const form = new FormData();
    form.set("token", token);
    form.set("mode", "new");
    form.set("name", "Pessoa Convidada");
    form.set("password", "senha-do-convidado-123");
    form.set("confirmPassword", "senha-do-convidado-123");
    let target: string | null = null;
    try {
      await acceptInviteAction(null, form);
    } catch (e) {
      const digest = (e as { digest?: unknown }).digest;
      if (typeof digest !== "string" || !digest.startsWith("NEXT_REDIRECT")) throw e;
      target = digest.split(";")[2] ?? null;
    }
    expect(target).toBe("/admin");

    const cookie = jar.get(SESSION_COOKIE);
    expect(cookie).toBeTruthy();
    expect(cookie).not.toBe(before.token);
    // A sessão anterior (de outra pessoa neste navegador) foi apagada.
    expect(await t.ownerDb.select().from(session).where(eq(session.idHash, sha256(before.token)))).toHaveLength(0);
    const now = await lookupSession(cookie!);
    const [u] = await t.ownerDb.select({ id: users.id }).from(users).where(eq(users.email, email));
    expect(now).toMatchObject({ storeId, actor: { kind: "user", userId: u!.id, role: "traffic" } });
  });

  test("duas abas: depois de trocar de loja em outra aba, o formulário antigo não grava em loja nenhuma", async () => {
    const actions = await import("@/app/admin/(panel)/actions");
    const a = await seedStore("Loja A");
    const b = await seedStore("Loja B");
    const me = await member(a.storeId, "owner");
    await t.ownerDb.insert(membership).values({ userId: me.userId, storeId: b.storeId, role: "owner" });
    // A outra aba trocou para B: o cookie (um só por navegador) agora é da sessão de B; esta aba foi renderizada em A.
    jar.set(SESSION_COOKIE, await createSession(me.userId, b.storeId, await authStartedAt()));
    tabStore = a.storeId;
    const pix = { key: "pix@loja-a.com.br", name: "Loja A", city: "Sao Paulo" };
    const settings = { storeName: "Nome errado" };
    const results = [
      await actions.savePixManualAction(pix),
      await actions.updateSettingsAction(settings),
      await actions.createOfferAction({ name: "Oferta de A", slug: "oferta-a", priceCents: 990, methods: ["pix"], pixMode: "manual", productIds: [] }),
      await actions.createMcpTokenAction({ name: "agente", role: "reader" }),
      await actions.inviteAction({ email: newEmail(), role: "support" }),
    ];
    for (const r of results) expect(r).toEqual({ ok: false, error: STALE_TAB_MESSAGE, code: "conflict" });
    // Nada mudou no banco, nem em B (a loja da sessão) nem em A.
    for (const storeId of [a.storeId, b.storeId]) {
      expect(await t.ownerDb.select().from(integration).where(eq(integration.storeId, storeId))).toEqual([]);
      expect(await t.ownerDb.select().from(offer).where(eq(offer.storeId, storeId))).toEqual([]);
      expect(await t.ownerDb.select().from(mcpToken).where(eq(mcpToken.storeId, storeId))).toEqual([]);
      expect(await t.ownerDb.select().from(teamInvite).where(eq(teamInvite.storeId, storeId))).toEqual([]);
    }
    const names = await t.ownerDb.select({ name: store.name }).from(store).where(eq(store.id, b.storeId));
    expect(names).toEqual([{ name: "Loja B" }]);
    // Sem o cabeçalho (tela de fora do painel ou sem JavaScript) também recusa.
    tabStore = null;
    expect(await actions.savePixManualAction(pix)).toEqual({ ok: false, error: STALE_TAB_MESSAGE, code: "conflict" });
    // A troca de loja a partir da aba antiga também é recusada com a mesma mensagem.
    tabStore = a.storeId;
    expect(await actions.switchStoreAction(a.storeId)).toEqual({ ok: false, error: STALE_TAB_MESSAGE, code: "conflict" });
    // A aba recarregada (renderizada em B) grava em B.
    tabStore = b.storeId;
    expect(await actions.savePixManualAction(pix)).toMatchObject({ ok: true });
    expect(await t.ownerDb.select().from(integration).where(eq(integration.storeId, b.storeId))).toHaveLength(1);
    expect(await t.ownerDb.select().from(integration).where(eq(integration.storeId, a.storeId))).toEqual([]);
  });

  test("troca de senha: o formulário traz a loja da tela; faltando ou de outra loja, recusa antes de mexer na senha", async () => {
    const { changePasswordFormAction } = await import("@/app/admin/(panel)/actions");
    const a = await seedStore();
    const b = await seedStore();
    const OLD = "senha-antiga-123";
    const [u] = await t.ownerDb.insert(users).values({ email: newEmail(), name: "Pessoa", passwordHash: await hashPassword(OLD) }).returning({ id: users.id });
    await t.ownerDb.insert(membership).values([
      { userId: u!.id, storeId: a.storeId, role: "owner" },
      { userId: u!.id, storeId: b.storeId, role: "owner" },
    ]);
    const token = await createSession(u!.id, b.storeId, await authStartedAt());
    jar.set(SESSION_COOKIE, token);
    const hashOf = async () => (await t.ownerDb.select({ h: users.passwordHash }).from(users).where(eq(users.id, u!.id)))[0]!.h;
    const before = await hashOf();
    const form = (tab: string | null) => {
      const f = new FormData();
      f.set("currentPassword", OLD);
      f.set("newPassword", "senha-nova-456789");
      f.set("confirmPassword", "senha-nova-456789");
      if (tab !== null) f.set(TAB_STORE_FIELD, tab);
      return f;
    };
    // Tela renderizada em A (a outra aba trocou para B) e formulário sem o campo: recusa, senha e sessão intactas.
    for (const tab of [a.storeId, null, ""]) {
      expect(await redirectOf(() => changePasswordFormAction(form(tab)))).toBe("/admin/senha?erro=outra-aba");
    }
    expect(await hashOf()).toBe(before);
    expect(await lookupSession(token)).toMatchObject({ storeId: b.storeId });
    // Tela da loja da sessão: troca.
    expect(await redirectOf(() => changePasswordFormAction(form(b.storeId)))).toBe("/admin/senha?ok=1");
    expect(await hashOf()).not.toBe(before);
  });

  test("troca obrigatória da senha temporária numa aba válida: troca e desliga a obrigação", async () => {
    const { changePasswordFormAction } = await import("@/app/admin/(panel)/actions");
    const { storeId } = await seedStore();
    const TEMP = "temporaria-123456";
    const [u] = await t.ownerDb
      .insert(users)
      .values({ email: newEmail(), name: "Nova", passwordHash: await hashPassword(TEMP), mustChangePassword: true })
      .returning({ id: users.id });
    await t.ownerDb.insert(membership).values({ userId: u!.id, storeId, role: "owner" });
    jar.set(SESSION_COOKIE, await createSession(u!.id, storeId, await authStartedAt()));
    const f = new FormData();
    f.set("currentPassword", TEMP);
    f.set("newPassword", "senha-definitiva-123");
    f.set("confirmPassword", "senha-definitiva-123");
    f.set(TAB_STORE_FIELD, storeId);
    expect(await redirectOf(() => changePasswordFormAction(f))).toBe("/admin/senha?ok=1");
    const [row] = await t.ownerDb.select({ must: users.mustChangePassword }).from(users).where(eq(users.id, u!.id));
    expect(row!.must).toBe(false);
    expect(await lookupSession(jar.get(SESSION_COOKIE)!)).toMatchObject({ storeId, mustChangePassword: false });
  });

  test("Sair: apaga a sessão e expira o cookie com os mesmos atributos da emissão (Secure, HttpOnly, Path=/, sem Domain)", async () => {
    const { logoutAction } = await import("@/app/admin/(panel)/actions");
    const { storeId } = await seedStore();
    const me = await member(storeId, "support");
    expect(await redirectOf(() => logoutAction())).toBe("/admin/login");
    expect(jar.has(SESSION_COOKIE)).toBe(false);
    expect(await lookupSession(me.token)).toBeNull();
    const opts = cookieOpts.get(SESSION_COOKIE)!;
    expect(opts).toMatchObject({ httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 0 });
    expect("domain" in opts).toBe(false);
  });

  test("switchStoreAction: no MODE=single (o dos testes) a troca é recusada; cookie e sessão continuam os mesmos", async () => {
    const { switchStoreAction } = await import("@/app/admin/(panel)/actions");
    const a = await seedStore();
    const b = await seedStore();
    const me = await member(a.storeId, "owner");
    await t.ownerDb.insert(membership).values({ userId: me.userId, storeId: b.storeId, role: "owner" });
    let r: unknown;
    expect(await redirectOf(async () => (r = await switchStoreAction(b.storeId)))).toBeNull();
    expect(r).toEqual({ ok: false, error: "Não foi possível abrir esta loja. Atualize a página e tente de novo.", code: "forbidden" });
    expect(jar.get(SESSION_COOKIE)).toBe(me.token);
    expect(await lookupSession(me.token)).toMatchObject({ storeId: a.storeId });
  });

  test("acceptInviteAction: o campo loja não escolhe outra loja fora do host do painel (MODE=single: vale a loja do host)", async () => {
    const { acceptInviteAction } = await import("@/app/admin/actions");
    const found = await resolveStore("localhost:3000");
    const storeId = found ? found.id : (await seedStore()).storeId;
    const other = await seedStore("Outra");
    // Convite pendente da OUTRA loja: com o host da loja da instalação, `loja=<outra>` não o encontra.
    const email = newEmail();
    const token = "inv" + "_" + randomBytes(32).toString("base64url");
    await t.ownerDb.insert(teamInvite).values({ storeId: other.storeId, email, emailHash: sha256(email), role: "support", tokenHash: inviteTokenHash(token), expiresAt: new Date(Date.now() + 86_400_000) });
    const form = new FormData();
    form.set("token", token);
    form.set("loja", other.storeId);
    form.set("mode", "new");
    form.set("name", "Pessoa");
    form.set("password", "senha-do-convidado-123");
    form.set("confirmPassword", "senha-do-convidado-123");
    expect(await acceptInviteAction(null, form)).toMatchObject({ gone: true });
    expect(storeId).not.toBe(other.storeId);
    expect(jar.has(SESSION_COOKIE)).toBe(false);
  });

  test("acceptInviteAction: convite inválido e senhas diferentes voltam como estado da página, sem cookie", async () => {
    const { acceptInviteAction } = await import("@/app/admin/actions");
    const form = new FormData();
    form.set("token", "x");
    form.set("mode", "new");
    form.set("name", "Pessoa");
    form.set("password", "senha-do-convidado-123");
    form.set("confirmPassword", "senha-do-convidado-123");
    expect(await acceptInviteAction(null, form)).toMatchObject({ gone: true });
    form.set("confirmPassword", "outra-senha-qualquer");
    expect(await acceptInviteAction(null, form)).toMatchObject({ error: "As senhas não conferem." });
    expect(jar.has(SESSION_COOKIE)).toBe(false);
  });

  test("acceptInviteAction: senha errada (conta que já existe) mantém o cookie e a sessão anterior", async () => {
    const { acceptInviteAction } = await import("@/app/admin/actions");
    const found = await resolveStore("localhost:3000");
    const storeId = found ? found.id : (await seedStore()).storeId;
    const before = await member(storeId, "support");

    const email = newEmail();
    await t.ownerDb.insert(users).values({ email, name: "Conta Antiga", passwordHash: await hashPassword("senha-certa-da-conta-123") });
    const token = "inv" + "_" + randomBytes(32).toString("base64url");
    await t.ownerDb.insert(teamInvite).values({ storeId, email, emailHash: sha256(email), role: "support", tokenHash: inviteTokenHash(token), expiresAt: new Date(Date.now() + 86_400_000) });

    const form = new FormData();
    form.set("token", token);
    form.set("mode", "existing");
    form.set("password", "senha-errada-qualquer-1");
    const state = await acceptInviteAction(null, form);
    expect(state).toMatchObject({ hasAccount: true });
    expect(state?.error).toMatch(/^Senha incorreta/);
    expect(jar.get(SESSION_COOKIE)).toBe(before.token);
    expect(await t.ownerDb.select().from(session).where(eq(session.idHash, sha256(before.token)))).toHaveLength(1);
  });

  test("acceptInviteAction: depois de um erro o nome volta para o formulário; as senhas, nunca", async () => {
    const { acceptInviteAction } = await import("@/app/admin/actions");
    const form = new FormData();
    form.set("token", "x");
    form.set("mode", "new");
    form.set("name", "Pessoa Convidada");
    form.set("password", "senha-do-convidado-123");
    form.set("confirmPassword", "outra-senha-qualquer");
    const state = await acceptInviteAction(null, form);
    expect(state).toEqual({ error: "As senhas não conferem.", name: "Pessoa Convidada" });
    expect(JSON.stringify(state)).not.toContain("senha-do-convidado");
  });
});

async function ownerLoggedIn() {
  const { storeId } = await seedStore("Loja do app");
  const [u] = await t.ownerDb.insert(users).values({ email: `dono-${randomBytes(4).toString("hex")}@example.com`, name: "Dona", passwordHash: "x" }).returning({ id: users.id });
  await t.ownerDb.insert(membership).values({ userId: u!.id, storeId, role: "owner" });
  jar.set(SESSION_COOKIE, await createSession(u!.id, storeId, await authStartedAt()));
  return { storeId, userId: u!.id };
}

test("a página da oferta informa ao editor (e ao cartão da cobrança no app) se já há pedidos", async () => {
  const { default: OfferPage } = await import("@/app/admin/(panel)/offers/[id]/page");
  const { OfferEditor } = await import("@/app/admin/(panel)/offers/[id]/editor");
  const { AppBillingCard } = await import("@/app/admin/(panel)/offers/[id]/app-billing");
  const { storeId } = await ownerLoggedIn();
  try {
    const { id } = await seedAppOffer(storeId);
    const page = () => OfferPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) });
    const editor = (hasOrders: boolean) => ({
      props: {
        children: [
          { type: OfferEditor, props: { offer: { id, hasOrders } } },
          { type: AppBillingCard, props: { initial: { id, hasOrders, cycle: null, recurrence: "none", quantity: null, pairOfferId: null } } },
        ],
      },
    });

    expect(await page()).toMatchObject(editor(false));
    await seedAppOrder(storeId, { offerId: id, account: "conta-teste", status: "expired" });
    expect(await page()).toMatchObject(editor(true));
  } finally {
    jar.delete(SESSION_COOKIE);
  }
});

describe("server actions das chaves de integração (cartão do app em Conexões)", () => {
  test("createIntegrationKeyAction cria token com papel integration (a chave volta só no data); revokeIntegrationKeyAction só revoga chave integration", async () => {
    const { createIntegrationKeyAction, createMcpTokenAction, revokeIntegrationKeyAction } = await import("@/app/admin/(panel)/actions");
    const { storeId } = await ownerLoggedIn();
    const created = await createIntegrationKeyAction("AppExemplo");
    expect(created).toMatchObject({ ok: true, message: "Chave criada." });
    if (!created.ok) return;
    expect(created.data.role).toBe("integration");
    expect(created.message).not.toContain(created.data.token);

    const mcp = await createMcpTokenAction({ name: "Agente", role: "reader" });
    if (!mcp.ok) throw new Error("token MCP não criado");
    const refused = await revokeIntegrationKeyAction((mcp.data as { id: string }).id);
    expect(refused).toMatchObject({ ok: false, code: "not_found" });

    expect(await revokeIntegrationKeyAction(created.data.id)).toMatchObject({ ok: true, message: "Chave revogada. O app deixou de acessar a API." });
    const rows = await withStore(storeId, (tx) => tx.select({ role: mcpToken.role, revokedAt: mcpToken.revokedAt }).from(mcpToken));
    expect(rows.find((r) => r.role === "reader")?.revokedAt).toBeNull();
    expect(rows.find((r) => r.role === "integration")?.revokedAt).toBeInstanceOf(Date);
  });
});
