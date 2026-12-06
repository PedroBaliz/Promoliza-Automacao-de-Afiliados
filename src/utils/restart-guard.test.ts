import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  clearRestarts,
  MAX_FAILED_RESTARTS,
  readRestartState,
  recordRestart,
  RESTART_COOLDOWN_MS,
  restartsExhausted,
  shouldRestart,
  STUCK_405_THRESHOLD,
} from './restart-guard';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const fresh = { failedRestarts: 0 };

test('não reinicia antes de atingir o limite de 405 seguidos', () => {
  assert.equal(shouldRestart(STUCK_405_THRESHOLD - 1, fresh, NOW), false);
});

test('reinicia no limite quando nunca reiniciou', () => {
  assert.equal(shouldRestart(STUCK_405_THRESHOLD, fresh, NOW), true);
});

test('não reinicia de novo dentro da janela', () => {
  assert.equal(shouldRestart(STUCK_405_THRESHOLD, { lastRestartAt: NOW - RESTART_COOLDOWN_MS + 1, failedRestarts: 1 }, NOW), false);
});

test('volta a reiniciar depois da janela', () => {
  assert.equal(shouldRestart(STUCK_405_THRESHOLD, { lastRestartAt: NOW - RESTART_COOLDOWN_MS, failedRestarts: 1 }, NOW), true);
});

test('para de reiniciar depois de N reinícios sem conectar', () => {
  const state = { lastRestartAt: NOW - 10 * RESTART_COOLDOWN_MS, failedRestarts: MAX_FAILED_RESTARTS };
  assert.equal(shouldRestart(STUCK_405_THRESHOLD, state, NOW), false);
  assert.equal(restartsExhausted(state), true);
  assert.equal(restartsExhausted({ failedRestarts: MAX_FAILED_RESTARTS - 1 }), false);
});

test('grava, conta, lê e zera os reinícios', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-guard-'));
  const file = path.join(dir, 'sub', 'marker.txt');
  assert.deepEqual(readRestartState(file), { failedRestarts: 0 });
  recordRestart(NOW, file);
  recordRestart(NOW + 1000, file);
  assert.deepEqual(readRestartState(file), { lastRestartAt: NOW + 1000, failedRestarts: 2 });
  clearRestarts(file);
  assert.deepEqual(readRestartState(file), { failedRestarts: 0 });
  fs.writeFileSync(file, new Date(NOW).toISOString());
  assert.deepEqual(readRestartState(file), { lastRestartAt: NOW, failedRestarts: 1 }, 'formato antigo');
  fs.writeFileSync(file, 'lixo');
  assert.deepEqual(readRestartState(file), { failedRestarts: 0 });
  fs.rmSync(dir, { recursive: true, force: true });
});
