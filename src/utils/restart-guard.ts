import fs from 'fs';
import path from 'path';

/**
 * Decide quando reiniciar o processo porque o WhatsApp travou em falhas 405.
 *
 * Depois de uma queda de rede, o Baileys às vezes passa a receber 405 em toda
 * reconexão dentro do mesmo processo, mas conecta de primeira num processo novo.
 * Com N falhas 405 seguidas, o bot sai e o supervisor (iniciar.ps1, Docker,
 * Railway) o sobe de novo. Para não entrar em loop quando o 405 é persistente,
 * só reinicia uma vez por janela de tempo (a hora fica gravada em disco porque
 * o processo novo não lembra do anterior).
 */
export const STUCK_405_THRESHOLD = 5;
export const RESTART_COOLDOWN_MS = 30 * 60_000;
export const RESTART_MARKER_FILE = path.resolve(process.cwd(), '.local', 'whatsapp-restart.txt');

export function shouldRestart(
  consecutive405: number,
  lastRestartAt: number | undefined,
  now: number,
  threshold = STUCK_405_THRESHOLD,
  cooldownMs = RESTART_COOLDOWN_MS,
): boolean {
  if (consecutive405 < threshold) return false;
  return lastRestartAt === undefined || now - lastRestartAt >= cooldownMs;
}

export function readLastRestart(file = RESTART_MARKER_FILE): number | undefined {
  try {
    const value = Date.parse(fs.readFileSync(file, 'utf8').trim());
    return Number.isNaN(value) ? undefined : value;
  } catch {
    return undefined;
  }
}

export function recordRestart(now: number, file = RESTART_MARKER_FILE): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, new Date(now).toISOString(), 'utf8');
  } catch {
    // Sem o marcador, o pior caso é reiniciar de novo antes da janela; não vale derrubar nada.
  }
}
