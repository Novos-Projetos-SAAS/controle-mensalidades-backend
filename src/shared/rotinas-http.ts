import { randomUUID } from 'node:crypto';
import db from '../database/connection.js';

/** Reserva persistente: a resposta HTTP não precisa aguardar o cold start do WhatsApp. */
export async function iniciarRotinaHttp(nome: 'FINANCEIRO_DIARIO' | 'WHATSAPP_BAILEYS',
    executar: () => Promise<{ status: string }>) {
    const lease = randomUUID();
    await db('rotinas_http_execucoes').insert({ nome }).onConflict('nome').ignore();
    const [reservada] = await db('rotinas_http_execucoes').where({ nome })
        .where((q) => q.whereNull('lease_id').orWhere('lease_ate', '<', db.fn.now()))
        .update({ lease_id: lease, lease_ate: new Date(Date.now() + 10 * 60_000),
            ultimo_status: 'EM_EXECUCAO', ultima_execucao_em: db.fn.now() }).returning('nome');
    if (!reservada) return { status: 'EM_EXECUCAO' };
    const renovar = setInterval(() => {
        void db('rotinas_http_execucoes').where({ nome, lease_id: lease })
            .update({ lease_ate: new Date(Date.now() + 10 * 60_000) }).catch(() => {});
    }, 60_000);
    renovar.unref();
    void Promise.resolve().then(executar).then(async (resultado) => {
        await db('rotinas_http_execucoes').where({ nome, lease_id: lease })
            .update({ lease_id: null, lease_ate: null, ultimo_status: resultado.status });
    }).catch(async () => {
        console.error(`Rotina ${nome} falhou; consulte o estado persistido antes de repetir.`);
        await db('rotinas_http_execucoes').where({ nome, lease_id: lease })
            .update({ lease_id: null, lease_ate: null, ultimo_status: 'FALHOU' }).catch(() => {});
    }).finally(() => clearInterval(renovar));
    return { status: 'ACEITA' };
}
