-- Valor personalizado por cliente em plano de app: flag na oferta, valor na sessão, no pedido, na assinatura e no aviso.
-- Colunas novas anuláveis ou com default constante (sem reescrever as tabelas).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "offer" ADD COLUMN "allow_custom_price" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "custom_price" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app_checkout_session" ADD COLUMN "custom_price_cents" integer;--> statement-breakpoint
ALTER TABLE "app_subscription" ADD COLUMN "custom_value_cents" integer;--> statement-breakpoint
ALTER TABLE "app_subscription" ADD COLUMN "previous_value_cents" integer;--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" ADD COLUMN "value_cents" integer;--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" ADD COLUMN "custom_value" boolean;--> statement-breakpoint
ALTER TABLE "offer" ADD CONSTRAINT "offer_custom_price_check" CHECK (not "offer"."allow_custom_price" or ("offer"."delivery" = 'app' and "offer"."cycle" is not null));--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_custom_price_check" CHECK (not "orders"."custom_price" or ("orders"."app_account" is not null and not "orders"."upgrade" and "orders"."quantity" is null));--> statement-breakpoint
ALTER TABLE "app_checkout_session" ADD CONSTRAINT "app_checkout_session_custom_price_check" CHECK ("app_checkout_session"."custom_price_cents" is null or ("app_checkout_session"."custom_price_cents" > 0 and "app_checkout_session"."upgrade_cents" is null and "app_checkout_session"."quantity" is null));--> statement-breakpoint
ALTER TABLE "app_subscription" ADD CONSTRAINT "app_subscription_custom_value_check" CHECK (("app_subscription"."custom_value_cents" is null or "app_subscription"."custom_value_cents" = "app_subscription"."value_cents") and ("app_subscription"."previous_value_cents" is null or "app_subscription"."previous_value_cents" > 0));
