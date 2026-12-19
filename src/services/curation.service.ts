import fs from 'fs';
import path from 'path';
import { TelegramTransientError } from '../providers/telegram.provider';
import { classifyProduct, DEFAULT_BRAND_BONUS, loadBrands, type ProductClass } from '../utils/brands';
import { describeError } from '../utils/errors';
import { type CategoryCap, loadDailyCaps, matchCategory } from '../utils/daily-caps';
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
 *
 * Marcas: o ranking usa pontos = desconto% + bônus da marca (.local/marcas.txt). A 1ª e a
 * 2ª seguem os pontos. Na 3ª, marca precisa de EXTRA_MIN_DISCOUNT em pontos; genérico
 * precisa de GENERIC_EXTRA_MIN_DISCOUNT de desconto real, e roupa genérica, de
 * GENERIC_CLOTHING_MIN_DISCOUNT. Os pisos depois da meta usam o desconto real.
 *
 * Limites por categoria (.local/limites-diarios.txt, ex.: perfume: 6): depois de N ofertas
 * da categoria no dia, as seguintes dela são descartadas até a meia-noite. Essa contagem
 * (diferente da meta do dia) fica gravada em .local/limites-hoje.json e sobrevive a reinícios.
 */
export const DEFAULT_WINDOW_MS = 18 * 60_000;
export const DEFAULT_DAILY_LIMIT = 50;
export const DEFAULT_MAX_PER_DAY = 80;
export const DEFAULT_MAX_PER_WINDOW = 3;
export const DEFAULT_EXTRA_MIN_DISCOUNT = 0.35;
export const DEFAULT_SECOND_MIN_DISCOUNT = 0.2;
export const DEFAULT_AFTER_LIMIT_MIN_DISCOUNT = 0.5;
export const DEFAULT_STRONG_DISCOUNT = 0.6;
export const DEFAULT_GENERIC_EXTRA_MIN_DISCOUNT = 0.45;
export const DEFAULT_GENERIC_CLOTHING_MIN_DISCOUNT = 0.55;
const RETRY_DELAY_MS = 30_000;
const MAX_TRANSIENT_RETRIES = 10;
const DAY_MS = 24 * 60 * 60_000;
/** Contagem do dia por categoria, gravada para o limite valer mesmo depois de um reinício. */
export const CATEGORY_STATE_FILE = path.resolve(process.cwd(), '.local', 'limites-hoje.json');

function loadCategoryCounts(file: string | null, day: string): Map<string, number> {
  if (!file) return new Map();
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8')) as { day?: string; counts?: Record<string, number> };
    if (state.day !== day || !state.counts) return new Map();
    return new Map(Object.entries(state.counts).filter(([, n]) => Number.isInteger(n) && n > 0 && n <= 10_000));
  } catch {
    return new Map(); // arquivo ainda não existe ou ilegível: começa do zero
  }
}

function saveCategoryCounts(file: string | null, day: string, counts: Map<string, number>): void {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporaryPath = `${file}.tmp`;
    fs.writeFileSync(temporaryPath, JSON.stringify({ day, counts: Object.fromEntries(counts) }), 'utf8');
    fs.renameSync(temporaryPath, file);
  } catch (error) {
    console.warn(`[Curadoria] Não foi possível gravar ${file}: ${describeError(error)}`);
  }
}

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
  product: ProductClass;
  /** Pontos do ranking: desconto% + bônus da marca; sem De/Por vale -1. */
  score: number;
  /** Categoria com limite diário (ex.: perfume), se a oferta for de uma. */
  category: CategoryCap | null;
}

function describeCandidate({ discount, product, score }: Candidate): string {
  if (discount === null) return `desconto sem De/Por${product.brand ? `, marca ${product.brand}` : ''}`;
  if (product.brand) return `desconto ${formatDiscount(discount)}, marca ${product.brand} +${product.bonus} → ${score} pts`;
  return `desconto ${formatDiscount(discount)}${product.clothing ? ', roupa sem marca' : ''}`;
}

function categoryFromCapsFile(deal: Deal): CategoryCap | null {
  let pathname = '';
  try {
    pathname = new URL(deal.affiliateUrl).pathname;
  } catch {
    // link sem formato de URL: usa só o texto
  }
  return matchCategory(loadDailyCaps(), deal.sourceCaption, pathname);
}

