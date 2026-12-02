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
 * As extras respeitam o ritmo do dia: se a meta diária estiver sendo gasta rápido
 * demais para o horário, sai só a melhor (exceto as fortes, >= STRONG_DISCOUNT).
 * A 2ª da janela é garantida: sai mesmo abaixo de EXTRA_MIN_DISCOUNT e fora do ritmo,
 * desde que tenha desconto >= SECOND_MIN_DISCOUNT ou não tenha De/Por.
 *
 * A meta diária (DAILY_LIMIT) não é um teto: depois dela o bot fica exigente — a melhor
 * da janela só sai com desconto >= AFTER_LIMIT_MIN_DISCOUNT e as extras só se forem
 * fortes. O teto de verdade (MAX_PER_DAY) é só um freio de emergência.
 */
export const DEFAULT_WINDOW_MS = 18 * 60_000;
export const DEFAULT_DAILY_LIMIT = 50;
export const DEFAULT_MAX_PER_DAY = 80;
export const DEFAULT_MAX_PER_WINDOW = 3;
export const DEFAULT_EXTRA_MIN_DISCOUNT = 0.35;
export const DEFAULT_SECOND_MIN_DISCOUNT = 0.2;
export const DEFAULT_AFTER_LIMIT_MIN_DISCOUNT = 0.5;
export const DEFAULT_STRONG_DISCOUNT = 0.6;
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

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

interface Candidate {
  deal: Deal;
  discount: number | null;
}

export interface CurationOptions {
  windowMs?: number;
  /** Meta do dia: depois dela só saem ofertas com desconto alto. */
  dailyLimit?: number;
  /** Teto de emergência do dia. */
  maxPerDay?: number;
  /** Quantas podem sair de uma mesma janela (a melhor + extras). */
  maxPerWindow?: number;
  /** Desconto mínimo (0–1) para uma extra sair antes da meta; a melhor sai sempre. */
  extraMinDiscount?: number;
  /** Desconto mínimo (0–1) da 2ª da janela, que sai garantida (sem De/Por também sai). */
  secondMinDiscount?: number;
  /** Desconto mínimo (0–1) da melhor da janela depois da meta. */
  afterLimitMinDiscount?: number;
  /** Desconto (0–1) que fura o ritmo do dia e sai como extra mesmo depois da meta. */
  strongDiscount?: number;
  now?: () => Date;
}

export class CuratedSink implements DealSink {
  private readonly windowMs: number;
  private readonly dailyLimit: number;
  private readonly maxPerDay: number;
  private readonly maxPerWindow: number;
  private readonly extraMinDiscount: number;
  private readonly secondMinDiscount: number;
  private readonly afterLimitMinDiscount: number;
  private readonly strongDiscount: number;
  private readonly now: () => Date;
  private candidates: Candidate[] = [];
  /** Extras já escolhidas, esperando a vez de sair. */
  private extras: Candidate[] = [];
  private timer: NodeJS.Timeout | undefined;
  private extraTimer: NodeJS.Timeout | undefined;
  private day = '';
  private sentToday = 0;
  private limitLogged = false;
  private targetLogged = false;
  private busy = false;

