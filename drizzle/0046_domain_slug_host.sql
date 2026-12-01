-- Checagem de prontidão do host da plataforma da loja (coluna anulável, sem default: sem reescrever `store`).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "store" ADD COLUMN "domain_slug_host_failed_at" timestamp with time zone;