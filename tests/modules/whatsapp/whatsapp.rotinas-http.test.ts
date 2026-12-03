import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import db from '../../../src/database/connection.js';
import { env } from '../../../src/configuration/env.js';
import { iniciarRotinaHttp, consultarRotinaHttp } from '../../../src/shared/rotinas-http.js';

const nome = 'FINANCEIRO_DIARIO';

after(async () => {
    if (env.NODE_ENV === 'test' && process.env.AMBIENTE_BANCO === 'teste') {
        await db('rotinas_http_execucoes').where({ nome }).del();
    }
    await db.destroy();
});

test('lease persistente rejeita chamada simultânea e libera após conclusão ou falha', async () => {
    assert.equal(env.NODE_ENV, 'test');
    assert.equal(process.env.AMBIENTE_BANCO, 'teste');
    await db('rotinas_http_execucoes').where({ nome }).del();
    let liberar!: (resultado: { status: string }) => void;
    const primeira = iniciarRotinaHttp(nome, () => new Promise((resolve) => { liberar = resolve; }));
    const respostas = await Promise.all([primeira, iniciarRotinaHttp(nome, async () => ({ status: 'INDEVIDA' }))]);
    assert.deepEqual(respostas.map((r) => r.status).sort(), ['ACEITA', 'EM_EXECUCAO']);
    const id = respostas.find((r) => r.status === 'ACEITA')?.execucao_id;
    assert.ok(id);
    assert.equal((await consultarRotinaHttp(nome, id))?.status, 'EM_EXECUCAO');
    assert.equal(await consultarRotinaHttp('WHATSAPP_BAILEYS', id), null);
    const emExecucao = await db('rotinas_http_execucoes').where({ nome }).first();
    assert.ok(emExecucao.lease_id);
    liberar({ status: 'CONCLUIDA' });
    for (let i = 0; i < 30; i++) {
        const row = await db('rotinas_http_execucoes').where({ nome }).first();
        if (row.lease_id === null) {
            assert.equal(row.ultimo_status, 'CONCLUIDA');
            break;
        }
        if (i === 29) assert.fail('lease não foi liberado');
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal((await consultarRotinaHttp(nome, id))?.status, 'CONCLUIDA');
    const falha = await iniciarRotinaHttp(nome, async () => { throw new Error('fixture'); });
    assert.equal(falha.status, 'ACEITA');
    assert.ok(falha.execucao_id);
    assert.equal(await consultarRotinaHttp(nome, id), null);
    for (let i = 0; i < 30; i++) {
        const row = await db('rotinas_http_execucoes').where({ nome }).first();
        if (row.lease_id === null) {
            assert.equal(row.ultimo_status, 'FALHOU');
            assert.equal((await consultarRotinaHttp(nome, falha.execucao_id!))?.status, 'FALHOU');
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('lease não foi liberado após falha');
});
