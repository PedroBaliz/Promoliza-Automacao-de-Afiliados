import dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import { config } from './config/env.config';
import { DatabaseService } from './services/database.service';
import { TelegramProvider } from './providers/telegram.provider';
import {
  DealSink,
  explainSessionError,
  isSessionInvalidError,
  TelegramSourceService,
} from './services/telegram-source.service';
import { WhatsAppProvider } from './providers/whatsapp.provider';
import { WhatsAppSourceService } from './services/whatsapp-source.service';
import {
  CuratedSink,
  DEFAULT_AFTER_LIMIT_MIN_DISCOUNT,
  DEFAULT_DAILY_LIMIT,
  DEFAULT_EXTRA_MIN_DISCOUNT,
  DEFAULT_GENERIC_CLOTHING_MIN_DISCOUNT,
  DEFAULT_GENERIC_EXTRA_MIN_DISCOUNT,
  DEFAULT_MAX_PER_DAY,
  DEFAULT_MAX_PER_WINDOW,
  DEFAULT_SECOND_MIN_DISCOUNT,
  DEFAULT_STRONG_DISCOUNT,
  DEFAULT_WINDOW_MS,
} from './services/curation.service';
import { parseAffiliateTag } from './utils/affiliate';
import { DEFAULT_BRAND_BONUS } from './utils/brands';
import { buildCaption, TELEGRAM_TEXT_LIMIT } from './utils/caption';
import { startDailyInvite } from './utils/daily-invite';
import { describeError } from './utils/errors';

const app = express();
app.disable('x-powered-by');

const databaseService = new DatabaseService();
const telegramProvider = new TelegramProvider();
const whatsappProvider = new WhatsAppProvider();
let source: TelegramSourceService | null = null;

app.get('/', (_req, res) => {
  res.send('🤖 Promoliza Bot está rodando com sucesso!');
});

// Usado pelo healthcheck do Docker: 200 só enquanto o Telegram estiver de fato sendo lido.
app.get('/health', (_req, res) => {
  const healthy = source?.isHealthy() ?? false;
  res.status(healthy ? 200 : 503).json({ telegram: healthy ? 'ok' : 'indisponível' });
});

app.listen(config.port, () => {
  console.log(`🌐 [HTTP] Servidor Web ativo na porta ${config.port}`);
});

const dealSink: DealSink = {
  isAlreadyPosted: (dedupKey) => databaseService.isProductPosted(dedupKey),

  async publish({ dedupKey, affiliateUrl, sourceCaption, image }) {
    // Telegram é o canal principal: se falhar, o erro sobe e a mensagem é tentada de novo.
    await telegramProvider.sendConvertedMessage(sourceCaption, affiliateUrl, image);

    // Marca como enviada logo após o Telegram: se o processo cair durante o envio ao
    // WhatsApp, a oferta não é republicada no Telegram depois do reinício.
    databaseService.savePostedProduct(dedupKey);
    console.log(`✅ [Promoliza] Oferta convertida e enviada: ${affiliateUrl}`);

    // WhatsApp é opcional: vai para uma fila própria, então nem falha nem lentidão dele
    // atrasam ou bloqueiam o Telegram.
    if (whatsappProvider.publishEnabled) {
      enqueueWhatsApp(buildCaption(sourceCaption, affiliateUrl, TELEGRAM_TEXT_LIMIT), image);
    }
  },
};

// Curadoria: as de maior desconto de cada janela, com meta diária flexível e teto.
function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
function percentEnv(value: string | undefined, fallback: number): number {
  return positiveNumber(value, fallback * 100) / 100;
}
const curatedSink = new CuratedSink(dealSink, {
  windowMs: positiveNumber(process.env.CURATION_WINDOW_MINUTES, DEFAULT_WINDOW_MS / 60_000) * 60_000,
  dailyLimit: Math.floor(positiveNumber(process.env.DAILY_DEAL_LIMIT, DEFAULT_DAILY_LIMIT)),
  maxPerDay: Math.floor(positiveNumber(process.env.DAILY_DEAL_MAX, DEFAULT_MAX_PER_DAY)),
  maxPerWindow: Math.floor(positiveNumber(process.env.CURATION_MAX_PER_WINDOW, DEFAULT_MAX_PER_WINDOW)),
  extraMinDiscount: percentEnv(process.env.CURATION_EXTRA_MIN_DISCOUNT, DEFAULT_EXTRA_MIN_DISCOUNT),
  secondMinDiscount: percentEnv(process.env.CURATION_SECOND_MIN_DISCOUNT, DEFAULT_SECOND_MIN_DISCOUNT),
  afterLimitMinDiscount: percentEnv(process.env.CURATION_AFTER_LIMIT_MIN_DISCOUNT, DEFAULT_AFTER_LIMIT_MIN_DISCOUNT),
  strongDiscount: percentEnv(process.env.CURATION_STRONG_DISCOUNT, DEFAULT_STRONG_DISCOUNT),
  brandBonus: positiveNumber(process.env.BRAND_BONUS, DEFAULT_BRAND_BONUS),
  genericExtraMinDiscount: percentEnv(process.env.GENERIC_EXTRA_MIN_DISCOUNT, DEFAULT_GENERIC_EXTRA_MIN_DISCOUNT),
  genericClothingMinDiscount: percentEnv(
    process.env.GENERIC_CLOTHING_MIN_DISCOUNT,
    DEFAULT_GENERIC_CLOTHING_MIN_DISCOUNT,
  ),
});

