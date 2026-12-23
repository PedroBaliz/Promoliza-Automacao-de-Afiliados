import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { describeError } from './errors';

/**
 * Convite diário: um convite por dia no grupo do WhatsApp pedindo para indicar o grupo.
 *
 * As mensagens ficam em .local/convite-diario.txt, separadas por uma linha "---", com a linha
 * "link: https://..." no topo; {link} é trocado por ele. O texto depois de uma
 * linha "===" sai em seguida como segunda mensagem, para o membro encaminhar. Sem o arquivo ou
 * sem o link, o recurso fica desligado. O arquivo é relido a cada envio.
 *
 * O horário muda a cada dia dentro da janela (19h–20h30 de Brasília), mas é sempre o mesmo para
 * a mesma data, então um reinício não sorteia de novo. Se o PC ou o WhatsApp estiver fora do ar
 * nessa hora, o convite sai quando voltar, até as 22h; depois disso, só no dia seguinte.
 */
export const INVITE_FILE = path.resolve(process.cwd(), '.local', 'convite-diario.txt');
export const INVITE_STATE_FILE = path.resolve(process.cwd(), '.local', 'convite-diario-ultimo.txt');

export const WINDOW_START_MINUTE = 19 * 60;
export const WINDOW_LENGTH_MINUTES = 90;
export const CUTOFF_MINUTE = 22 * 60;
const CHECK_INTERVAL_MS = 60_000;

const clock = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** Data (AAAA-MM-DD) e minuto do dia em Brasília. */
export function brasiliaTime(now: Date): { date: string; minute: number } {
  const parts = Object.fromEntries(clock.formatToParts(now).map(({ type, value }) => [type, value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minute: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

/** Minuto do envio nessa data: varia de um dia para o outro, mas é fixo dentro do dia. */
export function inviteMinute(date: string): number {
  return WINDOW_START_MINUTE + (createHash('sha256').update(date).digest().readUInt32BE(0) % WINDOW_LENGTH_MINUTES);
}

/**
 * Convites prontos para envio; vazio se faltar o link. Cada um é a mensagem do dia seguida, se
 * houver, do texto depois da linha "===": uma mensagem à parte, feita para ser encaminhada.
 */
export function parseInvites(content: string): string[][] {
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  const linkIndex = lines.findIndex((line) => /^link:/i.test(line));
  if (linkIndex < 0) return [];
  const link = lines[linkIndex].slice('link:'.length).trim();
  if (!/^https:\/\/\S+$/.test(link)) return [];
  // O que vem antes do link é cabeçalho (comentários); depois dele, "#" é texto (ex.: hashtag).
  const body = lines.slice(linkIndex + 1).join('\n').replaceAll('{link}', link);
  const [messages, forward = ''] = body.split(/^===\s*$/m);
  return messages
    .split(/^---\s*$/m)
    .map((message) => message.trim())
    .filter(Boolean)
    .map((message) => [message, forward.trim()].filter(Boolean));
}

/** Rodízio: a mensagem seguinte a cada dia, em ordem. */
export function pickInvite<T>(messages: T[], date: string): T | undefined {
  return messages[Math.floor(Date.parse(`${date}T00:00:00Z`) / 86_400_000) % messages.length];
}

function readIfExists(file: string): string {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

let warnedDate = '';

/** Envia o convite do dia se for a hora. Devolve true se enviou. */
export function sendDueInvite(
  send: (text: string) => void,
  isReady: () => boolean,
  now = new Date(),
  file = INVITE_FILE,
  stateFile = INVITE_STATE_FILE,
): boolean {
  const { date, minute } = brasiliaTime(now);
  if (minute < inviteMinute(date) || minute >= CUTOFF_MINUTE || !isReady()) return false;
  if (readIfExists(stateFile).trim() === date) return false;
  const content = readIfExists(file);
  const parts = pickInvite(parseInvites(content), date);
  if (!parts) {
    if (content && warnedDate !== date) {
      warnedDate = date;
      console.warn('[Convite] Sem convite hoje: convite-diario.txt está sem "link: https://..." ou sem mensagens.');
    }
    return false;
  }
  // Grava antes de enviar: na dúvida, melhor perder um convite do que repetir no grupo.
  fs.writeFileSync(stateFile, date, 'utf8');
  parts.forEach((part) => send(part));
  return true;
}

export function startDailyInvite(send: (text: string) => void, isReady: () => boolean): void {
  setInterval(() => {
    try {
      if (sendDueInvite(send, isReady)) console.log('[Convite] Convite diário colocado na fila do WhatsApp.');
    } catch (error) {
      console.error(`❌ [Convite] Falha no convite diário: ${describeError(error)}`);
    }
  }, CHECK_INTERVAL_MS).unref();
}
