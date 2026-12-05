# Cobrança de apps: valor personalizado por cliente (design)

Data: 05/12/2026. Extensão da fase 2 (`2026-12-01-apps-recorrencia-quantidade-embutido-design.md`). Pedido do dono do
primeiro app (SaaS jurídico): cobrar de um cliente um preço combinado (ex.: R$ 150,00/mês no plano de R$ 237,00) sem
criar uma oferta para cada caso. Contrato em `docs/integracao-apps.md`, seção 11.7. Extensão **opcional**: app que não
usa continua igual.

## 1. Decisões

| Tema | Opções | Escolha |
|---|---|---|
| Quem permite | sempre; flag por loja; flag por oferta | **flag por oferta** (`offer.allow_custom_price`, desligada por padrão, só em plano com ciclo), no cartão "Cobrança no app" |
| Faixa do valor | qualquer valor; até um teto fixo; até o preço da oferta | **R$ 5,00 até o preço da oferta**: é desconto. Uma chave de app vazada não consegue cobrar a mais do cartão guardado no Asaas |
| Onde guardar | só no pedido; na assinatura | **sessão → pedido (`orders.custom_price`) → assinatura (`custom_value_cents`)**; `value_cents` continua sendo o valor cobrado |
| Mudar o valor depois | `PATCH`; `POST` como as outras rotas | **`POST /assinaturas/valor`** (a API só tem `POST`), com `null` para voltar ao preço da oferta |
| Quando vale | na hora (reprecificar o pendente); próxima cobrança | **próxima cobrança não gerada**: PUT no Asaas com `updatePendingPayments: false`, pedido de ciclo pendente intacto |
| Aviso ao app | `assinatura.alterada`; nenhum novo | **nenhum tipo novo**: a resposta confirma; `valor_personalizado` nos `pagamento.*` e `valor_centavos`/`valor_personalizado` nos `assinatura.*` (campos novos, nada removido) |
| Troca de plano | manter o valor; voltar ao preço | **voltar ao preço da oferta nova** (upgrade e downgrade aplicados); desfazer o downgrade volta o valor personalizado |

## 2. Fluxos

- **Compra:** `POST /pagamentos` com `valor_centavos` confere a flag, o ciclo, a faixa e que não veio `upgrade`. A sessão
  guarda `custom_price_cents` (entra na repetição segura), vale só para a própria oferta (sem a par) e o checkout mostra
  o valor. `createOrder` reconfere tudo sob a trava da oferta (opção desligada ou preço que baixou: "A oferta mudou").
  A assinatura pendente nasce com `value_cents = custom_value_cents = total do pedido`; cartão e Pix já usam esse valor
  ao criar a assinatura no Asaas.
- **Mudar o valor:** `apps.setSubscriptionPrice` trava a assinatura, recusa com downgrade agendado (o Asaas já tem o
  valor da oferta nova), grava `value_cents`, `custom_value_cents` e acrescenta o valor de antes em `previous_values` e enfileira
  `app_subscription_change` com `mode: "price"`. O job reaproveita o versionamento das trocas de plano
  (`change_version`), então uma troca posterior torna o job antigo obsoleto e um PUT atrasado converge.
- **Cobrança já gerada:** `routeSubscriptionCharge` aceita um valor anterior exato (`previous_values`) no lugar do
  atual, só para cobrança com vencimento dentro da janela gravada na mudança (até um ciclo depois do próximo vencimento,
  com 2 dias de folga). Cada mudança acrescenta uma entrada (`{cents, dueUntil}`; janelas vencidas saem), então duas
  mudanças seguidas não esquecem o valor da cobrança gerada antes da primeira. Sem isso, um aumento de valor deixaria a
  cobrança antiga presa em "valor menor". Cobrança acima de todo valor válido numa assinatura com valor personalizado
  não vira pedido (`skip: valor_divergente`, com log): o app nunca é avisado de menos do que o cliente pagou.
- **Resincronização e desfazer:** o alvo no Asaas, no mesmo plano, é `custom_value_cents ?? preço da oferta`.

## 3. Segurança

- Teto no preço da oferta (acima, pede outra oferta).
- A rota usa a chave `integration` como as outras; a auditoria grava a assinatura, o valor e a conta em hash.
- Nenhum dado novo de comprador.
- CHECKs: `custom_value_cents` igual a `value_cents` quando presente. Valor personalizado nunca em pedido de upgrade
  ou de quantidade. Flag só em oferta de app com ciclo.

## 4. Fora do escopo

- Definir o valor pelo painel ou pelo MCP (hoje só o app). O painel mostra o valor e o preço da oferta.
- Valor acima do preço da oferta.
- Aplicar na cobrança já gerada.
- e2e (vai em PR separado, como manda o `CLAUDE.md`).
