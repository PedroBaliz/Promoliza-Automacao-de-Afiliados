import { TelegramTransientError } from '../providers/telegram.provider';
import { describeError } from '../utils/errors';
import type { Deal, DealSink } from './deal-pipeline';

/**
 * Curadoria: em vez de publicar tudo, junta as ofertas que chegam numa janela de tempo
 * e publica as de maior desconto. Tudo em memória (sem banco): ao reiniciar, a janela
 * aberta e a contagem do dia recomeçam.
 *
 * A janela abre com a primeira oferta e fecha WINDOW depois; a próxima só abre quando
 * chegar outra oferta. Quando fecha, a melhor sai na hora e até MAX_PER_WINDOW-1 extras
 * (só as com desconto >= EXTRA_MIN_DISCOUNT) saem espaçadas (WINDOW / MAX_PER_WINDOW).
 * As extras respeitam o ritmo do dia: se o limite diário estiver sendo gasto rápido
 * demais para o horário, sai só a melhor. O limite diário é uma trava final.
 */
export const DEFAULT_WINDOW_MS = 18 * 60_000;
export const DEFAULT_DAILY_LIMIT = 50;
export const DEFAULT_MAX_PER_WINDOW = 3;
export const DEFAULT_EXTRA_MIN_DISCOUNT = 0.45;
const RETRY_DELAY_MS = 30_000;
const MAX_TRANSIENT_RETRIES = 10;
const DAY_MS = 24 * 60 * 60_000;

function parseBrl(value: string): number {
  return Number.parseFloat(value.replace(/\./g, '').replace(',', '.'));
}

/**
 * Desconto da oferta (0–1) a partir de "De R$X ... Por R$Y" no texto, ou null se o texto
 * não tiver os dois preços. Aceita "De: R$ 149", "De R$279 | Por *R$123*", "Por: R$ 61".
 */
export function parseDiscount(text: string): number | null {
  const price = String.raw`[*_~\s]*R\$\s*([\d.]+(?:,\d{1,2})?)`;
  const from = text.match(new RegExp(String.raw`(?:^|[^\p{L}])de:?${price}`, 'iu'));
  const to = text.match(new RegExp(String.raw`(?:^|[^\p{L}])por:?${price}`, 'iu'));
  if (!from || !to) return null;
  const original = parseBrl(from[1]);
  const final = parseBrl(to[1]);
  if (!(original > 0) || !(final > 0) || final >= original) return null;
  return (original - final) / original;
}

function formatDiscount(discount: number | null): string {
  return discount === null ? 'sem De/Por' : `${Math.round(discount * 100)}%`;
}

interface Candidate {
  deal: Deal;
  discount: number | null;
}

export interface CurationOptions {
  windowMs?: number;
  dailyLimit?: number;
  /** Quantas podem sair de uma mesma janela (a melhor + extras). */
  maxPerWindow?: number;
  /** Desconto mínimo (0–1) para uma extra sair; a melhor sai sempre. */
  extraMinDiscount?: number;
  now?: () => Date;
}

export class CuratedSink implements DealSink {
  private readonly windowMs: number;
  private readonly dailyLimit: number;
  private readonly maxPerWindow: number;
  private readonly extraMinDiscount: number;
  private readonly now: () => Date;
  private candidates: Candidate[] = [];
  /** Extras já escolhidas, esperando a vez de sair. */
  private extras: Candidate[] = [];
  private timer: NodeJS.Timeout | undefined;
  private extraTimer: NodeJS.Timeout | undefined;
  private day = '';
  private sentToday = 0;
  private limitLogged = false;
  private busy = false;

  constructor(
    private readonly inner: DealSink,
    options: CurationOptions = {},
  ) {
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.dailyLimit = options.dailyLimit ?? DEFAULT_DAILY_LIMIT;
    this.maxPerWindow = Math.max(1, Math.floor(options.maxPerWindow ?? DEFAULT_MAX_PER_WINDOW));
    this.extraMinDiscount = options.extraMinDiscount ?? DEFAULT_EXTRA_MIN_DISCOUNT;
    this.now = options.now ?? (() => new Date());
  }

  isAlreadyPosted(dedupKey: string): boolean {
    return (
      this.inner.isAlreadyPosted(dedupKey) ||
      this.candidates.some((c) => c.deal.dedupKey === dedupKey) ||
      this.extras.some((c) => c.deal.dedupKey === dedupKey)
    );
  }

  /** Só entra na janela: a publicação de verdade acontece quando ela fecha. */
  async publish(deal: Deal): Promise<void> {
    if (this.limitReached()) return;
    const discount = parseDiscount(deal.sourceCaption);
    this.candidates.push({ deal, discount });
    console.log(
      `[Curadoria] Oferta na janela (${this.candidates.length} candidata(s); desconto ${formatDiscount(discount)}).`,
    );
    if (!this.timer) this.schedule(this.windowMs);
  }

  /** Quantas foram publicadas hoje (para logs e testes). */
  get publishedToday(): number {
    this.rollDay();
    return this.sentToday;
  }

  stop(): void {
    clearTimeout(this.timer);
    clearTimeout(this.extraTimer);
    this.timer = undefined;
    this.extraTimer = undefined;
  }

