import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import makeWASocket, { BufferJSON, DisconnectReason, initAuthCreds, proto } from '@whiskeysockets/baileys';
import type { AuthenticationState, SignalDataTypeMap } from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import db from '../../database/connection.js';
import AppError from '../../shared/errors/AppError.js';
import { janelaWhatsappAberta } from './whatsapp.janela.js';
import { abrirEstadoBaileys, chaveBaileys, cifrarEstadoBaileys } from './whatsapp.baileys.crypto.js';
import { sessaoPareada } from './whatsapp.baileys.pareamento.js';

const tabela = 'whatsapp_baileys_sessoes';
const tempoSessao = 3 * 60_000;
export type EscopoBaileys = { organizacao_id: string; area_negocio_id: string };
type Estado = { creds: AuthenticationState['creds']; keys: Record<string, Record<string, unknown>> };
type Sessao = {
    modo: 'DEMO' | 'ROTINA';
    lease: string;
    escopo: EscopoBaileys;
    socket: ReturnType<typeof makeWASocket> | null;
    status: 'CONECTANDO' | 'QR_CODE' | 'CONECTADO' | 'ERRO';
    qr: string | null;
    qrVersao: number;
    timer: ReturnType<typeof setTimeout> | null;
    gravacao: Promise<void>;
    encerrando: boolean;
    enviando: boolean;
    testado: boolean;
};
const sessoes = new Map<string, Sessao>();
const id = (e: EscopoBaileys) => e.organizacao_id + ':' + e.area_negocio_id;
const consulta = (e: EscopoBaileys) => db(tabela).where(e);
const erro = (mensagem: string, status: number, codigo: string) => new AppError(mensagem, status, codigo);

