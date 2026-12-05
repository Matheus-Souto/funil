import { sql } from "drizzle-orm";
import { boolean, check, foreignKey, index, integer, jsonb, pgTable, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { appCheckoutSession, appSubscription } from "./apps";
import { offer, product } from "./catalog";
import { coupon } from "./coupons";
import { store } from "./core";

// Todas as tabelas deste arquivo têm RLS (enable_store_rls na migration). Dinheiro em centavos inteiros.
export const customer = pgTable(
  "customer",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: uuid("store_id")
      .notNull()
      .references(() => store.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    name: text("name").notNull(),
    phone: text("phone").notNull(),
    cpf: text("cpf"),
    asaasCustomerId: text("asaas_customer_id"),
    /** Conta Asaas (accountKey da conexão: ambiente + conta) em que `asaas_customer_id` foi criado. */
    asaasAccountKey: text("asaas_account_key"),
  },
  (t) => [
    unique("customer_store_email_unique").on(t.storeId, t.email),
    unique("customer_store_id_id_unique").on(t.storeId, t.id),
  ],
);

// Nome SQL `orders` (order é palavra reservada).
export const orders = pgTable(
  "orders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: uuid("store_id")
      .notNull()
      .references(() => store.id, { onDelete: "cascade" }),
    publicId: text("public_id").notNull().unique(),
    offerId: uuid("offer_id")
      .notNull()
      .references(() => offer.id),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customer.id),
    /**
     * Retrato do comprador no momento do pedido (o `customer` é por e-mail e não é sobrescrito por outro comprador).
     * Entrega e Asaas usam estes campos. `buyer_cpf` só existe quando o pagamento exige (Asaas); nunca é o CPF do
     * titular do cartão. Nulos em pedidos anteriores a esta coluna (usar o `customer`).
     */
    buyerName: text("buyer_name"),
    buyerPhone: text("buyer_phone"),
    buyerCpf: text("buyer_cpf"),
    status: text("status").notNull().default("pending"),
    method: text("method").notNull(),
    subtotalCents: integer("subtotal_cents").notNull(),
    totalCents: integer("total_cents").notNull(),
    /** Cupom aplicado e o desconto em centavos (`total = subtotal - desconto`); sem cupom, 0. */
    couponId: uuid("coupon_id"),
    discountCents: integer("discount_cents").notNull().default(0),
    appAccount: text("app_account"),
    appSessionId: uuid("app_session_id"),
    /** Oferta de quantidade: quantos itens (créditos) o pedido compra; o total é quantidade × preço da faixa. */
    quantity: integer("quantity"),
    /** Assinatura do app a que o pedido pertence: o 1º pedido (escolheu renovação) ou o de um ciclo (`renewal`). */
    appSubscriptionId: uuid("app_subscription_id"),
    /** Cobrança de um ciclo depois do primeiro (nasce do webhook do Asaas, sem sessão). */
    renewal: boolean("renewal").notNull().default(false),
    /** Vencimento do ciclo da assinatura (gravado na criação do pedido de renovação; usado para ordenar ciclos). */
    cycleDueAt: timestamp("cycle_due_at", { withTimezone: true }),
    /** Marca de envio do e-mail do Pix do ciclo (`app_subscription_pix`), para evitar reenvios duplicados no SMTP. */
    renewalEmailSentAt: timestamp("renewal_email_sent_at", { withTimezone: true }),
    /** Upgrade (troca para um plano maior): o pedido cobra a diferença proporcional, não o preço da oferta. */
    upgrade: boolean("upgrade").notNull().default(false),
    /** Upgrade de quem tem renovação automática: a assinatura que muda para a oferta deste pedido na confirmação. */
    upgradeSubscriptionId: uuid("upgrade_subscription_id"),
    /**
     * Valor personalizado (preço combinado com o cliente pelo app): o pedido cobra o valor da sessão ou da assinatura, não o
     * preço da oferta.
     */
    customPrice: boolean("custom_price").notNull().default(false),
    manualAmountCents: integer("manual_amount_cents"),
    hasBump: boolean("has_bump").notNull().default(false),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    /** Estorno no Asaas pedido pelo painel; o job `refund_order` o executa e só então o pedido vira `refunded`. */
    refundRequestedAt: timestamp("refund_requested_at", { withTimezone: true }),
    firstTouch: jsonb("first_touch"),
    lastTouch: jsonb("last_touch"),
    ref: text("ref"),
    fbc: text("fbc"),
    fbp: text("fbp"),
    clientIp: text("client_ip").notNull(),
    userAgent: text("user_agent").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("orders_store_id_id_unique").on(t.storeId, t.id),
    check("orders_status_check", sql`${t.status} in ('pending','paid','refunded','disputed','expired','declined')`),
    check("orders_method_check", sql`${t.method} in ('pix_manual','pix_asaas','card_asaas')`),
    check("orders_amounts_check", sql`${t.subtotalCents} > 0 and ${t.totalCents} > 0`),
    check("orders_discount_nonneg_check", sql`${t.discountCents} >= 0`),
    // Pedido de app nasce de uma sessão (checkout) ou de uma assinatura (ciclo); pedido sem conta não tem nenhum dos dois.
    check("orders_app_origin_check", sql`(${t.appAccount} is null) = (${t.appSessionId} is null and ${t.appSubscriptionId} is null)`),
    check("orders_renewal_check", sql`not ${t.renewal} or (${t.appSubscriptionId} is not null and ${t.appSessionId} is null)`),
    check("orders_custom_price_check", sql`not ${t.customPrice} or (${t.appAccount} is not null and not ${t.upgrade} and ${t.quantity} is null)`),
    check("orders_quantity_check", sql`${t.quantity} is null or ${t.quantity} >= 1`),
    check("orders_upgrade_check", sql`(${t.upgradeSubscriptionId} is null or ${t.upgrade}) and not (${t.upgrade} and ${t.renewal})`),
    foreignKey({ columns: [t.storeId, t.upgradeSubscriptionId], foreignColumns: [appSubscription.storeId, appSubscription.id], name: "orders_upgrade_subscription_fk" }),
    foreignKey({ columns: [t.storeId, t.appSubscriptionId], foreignColumns: [appSubscription.storeId, appSubscription.id], name: "orders_app_subscription_fk" }),
    index("orders_app_subscription_idx").on(t.appSubscriptionId).where(sql`${t.appSubscriptionId} is not null`),
    check("orders_app_account_check", sql`char_length(${t.appAccount}) between 1 and 64`),
    check(
      "orders_discount_check",
      sql`${t.totalCents} = ${t.subtotalCents} - ${t.discountCents} and (${t.couponId} is null) = (${t.discountCents} = 0)`,
    ),
    // Sem cascade: um cupom com pedidos não pode ser apagado (o painel arquiva).
    foreignKey({ columns: [t.storeId, t.couponId], foreignColumns: [coupon.storeId, coupon.id], name: "orders_coupon_fk" }),
    foreignKey({ columns: [t.storeId, t.appSessionId], foreignColumns: [appCheckoutSession.storeId, appCheckoutSession.id], name: "orders_app_session_fk" }),
    index("orders_coupon_idx").on(t.couponId).where(sql`${t.couponId} is not null`),
    index("orders_app_session_idx").on(t.appSessionId).where(sql`${t.appSessionId} is not null`),
    index("orders_store_status_idx").on(t.storeId, t.status),
    // Valor único do Pix manual: dois pendentes da mesma loja nunca compartilham o mesmo valor.
    uniqueIndex("orders_manual_amount_pending_unique")
      .on(t.storeId, t.manualAmountCents)
      .where(sql`${t.method} = 'pix_manual' and ${t.status} = 'pending'`),
    // Relatório de pagos (MCP): filtro por status e período, paginado por (paid_at, id).
    index("orders_store_paid_idx").on(t.storeId, t.status, t.paidAt, t.id),
    index("orders_pending_expiry_idx").on(t.expiresAt).where(sql`${t.status} = 'pending'`),
  ],
);

