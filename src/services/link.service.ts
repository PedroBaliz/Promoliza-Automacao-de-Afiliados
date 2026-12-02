import axios from 'axios';
import { buildAffiliateUrl } from '../utils/affiliate';
import { describeError } from '../utils/errors';

const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 10_000;
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

const MERCADO_LIVRE_HOSTS = new Set([
  'mercadolivre.com.br',
  'mercadolivre.com',
  'produto.mercadolivre.com.br',
  'mercadolibre.com',
  'meli.la',
]);

// Encurtadores que grupos de ofertas costumam usar por cima do link do ML.
// Só esses hosts (e os do ML) são acessados: qualquer outro é descartado antes de
// qualquer requisição, para o bot não ser usado para acessar endereços internos (SSRF).
const SHORTENER_HOSTS = new Set([
  'bit.ly',
  'tinyurl.com',
  'is.gd',
  'cutt.ly',
  'shorturl.at',
  'encurtador.com.br',
  'abre.ai',
  'rebrand.ly',
  'ow.ly',
  'tiny.cc',
  't.co',
]);

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
}

export function isMercadoLivreHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  return (
    MERCADO_LIVRE_HOSTS.has(host) ||
    host.endsWith('.mercadolivre.com.br') ||
    host.endsWith('.mercadolivre.com') ||
    host.endsWith('.mercadolibre.com')
  );
}

function isAllowedHop(url: URL): boolean {
  if (!['http:', 'https:'].includes(url.protocol)) return false;
  if (url.username || url.password) return false;
  return isMercadoLivreHost(url.hostname) || SHORTENER_HOSTS.has(normalizeHost(url.hostname));
}

/**
 * Chave de deduplicação estável para o mesmo produto, independente do encurtador, do
 * grupo de origem ou dos parâmetros de rastreio: o ID MLB quando existe, senão a URL
 * canônica sem query.
 */
// Parâmetros que mudam a cada compartilhamento sem mudar a oferta.
const TRACKING_PARAM_PATTERN = /^(utm_.*|matt_.*|tag|ref|tracking_id|c_id|c_uid|sid|source|forceinapp|reco_.*)$/i;

export function buildDedupKey(url: URL): string {
  const mlbId = url.href.match(/MLB-?(\d{5,})/i);
  if (mlbId) return `ml:MLB${mlbId[1]}`;

  // Sem ID de produto: a query distingue ofertas diferentes na mesma página (ex.: /ofertas?promotion_id=...).
  const path = url.pathname.replace(/\/+$/, '').toLowerCase();
  const query = [...url.searchParams.entries()]
    .filter(([name]) => !TRACKING_PARAM_PATTERN.test(name))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => `${name}=${value}`)
    .join('&');
  return `ml:url:${normalizeHost(url.hostname)}${path}${query ? `?${query}` : ''}`;
}

export interface ResolvedDeal {
  finalUrl: string;
  affiliateUrl: string;
  dedupKey: string;
}

/**
 * @param messageText texto da mensagem de origem; confere o produto quando a página
 * /social/ não diz qual é (ver extractSocialProductUrl).
 */
export async function resolveMercadoLivreLink(rawUrl: string, messageText = ''): Promise<ResolvedDeal | null> {
  let current: URL;
  try {
    current = new URL(rawUrl);
  } catch {
    return null;
  }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isAllowedHop(current)) {
      console.log(`[Link] URL ignorada: host não permitido (${current.hostname || current.protocol}).`);
      return null;
    }

    let response;
    try {
      // Redirecionamentos são seguidos manualmente para revalidar o host em cada salto.
      response = await axios.get(current.toString(), {
        maxRedirects: 0,
        timeout: REQUEST_TIMEOUT_MS,
        responseType: 'stream',
        headers: { 'User-Agent': BROWSER_USER_AGENT },
        validateStatus: () => true,
      });
    } catch (error) {
      console.log(`[Link] Falha ao acessar ${current.hostname}: ${describeError(error)}`);
      return null;
    }
    response.data?.destroy?.();

    const location = response.headers?.location;
    if (response.status >= 300 && response.status < 400 && typeof location === 'string') {
      try {
        current = new URL(location, current);
      } catch {
        return null;
      }
      continue;
    }

    // 403/429 do ML costumam ser bloqueio de robô: o link continua válido para o usuário.
    const acceptable = response.status < 300 || [403, 429].includes(response.status);
    if (!acceptable) {
      console.log(`[Link] URL ignorada: HTTP ${response.status} em ${current.hostname}.`);
      return null;
    }

    if (!isMercadoLivreHost(current.hostname)) {
      console.log(`[Link] URL ignorada: destino fora do Mercado Livre (${current.hostname}).`);
      return null;
    }

    // meli.la é o encurtador de afiliado do ML: se ele não redirecionou (ex.: 403 de robô),
    // publicá-lo manteria a atribuição de quem criou o link, não a nossa.
    if (normalizeHost(current.hostname) === 'meli.la') {
      console.log(`[Link] URL ignorada: meli.la não redirecionou (HTTP ${response.status}).`);
      return null;
    }

    // Página de afiliado (/social/<afiliado>?ref=...): o caminho credita quem postou e o produto
    // vem criptografado no ref. Em vez de republicar esse link, extraímos da página o link do
    // produto e aplicamos a nossa tag nele.
    if (/^\/social\//i.test(current.pathname)) {
      const productUrl = await fetchSocialProductUrl(current, messageText);
      if (!productUrl) {
        console.log('[Link] URL ignorada: página de afiliado sem produto identificável (/social/).');
        return null;
      }
      console.log(`[Link] Página de afiliado convertida para o produto: ${productUrl}`);
      current = new URL(productUrl);
    }

    const finalUrl = current.toString();
    return {
      finalUrl,
      affiliateUrl: buildAffiliateUrl(compactProductUrl(finalUrl)),
      dedupKey: buildDedupKey(current),
    };
  }

  console.log('[Link] URL ignorada: redirecionamentos demais.');
  return null;
}

