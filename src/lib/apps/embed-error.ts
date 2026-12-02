// Mapeamento seguro de erros do checkout embutido para a ponte `postMessage` (`tipo: "erro"`):
// nunca ecoa texto livre de provedor (ex.: Asaas) nem dados pessoais do comprador pela ponte.

export type EmbedErrorCode =
  | "dados_invalidos"
  | "sessao_invalida"
  | "valor_alterado"
  | "limite_tentativas"
  | "pagamento_recusado"
  | "pagamento_em_andamento"
  | "pagamento_indisponivel"
  | "erro_pagamento";

export interface SafeEmbedError {
  codigo: EmbedErrorCode;
  mensagem: string;
}

const RULES: ReadonlyArray<{ test: RegExp; out: SafeEmbedError }> = [
  {
    test: /link de pagamento venceu|Abra o pagamento pelo app/i,
    out: { codigo: "sessao_invalida", mensagem: "Este link de pagamento venceu. Volte ao app e tente de novo." },
  },
  {
    test: /valor mudou/i,
    out: { codigo: "valor_alterado", mensagem: "O valor mudou. Confira o resumo antes de continuar." },
  },
  {
    test: /Muitas (tentativas|compras)|Confirme que você não é um robô|Aguarde alguns minutos/i,
    out: { codigo: "limite_tentativas", mensagem: "Muitas tentativas. Aguarde alguns minutos e tente novamente." },
  },
  {
    test: /Pagamento recusado/i,
    out: { codigo: "pagamento_recusado", mensagem: "Pagamento recusado. Confira os dados ou tente outra forma de pagamento." },
  },
  {
    test: /Já existe um pagamento/i,
    out: { codigo: "pagamento_em_andamento", mensagem: "Já existe um pagamento em andamento para este pedido. Aguarde alguns instantes." },
  },
  {
    test: /indisponível/i,
    out: { codigo: "pagamento_indisponivel", mensagem: "Forma de pagamento indisponível no momento. Tente novamente em instantes." },
  },
  {
    test: /Confira (o campo|os \d+ campos|os campos|o e-mail|o número de WhatsApp|os dígitos|este campo)|Informe (seu nome|um celular|o CPF)|CPF (inválido|ou CNPJ inválido)|Cartão vencido|Número do cartão inválido|parcela\(s\)|cobrada à vista|Forma de pagamento indisponível/i,
    out: { codigo: "dados_invalidos", mensagem: "Confira os dados informados para continuar." },
  },
];

const FALLBACK: SafeEmbedError = {
  codigo: "erro_pagamento",
  mensagem: "Não foi possível concluir o pagamento. Tente novamente em instantes.",
};

/** Converte qualquer mensagem de erro da tela num código e mensagem fixos e seguros (nunca repassa o texto original). */
export function safeEmbedError(raw: string): SafeEmbedError {
  for (const r of RULES) {
    if (r.test.test(raw)) return r.out;
  }
  return FALLBACK;
}
