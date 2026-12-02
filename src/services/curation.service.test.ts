import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { TelegramTransientError } from '../providers/telegram.provider';
import { CuratedSink, parseDiscount } from './curation.service';
import type { Deal, DealSink } from './deal-pipeline';

describe('parseDiscount', () => {
  test('formatos dos grupos de origem', () => {
    assert.equal(parseDiscount('Tênis adidas De R$479 | Por *R$214* 💵')?.toFixed(3), ((479 - 214) / 479).toFixed(3));
    assert.equal(parseDiscount('😵 De: R$ 149\n🤑 Por: R$ 61 no Pix')?.toFixed(3), ((149 - 61) / 149).toFixed(3));
    assert.equal(parseDiscount('De R$ 1.299,90 Por R$ 999,90')?.toFixed(3), ((1299.9 - 999.9) / 1299.9).toFixed(3));
  });

  test('sem os dois preços, ou preço final maior, devolve null', () => {
    assert.equal(parseDiscount('🤑 Por: R$ 116 à vista'), null);
    assert.equal(parseDiscount('De R$100 Por R$120'), null);
    assert.equal(parseDiscount('Pedido de R$ 50'), null);
  });
});

/** Deixa terminar o flush disparado pelo timer (setImmediate não é simulado). */
const settle = () => new Promise((resolve) => setImmediate(resolve));

function deal(dedupKey: string, sourceCaption: string): Deal {
  return { dedupKey, affiliateUrl: `https://ml/${dedupKey}`, sourceCaption };
}

function fakeSink() {
  const published: string[] = [];
  const sink: DealSink & { published: string[]; fail?: (d: Deal) => Error | undefined } = {
    published,
    isAlreadyPosted: (key) => published.includes(key),
    async publish(d) {
      const error = sink.fail?.(d);
      if (error) throw error;
      published.push(d.dedupKey);
    },
  };
  return sink;
}

describe('CuratedSink', () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] });
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});
  });
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  test('publica só a de maior desconto quando a janela fecha', async () => {
    const inner = fakeSink();
    const sink = new CuratedSink(inner, { windowMs: 1000 });
    await sink.publish(deal('a', 'De R$100 Por R$80'));
    await sink.publish(deal('b', 'De R$100 Por R$40'));
    await sink.publish(deal('c', 'sem preço'));
    assert.deepEqual(inner.published, []);
    assert.equal(sink.isAlreadyPosted('b'), true, 'candidata conta como já vista');

    mock.timers.tick(1000);
    await settle();
    assert.deepEqual(inner.published, ['b']);
    assert.equal(sink.publishedToday, 1);
  });

  test('respeita o limite diário e zera no dia seguinte', async () => {
    const inner = fakeSink();
    let now = new Date('2026-12-02T10:00:00');
    const sink = new CuratedSink(inner, { windowMs: 1000, dailyLimit: 1, now: () => now });
    await sink.publish(deal('a', 'x'));
    await sink.flush();
    await sink.publish(deal('b', 'x'));
    await sink.flush();
    assert.deepEqual(inner.published, ['a']);

    now = new Date('2026-12-03T08:00:00');
    await sink.publish(deal('c', 'x'));
    await sink.flush();
    assert.deepEqual(inner.published, ['a', 'c']);
  });

  test('falha temporária mantém as candidatas e tenta de novo', async () => {
    const inner = fakeSink();
    let down = true;
    inner.fail = () => (down ? new TelegramTransientError('fora do ar') : undefined);
    const sink = new CuratedSink(inner, { windowMs: 1000 });
    await sink.publish(deal('a', 'De R$100 Por R$50'));
    await sink.flush();
    assert.deepEqual(inner.published, []);

    down = false;
    mock.timers.tick(30_000);
    await settle();
    assert.deepEqual(inner.published, ['a']);
  });

  test('falha definitiva da melhor passa para a próxima', async () => {
    const inner = fakeSink();
    inner.fail = (d) => (d.dedupKey === 'best' ? new Error('recusada') : undefined);
    const sink = new CuratedSink(inner, { windowMs: 1000 });
    await sink.publish(deal('best', 'De R$100 Por R$10'));
    await sink.publish(deal('ok', 'De R$100 Por R$90'));
    await sink.flush();
    assert.deepEqual(inner.published, ['ok']);
  });
});
