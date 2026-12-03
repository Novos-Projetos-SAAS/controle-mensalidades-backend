import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizarTelefoneBaileys } from '../../../src/modules/whatsapp/whatsapp.baileys.telefone.js';

test('normaliza telefone nacional cadastrado e preserva DDI', () => {
    for (const valor of ['11999999999', '5511999999999', '+5511999999999']) assert.equal(normalizarTelefoneBaileys(valor), '+5511999999999');
    assert.equal(normalizarTelefoneBaileys('55999999999'), '+5555999999999');
    assert.equal(normalizarTelefoneBaileys('1133333333'), '+551133333333');
});

test('não tenta adivinhar números incompletos ou estrangeiros', () => {
    for (const valor of [null, '', '999999999', '+14155552671', '011999999999', 'telefone']) assert.equal(normalizarTelefoneBaileys(valor), null);
});
