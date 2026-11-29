/** Aceita os formatos armazenados pela aplicação, sem inferir DDD ou corrigir dígitos. */
export function normalizarTelefoneBaileys(telefone: unknown): string | null {
    if (typeof telefone !== 'string') return null;
    if (/^\+55[1-9]\d{9,10}$/.test(telefone)) return telefone;
    if (/^55[1-9]\d{9,10}$/.test(telefone)) return '+' + telefone;
    if (/^[1-9]\d{9,10}$/.test(telefone)) return '+55' + telefone;
    return null;
}
