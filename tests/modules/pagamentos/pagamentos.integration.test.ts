import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, type TestContext } from 'node:test';

import connection from '../../../src/database/connection.js';
import app from '../../../src/app.js';
import request from 'supertest';
import { PagamentosService } from '../../../src/modules/pagamentos/pagamentos.service.js';
import { cifrarSegredo, criarChaveiroPagamento, decifrarSegredo } from '../../../src/modules/pagamentos/credenciais.js';
import { rotacionarCredenciaisInfinitePay } from '../../../src/modules/pagamentos/credenciais.rotacao.js';
import { MonitorInfinitePay } from '../../../src/modules/pagamentos/pagamentos.monitor.js';
import { executarEscopoBaileys, obterSnapshotBaileys } from '../../../src/modules/whatsapp/whatsapp.baileys.rotina.js';
import { registrarRecebimentoTransacional } from '../../../src/modules/financeiro/financeiro.service.js';

const key = Buffer.alloc(32, 7).toString('base64');
const clock = new Date('2026-11-25T12:00:00Z');
after(async () => connection.destroy());

async function fixture(t: TestContext, vencimento = '2026-11-27', relogioBanco = false, diasAdicionaisCheckout: 0 | 3 = 0) {
    assert.equal(process.env.AMBIENTE_BANCO, 'teste');
    const org = randomUUID(),
        area = randomUUID(),
        cliente = randomUUID(),
        plano = randomUUID(),
        assinatura = randomUUID(),
        conta = randomUUID(),
        mensalidade = randomUUID();
    await connection('organizacoes').insert({ id: org, nome: 'Pagamento teste' });
    await connection('areas_negocio').insert({
        id: area,
        organizacao_id: org,
        nome: 'Área teste',
        codigo: 'teste',
    });
    await connection('clientes').insert({
        id: cliente,
        organizacao_id: org,
        nome: 'Cliente Checkout Teste',
    });
    await connection('planos_comerciais').insert({
        id: plano,
        organizacao_id: org,
        area_negocio_id: area,
        nome: 'Plano teste',
        valor_base: '100.00',
    });
    await connection('assinaturas').insert({
        id: assinatura,
        organizacao_id: org,
        area_negocio_id: area,
        cliente_id: cliente,
        plano_comercial_id: plano,
        valor_contratado: '100.00',
        dia_vencimento: 27,
        inicio_em: '2026-01-01',
    });
    await connection('contas_receber').insert({
        id: conta,
        organizacao_id: org,
        area_negocio_id: area,
        cliente_id: cliente,
        origem_tipo: 'MENSALIDADE',
        origem_id: mensalidade,
        descricao: 'Descrição clínica privada',
        valor_original: '100.00',
        valor_final: '100.00',
        vencimento_em: vencimento,
    });
    await connection('mensalidades').insert({
        id: mensalidade,
        organizacao_id: org,
        area_negocio_id: area,
        assinatura_id: assinatura,
        conta_receber_id: conta,
        competencia: '2026-11-01',
        valor_base: '100.00',
        valor_final: '100.00',
        vencimento_em: vencimento,
    });
    const context = { organizacaoId: org, areaNegocioId: area, usuarioId: null };
    let creates = 0,
        checks = 0;
    let payload: Record<string, unknown> = {};
    let evidence: unknown = {
        success: true,
        paid: true,
        amount: 10000,
        paid_amount: 10100,
        capture_method: 'pix',
        installments: 1,
    };
    let failCreate = false;
    let failCheck = false;
    let beforeCheck: (() => Promise<void>) | undefined;
    const checkKeys: string[] = [];
    const service = new PagamentosService({
        db: connection,
        key: () => key,
        diasAdicionaisCheckout,
        ...(relogioBanco ? {} : { now: () => clock }),
        origens: () => new Set(['https://plataforma.example']),
        ambiente: () => 'test',
        provider: {
            async createLink(_apiKey: string, input: Record<string, unknown>) {
                creates++;
                payload = input;
                if (failCreate) throw new Error('timeout');
                return { url: 'https://buy.infinitepay.io/teste' };
            },
            async checkPayment(apiKey: string) {
                checks++;
                checkKeys.push(apiKey);
                await beforeCheck?.();
                if (failCheck) throw new Error('timeout');
                return evidence;
            },
        },
    });
    await service.atualizarConfiguracao(
        context,
        {
            ativo: true,
            geracao_automatica: false,
            dias_antecedencia: 2,
            handle: 'lojista',
            api_key: 'inchk_test_only',
        },
        'https://plataforma.example',
    );
    t.after(async () => {
        await connection('mensagens').where('organizacao_id', org).del();
        await connection('tarefas_mensagem').where('organizacao_id', org).del();
        await connection('whatsapp_baileys_sessoes').where('organizacao_id', org).del();
        await connection('clientes_areas').where('cliente_id', cliente).del();
        await connection('eventos_webhook').where('organizacao_id', org).del();
        await connection('transacoes_pagamento').where('organizacao_id', org).del();
        await connection('pagamentos').where('organizacao_id', org).del();
        await connection('cobrancas_pagamento').where('organizacao_id', org).del();
        await connection('integracoes_pagamento').where('organizacao_id', org).del();
        await connection('historico_mensalidades').where('mensalidade_id', mensalidade).del();
        await connection('registros_auditoria').where('organizacao_id', org).del();
        await connection('mensalidades').where('id', mensalidade).del();
        await connection('contas_receber').where('id', conta).del();
        await connection('assinaturas').where('id', assinatura).del();
        await connection('planos_comerciais').where('id', plano).del();
        await connection('clientes').where('id', cliente).del();
        await connection('areas_negocio').where('id', area).del();
        await connection('organizacoes').where('id', org).del();
    });
    return {
        org,
        area,
        cliente,
        conta,
        mensalidade,
        context,
        service,
        get creates() {
            return creates;
        },
        get checks() {
            return checks;
        },
        get payload() {
            return payload;
        },
        checkKeys,
        beforeCheck: (hook: () => Promise<void>) => {
            beforeCheck = hook;
        },
        evidence: (value: unknown) => {
            evidence = value;
        },
        failCreate: () => {
            failCreate = true;
        },
        failCheck: (value: boolean) => {
            failCheck = value;
        },
    };
}