const MAX_SOCIAL_PAGE_BYTES = 3 * 1024 * 1024;

/**
 * Extrai o link do produto principal de uma página /social/<afiliado> do ML.
 * A página traz o produto da oferta e vários recomendados; o principal é o "gatilho"
 * das recomendações (trigger_type "product").
 *
 * Formato novo (dez/2026): o gatilho vem sem trigger_type, como
 * {"category_id":…,"item_id":"","product_id":"MLB…"}. Com product_id, o produto é o card
 * com esse id; sem ele, é o primeiro card da vitrine, aceito só se o nome bater com o
 * texto da mensagem, para nunca publicar o produto errado.
 */
export function extractSocialProductUrl(html: string, messageText = ''): string | null {
  const text = html.replace(/\\u002F/gi, '/').replace(/\\\//g, '/');
  return (
    extractCatalogProductUrl(text) ??
    extractUserProductUrl(text) ??
    extractItemUrl(text) ??
    extractLandingTriggerUrl(text) ??
    extractFirstCardUrl(text, messageText)
  );
}

// Links dos cards da vitrine (polycard) das páginas /social/.
const CARD_LINK_PATTERN =
  /href="(https:\/\/(?:www\.|produto\.)?mercadolivre\.com\.br\/[^"]+?polycard_client=recommendations_home_affiliate-profile[^"]*)"/gi;

function cardLinks(text: string): string[] {
  return [...text.matchAll(CARD_LINK_PATTERN)].map((match) => match[1].replace(/&amp;/g, '&'));
}

/**
 * Limpa o link de um card: tira fragmento e rastreio de quem postou, mantendo só o que
 * define o anúncio da oferta (pdp_filters=item_id:MLB… e searchVariation).
 */
export function cleanCardUrl(href: string): string | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (!isMercadoLivreHost(url.hostname)) return null;
  const kept = new URLSearchParams();
  const pdpFilters = url.searchParams.get('pdp_filters');
  if (pdpFilters && /^item_id:MLB\d+$/i.test(pdpFilters)) kept.set('pdp_filters', pdpFilters);
  const variation = url.searchParams.get('searchVariation');
  if (variation && /^\d+$/.test(variation)) kept.set('searchVariation', variation);
  const query = kept.toString();
  return `${url.origin}${url.pathname}${query ? `?${query}` : ''}`;
}

// A: gatilho no formato novo com product_id (ou item_id) preenchido.
function extractLandingTriggerUrl(text: string): string | null {
  const trigger = text.match(/"landing":"affiliate-profile","trigger":\{([^{}]*)\}/)?.[1];
  if (!trigger) return null;
  const productId = trigger.match(/"product_id":"MLB(\d+)"/)?.[1];
  const itemId = trigger.match(/"item_id":"MLB(\d+)"/)?.[1];
  if (!productId && !itemId) return null;

  const cards = cardLinks(text);
  const card =
    (productId && cards.find((href) => new RegExp(`/p/MLB${productId}(?!\\d)`, 'i').test(href))) ||
    (itemId && cards.find((href) => new RegExp(`MLB-?${itemId}(?!\\d)`, 'i').test(href)));
  return card ? cleanCardUrl(card) : null;
}

const STOPWORDS = new Set(
  'com sem para por pra dos das del uma uns umas que mais muito cor kit unidade unidades original novo nova the and for'.split(' '),
);

