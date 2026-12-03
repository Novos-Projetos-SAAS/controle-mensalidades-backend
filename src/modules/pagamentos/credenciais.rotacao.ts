import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { cifrarSegredo, decifrarSegredo, validarChaveEncriptacao, type ChaveiroPagamento } from './credenciais.js';

type Alteracao = {
    tabela: 'integracoes_pagamento' | 'cobrancas_pagamento';
    id: string;
    coluna: 'configuracao_criptografada' | 'credencial_snapshot' | 'token_criptografado';
    envelope: string;
};

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const limite = 1000;

// Maintenance only: all-or-nothing per organization. No provider calls or new payment tokens.
export async function rotacionarCredenciaisInfinitePay(
    db: Knex,
    org: string,
    ring: ChaveiroPagamento,
    aplicar = false,
) {
    if (!uuid.test(org) || !ring.versionar) throw new Error('ROTACAO_CONFIGURACAO_INVALIDA');
    validarChaveEncriptacao(ring);
    return db.transaction(async (trx) => {
        if (!aplicar) await trx.raw('SET TRANSACTION READ ONLY');
        await trx.raw("SET LOCAL lock_timeout = '3s'");
        await trx.raw("SET LOCAL statement_timeout = '30s'");
        const filtros = { organizacao_id: org, provedor: 'INFINITEPAY' };
        const configs = trx('integracoes_pagamento').where(filtros).orderBy('id').limit(limite + 1);
        const cobrancas = trx('cobrancas_pagamento').where(filtros).orderBy('id').limit(limite + 1);
        if (aplicar) {
            configs.forUpdate();
            cobrancas.forUpdate();
        }
        const integrations = await configs.select('id', 'handle', 'configuracao_criptografada');
        const charges = await cobrancas.select('id', 'handle_snapshot', 'credencial_snapshot', 'token_criptografado', 'token_hash');
        if (integrations.length + charges.length > limite) throw new Error('ROTACAO_LIMITE_EXCEDIDO');
        const resultado = { integracoes: integrations.length, cobrancas: charges.length, atuais: 0, pendentes: 0, ilegiveis: 0, alterados: 0 };
        const alteracoes: Alteracao[] = [];

        function analisar(
            tabela: Alteracao['tabela'],
            id: string,
            coluna: Alteracao['coluna'],
            envelope: unknown,
            scope: string,
            validar: (texto: string) => boolean,
        ) {
            try {
                if (typeof envelope !== 'string') throw new Error('envelope');
                const texto = decifrarSegredo(envelope, ring, scope);
                if (!validar(texto)) throw new Error('conteudo');
                if (envelope.startsWith('v2.')) {
                    try {
                        if (decifrarSegredo(envelope, ring.atual, scope) === texto) {
                            resultado.atuais++;
                            return;
                        }
                    } catch {
                        // The envelope is valid but uses an earlier key.
                    }
                }
                resultado.pendentes++;
                if (aplicar) {
                    const novo = cifrarSegredo(texto, ring, scope);
                    if (decifrarSegredo(novo, ring.atual, scope) !== texto) throw new Error('verificacao');
                    alteracoes.push({ tabela, id, coluna, envelope: novo });
                }
            } catch {
                resultado.ilegiveis++;
            }
        }

        for (const c of integrations) {
            if (c.configuracao_criptografada == null) continue;
            analisar('integracoes_pagamento', c.id, 'configuracao_criptografada', c.configuracao_criptografada,
                `infinitepay:${org}:${c.handle}`, (texto) => Boolean(c.handle) && texto.startsWith('inchk_'));
        }
        for (const c of charges) {
            analisar('cobrancas_pagamento', c.id, 'credencial_snapshot', c.credencial_snapshot,
                `infinitepay:${org}:${c.handle_snapshot}`, (texto) => Boolean(c.handle_snapshot) && texto.startsWith('inchk_'));
            analisar('cobrancas_pagamento', c.id, 'token_criptografado', c.token_criptografado,
                `cobranca:${org}:${c.id}`, (texto) => /^[A-Za-z0-9_-]{43}$/.test(texto) &&
                    createHash('sha256').update(texto).digest('hex') === c.token_hash);
        }
        if (!aplicar || resultado.ilegiveis || !alteracoes.length) return resultado;
        for (const a of alteracoes) {
            const n = await trx(a.tabela).where({ ...filtros, id: a.id })
                .update({ [a.coluna]: a.envelope, atualizado_em: trx.fn.now() });
            if (n !== 1) throw new Error('ROTACAO_REGISTRO_ALTERADO');
        }
        resultado.alterados = alteracoes.length;
        await trx('registros_auditoria').insert({
            organizacao_id: org,
            acao: 'INFINITEPAY.ROTACIONAR_CRIPTOGRAFIA',
            recurso: 'INTEGRACAO_PAGAMENTO',
            dados_contexto: resultado,
        });
        return resultado;
    });
}
