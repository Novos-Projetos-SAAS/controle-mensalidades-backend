import type { ParametrosTemplateCobranca, TipoLembreteWhatsapp } from './whatsapp.contracts.js';

export type PropostaTemplateWhatsapp = {
    chave: string;
    tipo: TipoLembreteWhatsapp;
    nome: string;
    conteudo: string;
    variaveis: readonly (keyof ParametrosTemplateCobranca)[];
    idioma: 'pt_BR';
    statusMeta: 'NAO_SUBMETIDO';
    aprovadoMeta: false;
};

export const PROPOSTAS_TEMPLATES_WHATSAPP: readonly PropostaTemplateWhatsapp[] = [
    {
        chave: 'cobranca_vespera',
        tipo: 'D-1',
        nome: 'Cobrança véspera',
        // conteudo:
        //     'Olá, {{cliente}}! Sua mensalidade de {{empresa}}, no valor de {{valor}}, vence amanhã, {{vencimento}}. Saldo pendente: {{saldo}}. Para pagar: {{link_pagamento}}.',
        conteudo: `Olá, {{cliente}}! 😊

Passando para lembrar que sua mensalidade de *{{empresa}}* vence amanhã.

📋 *Dados da mensalidade*

💰 Valor: {{valor}}
📅 Vencimento: {{vencimento}}
💵 Saldo pendente: {{saldo}}

🔗 *Link para pagamento:*
{{link_pagamento}}

Agradecemos pela preferência!`,
        variaveis: ['cliente', 'empresa', 'valor', 'saldo', 'vencimento', 'link_pagamento'],
        idioma: 'pt_BR',
        statusMeta: 'NAO_SUBMETIDO',
        aprovadoMeta: false,
    },
    {
        chave: 'cobranca_vencimento',
        tipo: 'D0',
        nome: 'Cobrança vencimento',
        // conteudo:
        //     'Olá, {{cliente}}! Sua mensalidade de {{empresa}}, no valor de {{valor}}, vence hoje, {{vencimento}}. Saldo pendente: {{saldo}}. Link para pagamento: {{link_pagamento}}.',
        conteudo: `Olá, {{cliente}}! 😊

Lembramos que sua mensalidade de *{{empresa}}* vence hoje.

📋 *Dados da mensalidade*

💰 Valor: {{valor}}
📅 Vencimento: {{vencimento}}
💵 Saldo pendente: {{saldo}}

🔗 *Link para pagamento:*
{{link_pagamento}}

Caso já tenha realizado o pagamento, desconsidere esta mensagem.

Agradecemos pela preferência!`,
        variaveis: ['cliente', 'empresa', 'valor', 'saldo', 'vencimento', 'link_pagamento'],
        idioma: 'pt_BR',
        statusMeta: 'NAO_SUBMETIDO',
        aprovadoMeta: false,
    },
    {
        chave: 'cobranca_atraso_3d',
        tipo: 'D+3',
        nome: 'Cobrança após 3 dias',
        // conteudo:
        //     'Olá, {{cliente}}! Sua mensalidade de {{empresa}}, no valor de {{valor}}, vencida em {{vencimento}}, ainda apresenta saldo de {{saldo}}. Para regularizar: {{link_pagamento}}.',
        conteudo: `Olá, {{cliente}}! 😊

Identificamos que sua mensalidade de *{{empresa}}* ainda está pendente.

📋 *Dados da mensalidade*

💰 Valor: {{valor}}
📅 Vencimento: {{vencimento}}
💵 Saldo pendente: {{saldo}}

🔗 *Link para regularização:*
{{link_pagamento}}

Caso já tenha realizado o pagamento, desconsidere esta mensagem.

Estamos à disposição!`,
        variaveis: ['cliente', 'empresa', 'valor', 'vencimento', 'saldo', 'link_pagamento'],
        idioma: 'pt_BR',
        statusMeta: 'NAO_SUBMETIDO',
        aprovadoMeta: false,
    },
];

const PLACEHOLDER = /{{([a-z_]+)}}/g;
const VARIAVEIS_PERMITIDAS = new Set<keyof ParametrosTemplateCobranca>([
    'cliente',
    'empresa',
    'competencia',
    'valor',
    'saldo',
    'vencimento',
    'link_pagamento',
]);

export function renderizarTemplateCobranca(
    conteudo: string,
    parametros: ParametrosTemplateCobranca,
): string {
    const usadas = new Set<string>();
    const renderizada = conteudo.replace(PLACEHOLDER, (_match, chave: string) => {
        if (!VARIAVEIS_PERMITIDAS.has(chave as keyof ParametrosTemplateCobranca)) {
            throw new Error('TEMPLATE_VARIAVEL_NAO_PERMITIDA');
        }
        const valor = parametros[chave as keyof ParametrosTemplateCobranca];
        if (typeof valor !== 'string' || !valor.trim()) {
            throw new Error('TEMPLATE_PARAMETRO_AUSENTE');
        }
        usadas.add(chave);
        return valor;
    });

    if (usadas.size === 0 || /{{|}}/.test(renderizada)) {
        throw new Error('TEMPLATE_INCOMPLETO');
    }

    return renderizada;
}

export function obterPropostaTemplate(tipo: TipoLembreteWhatsapp) {
    return PROPOSTAS_TEMPLATES_WHATSAPP.find((template) => template.tipo === tipo);
}
