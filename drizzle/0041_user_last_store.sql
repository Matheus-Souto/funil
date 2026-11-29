-- Última loja aberta pela pessoa no painel da plataforma (MODE=multi, "Suas lojas"): o login no host do painel abre nela.
-- Nasce nula (login cai na primeira loja por nome, como antes); loja apagada volta a nula.
-- FK sem NOT VALID de propósito: o drizzle aplica as migrações pendentes numa transação só, então um VALIDATE separado
-- seguraria as mesmas travas até o mesmo commit. A coluna nasce toda nula: a validação é uma leitura de `users` (uma
-- linha por pessoa do painel) sem nenhum valor a conferir em `store`. O lock_timeout de 5 s desiste em vez de enfileirar
-- atrás de uma consulta longa (o container reinicia e tenta de novo).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "last_store_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_last_store_id_store_id_fk" FOREIGN KEY ("last_store_id") REFERENCES "public"."store"("id") ON DELETE set null ON UPDATE no action;