  private schedule(delayMs: number, retries = 0): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush(retries);
    }, delayMs);
  }

  private scheduleExtra(): void {
    if (this.extras.length === 0 || this.extraTimer) return;
    this.extraTimer = setTimeout(() => {
      this.extraTimer = undefined;
      void this.publishNextExtra();
    }, this.windowMs / this.maxPerWindow);
  }

  private rollDay(): void {
    const today = this.now().toLocaleDateString('sv-SE');
    if (today !== this.day) {
      this.day = today;
      this.sentToday = 0;
      this.limitLogged = false;
    }
  }

  private limitReached(): boolean {
    this.rollDay();
    if (this.sentToday < this.dailyLimit) return false;
    if (!this.limitLogged) {
      this.limitLogged = true;
      console.log(`[Curadoria] Limite de ${this.dailyLimit} ofertas do dia atingido; descartando até a meia-noite.`);
    }
    this.candidates = [];
    this.extras = [];
    return true;
  }

  /**
   * Quantas extras cabem agora sem gastar o limite antes da hora: o limite é repartido
   * pelo dia (às 12h, até metade), com folga de uma janela cheia.
   */
  private extraAllowance(): number {
    const now = this.now();
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    const elapsed = now.getTime() - midnight.getTime();
    const budget = Math.ceil((this.dailyLimit * elapsed) / DAY_MS) + this.maxPerWindow;
    return Math.max(0, Math.min(budget, this.dailyLimit) - this.sentToday);
  }

  /** Fecha a janela: publica a melhor e enfileira as extras. */
  async flush(retries = 0): Promise<void> {
    if (this.busy) {
      // Uma extra está saindo agora: fecha a janela logo depois.
      if (!this.timer) this.schedule(1000, retries);
      return;
    }
    this.busy = true;
    try {
      await this.flushOnce(retries);
    } finally {
      this.busy = false;
    }
  }

  private async flushOnce(retries: number): Promise<void> {
    if (this.limitReached()) return;
    // Extras que ainda não saíram voltam a concorrer com a janela nova.
    clearTimeout(this.extraTimer);
    this.extraTimer = undefined;
    const ranked = [...this.extras, ...this.candidates].sort((a, b) => (b.discount ?? -1) - (a.discount ?? -1));
    if (ranked.length === 0) return;

    let chosenExtras: Candidate[] = [];
    for (const [index, candidate] of ranked.entries()) {
      try {
        await this.inner.publish(candidate.deal);
      } catch (error) {
        if (error instanceof TelegramTransientError && retries < MAX_TRANSIENT_RETRIES) {
          // Canal fora do ar: mantém as candidatas e tenta de novo daqui a pouco.
          console.log(
            `[Curadoria] Publicação indisponível; nova tentativa em ${RETRY_DELAY_MS / 1000}s: ${describeError(error)}`,
          );
          this.schedule(RETRY_DELAY_MS, retries + 1);
          return;
        }
        console.error(`❌ [Curadoria] Falha ao publicar a melhor oferta; tentando a próxima: ${describeError(error)}`);
        continue;
      }

      this.rollDay();
      this.sentToday++;
      chosenExtras = ranked
        .slice(index + 1)
        .filter((c) => c.discount !== null && c.discount >= this.extraMinDiscount)
        .slice(0, Math.min(this.maxPerWindow - 1, this.extraAllowance()));
      const discarded = ranked.length - index - 1 - chosenExtras.length;
      console.log(
        `[Curadoria] Publicada a melhor de ${ranked.length} (desconto ${formatDiscount(candidate.discount)}); ` +
          `${chosenExtras.length} extra(s) na fila, ${discarded} descartada(s). ` +
          `Hoje: ${this.sentToday}/${this.dailyLimit}.`,
      );
      break;
    }
    // Só sai o que concorreu nesta janela: o que chegou durante o envio fica para a próxima.
    this.candidates = this.candidates.filter((candidate) => !ranked.includes(candidate));
    this.extras = chosenExtras;
    this.scheduleExtra();
    if (this.candidates.length > 0 && !this.timer) this.schedule(this.windowMs);
  }

  /** Publica a próxima extra da fila, espaçada da anterior. */
  private async publishNextExtra(): Promise<void> {
    if (this.busy) {
      this.scheduleExtra();
      return;
    }
    if (this.limitReached()) return;
    const extra = this.extras.shift();
    if (!extra) return;
    this.busy = true;
    try {
      await this.inner.publish(extra.deal);
      this.rollDay();
      this.sentToday++;
      console.log(
        `[Curadoria] Publicada extra (desconto ${formatDiscount(extra.discount)}); ` +
          `${this.extras.length} na fila. Hoje: ${this.sentToday}/${this.dailyLimit}.`,
      );
    } catch (error) {
      if (error instanceof TelegramTransientError) {
        // Canal fora do ar: a extra volta a concorrer na próxima janela.
        this.candidates.push(extra);
        if (!this.timer) this.schedule(this.windowMs);
      }
      console.error(`❌ [Curadoria] Falha ao publicar extra: ${describeError(error)}`);
    } finally {
      this.busy = false;
    }
    this.scheduleExtra();
  }
}
