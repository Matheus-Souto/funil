// Cobrança de apps, fase 2 (docs/integracao-apps.md, seção 11), ponta a ponta numa instância multi própria com o
// serviço de cartão isolado: cobrança da oferta configurada pelo painel (cartão "Cobrança no app"), créditos por
// quantidade com faixas, renovação automática no cartão pelo iframe do cartão (assinatura no Asaas falso), avisos
// `assinatura.*`, tela Assinaturas, CSP do checkout embutido e cancelamento pela API.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { FakeApp } from "./support/fake-app";
import { PLATFORM_DOMAIN, RUN_DIR, hostResolverArgs, startMultiApp, type HostResponse, type MultiApp } from "./support/multi-app";
import { DESKTOP, firstLogin, seedAction } from "./support/panel";

// Sem trace nem captura de tela: o cenário de cartão digita número e CVV de teste.
test.use({ launchOptions: { args: hostResolverArgs() }, trace: "off", screenshot: "off" });

const stamp = Date.now();
const STORE = { name: "Loja de Planos", slug: "loja-planos", email: `dono.planos.${stamp}@example.test`, password: "senha-dos-planos-123" };
const HOST = `${STORE.slug}.localhost`;
const PLAN = { slug: "plus-mensal", name: "Plano Plus", appCode: "plus_mensal", priceCents: 23700, price: "R$ 237,00" };
const ANNUAL = { slug: "plus-anual", name: "Plano Plus anual", appCode: "plus_anual", priceCents: 237000 };
const CREDITS = { slug: "creditos", name: "créditos", appCode: "creditos", priceCents: 100 };
/** Cartão e CVV da lista do verify (E2E_CARDS/E2E_CVVS): aprovado pelo Asaas falso. */
const CARD = { number: "4111 1111 1111 1111", holder: "PESSOA E SILVA", expiry: "12/34", cvv: "582" };
const RETURN_HOST = "app.exemplo.com.br";
const RETORNO = `https://${RETURN_HOST}/planos`;
const BUYER = { nome: "Pessoa Assinante da Silva", email: `assinante.${stamp}@exemplo.com`, telefone: "11987654321", cpf: "52998224725" };
const conta = (tag: string) => `conta-${tag}-${stamp}`;

let multi: MultiApp;
let owner: Page;
const app = new FakeApp();
let apiKey = "";
let asaasWebhook = { url: "", token: "" };

async function blockMeta(context: BrowserContext) {
  await context.route(/^https:\/\/(connect|www)\.facebook\.(net|com)\//, (r) => r.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
}

/** Mesmas regras do `logs_no_card` do scripts/verify.sh; só booleanos. */
function cardInLog(text: string): { number: boolean; cvv: boolean; cvvKey: boolean } {
  const n = CARD.number.replace(/ /g, "");
  const number = new RegExp(`${n.slice(0, 4)} ?${n.slice(4, 8)} ?${n.slice(8, 12)} ?${n.slice(12, 16)}`).test(text);
  const cvv = new RegExp(`(c[cv]v|cvc)["' :=]*${CARD.cvv}([^0-9]|$)|(^|["' ])${CARD.cvv}(["' ]|$)`, "im").test(text);
  return { number, cvv, cvvKey: /"(ccv|cvv)"/i.test(text) };
}

async function api(path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> | null; raw: HostResponse }> {
  const raw = await multi.hostRequest(HOST, `/api/integracao/v1/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: raw.status, json: raw.text ? (JSON.parse(raw.text) as Record<string, unknown>) : null, raw };
}

async function openSession(page: Page, url: string, extraQuery = "") {
  const u = new URL(url);
  await page.goto(`${multi.storeOrigin(STORE.slug)}${u.pathname}${u.search}${extraQuery}`);
}

/** Abre o checkout sob a origem HTTPS permitida, roteando a loja de teste para o app HTTP local. */
async function openEmbeddedInParent(page: Page, url: string) {
  const shopHost = `${STORE.slug}.${PLATFORM_DOMAIN}`;
  const embedUrl = new URL(url);
  embedUrl.protocol = "https:";
  // platformBaseUrl usa https://<slug>.localhost sem porta; hostRequest leva a chamada à porta local do Next.
  await page.context().route(`https://${shopHost}/**`, async (route) => {
    const request = route.request();
    const requestUrl = new URL(request.url());
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers())) {
      if (!["host", "content-length", "accept-encoding", "connection"].includes(name) && typeof value === "string") headers[name] = value;
    }
    // O HTTPS do link não tem porta; alinhe o host encaminhado com Origin para validação do Server Action do Next.
    headers["x-forwarded-host"] = shopHost;
    const response = await multi.hostRequest(shopHost, `${requestUrl.pathname}${requestUrl.search}`, {
      method: request.method() as "GET" | "POST",
      headers,
      ...(request.postData() !== null ? { body: request.postData()! } : {}),
    });
    const responseHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(response.headers)) {
      if (["content-length", "transfer-encoding", "connection", "content-encoding"].includes(name.toLowerCase()) || value === undefined) continue;
      responseHeaders[name] = Array.isArray(value) ? value.join(", ") : value;
    }
    await route.fulfill({ status: response.status, headers: responseHeaders, body: response.text });
  });
  await page.context().route("https://app.exemplo.com.br/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html><body><script>window.messages=[];window.addEventListener("message",e=>window.messages.push({origin:e.origin,data:e.data}))</script><iframe title="checkout" src="${embedUrl}"></iframe></body></html>`,
    }),
  );
  await page.goto("https://app.exemplo.com.br/planos");
  const checkout = page.frameLocator('iframe[title="checkout"]');
  await expect(checkout.getByLabel("CPF", { exact: true })).toBeVisible();
  return checkout;
}

