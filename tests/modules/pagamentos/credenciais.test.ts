import assert from 'node:assert/strict';
import test from 'node:test';
import { cifrarSegredo, criarChaveiroPagamento, decifrarSegredo } from '../../../src/modules/pagamentos/credenciais.js';

const old = Buffer.alloc(32, 11).toString('base64');
const current = Buffer.alloc(32, 12).toString('base64');
const next = Buffer.alloc(32, 13).toString('base64');
const scope = 'cobranca:org:teste';

test('v1 continua legível com chave anterior; escrita padrão continua v1', () => {
    const legacy = cifrarSegredo('token-ficticio', old, scope);
    const ring = criarChaveiroPagamento(current, old);
    assert.equal(decifrarSegredo(legacy, ring, scope), 'token-ficticio');
    assert.throws(() => decifrarSegredo(legacy, current, scope));
    const fresh = cifrarSegredo('novo', ring, scope);
    assert.ok(fresh.startsWith('v1.'));
    assert.equal(decifrarSegredo(fresh, current, scope), 'novo');
    assert.throws(() => decifrarSegredo(fresh, old, scope));
});

test('v2 identifica a chave e preserva leitura após outra rotação', () => {
    const ring = criarChaveiroPagamento(current, old, true);
    const envelope = cifrarSegredo('teste', ring, scope);
    assert.match(envelope, /^v2\.[a-f0-9]{64}\./);
    assert.equal(decifrarSegredo(envelope, criarChaveiroPagamento(next, [current, old].join(','), true), scope), 'teste');
    assert.equal(decifrarSegredo(envelope, current, scope), 'teste');
    assert.throws(() => decifrarSegredo(envelope, next, scope));
    assert.throws(() => decifrarSegredo(envelope, ring, 'outra-organizacao'));
    const parts = envelope.split('.');
    parts[1] = '0'.repeat(64);
    assert.throws(() => decifrarSegredo(parts.join('.'), ring, scope));
});

test('rejeita configuração inválida, repetida ou sem chave atual', () => {
    assert.throws(() => criarChaveiroPagamento(current, current));
    assert.throws(() => criarChaveiroPagamento(current, 'invalid'));
    assert.throws(() => criarChaveiroPagamento(undefined, old));
    assert.throws(() => criarChaveiroPagamento(undefined, undefined, true));
    assert.throws(() => criarChaveiroPagamento(current, [old, old].join(',')));
    assert.doesNotThrow(() => criarChaveiroPagamento(undefined, undefined));
});
