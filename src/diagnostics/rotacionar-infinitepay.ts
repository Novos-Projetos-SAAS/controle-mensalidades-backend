import { env } from '../configuration/env.js';
import { criarChaveiroPagamento } from '../modules/pagamentos/credenciais.js';
import { rotacionarCredenciaisInfinitePay } from '../modules/pagamentos/credenciais.rotacao.js';

async function main() {
    const args = process.argv.slice(2);
    const org = args.find((arg) => arg.startsWith('--org='))?.slice(6);
    const aplicar = args.includes('--apply');
    const dryRun = args.includes('--dry-run');
    const host = args.find((arg) => arg.startsWith('--host='))?.slice(7);
    if (!org || !host || aplicar === dryRun || env.NODE_ENV !== 'development' ||
        (aplicar && !args.includes('--confirm=INFINITEPAY-ROTACAO-DESENV'))) {
        throw new Error('ROTACAO_ARGUMENTOS_INVALIDOS');
    }
    if (!env.DATABASE_URL || new URL(env.DATABASE_URL).hostname !== host)
        throw new Error('ROTACAO_BANCO_INVALIDO');
    if (!env.INFINITEPAY_ENCRYPTION_KEY || env.INFINITEPAY_ENCRYPTION_VERSIONED_WRITES !== 'true')
        throw new Error('ROTACAO_CHAVEIRO_INVALIDO');
    const ring = criarChaveiroPagamento(env.INFINITEPAY_ENCRYPTION_KEY, env.INFINITEPAY_ENCRYPTION_PREVIOUS_KEYS, true);
    const { default: db } = await import('../database/connection.js');
    try {
        const resultado = await rotacionarCredenciaisInfinitePay(db, org, ring, aplicar);
        console.log({ modo: aplicar ? 'apply' : 'dry-run', ...resultado });
        if (resultado.ilegiveis) process.exitCode = 1;
    } finally {
        await db.destroy();
    }
}

main().catch(() => {
    console.error('Rotação interrompida. Confira ambiente, argumentos, chaveiro e destino; nenhum segredo será exibido.');
    process.exitCode = 1;
});