export function escopoBaileys(req: Request): EscopoBaileys {
    if (!req.auth?.areaNegocioId) throw erro('Selecione uma área.', 400, 'AREA_NAO_INFORMADA');
    return { organizacao_id: req.auth.organizacaoId, area_negocio_id: req.auth.areaNegocioId };
}
export function escopoDemonstracao(e: EscopoBaileys) {
    return process.env.WHATSAPP_BAILEYS_DEMO_ENABLED === 'true' &&
        process.env.WHATSAPP_BAILEYS_DEMO_ORG_ID === e.organizacao_id &&
        process.env.WHATSAPP_BAILEYS_DEMO_AREA_ID === e.area_negocio_id;
}
function habilitado(e: EscopoBaileys) {
    return process.env.NODE_ENV !== 'test' &&
        (escopoDemonstracao(e) || process.env.WHATSAPP_BAILEYS_MULTI_TENANT_ENABLED === 'true');
}
function exigir(e: EscopoBaileys) {
    if (!habilitado(e)) throw erro('Demonstração não habilitada nesta área.', 403, 'BAILEYS_DEMO_DESABILITADA');
    try { return chaveBaileys(); } catch {
        throw erro('Chave de sessão não configurada.', 503, 'BAILEYS_CHAVE_INDISPONIVEL');
    }
}
async function encerrar(s: Sessao, apagar = false) {
    if (s.encerrando) return;
    s.encerrando = true;
    s.qr = null;
    if (s.timer) clearTimeout(s.timer);
    try { s.socket?.end(undefined); } catch { /* lease será liberado abaixo */ }
    await s.gravacao.catch(() => {});
    try {
        await consulta(s.escopo).where('lease_id', s.lease).update({
            lease_id: null, lease_ate: null,
            ...(apagar ? { estado_cifrado: null, pareada: false, numero_conectado: null,
                automatico_ativo: false, pausada_em: db.fn.now(), pausa_motivo: 'SESSAO_REVOGADA' } : {}),
        });
    } finally {
        if (sessoes.get(id(s.escopo)) === s) sessoes.delete(id(s.escopo));
    }
}
function encerrarSeguro(s: Sessao, apagar = false) {
    void encerrar(s, apagar).catch(() => {});
}
export async function statusBaileys(e: EscopoBaileys) {
    if (!habilitado(e)) return { habilitado: false, status: 'DESABILITADO', qr: null, salvo: false, ultimoTeste: null, destinatarioTeste: null, modo: null, testado: false, rotinaAtiva: false };
    const row = await consulta(e).first('estado_cifrado', 'pareada', 'ultimo_teste', 'automatico_ativo',
        'lembrete_d1', 'lembrete_d0', 'lembrete_d3', 'limite_diario', 'pausada_em', 'numero_conectado');
    const s = sessoes.get(id(e));
    const numero = process.env.WHATSAPP_BAILEYS_DEMO_TEST_NUMBER ?? '';
    return {
        habilitado: true,
        status: s && !s.encerrando ? s.status : 'DESCONECTADO',
        qr: s && !s.encerrando ? s.qr : null,
        salvo: !!row?.estado_cifrado && !!row?.pareada,
        modo: s?.modo ?? null,
        testado: s?.testado ?? false,
        rotinaAtiva: process.env.WHATSAPP_BAILEYS_AUTOMATIC_ENABLED === 'true' &&
            (escopoDemonstracao(e) || process.env.WHATSAPP_BAILEYS_REAL_SEND_ENABLED === 'true'),
        automaticoAtivo: Boolean(row?.automatico_ativo),
        lembretes: { d1: row?.lembrete_d1 ?? true, d0: row?.lembrete_d0 ?? true, d3: row?.lembrete_d3 ?? true },
        limiteDiario: row?.limite_diario ?? 20,
        pausado: Boolean(row?.pausada_em),
        numeroConectado: row?.numero_conectado ?? null,
        demonstracao: escopoDemonstracao(e),
        enviosReaisLiberados: process.env.WHATSAPP_BAILEYS_REAL_SEND_ENABLED === 'true',
        ultimoTeste: row?.ultimo_teste ?? null,
        destinatarioTeste: /^55[1-9]\d{9,10}$/.test(numero) ? '+' + numero : null,
    };
}
export async function iniciarBaileys(e: EscopoBaileys, modo: 'DEMO' | 'ROTINA' = 'DEMO') {
    const chave = exigir(e);
    const existente = sessoes.get(id(e));
    if (existente) {
        if (existente.modo !== modo || modo === 'ROTINA') throw erro('Sessão ocupada.', 409, 'BAILEYS_SESSAO_OCUPADA');
        return statusBaileys(e);
    }
    await db(tabela).insert(e).onConflict(['organizacao_id', 'area_negocio_id']).ignore();
    const lease = randomUUID();
    const reservado = await consulta(e).where(function () {
        this.whereNull('lease_id').orWhere('lease_ate', '<', db.fn.now());
    }).update({ lease_id: lease, lease_ate: db.raw("clock_timestamp() + (? * interval '1 millisecond')", [tempoSessao + 60_000]) });
    if (!reservado) throw erro('Sessão ocupada. Aguarde alguns minutos.', 409, 'BAILEYS_SESSAO_OCUPADA');
    const s: Sessao = { modo, lease, escopo: e, socket: null, status: 'CONECTANDO', qr: null, qrVersao: 0, timer: null,
        gravacao: Promise.resolve(), encerrando: false, enviando: false, testado: false };
    sessoes.set(id(e), s);
    s.timer = setTimeout(() => encerrarSeguro(s), tempoSessao);
    s.timer.unref();
    try {
        const row = await consulta(e).where('lease_id', lease).first('estado_cifrado', 'pareada');
        if (!row) throw new Error('LEASE_PERDIDO');
        const estado: Estado = row.estado_cifrado
            ? JSON.parse(abrirEstadoBaileys(row.estado_cifrado, id(e), chave), BufferJSON.reviver) as Estado
            : { creds: initAuthCreds(), keys: {} };
        // O QR Code pode autenticar sem mudar creds.registered na Baileys.
        // Somente uma abertura autenticada confirma o pareamento persistente.
        let pareamentoConfirmado = Boolean(row.estado_cifrado && row.pareada);
        function salvar() {
            if (s.encerrando) return Promise.reject(new Error('SESSAO_ENCERRADA'));
            const cifra = cifrarEstadoBaileys(JSON.stringify(estado, BufferJSON.replacer), id(e), chave);
            const pareada = sessaoPareada(pareamentoConfirmado, estado.creds.me);
            const numero = pareada ? estado.creds.me?.id?.split(':')[0]?.split('@')[0] ?? '' : '';
            s.gravacao = s.gravacao.then(async () => {
                const n = await consulta(e).where('lease_id', lease).where('lease_ate', '>', db.fn.now())
                    .update({ estado_cifrado: cifra, pareada,
                        numero_conectado: /^\d{10,15}$/.test(numero) ? '+' + numero : null });
                if (!n) throw new Error('LEASE_PERDIDO');
            });
            void s.gravacao.catch(() => encerrarSeguro(s));
            return s.gravacao;
        }
        if (modo === 'ROTINA' && !sessaoPareada(pareamentoConfirmado, estado.creds.me)) throw new Error('SESSAO_NAO_PAREADA');
        const auth: AuthenticationState = {
            creds: estado.creds,
            keys: {
                async get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]) {
                    const result: { [key: string]: SignalDataTypeMap[T] } = {};
                    for (const key of ids) {
                        const value = estado.keys[type]?.[key];
                        if (value != null) {
                            result[key] = (type === 'app-state-sync-key'
                                ? proto.Message.AppStateSyncKeyData.fromObject(value as Record<string, unknown>)
                                : value) as SignalDataTypeMap[T];
                        }
                    }
                    return result;
                },
                async set(data) {
                    for (const [type, entries] of Object.entries(data)) {
                        const bucket = estado.keys[type] ?? (estado.keys[type] = Object.create(null) as Record<string, unknown>);
                        for (const [key, value] of Object.entries(entries ?? {})) {
                            if (value == null) delete bucket[key];
                            else bucket[key] = value;
                        }
                    }
                    await salvar();
                },
            },
        };
        let reiniciou = false;
        const conectar = () => {
            if (s.encerrando) return;
            const socket = makeWASocket({ auth, logger: pino({ level: 'silent' }), syncFullHistory: false, markOnlineOnConnect: false });
            s.socket = socket;
            socket.ev.on('creds.update', (atualizacao) => {
                if (s.socket !== socket || s.encerrando) return;
                Object.assign(estado.creds, atualizacao);
                void salvar().catch(() => {});
            });
            socket.ev.on('connection.update', (u) => {
                if (s.socket !== socket || s.encerrando) return;
                if (u.qr) {
                    pareamentoConfirmado = false;
                    if (modo === 'ROTINA') {
                        void salvar().then(() => encerrarSeguro(s)).catch(() => encerrarSeguro(s));
                        return;
                    }
                    void salvar().catch(() => {});
                    s.status = 'QR_CODE';
                    const qr = u.qr;
                    const versao = ++s.qrVersao;
                    s.qr = null;
                    void QRCode.toDataURL(qr, { margin: 2, width: 280 }).then((imagem) => {
                        if (s.socket === socket && !s.encerrando && s.status === 'QR_CODE' && versao === s.qrVersao) s.qr = imagem;
                    }).catch(() => encerrarSeguro(s));
                }
                if (u.connection === 'open') {
                    if (!sessaoPareada(true, estado.creds.me)) { encerrarSeguro(s); return; }
                    pareamentoConfirmado = true;
                    s.qr = null;
                    s.status = 'CONECTANDO';
                    void salvar().then(() => {
                        if (s.socket === socket && !s.encerrando) s.status = 'CONECTADO';
                    }).catch(() => {});
                }
                if (u.connection === 'close') {
                    s.qr = null;
                    const code = (u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
                    if (code === DisconnectReason.restartRequired && !reiniciou) {
                        reiniciou = true;
                        s.status = 'CONECTANDO';
                        void s.gravacao.then(() => conectar()).catch(() => encerrarSeguro(s));
                    } else {
                        encerrarSeguro(s, code === DisconnectReason.loggedOut);
                    }
                }
            });
        };
        conectar();
        return statusBaileys(e);
    } catch {
        await encerrar(s).catch(() => {});
        throw erro('Não foi possível iniciar a sessão.', 503, 'BAILEYS_SESSAO_INDISPONIVEL');
    }
}
export async function testarBaileys(e: EscopoBaileys) {
    exigir(e);
    if (!escopoDemonstracao(e)) throw erro('Use um cliente autorizado para testar.', 403, 'BAILEYS_TESTE_DEMO_APENAS');
    const numero = process.env.WHATSAPP_BAILEYS_DEMO_TEST_NUMBER ?? '';
    if (!/^55[1-9]\d{9,10}$/.test(numero)) throw erro('Destinatário de teste não configurado.', 400, 'BAILEYS_DESTINO_INVALIDO');
    const s = sessoes.get(id(e));
    if (!s || s.modo !== 'DEMO' || s.encerrando || s.status !== 'CONECTADO' || !s.socket || s.enviando || s.testado) {
        throw erro('Conecte a sessão ou inicie uma nova demonstração.', 409, 'BAILEYS_TESTE_INDISPONIVEL');
    }
    const ultimo = await consulta(e).first('ultimo_teste');
    if (ultimo?.ultimo_teste === 'RESULTADO_INCERTO') {
        throw erro('Resultado anterior incerto. Confira o celular antes de tentar novamente.', 409, 'BAILEYS_RESULTADO_INCERTO');
    }
    s.enviando = true;
    s.testado = true;
    try {
        const n = await consulta(e).where('lease_id', s.lease).where('lease_ate', '>', db.fn.now())
            .update({ ultimo_teste: 'RESULTADO_INCERTO', ultimo_teste_em: db.fn.now() });
        if (!n || s.encerrando) throw new Error('LEASE_PERDIDO');
        const msg = await s.socket.sendMessage(numero + '@s.whatsapp.net', {
            text: 'Olá! Esta é uma mensagem de demonstração do sistema de controle de mensalidades.',
        });
        await s.gravacao;
        if (!msg?.key?.id) throw new Error('RESULTADO_INCERTO');
        await consulta(e).where('lease_id', s.lease).update({ ultimo_teste: 'SUBMETIDO' });
        return { status: 'SUBMETIDO' };
    } catch {
        throw erro('Resultado incerto. Confira o celular antes de tentar novamente.', 502, 'BAILEYS_RESULTADO_INCERTO');
    } finally { s.enviando = false; }
}
export async function testarClienteBaileys(e: EscopoBaileys, clienteId: string) {
    exigir(e);
    if (!escopoDemonstracao(e) && process.env.WHATSAPP_BAILEYS_REAL_SEND_ENABLED !== 'true') {
        throw erro('Envios reais ainda não foram liberados.', 403, 'BAILEYS_ENVIO_REAL_DESABILITADO');
    }
    const s = sessoes.get(id(e));
    if (!s || s.modo !== 'DEMO' || s.encerrando || s.status !== 'CONECTADO' ||
        !s.socket || s.enviando || s.testado) {
        throw erro('Conecte o WhatsApp antes do teste.', 409, 'BAILEYS_TESTE_INDISPONIVEL');
    }
    const cliente = await db('clientes as c').join('clientes_areas as ca', 'ca.cliente_id', 'c.id')
        .join('areas_negocio as a', 'a.id', 'ca.area_negocio_id')
        .where({ 'c.id': clienteId, 'c.organizacao_id': e.organizacao_id,
            'ca.area_negocio_id': e.area_negocio_id, 'a.organizacao_id': e.organizacao_id,
            'c.ativo': true, 'ca.ativo': true, 'a.ativo': true, 'c.aceite_whatsapp': true })
        .whereNull('c.deletado_em').whereNull('ca.deletado_em').whereNull('a.deletado_em')
        .whereNotNull('c.aceite_whatsapp_em').whereNotNull('c.origem_aceite_whatsapp')
        .whereRaw("length(trim(c.origem_aceite_whatsapp)) > 0")
        .where((q) => q.whereNull('c.opt_out_whatsapp_em').orWhereRaw('c.aceite_whatsapp_em > c.opt_out_whatsapp_em'))
        .first('c.telefone');
    const numero = String(cliente?.telefone ?? '');
    if (!/^\+55[1-9]\d{9,10}$/.test(numero)) {
        throw erro('Escolha um cliente com consentimento e telefone válido.', 400, 'BAILEYS_CLIENTE_INELEGIVEL');
    }
    if (escopoDemonstracao(e) && numero !== '+' + process.env.WHATSAPP_BAILEYS_DEMO_TEST_NUMBER) {
        throw erro('Na demonstração, use o número de teste autorizado.', 403, 'BAILEYS_DESTINO_DEMO');
    }
    const row = await consulta(e).first('ultimo_teste');
    if (row?.ultimo_teste === 'RESULTADO_INCERTO') {
        throw erro('Confira o resultado anterior antes de novo teste.', 409, 'BAILEYS_RESULTADO_INCERTO');
    }
    s.enviando = true;
    s.testado = true;
    let mensagemId: string | undefined;
    try {
        await db.transaction(async (trx) => {
            const n = await trx(tabela).where(e).where('lease_id', s.lease)
                .where('lease_ate', '>', trx.fn.now())
                .update({ ultimo_teste: 'RESULTADO_INCERTO', ultimo_teste_em: trx.fn.now() });
            if (!n) throw new Error('LEASE_PERDIDO');
            const [mensagem] = await trx('mensagens').insert({ ...e, cliente_id: clienteId,
                canal: 'WHATSAPP', destinatario: numero, tipo: 'WHATSAPP_TESTE',
                status: 'RESULTADO_INCERTO', provedor: 'BAILEYS', modo_processamento: 'BAILEYS',
                tentativa: 1, erro_codigo: 'ENVIO_INICIADO' }).returning('id');
            mensagemId = mensagem?.id;
        });
        const atual = await db('clientes as c').join('clientes_areas as ca', 'ca.cliente_id', 'c.id')
            .where({ 'c.id': clienteId, 'c.organizacao_id': e.organizacao_id,
                'ca.area_negocio_id': e.area_negocio_id, 'c.telefone': numero,
                'c.ativo': true, 'ca.ativo': true, 'c.aceite_whatsapp': true })
            .whereNull('c.deletado_em').whereNull('ca.deletado_em')
            .whereNotNull('c.aceite_whatsapp_em').whereNotNull('c.origem_aceite_whatsapp')
            .whereRaw("length(trim(c.origem_aceite_whatsapp)) > 0")
            .where((q) => q.whereNull('c.opt_out_whatsapp_em')
                .orWhereRaw('c.aceite_whatsapp_em > c.opt_out_whatsapp_em')).first('c.id');
        if (!atual) {
            await db.transaction(async (trx) => {
                await trx('mensagens').where(e).where({ id: mensagemId, status: 'RESULTADO_INCERTO' })
                    .update({ status: 'CANCELADA', erro_codigo: 'CONSENTIMENTO_REVOGADO' });
                await trx(tabela).where(e).where('lease_id', s.lease).update({ ultimo_teste: 'CANCELADO' });
            });
            s.testado = false;
            return { status: 'CANCELADO' };
        }
        const msg = await s.socket.sendMessage(numero.slice(1) + '@s.whatsapp.net', {
            text: 'Olá! Esta é uma mensagem de teste do Orbe Gestão. Nenhuma cobrança foi gerada.',
        });
        await s.gravacao;
        if (!msg?.key?.id) throw new Error('RESULTADO_INCERTO');
        await db.transaction(async (trx) => {
            await trx('mensagens').where(e).where({ id: mensagemId, status: 'RESULTADO_INCERTO' })
                .update({ status: 'ENVIADA', identificador_externo: msg.key.id,
                    enviado_em: trx.fn.now(), erro_codigo: null });
            await trx(tabela).where(e).where('lease_id', s.lease).update({ ultimo_teste: 'SUBMETIDO' });
        });
        return { status: 'SUBMETIDO' };
    } catch {
        if (mensagemId) await consulta(e).update({ automatico_ativo: false,
            pausada_em: db.fn.now(), pausa_motivo: 'RESULTADO_TESTE_INCERTO' });
        throw erro('Resultado incerto. Confira o celular antes de tentar novamente.', 502, 'BAILEYS_RESULTADO_INCERTO');
    } finally { s.enviando = false; }
}
export async function pararBaileys(e: EscopoBaileys) {
    exigir(e);
    const s = sessoes.get(id(e));
    if (s?.modo === 'ROTINA') throw erro('Rotina em andamento.', 409, 'BAILEYS_SESSAO_OCUPADA');
    if (s?.enviando) throw erro('Aguarde o envio em andamento.', 409, 'BAILEYS_ENVIO_EM_ANDAMENTO');
    if (s) await encerrar(s);
    return statusBaileys(e);
}
export async function esquecerBaileys(e: EscopoBaileys) {
    exigir(e);
    if (sessoes.has(id(e))) throw erro('Encerre a conexão antes de apagar a sessão.', 409, 'BAILEYS_SESSAO_OCUPADA');
    const n = await consulta(e).where(function () {
        this.whereNull('lease_id').orWhere('lease_ate', '<', db.fn.now());
    }).update({ estado_cifrado: null, pareada: false, lease_id: null, lease_ate: null,
        numero_conectado: null, automatico_ativo: false });
    if (!n && await consulta(e).first('lease_id')) throw erro('Sessão ocupada.', 409, 'BAILEYS_SESSAO_OCUPADA');
    return statusBaileys(e);
}
export type ConfiguracaoBaileys = {
    automaticoAtivo: boolean;
    lembretes: { d1: boolean; d0: boolean; d3: boolean };
    limiteDiario: number;
    retomar: boolean;
};
export async function configurarBaileys(e: EscopoBaileys, configuracao: ConfiguracaoBaileys, usuarioId: string) {
    exigir(e);
    if (configuracao.automaticoAtivo && (process.env.WHATSAPP_BAILEYS_AUTOMATIC_ENABLED !== 'true' ||
        (!escopoDemonstracao(e) && process.env.WHATSAPP_BAILEYS_REAL_SEND_ENABLED !== 'true'))) {
        throw erro('Cobranças automáticas ainda não foram liberadas.', 403, 'BAILEYS_AUTOMATICO_DESABILITADO');
    }
    await db.transaction(async (trx) => {
        await trx(tabela).insert(e).onConflict(['organizacao_id', 'area_negocio_id']).ignore();
        const row = await trx(tabela).where(e).forUpdate().first('pareada', 'pausada_em');
        if (configuracao.automaticoAtivo && !row?.pareada) {
            throw erro('Conecte o WhatsApp antes de ativar cobranças.', 409, 'BAILEYS_SESSAO_NAO_PAREADA');
        }
        await trx(tabela).where(e).update({
            automatico_ativo: configuracao.automaticoAtivo,
            lembrete_d1: configuracao.lembretes.d1,
            lembrete_d0: configuracao.lembretes.d0,
            lembrete_d3: configuracao.lembretes.d3,
            limite_diario: configuracao.limiteDiario,
            ...(configuracao.retomar ? { pausada_em: null, pausa_motivo: null } : {}),
        });
        await trx('registros_auditoria').insert({ ...e, usuario_id: usuarioId,
            acao: 'WHATSAPP_BAILEYS_CONFIGURAR', recurso: 'WHATSAPP_BAILEYS',
            dados_contexto: { automaticoAtivo: configuracao.automaticoAtivo,
                lembretes: configuracao.lembretes, limiteDiario: configuracao.limiteDiario,
                retomada: configuracao.retomar }, });
    });
    return statusBaileys(e);
}
export async function pararTodasBaileys() {
    await Promise.allSettled([...sessoes.values()].map((s) => encerrar(s)));
}