async function payPix(page: Page): Promise<void> {
  const code = (await page.getByTestId("pix-code").textContent())!.trim();
  const paymentId = code.replace(/^00020126fake/, "");
  const r = await fetch(`${multi.asaasBase}/__control/pay/${paymentId}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ callbackUrl: asaasWebhook.url, token: asaasWebhook.token }),
  });
  expect(((await r.json()) as { webhookStatus: number }).webhookStatus).toBe(200);
}

/** Avisos autênticos de um tipo, na ordem em que chegaram. */
const noticesOfType = (tipo: string) => app.deliveries.filter((d) => d.authentic && d.notice?.tipo === tipo).map((d) => d.notice!);

/** Abre o cartão "Cobrança no app" da oferta no painel. */
async function billingCard(slug: string) {
  await owner.goto(`${multi.panelOrigin}/admin/offers`);
  await owner.getByRole("link", { name: `Editar ${slug}`, exact: true }).click();
  const card = owner.locator("section", { has: owner.getByRole("heading", { name: "Cobrança no app" }) });
  await expect(card).toBeVisible();
  return card;
}

test.describe("planos recorrentes, quantidade e checkout embutido (docs/integracao-apps.md, seção 11)", () => {
  test.describe.configure({ mode: "serial", timeout: 30_000 });

  test.beforeAll(async ({ browser }) => {
    multi = await startMultiApp("planos", { card: true });
    await app.start();
    const created = await multi.createStore({ name: STORE.name, slug: STORE.slug, ownerEmail: STORE.email });
    owner = await browser.newPage({ viewport: DESKTOP, reducedMotion: "reduce" });
    await blockMeta(owner.context());
    await firstLogin(owner, multi.panelOrigin, { email: STORE.email, temporaryPassword: created.temporaryPassword, password: STORE.password, storeName: STORE.name });
    const { apiKey: asaasKey } = (await (await fetch(`${multi.asaasBase}/__control/key`)).json()) as { apiKey: string };
    const asaas = await seedAction<{ webhookUrl: string; webhookToken: string }>(owner, "connections.saveAsaas", { env: "sandbox", apiKey: asaasKey });
    asaasWebhook = { url: asaas.webhookUrl, token: asaas.webhookToken };
    for (const o of [PLAN, ANNUAL, CREDITS]) {
      await seedAction(owner, "offers.create", { slug: o.slug, name: o.name, delivery: "app", appCode: o.appCode, priceCents: o.priceCents, methods: ["pix", "card"], pixMode: "asaas" });
    }
    // Conexões → App (integração): webhook, Hosts de retorno e chave, como o dono faz.
    await owner.goto(`${multi.panelOrigin}/admin/connections`);
    await owner.getByRole("button", { name: "Conectar App (integração)" }).click();
    const card = owner.locator("#app");
    await card.getByLabel("URL do webhook").fill(app.url);
    await card.getByLabel("Hosts de retorno").fill(RETURN_HOST);
    await card.getByRole("button", { name: "Salvar webhook" }).click();
    await owner.getByRole("dialog", { name: "Salvar o webhook do app?" }).getByRole("button", { name: "Salvar" }).click();
    await expect(card.getByText("Copie agora: o segredo não aparece de novo.")).toBeVisible();
    app.secret = (await card.locator("code[title]").first().getAttribute("title"))!;
    await card.getByRole("button", { name: "Já copiei" }).click();
    await card.getByLabel("Nome da chave").fill("App de planos E2E");
    await card.getByRole("button", { name: "Criar chave" }).click();
    await expect(card.getByText("Copie agora: a chave não aparece de novo.")).toBeVisible();
    apiKey = (await card.locator("code[title]").first().getAttribute("title"))!;
    await card.getByRole("button", { name: "Já copiei" }).click();
  });

  test.beforeEach(async ({ context }) => {
    await blockMeta(context);
  });

  test.afterAll(async () => {
    try {
      await Promise.allSettled([owner?.close(), app.stop()]);
    } finally {
      await multi?.stop();
    }
    for (const file of ["multi-planos-app.log", "multi-planos-card.log"]) {
      const path = join(RUN_DIR, file);
      if (existsSync(path)) expect(cardInLog(readFileSync(path, "utf8")), file).toEqual({ number: false, cvv: false, cvvKey: false });
    }
  });

  test("painel: o cartão Cobrança no app configura o plano mensal com renovação e os créditos por quantidade", async () => {
    let card = await billingCard(PLAN.name);
    await card.getByRole("combobox", { name: "Ciclo" }).click();
    await owner.getByRole("option", { name: "Mensal" }).click();
    const monthlyRecurrence = card.getByRole("switch", { name: "Renovação automática" });
    if ((await monthlyRecurrence.getAttribute("aria-checked")) !== "true") await monthlyRecurrence.click();
    await expect(monthlyRecurrence).toHaveAttribute("aria-checked", "true");
    await card.getByRole("button", { name: "Salvar cobrança" }).click();
    await expect(card.getByText("Cobrança salva.")).toBeVisible();
    card = await billingCard(PLAN.name);
    await expect(card.getByRole("switch", { name: "Renovação automática" })).toHaveAttribute("aria-checked", "true");

    card = await billingCard(ANNUAL.name);
    await card.getByRole("combobox", { name: "Ciclo" }).click();
    await owner.getByRole("option", { name: "Anual" }).click();
    const annualRecurrence = card.getByRole("switch", { name: "Renovação automática" });
    if ((await annualRecurrence.getAttribute("aria-checked")) !== "true") await annualRecurrence.click();
    await expect(annualRecurrence).toHaveAttribute("aria-checked", "true");
    await card.getByRole("button", { name: "Salvar cobrança" }).click();
    await expect(card.getByText("Cobrança salva.")).toBeVisible();

    card = await billingCard(CREDITS.name);
    await card.getByRole("switch", { name: "Preço por quantidade" }).click();
    await expect(card.getByLabel("Quantidade mínima")).toHaveValue("1");
    await card.getByRole("button", { name: "Salvar cobrança" }).click();
    await expect(card.getByText("Cobrança salva.")).toBeVisible();
  });

  test("créditos por quantidade: total no servidor, checkout com a quantidade e aviso com quantidade", async ({ page }) => {
    const forbidden = await api("pagamentos", { conta: conta("q"), oferta: CREDITS.slug, email: BUYER.email, nome: BUYER.nome });
    expect(forbidden.status).toBe(422);
    expect(forbidden.json).toMatchObject({ erro: { detalhes: [{ campo: "quantidade" }] } });
    const created = await api("pagamentos", { conta: conta("q"), oferta: CREDITS.slug, email: BUYER.email, nome: BUYER.nome, telefone: BUYER.telefone, quantidade: 25 });
    expect(created.status).toBe(201);
    expect(created.json!.total_centavos).toBe(2500);
    await openSession(page, String(created.json!.url));
    await expect(page.getByText("25 × R$ 1,00").first()).toBeVisible();
    await page.getByLabel("CPF").fill(BUYER.cpf);
    await page.getByRole("button", { name: "Gerar Pix de R$ 25,00" }).click();
    await expect(page).toHaveURL(/\/o\/[\w-]+$/);
    const publicId = new URL(page.url()).pathname.split("/").pop()!;
    await payPix(page);
    await expect(page.getByRole("heading", { name: "Pagamento confirmado!" })).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => app.noticesOf(publicId).length, { timeout: 20_000 }).toBe(1);
    expect(app.noticesOf(publicId)[0]!.dados).toMatchObject({ app_code: CREDITS.appCode, valor_centavos: 2500, quantidade: 25, renovacao: false, assinatura: null });
  });

  test("renovação automática no cartão: assinatura no Asaas, pagamento.confirmado com assinatura e assinatura.criada; tela Assinaturas", async ({ page }) => {
    const created = await api("pagamentos", { conta: conta("r"), oferta: PLAN.slug, email: BUYER.email, nome: BUYER.nome, telefone: BUYER.telefone, retorno: RETORNO });
    expect(created.status).toBe(201);
    await openSession(page, String(created.json!.url), "&metodo=cartao");
    await expect(page.getByRole("radio", { name: /Renovação automática/ })).toHaveAttribute("aria-checked", "true");
    await page.getByRole("radio", { name: /Cartão/ }).check();
    const frame = page.frameLocator('iframe[title="Dados do cartão"]');
    await expect(frame.getByLabel("Número do cartão")).toBeVisible();
    await page.getByLabel("CPF", { exact: true }).fill(BUYER.cpf);
    await frame.getByLabel("Número do cartão").fill(CARD.number);
    await frame.getByLabel("Nome impresso no cartão").fill(CARD.holder);
    await frame.getByLabel("Validade").fill(CARD.expiry);
    await frame.getByLabel("CVV").fill(CARD.cvv);
    await frame.getByLabel("CEP").fill("01310100");
    await frame.getByLabel("Número", { exact: true }).fill("100");
    await page.getByRole("button", { name: `Pagar ${PLAN.price}` }).click();
    await expect(page).toHaveURL(/\/o\/[\w-]+$/);
    const publicId = new URL(page.url()).pathname.split("/").pop()!;
    await expect(page.getByRole("heading", { name: "Pagamento confirmado!" })).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => app.noticesOf(publicId).length, { timeout: 20_000 }).toBe(1);
    const confirmed = app.noticesOf(publicId)[0]!.dados as Record<string, unknown>;
    expect(confirmed).toMatchObject({ app_code: PLAN.appCode, metodo: "cartao", renovacao: false, upgrade: false });
    expect(String(confirmed.assinatura)).toMatch(/^ass_/);
    expect(typeof confirmed.periodo_fim).toBe("string");
    await expect.poll(() => noticesOfType("assinatura.criada").length, { timeout: 20_000 }).toBe(1);
    expect(noticesOfType("assinatura.criada")[0]!.dados).toMatchObject({ assinatura: confirmed.assinatura, ciclo: "mensal", metodo: "cartao", pedido: null });

    await owner.goto(`${multi.panelOrigin}/admin/assinaturas`);
    await expect(owner.getByRole("heading", { name: "Assinaturas" })).toBeVisible();
    await expect(owner.getByText(String(confirmed.assinatura))).toBeVisible();
    await expect(owner.getByText("Ativa").first()).toBeVisible();

    // Cancelamento pela API do app: 200 (idempotente) e assinatura.cancelada com motivo app.
    for (let i = 0; i < 2; i++) {
      const r = await api("assinaturas/cancelar", { conta: conta("r"), assinatura: confirmed.assinatura });
      expect([r.status, r.json]).toEqual([200, { status: "cancelada" }]);
    }
    await expect.poll(() => noticesOfType("assinatura.cancelada").length, { timeout: 20_000 }).toBe(1);
    expect(noticesOfType("assinatura.cancelada")[0]!.dados).toMatchObject({ motivo: "app", assinatura: confirmed.assinatura });
  });

  test("renovação automática no Pix: cria a assinatura após a primeira confirmação e cobra o ciclo seguinte", async ({ page }) => {
    const created = await api("pagamentos", { conta: conta("pix-rec"), oferta: PLAN.slug, email: BUYER.email, nome: BUYER.nome, telefone: BUYER.telefone, retorno: RETORNO });
    expect(created.status).toBe(201);
    await openSession(page, String(created.json!.url));
    await expect(page.getByRole("radio", { name: /Renovação automática/ })).toHaveAttribute("aria-checked", "true");
    await page.getByLabel("CPF", { exact: true }).fill(BUYER.cpf);
    await page.getByRole("button", { name: `Gerar Pix de ${PLAN.price}` }).click();
    await expect(page).toHaveURL(/\/o\/[\w-]+$/);
    const firstOrder = new URL(page.url()).pathname.split("/").pop()!;
    await payPix(page);
    await expect(page.getByRole("heading", { name: "Pagamento confirmado!" })).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => app.noticesOf(firstOrder).length, { timeout: 20_000 }).toBe(1);
    const confirmed = app.noticesOf(firstOrder)[0]!.dados;
    expect(confirmed).toMatchObject({ app_code: PLAN.appCode, metodo: "pix", renovacao: false });
    expect(String(confirmed.assinatura)).toMatch(/^ass_/);
    await expect.poll(() => noticesOfType("assinatura.criada").some((n) => n.dados.assinatura === confirmed.assinatura), { timeout: 20_000 }).toBe(true);

    const state = (await (await fetch(`${multi.asaasBase}/__control/subscriptions`)).json()) as { subscriptions: { id: string; billingType: string; externalReference: string | null; payments: { id: string; status: string }[] }[] };
    const asaas = state.subscriptions.find((s) => s.billingType === "PIX" && s.payments.some((p) => p.status === "PENDING"));
    expect(asaas).toBeDefined();
    const cyclePayment = asaas!.payments.find((p) => p.status === "PENDING")!;
    const cycle = await fetch(`${multi.asaasBase}/__control/pay/${cyclePayment.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ callbackUrl: asaasWebhook.url, token: asaasWebhook.token }),
    });
    expect(((await cycle.json()) as { webhookStatus: number }).webhookStatus).toBe(200);
    await expect.poll(() => app.deliveries.filter((d) => d.authentic && d.notice?.tipo === "pagamento.confirmado" && d.notice.dados.assinatura === confirmed.assinatura && d.notice.dados.renovacao === true).length, { timeout: 20_000 }).toBe(1);
    const cycleNotice = app.deliveries.find((d) => d.authentic && d.notice?.tipo === "pagamento.confirmado" && d.notice.dados.assinatura === confirmed.assinatura && d.notice.dados.renovacao === true)!.notice!;
    expect(cycleNotice.dados).toMatchObject({ app_code: PLAN.appCode, metodo: "pix", renovacao: true, valor_centavos: PLAN.priceCents });
  });

  test("upgrade proporcional e downgrade agendado atualizam a assinatura e avisam o app", async ({ page }) => {
    const created = await api("pagamentos", { conta: conta("troca"), oferta: PLAN.slug, email: BUYER.email, nome: BUYER.nome, telefone: BUYER.telefone, retorno: RETORNO });
    expect(created.status).toBe(201);
    await openSession(page, String(created.json!.url), "&metodo=cartao");
    await page.getByRole("radio", { name: /Cartão/ }).check();
    const frame = page.frameLocator('iframe[title="Dados do cartão"]');
    await expect(frame.getByLabel("Número do cartão")).toBeVisible();
    await page.getByLabel("CPF", { exact: true }).fill(BUYER.cpf);
    await frame.getByLabel("Número do cartão").fill(CARD.number);
    await frame.getByLabel("Nome impresso no cartão").fill(CARD.holder);
    await frame.getByLabel("Validade").fill(CARD.expiry);
    await frame.getByLabel("CVV").fill(CARD.cvv);
    await frame.getByLabel("CEP").fill("01310100");
    await frame.getByLabel("Número", { exact: true }).fill("100");
    await page.getByRole("button", { name: `Pagar ${PLAN.price}` }).click();
    await expect(page).toHaveURL(/\/o\/[\w-]+$/);
    const firstOrder = new URL(page.url()).pathname.split("/").pop()!;
    await expect(page.getByRole("heading", { name: "Pagamento confirmado!" })).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => app.noticesOf(firstOrder).length, { timeout: 20_000 }).toBe(1);
    const subscription = app.noticesOf(firstOrder)[0]!.dados.assinatura!;

    const upgrade = await api("pagamentos", { conta: conta("troca"), oferta: ANNUAL.slug, email: BUYER.email, nome: BUYER.nome, telefone: BUYER.telefone, retorno: RETORNO, upgrade: { valor_centavos: 5000, assinatura: subscription } });
    expect(upgrade.status).toBe(201);
    expect(upgrade.json!.total_centavos).toBe(5000);
    await openSession(page, String(upgrade.json!.url), "&metodo=cartao");
    await expect(page.getByRole("radio", { name: /Renovação automática/ })).toHaveCount(0);
    await page.getByRole("radio", { name: /Cartão/ }).check();
    const upgradeFrame = page.frameLocator('iframe[title="Dados do cartão"]');
    await expect(upgradeFrame.getByLabel("Número do cartão")).toBeVisible();
    await page.getByLabel("CPF", { exact: true }).fill(BUYER.cpf);
    await upgradeFrame.getByLabel("Número do cartão").fill(CARD.number);
    await upgradeFrame.getByLabel("Nome impresso no cartão").fill(CARD.holder);
    await upgradeFrame.getByLabel("Validade").fill(CARD.expiry);
    await upgradeFrame.getByLabel("CVV").fill(CARD.cvv);
    await upgradeFrame.getByLabel("CEP").fill("01310100");
    await upgradeFrame.getByLabel("Número", { exact: true }).fill("100");
    await page.getByRole("button", { name: "Pagar R$ 50,00" }).click();
    await expect(page).toHaveURL(/\/o\/[\w-]+$/);
    const upgradeOrder = new URL(page.url()).pathname.split("/").pop()!;
    await expect(page.getByRole("heading", { name: "Pagamento confirmado!" })).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => app.noticesOf(upgradeOrder).length, { timeout: 20_000 }).toBe(1);
    expect(app.noticesOf(upgradeOrder)[0]!.dados).toMatchObject({ app_code: ANNUAL.appCode, valor_centavos: 5000, upgrade: true, periodo_fim: null, assinatura: null });
    await expect.poll(() => noticesOfType("assinatura.alterada").some((n) => n.dados.assinatura === subscription && n.dados.app_code === ANNUAL.appCode), { timeout: 20_000 }).toBe(true);

    const downgrade = await api("assinaturas/trocar", { conta: conta("troca"), assinatura: subscription, oferta: PLAN.slug });
    expect(downgrade.status).toBe(200);
    expect(downgrade.json).toMatchObject({ status: "agendada", a_partir_de: expect.any(String) });
    await expect.poll(() => noticesOfType("assinatura.alterada").some((n) => n.dados.assinatura === subscription && n.dados.app_code === PLAN.appCode), { timeout: 20_000 }).toBe(true);
    const state = (await (await fetch(`${multi.asaasBase}/__control/subscriptions`)).json()) as { subscriptions: { externalReference: string | null; value: number; cycle: string; status: string }[] };
    expect(state.subscriptions.some((s) => s.value === PLAN.priceCents / 100 && s.cycle === "MONTHLY" && s.status === "ACTIVE")).toBe(true);
    const cancelled = await api("assinaturas/cancelar", { conta: conta("troca"), assinatura: subscription });
    expect(cancelled.status).toBe(200);
  });

  test("checkout embutido: só a sessão embutida libera frame-ancestors para os Hosts de retorno; o resto continua 'none'", async ({ page }) => {
    // E-mail próprio: o Funil limita 5 cobranças Asaas por e-mail por hora (ASAAS_LIMITS) e os testes acima já usam o do BUYER.
    const EMBED_EMAIL = `embutido.${stamp}@exemplo.com`;
    const missing = await api("pagamentos", { conta: conta("e"), oferta: CREDITS.slug, email: EMBED_EMAIL, nome: BUYER.nome, telefone: BUYER.telefone, quantidade: 10, embutido: true });
    expect(missing.status).toBe(422);
    const embed = await api("pagamentos", { conta: conta("e"), oferta: CREDITS.slug, email: EMBED_EMAIL, nome: BUYER.nome, telefone: BUYER.telefone, quantidade: 10, embutido: true, retorno: RETORNO });
    expect(embed.status).toBe(201);
    const url = new URL(String(embed.json!.url));
    expect(url.searchParams.get("embed")).toBe("1");
    const embedded = await multi.hostRequest(HOST, `${url.pathname}${url.search}`);
    expect(String(embedded.headers["content-security-policy"])).toContain(`frame-ancestors https://${RETURN_HOST}`);
    const plain = await api("pagamentos", { conta: conta("e"), oferta: CREDITS.slug, email: EMBED_EMAIL, nome: BUYER.nome, telefone: BUYER.telefone, quantidade: 10 });
    const p = new URL(String(plain.json!.url));
    const forged = await multi.hostRequest(HOST, `${p.pathname}${p.search}&embed=1`);
    expect(String(forged.headers["content-security-policy"])).toContain("frame-ancestors 'none'");
    // O checkout embutido abre compacto (sem o cabeçalho da loja) e o iframe do cartão autoriza o app na cadeia.
    const checkout = await openEmbeddedInParent(page, url.toString());
    const expectedCheckoutOrigin = `https://${STORE.slug}.${PLATFORM_DOMAIN}`;
    await expect.poll(() => page.evaluate((origin) => (window as Window & { messages?: { origin: string; data: { fonte?: string; tipo?: string } }[] }).messages?.some((m) => m.origin === origin && m.data.fonte === "funil" && m.data.tipo === "altura") ?? false, expectedCheckoutOrigin)).toBe(true);
    await checkout.getByLabel("CPF", { exact: true }).fill(BUYER.cpf);
    await checkout.getByRole("button", { name: "Gerar Pix de R$ 10,00" }).click();
    await expect(checkout.getByTestId("pix-code")).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => page.evaluate(() => (window as Window & { messages?: { data: { fonte?: string; tipo?: string } }[] }).messages?.some((m) => m.data.fonte === "funil" && m.data.tipo === "pix_gerado") ?? false)).toBe(true);
    const code = (await checkout.getByTestId("pix-code").textContent())!.trim();
    const paymentId = code.replace(/^00020126fake/, "");
    const paid = await fetch(`${multi.asaasBase}/__control/pay/${paymentId}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ callbackUrl: asaasWebhook.url, token: asaasWebhook.token }) });
    expect(((await paid.json()) as { webhookStatus: number }).webhookStatus).toBe(200);
    await expect.poll(() => page.evaluate(() => (window as Window & { messages?: { data: { fonte?: string; tipo?: string } }[] }).messages?.some((m) => m.data.fonte === "funil" && m.data.tipo === "pago") ?? false)).toBe(true);

    const cardEmbed = await api("pagamentos", { conta: conta("e-card"), oferta: CREDITS.slug, email: EMBED_EMAIL, nome: BUYER.nome, telefone: BUYER.telefone, quantidade: 10, embutido: true, retorno: RETORNO });
    expect(cardEmbed.status).toBe(201);
    await openSession(page, String(cardEmbed.json!.url));
    await page.getByText("Cartão", { exact: true }).click();
    const src = await page.locator('iframe[title="Dados do cartão"]').getAttribute("src");
    expect(new URL(src!).searchParams.get("a")).toBeTruthy();
  });
});
