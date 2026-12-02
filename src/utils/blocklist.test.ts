import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { findBlockedTerm, loadBlocklist, parseBlocklist } from './blocklist';

test('palavra inteira, sem acento e sem diferenciar maiúsculas', () => {
  const rules = parseBlocklist('# comentário\nbarraca\nrelógio\n');
  assert.equal(findBlockedTerm(rules, 'Barraca de Camping Iglu 4 Pessoas'), 'barraca');
  assert.equal(findBlockedTerm(rules, 'RELOGIO Poedagar'), 'relógio');
  assert.equal(findBlockedTerm(rules, 'Barracas em promoção'), null);
  assert.equal(findBlockedTerm(rules, 'Tênis Olympikus'), null);
});

test('prefixo com * e expressão com várias palavras', () => {
  const rules = parseBlocklist('barraca*\ncapa de celular');
  assert.equal(findBlockedTerm(rules, '2 barracas'), 'barraca*');
  assert.equal(findBlockedTerm(rules, 'Capa-de-Celular iPhone'), 'capa de celular');
  assert.equal(findBlockedTerm(rules, 'capa para celular'), null);
});

test('nome do produto no caminho do link', () => {
  const rules = parseBlocklist('barraca');
  assert.equal(findBlockedTerm(rules, '/barraca-camping-iglu-4-pessoas/p/MLB123'), 'barraca');
});

test('cria o arquivo de exemplo e relê quando ele muda', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blocklist-'));
  const file = path.join(dir, 'sub', 'palavras.txt');
  assert.deepEqual(loadBlocklist(file), []);
  assert.ok(fs.existsSync(file));
  fs.appendFileSync(file, 'barraca\n');
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(file, future, future);
  assert.equal(findBlockedTerm(loadBlocklist(file), 'barraca'), 'barraca');
  fs.rmSync(dir, { recursive: true, force: true });
});
