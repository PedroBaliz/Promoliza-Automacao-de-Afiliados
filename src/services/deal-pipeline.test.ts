import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { Deal, DealSink, LoadedImage, publishDeals, resetImageRetriesForTests } from './deal-pipeline';

const PRODUCT_URL = 'https://www.mercadolivre.com.br/camiseta-teste/p/MLB123456';
const OTHER_PRODUCT_URL = 'https://www.mercadolivre.com.br/meia-teste/p/MLB654321';
const PHOTO = Buffer.from('foto');

beforeEach(() => {
  // Link direto do produto: responde 200 sem redirecionar.
  mock.method(axios, 'get', async () => ({ status: 200, headers: {}, data: undefined }));
  mock.method(console, 'log', () => {});
  mock.method(console, 'warn', () => {});
  mock.method(console, 'error', () => {});
});

afterEach(() => {
  mock.restoreAll();
  resetImageRetriesForTests();
});

function fakeSink(posted: string[] = []): DealSink & { published: Deal[] } {
  const published: Deal[] = [];
  return {
    published,
    isAlreadyPosted: (key) => posted.includes(key) || published.some((deal) => deal.dedupKey === key),
    async publish(deal) {
      published.push(deal);
    },
  };
}

function candidate(urls: string[], loads: LoadedImage[]) {
  const loadImage = mock.fn(async () => loads.shift() ?? {});
  return {
    loadImage,
    value: { rawUrls: urls, renderCaption: () => 'Camiseta De R$ 100 Por R$ 50', loadImage, logTag: '[Teste]' },
  };
}

/** Captura a nova tentativa agendada, para o teste decidir quando ela roda. */
function captureRetry() {
  const scheduled: Array<() => Promise<void>> = [];
  return { scheduled, options: { scheduleImageRetry: (retry: () => Promise<void>) => void scheduled.push(retry) } };
}

test('com foto: publica na hora, sem agendar nova tentativa', async () => {
  const sink = fakeSink();
  const { value } = candidate([PRODUCT_URL], [{ image: PHOTO }]);
  const { scheduled, options } = captureRetry();

  await publishDeals(value, sink, options);

  assert.equal(sink.published.length, 1);
  assert.equal(sink.published[0].image, PHOTO);
  assert.equal(scheduled.length, 0);
});

test('mensagem sem foto nenhuma: publica só o texto, como antes', async () => {
  const sink = fakeSink();
  const { value } = candidate([PRODUCT_URL], [{}]);
  const { scheduled, options } = captureRetry();

  await publishDeals(value, sink, options);

  assert.equal(sink.published.length, 1);
  assert.equal(sink.published[0].image, undefined);
  assert.equal(scheduled.length, 0);
});

test('foto falhou: não publica sem foto e, se a nova tentativa baixar, publica com a foto', async () => {
  const sink = fakeSink();
  const { value, loadImage } = candidate([PRODUCT_URL], [{ failed: true }, { image: PHOTO }]);
  const { scheduled, options } = captureRetry();

  await publishDeals(value, sink, options);
  assert.equal(sink.published.length, 0);
  assert.equal(scheduled.length, 1);

  await scheduled[0]();
  assert.equal(loadImage.mock.callCount(), 2);
  assert.equal(sink.published.length, 1);
  assert.equal(sink.published[0].image, PHOTO);
});

test('foto falhou duas vezes: a oferta é descartada', async () => {
  const sink = fakeSink();
  const { value } = candidate([PRODUCT_URL], [{ failed: true }, { failed: true }]);
  const { scheduled, options } = captureRetry();

  await publishDeals(value, sink, options);
  await scheduled[0]();

  assert.equal(sink.published.length, 0);
});

test('nova tentativa que lança erro também descarta, sem derrubar o processo', async () => {
  const sink = fakeSink();
  const loads: LoadedImage[] = [{ failed: true }];
  const loadImage = async () => {
    const next = loads.shift();
    if (!next) throw new Error('rede caiu');
    return next;
  };
  const { scheduled, options } = captureRetry();

  await publishDeals({ rawUrls: [PRODUCT_URL], renderCaption: () => 'x', loadImage, logTag: '[Teste]' }, sink, options);
  await scheduled[0]();

  assert.equal(sink.published.length, 0);
});

