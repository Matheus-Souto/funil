-- Prova de posse com validade e separação painel x CLI (colunas com default constante: sem reescrever `store`).
-- `domain_by_panel` distingue o domínio ativado pelo painel (tem prova de posse) do definido pela CLI (sem prova, isento):
-- o critério é `domain_activated_at`, que SÓ a ativação pelo painel preenche, MENOS quando o histórico de auditoria mostra um
-- `store.setDomain` (a CLI) depois dele: a CLI antiga trocava o domínio sem limpar o timestamp, então essa linha é da CLI (sem
-- prova) e os campos da prova dela são limpos aqui. Sem como distinguir além do histórico; o operador confere no banco antes
-- de ligar (nenhum domínio do painel em produção).
-- Isolamento: as colunas `pending_*` e de prova ficam em `store`, tabela global sem RLS; o isolamento entre lojas é por código
-- (toda leitura/escrita filtra pela loja do ator e roda sob o lock da linha), como no resto de `store`.
-- Domínios que o painel ativou antes desta migração (nenhum em produção; vale para bancos de desenvolvimento): marcados como
-- do painel, com token novo (a ativação antiga apagava o token) e `domain_proof_ok_at` nulo: ficam sem prova confirmada (não
-- roteiam nem entram nas URLs públicas) até a primeira reconferência passar (o job `domain_recheck` já pega primeiro quem
-- nunca foi conferido).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "store" ADD COLUMN "domain_by_panel" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "store" ADD COLUMN "domain_proof_ok_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "store" ADD COLUMN "domain_proof_paused_s" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE "store" s
   SET "domain_activated_at" = NULL, "domain_token" = NULL, "domain_proof_ok_at" = NULL, "domain_proof_checked_at" = NULL,
       "domain_proof_failed_at" = NULL, "domain_suspended_at" = NULL
 WHERE s."domain_activated_at" IS NOT NULL
   AND EXISTS (SELECT 1 FROM "audit_log" a WHERE a."store_id" = s."id" AND a."action" = 'store.setDomain' AND a."at" >= s."domain_activated_at");--> statement-breakpoint
UPDATE "store" SET "domain_by_panel" = true WHERE "domain" IS NOT NULL AND "domain_activated_at" IS NOT NULL;--> statement-breakpoint
UPDATE "store"
   SET "domain_token" = replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''),
       "domain_proof_ok_at" = NULL,
       "domain_proof_checked_at" = NULL
 WHERE "domain_by_panel" AND "domain_token" IS NULL;
