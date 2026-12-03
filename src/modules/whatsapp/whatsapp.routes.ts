import { Router } from 'express';
import { z } from 'zod';

import { env } from '../../configuration/env.js';
import db from '../../database/connection.js';
import AppError from '../../shared/errors/AppError.js';
import { iniciarRotinaHttp, consultarRotinaHttp } from '../../shared/rotinas-http.js';
import verifyOrganization from '../../middlewares/verifyOrganization.middleware.js';
import verifyProfile from '../../middlewares/verifyProfile.middleware.js';
import verifyUser from '../../middlewares/verifyUser.middleware.js';
import contextoArea from '../contexto/contextoArea.middleware.js';
import whatsappController from './whatsapp.controller.js';
import whatsappOnboardingController from './whatsapp.onboarding.controller.js';
import { processarEventoStatusMetaVerificado } from './whatsapp.webhook.service.js';
import { verificarHandshakeMeta } from './whatsapp.webhook.js';

import { escopoBaileys, statusBaileys, iniciarBaileys, testarBaileys, testarClienteBaileys, pararBaileys,
    esquecerBaileys, configurarBaileys } from './whatsapp.baileys.demo.js';

import { autorizarRotina } from '../financeiro/financeiro.agenda.js';
import { executarRotinaBaileys } from './whatsapp.baileys.rotina.js';

const whatsappRoutes = Router();
async function auditarBaileys(req: Parameters<typeof escopoBaileys>[0], acao: string) {
    const escopo = escopoBaileys(req);
    await db('registros_auditoria').insert({ ...escopo, usuario_id: req.auth!.usuarioId,
        acao, recurso: 'WHATSAPP_BAILEYS', dados_contexto: { requestId: req.requestId } });
}

whatsappRoutes.get('/webhook', (req, res) => {
    const valor = (chave: string) => {
        const recebido = req.query[chave];
        return typeof recebido === 'string' ? recebido : undefined;
    };
    const challenge = verificarHandshakeMeta(
        valor('hub.mode'),
        valor('hub.verify_token'),
        env.WHATSAPP_META_WEBHOOK_VERIFY_TOKEN,
        valor('hub.challenge'),
    );
    if (challenge === null) return res.sendStatus(403);
    return res.status(200).type('text/plain').send(challenge);
});

whatsappRoutes.post('/webhook', async (req, res, next) => {
    try {
        if (!Buffer.isBuffer(req.body)) {
            throw new AppError(
                'Corpo do webhook deve ser JSON bruto.',
                400,
                'PAYLOAD_META_INVALIDO',
            );
        }
        if (!env.WHATSAPP_META_APP_SECRET) {
            throw new AppError(
                'Webhook Meta não configurado.',
                503,
                'WEBHOOK_META_NAO_CONFIGURADO',
            );
        }
        const resultados = await processarEventoStatusMetaVerificado({
            corpoBruto: req.body,
            assinatura: req.header('x-hub-signature-256'),
            appSecret: env.WHATSAPP_META_APP_SECRET,
        });
        return res.status(200).json({ recebido: true, eventos: resultados.length });
    } catch (erro) {
        return next(erro);
    }
});

whatsappRoutes.post('/baileys/rotina', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const token = process.env.WHATSAPP_BAILEYS_ROTINA_TOKEN;
    if (process.env.WHATSAPP_BAILEYS_AUTOMATIC_ENABLED !== 'true') {
        throw new AppError('Rotina desabilitada.', 404, 'BAILEYS_ROTINA_DESABILITADA');
    }
    if (!token || token === process.env.FINANCEIRO_ROTINA_TOKEN ||
        !autorizarRotina(req.get('authorization'), token)) {
        throw new AppError('Não autorizado.', 401, 'ROTINA_NAO_AUTORIZADA');
    }
    const data = await iniciarRotinaHttp('WHATSAPP_BAILEYS', executarRotinaBaileys);
    return res.status(data.status === 'EM_EXECUCAO' ? 409 : 202).json({ status: 'success', data });
});

whatsappRoutes.get('/baileys/rotina/:id', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const token = process.env.WHATSAPP_BAILEYS_ROTINA_TOKEN;
    if (process.env.WHATSAPP_BAILEYS_AUTOMATIC_ENABLED !== 'true')
        throw new AppError('Rotina desabilitada.', 404, 'BAILEYS_ROTINA_DESABILITADA');
    if (!token || token === process.env.FINANCEIRO_ROTINA_TOKEN || !autorizarRotina(req.get('authorization'), token))
        throw new AppError('Não autorizado.', 401, 'ROTINA_NAO_AUTORIZADA');
    const data = await consultarRotinaHttp('WHATSAPP_BAILEYS', req.params.id);
    if (!data) throw new AppError('Execução não encontrada.', 404, 'ROTINA_NAO_ENCONTRADA');
    return res.json({ status: 'success', data });
});

