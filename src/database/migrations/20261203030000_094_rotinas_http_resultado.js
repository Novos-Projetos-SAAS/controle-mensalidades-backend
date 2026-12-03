/** @param {import('knex').Knex} knex */
export async function up(knex) {
    await knex.schema.alterTable('rotinas_http_execucoes', (table) => {
        table.uuid('ultima_execucao_id');
        table.timestamp('concluida_em', { useTz: true });
    });
}

/** @param {import('knex').Knex} knex */
export async function down(knex) {
    await knex.schema.alterTable('rotinas_http_execucoes', (table) => {
        table.dropColumn(['ultima_execucao_id', 'concluida_em']);
    });
}
