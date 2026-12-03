import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { classifyProduct, loadBrands, parseBrands } from './brands';

const rules = parseBrands('# comentário\nnike = 20\njbl\nlevi\'s\napple\niphone\nsamsung\n', 15);

test('marca no texto ganha o bônus (padrão ou próprio)', () => {
  assert.deepEqual(classifyProduct(rules, 'Tênis Nike Revolution 7 De R$399 Por R$239'), {
    brand: 'nike',
    bonus: 20,
    clothing: true,
  });
  assert.deepEqual(classifyProduct(rules, 'Fone JBL Tune 520BT'), { brand: 'jbl', bonus: 15, clothing: false });
  assert.equal(classifyProduct(rules, "Calça Levi's 511 Slim").brand, "levi's");
  assert.equal(classifyProduct(rules, '/tenis-nike-revolution-7/p/MLB123').brand, 'nike');
});

test('marca só citada não conta', () => {
  assert.equal(classifyProduct(rules, 'Capinha compatível com iPhone 15').brand, null);
  assert.equal(classifyProduct(rules, 'Capa para Samsung Galaxy A15').brand, null);
  assert.equal(classifyProduct(rules, 'Capinha iPhone 15 Pro').brand, null);
  assert.equal(classifyProduct(rules, 'Tênis estilo Nike').brand, null);
  assert.equal(classifyProduct(rules, 'Película de vidro para iPhone').brand, null);
  assert.equal(classifyProduct(rules, 'Smartphone Samsung Galaxy A56 com capa').brand, 'samsung');
});

test('palavra inteira: "applebee" não é "apple"; roupa sem marca é genérica', () => {
  assert.equal(classifyProduct(rules, 'Cupom Applebee').brand, null);
  assert.deepEqual(classifyProduct(rules, 'Kit 5 Camisetas Básicas Masculinas'), {
    brand: null,
    bonus: 0,
    clothing: true,
  });
  assert.equal(classifyProduct(rules, 'Air Fryer 4L Preta').clothing, false);
});

test('cria o arquivo com a lista inicial e relê quando ele muda', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brands-'));
  const file = path.join(dir, 'sub', 'marcas.txt');
  assert.ok(loadBrands(file).some((rule) => rule.name === 'nike'));
  fs.writeFileSync(file, 'marca x = 7\n');
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(file, future, future);
  assert.deepEqual(
    loadBrands(file).map((rule) => [rule.name, rule.bonus]),
    [['marca x', 7]],
  );
  fs.rmSync(dir, { recursive: true, force: true });
});