function tokenOf(charge: { url_plataforma: string | null }) {
    assert.equal(typeof charge.url_plataforma, 'string');
    assert.ok(charge.url_plataforma);
    return charge.url_plataforma.split('/').at(-1)!;
}

async function receberManual(
    f: Awaited<ReturnType<typeof fixture>>,
    chave: string,
    valor = '100.00',
) {
    return connection.transaction((trx) =>
        registrarRecebimentoTransacional(trx, f.context, f.mensalidade, chave, {
            valor,
            forma_pagamento: 'DINHEIRO',
            pago_em: clock.toISOString(),
        }),
    );
}
async function identifiers(charge: { id: string }, transaction = randomUUID()) {
    const row = await connection('cobrancas_pagamento').where('id', charge.id).first();
    return {
        order_nsu: String(row.identificador_externo),
        transaction_nsu: transaction,
        slug: 'invoice-test',
    };
}

test('configuração cifra credencial, recusa origem forjada e aceita apenas 1 ou 2 dias', async (t) => {
    const f = await fixture(t);
    const config = await f.service.lerConfiguracao(f.context);
    assert.equal(config.has_api_key, true);
    assert.equal(JSON.stringify(config).includes('inchk_'), false);
    const stored = await connection('integracoes_pagamento').where('organizacao_id', f.org).first();
    assert.equal(stored.configuracao_criptografada.includes('inchk_'), false);
    await assert.rejects(
        f.service.atualizarConfiguracao(
            f.context,
            { dias_antecedencia: 3 },
            'https://plataforma.example',
        ),
    );
    await assert.rejects(
        f.service.atualizarConfiguracao(f.context, { ativo: true }, 'https://evil.example'),
    );
});

test('geração concorrente cria um único checkout e usa URLs fixas da plataforma sem dados clínicos', async (t) => {
    const f = await fixture(t);
    const charges = await Promise.all(
        Array.from({ length: 4 }, () => f.service.gerarCobranca(f.context, f.mensalidade)),
    );
    assert.equal(new Set(charges.map((c) => c.id)).size, 1);
    assert.equal(f.creates, 1);
    const charge = await f.service.consultarCobranca(f.context, f.mensalidade);
    assert.equal(charge!.status, 'AGUARDANDO_PAGAMENTO');
    assert.equal(charge!.valor, '100.00');
    assert.equal(new URL(String(f.payload.redirect_url)).pathname, '/pagamento/retorno');
    assert.equal(new URL(String(f.payload.redirect_url)).origin, 'https://plataforma.example');
    assert.equal(
        (f.payload.webhook as { url: string }).url,
        'https://plataforma.example/api/v1/pagamentos/webhook/infinitepay',
    );
    assert.equal(JSON.stringify(f.payload).includes('clínica'), false);
    assert.deepEqual(f.payload.customer, { name: 'Cliente Checkout Teste' });
    assert.equal(JSON.stringify(f.payload).includes('cpf'), false);
    assert.equal(await connection('pagamentos').where('organizacao_id', f.org).first(), undefined);
});

test('token público é opaco, não revela identidade e não permite outra organização/área', async (t) => {
    const f = await fixture(t);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    const token = tokenOf(charge);
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    const publicCharge = await f.service.consultarPublica(token);
    assert.deepEqual(Object.keys(publicCharge).sort(), [
        'checkout_url',
        'expira_em',
        'provedor',
        'status',
        'valor',
        'vencimento_em',
    ]);
    await assert.rejects(f.service.consultarPublica(randomUUID()));
    await assert.rejects(
        f.service.consultarCobranca({ ...f.context, organizacaoId: randomUUID() }, f.mensalidade),
    );
    await assert.rejects(
        f.service.consultarCobranca({ ...f.context, areaNegocioId: randomUUID() }, f.mensalidade),
    );
    const stored = await connection('cobrancas_pagamento').where('id', charge.id).first();
    assert.equal(JSON.stringify(stored).includes(token), false);
});

test('webhook e retorno concorrentes baixam uma vez com auditoria e taxa separada', async (t) => {
    const f = await fixture(t);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    const ids = await identifiers(charge);
    await Promise.all([
        f.service.confirmarPublica(tokenOf(charge), ids),
        f.service.receberSinal(ids, 'WEBHOOK').then(() => f.service.processarEventos()),
    ]);
    await f.service.processarEventos();
    const payments = await connection('pagamentos').where('organizacao_id', f.org);
    assert.equal(payments.length, 1);
    assert.equal(payments[0].valor, '100.00');
    assert.equal(payments[0].origem, 'INFINITEPAY');
    assert.equal(payments[0].registrado_por_usuario_id, null);
    assert.equal((await connection('contas_receber').where('id', f.conta).first()).status, 'PAGO');
    assert.equal(
        (await connection('transacoes_pagamento').where('organizacao_id', f.org)).length,
        1,
    );
    assert.equal(
        (await connection('historico_mensalidades').where('mensalidade_id', f.mensalidade)).length,
        1,
    );
    assert.equal(
        (
            await connection('registros_auditoria').where({
                organizacao_id: f.org,
                acao: 'FINANCEIRO.RECEBIMENTO_REGISTRADO',
            })
        ).length,
        1,
    );
    assert.equal((await f.service.consultarPublica(tokenOf(charge))).checkout_url, null);
});