function significantWords(text: string): Set<string> {
  const normalized = text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  return new Set((normalized.match(/[a-z0-9]+/g) ?? []).filter((word) => word.length >= 3 && !STOPWORDS.has(word)));
}

/** Nome do produto tirado do caminho do link (slug antes de /p/ ou /up/, ou depois do MLB-…). */
function cardSlug(href: string): string {
  const path = new URL(href).pathname;
  const slug = path.match(/^\/([^/]+)\/(?:p|up)\//)?.[1] ?? path.match(/MLB-?\d+-(.+?)(?:-_JM)?$/i)?.[1] ?? '';
  return slug.replace(/-/g, ' ');
}

/**
 * O nome do card bate com a mensagem quando ao menos 2 palavras significativas coincidem
 * e, além disso, 3 ou mais coincidem ou metade das palavras do nome aparece na mensagem.
 */
export function cardMatchesMessage(cardName: string, messageText: string): boolean {
  const cardWords = significantWords(cardName);
  if (cardWords.size === 0) return false;
  const messageWords = significantWords(messageText);
  const common = [...cardWords].filter((word) => messageWords.has(word)).length;
  return common >= 2 && (common >= 3 || common / cardWords.size >= 0.5);
}

// B: sem id no gatilho, o produto da oferta é o primeiro card da vitrine.
function extractFirstCardUrl(text: string, messageText: string): string | null {
  if (!messageText) return null;
  const first = cardLinks(text)[0];
  if (!first) return null;
  const name = cardSlug(first);
  if (!cardMatchesMessage(name, messageText)) {
    console.log(
      `[Link] Primeiro card da página /social/ não bate com a mensagem: card="${name}" ` +
        `mensagem=${JSON.stringify(messageText.slice(0, 80))}`,
    );
    return null;
  }
  return cleanCardUrl(first);
}

/** Tipo do gatilho da página /social/ (para log quando o produto não é identificado). */
export function socialTriggerType(html: string): string | null {
  return html.match(/"trigger":\{"trigger_type":"([^"]+)"/)?.[1] ?? null;
}

// Gatilho "product": produto de catálogo, link /p/MLB<id> (ou anúncio MLB-<id>).
function extractCatalogProductUrl(text: string): string | null {
  const trigger = text.match(/"trigger":\{"trigger_type":"product","item_info":\{"id":"MLB(\d+)"/);
  if (!trigger) return null;

  const digits = trigger[1];
  const productLink = new RegExp(
    `https://(?:www\\.|produto\\.)?mercadolivre\\.com\\.br/[^"'\\s<>?#]*?(?:/p/MLB${digits}|MLB-${digits})(?!\\d)[^"'\\s<>?#]*`,
    'i',
  );
  return text.match(productLink)?.[0] ?? null;
}

/**
 * Gatilho "user_product": produto de vendedor, link /<slug>/up/MLBU<id>. O anúncio exato
 * (com o preço da oferta) vem em pdp_filters=item_id:MLB<id>, que é mantido; o resto da
 * query e o fragmento são rastreio de quem postou e ficam de fora.
 */
function extractUserProductUrl(text: string): string | null {
  const trigger = text.match(
    /"trigger":\{"trigger_type":"user_product","item_info":\{"id":"MLB(\d+)"[^{}]*\}(?:,"product_info":\{[^{}]*\})?,"user_product_info":\{"id":"MLBU(\d+)"/,
  );
  if (!trigger) return null;

  const [, itemDigits, userProductDigits] = trigger;
  const productPath = text.match(
    new RegExp(
      `https://(?:www\\.)?mercadolivre\\.com\\.br/[^"'\\s<>?#]*?/up/MLBU${userProductDigits}(?![\\d])`,
      'i',
    ),
  )?.[0];
  if (!productPath) return null;

  return `${productPath}?pdp_filters=${encodeURIComponent(`item_id:MLB${itemDigits}`)}`;
}

/**
 * Gatilho "item": anúncio comum, link produto.mercadolivre.com.br/MLB-<id>-<nome>-_JM.
 * Só o searchVariation (cor/tamanho da oferta) é mantido; o resto é rastreio de quem postou.
 */
function extractItemUrl(text: string): string | null {
  const trigger = text.match(/"trigger":\{"trigger_type":"item","item_info":\{"id":"MLB(\d+)"/);
  if (!trigger) return null;

  const link = text.match(
    new RegExp(
      `https://(?:www\\.|produto\\.)?mercadolivre\\.com\\.br/MLB-${trigger[1]}(?![\\d])[^"'\\s<>?#]*(\\?[^"'\\s<>#]*)?`,
      'i',
    ),
  );
  if (!link) return null;

  const path = link[0].split('?')[0];
  const variation = link[1]?.match(/[?&](?:amp;)?searchVariation=(\d+)/)?.[1];
  return variation ? `${path}?searchVariation=${variation}` : path;
}

async function fetchSocialProductUrl(socialUrl: URL, messageText: string): Promise<string | null> {
  try {
    const response = await axios.get(socialUrl.toString(), {
      maxRedirects: 0,
      timeout: REQUEST_TIMEOUT_MS,
      responseType: 'text',
      maxContentLength: MAX_SOCIAL_PAGE_BYTES,
      headers: { 'User-Agent': BROWSER_USER_AGENT, 'Accept-Language': 'pt-BR' },
      validateStatus: (status) => status >= 200 && status < 300,
    });
    const html = String(response.data);
    const productUrl = extractSocialProductUrl(html, messageText);
    if (!productUrl) {
      const blocked = /suspicious-traffic|account-verification/.test(html);
      console.log(
        `[Link] Página de afiliado sem produto reconhecido (gatilho=${socialTriggerType(html) ?? 'nenhum'}` +
          `${blocked ? ', bloqueio anti-robô do Mercado Livre' : ''}): ${socialUrl.pathname}`,
      );
    }
    return productUrl;
  } catch (error) {
    console.log(`[Link] Falha ao ler a página de afiliado: ${describeError(error)}`);
    return null;
  }
}

/**
 * Versão curta do link do produto, sem o nome no caminho e sem parâmetros de rastreio.
 * Continua no domínio do ML, então o celular abre o app direto (um encurtador de fora
 * faz o toque passar pelo navegador antes). Formatos conferidos no site em dez/2026:
 * - catálogo:  www.mercadolivre.com.br/p/MLB<id>[?pdp_filters=item_id:MLB<id>]
 * - vendedor:  www.mercadolivre.com.br/up/MLBU<id>[?pdp_filters=item_id:MLB<id>]
 * - anúncio:   produto.mercadolivre.com.br/MLB-<id>[?searchVariation=<id>] (com www. dá 404)
 * Qualquer outro link (listas, ofertas, busca) volta sem mudança.
 */
export function compactProductUrl(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  if (!isMercadoLivreHost(url.hostname)) return rawUrl;

  const pdpFilters = url.searchParams.get('pdp_filters');
  const pdpQuery =
    pdpFilters && /^item_id:MLB\d+$/i.test(pdpFilters) ? `?${new URLSearchParams({ pdp_filters: pdpFilters })}` : '';

  const userProduct = url.pathname.match(/\/up\/(MLBU\d+)(?:\/|$)/i);
  if (userProduct) return `https://www.mercadolivre.com.br/up/${userProduct[1].toUpperCase()}${pdpQuery}`;

  const catalog = url.pathname.match(/\/p\/(MLB\d+)(?:\/|$)/i);
  if (catalog) return `https://www.mercadolivre.com.br/p/${catalog[1].toUpperCase()}${pdpQuery}`;

  const item = url.pathname.match(/^\/MLB-?(\d+)(?:[-/]|$)/i);
  if (item) {
    const variation = url.searchParams.get('searchVariation');
    const query = variation && /^\d+$/.test(variation) ? `?searchVariation=${variation}` : '';
    return `https://produto.mercadolivre.com.br/MLB-${item[1]}${query}`;
  }

  return rawUrl;
}

/** Encurta com o is.gd. Desligado por padrão: só é usado com SHORTEN_LINKS=true. */
export async function shortenUrl(url: string): Promise<string> {
  try {
    const response = await axios.get('https://is.gd/create.php', {
      params: { format: 'simple', url },
      timeout: REQUEST_TIMEOUT_MS,
      responseType: 'text',
      validateStatus: (status) => status >= 200 && status < 300,
    });
    const shortenedUrl = String(response.data).trim();

    if (!/^https?:\/\/is\.gd\/[A-Za-z0-9]+$/.test(shortenedUrl)) {
      throw new Error('O encurtador retornou uma resposta inválida.');
    }

    return shortenedUrl;
  } catch (error) {
    console.error(`[Link] Não foi possível encurtar o link afiliado; usando o link completo: ${describeError(error)}`);
    return url;
  }
}

// Só caracteres válidos em URL: emoji, "…", "»" e aspas grudados no link ficam de fora.
const URL_PATTERN = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'*+,;=%]+/gi;

export function extractUrls(text: string): string[] {
  const urls = (text.match(URL_PATTERN) || []).map((url) => url.replace(/[.,!?;:'*]+$/, ''));
  // Deduplica depois de limpar a pontuação, senão "link." e "link" contam como dois.
  return [...new Set(urls)];
}
