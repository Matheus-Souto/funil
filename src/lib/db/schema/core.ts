import { sql } from "drizzle-orm";
import { type AnyPgColumn, boolean, check, index, integer, jsonb, pgTable, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";

// Tabelas globais (sem RLS): lojas, usuários, vínculos e sessões.
export const store = pgTable(
  "store",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    /** Domínio ATIVO do checkout (o único que roteia). Minúsculas, ASCII (punycode). Um domínio pendente nunca roteia. */
    domain: text("domain").unique(),
    /**
     * Domínio que a loja pediu pelo painel e ainda não provou (TXT) nem apontou (CNAME/A). Não roteia, não recebe
     * certificado, não entra no frame-ancestors. Vários lojas podem pedir o mesmo domínio: só quem prova a posse
     * (TXT com o token DA LOJA) ativa; os demais recebem conflito na ativação.
     */
    pendingDomain: text("pending_domain"),
    /** Prova de posse que a loja publica em `_pingapay.<domínio>` (TXT). Não é segredo de acesso, mas nunca vai a log nem a auditoria. */
    pendingDomainToken: text("pending_domain_token"),
    pendingDomainAt: timestamp("pending_domain_at", { withTimezone: true }),
    /** Última conferência de DNS do pendente (manual ou em segundo plano) e o motivo curto da última falha. */
    domainCheckedAt: timestamp("domain_checked_at", { withTimezone: true }),
    domainCheckError: text("domain_check_error"),
    /** Quando o domínio ativo foi ativado pelo painel (o certificado sai no primeiro acesso). Nulo: definido pela CLI. */
    domainActivatedAt: timestamp("domain_activated_at", { withTimezone: true }),
    /**
     * Prova de posse do domínio ATIVO (o token do TXT `_pingapay.<domínio>`), mantida depois da ativação para o app
     * reverificar de tempos em tempos. Nulo: domínio definido pela CLI (sem prova; não é reverificado).
     */
    domainToken: text("domain_token"),
    /** Última reverificação da prova do domínio ativo e desde quando ela falha seguido (nulo = a última conferência passou). */
    domainProofCheckedAt: timestamp("domain_proof_checked_at", { withTimezone: true }),
    domainProofFailedAt: timestamp("domain_proof_failed_at", { withTimezone: true }),
    /** O domínio ativo foi ativado pelo painel (tem prova de posse). Falso/ausente: definido pela CLI, sem prova, isento das regras de prova. */
    domainByPanel: boolean("domain_by_panel").notNull().default(false),
    /**
     * Última vez em que TXT E rota do domínio ativo conferiram. O domínio próprio só é usado (host que roteia, URLs públicas,
     * origem do cartão) se isto for de até 18 h atrás (3× o intervalo de 6 h da reconferência); nulo = sem prova confirmada.
     */
    domainProofOkAt: timestamp("domain_proof_ok_at", { withTimezone: true }),
    /** Segundos de indisponibilidade VERIFICADA do DNS já descontados da contagem das 72 h (teto de 7 dias). */
    domainProofPausedS: integer("domain_proof_paused_s").notNull().default(0),
    /**
     * Desde quando o host da plataforma da loja (`https://<slug>.<PLATFORM_DOMAIN>/api/health`) NÃO responde: os links com segredo
     * (download, descadastro, `t.js`) saem por ele, então a loja precisa saber. Nulo = respondeu na última checagem.
     */
    domainSlugHostFailedAt: timestamp("domain_slug_host_failed_at", { withTimezone: true }),
    /** Domínio ativo SUSPENSO (prova perdida por mais que a tolerância): não roteia, não recebe certificado. Nunca é apagado sozinho. */
    domainSuspendedAt: timestamp("domain_suspended_at", { withTimezone: true }),
    notifyEmail: text("notify_email"),
    /** Cor da marca no checkout (#RRGGBB). Nula = cor padrão da plataforma. O contraste é garantido em src/lib/brand.ts. */
    brandColor: text("brand_color"),
    /** Provedor ativo do e-mail da loja: 'smtp' (padrão) ou 'resend'. Só se ativa um provedor já conectado. */
    emailProvider: text("email_provider").notNull().default("smtp"),
    /** Guarda o contato de quem não finaliza a compra (checkout_lead). Desligado por padrão; só liga com `privacyEmail`. */
    leadCapture: boolean("lead_capture").notNull().default(false),
    /** E-mail público para pedidos de privacidade do titular (LGPD), mostrado no aviso do checkout. */
    privacyEmail: text("privacy_email"),
    /** Recuperação de vendas por e-mail (recovery_email). Desligada por padrão; os três tipos abaixo valem só com ela ligada. */
    recoveryOn: boolean("recovery_on").notNull().default(false),
    recoveryLead: boolean("recovery_lead").notNull().default(true),
    recoveryPix: boolean("recovery_pix").notNull().default(true),
    recoveryCard: boolean("recovery_card").notNull().default(true),
    acceptCnpj: boolean("accept_cnpj").notNull().default(false),
    /** Tema do checkout (página do comprador): `light` (padrão) ou `dark`. A cor da marca vale nos dois. */
    checkoutTheme: text("checkout_theme").notNull().default("light"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("store_checkout_theme_check", sql`${t.checkoutTheme} in ('light','dark')`),
    check("store_email_provider_check", sql`${t.emailProvider} in ('smtp','resend')`),
    check("store_lead_capture_check", sql`not ${t.leadCapture} or ${t.privacyEmail} is not null`),
    // Pendente e token andam juntos: sem os dois, nenhum dos dois.
    check("store_pending_domain_check", sql`(${t.pendingDomain} is null) = (${t.pendingDomainToken} is null)`),
    uniqueIndex("store_domain_lower_key").on(sql`lower(${t.domain})`),
    index("store_pending_domain_idx").on(t.pendingDomainAt).where(sql`${t.pendingDomain} is not null`),
  ],
);

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  passwordHash: text("password_hash").notNull(),
  /** Senha temporária (CLI store:create): o painel exige a troca antes de qualquer outra tela. */
  mustChangePassword: boolean("must_change_password").notNull().default(false),
  /**
   * Última loja que a pessoa abriu pelo painel da plataforma (MODE=multi, "Suas lojas"): o login no host do painel abre
   * nela. É só uma preferência: o login confere o vínculo (sem vínculo, vale a primeira loja por nome).
   */
  lastStoreId: uuid("last_store_id").references((): AnyPgColumn => store.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const membership = pgTable(
  "membership",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    storeId: uuid("store_id")
      .notNull()
      .references(() => store.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    /**
     * "Encerrar sessões" desta pessoa nesta loja: sessão autenticada antes deste instante (`session.created_at`) não
     * abre esta loja, nem pela troca de loja ("Suas lojas") vinda de outra loja da pessoa. Nula = nunca encerradas.
     */
    sessionsRevokedAt: timestamp("sessions_revoked_at", { withTimezone: true }),
  },
  (t) => [
    unique("membership_user_store_unique").on(t.userId, t.storeId),
    check("membership_role_check", sql`${t.role} in ('owner','admin','support','traffic')`),
  ],
);

export const session = pgTable("session", {
  idHash: text("id_hash").primaryKey(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  storeId: uuid("store_id")
    .notNull()
    .references(() => store.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// Com RLS (enable_store_rls na migration).
export const auditLog = pgTable("audit_log", {
  id: uuid("id").primaryKey().defaultRandom(),
  storeId: uuid("store_id")
    .notNull()
    .references(() => store.id, { onDelete: "cascade" }),
  actor: jsonb("actor").notNull(),
  origin: text("origin").notNull(),
  action: text("action").notNull(),
  input: jsonb("input").notNull(),
  ok: boolean("ok").notNull(),
  error: text("error"),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
});

// Global como users/session: sem store_id nem RLS, pois a tentativa ocorre antes de haver loja/ator. Só guarda sha256 do e-mail.
export const loginAttempt = pgTable(
  "login_attempt",
  {
    emailHash: text("email_hash").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("login_attempt_email_at_idx").on(t.emailHash, t.at)],
);