function classifyWithBrandsFile(deal: Deal, brandBonus: number): ProductClass {
  let pathname = '';
  try {
    pathname = new URL(deal.affiliateUrl).pathname;
  } catch {
    // link sem formato de URL: usa só o texto
  }
  return classifyProduct(loadBrands(undefined, brandBonus), deal.sourceCaption, pathname);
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
  /** Desconto real mínimo (0–1) de um genérico (sem marca da lista) para sair como 3ª. */
  genericExtraMinDiscount?: number;
  /** Desconto real mínimo (0–1) de uma roupa genérica para sair como 3ª. */
  genericClothingMinDiscount?: number;
  /** Bônus padrão das marcas de .local/marcas.txt sem bônus próprio. */
  brandBonus?: number;
  /** Marca e tipo do produto (padrão: .local/marcas.txt). */
  classify?: (deal: Deal) => ProductClass;
  /** Categoria com limite diário (padrão: .local/limites-diarios.txt). */
  categorize?: (deal: Deal) => CategoryCap | null;
  /** Onde gravar a contagem do dia por categoria (padrão: .local/limites-hoje.json); null = só memória. */
  categoryStateFile?: string | null;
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
  private readonly genericExtraMinDiscount: number;
  private readonly genericClothingMinDiscount: number;
  private readonly classify: (deal: Deal) => ProductClass;
  private readonly categorize: (deal: Deal) => CategoryCap | null;
  /** Quantas de cada categoria com limite saíram hoje. */
  private categoryToday = new Map<string, number>();
  private readonly categoryStateFile: string | null;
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
    this.genericExtraMinDiscount = options.genericExtraMinDiscount ?? DEFAULT_GENERIC_EXTRA_MIN_DISCOUNT;
    this.genericClothingMinDiscount = options.genericClothingMinDiscount ?? DEFAULT_GENERIC_CLOTHING_MIN_DISCOUNT;
    const brandBonus = options.brandBonus ?? DEFAULT_BRAND_BONUS;
    this.classify = options.classify ?? ((deal) => classifyWithBrandsFile(deal, brandBonus));
    this.categorize = options.categorize ?? categoryFromCapsFile;
    this.categoryStateFile = options.categoryStateFile === undefined ? CATEGORY_STATE_FILE : options.categoryStateFile;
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
    const product = this.classify(deal);
    const score = discount === null ? -1 : Math.round(discount * 100) + product.bonus;
    const candidate: Candidate = { deal, discount, product, score, category: this.categorize(deal) };
    if (this.categoryFull(candidate)) {
      console.log(`[Curadoria] Oferta descartada: limite de ${candidate.category!.limit} de "${candidate.category!.name}" do dia atingido.`);
      return;
    }
    this.candidates.push(candidate);
    console.log(
      `[Curadoria] Oferta na janela (${this.candidates.length} candidata(s); ${describeCandidate(candidate)}).`,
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
      this.categoryToday = loadCategoryCounts(this.categoryStateFile, today);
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

  /** Se a categoria da oferta já bateu o limite do dia, contando `pending` já escolhidas e ainda não publicadas. */
  private categoryFull(candidate: Candidate, pending: Candidate[] = []): boolean {
    const category = candidate.category;
    if (!category) return false;
    this.rollDay();
    const queued = pending.filter((c) => c.category?.name === category.name).length;
    return (this.categoryToday.get(category.name) ?? 0) + queued >= category.limit;
  }

  private countPublished(candidate: Candidate): void {
    this.rollDay();
    this.sentToday++;
    if (candidate.category) {
      const name = candidate.category.name;
      this.categoryToday.set(name, (this.categoryToday.get(name) ?? 0) + 1);
      saveCategoryCounts(this.categoryStateFile, this.day, this.categoryToday);
    }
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

  /** Se a oferta passa no piso das extras comuns (3ª em diante). */
  private qualifiesAsExtra({ discount, product, score }: Candidate): boolean {
    if (discount === null) return false;
    if (product.brand) return score >= Math.round(this.extraMinDiscount * 100);
    return discount >= (product.clothing ? this.genericClothingMinDiscount : this.genericExtraMinDiscount);
  }

  /**
   * Extras da janela, em ordem de pontos. Antes da meta: a 2ª é garantida (>=
   * SECOND_MIN_DISCOUNT em pontos ou sem De/Por, fora do ritmo); as demais precisam do
   * piso de marca/genérico e respeitam o ritmo do dia (as fortes furam o ritmo).
   * Depois da meta: só as fortes (desconto real).
   */
  private chooseExtras(rest: Candidate[]): Candidate[] {
    let paced = this.extraAllowance();
    const chosen: Candidate[] = [];
    if (!this.pastTarget && this.maxPerWindow > 1 && this.sentToday < this.maxPerDay) {
      const minSecond = Math.round(this.secondMinDiscount * 100);
      const second = rest.find((c) => (c.discount === null || c.score >= minSecond) && !this.categoryFull(c));
      if (second) chosen.push(second);
    }
    for (const candidate of rest) {
      if (chosen.includes(candidate) || this.categoryFull(candidate, chosen)) continue;
      if (chosen.length >= this.maxPerWindow - 1 || this.sentToday + chosen.length >= this.maxPerDay) break;
      const discount = candidate.discount ?? -1;
      if (discount >= this.strongDiscount) {
        chosen.push(candidate);
      } else if (!this.pastTarget && paced > 0 && this.qualifiesAsExtra(candidate)) {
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
    // Ordem estável: no empate de pontos, vence quem chegou primeiro.
    const ranked = [...this.extras, ...this.candidates].sort((a, b) => b.score - a.score);
    if (ranked.length === 0) return;

    // Depois da meta, a melhor só sai se o desconto for alto.
    const minBest = this.pastTarget ? this.afterLimitMinDiscount : -Infinity;
    const eligible = ranked.filter((c) => (c.discount ?? -1) >= minBest && !this.categoryFull(c));
    if (eligible.length === 0 && ranked.every((c) => this.categoryFull(c))) {
      console.log(`[Curadoria] As ${ranked.length} oferta(s) da janela são de categoria com limite do dia atingido; descartada(s).`);
    } else if (eligible.length === 0) {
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

      this.countPublished(candidate);
      chosenExtras = this.chooseExtras(eligible.slice(index + 1));
      const discarded = ranked.length - 1 - chosenExtras.length;
      console.log(
        `[Curadoria] Publicada a melhor de ${ranked.length} (${describeCandidate(candidate)}); ` +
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
    if (this.categoryFull(extra)) {
      console.log(`[Curadoria] Extra descartada: limite de ${extra.category!.limit} de "${extra.category!.name}" do dia atingido.`);
      this.scheduleExtra();
      return;
    }
    this.busy = true;
    try {
      await this.inner.publish(extra.deal);
      this.countPublished(extra);
      console.log(
        `[Curadoria] Publicada extra (${describeCandidate(extra)}); ` +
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
