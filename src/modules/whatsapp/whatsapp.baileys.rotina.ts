import db from '../../database/connection.js';
import AppError from '../../shared/errors/AppError.js';
import { env } from '../../configuration/env.js';
import { resolverOrigensCors } from '../../configuration/cors.js';
import { converterValorCentavos, formatarCentavos } from '../financeiro/financeiro.validator.js';
import { abacatePayService, pagamentosService } from '../pagamentos/pagamentos.routes.js';
import { dataSaoPaulo, resolverOrigemPlataforma } from '../pagamentos/pagamento.policy.js';
import { agendarHorarioLocal, agendarLembretesMensalidade } from './whatsapp.scheduler.js';
import { obterPropostaTemplate, renderizarTemplateCobranca } from './whatsapp.templates.js';
import type { SnapshotMensalidadeWhatsapp, TipoLembreteWhatsapp } from './whatsapp.contracts.js';
import { abrirBaileysRotina, escopoDemonstracao, type EscopoBaileys } from './whatsapp.baileys.demo.js';
import { janelaWhatsappAberta } from './whatsapp.janela.js';
import { checkoutSimuladoPermitido, LINK_CHECKOUT_SIMULADO, identificarMensagemSimulada } from './whatsapp.baileys.simulacao.js';
import { normalizarTelefoneBaileys } from './whatsapp.baileys.telefone.js';
import { estadoConciliacaoInfinitePay } from '../pagamentos/pagamentos.conciliacao.js';

