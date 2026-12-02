# Plano: recorrência, quantidade e checkout embutido para apps

Spec: `docs/superpowers/specs/2026-12-01-apps-recorrencia-quantidade-embutido-design.md`. Cada tarefa termina com os
testes dela passando (`bun test tests/<arquivo>`); o `bash scripts/verify.sh` roda no fim.

1. **Migração 0047 e schema** (`src/lib/db/schema/{apps,catalog,orders,core}.ts`, `drizzle/0047_*.sql`):
   colunas e CHECKs da seção 4, tabela `app_subscription` com `enable_store_rls`. Teste: `tests/rls.test.ts` cobre a
   tabela nova (lista de tabelas com RLS) e `tests/apps-subscriptions.test.ts` confere os CHECKs principais.
2. **Preço por faixa** (`src/lib/apps/pricing.ts`): validação das faixas e `unitFor/totalFor`. Teste unitário com
   fast-check (total = quantidade × unitário, maior faixa vence, limites).
3. **API `POST /pagamentos`**: `quantidade`, `embutido` (exige `retorno`), `total_centavos`, repetição segura com os
   campos novos. Teste: `tests/apps-sessions.test.ts`.
4. **Checkout com quantidade e oferta par**: `checkout.start` e `checkout.appSession` usam a quantidade da sessão e
   aceitam a oferta par; `createOrder` recebe a quantidade. Teste: `tests/apps-sessions.test.ts`.
5. **Cliente Asaas**: `createSubscription`, `getSubscription`, `listSubscriptionPayments`,
   `listSubscriptionsByExternalReference`, `deleteSubscription`. Fake em `tests/fakes/asaas.ts`.
6. **Assinatura no checkout** (`renew`): linha `pending`; bilhete do cartão com a assinatura; `payWithCard` cria a
   assinatura CREDIT_CARD; conferência por assinatura. Teste: `tests/apps-subscriptions.test.ts`.
7. **Ativação e ciclos**: hook na confirmação (`enqueueAppNotice`), jobs `app_subscription_start|pix|cancel`, ramo de
   assinatura no `applyAsaasPayment`, avisos `assinatura.*` com sequência própria. Teste:
   `tests/apps-subscriptions.test.ts`, `tests/apps-webhook.test.ts`.
8. **API `POST /assinaturas/cancelar`** e ações do painel (`subscriptions.list|cancel`), catálogo MCP. Teste:
   `tests/apps-subscriptions.test.ts`, `tests/mcp-tools.test.ts`.
8b. **Troca de plano** (§7 do contrato): `upgrade` no `POST /pagamentos`, job `app_subscription_change`,
   `POST /assinaturas/trocar` e `assinatura.alterada`. Teste: `tests/apps-subscriptions.test.ts`.
9. **Embutido**: `checkout.embedAncestors`, CSP do proxy, `?a=` assinado no iframe do cartão, `postMessage`.
   Teste: `tests/csp.test.ts`, `tests/card-service.test.ts`, `tests/apps-subscriptions.test.ts`.
10. **Painel**: editor da oferta (ciclo, renovação, par, quantidade e faixas), tela Assinaturas, tema do checkout.
11. **Visual opção A** no checkout de app e no embutido (odômetro, indicador deslizante, tema).
12. **Docs**: `docs/integracao-apps.md` (campos, avisos, API, embutido), `docs/seguranca-pagamento.md` (CSP do
    embutido).
13. **PR de e2e** (separado): roteiro com quantidade, renovação no cartão e checkout embutido.