test('enquanto espera a foto, a mesma oferta vinda de outra mensagem é ignorada', async () => {
  const sink = fakeSink();
  const first = candidate([PRODUCT_URL], [{ failed: true }, { image: PHOTO }]);
  const second = candidate([PRODUCT_URL], [{}]);
  const { scheduled, options } = captureRetry();

  await publishDeals(first.value, sink, options);
  await publishDeals(second.value, sink, options);
  assert.equal(sink.published.length, 0, 'a cópia sem foto não pode sair na frente');

  await scheduled[0]();
  assert.equal(sink.published.length, 1);
  assert.equal(sink.published[0].image, PHOTO);

  // Depois da nova tentativa, a chave sai da espera.
  const third = candidate([PRODUCT_URL], [{ image: PHOTO }]);
  const otherSink = fakeSink();
  await publishDeals(third.value, otherSink, options);
  assert.equal(otherSink.published.length, 1);
});

test('várias ofertas da mesma mensagem: uma só nova tentativa de download para todas', async () => {
  const sink = fakeSink();
  const { value, loadImage } = candidate([PRODUCT_URL, OTHER_PRODUCT_URL], [{ failed: true }, { image: PHOTO }]);
  const { scheduled, options } = captureRetry();

  await publishDeals(value, sink, options);
  assert.equal(scheduled.length, 1);
  await scheduled[0]();

  assert.equal(loadImage.mock.callCount(), 2);
  assert.equal(sink.published.length, 2);
  assert.ok(sink.published.every((deal) => deal.image === PHOTO));
});

test('oferta registrada no banco durante a espera não sai duplicada', async () => {
  let registered = false;
  const published: Deal[] = [];
  const sink: DealSink = {
    isAlreadyPosted: () => registered,
    async publish(deal) {
      published.push(deal);
    },
  };
  const { value } = candidate([PRODUCT_URL], [{ failed: true }, { image: PHOTO }]);
  const { scheduled, options } = captureRetry();

  await publishDeals(value, sink, options);
  registered = true;
  await scheduled[0]();

  assert.equal(published.length, 0);
});
test('isAlreadyPosted lançando na nova tentativa não vira rejeição solta', async () => {
  let calls = 0;
  const sink: DealSink = {
    isAlreadyPosted: () => {
      if (++calls > 1) throw new Error('banco indisponível');
      return false;
    },
    async publish() {},
  };
  const { value } = candidate([PRODUCT_URL], [{ failed: true }, { image: PHOTO }]);
  const { scheduled, options } = captureRetry();

  await publishDeals(value, sink, options);
  await assert.doesNotReject(scheduled[0]());
});

test('erro numa oferta seguinte da mensagem não perde a que já esperava a foto', async () => {
  const sink = fakeSink();
  const loads: LoadedImage[] = [{ failed: true }, { image: PHOTO }];
  const loadImage = async () => loads.shift() ?? {};
  let renders = 0;
  const renderCaption = () => {
    // 1ª URL: bloqueio (2 renders) + legenda; a 2ª URL lança logo no render.
    if (++renders > 2) throw new Error('falha inesperada na 2ª oferta');
    return 'Camiseta';
  };
  const { scheduled, options } = captureRetry();

  await assert.rejects(
    publishDeals({ rawUrls: [PRODUCT_URL, OTHER_PRODUCT_URL], renderCaption, loadImage, logTag: '[Teste]' }, sink, options),
  );
  assert.equal(scheduled.length, 1, 'a 1ª oferta continua agendada');
  await scheduled[0]();
  assert.equal(sink.published.length, 1);
});
test('cópia com foto de outra mensagem passa durante a espera; a nova tentativa não duplica', async () => {
  const sink = fakeSink();
  const first = candidate([PRODUCT_URL], [{ failed: true }, { image: PHOTO }]);
  const second = candidate([PRODUCT_URL], [{ image: PHOTO }]);
  const { scheduled, options } = captureRetry();

  await publishDeals(first.value, sink, options);
  await publishDeals(second.value, sink, options);
  assert.equal(sink.published.length, 1, 'a cópia com foto sai na hora');

  await scheduled[0]();
  assert.equal(sink.published.length, 1, 'a nova tentativa pula a oferta já publicada');
});
