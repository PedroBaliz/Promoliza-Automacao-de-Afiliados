import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readLastRestart, recordRestart, RESTART_COOLDOWN_MS, shouldRestart, STUCK_405_THRESHOLD } from './restart-guard';

const NOW = Date.parse('2026-12-01T12:00:00Z');

test('não reinicia antes de atingir o limite de 405 seguidos', () => {
  assert.equal(shouldRestart(STUCK_405_THRESHOLD - 1, undefined, NOW), false);
});

test('reinicia no limite quando nunca reiniciou', () => {
  assert.equal(shouldRestart(STUCK_405_THRESHOLD, undefined, NOW), true);
});

test('não reinicia de novo dentro da janela', () => {
  assert.equal(shouldRestart(STUCK_405_THRESHOLD, NOW - RESTART_COOLDOWN_MS + 1, NOW), false);
});

test('volta a reiniciar depois da janela', () => {
  assert.equal(shouldRestart(STUCK_405_THRESHOLD, NOW - RESTART_COOLDOWN_MS, NOW), true);
});

test('grava e lê a hora do último reinício', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-guard-'));
  const file = path.join(dir, 'sub', 'marker.txt');
  assert.equal(readLastRestart(file), undefined);
  recordRestart(NOW, file);
  assert.equal(readLastRestart(file), NOW);
  fs.writeFileSync(file, 'lixo');
  assert.equal(readLastRestart(file), undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});
