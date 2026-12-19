import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { loadDailyCaps, matchCategory, parseDailyCaps } from './daily-caps';

test('lê nome, limite e termos; reconhece pelo texto e pelo link', () => {
  const caps = parseDailyCaps('# comentário\nperfume: 6 | perfume* | lattafa | eau de\n');
  assert.equal(caps.length, 1);
  assert.equal(caps[0].limit, 6);
  assert.equal(matchCategory(caps, 'Perfume Asad Lattafa 100ml')?.name, 'perfume');
  assert.equal(matchCategory(caps, 'Asad EAU DE Parfum')?.name, 'perfume');
  assert.equal(matchCategory(caps, 'oferta', '/kit-perfumes-arabes/p/MLB1')?.name, 'perfume');
  assert.equal(matchCategory(caps, 'Tênis Nike Court Vision'), null);
});

test('linha fora do formato é ignorada sem derrubar as outras', (t) => {
  t.mock.method(console, 'warn', () => {});
  const caps = parseDailyCaps('perfume 6 perfume*\nrelogio: 2 | relogio*');
  assert.deepEqual(
    caps.map((c) => c.name),
    ['relogio'],
  );
});

test('cria o arquivo com perfume: 6 quando não existe', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'caps-'));
  const file = path.join(dir, 'limites-diarios.txt');
  const caps = loadDailyCaps(file);
  assert.equal(caps[0]?.name, 'perfume');
  assert.equal(caps[0]?.limit, 6);
  assert.ok(fs.readFileSync(file, 'utf8').includes('perfume: 6'));
});

test('modelo padrão: reconhece perfume e beleza sem pegar ar-condicionado, sofá colonial, in natura ou tinta', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'caps-')), 'limites-diarios.txt');
  const caps = loadDailyCaps(file);
  const category = (text: string) => matchCategory(caps, text)?.name ?? null;
  assert.equal(category('Perfume Lattafa Asad 100ml'), 'perfume');
  assert.equal(category('Natura Kaiak Colônia 100ml'), 'perfume');
  assert.equal(category('Shampoo Wella Fusion 1L'), 'beleza');
  assert.equal(category("L'Oréal Paris Elseve Óleo Extraordinário"), 'beleza');
  assert.equal(category('Kit Shampoo e Condicionador Siàge'), 'beleza');
  assert.equal(category('Ar Condicionador Split Inverter 12000 BTUs'), null);
  assert.equal(category('Sofá Colonial 3 Lugares'), null);
  assert.equal(category('Frutas in natura 1kg'), null);
  assert.equal(category('Tinta Esmalte Sintético 3,6L'), null);
});