test('retorno falso ou pertencente a outra cobrança não recebe baixa', async (t) => {
    const f = await fixture(t);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    const ids = await identifiers(charge);
    f.evidence({ success: true, paid: false });
    await f.service.confirmarPublica(tokenOf(charge), ids);
    assert.equal((await connection('pagamentos').where('organizacao_id', f.org)).length, 0);
    await assert.rejects(
        f.service.confirmarPublica(tokenOf(charge), { ...ids, order_nsu: 'another-charge' }),
    );
});

test('pagamento após baixa manual fica em revisão sem somar novamente', async (t) => {
    const f = await fixture(t);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    await receberManual(f, 'manual-before-webhook');
    await f.service.receberSinal(await identifiers(charge), 'WEBHOOK');
    await f.service.processarEventos();
    assert.equal((await f.service.consultarPublica(tokenOf(charge))).status, 'QUITADO');
    assert.equal((await connection('pagamentos').where('organizacao_id', f.org)).length, 1);
    assert.equal(
        (await connection('pagamentos').where('organizacao_id', f.org).first()).origem,
        'MANUAL',
    );
    assert.equal(
        (await connection('transacoes_pagamento').where('organizacao_id', f.org).first()).status,
        'REVISAO',
    );
    assert.equal(
        (await connection('historico_mensalidades').where('mensalidade_id', f.mensalidade)).length,
        1,
    );
    const event = await connection('eventos_webhook').where('organizacao_id', f.org).first();
    assert.equal(event.status, 'CONCLUIDO');
    assert.ok(event.resultado);
});

test('agendamento gera na janela de 2 dias, recupera execução perdida e não gera vencidas', async (t) => {
    const f = await fixture(t);
    await f.service.atualizarConfiguracao(
        f.context,
        { geracao_automatica: true, dias_antecedencia: 1 },
        'https://plataforma.example',
    );
    await f.service.executarCiclo();
    assert.equal(f.creates, 0);
    await f.service.atualizarConfiguracao(
        f.context,
        { dias_antecedencia: 2 },
        'https://plataforma.example',
    );
    await Promise.all([f.service.executarCiclo(), f.service.executarCiclo()]);
    assert.equal(f.creates, 1);
    await f.service.executarCiclo();
    assert.equal(f.creates, 1);
});

test('timeout de criação não repete POST links e mantém cobrança incerta', async (t) => {
    const f = await fixture(t);
    f.failCreate();
    const first = await f.service.gerarCobranca(f.context, f.mensalidade);
    const again = await f.service.gerarCobranca(f.context, f.mensalidade);
    await f.service.executarCiclo();
    assert.equal(first.id, again.id);
    assert.equal(again.status, 'CRIACAO_INCERTA');
    assert.equal(f.creates, 1);
});

test('desativar ou trocar a credencial preserva verificação da cobrança existente', async (t) => {
    const f = await fixture(t);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    await f.service.atualizarConfiguracao(
        f.context,
        { ativo: false, api_key: 'inchk_another_key' },
        'https://plataforma.example',
    );
    await f.service.confirmarPublica(tokenOf(charge), await identifiers(charge));
    assert.equal(f.checkKeys[0], 'inchk_test_only');
    assert.equal((await f.service.consultarPublica(tokenOf(charge))).status, 'PAGO_VERIFICADO');
});

test('pagamento oficial com valor divergente bloqueia o checkout e fica para revisão', async (t) => {
    const f = await fixture(t);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    f.evidence({
        success: true,
        paid: true,
        amount: 9000,
        paid_amount: 9000,
        capture_method: 'pix',
        installments: 1,
    });
    const result = await f.service.confirmarPublica(tokenOf(charge), await identifiers(charge));
    assert.equal(result.status, 'PAGO_EM_REVISAO');
    assert.equal(result.checkout_url, null);
    assert.equal((await connection('pagamentos').where('organizacao_id', f.org)).length, 0);
    const event = await connection('eventos_webhook').where('organizacao_id', f.org).first();
    assert.equal(event.status, 'REVISAO');
    assert.equal(event.resultado.amount, 9000);
});

test('desativar pausa criação persistida e reativar recupera sem perder a cobrança', async (t) => {
    const f = await fixture(t);
    const id = randomUUID();
    await connection('cobrancas_pagamento').insert({
        id,
        organizacao_id: f.org,
        conta_receber_id: f.conta,
        provedor: 'INFINITEPAY',
        identificador_externo: `mensalidades-${id}`,
        tipo: 'CHECKOUT',
        status: 'AGUARDANDO_CRIACAO',
        valor: '100.00',
        expira_em: '2026-11-28T02:59:59Z',
        handle_snapshot: 'lojista',
        credencial_snapshot: cifrarSegredo('inchk_test_only', key, `infinitepay:${f.org}:lojista`),
        token_criptografado: cifrarSegredo('x'.repeat(43), key, `cobranca:${f.org}:${id}`),
        token_hash: randomUUID(),
        payload_checkout: {
            redirect_url: 'https://plataforma.example/pagamento/retorno',
            items: [{ price: 10000, quantity: 1, description: 'Mensalidade' }],
        },
    });
    await f.service.atualizarConfiguracao(
        f.context,
        { ativo: false },
        'https://plataforma.example',
    );
    await f.service.executarCiclo();
    assert.equal(f.creates, 0);
    await f.service.atualizarConfiguracao(f.context, { ativo: true }, 'https://plataforma.example');
    await f.service.executarCiclo();
    assert.equal(f.creates, 1);
    assert.equal((await f.service.consultarCobranca(f.context, f.mensalidade))!.id, id);
});

