-- Painel só no host do painel (MODE=multi) e "Encerrar sessões" por pessoa e loja.
-- 1) `membership.sessions_revoked_at`: sessão autenticada antes disso não abre a loja (nem pela troca de loja). Nula, sem
--    default: não reescreve a tabela.
-- 2) Todas as sessões existentes são apagadas: no MODE=multi, sessões emitidas no host de uma loja ganhariam o alcance do
--    painel da plataforma ("Suas lojas"). Todo mundo entra de novo uma vez (também no MODE=single). A tabela só tem
--    sessões do painel (nenhum dado de loja), e o login refaz a linha.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "membership" ADD COLUMN "sessions_revoked_at" timestamp with time zone;--> statement-breakpoint
DELETE FROM "session";
