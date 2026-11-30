-- Reverificação da prova de posse do domínio ativo e suspensão (colunas anuláveis, sem default nem backfill: nenhuma
-- reescrita de `store`; lojas com domínio definido pela CLI ficam sem token e não são reverificadas).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "store" ADD COLUMN "domain_token" text;--> statement-breakpoint
ALTER TABLE "store" ADD COLUMN "domain_proof_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "store" ADD COLUMN "domain_proof_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "store" ADD COLUMN "domain_suspended_at" timestamp with time zone;