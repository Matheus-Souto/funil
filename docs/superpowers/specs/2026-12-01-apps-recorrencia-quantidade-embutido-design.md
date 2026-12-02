# Cobrança de apps, fase 2: recorrência, quantidade e checkout embutido (design)

Data: 01/12/2026. Fase 2 da spec `2026-11-24-cobranca-de-apps-design.md`. Primeiro cliente: um SaaS jurídico (planos
mensais/anuais e créditos avulsos). Contrato combinado com o lado do app: extensões **opcionais** da API de integração
(`docs/integracao-apps.md`); app antigo continua funcionando igual.

## 1. Intenção

O funil já cobra planos à vista e pacotes fixos. Faltam três coisas para um SaaS cobrar por ele:

1. **Plano que renova sozinho** (mensal ou anual), no cartão e no Pix, com o comprador escolhendo no checkout entre
   "Renovação automática" e "Pagar só este período".
2. **Créditos por quantidade** com preço por faixa (quanto mais, mais barato), calculado no servidor do funil.
3. **Checkout dentro do app** (iframe), compacto, que avisa a página do app por `postMessage` quando o Pix sai, quando
   paga e quando muda de altura.

E o visual do checkout de app no formato escolhido pelo dono do app (opção A: palco com o resumo à esquerda, passos à
direita, seletor Mensal/Anual com indicador que desliza e números com odômetro), com as cores da loja.

## 2. Restrições

- Regras do repositório (CLAUDE.md): centavos inteiros; rota e página só chamam `runAction`; tabela nova com
  `store_id` e `enable_store_rls`; cartão nunca persistido nem logado; Node em produção; ação nova no catálogo MCP;
  mudança de verificação (`e2e/`) em PR separado.
- Conta Asaas do primeiro cliente: pessoa física, **sem Pix Automático** e **sem tokenização de cartão** (403).
  Recorrência no cartão = assinatura do Asaas (`/v3/subscriptions`, CREDIT_CARD; o Asaas guarda o cartão). Recorrência
  no Pix = assinatura do Asaas com `billingType PIX`: o Asaas gera uma cobrança por ciclo e o funil manda o Pix ao
  comprador.
- O papel `card` do banco **não ganha permissão nova** (spec do isolamento do cartão): o serviço de cartão não grava em
  tabela nova. Tudo o que é da assinatura no banco nasce no app (checkout, webhook do Asaas, worker).
- **Cartão salvo fica fora** (depende da tokenização do Asaas e do dono do funil). Próxima etapa: seção 10.

## 3. Abordagens consideradas

| Tema | Opções | Escolha |
|---|---|---|
| Primeira cobrança do Pix recorrente | (a) criar a assinatura PIX já no checkout e mostrar a 1ª cobrança dela; (b) 1ª cobrança Pix normal (a de hoje) e a assinatura nasce **depois do pagamento**, com o 1º vencimento no fim do período | **(b)**: nenhuma assinatura órfã quando o Pix não é pago, e o fluxo de hoje (QR, expiração, regenerar) não muda |
| Primeira cobrança do cartão recorrente | (a) cobrança avulsa + assinatura depois (precisaria do cartão de novo: sem tokenização, impossível); (b) assinatura CREDIT_CARD com vencimento hoje (o Asaas cobra na criação e guarda o cartão) | **(b)**, no serviço `card` |
| Ligar a assinatura do Asaas à do funil | (a) `externalReference` = pedido; (b) `externalReference` = id da assinatura no funil; mapear por `payment.subscription` | **(b)**: a cobrança de um ciclo nunca é confundida com o 1º pedido |
| Quem grava a assinatura | serviço `card` (precisaria de permissão nova) ou app | **app**: a linha nasce no `checkout.start`; o `card` só grava a cobrança (`payment.raw.subscription`), como já grava hoje |
| Mensal/Anual no checkout | uma sessão por oferta (como hoje) ou oferta **par** | **oferta par**: a oferta mensal aponta para a anual (e vice-versa) no painel; a sessão vale para as duas; o aviso leva o `app_code` da que foi paga |
| `frame-ancestors` do embutido | fixo, por loja ou por sessão | **por sessão**: só a sessão criada com `embutido: true` pode ser emoldurada, e só pelas origens dos Hosts de retorno |

## 4. Modelo de dados (migração `0047`)