export const orderItem = pgTable(
  "order_item",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: uuid("store_id")
      .notNull()
      .references(() => store.id, { onDelete: "cascade" }),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    productId: uuid("product_id")
      .notNull()
      .references(() => product.id),
    priceCents: integer("price_cents").notNull(),
    kind: text("kind").notNull(),
    /** Ordem do item dentro do grupo (`kind`); pedidos anteriores à coluna ficam em 0 (principal antes do bump). */
    position: integer("position").notNull().default(0),
  },
  (t) => [check("order_item_kind_check", sql`${t.kind} in ('main','bump')`), index("order_item_order_idx").on(t.orderId)],
);

export const payment = pgTable(
  "payment",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: uuid("store_id")
      .notNull()
      .references(() => store.id, { onDelete: "cascade" }),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    providerId: text("provider_id"),
    status: text("status").notNull(),
    amountCents: integer("amount_cents").notNull(),
    raw: jsonb("raw"),
    /** Pix do Asaas: copia e cola e QR (PNG base64) guardados ao criar a cobrança; a página do pedido só lê daqui. */
    pixCopyPaste: text("pix_copy_paste"),
    pixQrImage: text("pix_qr_image"),
  },
  (t) => [
    check("payment_provider_check", sql`${t.provider} in ('asaas','manual')`),
    // Pagamento manual não tem provider_id; a unicidade só vale quando há id do provedor.
    uniqueIndex("payment_provider_id_unique").on(t.provider, t.providerId).where(sql`${t.providerId} is not null`),
    index("payment_order_idx").on(t.orderId),
    // No máximo uma cobrança Asaas ainda aberta (PENDING) por pedido: chamadas simultâneas não criam duas.
    // Cobranças de uma conta Asaas anterior viram `superseded` (fora do índice) quando a loja troca de conta.
    uniqueIndex("payment_order_open_asaas_unique")
      .on(t.orderId)
      .where(sql`${t.provider} = 'asaas' and ${t.status} = 'PENDING'`),
  ],
);

export const checkoutView = pgTable(
  "checkout_view",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    storeId: uuid("store_id")
      .notNull()
      .references(() => store.id, { onDelete: "cascade" }),
    offerId: uuid("offer_id")
      .notNull()
      .references(() => offer.id),
    touch: jsonb("touch"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  // Visitas por período (metrics.summary e metrics.breakdown, também pelo MCP) sem varrer a tabela inteira.
  (t) => [index("checkout_view_store_at_idx").on(t.storeId, t.at)],
);
