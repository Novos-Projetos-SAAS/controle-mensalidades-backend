import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkoutSimuladoPermitido, identificarMensagemSimulada, LINK_CHECKOUT_SIMULADO } from '../../../src/modules/whatsapp/whatsapp.baileys.simulacao.js';
import { validarLinkCheckout } from '../../../src/modules/whatsapp/whatsapp.scheduler.js';

const escopo = { organizacao_id: '11111111-1111-4111-8111-111111111111', area_negocio_id: '22222222-2222-4222-8222-222222222222' };
const config: NodeJS.ProcessEnv = { NODE_ENV: 'development', WHATSAPP_BAILEYS_SIMULAR_CHECKOUT: 'true', WHATSAPP_BAILEYS_DEMO_ENABLED: 'true', WHATSAPP_BAILEYS_MULTI_TENANT_ENABLED: 'false', WHATSAPP_BAILEYS_REAL_SEND_ENABLED: 'false', WHATSAPP_BAILEYS_DEMO_ORG_ID: escopo.organizacao_id, WHATSAPP_BAILEYS_DEMO_AREA_ID: escopo.area_negocio_id, WHATSAPP_BAILEYS_SIMULAR_CLIENTE_ID: '33333333-3333-4333-8333-333333333333', WHATSAPP_BAILEYS_DEMO_TEST_NUMBER: '5511999999999' };

test('simulação exige configuração explícita e escopo autorizado', () => {
    assert.equal(checkoutSimuladoPermitido(config, escopo), true);
    assert.equal(checkoutSimuladoPermitido(config, { ...escopo, area_negocio_id: '44444444-4444-4444-8444-444444444444' }), false);
    for (const change of [{ NODE_ENV: 'production' }, { NODE_ENV: 'test' }, { RENDER: 'true' }, { WHATSAPP_BAILEYS_SIMULAR_CHECKOUT: 'false' }, { WHATSAPP_BAILEYS_DEMO_ENABLED: 'false' }, { WHATSAPP_BAILEYS_REAL_SEND_ENABLED: 'true' }, { WHATSAPP_BAILEYS_MULTI_TENANT_ENABLED: 'true' }, { WHATSAPP_BAILEYS_SIMULAR_CLIENTE_ID: '' }, { WHATSAPP_BAILEYS_DEMO_TEST_NUMBER: '' }]) {
        assert.equal(checkoutSimuladoPermitido({ ...config, ...change }, escopo), false);
    }
});

test('link fictício usa domínio reservado e mensagem explícita', () => {
    assert.equal(validarLinkCheckout(LINK_CHECKOUT_SIMULADO), true);
    assert.equal(new URL(LINK_CHECKOUT_SIMULADO).hostname, 'example.invalid');
    assert.match(identificarMensagemSimulada(LINK_CHECKOUT_SIMULADO), /SIMULAÇÃO — SEM VALIDADE FINANCEIRA/);
});