const MAX_WHATSAPP_QUEUE = 50;
let whatsappQueue: Promise<void> = Promise.resolve();
let whatsappPending = 0;

function enqueueWhatsApp(text: string, image?: Buffer): void {
  if (whatsappPending >= MAX_WHATSAPP_QUEUE) {
    console.warn('[WhatsApp] Fila cheia (WhatsApp lento ou fora do ar); mensagem não enviada ao WhatsApp.');
    return;
  }
  whatsappPending++;
  whatsappQueue = whatsappQueue
    .then(() => whatsappProvider.sendMessage(text, image))
    .catch((error: unknown) => {
      console.error(`❌ [WhatsApp] Falha ao enviar mensagem: ${describeError(error)}`);
    })
    .finally(() => {
      whatsappPending--;
    });
}

function validateAffiliateConfig(): void {
  const affiliateTag = parseAffiliateTag();
  if (affiliateTag.kind === 'invalid') {
    throw new Error(`ML_AFFILIATE_TAG inválida: ${affiliateTag.reason}.`);
  }
  if (affiliateTag.kind === 'none') {
    console.warn('⚠️ [Promoliza] ML_AFFILIATE_TAG não configurada: os links serão publicados SEM afiliação.');
  }
}

async function start(): Promise<void> {
  validateAffiliateConfig();

  if (config.whatsapp.sourceJids.length > 0) {
    if (config.whatsapp.sourceJids.includes(config.whatsapp.groupJid)) {
      throw new Error('WHATSAPP_SOURCE_JIDS não pode conter o grupo de destino (WHATSAPP_GROUP_JID).');
    }
    new WhatsAppSourceService(whatsappProvider, curatedSink).start();
    console.log(`[WhatsAppSource] Monitorando ${config.whatsapp.sourceJids.length} grupo(s) de origem.`);
  }

  whatsappProvider.onStuckConnection(() => void shutdown(1));
  // Aviso particular ao dono (TELEGRAM_ADMIN_CHAT_ID) quando o WhatsApp cai de vez e quando volta.
  whatsappProvider.onOutage((event) => {
    const text =
      event.type === 'down'
        ? `⚠️ WhatsApp fora do ar.\n\n${event.reason}`
        : '✅ WhatsApp voltou a funcionar. As ofertas voltaram a sair nos dois grupos.';
    void telegramProvider.sendAdminAlert(text).then((sent) => {
      if (!sent) console.log('[Promoliza] Aviso ao administrador não enviado (TELEGRAM_ADMIN_CHAT_ID vazio ou falhou).');
    });
  });
  if (whatsappProvider.enabled) {
    // Não espera o WhatsApp: ele conecta em paralelo e uma falha dele não impede o Telegram.
    whatsappProvider.start().catch((error: unknown) => {
      console.error(`❌ [WhatsApp] Falha ao iniciar; seguindo só com o Telegram: ${describeError(error)}`);
    });
  }
  if (whatsappProvider.publishEnabled) {
    startDailyInvite(enqueueWhatsApp, () => whatsappProvider.isConnected && whatsappPending + 2 <= MAX_WHATSAPP_QUEUE);
  } else {
    console.log('[WhatsApp] WHATSAPP_GROUP_JID não configurado; publicação no WhatsApp desabilitada.');
  }

  source = new TelegramSourceService(curatedSink, (error) => {
    console.error(`❌ [Promoliza] ${explainSessionError(error)}`);
    void shutdown(1);
  });
  await source.start();
}

let shuttingDown = false;

/**
 * Desconecta o Telegram antes de sair. Sem isso, a conexão antiga pode continuar
 * "viva" do lado do Telegram enquanto o próximo deploy conecta de outro IP com a mesma
 * sessão, o que gera AUTH_KEY_DUPLICATED e invalida a sessão.
 */
async function shutdown(exitCode: number): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  await source?.stop();
  process.exit(exitCode);
}

process.on('SIGTERM', () => {
  console.log('[Promoliza] SIGTERM recebido; desconectando do Telegram...');
  void shutdown(0);
});
process.on('SIGINT', () => void shutdown(0));

// Rede de segurança: registra sem derrubar o processo e sem imprimir objetos com segredos.
process.on('unhandledRejection', (reason) => {
  console.error(`❌ [Promoliza] Promessa rejeitada sem tratamento: ${describeError(reason)}`);
});

start().catch((error: unknown) => {
  const detail = isSessionInvalidError(error) ? explainSessionError(error) : describeError(error);
  console.error(`❌ [Promoliza] Não foi possível iniciar a leitura do Telegram: ${detail}`);
  // Desconecta e encerra para o Railway/Docker reiniciar, em vez de ficar de pé
  // (e conectado com a sessão) sem monitorar nada.
  void shutdown(1);
});
