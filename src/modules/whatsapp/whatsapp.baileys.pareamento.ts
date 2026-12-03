/** Uma identidade autenticada e a confirmação de abertura são necessárias.
 * O sinal registered da biblioteca não é o indicador do pareamento por QR.
 */
export function sessaoPareada(confirmada: boolean, identidade?: { id?: string } | null): boolean {
    return confirmada && typeof identidade?.id === 'string' && identidade.id.trim().length > 0;
}
