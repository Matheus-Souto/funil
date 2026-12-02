-- Fase 2 da cobrança de apps: recorrência (assinaturas), troca de plano, quantidade com faixas, checkout embutido e tema do checkout.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "app_subscription" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"store_id" uuid NOT NULL,
	"public_id" text NOT NULL,
	"offer_id" uuid NOT NULL,
	"account" text NOT NULL,
	"customer_id" uuid NOT NULL,
	"first_order_id" uuid NOT NULL,
	"method" text NOT NULL,
	"cycle" text NOT NULL,
	"value_cents" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"asaas_subscription_id" text,
	"asaas_account_key" text,
	"next_due_at" timestamp with time zone,
	"cancel_reason" text,
	"cancelled_at" timestamp with time zone,
	"asaas_cancelled_at" timestamp with time zone,
	"pending_offer_id" uuid,
	"change_version" integer DEFAULT 0 NOT NULL,
	"synced_change_version" integer DEFAULT 0 NOT NULL,
	"asaas_dirty_seq" integer DEFAULT 0 NOT NULL,
	"restore_due_date" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_subscription_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "app_subscription_store_id_id_unique" UNIQUE("store_id","id"),
	CONSTRAINT "app_subscription_store_asaas_unique" UNIQUE("store_id","asaas_subscription_id"),
	CONSTRAINT "app_subscription_account_check" CHECK (char_length("app_subscription"."account") between 1 and 64),
	CONSTRAINT "app_subscription_method_check" CHECK ("app_subscription"."method" in ('pix','card')),
	CONSTRAINT "app_subscription_cycle_check" CHECK ("app_subscription"."cycle" in ('monthly','yearly')),
	CONSTRAINT "app_subscription_value_check" CHECK ("app_subscription"."value_cents" > 0),
	CONSTRAINT "app_subscription_status_check" CHECK ("app_subscription"."status" in ('pending','active','overdue','cancelled')),
	CONSTRAINT "app_subscription_cancel_check" CHECK (("app_subscription"."status" = 'cancelled') = ("app_subscription"."cancelled_at" is not null) and ("app_subscription"."cancelled_at" is null) = ("app_subscription"."cancel_reason" is null)),
	CONSTRAINT "app_subscription_reason_check" CHECK ("app_subscription"."cancel_reason" is null or "app_subscription"."cancel_reason" in ('comprador','app','vendedor','inadimplencia')),
	CONSTRAINT "app_subscription_change_version_check" CHECK ("app_subscription"."change_version" >= 0 and "app_subscription"."synced_change_version" >= 0 and "app_subscription"."synced_change_version" <= "app_subscription"."change_version" and "app_subscription"."asaas_dirty_seq" >= 0)
);
--> statement-breakpoint
ALTER TABLE "orders" DROP CONSTRAINT "orders_app_account_session_check";--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" DROP CONSTRAINT "app_webhook_delivery_sequence_check";--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" DROP CONSTRAINT "app_webhook_delivery_event_type_check";--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" DROP CONSTRAINT "app_webhook_delivery_event_order_check";--> statement-breakpoint
ALTER TABLE "store" ADD COLUMN "checkout_theme" text DEFAULT 'light' NOT NULL;--> statement-breakpoint
ALTER TABLE "offer" ADD COLUMN "cycle" text;--> statement-breakpoint
ALTER TABLE "offer" ADD COLUMN "recurrence" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "offer" ADD COLUMN "quantity_min" integer;--> statement-breakpoint
ALTER TABLE "offer" ADD COLUMN "quantity_max" integer;--> statement-breakpoint
ALTER TABLE "offer" ADD COLUMN "price_tiers" jsonb;--> statement-breakpoint
ALTER TABLE "offer" ADD COLUMN "pair_offer_id" uuid;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "quantity" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "app_subscription_id" uuid;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "renewal" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "cycle_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "renewal_email_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "upgrade" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "upgrade_subscription_id" uuid;--> statement-breakpoint
ALTER TABLE "card_attempt" ADD COLUMN "asaas_subscription_id" text;--> statement-breakpoint
ALTER TABLE "app_checkout_session" ADD COLUMN "quantity" integer;--> statement-breakpoint
ALTER TABLE "app_checkout_session" ADD COLUMN "embed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "app_checkout_session" ADD COLUMN "upgrade_cents" integer;--> statement-breakpoint
ALTER TABLE "app_checkout_session" ADD COLUMN "upgrade_subscription_id" uuid;--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" ADD COLUMN "subscription_id" uuid;--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" ADD COLUMN "next_charge_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" ADD COLUMN "offer_id" uuid;--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" ADD COLUMN "cycle" text;--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" ADD COLUMN "effective_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "customer" ADD CONSTRAINT "customer_store_id_id_unique" UNIQUE("store_id","id");--> statement-breakpoint
ALTER TABLE "app_subscription" ADD CONSTRAINT "app_subscription_store_id_store_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."store"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_subscription" ADD CONSTRAINT "app_subscription_offer_fk" FOREIGN KEY ("store_id","offer_id") REFERENCES "public"."offer"("store_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_subscription" ADD CONSTRAINT "app_subscription_pending_offer_fk" FOREIGN KEY ("store_id","pending_offer_id") REFERENCES "public"."offer"("store_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_subscription" ADD CONSTRAINT "app_subscription_first_order_fk" FOREIGN KEY ("store_id","first_order_id") REFERENCES "public"."orders"("store_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_subscription" ADD CONSTRAINT "app_subscription_customer_fk" FOREIGN KEY ("store_id","customer_id") REFERENCES "public"."customer"("store_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "app_subscription_store_status_idx" ON "app_subscription" USING btree ("store_id","status","created_at");--> statement-breakpoint
CREATE INDEX "orders_app_subscription_idx" ON "orders" USING btree ("app_subscription_id") WHERE "orders"."app_subscription_id" is not null;--> statement-breakpoint
CREATE INDEX "app_webhook_delivery_subscription_idx" ON "app_webhook_delivery" USING btree ("subscription_id") WHERE "app_webhook_delivery"."subscription_id" is not null;--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" ADD CONSTRAINT "app_webhook_delivery_subscription_sequence_unique" UNIQUE("subscription_id","sequence");--> statement-breakpoint
ALTER TABLE "offer" ADD CONSTRAINT "offer_pair_fk" FOREIGN KEY ("store_id","pair_offer_id") REFERENCES "public"."offer"("store_id","id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "offer" VALIDATE CONSTRAINT "offer_pair_fk";--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_upgrade_subscription_fk" FOREIGN KEY ("store_id","upgrade_subscription_id") REFERENCES "public"."app_subscription"("store_id","id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "orders" VALIDATE CONSTRAINT "orders_upgrade_subscription_fk";--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_app_subscription_fk" FOREIGN KEY ("store_id","app_subscription_id") REFERENCES "public"."app_subscription"("store_id","id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "orders" VALIDATE CONSTRAINT "orders_app_subscription_fk";--> statement-breakpoint
ALTER TABLE "app_checkout_session" ADD CONSTRAINT "app_checkout_session_upgrade_subscription_fk" FOREIGN KEY ("store_id","upgrade_subscription_id") REFERENCES "public"."app_subscription"("store_id","id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "app_checkout_session" VALIDATE CONSTRAINT "app_checkout_session_upgrade_subscription_fk";--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" ADD CONSTRAINT "app_webhook_delivery_subscription_fk" FOREIGN KEY ("store_id","subscription_id") REFERENCES "public"."app_subscription"("store_id","id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" VALIDATE CONSTRAINT "app_webhook_delivery_subscription_fk";--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" ADD CONSTRAINT "app_webhook_delivery_offer_fk" FOREIGN KEY ("store_id","offer_id") REFERENCES "public"."offer"("store_id","id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" VALIDATE CONSTRAINT "app_webhook_delivery_offer_fk";--> statement-breakpoint
ALTER TABLE "store" ADD CONSTRAINT "store_checkout_theme_check" CHECK ("store"."checkout_theme" in ('light','dark')) NOT VALID;--> statement-breakpoint
ALTER TABLE "store" VALIDATE CONSTRAINT "store_checkout_theme_check";--> statement-breakpoint
ALTER TABLE "offer" ADD CONSTRAINT "offer_cycle_check" CHECK ("offer"."cycle" is null or ("offer"."cycle" in ('monthly','yearly') and "offer"."delivery" = 'app')) NOT VALID;--> statement-breakpoint
ALTER TABLE "offer" VALIDATE CONSTRAINT "offer_cycle_check";--> statement-breakpoint
ALTER TABLE "offer" ADD CONSTRAINT "offer_recurrence_check" CHECK ("offer"."recurrence" = 'none' or ("offer"."recurrence" = 'optional' and "offer"."delivery" = 'app' and "offer"."cycle" is not null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "offer" VALIDATE CONSTRAINT "offer_recurrence_check";--> statement-breakpoint
ALTER TABLE "offer" ADD CONSTRAINT "offer_quantity_check" CHECK (("offer"."price_tiers" is null) = ("offer"."quantity_min" is null) and ("offer"."price_tiers" is null) = ("offer"."quantity_max" is null) and ("offer"."price_tiers" is null or ("offer"."delivery" = 'app' and "offer"."recurrence" = 'none' and "offer"."cycle" is null and jsonb_typeof("offer"."price_tiers") = 'array' and "offer"."quantity_min" >= 1 and "offer"."quantity_max" >= "offer"."quantity_min" and "offer"."quantity_max" <= 100000))) NOT VALID;--> statement-breakpoint
ALTER TABLE "offer" VALIDATE CONSTRAINT "offer_quantity_check";--> statement-breakpoint
ALTER TABLE "offer" ADD CONSTRAINT "offer_pair_check" CHECK ("offer"."pair_offer_id" is null or ("offer"."pair_offer_id" <> "offer"."id" and "offer"."cycle" is not null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "offer" VALIDATE CONSTRAINT "offer_pair_check";--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_app_origin_check" CHECK (("orders"."app_account" is null) = ("orders"."app_session_id" is null and "orders"."app_subscription_id" is null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "orders" VALIDATE CONSTRAINT "orders_app_origin_check";--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_renewal_check" CHECK (not "orders"."renewal" or ("orders"."app_subscription_id" is not null and "orders"."app_session_id" is null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "orders" VALIDATE CONSTRAINT "orders_renewal_check";--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_quantity_check" CHECK ("orders"."quantity" is null or "orders"."quantity" >= 1) NOT VALID;--> statement-breakpoint
ALTER TABLE "orders" VALIDATE CONSTRAINT "orders_quantity_check";--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_upgrade_check" CHECK (("orders"."upgrade_subscription_id" is null or "orders"."upgrade") and not ("orders"."upgrade" and "orders"."renewal")) NOT VALID;--> statement-breakpoint
ALTER TABLE "orders" VALIDATE CONSTRAINT "orders_upgrade_check";--> statement-breakpoint
ALTER TABLE "app_checkout_session" ADD CONSTRAINT "app_checkout_session_quantity_check" CHECK ("app_checkout_session"."quantity" is null or "app_checkout_session"."quantity" >= 1) NOT VALID;--> statement-breakpoint
ALTER TABLE "app_checkout_session" VALIDATE CONSTRAINT "app_checkout_session_quantity_check";--> statement-breakpoint
ALTER TABLE "app_checkout_session" ADD CONSTRAINT "app_checkout_session_embed_check" CHECK (not "app_checkout_session"."embed" or "app_checkout_session"."return_url" is not null) NOT VALID;--> statement-breakpoint
ALTER TABLE "app_checkout_session" VALIDATE CONSTRAINT "app_checkout_session_embed_check";--> statement-breakpoint
ALTER TABLE "app_checkout_session" ADD CONSTRAINT "app_checkout_session_upgrade_check" CHECK (("app_checkout_session"."upgrade_cents" is null or "app_checkout_session"."upgrade_cents" > 0) and ("app_checkout_session"."upgrade_subscription_id" is null or "app_checkout_session"."upgrade_cents" is not null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "app_checkout_session" VALIDATE CONSTRAINT "app_checkout_session_upgrade_check";--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" ADD CONSTRAINT "app_webhook_delivery_reason_check" CHECK (("app_webhook_delivery"."event_type" = 'assinatura.cancelada') = ("app_webhook_delivery"."reason" is not null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" VALIDATE CONSTRAINT "app_webhook_delivery_reason_check";--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" ADD CONSTRAINT "app_webhook_delivery_change_check" CHECK (("app_webhook_delivery"."event_type" = 'assinatura.alterada') = ("app_webhook_delivery"."effective_at" is not null) and ("app_webhook_delivery"."event_type" like 'assinatura.%') = ("app_webhook_delivery"."offer_id" is not null and "app_webhook_delivery"."cycle" is not null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" VALIDATE CONSTRAINT "app_webhook_delivery_change_check";--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" ADD CONSTRAINT "app_webhook_delivery_cycle_check" CHECK ("app_webhook_delivery"."cycle" is null or "app_webhook_delivery"."cycle" in ('monthly','yearly')) NOT VALID;--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" VALIDATE CONSTRAINT "app_webhook_delivery_cycle_check";--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" ADD CONSTRAINT "app_webhook_delivery_sequence_check" CHECK (("app_webhook_delivery"."order_id" is null and "app_webhook_delivery"."subscription_id" is null) = ("app_webhook_delivery"."sequence" is null) and "app_webhook_delivery"."sequence" >= 1 and ("app_webhook_delivery"."order_id" is null or "app_webhook_delivery"."subscription_id" is null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" VALIDATE CONSTRAINT "app_webhook_delivery_sequence_check";--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" ADD CONSTRAINT "app_webhook_delivery_event_type_check" CHECK ("app_webhook_delivery"."event_type" in ('pagamento.confirmado','pagamento.reembolsado','pagamento.reembolso_parcial','pagamento.contestado','pagamento.restabelecido','assinatura.criada','assinatura.atrasada','assinatura.cancelada','assinatura.alterada','ping')) NOT VALID;--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" VALIDATE CONSTRAINT "app_webhook_delivery_event_type_check";--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" ADD CONSTRAINT "app_webhook_delivery_event_order_check" CHECK (("app_webhook_delivery"."event_type" like 'pagamento.%') = ("app_webhook_delivery"."order_id" is not null) and ("app_webhook_delivery"."event_type" like 'assinatura.%') = ("app_webhook_delivery"."subscription_id" is not null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "app_webhook_delivery" VALIDATE CONSTRAINT "app_webhook_delivery_event_order_check";
--> statement-breakpoint
select enable_store_rls('app_subscription');