export async function abrirBaileysRotina(e: EscopoBaileys) {
    exigir(e);
    if (process.env.WHATSAPP_BAILEYS_AUTOMATIC_ENABLED !== 'true' ||
        (!escopoDemonstracao(e) && process.env.WHATSAPP_BAILEYS_REAL_SEND_ENABLED !== 'true') ||
        !janelaWhatsappAberta(new Date())) {
        throw erro('Rotina não habilitada ou fora do horário.', 403, 'BAILEYS_ROTINA_BLOQUEADA');
    }
    await iniciarBaileys(e, 'ROTINA');
    const s = sessoes.get(id(e));
    if (!s || s.modo !== 'ROTINA') throw new Error('SESSAO_INDISPONIVEL');
    try {
        const limite = Date.now() + 30_000;
        while (!s.encerrando && s.status !== 'CONECTADO' && Date.now() < limite) {
            await new Promise<void>((resolve) => setTimeout(resolve, 500));
        }
        if (s.encerrando || s.status !== 'CONECTADO') throw new Error('BAILEYS_CONEXAO_INDISPONIVEL');
        return {
            async enviar(destinatario: string, texto: string) {
                const numero = process.env.WHATSAPP_BAILEYS_DEMO_TEST_NUMBER ?? '';
                if (!/^\+55[1-9]\d{9,10}$/.test(destinatario) ||
                    (escopoDemonstracao(e) && (!/^55[1-9]\d{9,10}$/.test(numero) || destinatario !== '+' + numero)) ||
                    !janelaWhatsappAberta(new Date()) || s.encerrando || s.status !== 'CONECTADO' ||
                    !s.socket || s.enviando || process.env.WHATSAPP_BAILEYS_AUTOMATIC_ENABLED !== 'true') {
                    throw new Error('BAILEYS_ENVIO_BLOQUEADO');
                }
                s.enviando = true;
                try {
                    if (!(await consulta(e).where('lease_id', s.lease).where('lease_ate', '>', db.fn.now())
                        .where({ automatico_ativo: true }).whereNull('pausada_em').first('lease_id')) || s.encerrando) {
                        throw new Error('LEASE_PERDIDO');
                    }
                    const msg = await s.socket.sendMessage(destinatario.slice(1) + '@s.whatsapp.net', { text: texto });
                    await s.gravacao;
                    if (!msg?.key?.id) throw new Error('RESULTADO_INCERTO');
                    return msg.key.id;
                } finally { s.enviando = false; }
            },
            encerrar: () => encerrar(s),
        };
    } catch (error) {
        await encerrar(s).catch(() => {});
        throw error;
    }
}

