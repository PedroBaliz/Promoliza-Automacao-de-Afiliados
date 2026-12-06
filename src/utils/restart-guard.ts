import fs from 'fs';
import path from 'path';

/**
 * Decide quando reiniciar o processo porque o WhatsApp travou em falhas 405.
 *
 * Depois de uma queda de rede, o Baileys às vezes passa a receber 405 em toda
 * reconexão dentro do mesmo processo, mas conecta de primeira num processo novo.
 * Com N falhas 405 seguidas, o bot sai e o supervisor (iniciar.ps1, Docker,
 * Railway) o sobe de novo.
 *
 * Para não entrar em loop quando o 405 é persistente (ex.: o WhatsApp deixou de
 * aceitar a versão da biblioteca), só reinicia uma vez por janela de tempo e no
 * máximo MAX_FAILED_RESTARTS vezes seguidas sem conectar. Depois disso o bot segue
 * publicando só no Telegram e o WhatsApp continua tentando sozinho. O estado fica
 * gravado em disco porque o processo novo não lembra do anterior, e é apagado
 * quando o WhatsApp conecta.
 */
export const STUCK_405_THRESHOLD = 5;
export const RESTART_COOLDOWN_MS = 30 * 60_000;
export const MAX_FAILED_RESTARTS = 2;
export const RESTART_MARKER_FILE = path.resolve(process.cwd(), '.local', 'whatsapp-restart.txt');

export interface RestartState {
  lastRestartAt?: number;
  /** Reinícios seguidos sem o WhatsApp conectar. */
  failedRestarts: number;
}

export function shouldRestart(
  consecutive405: number,
  state: RestartState,
  now: number,
  threshold = STUCK_405_THRESHOLD,
  cooldownMs = RESTART_COOLDOWN_MS,
  maxRestarts = MAX_FAILED_RESTARTS,
): boolean {
  if (consecutive405 < threshold || state.failedRestarts >= maxRestarts) return false;
  return state.lastRestartAt === undefined || now - state.lastRestartAt >= cooldownMs;
}

/** Se os reinícios já se esgotaram: o bot segue só com o Telegram. */
export function restartsExhausted(state: RestartState, maxRestarts = MAX_FAILED_RESTARTS): boolean {
  return state.failedRestarts >= maxRestarts;
}

export function readRestartState(file = RESTART_MARKER_FILE): RestartState {
  let content: string;
  try {
    content = fs.readFileSync(file, 'utf8').trim();
  } catch {
    return { failedRestarts: 0 };
  }
  try {
    const parsed = JSON.parse(content) as Partial<RestartState>;
    const failedRestarts = Number.isInteger(parsed.failedRestarts) ? Math.max(0, parsed.failedRestarts!) : 0;
    const lastRestartAt = typeof parsed.lastRestartAt === 'number' ? parsed.lastRestartAt : undefined;
    return { lastRestartAt, failedRestarts };
  } catch {
    // Formato antigo: só a data ISO do último reinício.
    const legacy = Date.parse(content);
    return Number.isNaN(legacy) ? { failedRestarts: 0 } : { lastRestartAt: legacy, failedRestarts: 1 };
  }
}

export function recordRestart(now: number, file = RESTART_MARKER_FILE): void {
  try {
    const state = readRestartState(file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const next: RestartState = { lastRestartAt: now, failedRestarts: state.failedRestarts + 1 };
    fs.writeFileSync(file, JSON.stringify(next), 'utf8');
  } catch {
    // Sem o marcador, o pior caso é reiniciar de novo antes da janela; não vale derrubar nada.
  }
}

/** O WhatsApp conectou: zera a contagem de reinícios. */
export function clearRestarts(file = RESTART_MARKER_FILE): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // ignora
  }
}