test('lease vencido de evento é recuperado e outra transação paga não duplica a baixa', async (t) => {
    const f = await fixture(t);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    const ids = await identifiers(charge);
    const event = await f.service.receberSinal(ids, 'WEBHOOK');
    await connection('eventos_webhook').where('id', event.id).update({
        status: 'PROCESSANDO',
        lease_ate: '2026-11-25T11:59:00Z',
        lease_token: randomUUID(),
    });
    await f.service.processarEventos();
    await f.service.confirmarPublica(tokenOf(charge), await identifiers(charge));
    assert.equal((await connection('pagamentos').where('organizacao_id', f.org)).length, 1);
    const transactions = await connection('transacoes_pagamento').where('organizacao_id', f.org);
    assert.deepEqual(transactions.map((row) => row.status).sort(), ['APLICADO', 'REVISAO']);
});

test('webhook de estorno sem assinatura não reverte nem confirma pagamento', async (t) => {
    const f = await fixture(t);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    const ids = await identifiers(charge);
    await f.service.receberSinal({ ...ids, event_type: 'refunded' }, 'WEBHOOK');
    await f.service.processarEventos();
    assert.equal(f.checks, 0);
    assert.equal(
        (await f.service.consultarPublica(tokenOf(charge))).status,
        'AGUARDANDO_PAGAMENTO',
    );
    await assert.rejects(
        f.service.confirmarPublica(tokenOf(charge), { ...ids, event_type: 'refunded' }),
    );
});

test('nova entrega legítima recupera evento esgotado após indisponibilidade', async (t) => {
    const f = await fixture(t);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    const ids = await identifiers(charge);
    const event = await f.service.receberSinal(ids, 'WEBHOOK');
    await connection('eventos_webhook')
        .where('id', event.id)
        .update({ status: 'FALHOU', tentativas: 8, disponivel_em: '2026-11-25T11:59:00Z' });
    await f.service.receberSinal(ids, 'WEBHOOK');
    await f.service.processarEventos();
    assert.equal((await f.service.consultarPublica(tokenOf(charge))).status, 'PAGO_VERIFICADO');
});

test('configuração pode ser salva desligada sem InfiniteTag nem credencial', async (t) => {
    const f = await fixture(t);
    const saved = await f.service.atualizarConfiguracao(
        f.context,
        { ativo: false, handle: null },
        'https://plataforma.example',
    );
    assert.equal(saved.ativo, false);
    assert.equal(saved.handle, null);
    assert.equal(saved.has_api_key, false);
});

test('débitos abaixo do mínimo não bloqueiam a fila de geração automática', async (t) => {
    for (let i = 0; i < 10; i++) {
        const small = await fixture(t, '2026-11-25');
        await connection('mensalidades')
            .where('id', small.mensalidade)
            .update({ valor_final: '0.50' });
        await connection('contas_receber').where('id', small.conta).update({ valor_final: '0.50' });
        await small.service.atualizarConfiguracao(
            small.context,
            { geracao_automatica: true },
            'https://plataforma.example',
        );
    }
    const f = await fixture(t);
    await f.service.atualizarConfiguracao(
        f.context,
        { geracao_automatica: true },
        'https://plataforma.example',
    );
    await f.service.executarCiclo();
    assert.equal(f.creates, 1);
    assert.equal(
        (await f.service.consultarCobranca(f.context, f.mensalidade))!.status,
        'AGUARDANDO_PAGAMENTO',
    );
});

test('limite de consultas públicas não bloqueia entrega do webhook no mesmo proxy', async (t) => {
    const f = await fixture(t);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    let lastStatus = 0;
    for (let i = 0; i < 301; i++)
        lastStatus = (await request(app).get(`/api/v1/pagamentos/publico/${'A'.repeat(43)}`))
            .status;
    assert.equal(lastStatus, 429);
    const hook = await request(app)
        .post('/api/v1/pagamentos/webhook/infinitepay')
        .send(await identifiers(charge));
    assert.equal(hook.status, 200);
    assert.equal(hook.headers['referrer-policy'], 'no-referrer');
    assert.match(String(hook.headers['cache-control']), /no-store/);
    const unauthenticated = await request(app).get('/api/v1/financeiro/infinitepay/configuracao');
    assert.equal(unauthenticated.status, 401);
});

test('confirmação tardia de cobrança expirada quita dívida válida; conta cancelada exige revisão', async (t) => {
    const f = await fixture(t);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    await connection('cobrancas_pagamento')
        .where('id', charge.id)
        .update({ status: 'EXPIRADO', expira_em: '2026-11-25T11:00:00Z' });
    const late = await f.service.confirmarPublica(tokenOf(charge), await identifiers(charge));
    assert.equal(late.status, 'PAGO_VERIFICADO');
    const canceled = await fixture(t);
    const canceledCharge = await canceled.service.gerarCobranca(
        canceled.context,
        canceled.mensalidade,
    );
    await connection('contas_receber')
        .where('id', canceled.conta)
        .update({ status: 'CANCELADO', cancelado_em: clock });
    await canceled.service.confirmarPublica(
        tokenOf(canceledCharge),
        await identifiers(canceledCharge),
    );
    assert.equal((await connection('pagamentos').where('organizacao_id', canceled.org)).length, 0);
    assert.equal(
        (await connection('transacoes_pagamento').where('organizacao_id', canceled.org).first())
            .status,
        'REVISAO',
    );
});

test('reinício com criação em andamento registra incerteza sem reenviar links', async (t) => {
    const f = await fixture(t);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    await connection('cobrancas_pagamento').where('id', charge.id).update({
        status: 'CRIANDO',
        checkout_url: null,
        criacao_iniciada_em: '2026-11-25T11:58:00Z',
    });
    await f.service.executarCiclo();
    assert.equal(f.creates, 1);
    assert.equal(
        (await f.service.consultarCobranca(f.context, f.mensalidade))!.status,
        'CRIACAO_INCERTA',
    );
});

