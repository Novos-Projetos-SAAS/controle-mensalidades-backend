import assert from 'node:assert/strict';
import test from 'node:test';
import { autorizarRotina } from '../../../src/modules/financeiro/financeiro.agenda.js';

test('agendador exige Bearer completo e segredo de pelo menos 32 caracteres', () => {
    const segredo = 's'.repeat(32);
    assert.equal(autorizarRotina(`Bearer ${segredo}`, segredo), true);
    assert.equal(autorizarRotina(`Bearer ${'x'.repeat(32)}`, segredo), false);
    assert.equal(autorizarRotina(segredo, segredo), false);
    assert.equal(autorizarRotina(`Bearer ${segredo}`, 'curto'), false);
    assert.equal(autorizarRotina(undefined, segredo), false);
});
