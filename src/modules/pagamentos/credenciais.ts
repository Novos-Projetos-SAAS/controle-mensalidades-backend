import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import AppError from '../../shared/errors/AppError.js';

export type ChaveiroPagamento = {
    readonly atual: string | undefined;
    readonly anteriores: readonly string[];
    readonly versionar: boolean;
};
export type ChavePagamento = string | undefined | ChaveiroPagamento;

function erroChave(): AppError {
    return new AppError(
        'Criptografia InfinitePay não configurada.',
        503,
        'INFINITEPAY_CHAVE_INVALIDA',
    );
}

function erroCredencial(): AppError {
    return new AppError(
        'Credencial InfinitePay indisponível.',
        503,
        'INFINITEPAY_CREDENCIAL_INVALIDA',
    );
}

function material(chave: string | undefined): Buffer {
    if (typeof chave !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(chave)) throw erroChave();
    const decoded = Buffer.from(chave, 'base64');
    if (decoded.length !== 32 || decoded.toString('base64') !== chave) throw erroChave();
    return decoded;
}

function chaveiro(chave: ChavePagamento): ChaveiroPagamento {
    return typeof chave === 'object'
        ? chave
        : { atual: chave, anteriores: [], versionar: false };
}

export function criarChaveiroPagamento(
    atual: string | undefined,
    anteriores: string | undefined,
    versionar = false,
): ChaveiroPagamento {
    const lista = anteriores ? anteriores.split(',').map((item) => item.trim()) : [];
    if (lista.length > 8 || new Set(lista).size !== lista.length || (atual && lista.includes(atual)))
        throw erroChave();
    if (atual !== undefined || lista.length || versionar) material(atual);
    lista.forEach(material);
    return Object.freeze({ atual, anteriores: Object.freeze(lista), versionar });
}

export function validarChaveEncriptacao(chave: ChavePagamento): Buffer {
    return material(chaveiro(chave).atual);
}

function identificador(key: Buffer): string {
    return createHash('sha256').update('orbe:infinitepay:key-id:').update(key).digest('hex');
}

function aad(scope: string, id?: string): Buffer {
    if (!scope) throw new Error('scope');
    return Buffer.from(id ? `infinitepay:v2:${id}:${scope}` : `infinitepay:v1:${scope}`, 'utf8');
}

export function cifrarSegredo(value: string, chave: ChavePagamento, scope: string): string {
    const ring = chaveiro(chave);
    const key = validarChaveEncriptacao(chave);
    try {
        if (!value) throw new Error('secret');
        const iv = randomBytes(12);
        const id = ring.versionar ? identificador(key) : undefined;
        const cipher = createCipheriv('aes-256-gcm', key, iv);
        cipher.setAAD(aad(scope, id));
        const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
        return [
            ...(id ? ['v2', id] : ['v1']),
            iv.toString('base64url'),
            cipher.getAuthTag().toString('base64url'),
            encrypted.toString('base64url'),
        ].join('.');
    } catch {
        throw erroCredencial();
    }
}

function decode(value: string): Buffer {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('encoding');
    const decoded = Buffer.from(value, 'base64url');
    if (decoded.toString('base64url') !== value) throw new Error('encoding');
    return decoded;
}

export function decifrarSegredo(value: string, chave: ChavePagamento, scope: string): string {
    try {
        const ring = chaveiro(chave);
        const keys = [material(ring.atual), ...ring.anteriores.map(material)];
        const [version, ...parts] = value.split('.');
        if (version !== 'v1' && version !== 'v2') throw new Error('envelope');
        const id = version === 'v2' ? parts.shift() : undefined;
        if (version === 'v2' && (!id || !/^[a-f0-9]{64}$/.test(id))) throw new Error('envelope');
        const [iv, tag, ciphertext, ...extra] = parts;
        if (!iv || !tag || !ciphertext || extra.length) throw new Error('envelope');
        const ivBytes = decode(iv);
        const tagBytes = decode(tag);
        const encrypted = decode(ciphertext);
        if (ivBytes.length !== 12 || tagBytes.length !== 16) throw new Error('envelope');
        for (const key of keys) {
            if (id && identificador(key) !== id) continue;
            try {
                const decipher = createDecipheriv('aes-256-gcm', key, ivBytes);
                decipher.setAAD(aad(scope, id));
                decipher.setAuthTag(tagBytes);
                return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
            } catch {
                // Legacy envelopes do not identify their key. Try only explicitly configured keys.
            }
        }
    } catch {
        // Never expose key material, ciphertext or OpenSSL errors.
    }
    throw erroCredencial();
}