type Tarefa = { id: string; cliente_id: string; mensalidade_id: string; lembrete_tipo: TipoLembreteWhatsapp; tentativas: number };
const provedor = 'BAILEYS';
const tarefas = (e: EscopoBaileys, fila: string) => db('tarefas_mensagem').where(e).where({ provedor_execucao: fila }).whereNull('deletado_em');
const iso = (d: Date | string) => d instanceof Date ? d.toISOString().slice(0, 10) : d.slice(0, 10);
function maisDias(dia: string, dias: number) {
    const d = new Date(dia + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + dias);
    return iso(d);
}
function clienteElegivel(e: EscopoBaileys, numero?: string, clienteTeste?: string) {
    const query = db('clientes as c')
        .join('clientes_areas as ca', 'ca.cliente_id', 'c.id')
        .join('areas_negocio as an', 'an.id', 'ca.area_negocio_id')
        .join('organizacoes as o', 'o.id', 'c.organizacao_id')
        .where({
            'c.organizacao_id': e.organizacao_id, 'ca.area_negocio_id': e.area_negocio_id,
            'an.organizacao_id': e.organizacao_id,
            'c.ativo': true, 'c.aceite_whatsapp': true, 'ca.ativo': true, 'an.ativo': true, 'o.ativo': true,
        })
        .whereNull('c.deletado_em').whereNull('ca.deletado_em').whereNull('an.deletado_em')
        .whereNotNull('c.aceite_whatsapp_em').whereNotNull('c.origem_aceite_whatsapp')
        .whereRaw("length(trim(c.origem_aceite_whatsapp)) > 0")
        .where((q) => q.whereNull('c.opt_out_whatsapp_em').orWhereRaw('c.aceite_whatsapp_em > c.opt_out_whatsapp_em'));
    if (numero) query.whereIn('c.telefone', [numero, numero.slice(1), numero.slice(3)]);
    if (clienteTeste) query.where('c.id', clienteTeste);
    return query;
}
export async function obterSnapshotBaileys(
    e: EscopoBaileys, mensalidadeId: string, simulacao: boolean,
    financeiro: Pick<typeof pagamentosService, 'repo' | 'consultarCobranca'> = pagamentosService,
    resolverOrigem = () => resolverOrigemPlataforma(process.env.WHATSAPP_BAILEYS_CHECKOUT_ORIGIN, resolverOrigensCors(env.CORS_ALLOWED_ORIGINS, env.NODE_ENV), env.NODE_ENV),
): Promise<SnapshotMensalidadeWhatsapp | null> {
    const contexto = { organizacaoId: e.organizacao_id, areaNegocioId: e.area_negocio_id, usuarioId: null };
    const conta = await financeiro.repo.conta(db, mensalidadeId, contexto)
        .whereNull('m.deletado_em').whereNull('cr.deletado_em').select('cr.cliente_id as cliente_id', 'm.atualizado_em as versao').first();
    if (!conta) return null;
    const extra = conta as typeof conta & { cliente_id: string; versao: Date | string };
    const total = converterValorCentavos(String(conta.valor_final));
    const soma = await db('pagamentos').where({ organizacao_id: e.organizacao_id, conta_receber_id: conta.conta_receber_id })
        .whereNull('deletado_em').sum({ total: 'valor' }).first();
    const pago = converterValorCentavos(String(soma?.total ?? '0'));
    const saldo = total - pago;
    const charge = await db('cobrancas_pagamento').where({ organizacao_id: e.organizacao_id, conta_receber_id: conta.conta_receber_id })
        .whereNull('deletado_em').orderBy('criado_em', 'desc').first('id', 'provedor', 'status', 'payload_checkout');
    const eventoPendente = await estadoConciliacaoInfinitePay(db, e.organizacao_id, conta.conta_receber_id);
    const revisao = Boolean(eventoPendente) || !!(await db('cobrancas_pagamento').where({ organizacao_id: e.organizacao_id, conta_receber_id: conta.conta_receber_id })
        .whereIn('status', ['PAGO_EM_REVISAO', 'CRIACAO_INCERTA']).first('id'));
    let situacao: SnapshotMensalidadeWhatsapp['situacao'] = conta.cancelado_em || conta.status_conta === 'CANCELADO' ? 'CANCELADO'
        : revisao ? 'RECONCILIACAO_PENDENTE'
        : conta.status_conta === 'PAGO' || saldo === 0n ? 'QUITADO'
        : pago > 0n ? 'PARCIAL' : 'ABERTO';
    if (saldo < 0n || (saldo > 0n && conta.status_conta !== 'PENDENTE' && situacao !== 'CANCELADO')) situacao = 'RECONCILIACAO_PENDENTE';
    let checkoutUrl: string | null = null;
    let checkoutValor: string | null = null;
    // Simulação não cria cobranças no financeiro, não consulta provedores e não substitui uma cobrança existente.
    if (simulacao) {
        if (!charge && ['ABERTO', 'PARCIAL'].includes(situacao) && saldo > 0n) {
            checkoutUrl = LINK_CHECKOUT_SIMULADO;
            checkoutValor = formatarCentavos(saldo);
        }
    } else if (charge && ['ABERTO', 'PARCIAL'].includes(situacao) && charge.status === 'AGUARDANDO_PAGAMENTO') {
        const view = charge.provedor === 'ABACATEPAY'
            ? await abacatePayService.consultarCobranca(contexto, mensalidadeId)
            : charge.provedor === 'INFINITEPAY' ? await financeiro.consultarCobranca(contexto, mensalidadeId) : null;
        if (view && view.id === charge.id && view.status === 'AGUARDANDO_PAGAMENTO' && view.checkout_url &&
            view.url_plataforma && /^\/pagamento\/[A-Za-z0-9_-]{43}$/.test(view.url_plataforma) &&
            converterValorCentavos(String(view.valor)) === saldo) {
            const origem = resolverOrigem();
            const callbacks = charge.payload_checkout;
            const origemCorreta = charge.provedor !== 'INFINITEPAY' ||
                (callbacks?.redirect_url === origem + '/pagamento/retorno' &&
                    callbacks?.webhook?.url === origem + '/api/v1/pagamentos/webhook/infinitepay');
            if (origem.startsWith('https://') && origemCorreta) {
                checkoutUrl = new URL(view.url_plataforma, origem).href;
                checkoutValor = formatarCentavos(saldo);
            }
        }
    }
    return { mensalidadeId, organizacaoId: e.organizacao_id, areaNegocioId: e.area_negocio_id,
        clienteId: extra.cliente_id, competencia: iso(conta.competencia), valorTotal: formatarCentavos(total),
        valorPago: formatarCentavos(pago), saldoAtual: formatarCentavos(saldo < 0n ? 0n : saldo), vencimentoEm: iso(conta.vencimento_em),
        situacao, checkoutUrl, checkoutValor, reconciliacaoPendente: situacao === 'RECONCILIACAO_PENDENTE', versao: String(extra.versao) };
}
async function cancelar(e: EscopoBaileys, t: Tarefa, motivo: string, fila: string) {
    await tarefas(e, fila).where({ id: t.id, status: 'PENDENTE' }).update({ status: 'CANCELADA', cancelado_em: db.fn.now(), motivo_cancelamento: motivo, codigo_resultado: motivo });
}
type ConfiguracaoRotina = EscopoBaileys & { limite_diario: number; lembrete_d1: boolean;
    lembrete_d0: boolean; lembrete_d3: boolean; cursor_mensalidade_id: string | null };