- `offer`: `cycle` (`monthly`|`yearly`|nulo), `recurrence` (`none`|`optional`, padrão `none`), `quantity_min`,
  `quantity_max`, `price_tiers` (jsonb `[{min, unitCents}]`, nulo = sem quantidade), `pair_offer_id` (oferta par
  Mensal/Anual). CHECKs: recorrência e quantidade só em oferta de app; recorrência exige ciclo; quantidade e
  recorrência não se misturam; faixas com `quantity_min` ≥ 1 e `quantity_max` ≥ `quantity_min`.
- `app_checkout_session`: `quantity` (nulo fora de oferta de quantidade), `embed` (boolean).
- `orders`: `quantity`, `app_subscription_id`, `renewal` (boolean, ciclo depois do primeiro). O CHECK
  `orders_app_account_session_check` vira `orders_app_origin_check`: pedido de app tem sessão **ou** assinatura (o
  pedido de um ciclo não tem sessão).
- **Nova** `app_subscription` (`store_id`, RLS): id público (`ass_…`), oferta, conta, cliente, 1º pedido, método
  (`pix`|`card`), ciclo, valor, status (`pending` → `active` ↔ `overdue` → `cancelled`), id da assinatura no Asaas
  (único por loja), próxima cobrança, motivo e data do cancelamento.
- `app_webhook_delivery`: `subscription_id`, `reason`, `next_charge_at`, `offer_id` e `effective_at` (troca de plano);
  tipos `assinatura.criada|atrasada|cancelada|alterada`; sequência por pedido **ou** por assinatura.
- Troca de plano: `app_checkout_session.upgrade_cents|upgrade_subscription_id`, `orders.upgrade|upgrade_subscription_id`,
  `app_subscription.pending_offer_id`.
- `store`: `checkout_theme` (`light`|`dark`, padrão `light`).

## 5. Fluxos

### 5.1 Quantidade

`POST /pagamentos` aceita `quantidade` (obrigatória em oferta de quantidade, proibida nas outras, dentro de
min/max). O preço unitário é o da maior faixa com `min ≤ quantidade`; total = quantidade × unitário, no servidor
(`src/lib/apps/pricing.ts`). A sessão guarda a quantidade, a repetição segura de 2 min a compara, a resposta traz
`total_centavos`, o pedido grava `quantity` e o checkout confere o total (preço alterado → `PRICE_CHANGED`, como hoje).
O aviso leva `quantidade`.

### 5.2 Recorrência

- Checkout de oferta com `recurrence = 'optional'`: o comprador escolhe; `checkout.start` recebe `renew`. Com `renew`,
  nasce a `app_subscription` (`pending`) ligada ao pedido, na mesma transação.
- **Cartão:** o bilhete do cartão leva a assinatura (`r: {id, ciclo}`). O `card` cria a assinatura no Asaas
  (`externalReference` = id da assinatura no funil, `nextDueDate` = hoje), lê a 1ª cobrança
  (`/subscriptions/{id}/payments`) e liquida o pedido pelo caminho de hoje, gravando `payment.raw.subscription`.
  Resultado desconhecido: a conferência procura assinaturas pelo `externalReference` antes de deixar tentar de novo.
- **Pix:** 1º pagamento é o Pix de hoje. Quando o 1º pedido é confirmado, o job `app_subscription_start` cria no Asaas a
  assinatura PIX com o 1º vencimento no fim do período.
- Confirmado o 1º pedido (aviso `pagamento.confirmado`): a assinatura vira `active` e sai `assinatura.criada`.
- **Ciclos:** o webhook do Asaas, ao ver `payment.subscription`, acha a assinatura (pelo id do Asaas ou pelo
  `externalReference` dela) e cria **um pedido por cobrança** (idempotente pelo id da cobrança). Pix pendente: o job
  `app_subscription_pix` guarda o QR e manda ao comprador o e-mail com o link do pedido (provedor de e-mail da loja).
  Pago: `pagamento.confirmado` com `renovacao: true`. Vencido sem pagamento (`OVERDUE`): pedido expirado, assinatura
  `overdue` e `assinatura.atrasada` (uma vez por ciclo).
- **Cancelamento:** `POST /assinaturas/cancelar` (motivo `app`), painel (motivo `vendedor`). A assinatura vira
  `cancelled` na hora, o pedido pendente do ciclo expira, sai `assinatura.cancelada` e o job `app_subscription_cancel`
  remove a assinatura no Asaas (DELETE remove as cobranças pendentes), com novas tentativas.
- Pagamento em dobro numa sessão (seção 5.3 da integração) com assinatura: a assinatura do pedido duplicado é
  cancelada no Asaas, sem aviso ao app.