test('checkout envia contatos do cliente normalizados sem persistir cópia de dados pessoais', async (t) => {
    const f = await fixture(t);
    await connection('clientes').where('id', f.cliente).update({
        nome: '  Maria  Teste ',
        email: ' CLIENTE@EXAMPLE.COM ',
        telefone: '(11) 99999-9999',
        observacao: 'Informação clínica privada',
    });
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    assert.deepEqual(f.payload.customer, {
        name: 'Maria Teste',
        email: 'cliente@example.com',
        phone_number: '+5511999999999',
    });
    assert.deepEqual(f.payload.items, [
        { quantity: 1, price: 10000, description: 'Mensalidade 2026-11' },
    ]);
    assert.equal(JSON.stringify(f.payload).includes('inchk_'), false);
    assert.equal(JSON.stringify(f.payload).includes('clínica'), false);
    assert.equal(JSON.stringify(f.payload).includes('cpf'), false);
    const stored = await connection('cobrancas_pagamento').where('id', charge.id).first();
    assert.equal(Object.hasOwn(stored.payload_checkout, 'customer'), false);
    const publicData = await f.service.consultarPublica(tokenOf(charge));
    assert.equal(JSON.stringify(publicData).includes('cliente@example.com'), false);
});

test('checkout aceita contatos opcionais ausentes ou inválidos sem inventar preenchimento', async (t) => {
    for (const input of [
        { email: null, telefone: null },
        { email: 'inválido', telefone: '99999999' },
    ]) {
        const f = await fixture(t);
        await connection('clientes')
            .where('id', f.cliente)
            .update({ nome: 'Cliente Teste', ...input });
        await f.service.gerarCobranca(f.context, f.mensalidade);
        assert.deepEqual(f.payload.customer, { name: 'Cliente Teste' });
    }
});

test('checkout sem dados válidos omite customer e mantém confirmação financeira', async (t) => {
    const f = await fixture(t);
    await connection('clientes')
        .where('id', f.cliente)
        .update({ nome: '', email: null, telefone: null });
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    assert.equal(Object.hasOwn(f.payload, 'customer'), false);
    const result = await f.service.confirmarPublica(tokenOf(charge), await identifiers(charge));
    assert.equal(result.status, 'PAGO_VERIFICADO');
});

test('vínculo inconsistente com cliente de outro tenant nunca compartilha seus dados', async (t) => {
    const f = await fixture(t),
        other = await fixture(t);
    await connection('clientes')
        .where('id', other.cliente)
        .update({ nome: 'Outro Tenant', email: 'outro@example.com', telefone: '11988887777' });
    await connection('contas_receber').where('id', f.conta).update({ cliente_id: other.cliente });
    await f.service.gerarCobranca(f.context, f.mensalidade);
    assert.equal(Object.hasOwn(f.payload, 'customer'), false);
    assert.equal(JSON.stringify(f.payload).includes('Outro Tenant'), false);
    assert.equal(JSON.stringify(f.payload).includes('outro@example.com'), false);
});

test('tenant diferente não gera cobrança nem consulta dados de cliente alheio', async (t) => {
    const f = await fixture(t),
        other = await fixture(t);
    await assert.rejects(f.service.gerarCobranca(other.context, f.mensalidade));
    assert.equal(f.creates, 0);
    assert.deepEqual(f.payload, {});
});

test('alterar contato após gerar checkout não recria link nem muda a cobrança idempotente', async (t) => {
    const f = await fixture(t);
    await connection('clientes')
        .where('id', f.cliente)
        .update({ nome: 'Nome Original', email: 'original@example.com' });
    const first = await f.service.gerarCobranca(f.context, f.mensalidade);
    await connection('clientes')
        .where('id', f.cliente)
        .update({ nome: 'Nome Atualizado', email: 'atualizado@example.com' });
    const repeated = await f.service.gerarCobranca(f.context, f.mensalidade);
    assert.equal(first.id, repeated.id);
    assert.equal(f.creates, 1);
    assert.deepEqual(f.payload.customer, { name: 'Nome Original', email: 'original@example.com' });
    assert.equal(repeated.valor, '100.00');
});

test('baixa manual integral encerra as consultas pública e administrativa sem consultar o provedor', async (t) => {
    const f = await fixture(t);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    const token = tokenOf(charge);
    const ids = await identifiers(charge);
    await receberManual(f, 'manual-full');
    const checks = f.checks;
    for (const view of [
        await f.service.consultarPublica(token),
        await f.service.consultarCobranca(f.context, f.mensalidade),
        await f.service.confirmarPublica(token, ids),
        await f.service.conciliar(f.context, charge.id, ids),
    ]) {
        assert.equal(view?.status, 'QUITADO');
        assert.equal(view?.checkout_url, null);
    }
    assert.equal(
        (await f.service.consultarCobranca(f.context, f.mensalidade))?.url_plataforma,
        null,
    );
    assert.equal(f.checks, checks);
    assert.equal(
        (await connection('transacoes_pagamento').where('organizacao_id', f.org)).length,
        0,
    );
    assert.equal((await connection('pagamentos').where('organizacao_id', f.org)).length, 1);
});

test('baixa manual parcial bloqueia o link antigo e mantém o saldo restante', async (t) => {
    const f = await fixture(t);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    const token = tokenOf(charge);
    await receberManual(f, 'manual-partial', '20.00');
    const view = await f.service.consultarPublica(token);
    assert.equal(view.status, 'SALDO_ATUALIZADO');
    assert.equal(view.checkout_url, null);
    const admin = await f.service.consultarCobranca(f.context, f.mensalidade);
    assert.equal(admin?.status, 'SALDO_ATUALIZADO');
    assert.equal(admin?.url_plataforma, null);
    const account = await connection('contas_receber').where('id', f.conta).first();
    assert.equal(account.status, 'PENDENTE');
    const payments = await connection('pagamentos').where('organizacao_id', f.org);
    assert.equal(payments.length, 1);
    assert.equal(payments[0].valor, '20.00');
});

