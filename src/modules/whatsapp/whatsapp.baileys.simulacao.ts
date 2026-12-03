import type { EscopoBaileys } from './whatsapp.baileys.demo.js';

export const LINK_CHECKOUT_SIMULADO = 'https://example.invalid/pagamento-teste';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Somente desenvolvimento local, escopo e cliente explicitamente autorizados. */
export function checkoutSimuladoPermitido(env: NodeJS.ProcessEnv, escopo: EscopoBaileys): boolean {
    return env.NODE_ENV === 'development' && !env.RENDER &&
        env.WHATSAPP_BAILEYS_SIMULAR_CHECKOUT === 'true' &&
        env.WHATSAPP_BAILEYS_DEMO_ENABLED === 'true' &&
        env.WHATSAPP_BAILEYS_MULTI_TENANT_ENABLED === 'false' &&
        env.WHATSAPP_BAILEYS_REAL_SEND_ENABLED === 'false' &&
        uuid.test(escopo.organizacao_id) && uuid.test(escopo.area_negocio_id) &&
        env.WHATSAPP_BAILEYS_DEMO_ORG_ID === escopo.organizacao_id &&
        env.WHATSAPP_BAILEYS_DEMO_AREA_ID === escopo.area_negocio_id &&
        uuid.test(env.WHATSAPP_BAILEYS_SIMULAR_CLIENTE_ID ?? '') &&
        /^55[1-9]\d{9,10}$/.test(env.WHATSAPP_BAILEYS_DEMO_TEST_NUMBER ?? '');
}

export function identificarMensagemSimulada(texto: string): string {
    return '[SIMULAÇÃO — SEM VALIDADE FINANCEIRA]\n\n' + texto + '\n\nLink fictício. Não realize pagamento.';
}
