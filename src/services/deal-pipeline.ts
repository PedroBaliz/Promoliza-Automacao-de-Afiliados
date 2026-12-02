import { LINK_SLOT } from '../utils/caption';
import { resolveMercadoLivreLink, shortenUrl } from './link.service';
import { findBlockedTerm, loadBlocklist } from '../utils/blocklist';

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

export interface DealCandidate {
  /** URLs encontradas na mensagem de origem (qualquer loja; só as do Mercado Livre viram oferta). */
  rawUrls: string[];
  /**
   * Texto da mensagem de origem para a oferta deste link: os outros links saem e o deste
   * vira LINK_SLOT (onde o link de afiliado vai entrar) quando aparece no texto.
   */
  renderCaption: (rawUrl: string) => string;
  /** Baixa a imagem da mensagem só quando há oferta nova para publicar. */
  loadImage: () => Promise<Buffer | undefined>;
  /** Prefixo dos logs, ex.: "[TelegramSource]". */
  logTag: string;
}

/**
 * Etapa comum a todas as origens: filtra os links do Mercado Livre, descarta duplicadas,
 * converte para afiliado, encurta e publica a mensagem inteira com o link convertido.
 */
export async function publishDeals(candidate: DealCandidate, sink: DealSink): Promise<void> {
  const { rawUrls, renderCaption, loadImage, logTag } = candidate;
  const seenKeys = new Set<string>();
  let image: Buffer | undefined;
  let imageLoaded = false;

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
    if (!imageLoaded) {
      image = await loadImage();
      imageLoaded = true;
    }
    console.log(
      `${logTag} Link do Mercado Livre encontrado; mídia=${image ? `${image.length} bytes` : 'não encontrada'}.`,
    );
    const sourceCaption = renderCaption(rawUrl);
    // Fim do texto que vai ser publicado, com as quebras de linha visíveis (\n), para conferir a formatação.
    console.log(
      `${logTag} Fim do texto publicado (${sourceCaption.includes(LINK_SLOT) ? 'link no lugar do original' : 'link no fim'}): ` +
        JSON.stringify(sourceCaption.slice(-150)),
    );
    await sink.publish({ dedupKey: deal.dedupKey, affiliateUrl: shortenedUrl, sourceCaption, image });
  }
}