test('webhook liquidado antes do recebimento manual rejeita nova baixa com 409', async (t) => {
    const f = await fixture(t);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    await f.service.receberSinal(await identifiers(charge), 'WEBHOOK');
    await f.service.processarEventos();
    await assert.rejects(receberManual(f, 'manual-after-provider'), { statusCode: 409 });
    const payments = await connection('pagamentos').where('organizacao_id', f.org);
    assert.equal(payments.length, 1);
    assert.equal(payments[0].origem, 'INFINITEPAY');
    assert.equal(
        (await connection('historico_mensalidades').where('mensalidade_id', f.mensalidade)).length,
        1,
    );
});

test('recebimento manual concorrente com webhook mantém um único recebimento', async (t) => {
    const f = await fixture(t);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    const ids = await identifiers(charge);
    await Promise.all([
        receberManual(f, 'manual-provider-race').catch((error: unknown) => {
            assert.equal((error as { statusCode?: number }).statusCode, 409);
        }),
        f.service.receberSinal(ids, 'WEBHOOK').then(() => f.service.processarEventos()),
    ]);
    const payments = await connection('pagamentos').where('organizacao_id', f.org);
    assert.equal(payments.length, 1);
    assert.equal(payments[0].valor, '100.00');
    assert.equal((await connection('contas_receber').where('id', f.conta).first()).status, 'PAGO');
    assert.equal(
        (await connection('historico_mensalidades').where('mensalidade_id', f.mensalidade)).length,
        1,
    );
});

test('intenção persistida e quitada manualmente não envia novo POST ao criar checkout', async (t) => {
    const f = await fixture(t);
    const create = t.mock.method(f.service, 'criarCheckout', async () => {});
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    create.mock.restore();
    assert.equal(f.creates, 0);
    await receberManual(f, 'manual-pending-intent');
    await f.service.criarCheckout(charge.id);
    assert.equal(f.creates, 0);
    assert.equal((await f.service.consultarCobranca(f.context, f.mensalidade))?.status, 'QUITADO');
});

test('worker com lease substituído durante a consulta externa não produz efeito financeiro', async (t) => {
    const f = await fixture(t);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    const event = await f.service.receberSinal(await identifiers(charge), 'WEBHOOK');
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const lookupStarted = new Promise<void>((resolve) => {
        started = resolve;
    });
    f.beforeCheck(async () => {
        started();
        await gate;
    });
    const processing = f.service.processarEventos();
    await Promise.race([
        lookupStarted,
        processing.then(() => {
            throw new Error('Consulta externa não iniciada.');
        }),
    ]);
    const newLease = randomUUID();
    try {
        await connection('eventos_webhook')
            .where('id', event.id)
            .update({
                lease_token: newLease,
                lease_ate: new Date(clock.getTime() + 60000),
            });
    } finally {
        release();
    }
    await processing;
    assert.equal((await connection('pagamentos').where('organizacao_id', f.org)).length, 0);
    assert.equal(
        (await connection('transacoes_pagamento').where('organizacao_id', f.org)).length,
        0,
    );
    assert.equal(
        (await connection('historico_mensalidades').where('mensalidade_id', f.mensalidade)).length,
        0,
    );
    assert.equal(
        (await connection('contas_receber').where('id', f.conta).first()).status,
        'PENDENTE',
    );
    const retained = await connection('eventos_webhook').where('id', event.id).first();
    assert.equal(retained.status, 'PROCESSANDO');
    assert.equal(retained.lease_token, newLease);
});


test('fila real utiliza o relógio PostgreSQL para disponibilidade, retry e lease', async (t) => {
    const { rows } = await connection.raw(
        "SELECT clock_timestamp() AS agora, to_char(current_date + 7, 'YYYY-MM-DD') AS vencimento",
    );
    const f = await fixture(t, rows[0].vencimento, true);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    const event = await f.service.receberSinal(await identifiers(charge), 'WEBHOOK');
    const query = () => connection('eventos_webhook').where('id', event.id);
    const first = await query().first();
    assert.ok(new Date(first.disponivel_em) >= new Date(rows[0].agora));

    await query().update({ disponivel_em: connection.raw("clock_timestamp() + interval '1 minute'") });
    await f.service.processarEventos();
    assert.equal((await query().first()).tentativas, 0);

    await query().update({ disponivel_em: connection.raw("clock_timestamp() - interval '1 second'") });
    f.failCheck(true);
    await f.service.processarEventos();
    const failed = await query().first();
    assert.equal(failed.status, 'PENDENTE');
    assert.equal(failed.tentativas, 1);
    const { rows: afterFailure } = await connection.raw('SELECT clock_timestamp() AS agora');
    assert.ok(new Date(failed.disponivel_em) > new Date(afterFailure[0].agora));
    assert.equal(failed.lease_token, null);

    await query().update({
        status: 'PROCESSANDO',
        lease_ate: connection.raw("clock_timestamp() - interval '1 second'"),
        lease_token: randomUUID(),
    });
    f.failCheck(false);
    await f.service.processarEventos();
    const done = await query().first();
    assert.equal(done.status, 'CONCLUIDO');
    assert.equal(done.tentativas, 2);
    assert.equal((await connection('pagamentos').where('organizacao_id', f.org)).length, 1);
});


