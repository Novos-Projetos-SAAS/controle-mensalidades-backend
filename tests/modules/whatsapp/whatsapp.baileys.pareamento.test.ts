import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sessaoPareada } from '../../../src/modules/whatsapp/whatsapp.baileys.pareamento.js';

test('pareamento QR confirmado não depende de creds.registered', () => {
    const creds = { registered: false, me: { id: '5500000000000:1@s.whatsapp.net' } };
    assert.equal(sessaoPareada(true, creds.me), true);
});

test('identidade sem confirmação de abertura não habilita rotina', () => {
    assert.equal(sessaoPareada(false, { id: '5500000000000:1@s.whatsapp.net' }), false);
});

test('não considera pareada uma sessão sem identidade autenticada', () => {
    assert.equal(sessaoPareada(true, undefined), false);
    assert.equal(sessaoPareada(true, { id: '' }), false);
    assert.equal(sessaoPareada(true, { id: ' ' }), false);
});
