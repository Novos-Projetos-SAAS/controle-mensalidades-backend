/** @param {import('knex').Knex} knex */
export async function up(knex) {
    await knex.schema.alterTable('whatsapp_baileys_sessoes', (table) => {
        table.boolean('automatico_ativo').notNullable().defaultTo(false);
        table.boolean('lembrete_d1').notNullable().defaultTo(true);
        table.boolean('lembrete_d0').notNullable().defaultTo(true);
        table.boolean('lembrete_d3').notNullable().defaultTo(true);
        table.integer('limite_diario').notNullable().defaultTo(20);
        table.timestamp('pausada_em', { useTz: true });
        table.string('pausa_motivo', 80);
        table.string('numero_conectado', 20);
        table.timestamp('ultima_rotina_em', { useTz: true });
        table.uuid('cursor_mensalidade_id');
    });
    await knex.raw('DROP INDEX uq_tarefas_whatsapp_ciclo_lembrete');
    await knex.raw(`CREATE UNIQUE INDEX uq_tarefas_whatsapp_ciclo_lembrete_provedor
        ON tarefas_mensagem (organizacao_id, area_negocio_id, cliente_id, mensalidade_id,
            lembrete_tipo, ciclo_financeiro, COALESCE(provedor_execucao, 'META_CLOUD_API'))
        WHERE mensalidade_id IS NOT NULL AND lembrete_tipo IS NOT NULL AND ciclo_financeiro IS NOT NULL`);
    await knex.raw(`ALTER TABLE whatsapp_baileys_sessoes
        ADD CONSTRAINT whatsapp_baileys_limite_diario_valido CHECK (limite_diario BETWEEN 1 AND 100)`);
    await knex.schema.createTable('rotinas_http_execucoes', (table) => {
        table.string('nome', 80).primary();
        table.uuid('lease_id');
        table.timestamp('lease_ate', { useTz: true });
        table.string('ultimo_status', 40);
        table.timestamp('ultima_execucao_em', { useTz: true });
    });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
    const existe = await knex('tarefas_mensagem').where('provedor_execucao', 'BAILEYS').first('id');
    if (existe) throw new Error('Rollback bloqueado: existem tarefas Baileys. Preserve o histórico.');
    await knex.schema.dropTable('rotinas_http_execucoes');
    await knex.raw('DROP INDEX uq_tarefas_whatsapp_ciclo_lembrete_provedor');
    await knex.raw(`CREATE UNIQUE INDEX uq_tarefas_whatsapp_ciclo_lembrete
        ON tarefas_mensagem (organizacao_id, area_negocio_id, cliente_id, mensalidade_id,
            lembrete_tipo, ciclo_financeiro)
        WHERE mensalidade_id IS NOT NULL AND lembrete_tipo IS NOT NULL AND ciclo_financeiro IS NOT NULL`);
    await knex.raw('ALTER TABLE whatsapp_baileys_sessoes DROP CONSTRAINT whatsapp_baileys_limite_diario_valido');
    await knex.schema.alterTable('whatsapp_baileys_sessoes', (table) => {
        table.dropColumn(['automatico_ativo', 'lembrete_d1', 'lembrete_d0', 'lembrete_d3',
            'limite_diario', 'pausada_em', 'pausa_motivo', 'numero_conectado',
            'ultima_rotina_em', 'cursor_mensalidade_id']);
    });
}
