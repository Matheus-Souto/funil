-- Última loja aberta pela pessoa no painel da plataforma (MODE=multi, "Suas lojas"): o login no host do painel abre nela.
-- Nasce nula (login cai na primeira loja por nome, como antes); loja apagada volta a nula.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "last_store_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_last_store_id_store_id_fk" FOREIGN KEY ("last_store_id") REFERENCES "public"."store"("id") ON DELETE set null ON UPDATE no action;
