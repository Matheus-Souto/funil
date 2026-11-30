-- Domínio do checkout pelo painel (MODE=multi): a loja pede um domínio, prova a posse (TXT) e aponta o DNS; só então ele
-- vira `store.domain` (o ativo, o único que roteia). Tudo em colunas anuláveis, sem default nem backfill: nenhuma
-- reescrita da tabela, e as lojas que já têm domínio (CLI) seguem como estão. `store` é pequena (uma linha por loja): os
-- índices e a restrição abaixo seguram o lock por milissegundos; `lock_timeout` aborta a migração em vez de travar o app.
-- O índice único em lower(domain) fecha a corrida de ativação de dois pedidos do mesmo domínio (o domínio é gravado em
-- minúsculas, mas o índice não depende disso).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "store" ADD COLUMN "pending_domain" text;--> statement-breakpoint
ALTER TABLE "store" ADD COLUMN "pending_domain_token" text;--> statement-breakpoint
ALTER TABLE "store" ADD COLUMN "pending_domain_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "store" ADD COLUMN "domain_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "store" ADD COLUMN "domain_check_error" text;--> statement-breakpoint
ALTER TABLE "store" ADD COLUMN "domain_activated_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "store_domain_lower_key" ON "store" USING btree (lower("domain"));--> statement-breakpoint
CREATE INDEX "store_pending_domain_idx" ON "store" USING btree ("pending_domain_at") WHERE "store"."pending_domain" is not null;--> statement-breakpoint
ALTER TABLE "store" ADD CONSTRAINT "store_pending_domain_check" CHECK (("store"."pending_domain" is null) = ("store"."pending_domain_token" is null));