  constructor(
    private readonly inner: DealSink,
    options: CurationOptions = {},
  ) {
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.dailyLimit = options.dailyLimit ?? DEFAULT_DAILY_LIMIT;
    this.maxPerDay = Math.max(this.dailyLimit, options.maxPerDay ?? DEFAULT_MAX_PER_DAY);
    this.maxPerWindow = Math.max(1, Math.floor(options.maxPerWindow ?? DEFAULT_MAX_PER_WINDOW));
    this.extraMinDiscount = options.extraMinDiscount ?? DEFAULT_EXTRA_MIN_DISCOUNT;
    this.secondMinDiscount = options.secondMinDiscount ?? DEFAULT_SECOND_MIN_DISCOUNT;
    this.afterLimitMinDiscount = options.afterLimitMinDiscount ?? DEFAULT_AFTER_LIMIT_MIN_DISCOUNT;
    this.strongDiscount = options.strongDiscount ?? DEFAULT_STRONG_DISCOUNT;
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
    if (this.ceilingReached()) return;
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
      this.targetLogged = false;
    }
  }

  private get pastTarget(): boolean {
    return this.sentToday >= this.dailyLimit;
  }

  private get counter(): string {
    return `Hoje: ${this.sentToday} (meta ${this.dailyLimit}, teto ${this.maxPerDay}).`;
  }

  private countPublished(): void {
    this.rollDay();
    this.sentToday++;
    if (this.pastTarget && !this.targetLogged) {
      this.targetLogged = true;
      console.log(
        `[Curadoria] Meta de ${this.dailyLimit} do dia atingida; agora só a melhor com desconto >= ` +
          `${percent(this.afterLimitMinDiscount)} e extras >= ${percent(this.strongDiscount)}.`,
      );
    }
  }

  private ceilingReached(): boolean {
    this.rollDay();
    if (this.sentToday < this.maxPerDay) return false;
    if (!this.limitLogged) {
      this.limitLogged = true;
      console.log(`[Curadoria] Teto de ${this.maxPerDay} ofertas do dia atingido; descartando até a meia-noite.`);
    }
    this.candidates = [];
    this.extras = [];
    return true;
  }

  /**
   * Quantas extras comuns cabem agora sem gastar a meta antes da hora: a meta é repartida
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

  /**
   * Extras da janela, em ordem de desconto. Antes da meta: a 2ª é garantida (>=
   * SECOND_MIN_DISCOUNT ou sem De/Por, fora do ritmo); as demais >= EXTRA_MIN_DISCOUNT,
   * limitadas pelo ritmo do dia (as fortes furam o ritmo). Depois da meta: só as fortes.
   */
  private chooseExtras(rest: Candidate[]): Candidate[] {
    let paced = this.extraAllowance();
    const chosen: Candidate[] = [];
    if (!this.pastTarget && this.maxPerWindow > 1 && this.sentToday < this.maxPerDay) {
      const second = rest.find((c) => c.discount === null || c.discount >= this.secondMinDiscount);
      if (second) chosen.push(second);
    }
    for (const candidate of rest) {
      if (chosen.includes(candidate)) continue;
      if (chosen.length >= this.maxPerWindow - 1 || this.sentToday + chosen.length >= this.maxPerDay) break;
      const discount = candidate.discount ?? -1;
      if (discount >= this.strongDiscount) {
        chosen.push(candidate);
      } else if (!this.pastTarget && discount >= this.extraMinDiscount && paced > 0) {
        chosen.push(candidate);
        paced--;
      }
    }
    return chosen;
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
    if (this.ceilingReached()) return;
    // Extras que ainda não saíram voltam a concorrer com a janela nova.
    clearTimeout(this.extraTimer);
    this.extraTimer = undefined;
    const ranked = [...this.extras, ...this.candidates].sort((a, b) => (b.discount ?? -1) - (a.discount ?? -1));
    if (ranked.length === 0) return;

    // Depois da meta, a melhor só sai se o desconto for alto.
    const minBest = this.pastTarget ? this.afterLimitMinDiscount : -Infinity;
    const eligible = ranked.filter((c) => (c.discount ?? -1) >= minBest);
    if (eligible.length === 0) {
      console.log(
        `[Curadoria] Meta do dia atingida e nenhuma das ${ranked.length} oferta(s) tem desconto >= ` +
          `${percent(this.afterLimitMinDiscount)}; descartada(s). ${this.counter}`,
      );
    }

    let chosenExtras: Candidate[] = [];
    for (const [index, candidate] of eligible.entries()) {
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

      this.countPublished();
      chosenExtras = this.chooseExtras(eligible.slice(index + 1));
      const discarded = ranked.length - 1 - chosenExtras.length;
      console.log(
        `[Curadoria] Publicada a melhor de ${ranked.length} (desconto ${formatDiscount(candidate.discount)}); ` +
          `${chosenExtras.length} extra(s) na fila, ${discarded} descartada(s). ${this.counter}`,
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
    if (this.ceilingReached()) return;
    const extra = this.extras.shift();
    if (!extra) return;
    if (this.pastTarget && (extra.discount ?? -1) < this.strongDiscount) {
      // A meta foi atingida depois que ela entrou na fila: só as fortes continuam.
      console.log(`[Curadoria] Extra descartada (desconto ${formatDiscount(extra.discount)}): meta do dia atingida.`);
      this.scheduleExtra();
      return;
    }
    this.busy = true;
    try {
      await this.inner.publish(extra.deal);
      this.countPublished();
      console.log(
        `[Curadoria] Publicada extra (desconto ${formatDiscount(extra.discount)}); ` +
          `${this.extras.length} na fila. ${this.counter}`,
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
