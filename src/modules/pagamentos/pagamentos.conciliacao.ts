import type { Knex } from 'knex';

/** A paid signal is not proof of payment. Until resolved, do not expose another
 * checkout for the account or send another collection reminder. */
export async function estadoConciliacaoInfinitePay(
    db: Knex,
    org: string,
    conta: string,
): Promise<'PAGAMENTO_EM_PROCESSAMENTO' | 'PAGO_EM_REVISAO' | null> {
    const events = await db('eventos_webhook as ev')
        .join('cobrancas_pagamento as cp', function () {
            this.on('cp.organizacao_id', '=', 'ev.organizacao_id')
                .andOn('cp.provedor', '=', 'ev.provedor')
                .andOn('cp.identificador_externo', '=', db.raw("ev.payload->>'order_nsu'"));
        })
        .where({ 'ev.organizacao_id': org, 'cp.conta_receber_id': conta,
            'ev.provedor': 'INFINITEPAY', 'ev.tipo_evento': 'paid' })
        .whereNull('ev.deletado_em')
        .whereIn('ev.status', ['PENDENTE', 'PROCESSANDO', 'FALHOU', 'REVISAO'])
        .distinct('ev.status');
    if (events.some((event) => ['FALHOU', 'REVISAO'].includes(event.status))) return 'PAGO_EM_REVISAO';
    return events.length ? 'PAGAMENTO_EM_PROCESSAMENTO' : null;
}
