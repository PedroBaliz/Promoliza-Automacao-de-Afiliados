import { LINK_SLOT } from '../utils/caption';
import { resolveMercadoLivreLink, shortenUrl } from './link.service';
import { findBlockedTerm, loadBlocklist } from '../utils/blocklist';
import { describeError } from '../utils/errors';

export interface Deal {
  dedupKey: string;
  affiliateUrl: string;
  sourceCaption: string;
  image?: Buffer;
}

/** Destino das ofertas encontradas: quem decide se já foi publicada e quem publica. */
export interface DealSink {
  isAlreadyPosted(dedupKey: string): boolean;
  publish(deal: Deal): Promise<void>;
}

/**
 * Resultado do download da foto. `failed` = a mensagem tinha foto, mas o download falhou
 * (rede, tempo limite); sem `failed`, a mensagem simplesmente não tinha foto.
 */
export interface LoadedImage {
  image?: Buffer;
  failed?: boolean;
}

export interface DealCandidate {
  /** URLs encontradas na mensagem de origem (qualquer loja; só as do Mercado Livre viram oferta). */
  rawUrls: string[];
  /**
   * Texto da mensagem de origem para a oferta deste link: os outros links saem e o deste
   * vira LINK_SLOT (onde o link de afiliado vai entrar) quando aparece no texto.
   */
  renderCaption: (rawUrl: string) => string;
  /** Baixa a imagem da mensagem só quando há oferta nova para publicar. */
  loadImage: () => Promise<LoadedImage>;
  /** Prefixo dos logs, ex.: "[TelegramSource]". */
  logTag: string;
}

/** Espera antes de tentar baixar de novo a foto que falhou (rede costuma voltar em poucos minutos). */
export const IMAGE_RETRY_DELAY_MS = 3 * 60_000;

export interface PipelineOptions {
  /** Agenda a nova tentativa da foto (padrão: setTimeout de IMAGE_RETRY_DELAY_MS). Injetável nos testes. */
  scheduleImageRetry?: (retry: () => Promise<void>) => void;
}

function defaultScheduleImageRetry(retry: () => Promise<void>): void {
  // unref: uma nova tentativa pendente não segura o processo no desligamento.
  setTimeout(() => void retry(), IMAGE_RETRY_DELAY_MS).unref();
}

// Ofertas esperando a nova tentativa da foto. Uma cópia da mesma oferta vinda de outra mensagem só
// passa se tiver foto (a nova tentativa depois a pula por já estar na curadoria); sem foto, é ignorada.
const awaitingImage = new Set<string>();
// Teto de ofertas em espera ao mesmo tempo: acima disso, descarta em vez de segurar memória.
const MAX_AWAITING_IMAGE = 200;

/**
 * Etapa comum a todas as origens: filtra os links do Mercado Livre, descarta duplicadas,
 * converte para afiliado, encurta e publica a mensagem inteira com o link convertido.
 *
 * Se a mensagem tinha foto e o download falhou, a oferta não sai só com o texto: espera
 * IMAGE_RETRY_DELAY_MS (sem travar a leitura das próximas mensagens), tenta baixar de novo
 * e, se falhar outra vez, é descartada.
 */