type DependenciasRotina = {
    snapshot: (e: EscopoBaileys, mensalidadeId: string, simulacao: boolean) => Promise<SnapshotMensalidadeWhatsapp | null>;
    abrir: typeof abrirBaileysRotina;
    agora: () => Date;
    origemConfigurada: () => boolean;
};
const dependenciasReais: DependenciasRotina = {
    snapshot: obterSnapshotBaileys,
    abrir: abrirBaileysRotina,
    agora: () => new Date(),
    origemConfigurada: () => Boolean(process.env.WHATSAPP_BAILEYS_CHECKOUT_ORIGIN),
};

// Internal function: HTTP always uses the real dependencies and global safety gates.
export async function executarEscopoBaileys(config: ConfiguracaoRotina, agora: Date, simulacao: boolean, deps: DependenciasRotina) {
    const org = config.organizacao_id;
    const area = config.area_negocio_id;
    const e: EscopoBaileys = { organizacao_id: org, area_negocio_id: area };
    const numero = escopoDemonstracao(e) ? '+' + (process.env.WHATSAPP_BAILEYS_DEMO_TEST_NUMBER ?? '') : undefined;
    const clienteTeste = simulacao ? process.env.WHATSAPP_BAILEYS_SIMULAR_CLIENTE_ID : undefined;
    const fila = simulacao ? 'BAILEYS_SIMULACAO' : provedor;
    if ((simulacao && (!checkoutSimuladoPermitido(process.env, e) || !clienteTeste || !numero)) ||
        (numero && !/^\+55[1-9]\d{9,10}$/.test(numero)) || (!simulacao && !deps.origemConfigurada())) {
        return { status: 'CONFIGURACAO_INCOMPLETA', enviadas: 0, incertas: 0 };
    }
    const dia = dataSaoPaulo(agora);
    const inicio = agendarHorarioLocal(dia, '00:00');
    const usadas = await db('mensagens').where(e).where({ provedor, canal: 'WHATSAPP' })
        .where('criado_em', '>=', inicio)
        .whereIn('status', ['RESULTADO_INCERTO', 'ENVIADA', 'ENTREGUE', 'LIDA'])
        .count({ total: '*' }).first();
    const restante = Math.min(5, Math.max(0, config.limite_diario - Number(usadas?.total ?? 0)));
    if (!restante) return { status: 'LIMITE_DIARIO', enviadas: 0, incertas: 0 };
    await tarefas(e, fila).where('status', 'PENDENTE').where('executar_em', '<', inicio)
        .update({ status: 'CANCELADA', cancelado_em: db.fn.now(), motivo_cancelamento: 'LEMBRETE_EXPIRADO' });
    const queryCandidatas = db('mensalidades as m').join('contas_receber as cr', 'cr.id', 'm.conta_receber_id')
        .where({ 'm.organizacao_id': org, 'm.area_negocio_id': area, 'cr.organizacao_id': org, 'cr.area_negocio_id': area, 'cr.status': 'PENDENTE' })
        .whereNull('m.deletado_em').whereNull('cr.deletado_em').whereNull('cr.cancelado_em')
        .whereExists(clienteElegivel(e, numero, clienteTeste).whereRaw('c.id = cr.cliente_id').select(db.raw('1')))
        .whereBetween('m.vencimento_em', [maisDias(dia, -3), maisDias(dia, 1)])
        .select('m.id').orderBy('m.id').limit(100);
    if (!simulacao && config.cursor_mensalidade_id) queryCandidatas.where('m.id', '>', config.cursor_mensalidade_id);
    const candidatas = await queryCandidatas;
    for (const mensalidade of candidatas) {
        const atual = await deps.snapshot(e, mensalidade.id, simulacao);
        if (!atual) continue;
        await agendarLembretesMensalidade(atual, {
            async inserirIgnorandoDuplicadas(novas) {
                const inseridas = await db('tarefas_mensagem').insert(novas.map((n) => ({ ...n, provedor_execucao: fila, ...(simulacao ? { tipo: 'WHATSAPP_TESTE_COBRANCA_' + n.lembrete_tipo } : {}) })))
                    .onConflict().ignore().returning('id');
                return inseridas.length;
            },
        }, inicio);
    }
    if (!simulacao && (candidatas.length || config.cursor_mensalidade_id)) {
        await db('whatsapp_baileys_sessoes').where(e)
            .update({ cursor_mensalidade_id: candidatas.at(-1)?.id ?? null });
    }
    const habilitados = [config.lembrete_d1 && 'D-1', config.lembrete_d0 && 'D0', config.lembrete_d3 && 'D+3'].filter(Boolean);
    if (!habilitados.length) return { status: 'SEM_LEMBRETES_ATIVOS', enviadas: 0, incertas: 0 };
    const consultaPendentes = tarefas(e, fila).where('status', 'PENDENTE').whereIn('lembrete_tipo', habilitados);
    if (clienteTeste) consultaPendentes.where('cliente_id', clienteTeste);
    const pendentes = await consultaPendentes
        .whereBetween('executar_em', [inicio, agora])
        .orderBy('executar_em').orderBy('id').limit(restante)
        .select('id', 'cliente_id', 'mensalidade_id', 'lembrete_tipo', 'tentativas') as Tarefa[];
    if (!pendentes.length) return { status: 'SEM_PENDENCIAS', enviadas: 0, incertas: 0 };
    const sessao = await deps.abrir(e);
    let enviadas = 0;
    let incertas = 0;
    try {
        for (const t of pendentes) {
            if (!janelaWhatsappAberta(deps.agora())) break;
            const cliente = await clienteElegivel(e, numero, clienteTeste).where('c.id', t.cliente_id)
                .first('c.nome', 'c.telefone', 'o.nome as empresa');
            if (!cliente) { await cancelar(e, t, 'CONSENTIMENTO_OU_DESTINO_INVALIDO', fila); continue; }
            const destinatario = normalizarTelefoneBaileys(cliente.telefone);
            if (!destinatario || (numero && destinatario !== numero)) {
                await cancelar(e, t, 'TELEFONE_INVALIDO', fila); continue;
            }
            const atual = await deps.snapshot(e, t.mensalidade_id, simulacao);
            if (!atual || atual.clienteId !== t.cliente_id || ['QUITADO', 'CANCELADO'].includes(atual.situacao)) {
                await tarefas(e, fila).where({ mensalidade_id: t.mensalidade_id, status: 'PENDENTE' })
                    .update({ status: 'CANCELADA', cancelado_em: db.fn.now(), motivo_cancelamento: 'MENSALIDADE_INELEGIVEL' });
                continue;
            }
            const dias = { 'D-1': -1, 'D0': 0, 'D+3': 3 }[t.lembrete_tipo];
            if (dias === undefined || maisDias(atual.vencimentoEm, dias) !== dia) {
                await cancelar(e, t, 'DATA_LEMBRETE_DIVERGENTE', fila); continue;
            }
            if (!atual.checkoutUrl || atual.reconciliacaoPendente || atual.checkoutValor !== atual.saldoAtual) continue;
            const modelo = obterPropostaTemplate(t.lembrete_tipo);
            if (!modelo) continue;
            const moeda = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
            const valor = moeda.format(Number(atual.valorTotal));
            const saldo = moeda.format(Number(atual.saldoAtual));
            const mensagemRenderizada = renderizarTemplateCobranca(modelo.conteudo, { cliente: cliente.nome, empresa: cliente.empresa,
                competencia: atual.competencia, valor, saldo, vencimento: atual.vencimentoEm.split('-').reverse().join('/'), link_pagamento: atual.checkoutUrl });
            const texto = simulacao ? identificarMensagemSimulada(mensagemRenderizada) : mensagemRenderizada;
            // Marca resultado incerto ANTES do envio. Uma queda do servidor nunca dispara
            // automaticamente uma segunda mensagem da mesma tarefa.
            const mensagemId = await db.transaction(async (trx) => {
                const n = await trx('tarefas_mensagem').where(e).where({ id: t.id, status: 'PENDENTE', provedor_execucao: fila })
                    .update({ status: 'RESULTADO_INCERTO', tentativas: db.raw('tentativas + 1'), ultima_tentativa_em: trx.fn.now(), resultado_incerto_em: trx.fn.now(), codigo_resultado: 'ENVIO_INICIADO' });
                if (!n) return null;
                const [mensagem] = await trx('mensagens').insert({ ...e, tarefa_mensagem_id: t.id, cliente_id: t.cliente_id,
                    mensalidade_id: t.mensalidade_id, canal: 'WHATSAPP', destinatario, tipo: (simulacao ? 'WHATSAPP_TESTE_COBRANCA_' : 'WHATSAPP_COBRANCA_') + t.lembrete_tipo,
                    status: 'RESULTADO_INCERTO', provedor, modo_processamento: fila, tentativa: t.tentativas + 1, erro_codigo: 'ENVIO_INICIADO' }).returning('id');
                return mensagem?.id as string | undefined;
            });
            if (!mensagemId) continue;
            try {
                const clienteFinal = await clienteElegivel(e, destinatario, clienteTeste)
                    .where('c.id', t.cliente_id).first('c.id');
                const saldoFinal = await deps.snapshot(e, t.mensalidade_id, simulacao);
                if (!clienteFinal || !saldoFinal || saldoFinal.clienteId !== t.cliente_id ||
                    !['ABERTO', 'PARCIAL'].includes(saldoFinal.situacao) ||
                    saldoFinal.saldoAtual !== atual.saldoAtual || saldoFinal.checkoutUrl !== atual.checkoutUrl) {
                    await db.transaction(async (trx) => {
                        await trx('mensagens').where(e).where({ id: mensagemId, status: 'RESULTADO_INCERTO' })
                            .update({ status: 'CANCELADA', erro_codigo: 'ESTADO_ALTERADO_ANTES_DO_ENVIO' });
                        await trx('tarefas_mensagem').where(e).where({ id: t.id, status: 'RESULTADO_INCERTO' })
                            .update({ status: 'CANCELADA', cancelado_em: trx.fn.now(), codigo_resultado: 'ESTADO_ALTERADO_ANTES_DO_ENVIO' });
                    });
                    continue;
                }
                if (simulacao && !checkoutSimuladoPermitido(process.env, e)) throw new Error('SIMULACAO_BLOQUEADA');
                const externo = await sessao.enviar(destinatario, texto);
                await db.transaction(async (trx) => {
                    await trx('mensagens').where(e).where({ id: mensagemId, status: 'RESULTADO_INCERTO' })
                        .update({ status: 'ENVIADA', identificador_externo: externo, enviado_em: trx.fn.now(), erro_codigo: null });
                    await trx('tarefas_mensagem').where(e).where({ id: t.id, status: 'RESULTADO_INCERTO', provedor_execucao: fila })
                        .update({ status: 'ENVIADA', codigo_resultado: null, resultado_incerto_em: null });
                });
                enviadas++;
            } catch {
                incertas++;
                await db('whatsapp_baileys_sessoes').where(e).update({
                    pausada_em: db.fn.now(), pausa_motivo: 'RESULTADO_ENVIO_INCERTO', automatico_ativo: false,
                });
                break; // pausa diante de resultado incerto; sem tentativa automática
            }
        }
    } finally { await sessao.encerrar(); }
    return { status: 'CONCLUIDA', enviadas, incertas };
}

