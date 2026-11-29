-- Família da sessão do navegador (troca de loja no painel da plataforma): a troca gira o token e marca a sessão anterior
-- como revogada (`revoked_at`) em vez de apagá-la, para que "Sair" com um token já girado ainda ache a família e apague
-- também a sucessora. Colunas nulas sem default (sem reescrever a tabela); sessões antigas: família = o próprio id_hash.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "family" text;--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "revoked_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "session_family_idx" ON "session" USING btree ("family");
