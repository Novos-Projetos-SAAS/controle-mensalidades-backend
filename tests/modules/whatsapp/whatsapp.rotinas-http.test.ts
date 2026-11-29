import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import db from '../../../src/database/connection.js';
import { env } from '../../../src/configuration/env.js';
import { iniciarRotinaHttp } from '../../../src/shared/rotinas-http.js';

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
    assert.deepEqual(await iniciarRotinaHttp(nome, async () => { throw new Error('fixture'); }), { status: 'ACEITA' });
    for (let i = 0; i < 30; i++) {
        const row = await db('rotinas_http_execucoes').where({ nome }).first();
        if (row.lease_id === null) {
            assert.equal(row.ultimo_status, 'FALHOU');
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('lease não foi liberado após falha');
});
