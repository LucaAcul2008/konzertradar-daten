/**
 * Tests für die Namen, die aus Konzerttiteln gewonnen werden.
 *
 * Laufen ohne Netz:  node --test
 */
const test = require('node:test');
const assert = require('node:assert');

const { kandidat, alternativen } = require('./kuenstler_index.js');

test('„Schlager" allein ist kein Künstler', () => {
  assert.strictEqual(kandidat('Schlager - Die Party'), null);
  assert.deepStrictEqual(alternativen('Schlager & Spaß mit Andy Borg'), []);
});

test('„Live" am Ende fällt nur als Ausweichname weg', () => {
  assert.strictEqual(kandidat('Nockis Live'), 'Nockis Live');
  assert.deepStrictEqual(alternativen('Nockis Live'), ['Nockis']);
});

test('Gekürzt wird weiter von hinten', () => {
  assert.deepStrictEqual(alternativen('Pizzera & Jaus & folkshilfe'), ['Pizzera & Jaus', 'Pizzera']);
  assert.deepStrictEqual(alternativen('Wanda'), []);
});