whatsappRoutes.use(verifyUser, verifyOrganization, verifyProfile('ADMINISTRADOR'));

whatsappRoutes.get(
    '/onboarding/configuracao-sdk',
    contextoArea,
    whatsappOnboardingController.obterConfiguracaoSdk,
);
whatsappRoutes.post('/onboarding/iniciar', contextoArea, whatsappOnboardingController.iniciar);
whatsappRoutes.post('/onboarding/concluir', contextoArea, whatsappOnboardingController.concluir);
whatsappRoutes.post(
    '/onboarding/:correlacaoId/continuar',
    contextoArea,
    whatsappOnboardingController.continuar,
);
whatsappRoutes.get(
    '/onboarding/:correlacaoId',
    contextoArea,
    whatsappOnboardingController.obterStatus,
);

// Rotas administrativas, com escopo de área validado e QR sem cache.
whatsappRoutes.get('/baileys/status', contextoArea, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ status: 'success', data: await statusBaileys(escopoBaileys(req)) });
});
whatsappRoutes.post('/baileys/conectar', contextoArea, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    await auditarBaileys(req, 'WHATSAPP_BAILEYS_CONEXAO_SOLICITADA');
    res.json({ status: 'success', data: await iniciarBaileys(escopoBaileys(req)) });
});
whatsappRoutes.post('/baileys/testar', contextoArea, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (req.body?.confirmado !== true) throw new AppError('Confirme o destinatário de teste.', 400, 'BAILEYS_CONFIRMACAO_NECESSARIA');
    await auditarBaileys(req, 'WHATSAPP_BAILEYS_TESTE_SOLICITADO');
    res.json({ status: 'success', data: await testarBaileys(escopoBaileys(req)) });
});
whatsappRoutes.post('/baileys/testar-cliente', contextoArea, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const parsed = z.object({ clienteId: z.uuid() }).strict().safeParse(req.body);
    if (!parsed.success) throw new AppError('Escolha um cliente autorizado.', 400, 'BAILEYS_CLIENTE_INVALIDO');
    await auditarBaileys(req, 'WHATSAPP_BAILEYS_TESTE_CLIENTE_SOLICITADO');
    const data = await testarClienteBaileys(escopoBaileys(req), parsed.data.clienteId);
    return res.json({ status: 'success', data });
});
whatsappRoutes.post('/baileys/parar', contextoArea, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    await auditarBaileys(req, 'WHATSAPP_BAILEYS_ENCERRAMENTO_SOLICITADO');
    res.json({ status: 'success', data: await pararBaileys(escopoBaileys(req)) });
});
whatsappRoutes.delete('/baileys/sessao', contextoArea, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    await auditarBaileys(req, 'WHATSAPP_BAILEYS_EXCLUSAO_SOLICITADA');
    res.json({ status: 'success', data: await esquecerBaileys(escopoBaileys(req)) });
});
const configuracaoBaileysSchema = z.object({
    automaticoAtivo: z.boolean(),
    lembretes: z.object({ d1: z.boolean(), d0: z.boolean(), d3: z.boolean() }),
    limiteDiario: z.number().int().min(1).max(100),
    retomar: z.boolean().default(false),
}).strict();
whatsappRoutes.put('/baileys/configuracao', contextoArea, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const validacao = configuracaoBaileysSchema.safeParse(req.body);
    if (!validacao.success) throw new AppError('Confira as opções de cobrança.', 400, 'BAILEYS_CONFIGURACAO_INVALIDA');
    const data = await configurarBaileys(escopoBaileys(req), validacao.data, req.auth!.usuarioId);
    return res.json({ status: 'success', data });
});

whatsappRoutes.get('/configuracoes', whatsappController.listarConfiguracoes);
whatsappRoutes.put('/configuracoes', whatsappController.salvarConfiguracao);
whatsappRoutes.get('/modelos', contextoArea, whatsappController.listarPropostasTemplates);
whatsappRoutes.get('/tarefas', contextoArea, whatsappController.listarTarefas);
whatsappRoutes.get('/mensagens', contextoArea, whatsappController.listarMensagens);
whatsappRoutes.get('/metricas', contextoArea, whatsappController.obterMetricas);

export default whatsappRoutes;