### 5.3 Troca de plano (§7 do contrato, 01/12/2026)

- **Upgrade (na hora):** `POST /pagamentos` com `upgrade: { valor_centavos, assinatura }` em oferta de plano. O app
  calcula a diferença proporcional; o funil confere `0 < valor ≤ preço da oferta` e que a assinatura (se veio) é da
  conta e está valendo. A sessão guarda o valor; o pedido (`upgrade`, `upgrade_subscription_id`) cobra só isso, sem
  escolha de renovação nem oferta par. Confirmado, o job `app_subscription_change` faz o `PUT /v3/subscriptions/{id}`
  (valor; ciclo e próximo vencimento quando o ciclo muda; `updatePendingPayments`) e sai `assinatura.alterada`.
  O aviso do pedido leva `upgrade: true` e `periodo_fim: null`.
- **Downgrade (agendado):** `POST /assinaturas/trocar` grava `pending_offer_id`, o job atualiza o valor e o ciclo no
  Asaas (valem a partir da próxima cobrança) e sai `assinatura.alterada` com `a_partir_de` = próxima cobrança. A
  cobrança do próximo ciclo vira pedido da oferta nova (se já existia pendente, é reprecificada na hora). A oferta atual
  desfaz.

### 5.4 Checkout embutido

- `embutido: true` exige `retorno` num Host de retorno (é a origem do `postMessage`). A `url` vem com `&embed=1`.
- `src/proxy.ts`: com `embed=1`, a ação pública `checkout.embedAncestors` devolve as origens (`https://<host>` de cada
  Host de retorno) se a sessão (no `/c`) ou o pedido (no `/o`) é de uma sessão embutida; a CSP troca
  `frame-ancestors 'none'` por elas. Fora disso, `'none'` como hoje.
- Iframe do cartão: o app assina (CARD_TICKET_KEY) a lista de origens extras no `src` (`?a=`); o `card` confere e as
  soma ao `frame-ancestors` da página `/form` (a cadeia inteira precisa autorizar). Sem `?a=`, a CSP do `/form` é a de
  hoje (o monitor 11.6.1 continua comparando com ela).
- `postMessage` só para `origin(retorno)`: `altura`, `pix_gerado`, `pago`, `erro`.

### 5.5 Visual (opção A)

Checkout de oferta de app: palco à esquerda com a cor da loja (resumo, seletor Mensal/Anual quando há oferta par,
preço e total com odômetro), passos à direita (Seus dados → Como quer assinar? → Pagamento). Embutido: uma coluna,
sem cabeçalho, trilha de 3 passos. Tema claro/escuro da loja (`checkout_theme`); cores só dos tokens do checkout e da
cor da loja. `prefers-reduced-motion`: sem deslizar nem rolar dígitos.

## 6. Segurança

- Assinatura do Asaas nunca liga pedido por dado do navegador: só pelo id do Asaas reconsultado ou pelo
  `externalReference` da assinatura reconsultada (GET).
- Webhook: cobrança de assinatura desconhecida (outra loja na mesma conta Asaas) é ignorada sem auditoria, como o
  `pedido_de_outra_loja`.
- `frame-ancestors` só para sessão embutida e só Hosts de retorno (https, sem porta); origens do `?a=` do cartão
  assinadas e com validade.
- Nenhum dado de cartão novo: o corpo da assinatura CREDIT_CARD é montado e descartado como o da cobrança de hoje.

## 7. Painel

Oferta de app: ciclo, renovação opcional, oferta par, quantidade com faixas. Nova tela **Assinaturas** (lista com
status, próxima cobrança, cancelar). Ajustes da loja: tema do checkout.

## 8. MCP

`subscriptions.list` (leitura, sem dado pessoal: conta só em hash curto), `subscriptions.cancel` (sensível, fila de
aprovação). `apps.cancelSubscription` e `checkout.embedAncestors` fora (API do app / pública).

## 9. Fora do escopo

Cancelamento automático por inadimplência (o motivo `inadimplencia` fica reservado),
evento de assinatura apagada direto no Asaas, Pix Automático.

## 10. Próxima etapa: cartão salvo

Quando o Asaas liberar a tokenização e o dono do funil aprovar: o `card` guarda só o `creditCardToken` (nunca o
número), cifrado e por loja, e o checkout oferece "cartão final 1234" com CVV. Exige revisão do escopo PCI
(`docs/seguranca-pagamento.md`) antes de começar.