export async function publishDeals(
  candidate: DealCandidate,
  sink: DealSink,
  options: PipelineOptions = {},
): Promise<void> {
  const { rawUrls, renderCaption, loadImage, logTag } = candidate;
  const seenKeys = new Set<string>();
  let loaded: LoadedImage | undefined;
  const waitingForImage: Deal[] = [];

  // finally: mesmo que uma oferta seguinte da mensagem lance erro, as que já esperam a foto são agendadas.
  try {
    for (const rawUrl of rawUrls) {
      const messageText = renderCaption(rawUrl);
      // Palavras bloqueadas no texto: descarta antes de qualquer requisição.
      const blockedInText = findBlockedTerm(loadBlocklist(), messageText);
      if (blockedInText) {
        console.log(`[Promoliza] Oferta ignorada: palavra bloqueada "${blockedInText}" no texto.`);
        continue;
      }

      const deal = await resolveMercadoLivreLink(rawUrl, messageText);
      if (!deal) {
        console.log(`${logTag} URL ignorada: não é um link válido do Mercado Livre: ${rawUrl}`);
        continue;
      }

      // O nome do produto no link pega o que o texto não diz (ex.: "olha essa!" + link da barraca).
      const blockedInProduct = findBlockedTerm(loadBlocklist(), new URL(deal.finalUrl).pathname);
      if (blockedInProduct) {
        console.log(`[Promoliza] Oferta ignorada: palavra bloqueada "${blockedInProduct}" no nome do produto.`);
        continue;
      }

      // Checa a duplicidade antes de encurtar e baixar a mídia, para não gastar requisições.
      if (seenKeys.has(deal.dedupKey) || sink.isAlreadyPosted(deal.dedupKey)) {
        console.log(`[Promoliza] Oferta ignorada: ${deal.dedupKey} já enviada hoje.`);
        continue;
      }
      seenKeys.add(deal.dedupKey);

      // Padrão: link curto do próprio ML, que abre o app direto. SHORTEN_LINKS=true volta ao is.gd.
      const shortenedUrl = process.env.SHORTEN_LINKS === 'true' ? await shortenUrl(deal.affiliateUrl) : deal.affiliateUrl;
      loaded ??= await loadImage();
      const image = loaded.image;
      console.log(
        `${logTag} Link do Mercado Livre encontrado; mídia=${
          image ? `${image.length} bytes` : loaded.failed ? 'falhou no download' : 'não encontrada'
        }.`,
      );
      const sourceCaption = renderCaption(rawUrl);
      // Fim do texto que vai ser publicado, com as quebras de linha visíveis (\n), para conferir a formatação.
      console.log(
        `${logTag} Fim do texto publicado (${sourceCaption.includes(LINK_SLOT) ? 'link no lugar do original' : 'link no fim'}): ` +
          JSON.stringify(sourceCaption.slice(-150)),
      );
      if (!image && awaitingImage.has(deal.dedupKey)) {
        console.log(`[Promoliza] Oferta ignorada: ${deal.dedupKey} já aguarda a nova tentativa da foto.`);
        continue;
      }
      const outgoing: Deal = { dedupKey: deal.dedupKey, affiliateUrl: shortenedUrl, sourceCaption, image };
      if (!image && loaded.failed) {
        waitingForImage.push(outgoing);
        continue;
      }
      await sink.publish(outgoing);
    }
  } finally {
    if (waitingForImage.length > 0) scheduleRetry(waitingForImage, candidate, sink, options);
  }
}

function scheduleRetry(deals: Deal[], candidate: DealCandidate, sink: DealSink, options: PipelineOptions): void {
  const { loadImage, logTag } = candidate;
  if (awaitingImage.size + deals.length > MAX_AWAITING_IMAGE) {
    console.warn(`${logTag} Foto não baixou e já há ${awaitingImage.size} oferta(s) em espera; ${deals.length} descartada(s).`);
    return;
  }
  for (const deal of deals) awaitingImage.add(deal.dedupKey);
  console.log(
    `${logTag} Foto não baixou; ${deals.length} oferta(s) aguardando nova tentativa em ` +
      `${Math.round(IMAGE_RETRY_DELAY_MS / 60_000)} min (não sai sem foto).`,
  );
  (options.scheduleImageRetry ?? defaultScheduleImageRetry)(() => retryImage(deals, loadImage, sink, logTag));
}

/** Só para testes: esvazia as ofertas em espera, para um teste que falhou não contaminar os seguintes. */
export function resetImageRetriesForTests(): void {
  awaitingImage.clear();
}

async function retryImage(
  deals: Deal[],
  loadImage: () => Promise<LoadedImage>,
  sink: DealSink,
  logTag: string,
): Promise<void> {
  try {
    let image: Buffer | undefined;
    try {
      image = (await loadImage()).image;
    } catch (error) {
      console.warn(`${logTag} Nova tentativa da foto falhou: ${describeError(error)}`);
    }
    for (const deal of deals) {
      if (!image) {
        console.log(`${logTag} Oferta descartada: a foto não baixou nem na nova tentativa (${deal.dedupKey}).`);
        continue;
      }
      try {
        if (sink.isAlreadyPosted(deal.dedupKey)) continue;
        console.log(`${logTag} Foto baixada na nova tentativa (${image.length} bytes); oferta segue: ${deal.dedupKey}.`);
        await sink.publish({ ...deal, image });
      } catch (error) {
        console.error(
          `❌ ${logTag} Oferta ${deal.dedupKey} não publicada após a nova tentativa da foto: ` +
            describeError(error),
        );
      }
    }
  } finally {
    for (const deal of deals) awaitingImage.delete(deal.dedupKey);
  }
}
