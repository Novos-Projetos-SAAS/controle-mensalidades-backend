import { randomUUID } from 'node:crypto';
import db from '../database/connection.js';

type NomeRotina = 'FINANCEIRO_DIARIO' | 'WHATSAPP_BAILEYS';
const prazo = () => db.raw("clock_timestamp() + interval '10 minutes'");

/** Reserva persistente; a execução só é confirmada após o estado final. */
export async function iniciarRotinaHttp(nome: NomeRotina, executar: () => Promise<{ status: string }>) {
    const lease = randomUUID();
    await db('rotinas_http_execucoes').insert({ nome }).onConflict('nome').ignore();
    const [reservada] = await db('rotinas_http_execucoes').where({ nome })
        .where((q) => q.whereNull('lease_id').orWhere('lease_ate', '<=', db.raw('clock_timestamp()')))
        .update({ lease_id: lease, lease_ate: prazo(), ultima_execucao_id: lease,
            ultimo_status: 'EM_EXECUCAO', ultima_execucao_em: db.fn.now(), concluida_em: null }).returning('nome');
    if (!reservada) return { status: 'EM_EXECUCAO' };
    const renovar = setInterval(() => {
        void db('rotinas_http_execucoes').where({ nome, lease_id: lease })
            .where('lease_ate', '>', db.raw('clock_timestamp()'))
            .update({ lease_ate: prazo() }).catch(() => {});
    }, 60_000);
    renovar.unref();
    void Promise.resolve().then(executar).then(async (resultado) => {
        await db('rotinas_http_execucoes').where({ nome, lease_id: lease })
            .where('lease_ate', '>', db.raw('clock_timestamp()'))
            .update({ lease_id: null, lease_ate: null, ultimo_status: resultado.status, concluida_em: db.fn.now() });
    }).catch(async () => {
        console.error(`Rotina ${nome} falhou; consulte o estado persistido antes de repetir.`);
        await db('rotinas_http_execucoes').where({ nome, lease_id: lease })
            .update({ lease_id: null, lease_ate: null, ultimo_status: 'FALHOU', concluida_em: db.fn.now() }).catch(() => {});
    }).finally(() => clearInterval(renovar));
    return { status: 'ACEITA', execucao_id: lease };
}

export async function consultarRotinaHttp(nome: NomeRotina, id: string) {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)) return null;
    const row = await db('rotinas_http_execucoes').where({ nome, ultima_execucao_id: id })
        .first('ultima_execucao_id', 'ultimo_status', 'ultima_execucao_em', 'concluida_em',
            db.raw("(lease_id IS NOT NULL AND lease_ate <= clock_timestamp()) AS interrompida"));
    if (!row) return null;
    return { execucao_id: row.ultima_execucao_id, status: row.interrompida ? 'INTERROMPIDA' : row.ultimo_status,
        iniciada_em: row.ultima_execucao_em, concluida_em: row.concluida_em };
}
