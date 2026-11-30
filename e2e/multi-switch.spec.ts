// Troca de loja dentro do painel único (MODE=multi): a pessoa entra uma vez no host do painel e troca de loja por "Suas
// lojas", sem novo login. Cada teste confere o que a tela mostra E o que ficou no banco (E2E_OWNER_DATABASE_URL).
//
// Instância própria (e2e/support/multi-app.ts), serial: o estado do dono (sessão, loja atual) passa de um teste ao
// seguinte, e cada teste devolve o dono à loja alfa no fim.
//   - dono: dono da alfa e administrador da beta (papéis diferentes para provar o papel certo depois da troca);
//   - membro: dono da gama e atendimento na alfa (para "Encerrar sessões" de quem está em outra loja).
// Nomes e e-mails genéricos (repositório público).
import { createHash } from "node:crypto";
import { test, expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { PDFDocument } from "pdf-lib";
import postgres from "postgres";
import { startMultiApp, type MultiApp } from "./support/multi-app";
import { DESKTOP, firstLogin, panelFetch, seedAction, submitPasswordForm, uploadProduct } from "./support/panel";

const SESSION_COOKIE = "__Host-funil_session";
/** Mensagem da recusa de uma aba que ficou para trás (src/lib/auth/tab-store.ts). */
const STALE = "Você trocou de loja em outra aba. Recarregue a página.";
/** Recusa da troca de loja mostrada no menu (switchStoreAction): a mensagem da ação não vai para a tela. */
const UNAVAILABLE = "Não foi possível abrir esta loja. Atualize a página e tente de novo.";
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const stamp = Date.now();
const DONO = { email: `dono.${stamp}@exemplo.com`, password: "senha-do-dono-123" };
const MEMBRO = { email: `membro.${stamp}@exemplo.com`, password: "senha-do-membro-123" };
const NAME = { alfa: "Loja Alfa", beta: "Loja Beta", gama: "Loja Gama" } as const;
type Key = keyof typeof NAME;
const id = {} as Record<Key, string>;
/** Link do menu lateral (o mesmo nome existe também nos botões do rodapé). */
const navLink = (page: Page, name: string) => page.getByRole("navigation", { name: "Navegação do painel" }).getByRole("link", { name });
/** Papel mostrado no rodapé do menu lateral (nome, papel e e-mail ficam em elementos separados). */
const roleLabel = (page: Page, label: string) => page.getByRole("complementary", { name: "Menu do painel" }).getByText(label, { exact: true });
/** Link "Exportar CSV" da lista de pedidos. */
const csvLink = (page: Page) => page.getByRole("link", { name: "Exportar CSV" });
const heading = (page: Page, key: Key) => page.getByRole("heading", { name: `Boas-vindas, ${NAME[key]}` });

let multi: MultiApp;
let ctxD: BrowserContext;
let tab1: Page;
const extra: BrowserContext[] = [];
/** Senhas temporárias impressas uma vez pelo store:create. */
const temp = { dono: "", membro: "" };

/** Consulta o banco da instância com o papel dono (só para conferir o que o app gravou e para montar o cenário). */
async function db<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(multi.ownerDbUrl, { max: 1 });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

/** Loja da linha de sessão do cookie do contexto (nenhuma linha: `null`). */
async function sessionStoreOf(ctx: BrowserContext): Promise<string | null> {
  const cookie = (await ctx.cookies()).find((c) => c.name === SESSION_COOKIE);
  if (!cookie) return null;
  const rows = await db((sql) => sql<{ store_id: string }[]>`select store_id from session where id_hash = ${sha256(cookie.value)}`);
  return rows[0]?.store_id ?? null;
}

async function login(page: Page, who: { email: string; password: string }) {
  await page.goto(`${multi.panelOrigin}/admin/login`);
  await page.getByLabel("E-mail").fill(who.email);
  await page.getByLabel("Senha").fill(who.password);
  await submitPasswordForm(page, "Entrar", "/admin/login");
  // O atendimento (sem o painel de métricas) cai na lista de pedidos; os demais, no início.
  await expect(page).toHaveURL(new RegExp(`^${multi.panelOrigin.replace(/\./g, "\\.")}/admin(/orders)?$`));
}

/** "Suas lojas" → escolhe a loja e espera o painel dela. */
async function switchTo(page: Page, key: Key) {
  await page.getByRole("button", { name: "Suas lojas" }).click();
  await page.getByRole("menuitem", { name: NAME[key] }).click();
  // O nome da loja no menu lateral vale com ou sem pedidos (o título "Boas-vindas" só aparece enquanto a loja não tem vendas).
  await expect(page.getByRole("complementary", { name: "Menu do painel" }).getByRole("link", { name: NAME[key] })).toBeVisible();
}

async function newContext(browser: Browser): Promise<BrowserContext> {
  const c = await browser.newContext({ viewport: DESKTOP, reducedMotion: "reduce" });
  extra.push(c);
  return c;
}

/** Retrato das lojas e da auditoria: a recusa de uma aba antiga não pode mudar nenhuma das duas. */
const snapshot = () =>
  db(async (sql) => ({
    stores: await sql`select to_jsonb(s) as row from store s order by slug`,
    audit: await sql`select store_id, action, ok, count(*)::int as n from audit_log group by 1, 2, 3 order by 1, 2, 3`,
    products: await sql`select store_id, count(*)::int as n from product group by 1 order by 1`,
  }));

test.describe("troca de loja no painel único (MODE=multi)", () => {
  test.describe.configure({ mode: "serial", timeout: 180_000 });

  test.beforeAll(async ({ browser }) => {
    multi = await startMultiApp("troca");
    const alfa = await multi.createStore({ name: NAME.alfa, slug: "alfa", ownerEmail: DONO.email });
    id.alfa = alfa.storeId;
    // Mesma pessoa dona da segunda loja: o CLI só vincula (senha inalterada).
    const beta = await multi.cli("store:create", ["--name", NAME.beta, "--slug", "beta", "--owner-email", DONO.email]);
    expect(beta.code, beta.stderr).toBe(0);
    id.beta = /Loja criada: beta \(([0-9a-f-]{36})\)/.exec(beta.stdout)![1]!;
    expect(beta.stdout).toContain("já existia e foi vinculado como dono");
    const gama = await multi.createStore({ name: NAME.gama, slug: "gama", ownerEmail: MEMBRO.email });
    id.gama = gama.storeId;
    // O dono é só administrador na beta: o papel muda depois da troca.
    await db((sql) => sql`update membership set role = 'admin' where store_id = ${id.beta} and user_id = (select id from users where email = ${DONO.email})`);

    ctxD = await browser.newContext({ viewport: DESKTOP, reducedMotion: "reduce" });
    tab1 = await ctxD.newPage();
    // O primeiro acesso de cada um (troca da senha temporária) vive no teste que precisa dele.
    temp.dono = alfa.temporaryPassword;
    temp.membro = gama.temporaryPassword;
  });

  test.afterAll(async () => {
    try {
      await Promise.allSettled([ctxD?.close(), ...extra.map((c) => c.close())]);
    } finally {
      await multi?.stop();
    }
  });

  test("dono de duas lojas: 'Ir para o painel' em /admin/senha abre a loja e a primeira mutação já sai com a loja da tela", async () => {
    // Sem último uso gravado, o login abre a primeira loja por nome (a alfa); o link "Ir para o painel" fecha a troca de senha.
    await firstLogin(tab1, multi.panelOrigin, { email: DONO.email, temporaryPassword: temp.dono, password: DONO.password, storeName: NAME.alfa });
    expect(await sessionStoreOf(ctxD)).toBe(id.alfa);
    // Mutação logo depois da entrada: salva o e-mail de aviso pelo formulário real das configurações (passa por assertTabStore).
    await navLink(tab1, "Configurações").click();
    await expect(tab1).toHaveURL(`${multi.panelOrigin}/admin/settings`);
    await tab1.getByRole("textbox", { name: "E-mail para aviso de venda" }).fill("aviso@exemplo.com");
    await Promise.all([
      tab1.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/admin/settings"),
      tab1.getByRole("button", { name: "Salvar alterações" }).click(),
    ]);
    await expect(tab1.getByRole("region", { name: "Alterações não salvas" })).toHaveCount(0);
    expect(await db((sql) => sql`select slug, notify_email from store order by slug`)).toEqual([
      { slug: "alfa", notify_email: "aviso@exemplo.com" },
      { slug: "beta", notify_email: null },
      { slug: "gama", notify_email: null },
    ]);
  });

  test("login abre a última loja usada; 'Suas lojas' troca sem novo login e o papel acompanha a loja", async ({ browser }) => {
    await tab1.goto(`${multi.panelOrigin}/admin`);
    await expect(heading(tab1, "alfa")).toBeVisible();
    await expect(roleLabel(tab1, "Você é dono")).toBeVisible();
    const before = (await ctxD.cookies()).find((c) => c.name === SESSION_COOKIE)!.value;
    const audits = (await db((sql) => sql`select count(*)::int as n from audit_log where action = 'account.switchStore'`))[0]!.n;

    await switchTo(tab1, "beta");
    // Papel certo: administrador na beta (só o dono altera os dados da loja); a loja anterior era de dono.
    await expect(roleLabel(tab1, "Administrador")).toBeVisible();
    await tab1.goto(`${multi.panelOrigin}/admin/settings`);
    await expect(tab1.getByText("Só o dono da loja altera estes dados.")).toBeVisible();

    // No banco: a MESMA linha de sessão (mesmo cookie) mudou de loja, a última loja usada foi gravada e a auditoria ficou
    // na loja de origem, só com o id da loja escolhida e o papel.
    expect((await ctxD.cookies()).find((c) => c.name === SESSION_COOKIE)!.value).toBe(before);
    expect(await sessionStoreOf(ctxD)).toBe(id.beta);
    expect(await db((sql) => sql`select last_store_id from users where email = ${DONO.email}`)).toEqual([{ last_store_id: id.beta }]);
    const log = await db((sql) => sql<{ store_id: string; ok: boolean; input: unknown }[]>`
      select store_id, ok, input from audit_log where action = 'account.switchStore' order by at desc limit 1`);
    expect(log[0]).toMatchObject({ store_id: id.alfa, ok: true, input: { toStoreId: id.beta } });
    expect((await db((sql) => sql`select count(*)::int as n from audit_log where action = 'account.switchStore'`))[0]!.n).toBe(audits + 1);

    // Outro navegador, login novo: abre a beta (a última usada), não a primeira por nome.
    const other = await newContext(browser);
    const page = await other.newPage();
    await login(page, DONO);
    await expect(heading(page, "beta")).toBeVisible();
    expect(await sessionStoreOf(other)).toBe(id.beta);

    // Volta para a alfa pelo menu: papel de dono de novo, e a última loja usada acompanha.
    await switchTo(tab1, "alfa");
    await expect(roleLabel(tab1, "Você é dono")).toBeVisible();
    expect(await sessionStoreOf(ctxD)).toBe(id.alfa);
    expect(await db((sql) => sql`select last_store_id from users where email = ${DONO.email}`)).toEqual([{ last_store_id: id.alfa }]);
    // A sessão do outro navegador não foi tocada pela troca deste.
    expect(await sessionStoreOf(other)).toBe(id.beta);
    await other.close();
  });

  test("duas abas no mesmo contexto: salvar o formulário antigo é recusado e nada muda no banco; navegar na aba antiga recarrega na loja da sessão", async () => {
    await tab1.goto(`${multi.panelOrigin}/admin/settings`);
    await expect(tab1.getByRole("textbox", { name: "E-mail para aviso de venda" })).toHaveValue("aviso@exemplo.com");
    const tab2 = await ctxD.newPage();
    await tab2.goto(`${multi.panelOrigin}/admin`);
    await switchTo(tab2, "beta");
    expect(await sessionStoreOf(ctxD)).toBe(id.beta);

    // A aba 1 ainda mostra a alfa. Salvar o formulário antigo: recusado, com a mensagem, e nada muda.
    const before = await snapshot();
    await tab1.getByRole("textbox", { name: "E-mail para aviso de venda" }).fill("trocado@exemplo.com");
    await Promise.all([
      tab1.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/admin/settings"),
      tab1.getByRole("button", { name: "Salvar alterações" }).click(),
    ]);
    await expect(tab1.getByText(STALE)).toBeVisible();
    expect(await snapshot()).toEqual(before);
    expect(await db((sql) => sql`select slug, notify_email from store order by slug`)).toEqual([
      { slug: "alfa", notify_email: "aviso@exemplo.com" },
      { slug: "beta", notify_email: null },
      { slug: "gama", notify_email: null },
    ]);

    // A recusa deixa a alteração no formulário; descartá-la antes de navegar (senão o aviso de saída intercepta o clique).
    await tab1.getByRole("button", { name: "Descartar" }).click();
    await expect(tab1.getByRole("region", { name: "Alterações não salvas" })).toHaveCount(0);
    // Navegar na aba antiga (clique num item do menu): a aba recarrega inteira na loja da sessão (a beta).
    await navLink(tab1, "Pedidos").click();
    await expect(tab1).toHaveURL(`${multi.panelOrigin}/admin`);
    await expect(heading(tab1, "beta")).toBeVisible();
    await expect(roleLabel(tab1, "Administrador")).toBeVisible();

    // Histórico: a aba 1 (beta) vai a Pedidos; a aba 2 troca para a alfa; "voltar" na aba 1 restaura a tela da beta do cache de
    // navegação do Next (sem pedir nada ao servidor): é uma tela velha, e a primeira navegação a partir dela é recusada pelo
    // cabeçalho da loja da tela (beta ≠ alfa da sessão) e recarrega a aba inteira na loja da sessão.
    await navLink(tab1, "Pedidos").click();
    await expect(tab1).toHaveURL(`${multi.panelOrigin}/admin/orders`);
    await switchTo(tab2, "alfa");
    await tab1.goBack();
    await expect(tab1).toHaveURL(`${multi.panelOrigin}/admin`);
    await expect(heading(tab1, "beta")).toBeVisible();
    await navLink(tab1, "Pedidos").click();
    await expect(heading(tab1, "alfa")).toBeVisible();
    expect(await sessionStoreOf(ctxD)).toBe(id.alfa);
    await tab2.close();
    // A aba 1 está sincronizada de novo com a alfa (renderizada nela): a mutação passa.
    await tab1.goto(`${multi.panelOrigin}/admin/settings`);
    await tab1.getByRole("textbox", { name: "E-mail para aviso de venda" }).fill("aviso2@exemplo.com");
    await Promise.all([
      tab1.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/admin/settings"),
      tab1.getByRole("button", { name: "Salvar alterações" }).click(),
    ]);
    await expect(tab1.getByRole("region", { name: "Alterações não salvas" })).toHaveCount(0);
    expect(await db((sql) => sql`select notify_email from store where slug = 'alfa'`)).toEqual([{ notify_email: "aviso2@exemplo.com" }]);
  });

  /**
   * Deixa a loja da sessão da `page` com um pedido (o link "Exportar CSV" só existe com pedidos): Pix manual, produto e
   * oferta pelo próprio painel (a página precisa estar renderizada nessa loja) e a compra pelo checkout do host da loja.
   */
  async function seedOrder(browser: Browser, page: Page, key: "alfa" | "beta", priceCents: number, price: string) {
    await seedAction(page, "connections.savePixManual", { key: `pix@${key}.com.br`, name: NAME[key], city: "Sao Paulo" });
    const productId = await uploadProduct(page, `Apostila Base ${key}`);
    await seedAction(page, "offers.create", { productIds: [productId], priceCents, methods: ["pix"], pixMode: "manual", slug: `base-${key}`, name: `Oferta Base ${key}` });
    const buyer = await (await newContext(browser)).newPage();
    await buyer.goto(`${multi.storeOrigin(key)}/c/base-${key}`);
    await buyer.getByLabel("Nome completo").fill("Maria Aparecida Souza");
    await buyer.getByLabel("E-mail", { exact: true }).fill(`comprador.${key}.${stamp}@exemplo.com`);
    await buyer.getByLabel("WhatsApp").fill("11987654321");
    await buyer.getByRole("button", { name: `Gerar Pix de ${price}` }).click();
    await expect(buyer).toHaveURL(new RegExp(`^${multi.storeOrigin(key).replace(/\./g, "\\.")}/o/[\\w-]+$`));
    await buyer.context().close();
  }

  /** Abre "Novo produto" na página de produtos da `page` e deixa nome e PDF prontos (falta só "Criar produto"). */
  async function prepareUpload(page: Page, name: string, pdf: Buffer) {
    await page.goto(`${multi.panelOrigin}/admin/products`);
    await page.getByRole("button", { name: "Novo produto" }).click();
    const dialog = page.getByRole("dialog", { name: "Novo produto" });
    await dialog.getByLabel("Nome do produto").fill(name);
    await dialog.getByLabel("Arquivo PDF do produto").setInputFiles({ name: "produto.pdf", mimeType: "application/pdf", buffer: pdf });
    await expect(dialog.getByRole("button", { name: "Criar produto" })).toBeEnabled();
    return dialog;
  }

  /** Clica em "Criar produto" e devolve a requisição XHR real do upload (com os cabeçalhos que o navegador mandou) e a resposta. */
  async function clickCreate(page: Page, dialog: ReturnType<Page["getByRole"]>) {
    const isUpload = (u: string) => new URL(u).pathname === "/admin/api/products/upload";
    const [req, res] = await Promise.all([
      page.waitForRequest((r) => isUpload(r.url())),
      page.waitForResponse((r) => isUpload(r.url())),
      dialog.getByRole("button", { name: "Criar produto" }).click(),
    ]);
    return { headers: await req.allHeaders(), status: res.status() };
  }

  test("upload de PDF e download do CSV pela aba antiga são recusados (409), e a aba atual continua podendo; os controles reais mandam a loja da tela", async ({ browser }) => {
    const doc = await PDFDocument.create();
    doc.addPage([200, 200]);
    const pdf = Buffer.from(await doc.save());
    const LOJA = "x-funil-loja";

    // Aba 1 (alfa): pedido para o link "Exportar CSV" existir; o endereço REAL do link e o diálogo de upload já preenchido.
    await tab1.goto(`${multi.panelOrigin}/admin`);
    await seedOrder(browser, tab1, "alfa", 1990, "R$ 19,90");
    await tab1.goto(`${multi.panelOrigin}/admin/orders`);
    const csvAlfa = (await csvLink(tab1).getAttribute("href"))!;
    expect(csvAlfa).toContain(`loja_da_tela=${id.alfa}`);
    const dialogAntigo = await prepareUpload(tab1, "Apostila Antiga", pdf);

    // Aba 2 troca para a beta: a aba 1 fica velha (tela da alfa, sessão na beta).
    const tab2 = await ctxD.newPage();
    await tab2.goto(`${multi.panelOrigin}/admin`);
    await switchTo(tab2, "beta");
    expect(await sessionStoreOf(ctxD)).toBe(id.beta);
    // A rota de preparo do smoke só aceita dono: o dono é só administrador na beta, então o papel sobe durante a preparação
    // e volta ao de administrador (o papel é relido a cada requisição).
    const setBetaRole = (role: string) => db((sql) => sql`update membership set role = ${role} where store_id = ${id.beta} and user_id = (select id from users where email = ${DONO.email})`);
    await setBetaRole("owner");
    try {
      await seedOrder(browser, tab2, "beta", 2990, "R$ 29,90");
    } finally {
      await setBetaRole("admin");
    }

    const before = await snapshot();
    // Upload pela tela velha: o XHR real leva a loja da tela (alfa) e é recusado (409) com a mensagem na tela.
    const old = await clickCreate(tab1, dialogAntigo);
    expect(old.headers[LOJA]).toBe(id.alfa);
    expect(old.status).toBe(409);
    await expect(dialogAntigo.getByText(STALE)).toBeVisible();
    // CSV pelo endereço real do link da tela velha: recusado.
    expect((await panelFetch(tab1, csvAlfa)).status).toBe(409);
    expect(await snapshot()).toEqual(before);
    expect(await db((sql) => sql`select count(*)::int as n from product where name = 'Apostila Antiga'`)).toEqual([{ n: 0 }]);

    // Controles positivos na aba atual (beta), também pelos controles reais: o XHR leva a loja da beta e passa (200); o
    // link "Exportar CSV" da beta (loja_da_tela = beta) devolve a planilha.
    const dialogNovo = await prepareUpload(tab2, "Apostila Nova", pdf);
    const fresh = await clickCreate(tab2, dialogNovo);
    expect(fresh.headers[LOJA]).toBe(id.beta);
    expect(fresh.status).toBe(200);
    await tab2.goto(`${multi.panelOrigin}/admin/orders`);
    const csvBeta = (await csvLink(tab2).getAttribute("href"))!;
    expect(csvBeta).toContain(`loja_da_tela=${id.beta}`);
    const csv = await panelFetch(tab2, csvBeta);
    expect(csv.status).toBe(200);
    expect(String(csv.body)).toContain(`comprador.beta.${stamp}@exemplo.com`);
    expect(String(csv.body)).not.toContain(`comprador.alfa.${stamp}@exemplo.com`);
    // O produto novo ficou na beta (a loja da aba atual), e só nela.
    expect(await db((sql) => sql`select store_id, name from product where name like 'Apostila %' and name not like 'Apostila Base%'`)).toEqual([{ store_id: id.beta, name: "Apostila Nova" }]);

    await switchTo(tab2, "alfa");
    await tab2.close();
  });

  test("/admin num host de loja redireciona ao painel (Location absoluto, sem cookie); convite legado (GET e POST) vai ao painel sem consumir nada", async ({ browser }) => {
    for (const [host, path] of [
      ["alfa.localhost", "/admin"],
      ["beta.localhost", "/admin/orders?pagina=2"],
      ["alfa.localhost", "/admin/login"],
    ] as const) {
      const r = await multi.hostRequest(host, path);
      expect([307, 308], `${host}${path}`).toContain(r.status);
      expect(r.headers.location, `${host}${path}`).toBe(`${multi.panelOrigin}${path}`);
      expect(r.headers["set-cookie"], `${host}${path}`).toBeUndefined();
    }
    // No navegador do dono: o pedido ao host da loja sai sem cookie e termina no painel, na loja da sessão.
    await tab1.goto(`${multi.storeOrigin("beta")}/admin/orders`);
    await expect(tab1).toHaveURL(`${multi.panelOrigin}/admin/orders`);
    await expect(tab1.getByRole("heading", { name: "Pedidos", exact: true })).toBeVisible();
    expect(await sessionStoreOf(ctxD)).toBe(id.alfa);

    // Convite legado: o token é de um convite pendente da alfa (semeado com o hash conhecido; o token real só vai no e-mail).
    const token = `inv_legado_${stamp}`;
    const guest = `convidado.${stamp}@exemplo.com`;
    await db(
      (sql) => sql`
      insert into team_invite (store_id, email, email_hash, role, token_hash, invited_by, expires_at)
      values (${id.alfa}, ${guest}, ${sha256(guest)}, 'support', ${sha256(token)}, (select id from users where email = ${DONO.email}), now() + interval '1 day')`,
    );
    const invitePath = `/admin/convite/${token}`;
    const get = await multi.hostRequest("alfa.localhost", invitePath);
    expect([307, 308]).toContain(get.status);
    expect(get.headers.location).toBe(`${multi.panelOrigin}${invitePath}?loja=${id.alfa}`);
    expect(get.headers["set-cookie"]).toBeUndefined();

    // POST: o formulário real é montado no host do painel (a página do convite no host da loja nem abre o formulário);
    // o POST que ele faria é capturado e reenviado ao HOST DA LOJA, como faria uma página aberta antes do painel único.
    const ctx = await newContext(browser);
    const page = await ctx.newPage();
    await page.goto(`${multi.panelOrigin}${invitePath}?loja=${id.alfa}`);
    await expect(page.getByRole("heading", { name: `${NAME.alfa} convidou você como Atendimento` })).toBeVisible();
    await page.getByLabel("Seu nome").fill("Pessoa Convidada");
    await page.getByLabel("Crie uma senha").fill("senha-convidada-123");
    await page.getByLabel("Repita a senha").fill("senha-convidada-123");
    const captured = new Promise<{ headers: Record<string, string>; body: string }>((resolve) => {
      void page.route(`${multi.panelOrigin}${invitePath}**`, async (route) => {
        const req = route.request();
        if (req.method() !== "POST") return route.continue();
        resolve({ headers: await req.allHeaders(), body: req.postData() ?? "" });
        await route.abort();
      });
    });
    await page.getByRole("button", { name: "Criar conta e aceitar" }).click();
    const post = await captured;
    const replay = await multi.hostRequest("alfa.localhost", invitePath, {
      method: "POST",
      headers: {
        "content-type": post.headers["content-type"]!,
        // Formulário já hidratado: server action por fetch (cabeçalho `next-action`); antes disso, POST nativo (o corpo leva o id).
        ...(post.headers["next-action"] ? { "next-action": post.headers["next-action"], accept: post.headers.accept ?? "text/x-component" } : {}),
        origin: multi.storeOrigin("alfa"),
        ...(post.headers["next-router-state-tree"] ? { "next-router-state-tree": post.headers["next-router-state-tree"] } : {}),
      },
      body: post.body,
    });
    // Foi para o painel (redirecionamento da ação ou 303), sem emitir cookie.
    const target = String(replay.headers["x-action-redirect"] ?? replay.headers.location ?? "");
    expect(target, `status ${replay.status}`).toContain(`${multi.panelOrigin}/admin/convite/`);
    expect(target).toContain(`loja=${id.alfa}`);
    expect(replay.headers["set-cookie"]).toBeUndefined();
    // No banco: o convite continua pendente e a pessoa não foi criada.
    expect(await db((sql) => sql`select status from team_invite where token_hash = ${sha256(token)}`)).toEqual([{ status: "pending" }]);
    expect(await db((sql) => sql`select count(*)::int as n from users where email = ${guest}`)).toEqual([{ n: 0 }]);
    await ctx.close();
  });

  test("'Encerrar sessões' de um membro numa loja enquanto ele está em outra: ele não volta para a loja revogada sem novo login", async ({ browser }) => {
    // Aparelho B: primeiro acesso do membro, só com a gama (dono dela).
    const devB = await newContext(browser);
    const pageB = await devB.newPage();
    await firstLogin(pageB, multi.panelOrigin, { email: MEMBRO.email, temporaryPassword: temp.membro, password: MEMBRO.password, storeName: NAME.gama });
    // Agora o membro também é atendimento na alfa (a alfa vem antes por nome: o login abre nela).
    await db((sql) => sql`insert into membership (user_id, store_id, role) select id, ${id.alfa}, 'support' from users where email = ${MEMBRO.email}`);
    const devA = await newContext(browser);
    const pageA = await devA.newPage();
    await login(pageA, MEMBRO);
    expect(await sessionStoreOf(devA)).toBe(id.alfa);
    expect(await sessionStoreOf(devB)).toBe(id.gama);

    // O dono da alfa encerra as sessões do membro nesta loja.
    await tab1.goto(`${multi.panelOrigin}/admin/equipe`);
    await tab1.getByRole("button", { name: "Encerrar sessões" }).click();
    const dialog = tab1.getByRole("dialog", { name: /Encerrar as sessões de/ });
    await dialog.getByRole("button", { name: "Encerrar sessões" }).click();
    await expect(dialog).toBeHidden();
    // No banco: corte gravado só no vínculo da alfa; a sessão da alfa foi apagada e a da gama continua.
    const m = await db((sql) => sql<{ store_id: string; revoked: boolean }[]>`
      select store_id, sessions_revoked_at is not null as revoked from membership where user_id = (select id from users where email = ${MEMBRO.email}) order by store_id`);
    expect(Object.fromEntries(m.map((r) => [r.store_id, r.revoked]))).toEqual({ [id.alfa]: true, [id.gama]: false });
    expect(await sessionStoreOf(devA)).toBeNull();
    expect(await sessionStoreOf(devB)).toBe(id.gama);
    await pageA.reload();
    await expect(pageA).toHaveURL(new RegExp(`^${multi.panelOrigin.replace(/\./g, "\\.")}/admin/login`));

    // O aparelho que está na gama tenta voltar à alfa: recusado, continua na gama.
    await pageB.reload();
    await expect(heading(pageB, "gama")).toBeVisible();
    await pageB.getByRole("button", { name: "Suas lojas" }).click();
    await pageB.getByRole("menuitem", { name: NAME.alfa }).click();
    await expect(pageB.getByText(UNAVAILABLE)).toBeVisible();
    expect(await sessionStoreOf(devB)).toBe(id.gama);
    await pageB.reload();
    await expect(heading(pageB, "gama")).toBeVisible();
    expect(await db((sql) => sql`select count(*)::int as n from session where store_id = ${id.alfa} and user_id = (select id from users where email = ${MEMBRO.email})`)).toEqual([{ n: 0 }]);

    // Com novo login a alfa volta a abrir (o corte é por instante, não um banimento).
    await login(pageA, MEMBRO);
    expect(await sessionStoreOf(devA)).toBe(id.alfa);
    await devA.close();
    await devB.close();
  });

  test("'Sair' depois da troca derruba a sessão: cookie expirado e linha apagada", async () => {
    await tab1.goto(`${multi.panelOrigin}/admin`);
    await switchTo(tab1, "beta");
    const cookie = (await ctxD.cookies()).find((c) => c.name === SESSION_COOKIE)!;
    const hash = sha256(cookie.value);
    expect(await db((sql) => sql`select store_id from session where id_hash = ${hash}`)).toEqual([{ store_id: id.beta }]);

    await tab1.getByRole("button", { name: "Sair", exact: true }).click();
    await expect(tab1).toHaveURL(new RegExp(`^${multi.panelOrigin.replace(/\./g, "\\.")}/admin/login`));
    expect((await ctxD.cookies()).filter((c) => c.name === SESSION_COOKIE)).toEqual([]);
    expect(await db((sql) => sql`select count(*)::int as n from session where id_hash = ${hash}`)).toEqual([{ n: 0 }]);
    // O cookie antigo, reenviado à mão, não abre nada.
    const stale = await multi.hostRequest(new URL(multi.panelOrigin).host.split(":")[0]!, "/admin", { headers: { cookie: `${SESSION_COOKIE}=${cookie.value}` } });
    expect(String(stale.headers.location ?? "")).toContain("/admin/login");
  });
});
