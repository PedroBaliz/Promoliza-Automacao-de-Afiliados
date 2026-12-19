import { TelegramClient, errors, utils } from 'telegram';
import { StringSession } from 'telegram/sessions';
import readline from 'readline';
import { config } from '../config/env.config';
import { TelegramPermanentError, TelegramTransientError } from '../providers/telegram.provider';
import { describeError } from '../utils/errors';
import { withTimeout } from '../utils/timeout';
import { LINK_SLOT } from '../utils/caption';
import { extractUrls } from './link.service';
import { DealSink, LoadedImage, publishDeals } from './deal-pipeline';

export type { Deal, DealSink } from './deal-pipeline';

const POLL_INTERVAL_MS = 10_000;
const TELEGRAM_CALL_TIMEOUT_MS = 60_000;
const MESSAGES_PER_POLL = 100;
// Só para erros inesperados ligados à própria mensagem; falhas do canal não contam.
const MAX_ATTEMPTS_PER_MESSAGE = 10;
const MAX_PUBLISH_BACKOFF_MS = 5 * 60_000;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
// Sem uma consulta bem-sucedida nesse intervalo, /health passa a responder 503.
const HEALTHY_POLL_WINDOW_MS = 3 * 60_000;

// Links sem http(s) que o Telegram mostra como clicáveis e que não podem ir para o nosso canal.
const BARE_LINK_PATTERN =
  /(?<![\w@./])(?:www\.|t\.me\/|telegram\.me\/|wa\.me\/|chat\.whatsapp\.com\/|meli\.la\/|bit\.ly\/|tinyurl\.com\/|cutt\.ly\/|is\.gd\/|(?:[a-z0-9-]+\.)*mercadoli[vb]re\.com(?:\.br)?\/)\S*/gi;
// Linhas que só sobram como rótulo depois que o link foi removido ("🔗 Link:", "👉 Compre aqui").
const ORPHAN_LABEL_LINE =
  /^[ \t\p{Extended_Pictographic}️‍:➡-]*(?:link(?: d[ao] (?:oferta|produto))?|compre(?: aqui)?|comprar|acesse(?: aqui)?|clique aqui)[ \t\p{Extended_Pictographic}️‍:➡-]*$/gimu;
// Emoji que apontava para o link removido ("Achado no Mercado Livre 👉"): sem o link, fica solto no fim da linha.
const POINTER = String.raw`(?:(?:👉|👇|🔗)\p{Emoji_Modifier}?|[⬇➡↘⤵]️?)`;
const TRAILING_POINTER = new RegExp(String.raw`[ \t:]*${POINTER}(?:[ \t:]*${POINTER})*[ \t:]*$`, 'gmu');
// Linha que sobrou só com emoji/símbolos (sem nenhuma letra ou número) depois de tirar o link.
const SYMBOL_ONLY_LINE = /^[^\p{L}\p{N}\n]+$/gmu;

function prompt(label: string): Promise<string> {
  const terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    terminal.question(label, (answer) => {
      terminal.close();
      resolve(answer.trim());
    });
  });
}

function normalizeCode(value: string): string {
  return value.replace(/\D/g, '');
}

function messageDateToDate(value: unknown): Date | undefined {
  if (value instanceof Date) return value;
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return new Date(value < 10_000_000_000 ? value * 1000 : value);
}

function validateSourceChats(chats: string[]): void {
  const invalidChats = chats.filter((chat) => /\s/.test(chat) && !/^-?\d+$/.test(chat));
  if (invalidChats.length > 0) {
    throw new Error(
      `TELEGRAM_SOURCE_CHATS contém identificadores inválidos: ${invalidChats.join(', ')}. ` +
        'Use @username ou o ID numérico do grupo, não o nome exibido.',
    );
  }
}

function urlEntityRanges(message: any): Array<{ offset: number; length: number }> {
  return (message.entities || [])
    .filter((entity: any) => entity.className === 'MessageEntityUrl')
    .map((entity: any) => ({ offset: entity.offset, length: entity.length }));
}