export async function executarRotinaBaileys() {
    if (process.env.WHATSAPP_BAILEYS_AUTOMATIC_ENABLED !== 'true' || env.NODE_ENV === 'test') {
        return { status: 'DESABILITADA', enviadas: 0, incertas: 0 };
    }
    const simulacao = process.env.WHATSAPP_BAILEYS_SIMULAR_CHECKOUT === 'true';
    const escopoSimulado = { organizacao_id: process.env.WHATSAPP_BAILEYS_DEMO_ORG_ID ?? '', area_negocio_id: process.env.WHATSAPP_BAILEYS_DEMO_AREA_ID ?? '' };
    if (simulacao && !checkoutSimuladoPermitido(process.env, escopoSimulado)) {
        return { status: 'SIMULACAO_BLOQUEADA', enviadas: 0, incertas: 0 };
    }
    const agora = new Date();
    if (!janelaWhatsappAberta(agora)) return { status: 'FORA_DA_JANELA', enviadas: 0, incertas: 0 };
    const consultaEscopos = db('whatsapp_baileys_sessoes')
        .where({ automatico_ativo: true, pareada: true }).whereNull('pausada_em')
        .whereNotNull('estado_cifrado').orderBy('ultima_rotina_em', 'asc').limit(10);
    if (simulacao) consultaEscopos.where(escopoSimulado);
    const escopos = await consultaEscopos.select<ConfiguracaoRotina[]>('organizacao_id', 'area_negocio_id', 'limite_diario',
            'lembrete_d1', 'lembrete_d0', 'lembrete_d3', 'cursor_mensalidade_id');
    let enviadas = 0;
    let incertas = 0;
    let processados = 0;
    let falhas = 0;
    for (const config of escopos) {
        if (!escopoDemonstracao(config) && (process.env.WHATSAPP_BAILEYS_MULTI_TENANT_ENABLED !== 'true' ||
            process.env.WHATSAPP_BAILEYS_REAL_SEND_ENABLED !== 'true')) continue;
        if (Date.now() - agora.getTime() > 75_000) break;
        const e: EscopoBaileys = { organizacao_id: config.organizacao_id, area_negocio_id: config.area_negocio_id };
        try {
            const resultado = await executarEscopoBaileys(config, new Date(), simulacao, dependenciasReais);
            enviadas += resultado.enviadas;
            incertas += resultado.incertas;
            if (resultado.status === 'CONFIGURACAO_INCOMPLETA') falhas++;
        } catch (error) {
            falhas++;
            if (!(error instanceof AppError && error.code === 'BAILEYS_SESSAO_OCUPADA')) {
                await db('whatsapp_baileys_sessoes').where(e)
                    .update({ pausada_em: db.fn.now(), pausa_motivo: 'FALHA_ROTINA', automatico_ativo: false });
            }
        } finally {
            await db('whatsapp_baileys_sessoes').where(e).update({ ultima_rotina_em: db.fn.now() });
            processados++;
        }
    }
    return { status: falhas || incertas ? 'CONCLUIDA_COM_FALHAS' : 'CONCLUIDA', enviadas, incertas, processados, falhas };
}
