import { sql } from "drizzle-orm";
import { boolean, check, foreignKey, index, integer, jsonb, pgTable, text, timestamp, unique, uuid, type PgTableExtraConfigValue } from "drizzle-orm/pg-core";
import { offer } from "./catalog";
import { store } from "./core";
import { customer, orders } from "./orders";

// As três tabelas usam enable_store_rls na migration.
export const appTrial = pgTable(
  "app_trial",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: uuid("store_id")
      .notNull()
      .references(() => store.id, { onDelete: "cascade" }),
    account: text("account").notNull(),
    emailHash: text("email_hash").notNull(),
    mailboxHash: text("mailbox_hash").notNull(),
    firstTouch: jsonb("first_touch"),
    ref: text("ref"),
    fbc: text("fbc"),
    fbp: text("fbp"),
    clientIp: text("client_ip"),
    userAgent: text("user_agent"),
    eventId: text("event_id").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("app_trial_store_account_unique").on(t.storeId, t.account),
    unique("app_trial_store_id_id_unique").on(t.storeId, t.id),
    check("app_trial_account_check", sql`char_length(${t.account}) between 1 and 64`),
  ],
);

export const appCheckoutSession = pgTable(
  "app_checkout_session",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: uuid("store_id")
      .notNull()
      .references(() => store.id, { onDelete: "cascade" }),
    offerId: uuid("offer_id").notNull(),
    account: text("account").notNull(),
    buyerName: text("buyer_name").notNull(),
    buyerEmail: text("buyer_email").notNull(),
    buyerPhone: text("buyer_phone"),
    touch: jsonb("touch"),
    ref: text("ref"),
    fbc: text("fbc"),
    fbp: text("fbp"),
    returnUrl: text("return_url"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    orderId: uuid("order_id"),
    /**
     * O único pedido desta sessão que libera algo no app (o primeiro a gerar aviso, eleito sob `FOR UPDATE` da sessão em
     * `enqueueAppNotice`). Outro pedido pago da mesma sessão é duplicado: sem aviso ao app e com alerta de reembolso.
     */
    releasedOrderId: uuid("released_order_id"),
    /** Oferta de quantidade: a `quantidade` que o app mandou (o total sai das faixas da oferta no checkout). */
    quantity: integer("quantity"),
    /** `embutido: true`: o checkout desta sessão pode abrir em iframe nas origens dos Hosts de retorno. */
    embed: boolean("embed").notNull().default(false),
    /** Upgrade (troca para um plano maior): a diferença proporcional que o app calculou, cobrada no lugar do preço. */
    upgradeCents: integer("upgrade_cents"),
    /** Upgrade de quem tem renovação automática: a assinatura que muda para a oferta nova quando o pagamento confirma. */
    upgradeSubscriptionId: uuid("upgrade_subscription_id"),
    /** Valor personalizado (`valor_centavos` no `POST /pagamentos`): cobrado no lugar do preço e guardado na assinatura. */
    customPriceCents: integer("custom_price_cents"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  // A anotação preserva a inferência dos tipos apesar das FKs nos dois sentidos entre sessão e pedido.
  (t): PgTableExtraConfigValue[] => [
    unique("app_checkout_session_store_id_id_unique").on(t.storeId, t.id),
    foreignKey({ columns: [t.storeId, t.offerId], foreignColumns: [offer.storeId, offer.id], name: "app_checkout_session_offer_fk" }),
    foreignKey({ columns: [t.storeId, t.orderId], foreignColumns: [orders.storeId, orders.id], name: "app_checkout_session_order_fk" }),
    foreignKey({ columns: [t.storeId, t.releasedOrderId], foreignColumns: [orders.storeId, orders.id], name: "app_checkout_session_released_order_fk" }),
    index("app_checkout_session_order_idx").on(t.orderId).where(sql`${t.orderId} is not null`),
    check("app_checkout_session_account_check", sql`char_length(${t.account}) between 1 and 64`),
    check("app_checkout_session_quantity_check", sql`${t.quantity} is null or ${t.quantity} >= 1`),
    check("app_checkout_session_embed_check", sql`not ${t.embed} or ${t.returnUrl} is not null`),
    check("app_checkout_session_upgrade_check", sql`(${t.upgradeCents} is null or ${t.upgradeCents} > 0) and (${t.upgradeSubscriptionId} is null or ${t.upgradeCents} is not null)`),
    foreignKey({ columns: [t.storeId, t.upgradeSubscriptionId], foreignColumns: [appSubscription.storeId, appSubscription.id], name: "app_checkout_session_upgrade_subscription_fk" }),
    check(
      "app_checkout_session_custom_price_check",
      sql`${t.customPriceCents} is null or (${t.customPriceCents} > 0 and ${t.upgradeCents} is null and ${t.quantity} is null)`,
    ),
  ],
);

/** Valor de antes de uma mudança de valor personalizado e até que vencimento (ISO) uma cobrança pode valer por ele. */
export interface PreviousValue {
  cents: number;
  dueUntil: string;
}

/**
 * Assinatura de um app (renovação automática): nasce `pending` no checkout (o comprador escolheu renovar), vira `active`
 * quando o 1º pedido é confirmado, `overdue` quando a cobrança de um ciclo vence sem pagamento e `cancelled` no fim.
 * `asaas_subscription_id` liga à assinatura do Asaas (cujo `externalReference` é o `id` daqui). Cada ciclo pago é um
 * pedido (`orders.app_subscription_id`, `renewal`). Com RLS (enable_store_rls na migration).
 */
export const appSubscription = pgTable(
  "app_subscription",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: uuid("store_id")
      .notNull()
      .references(() => store.id, { onDelete: "cascade" }),
    /** Id público (`ass_` + 22 caracteres): o que vai ao app nos avisos e na API de cancelamento. */
    publicId: text("public_id").notNull().unique(),
    offerId: uuid("offer_id").notNull(),
    account: text("account").notNull(),
    customerId: uuid("customer_id").notNull(),
    firstOrderId: uuid("first_order_id").notNull(),
    method: text("method").notNull(),
    cycle: text("cycle").notNull(),
    valueCents: integer("value_cents").notNull(),
    status: text("status").notNull().default("pending"),
    asaasSubscriptionId: text("asaas_subscription_id"),
    /** Conta Asaas (accountKey da conexão: ambiente + conta) em que `asaas_subscription_id` existe. */
    asaasAccountKey: text("asaas_account_key"),
    nextDueAt: timestamp("next_due_at", { withTimezone: true }),
    cancelReason: text("cancel_reason"),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    /** A assinatura já foi removida no Asaas (job `app_subscription_cancel`). */
    asaasCancelledAt: timestamp("asaas_cancelled_at", { withTimezone: true }),
    /** Downgrade agendado (`POST /assinaturas/trocar`): a oferta que vale a partir da próxima cobrança. */
    pendingOfferId: uuid("pending_offer_id"),
    /** Versão monotônica das trocas de plano (upgrade/downgrade/desfazer); jobs antigos perdem efeito. */
    changeVersion: integer("change_version").notNull().default(0),
    /** Última `change_version` confirmada/sincronizada no Asaas (PUT concluído). */
    syncedChangeVersion: integer("synced_change_version").notNull().default(0),
    /** Contador monotônico de PUTs abortados/superados no Asaas (0 = limpo; > 0 = precisa convergir; evita ABA). */
    asaasDirtySeq: integer("asaas_dirty_seq").notNull().default(0),
    /** Um PUT anterior abortado/superado enviou `nextDueDate`: o próximo PUT precisa restaurar o vencimento no Asaas. */
    restoreDueDate: boolean("restore_due_date").notNull().default(false),
    /**
     * Valor personalizado das cobranças (centavos), combinado pelo app; nulo = o preço da oferta. Quando presente,
     * `value_cents` é ele. Troca de plano (upgrade ou downgrade aplicado) volta ao preço da oferta nova.
     */
    customValueCents: integer("custom_value_cents"),
    /**
     * Valores de antes das mudanças de valor personalizado, cada um com o último vencimento que uma cobrança já emitida
     * pelo Asaas no momento da mudança pode ter (`dueUntil`, ISO). Só a cobrança com esse valor exato e vencimento até ali
     * vale pelo valor antigo (a mudança só vale para as próximas); fora disso o valor anterior não é aceito.
     */
    previousValues: jsonb("previous_values").$type<PreviousValue[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t): PgTableExtraConfigValue[] => [
    unique("app_subscription_store_id_id_unique").on(t.storeId, t.id),
    unique("app_subscription_store_asaas_unique").on(t.storeId, t.asaasSubscriptionId),
    foreignKey({ columns: [t.storeId, t.offerId], foreignColumns: [offer.storeId, offer.id], name: "app_subscription_offer_fk" }),
    foreignKey({ columns: [t.storeId, t.pendingOfferId], foreignColumns: [offer.storeId, offer.id], name: "app_subscription_pending_offer_fk" }),
    foreignKey({ columns: [t.storeId, t.firstOrderId], foreignColumns: [orders.storeId, orders.id], name: "app_subscription_first_order_fk" }),
    foreignKey({ columns: [t.storeId, t.customerId], foreignColumns: [customer.storeId, customer.id], name: "app_subscription_customer_fk" }),
    index("app_subscription_store_status_idx").on(t.storeId, t.status, t.createdAt),
    check("app_subscription_account_check", sql`char_length(${t.account}) between 1 and 64`),
    check("app_subscription_method_check", sql`${t.method} in ('pix','card')`),
    check("app_subscription_cycle_check", sql`${t.cycle} in ('monthly','yearly')`),
    check("app_subscription_value_check", sql`${t.valueCents} > 0`),
    check("app_subscription_status_check", sql`${t.status} in ('pending','active','overdue','cancelled')`),
    check("app_subscription_cancel_check", sql`(${t.status} = 'cancelled') = (${t.cancelledAt} is not null) and (${t.cancelledAt} is null) = (${t.cancelReason} is null)`),
    check("app_subscription_reason_check", sql`${t.cancelReason} is null or ${t.cancelReason} in ('comprador','app','vendedor','inadimplencia')`),
    check(
      "app_subscription_custom_value_check",
      sql`(${t.customValueCents} is null or ${t.customValueCents} = ${t.valueCents}) and jsonb_typeof(${t.previousValues}) = 'array'`,
    ),
    check("app_subscription_change_version_check", sql`${t.changeVersion} >= 0 and ${t.syncedChangeVersion} >= 0 and ${t.syncedChangeVersion} <= ${t.changeVersion} and ${t.asaasDirtySeq} >= 0`),
  ],
);

export const appWebhookDelivery = pgTable(
  "app_webhook_delivery",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: uuid("store_id")
      .notNull()
      .references(() => store.id, { onDelete: "cascade" }),
    eventId: text("event_id").notNull().unique(),
    eventType: text("event_type").notNull(),
    orderId: uuid("order_id"),
    /** Avisos `assinatura.*`: a assinatura (sem pedido). A sequência é então por assinatura. */
    subscriptionId: uuid("subscription_id"),
    /** `assinatura.cancelada`: o motivo, fixado na criação. */
    reason: text("reason"),
    /** `assinatura.*`: a próxima cobrança no momento do aviso (as retentativas mandam o mesmo valor). */
    nextChargeAt: timestamp("next_charge_at", { withTimezone: true }),
    /** `assinatura.*`: oferta e ciclo fixados na criação do aviso (as retentativas mandam os mesmos); em `assinatura.alterada`, a oferta nova e `a_partir_de`. */
    offerId: uuid("offer_id"),
    cycle: text("cycle"),
    effectiveAt: timestamp("effective_at", { withTimezone: true }),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull().default(0),
    lastHttpStatus: integer("last_http_status"),
    /**
     * Ordem do aviso dentro do pedido (1 = `pagamento.confirmado`, depois 2, 3...): vai no corpo como `dados.sequencia`
     * para o app descartar transição antiga, e é a ordem de entrega (um aviso só sai com os anteriores resolvidos).
     */
    sequence: integer("sequence"),
    /** `pagamento.reembolso_parcial`: soma devolvida até a ocorrência, fixada na criação (as retentativas a repetem). */
    refundedCents: integer("refunded_cents"),
    /** `assinatura.*`: o valor das cobranças no momento do aviso e se ele é personalizado (as retentativas mandam os mesmos). */
    valueCents: integer("value_cents"),
    customValue: boolean("custom_value"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t) => [
    foreignKey({ columns: [t.storeId, t.orderId], foreignColumns: [orders.storeId, orders.id], name: "app_webhook_delivery_order_fk" }),
    foreignKey({ columns: [t.storeId, t.subscriptionId], foreignColumns: [appSubscription.storeId, appSubscription.id], name: "app_webhook_delivery_subscription_fk" }),
    unique("app_webhook_delivery_order_sequence_unique").on(t.orderId, t.sequence),
    unique("app_webhook_delivery_subscription_sequence_unique").on(t.subscriptionId, t.sequence),
    check(
      "app_webhook_delivery_sequence_check",
      sql`(${t.orderId} is null and ${t.subscriptionId} is null) = (${t.sequence} is null) and ${t.sequence} >= 1 and (${t.orderId} is null or ${t.subscriptionId} is null)`,
    ),
    index("app_webhook_delivery_subscription_idx").on(t.subscriptionId).where(sql`${t.subscriptionId} is not null`),
    check(
      "app_webhook_delivery_refunded_check",
      sql`(${t.eventType} = 'pagamento.reembolso_parcial') = (${t.refundedCents} is not null) and ${t.refundedCents} > 0`,
    ),
    index("app_webhook_delivery_order_idx").on(t.orderId).where(sql`${t.orderId} is not null`),
    check(
      "app_webhook_delivery_event_type_check",
      sql`${t.eventType} in ('pagamento.confirmado','pagamento.reembolsado','pagamento.reembolso_parcial','pagamento.contestado','pagamento.restabelecido','assinatura.criada','assinatura.atrasada','assinatura.cancelada','assinatura.alterada','ping')`,
    ),
    check("app_webhook_delivery_status_check", sql`${t.status} in ('pending','delivered','failed')`),
    check(
      "app_webhook_delivery_event_order_check",
      sql`(${t.eventType} like 'pagamento.%') = (${t.orderId} is not null) and (${t.eventType} like 'assinatura.%') = (${t.subscriptionId} is not null)`,
    ),
    check("app_webhook_delivery_reason_check", sql`(${t.eventType} = 'assinatura.cancelada') = (${t.reason} is not null)`),
    check(
      "app_webhook_delivery_change_check",
      sql`(${t.eventType} = 'assinatura.alterada') = (${t.effectiveAt} is not null) and (${t.eventType} like 'assinatura.%') = (${t.offerId} is not null and ${t.cycle} is not null)`,
    ),
    check("app_webhook_delivery_cycle_check", sql`${t.cycle} is null or ${t.cycle} in ('monthly','yearly')`),
    foreignKey({ columns: [t.storeId, t.offerId], foreignColumns: [offer.storeId, offer.id], name: "app_webhook_delivery_offer_fk" }),
  ],
);