test('rotação preserva snapshots e tokens, bloqueia dados ilegíveis e é idempotente', async (t) => {
    const f = await fixture(t);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    const token = tokenOf(charge);
    const rows = () => connection('cobrancas_pagamento').where('id', charge.id);
    const before = await rows().first();
    const nova = Buffer.alloc(32, 19).toString('base64');
    const ring = criarChaveiroPagamento(nova, key, true);

    const preview = await rotacionarCredenciaisInfinitePay(connection, f.org, ring, false);
    assert.equal(preview.pendentes, 3);
    assert.equal(preview.alterados, 0);
    assert.equal((await rows().first()).token_criptografado, before.token_criptografado);

    await rows().update({ token_criptografado: 'ilegivel' });
    const blocked = await rotacionarCredenciaisInfinitePay(connection, f.org, ring, true);
    assert.equal(blocked.ilegiveis, 1);
    assert.equal(blocked.alterados, 0);
    assert.equal((await rows().first()).credencial_snapshot, before.credencial_snapshot);
    await rows().update({ token_criptografado: before.token_criptografado });

    const applied = await rotacionarCredenciaisInfinitePay(connection, f.org, ring, true);
    assert.equal(applied.alterados, 3);
    const after = await rows().first();
    assert.equal(after.token_hash, before.token_hash);
    assert.equal(after.checkout_url, before.checkout_url);
    assert.equal(after.status, before.status);
    assert.equal(decifrarSegredo(after.token_criptografado, nova, `cobranca:${f.org}:${charge.id}`), token);
    assert.equal(decifrarSegredo(after.credencial_snapshot, nova, `infinitepay:${f.org}:lojista`), 'inchk_test_only');
    const repeated = await rotacionarCredenciaisInfinitePay(connection, f.org, ring, true);
    assert.equal(repeated.alterados, 0);
    assert.equal(repeated.atuais, 3);
});


test('monitor administrativo limita escopo, audita reprocessamento e não duplica baixa', async (t) => {
    const f = await fixture(t);
    const other = await fixture(t);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    const event = await f.service.receberSinal(await identifiers(charge), 'WEBHOOK');
    const monitor = new MonitorInfinitePay(connection);
    const events = () => connection('eventos_webhook').where('id', event.id);
    await events().update({ status: 'FALHOU', tentativas: 8, erro: 'INFINITEPAY_CREDENCIAL_INVALIDA', disponivel_em: connection.raw("clock_timestamp() - interval '1 minute'") });
    const own = await monitor.listar(f.context, 'PENDENCIAS', 1);
    assert.equal(own.items.length, 1);
    assert.equal(own.items[0].id, event.id);
    assert.equal(own.items[0].pode_reprocessar, true);
    assert.equal('payload' in own.items[0], false);
    assert.equal('lease_token' in own.items[0], false);
    assert.equal((await monitor.listar(other.context, 'TODOS', 1)).items.length, 0);
    const wrongArea = { ...f.context, areaNegocioId: other.area };
    assert.equal((await monitor.listar(wrongArea, 'TODOS', 1)).items.length, 0);
    await assert.rejects(monitor.reprocessar(other.context, event.id), /Evento não encontrado/);
    await assert.rejects(monitor.reprocessar(wrongArea, event.id), /Evento não encontrado/);
    await events().update({ lease_token: randomUUID(), lease_ate: connection.raw("clock_timestamp() + interval '1 minute'") });
    await assert.rejects(monitor.reprocessar(f.context, event.id), /não está disponível/);
    await events().update({ lease_token: null, lease_ate: null });
    const attempts = await Promise.allSettled([monitor.reprocessar(f.context, event.id), monitor.reprocessar(f.context, event.id)]);
    assert.equal(attempts.filter((a) => a.status === 'fulfilled').length, 1);
    assert.equal((await connection('registros_auditoria').where({ recurso_id: event.id, acao: 'INFINITEPAY.REPROCESSAR_EVENTO' })).length, 1);
    assert.equal((await connection('pagamentos').where('organizacao_id', f.org)).length, 0);
    await events().update({ disponivel_em: clock });
    await f.service.processarEventos();
    assert.equal((await events().first()).status, 'CONCLUIDO');
    await assert.rejects(monitor.reprocessar(f.context, event.id), /não está disponível/);
    assert.equal((await connection('pagamentos').where('organizacao_id', f.org)).length, 1);
    assert.equal((await request(app).get('/api/v1/financeiro/infinitepay/eventos')).status, 401);
    assert.equal((await request(app).post(`/api/v1/financeiro/infinitepay/eventos/${event.id}/reprocessar`)).status, 401);
});

test('token antigo ilegível não impede consultar mensalidade nem expõe checkout administrativo', async (t) => {
    const f = await fixture(t);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    await connection('cobrancas_pagamento').where('id', charge.id).update({ token_criptografado: 'ilegivel' });
    const result = await f.service.consultarCobranca(f.context, f.mensalidade);
    assert.equal(result?.url_plataforma, null);
    assert.equal(result?.checkout_url, null);
    assert.equal(result?.ultimo_erro, 'INFINITEPAY_TOKEN_INDISPONIVEL');
    assert.equal(result?.requer_conferencia, true);
});


test('sinal pendente bloqueia novo checkout e lembrete até a verificação oficial', async (t) => {
    const f = await fixture(t);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    const token = tokenOf(charge);
    const event = await f.service.receberSinal(await identifiers(charge), 'WEBHOOK');
    const pending = await f.service.consultarPublica(token);
    assert.equal(pending.status, 'PAGAMENTO_EM_PROCESSAMENTO');
    assert.equal(pending.checkout_url, null);
    assert.equal((await f.service.consultarCobranca(f.context, f.mensalidade))?.url_plataforma, null);
    await assert.rejects(f.service.gerarCobranca(f.context, f.mensalidade), /pagamento em conferência/);
    assert.equal(f.creates, 1);
    assert.equal((await connection('pagamentos').where('organizacao_id', f.org)).length, 0);
    await connection('eventos_webhook').where('id', event.id).update({ status: 'FALHOU', tentativas: 8, erro: 'INFINITEPAY_CREDENCIAL_INVALIDA', disponivel_em: clock });
    assert.equal((await f.service.consultarPublica(token)).status, 'PAGO_EM_REVISAO');
    await f.service.conciliar(f.context, charge.id, event.payload);
    assert.equal((await f.service.consultarPublica(token)).status, 'PAGO_VERIFICADO');
    assert.equal((await connection('pagamentos').where('organizacao_id', f.org)).length, 1);
});


