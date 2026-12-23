import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  brasiliaTime,
  CUTOFF_MINUTE,
  inviteMinute,
  parseInvites,
  pickInvite,
  sendDueInvite,
  WINDOW_LENGTH_MINUTES,
  WINDOW_START_MINUTE,
} from './daily-invite';

const CONTENT = '# comentário\r\nlink: https://example.com/g\r\nOi\r\n{link}\r\n---\r\nTchau {link}\r\n---\r\n';
const DATE = '2026-12-22';
/** Instante em que são `minute` minutos do dia em Brasília (UTC-3). */
const at = (minute: number, date = DATE) => new Date(Date.parse(`${date}T03:00:00Z`) + minute * 60_000);

test('separa as mensagens e troca {link}', () => {
  assert.deepEqual(parseInvites(CONTENT), [['Oi\nhttps://example.com/g'], ['Tchau https://example.com/g']]);
});

test('hashtag no início da linha faz parte da mensagem', () => {
  assert.deepEqual(parseInvites('# topo\nlink: https://example.com/g\nOi\n#promo'), [['Oi\n#promo']]);
});

test('o texto depois de === sai como segunda mensagem em todos os dias', () => {
  assert.deepEqual(parseInvites('link: https://example.com/g\nA\n---\nB\n===\nEntra: {link}\n'), [
    ['A', 'Entra: https://example.com/g'],
    ['B', 'Entra: https://example.com/g'],
  ]);
});

test('sem link válido fica desligado', () => {
  assert.deepEqual(parseInvites('Oi {link}'), []);
  assert.deepEqual(parseInvites('link:\nOi {link}'), []);
  assert.equal(pickInvite([], DATE), undefined);
});

test('usa o horário de Brasília, inclusive na virada do dia', () => {
  assert.deepEqual(brasiliaTime(new Date('2026-12-23T01:30:00Z')), { date: DATE, minute: 22 * 60 + 30 });
  assert.deepEqual(brasiliaTime(new Date('2026-12-22T03:00:00Z')), { date: DATE, minute: 0 });
});

test('o horário fica na janela e varia entre os dias', () => {
  const minutes = Array.from({ length: 60 }, (_, i) => inviteMinute(brasiliaTime(at(i * 1440)).date));
  assert.ok(minutes.every((m) => m >= WINDOW_START_MINUTE && m < WINDOW_START_MINUTE + WINDOW_LENGTH_MINUTES));
  assert.ok(new Set(minutes).size > 20);
});

test('o rodízio passa por todas as mensagens em ordem', () => {
  const messages = ['a', 'b', 'c'];
  const picked = ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02'].map((date) => pickInvite(messages, date));
  assert.equal(new Set(picked.slice(0, 3)).size, 3);
  assert.equal(picked[3], picked[0]);
});

test('envia uma vez por dia, só na hora e com o WhatsApp conectado', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-invite-'));
  const file = path.join(dir, 'convite.txt');
  const state = path.join(dir, 'ultimo.txt');
  const sent: string[] = [];
  const run = (now: Date, ready = true) => sendDueInvite((text) => sent.push(text), () => ready, now, file, state);
  const due = inviteMinute(DATE);
  try {
    assert.equal(run(at(due)), false, 'sem arquivo');
    fs.writeFileSync(file, CONTENT);
    assert.equal(run(at(due - 1)), false, 'antes da hora');
    assert.equal(run(at(due), false), false, 'desconectado');
    assert.equal(run(at(CUTOFF_MINUTE)), false, 'tarde demais');
    assert.equal(run(at(due + 5)), true, 'sai atrasado quando volta');
    assert.equal(run(at(due + 6)), false, 'não repete no mesmo dia');
    assert.equal(run(at(CUTOFF_MINUTE - 1, '2026-12-23')), true, 'dia seguinte');
    assert.equal(new Set(sent).size, 2);
    fs.writeFileSync(file, `${CONTENT}===\nEncaminhe {link}`);
    sent.length = 0;
    assert.equal(run(at(CUTOFF_MINUTE - 1, '2026-12-24')), true);
    assert.equal(sent.length, 2, 'mensagem do dia e a de encaminhar');
    assert.equal(sent[1], 'Encaminhe https://example.com/g');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
