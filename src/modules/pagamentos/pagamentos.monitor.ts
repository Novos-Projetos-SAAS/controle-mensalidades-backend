import type { Knex } from 'knex';
import AppError from '../../shared/errors/AppError.js';
import type { ContextoPagamento } from './pagamentos.repository.js';

export type FiltroEventos = 'PENDENCIAS' | 'TODOS' | 'FALHOU' | 'REVISAO' | 'CONCLUIDO';

export class MonitorInfinitePay {
    constructor(private readonly db: Knex) {}

    private escopo(db: Knex, contexto: ContextoPagamento) {
        return db('eventos_webhook as e')
            .join('cobrancas_pagamento as cp', function () {
                this.on('cp.organizacao_id', '=', 'e.organizacao_id')
                    .andOn('cp.provedor', '=', 'e.provedor')
                    .andOn('cp.identificador_externo', '=', db.raw("e.payload->>'order_nsu'"));
            })
            .join('contas_receber as cr', function () {
                this.on('cr.id', '=', 'cp.conta_receber_id')
                    .andOn('cr.organizacao_id', '=', 'cp.organizacao_id');
            })
            .join('mensalidades as m', function () {
                this.on('m.conta_receber_id', '=', 'cr.id')
                    .andOn('m.organizacao_id', '=', 'cr.organizacao_id')
                    .andOn('m.area_negocio_id', '=', 'cr.area_negocio_id');
            })
            .where({
                'e.organizacao_id': contexto.organizacaoId,
                'e.provedor': 'INFINITEPAY',
                'cr.area_negocio_id': contexto.areaNegocioId,
            })
            .whereNull('e.deletado_em')
            .whereNull('cp.deletado_em')
            .whereNull('cr.deletado_em')
            .whereNull('m.deletado_em');
    }

    async listar(contexto: ContextoPagamento, filtro: FiltroEventos, pagina: number) {
        const query = this.escopo(this.db, contexto);
        if (filtro === 'PENDENCIAS')
            query.whereIn('e.status', ['PENDENTE', 'PROCESSANDO', 'FALHOU', 'REVISAO']);
        else if (filtro !== 'TODOS') query.where('e.status', filtro);
        const tamanho = 25;
        const items = await query
            .select(
                'e.id', 'm.id as mensalidade_id', 'm.competencia', 'cp.id as cobranca_id',
                'cp.valor', 'cp.status as cobranca_status', 'e.tipo_evento', 'e.status',
                'e.tentativas', 'e.erro', 'e.recebido_em', 'e.processado_em',
                this.db.raw("(e.status = 'FALHOU' AND e.tipo_evento = 'paid' AND e.lease_token IS NULL AND e.lease_ate IS NULL AND e.disponivel_em <= clock_timestamp()) AS pode_reprocessar"),
            )
            .orderBy('e.recebido_em', 'desc').orderBy('e.id', 'desc')
            .limit(tamanho + 1).offset((pagina - 1) * tamanho);
        return { items: items.slice(0, tamanho), pagina, tem_mais: items.length > tamanho };
    }

    async reprocessar(contexto: ContextoPagamento, id: string) {
        return this.db.transaction(async (trx) => {
            const evento = await this.escopo(trx, contexto)
                .where('e.id', id)
                .select('e.id', 'e.status', 'e.tipo_evento', 'e.tentativas', 'e.erro', 'cp.id as cobranca_id')
                .forUpdate('e').first();
            if (!evento)
                throw new AppError('Evento não encontrado nesta área.', 404, 'PAGAMENTO_EVENTO_NAO_ENCONTRADO');
            // Do not override an active lease, automatic backoff or manual-review decisions.
            const n = await trx('eventos_webhook')
                .where({ id, organizacao_id: contexto.organizacaoId, provedor: 'INFINITEPAY', status: 'FALHOU', tipo_evento: 'paid' })
                .whereNull('lease_token').whereNull('lease_ate').whereNull('deletado_em')
                .where('disponivel_em', '<=', trx.raw('clock_timestamp()'))
                .update({ status: 'PENDENTE', tentativas: 0, erro: null, disponivel_em: trx.raw('clock_timestamp()'), atualizado_em: trx.fn.now() });
            if (n !== 1)
                throw new AppError('Este evento não está disponível para nova tentativa. Atualize a lista ou aguarde o processamento.', 409, 'PAGAMENTO_EVENTO_NAO_REPROCESSAVEL');
            await trx('registros_auditoria').insert({
                organizacao_id: contexto.organizacaoId,
                area_negocio_id: contexto.areaNegocioId,
                usuario_id: contexto.usuarioId,
                acao: 'INFINITEPAY.REPROCESSAR_EVENTO',
                recurso: 'EVENTO_WEBHOOK',
                recurso_id: id,
                dados_contexto: { cobranca_id: evento.cobranca_id, tentativas_anteriores: evento.tentativas, erro_anterior: evento.erro },
            });
            return { id, status: 'PENDENTE' };
        });
    }
}