async function prepararRotina(f: Awaited<ReturnType<typeof fixture>>) {
    await connection('clientes').where('id', f.cliente).update({
        telefone: '+5511999999999', aceite_whatsapp: true, aceite_whatsapp_em: clock,
        origem_aceite_whatsapp: 'TESTE_FIXTURE',
    });
    const e = { organizacao_id: f.org, area_negocio_id: f.area };
    await connection('clientes_areas').insert({ cliente_id: f.cliente, area_negocio_id: f.area, ativo: true });
    await connection('whatsapp_baileys_sessoes').insert({ ...e, automatico_ativo: true });
    return { ...e, limite_diario: 20, lembrete_d1: true, lembrete_d0: true, lembrete_d3: true, cursor_mensalidade_id: null };
}

test('rotina Baileys agenda D-1, D0 e D+3, com banco real e transporte sem rede', async (t) => {
    const f = await fixture(t, '2026-11-27', false, 3);
    const config = await prepararRotina(f);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    assert.equal(new Date(charge.expira_em!).toISOString(), '2026-12-01T02:59:59.000Z');
    let chamadas = 0;
    let encerradas = 0;
    let agora = clock;
    const deps = {
        snapshot: (e: { organizacao_id: string; area_negocio_id: string }, id: string, sim: boolean) => obterSnapshotBaileys(e, id, sim, f.service, () => 'https://plataforma.example'),
        abrir: async () => ({
            enviar: async (destinatario: string, texto: string) => {
                assert.equal(destinatario, '+5511999999999');
                assert.ok(texto.includes('/pagamento/'));
                chamadas++;
                return randomUUID();
            },
            encerrar: async () => { encerradas++; },
        }),
        agora: () => agora,
        origemConfigurada: () => true,
    };
    for (const dia of ['2026-11-26', '2026-11-27', '2026-11-30']) {
        agora = new Date(dia + 'T12:00:00Z');
        assert.equal((await executarEscopoBaileys(config, agora, false, deps)).enviadas, 1);
        assert.equal((await executarEscopoBaileys(config, agora, false, deps)).enviadas, 0);
    }
    assert.equal(chamadas, 3);
    assert.equal(encerradas, 3);
    const tasks = await connection('tarefas_mensagem').where({ organizacao_id: f.org, provedor_execucao: 'BAILEYS' });
    assert.deepEqual(tasks.map((x) => x.lembrete_tipo).sort(), ['D+3', 'D-1', 'D0']);
    assert.ok(tasks.every((x) => x.status === 'ENVIADA' && x.tentativas === 1));
    assert.equal(f.creates, 1);
});

test('rotina Baileys revalida conciliação e consentimento antes do envio e nunca repete resultado incerto', async (t) => {
    const f = await fixture(t, '2026-11-25');
    const config = await prepararRotina(f);
    const charge = await f.service.gerarCobranca(f.context, f.mensalidade);
    let chamadas = 0;
    let snapshots = 0;
    const deps = {
        snapshot: async (e: { organizacao_id: string; area_negocio_id: string }, id: string, sim: boolean) => {
            snapshots++;
            if (snapshots === 3) await f.service.receberSinal(await identifiers(charge), 'WEBHOOK');
            return obterSnapshotBaileys(e, id, sim, f.service, () => 'https://plataforma.example');
        },
        abrir: async () => ({
            enviar: async () => { chamadas++; throw new Error('envio indevido'); },
            encerrar: async () => {},
        }),
        agora: () => clock,
        origemConfigurada: () => true,
    };
    const result = await executarEscopoBaileys(config, clock, false, deps);
    assert.equal(result.enviadas, 0);
    assert.equal(chamadas, 0);
    const task = await connection('tarefas_mensagem').where({ organizacao_id: f.org, lembrete_tipo: 'D0' }).first();
    assert.equal(task.status, 'CANCELADA');
    assert.equal(task.codigo_resultado, 'ESTADO_ALTERADO_ANTES_DO_ENVIO');
    await f.service.processarEventos();
    assert.equal((await executarEscopoBaileys(config, clock, false, deps)).enviadas, 0);
    assert.equal(chamadas, 0);

    const other = await fixture(t, '2026-11-25');
    const otherConfig = await prepararRotina(other);
    await other.service.gerarCobranca(other.context, other.mensalidade);
    const otherDeps = {
        ...deps,
        snapshot: (e: { organizacao_id: string; area_negocio_id: string }, id: string, sim: boolean) => obterSnapshotBaileys(e, id, sim, other.service, () => 'https://plataforma.example'),
        abrir: async () => ({
            enviar: async () => { chamadas++; throw new Error('timeout simulado'); },
            encerrar: async () => {},
        }),
    };
    assert.equal((await executarEscopoBaileys(otherConfig, clock, false, otherDeps)).incertas, 1);
    const session = await connection('whatsapp_baileys_sessoes').where({ organizacao_id: other.org, area_negocio_id: other.area }).first();
    assert.equal(session.automatico_ativo, false);
    assert.equal(session.pausa_motivo, 'RESULTADO_ENVIO_INCERTO');
    assert.equal((await executarEscopoBaileys(otherConfig, clock, false, otherDeps)).enviadas, 0);
    assert.equal(chamadas, 1);
});