/** Homologação manual local: não altera a janela ou a fila da rotina automática. */
export async function homologarCheckoutBaileys(e: EscopoBaileys, mensalidadeId: string, cobrancaId: string) {
    const permitido = () => process.env.NODE_ENV === 'development' && !process.env.RENDER &&
        process.env.WHATSAPP_BAILEYS_HOMOLOGACAO_REAL === 'true' &&
        process.env.WHATSAPP_BAILEYS_MULTI_TENANT_ENABLED === 'false' &&
        process.env.WHATSAPP_BAILEYS_REAL_SEND_ENABLED === 'false' &&
        process.env.WHATSAPP_BAILEYS_AUTOMATIC_ENABLED === 'false' &&
        process.env.WHATSAPP_BAILEYS_SIMULAR_CHECKOUT === 'false' && escopoDemonstracao(e);
    const numero = '+' + process.env.WHATSAPP_BAILEYS_DEMO_TEST_NUMBER;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!permitido() || !/^\+55[1-9]\d{9,10}$/.test(numero) || !uuid.test(mensalidadeId) || !uuid.test(cobrancaId)) {
        throw new Error('HOMOLOGACAO_BLOQUEADA');
    }
    const { env } = await import('../../configuration/env.js');
    const { resolverOrigensCors } = await import('../../configuration/cors.js');
    const { resolverOrigemPlataforma } = await import('../pagamentos/pagamento.policy.js');
    const { pagamentosService } = await import('../pagamentos/pagamentos.routes.js');
    const { normalizarTelefoneBaileys } = await import('./whatsapp.baileys.telefone.js');
    const origem = resolverOrigemPlataforma(process.env.WHATSAPP_BAILEYS_CHECKOUT_ORIGIN,
        resolverOrigensCors(env.CORS_ALLOWED_ORIGINS, env.NODE_ENV), env.NODE_ENV);
    if (!origem.startsWith('https://')) throw new Error('HOMOLOGACAO_ORIGEM_INVALIDA');
    const tipo = 'WHATSAPP_TESTE_CHECKOUT';
    async function carregar() {
        if (!permitido()) throw new Error('HOMOLOGACAO_BLOQUEADA');
        const cliente = await db('mensalidades as m')
            .join('contas_receber as cr', 'cr.id', 'm.conta_receber_id')
            .join('clientes as c', 'c.id', 'cr.cliente_id')
            .join('clientes_areas as ca', 'ca.cliente_id', 'c.id')
            .join('areas_negocio as a', 'a.id', 'ca.area_negocio_id')
            .join('organizacoes as o', 'o.id', 'c.organizacao_id')
            .join('cobrancas_pagamento as cp', 'cp.conta_receber_id', 'cr.id')
            .where({
                'm.id': mensalidadeId, 'm.organizacao_id': e.organizacao_id, 'm.area_negocio_id': e.area_negocio_id,
                'cr.organizacao_id': e.organizacao_id, 'cr.area_negocio_id': e.area_negocio_id, 'cr.status': 'PENDENTE',
                'c.organizacao_id': e.organizacao_id, 'ca.area_negocio_id': e.area_negocio_id,
                'a.organizacao_id': e.organizacao_id, 'c.ativo': true, 'ca.ativo': true, 'a.ativo': true, 'o.ativo': true,
                'c.aceite_whatsapp': true, 'cp.id': cobrancaId, 'cp.organizacao_id': e.organizacao_id,
                'cp.provedor': 'INFINITEPAY', 'cp.status': 'AGUARDANDO_PAGAMENTO',
            })
            .whereNull('m.deletado_em').whereNull('cr.deletado_em').whereNull('cr.cancelado_em')
            .whereNull('c.deletado_em').whereNull('ca.deletado_em').whereNull('a.deletado_em').whereNull('cp.deletado_em')
            .whereNotNull('c.aceite_whatsapp_em').whereNotNull('c.origem_aceite_whatsapp')
            .whereRaw("length(trim(c.origem_aceite_whatsapp)) > 0")
            .where((q) => q.whereNull('c.opt_out_whatsapp_em').orWhereRaw('c.aceite_whatsapp_em > c.opt_out_whatsapp_em'))
            .whereRaw("cp.payload_checkout->>'redirect_url' = ?", [origem + '/pagamento/retorno'])
            .whereRaw("cp.payload_checkout->'webhook'->>'url' = ?", [origem + '/api/v1/pagamentos/webhook/infinitepay'])
            .first('c.id as cliente_id', 'c.telefone', 'cr.id as conta_id');
        if (!cliente || normalizarTelefoneBaileys(cliente.telefone) !== numero) throw new Error('HOMOLOGACAO_CLIENTE_INELEGIVEL');
        const revisao = await db('cobrancas_pagamento').where({ conta_receber_id: cliente.conta_id, organizacao_id: e.organizacao_id })
            .whereNull('deletado_em').whereIn('status', ['CRIACAO_INCERTA', 'PAGO_EM_REVISAO']).first('id');
        if (revisao) throw new Error('HOMOLOGACAO_RECONCILIACAO_PENDENTE');
        const view = await pagamentosService.consultarCobranca({
            organizacaoId: e.organizacao_id, areaNegocioId: e.area_negocio_id, usuarioId: null,
        }, mensalidadeId);
        if (!view || view.id !== cobrancaId || view.status !== 'AGUARDANDO_PAGAMENTO' ||
            !view.checkout_url || !view.url_plataforma || !/^\/pagamento\/[A-Za-z0-9_-]{43}$/.test(view.url_plataforma) ||
            Number(view.valor) !== 1) throw new Error('HOMOLOGACAO_CHECKOUT_INELEGIVEL');
        return { clienteId: String(cliente.cliente_id), link: new URL(view.url_plataforma, origem).href };
    }
    const inicial = await carregar();
    const sessao = await consulta(e).first('pareada', 'pausada_em');
    if (!sessao?.pareada || sessao.pausada_em) throw new Error('HOMOLOGACAO_SESSAO_INDISPONIVEL');
    await iniciarBaileys(e, 'ROTINA');
    const s = sessoes.get(id(e));
    if (!s || s.modo !== 'ROTINA') throw new Error('HOMOLOGACAO_SESSAO_INDISPONIVEL');
    let mensagemId: string | undefined;
    try {
        const limite = Date.now() + 30_000;
        while (!s.encerrando && s.status !== 'CONECTADO' && Date.now() < limite) {
            await new Promise<void>((resolve) => setTimeout(resolve, 500));
        }
        if (s.encerrando || s.status !== 'CONECTADO' || !s.socket) throw new Error('HOMOLOGACAO_CONEXAO_INDISPONIVEL');
        s.enviando = true;
        mensagemId = await db.transaction(async (trx) => {
            const lease = await trx(tabela).where(e).where('lease_id', s.lease)
                .where('lease_ate', '>', trx.fn.now()).whereNull('pausada_em').forUpdate().first('lease_id');
            if (!lease) throw new Error('LEASE_PERDIDO');
            const anterior = await trx('mensagens').where(e).where({ mensalidade_id: mensalidadeId, tipo })
                .whereIn('status', ['RESULTADO_INCERTO', 'ENVIADA', 'ENTREGUE', 'LIDA']).first('id');
            if (anterior) throw new Error('HOMOLOGACAO_JA_REGISTRADA');
            const [m] = await trx('mensagens').insert({
                ...e, cliente_id: inicial.clienteId, mensalidade_id: mensalidadeId, canal: 'WHATSAPP',
                destinatario: numero, tipo, status: 'RESULTADO_INCERTO', provedor: 'BAILEYS',
                modo_processamento: 'BAILEYS', tentativa: 1, erro_codigo: 'ENVIO_INICIADO',
            }).returning('id');
            return m?.id as string | undefined;
        });
        if (!mensagemId) throw new Error('HOMOLOGACAO_REGISTRO_INDISPONIVEL');
        const final = await carregar();
        if (final.clienteId !== inicial.clienteId || final.link !== inicial.link || s.encerrando ||
            !(await consulta(e).where('lease_id', s.lease).where('lease_ate', '>', db.fn.now())
                .whereNull('pausada_em').first('lease_id'))) throw new Error('HOMOLOGACAO_ESTADO_ALTERADO');
        const msg = await s.socket.sendMessage(numero.slice(1) + '@s.whatsapp.net', {
            text: '[HOMOLOGAÇÃO ORBE] Teste autorizado de pagamento real de R$ 1,00. Link de teste: ' + final.link,
        });
        await s.gravacao;
        if (!msg?.key?.id) throw new Error('RESULTADO_INCERTO');
        await db('mensagens').where(e).where({ id: mensagemId, status: 'RESULTADO_INCERTO' })
            .update({ status: 'ENVIADA', identificador_externo: msg.key.id, enviado_em: db.fn.now(), erro_codigo: null });
        return { status: 'SUBMETIDO' };
    } catch (error) {
        if (mensagemId) {
            await consulta(e).update({ automatico_ativo: false, pausada_em: db.fn.now(), pausa_motivo: 'RESULTADO_TESTE_INCERTO' });
            throw new Error('HOMOLOGACAO_RESULTADO_INCERTO', { cause: error });
        }
        throw error;
    } finally {
        s.enviando = false;
        await encerrar(s);
    }
}