export function collectMessageUrls(message: any): string[] {
  const text: string = message.message || '';
  const urls = extractUrls(text);

  // Links sem esquema (ex.: "meli.la/abc") chegam como MessageEntityUrl; offsets são UTF-16, como no JS.
  for (const { offset, length } of urlEntityRanges(message)) {
    const value = text.slice(offset, offset + length).trim();
    if (value) urls.push(/^https?:\/\//i.test(value) ? value : `https://${value}`);
  }

  for (const entity of message.entities || []) {
    if (entity.className === 'MessageEntityTextUrl' && typeof entity.url === 'string') {
      urls.push(entity.url);
    }
  }

  for (const row of message.buttons || []) {
    for (const button of row) {
      if (button.url) urls.push(button.url);
    }
  }

  return [...new Set(urls)];
}

/** Links sem http(s) (ex.: "meli.la/abc"), devolvidos com https:// para poderem ser resolvidos. */
export function extractBareLinks(text: string): string[] {
  return (text.match(BARE_LINK_PATTERN) || [])
    .map((link) => link.replace(/[.,!?;:'*)\]]+$/, ''))
    .filter(Boolean)
    .map((link) => `https://${link}`);
}

/** Texto da origem com cada link visível trocado por um marcador; links[i] é o link do marcador i. */
export interface LinkTemplate {
  text: string;
  links: string[];
}

// Marcadores em caracteres de uso privado do Unicode: não aparecem em mensagens reais.
const TOKEN_PATTERN = /\uE000(\d+)\uE001/g;
// Onde havia o link de outra oferta (removido), para limpar a linha que ficou s\u00F3 com r\u00F3tulo.
const REMOVED_LINK = '\uE002';

/**
 * Troca cada link visível do texto por um marcador, guardando o link na mesma forma em que
 * collectMessageUrls/collectWhatsAppUrls o entregam ao pipeline. Assim cada oferta sabe em que
 * ponto do texto estava o seu link.
 */
export function tokenizeLinks(text: string, entities: any[] = []): LinkTemplate {
  const links: string[] = [];
  const token = (url: string) => `\uE000${links.push(url) - 1}\uE001`;
  let result = text;

  // Links marcados pelo Telegram (MessageEntityUrl): numerados na ordem do texto e trocados
  // do fim para o começo, para os offsets das entidades continuarem válidos.
  const marked = urlEntityRanges({ entities })
    .sort((a, b) => a.offset - b.offset)
    .map(({ offset, length }) => {
      const value = text.slice(offset, offset + length).trim();
      return { offset, length, mark: token(/^https?:\/\//i.test(value) ? value : `https://${value}`) };
    });
  for (const { offset, length, mark } of marked.reverse()) {
    result = result.slice(0, offset) + mark + result.slice(offset + length);
  }

  result = result
    .replace(/\[([^\]]*)\]\((?:https?:\/\/)[^\s)]+\)/gi, '$1')
    .replace(/https?:\/\/[^\s<>()\uE000]+/gi, (span) => {
      const url = extractUrls(span)[0];
      return url ? token(url) : '';
    })
    .replace(BARE_LINK_PATTERN, (span) => {
      const bare = span.split('\uE000')[0];
      const rest = span.slice(bare.length);
      const url = bare.replace(/[.,!?;:'*)\]]+$/, '');
      return (url ? token(`https://${url}`) : '') + rest;
    });

  return { text: result, links };
}

/**
 * Texto final de uma oferta: o link `targetUrl` (primeira ocorrência) vira LINK_SLOT, onde o
 * link de afiliado vai entrar; os demais links saem, junto com rótulos e emojis que só
 * apontavam para eles. Sem `targetUrl` (ou se ele não aparece no texto), todos os links saem.
 */
export function renderSourceCaption(template: LinkTemplate, targetUrl?: string): string {
  let used = false;
  const text = template.text
    .replace(TOKEN_PATTERN, (_, index: string) => {
      if (!used && targetUrl && template.links[Number(index)] === targetUrl) {
        used = true;
        return LINK_SLOT;
      }
      return REMOVED_LINK;
    })
    // Linha que perdeu o link e ficou só com um rótulo ("Verde:", "Cor preta:"): sai inteira.
    .replace(new RegExp(`^.*${REMOVED_LINK}.*$`, 'gmu'), (line) => {
      const rest = line.replaceAll(REMOVED_LINK, '').trim();
      return /^[^\n]{0,40}:$/u.test(rest) ? '' : line.replaceAll(REMOVED_LINK, '');
    });
  return cleanupSourceText(text);
}

export function removeLinksFromSourceText(text: string, entities: any[] = []): string {
  return renderSourceCaption(tokenizeLinks(text, entities));
}

function cleanupSourceText(text: string): string {
  return text
    .replace(ORPHAN_LABEL_LINE, '')
    .replace(TRAILING_POINTER, '')
    .replace(SYMBOL_ONLY_LINE, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

type SourceChat = { id: string; entity: any };

// Erros em que a sessão do Telegram deixou de valer; tentar de novo não resolve.
const SESSION_INVALID_PATTERN = /AUTH_KEY_DUPLICATED|AUTH_KEY_UNREGISTERED|SESSION_REVOKED|USER_DEACTIVATED/;

export function isSessionInvalidError(error: unknown): boolean {
  const message = (error as { errorMessage?: string; message?: string } | undefined)?.errorMessage ??
    (error instanceof Error ? error.message : String(error));
  return SESSION_INVALID_PATTERN.test(message);
}

export function explainSessionError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/AUTH_KEY_DUPLICATED/.test(message)) {
    return (
      'A sessão do Telegram foi usada por DOIS processos ao mesmo tempo e o Telegram a invalidou. ' +
      'Garanta uma única instância (Railway: 1 réplica, RAILWAY_DEPLOYMENT_OVERLAP_SECONDS=0, nenhum ' +
      'ambiente de PR/staging com a mesma variável, nada rodando no seu computador), gere uma nova com ' +
      '`npm run session` e atualize TELEGRAM_SOURCE_SESSION.'
    );
  }
  return 'A sessão do Telegram não é mais válida. Gere uma nova com `npm run session` e atualize TELEGRAM_SOURCE_SESSION.';
}

export class TelegramSourceService {
  private readonly client: TelegramClient;
  private sourceChats: SourceChat[] = [];
  private readonly lastMessageIds = new Map<string, number>();
  private readonly failedAttempts = new Map<string, number>();
  private polling = false;
  private pausedUntil = 0;
  private publishFailures = 0;
  private pollTimer: NodeJS.Timeout | undefined;
  private lastSuccessfulPollAt = 0;

  constructor(
    private readonly sink: DealSink,
    private readonly onFatalError?: (error: unknown) => void,
  ) {
    this.client = new TelegramClient(
      new StringSession(config.telegram.sourceSession),
      config.telegram.apiId,
      config.telegram.apiHash,
      // O bot roda 24h: continua tentando reconectar em vez de desistir após poucas falhas.
      { connectionRetries: Number.POSITIVE_INFINITY, retryDelay: 5_000 },
    );
  }

  /** Encerra a conexão MTProto. Chamado no desligamento para não deixar a sessão "pendurada". */
  async stop(): Promise<void> {
    clearInterval(this.pollTimer);
    await withTimeout(this.client.destroy(), 5_000, '[TelegramSource] desconexão').catch(() => undefined);
  }

  isHealthy(): boolean {
    return this.lastSuccessfulPollAt > 0 && Date.now() - this.lastSuccessfulPollAt < HEALTHY_POLL_WINDOW_MS;
  }

  async start(): Promise<void> {
    if (
      !config.telegram.apiId ||
      !config.telegram.apiHash ||
      !config.telegram.sourcePhone ||
      config.telegram.sourceChats.length === 0
    ) {
      throw new Error(
        'Configure TELEGRAM_API_ID, TELEGRAM_API_HASH, TELEGRAM_SOURCE_PHONE e TELEGRAM_SOURCE_CHATS para ler grupos.',
      );
    }

    validateSourceChats(config.telegram.sourceChats);

    if (!config.telegram.sourceSession && !process.stdin.isTTY) {
      throw new Error(
        'TELEGRAM_SOURCE_SESSION está vazio e não há terminal interativo para fazer login. ' +
          'Gere a sessão rodando `npm run dev` no seu computador e cole o valor no .env.',
      );
    }

    await this.client.start({
      phoneNumber: async () => config.telegram.sourcePhone,
      phoneCode: async () => normalizeCode(await prompt('Código recebido no Telegram: ')),
      password: async () => prompt('Senha 2FA do Telegram: '),
      onError: (error) => console.error(`[TelegramSource] Erro de autenticação: ${describeError(error)}`),
    });

    console.log('[TelegramSource] Conectado.');
    if (!config.telegram.sourceSession) {
      // Só chega aqui com terminal interativo (verificado acima), nunca em logs de produção.
      console.log('[TelegramSource] Sessão gerada. Salve o valor abaixo em TELEGRAM_SOURCE_SESSION.');
      console.log('[TelegramSource] ATENÇÃO: esse valor dá acesso total à sua conta. Não compartilhe.');
      console.log(this.client.session.save());
    }

    this.sourceChats = await this.resolveSourceChats();
    await this.initializePolling();
    this.lastSuccessfulPollAt = Date.now();
    this.pollTimer = setInterval(() => {
      void this.pollSourceChats();
    }, POLL_INTERVAL_MS);
    console.log(`[TelegramSource] Monitorando ${this.sourceChats.length} chat(s) de origem.`);
  }

  private async resolveSourceChats(): Promise<SourceChat[]> {
    // A StringSession não guarda o cache de entidades: IDs numéricos só resolvem depois
    // de carregar os diálogos da conta.
    if (config.telegram.sourceChats.some((chat) => /^-?\d+$/.test(chat))) {
      try {
        await this.client.getDialogs({ limit: 500 });
      } catch (error) {
        console.warn(`[TelegramSource] Não foi possível carregar os diálogos: ${describeError(error)}`);
      }
    }

    const results = await Promise.allSettled(
      config.telegram.sourceChats.map(async (chat) => {
        const entity = await this.client.getEntity(chat);
        const chatId = utils.getPeerId(entity);
        console.log(`[TelegramSource] Chat de origem resolvido: ${chat} (${chatId})`);
        return { id: chatId, entity };
      }),
    );

    const resolved: SourceChat[] = [];
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') resolved.push(result.value);
      else {
        console.error(
          `❌ [TelegramSource] Não foi possível resolver o chat "${config.telegram.sourceChats[index]}": ` +
            describeError(result.reason),
        );
      }
    });

    if (resolved.length === 0) {
      throw new Error('Nenhum chat de TELEGRAM_SOURCE_CHATS pôde ser resolvido.');
    }
    return resolved;
  }

  private async initializePolling(): Promise<void> {
    for (const chat of this.sourceChats) {
      const messages = await withTimeout(
        this.client.getMessages(chat.entity, { limit: 1 }),
        TELEGRAM_CALL_TIMEOUT_MS,
        '[TelegramSource] leitura inicial',
      );
      const latestMessage = messages[0];
      this.lastMessageIds.set(chat.id, latestMessage?.id || 0);
      console.log(
        `[TelegramSource] Ponto inicial: chat=${chat.id} mensagem=${latestMessage?.id || 'nenhuma'}.`,
      );
    }
  }

  private async pollSourceChats(): Promise<void> {
    if (this.polling || Date.now() < this.pausedUntil) return;
    this.polling = true;

    try {
      let anyChatRead = false;
      for (const chat of this.sourceChats) {
        // Um chat com erro (ex.: grupo que ficou privado) não impede a leitura dos outros.
        try {
          await this.pollChat(chat);
          anyChatRead = true;
        } catch (error: unknown) {
          if (
            error instanceof errors.FloodWaitError ||
            error instanceof TelegramTransientError ||
            isSessionInvalidError(error)
          ) {
            throw error;
          }
          console.error(`[TelegramSource] Erro ao consultar o chat ${chat.id}: ${describeError(error)}`);
        }
      }
      if (anyChatRead) this.lastSuccessfulPollAt = Date.now();
      this.publishFailures = 0;
    } catch (error: unknown) {
      if (isSessionInvalidError(error)) {
        // Sessão invalidada: seguir tentando só piora. Avisa o processo para encerrar.
        this.onFatalError?.(error);
      } else if (error instanceof errors.FloodWaitError) {
        this.pausedUntil = Date.now() + error.seconds * 1000;
        console.warn(`[TelegramSource] FloodWait do Telegram: pausando a leitura por ${error.seconds}s.`);
      } else if (error instanceof TelegramTransientError) {
        // Problema no canal de publicação (rede, 5xx, 429, token, permissão): pausa sem descartar ofertas.
        this.publishFailures++;
        const backoff = Math.min(MAX_PUBLISH_BACKOFF_MS, 15_000 * 2 ** (this.publishFailures - 1));
        const pauseMs = error.retryAfterMs ?? backoff;
        this.pausedUntil = Date.now() + pauseMs;
        console.error(
          `[TelegramSource] Publicação no Telegram indisponível; nova tentativa em ${Math.round(pauseMs / 1000)}s ` +
            `(nenhuma oferta descartada): ${describeError(error)}`,
        );
      } else {
        console.error(`[TelegramSource] Erro ao consultar novas mensagens: ${describeError(error)}`);
      }
    } finally {
      this.polling = false;
    }
  }

  private async pollChat(chat: SourceChat): Promise<void> {
    const lastMessageId = this.lastMessageIds.get(chat.id) || 0;
    // reverse: da mais antiga para a mais nova a partir de minId, então um acúmulo maior
    // que MESSAGES_PER_POLL é lido nos próximos ciclos em vez de ter o começo pulado.
    const messages = await withTimeout(
      this.client.getMessages(chat.entity, { minId: lastMessageId, limit: MESSAGES_PER_POLL, reverse: true }),
      TELEGRAM_CALL_TIMEOUT_MS,
      '[TelegramSource] consulta de mensagens',
    );
    const newMessages = messages
      .filter((message) => message.id > lastMessageId)
      .sort((left, right) => left.id - right.id);

    for (const message of newMessages) {
      const attemptKey = `${chat.id}:${message.id}`;
      try {
        await this.handleMessage(message, chat);
        this.markProcessed(chat, message.id, attemptKey);
      } catch (error: unknown) {
        // Falhas do canal sobem sem contar tentativa: a mensagem fica para depois da pausa.
        if (
          error instanceof errors.FloodWaitError ||
          error instanceof TelegramTransientError ||
          isSessionInvalidError(error)
        ) {
          throw error;
        }

        const attempts = (this.failedAttempts.get(attemptKey) || 0) + 1;
        if (error instanceof TelegramPermanentError || attempts >= MAX_ATTEMPTS_PER_MESSAGE) {
          console.error(
            `❌ [TelegramSource] Mensagem=${message.id} descartada após ${attempts} tentativa(s): ${describeError(error)}`,
          );
          this.markProcessed(chat, message.id, attemptKey);
          continue;
        }

        this.failedAttempts.set(attemptKey, attempts);
        console.error(
          `[TelegramSource] Falha ao processar mensagem=${message.id} ` +
            `(tentativa ${attempts}/${MAX_ATTEMPTS_PER_MESSAGE}); nova tentativa no próximo ciclo: ${describeError(error)}`,
        );
        break;
      }
    }
  }

  private markProcessed(chat: SourceChat, messageId: number, attemptKey: string): void {
    this.lastMessageIds.set(chat.id, messageId);
    this.failedAttempts.delete(attemptKey);
  }

  private async handleMessage(message: any, chat: SourceChat): Promise<void> {
    const text: string = message.message || '';
    const preview = text.replace(/\s+/g, ' ').trim().slice(0, 100) || '[sem texto]';
    const rawUrls = collectMessageUrls(message);
    const messageDate = messageDateToDate(message.date);
    const messageTime = messageDate
      ? new Intl.DateTimeFormat('pt-BR', {
          dateStyle: 'short',
          timeStyle: 'medium',
          timeZone: 'America/Sao_Paulo',
        }).format(messageDate)
      : 'horário desconhecido';
    const chatName =
      chat.entity.title ||
      (chat.entity.username ? `@${chat.entity.username}` : undefined) ||
      chat.id;
    console.log(
      `[TelegramSource] Mensagem recebida: grupo="${chatName}" horário=${messageTime} ` +
        `chat=${chat.id} mensagem=${message.id} ` +
        `"${preview}" (${rawUrls.length} URL(s) encontrada(s)).`,
    );

    if (rawUrls.length === 0) {
      console.log('[TelegramSource] Mensagem ignorada: nenhum link no texto.');
      return;
    }

    const template = tokenizeLinks(text, message.entities);
    await publishDeals(
      {
        rawUrls,
        renderCaption: (rawUrl) => renderSourceCaption(template, rawUrl),
        loadImage: () => this.downloadImage(message),
        logTag: '[TelegramSource]',
      },
      this.sink,
    );
  }

  private async downloadImage(message: any): Promise<LoadedImage> {
    const isPhoto = Boolean(message.photo) || message.media?.className === 'MessageMediaPhoto';
    const document = message.document;
    const isImageDocument = /^image\/(jpeg|png|webp)$/i.test(document?.mimeType || '');
    if (!isPhoto && !isImageDocument) return {};

    if (!isPhoto) {
      const size = Number(document.size?.toString?.() ?? document.size);
      if (!Number.isFinite(size) || size > MAX_IMAGE_BYTES) {
        console.warn(`[TelegramSource] Imagem ignorada: tamanho ${size} bytes acima do limite.`);
        return {};
      }
    }

    try {
      const media = await withTimeout(
        this.client.downloadMedia(message, {}),
        TELEGRAM_CALL_TIMEOUT_MS,
        '[TelegramSource] download de mídia',
      );
      if (Buffer.isBuffer(media) && media.length > MAX_IMAGE_BYTES) return {};
      // Veio vazio sem erro: trata como falha de download, para tentar de novo.
      return Buffer.isBuffer(media) && media.length > 0 ? { image: media } : { failed: true };
    } catch (error) {
      if (error instanceof errors.FloodWaitError) throw error;
      // Não trava a mensagem: o pipeline tenta baixar de novo daqui a alguns minutos.
      console.warn(`[TelegramSource] Não foi possível baixar a imagem: ${describeError(error)}`);
      return { failed: true };
    }
  }
}
