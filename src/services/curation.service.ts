import { TelegramTransientError } from '../providers/telegram.provider';
import { describeError } from '../utils/errors';
import type { Deal, DealSink } from './deal-pipeline';

/**
 * Curadoria: em vez de publicar tudo, junta as ofertas que chegam numa janela de tempo
 * e publica só a de maior desconto. Tudo em memória (sem banco): ao reiniciar, a janela
 * aberta e a contagem do dia recomeçam.
 *
 * A janela abre com a primeira oferta e fecha WINDOW depois; a próxima só abre quando
 * chegar outra oferta. Assim há pelo menos WINDOW entre duas publicações e nenhuma
 * oferta espera mais que WINDOW. O limite diário é uma trava extra.
 */
export const DEFAULT_WINDOW_MS = 18 * 60_000;
export const DEFAULT_DAILY_LIMIT = 50;
const RETRY_DELAY_MS = 30_000;
const MAX_TRANSIENT_RETRIES = 10;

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
  now?: () => Date;
}

export class CuratedSink implements DealSink {
  private readonly windowMs: number;
  private readonly dailyLimit: number;
  private readonly now: () => Date;
  private candidates: Candidate[] = [];
  private timer: NodeJS.Timeout | undefined;
  private day = '';
  private sentToday = 0;
  private limitLogged = false;
  private flushing = false;

  constructor(
    private readonly inner: DealSink,
    options: CurationOptions = {},
  ) {
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.dailyLimit = options.dailyLimit ?? DEFAULT_DAILY_LIMIT;
    this.now = options.now ?? (() => new Date());
  }

  isAlreadyPosted(dedupKey: string): boolean {
    return this.inner.isAlreadyPosted(dedupKey) || this.candidates.some((c) => c.deal.dedupKey === dedupKey);
  }

  /** Só entra na janela: a publicação de verdade acontece quando ela fecha. */
  async publish(deal: Deal): Promise<void> {
    this.rollDay();
    if (this.sentToday >= this.dailyLimit) {
      if (!this.limitLogged) {
        this.limitLogged = true;
        console.log(`[Curadoria] Limite de ${this.dailyLimit} ofertas do dia atingido; descartando até a meia-noite.`);
      }
      return;
    }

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
    this.timer = undefined;
  }

  private schedule(delayMs: number, retries = 0): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush(retries);
    }, delayMs);
  }

  private rollDay(): void {
    const today = this.now().toLocaleDateString('sv-SE');
    if (today !== this.day) {
      this.day = today;
      this.sentToday = 0;
      this.limitLogged = false;
    }
  }

  /** Publica a melhor candidata; se ela falhar de vez, tenta a próxima melhor. */
  async flush(retries = 0): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      await this.flushOnce(retries);
    } finally {
      this.flushing = false;
    }
  }

  private async flushOnce(retries: number): Promise<void> {
    const ranked = [...this.candidates].sort((a, b) => (b.discount ?? -1) - (a.discount ?? -1));
    if (ranked.length === 0) return;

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
      const discarded = ranked.length - index - 1;
      console.log(
        `[Curadoria] Publicada a melhor de ${ranked.length} (desconto ${formatDiscount(candidate.discount)}); ` +
          `${discarded} descartada(s). Hoje: ${this.sentToday}/${this.dailyLimit}.`,
      );
      break;
    }
    // Só sai o que concorreu nesta janela: o que chegou durante o envio fica para a próxima.
    this.candidates = this.candidates.filter((candidate) => !ranked.includes(candidate));
    if (this.candidates.length > 0 && !this.timer) this.schedule(this.windowMs);
  }
}
