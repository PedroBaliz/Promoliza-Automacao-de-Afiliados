import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { TelegramTransientError } from '../providers/telegram.provider';
import { CuratedSink, parseDiscount } from './curation.service';
import type { Deal, DealSink } from './deal-pipeline';
import { classifyProduct, parseBrands } from '../utils/brands';
import { matchCategory, parseDailyCaps } from '../utils/daily-caps';

const BRANDS = parseBrands(['nike = 20', 'jbl', 'lacoste'].join(String.fromCharCode(10)), 15);
const classify = (d: Deal) => classifyProduct(BRANDS, d.sourceCaption);
// Sem limites por categoria e sem gravar estado: os testes nunca leem nem tocam o .local real.
const NO_CAPS = { categorize: () => null, categoryStateFile: null };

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
    const sink = new CuratedSink(inner, { ...NO_CAPS, windowMs: 1000 });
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

  test('respeita o teto diário e zera no dia seguinte', async () => {
    const inner = fakeSink();
    let now = new Date('2026-12-02T10:00:00');
    const sink = new CuratedSink(inner, { ...NO_CAPS, windowMs: 1000, dailyLimit: 1, maxPerDay: 1, now: () => now });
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
    const sink = new CuratedSink(inner, { ...NO_CAPS, windowMs: 1000 });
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
    const sink = new CuratedSink(inner, { ...NO_CAPS, windowMs: 1000 });
    await sink.publish(deal('best', 'De R$100 Por R$10'));
    await sink.publish(deal('ok', 'De R$100 Por R$90'));
    await sink.flush();
    assert.deepEqual(inner.published, ['ok']);
  });

  test('janela cheia: a melhor na hora e até 2 extras boas, espaçadas', async () => {
    const inner = fakeSink();
    const now = new Date('2026-12-02T20:00:00');
    const sink = new CuratedSink(inner, { ...NO_CAPS, windowMs: 3000, now: () => now });
    await sink.publish(deal('d40', 'De R$100 Por R$60'));
    await sink.publish(deal('d80', 'De R$100 Por R$20'));
    await sink.publish(deal('d50', 'De R$100 Por R$50'));
    await sink.publish(deal('d60', 'De R$100 Por R$40'));
    await sink.publish(deal('sem', 'sem preço'));
    mock.timers.tick(3000);
    await settle();
    assert.deepEqual(inner.published, ['d80']);
    assert.equal(sink.isAlreadyPosted('d60'), true, 'extra na fila conta como já vista');

    mock.timers.tick(1000);
    await settle();
    assert.deepEqual(inner.published, ['d80', 'd60']);
    mock.timers.tick(1000);
    await settle();
    assert.deepEqual(inner.published, ['d80', 'd60', 'd50'], 'no máximo 2 extras por janela');
    mock.timers.tick(5000);
    await settle();
    assert.equal(sink.publishedToday, 3);
  });

  test('só a 2ª garantida quando o limite do dia está sendo gasto rápido demais', async () => {
    const inner = fakeSink();
    const now = new Date('2026-12-02T00:00:00');
    const sink = new CuratedSink(inner, { ...NO_CAPS, windowMs: 3000, dailyLimit: 48, now: () => now });
    for (const key of ['a1', 'a2', 'a3']) await sink.publish(deal(key, 'De R$100 Por R$50'));
    await sink.flush();
    for (let i = 0; i < 2; i++) {
      mock.timers.tick(1000);
      await settle();
    }
    assert.equal(sink.publishedToday, 3);

    for (const key of ['b1', 'b2', 'b3']) await sink.publish(deal(key, 'De R$100 Por R$50'));
    await sink.flush();
    for (let i = 0; i < 3; i++) {
      mock.timers.tick(1000);
      await settle();
    }
    assert.deepEqual(inner.published.slice(3), ['b1', 'b2'], 'a 2ª é garantida; a 3ª comum fica fora pelo ritmo');
  });

  test('a 2ª sai mesmo abaixo de 35% ou sem De/Por, mas não abaixo de 20%', async () => {
    const run = async (captions: string[]) => {
      const inner = fakeSink();
      const sink = new CuratedSink(inner, { ...NO_CAPS, windowMs: 3000, now: () => new Date('2026-12-02T20:00:00') });
      for (const [i, caption] of captions.entries()) await sink.publish(deal(`k${i}`, caption));
      await sink.flush();
      for (let i = 0; i < 3; i++) {
        mock.timers.tick(1000);
        await settle();
      }
      return inner.published;
    };
    assert.deepEqual(await run(['De R$100 Por R$57', 'De R$100 Por R$75', 'De R$100 Por R$88']), ['k0', 'k1']);
    assert.deepEqual(await run(['De R$100 Por R$57', 'sem preço', 'De R$100 Por R$88']), ['k0', 'k1']);
    assert.deepEqual(await run(['De R$100 Por R$57', 'De R$100 Por R$88']), ['k0']);
  });

  test('com maxPerWindow 1 publica só a melhor', async () => {
    const inner = fakeSink();
    const sink = new CuratedSink(inner, { ...NO_CAPS, windowMs: 1000, maxPerWindow: 1 });
    await sink.publish(deal('a', 'De R$100 Por R$10'));
    await sink.publish(deal('b', 'De R$100 Por R$20'));
    await sink.flush();
    mock.timers.tick(5000);
    await settle();
    assert.deepEqual(inner.published, ['a']);
  });

  test('depois da meta só sai a melhor com desconto alto, e extras só fortes', async () => {
    const inner = fakeSink();
    const now = new Date('2026-12-02T21:00:00');
    const sink = new CuratedSink(inner, { ...NO_CAPS, windowMs: 3000, dailyLimit: 1, maxPerDay: 10, now: () => now });
    await sink.publish(deal('primeira', 'De R$100 Por R$80'));
    await sink.flush();
    assert.equal(sink.publishedToday, 1, 'meta atingida');

    await sink.publish(deal('fraca', 'De R$100 Por R$60'));
    await sink.flush();
    assert.deepEqual(inner.published, ['primeira'], '40% depois da meta é descartada');

    await sink.publish(deal('boa', 'De R$100 Por R$45'));
    await sink.publish(deal('forte', 'De R$100 Por R$30'));
    await sink.publish(deal('media', 'De R$100 Por R$48'));
    await sink.flush();
    for (let i = 0; i < 3; i++) {
      mock.timers.tick(1000);
      await settle();
    }
    assert.deepEqual(inner.published, ['primeira', 'forte'], '55% e 52% não viram extra depois da meta');
  });

  test('oferta forte fura o ritmo do dia como extra', async () => {
    const inner = fakeSink();
    const now = new Date('2026-12-02T00:00:00');
    const sink = new CuratedSink(inner, { ...NO_CAPS, windowMs: 3000, dailyLimit: 48, now: () => now });
    for (const key of ['a1', 'a2', 'a3']) await sink.publish(deal(key, 'De R$100 Por R$30'));
    await sink.flush();
    for (let i = 0; i < 2; i++) {
      mock.timers.tick(1000);
      await settle();
    }
    await sink.publish(deal('forte1', 'De R$100 Por R$20'));
    await sink.publish(deal('forte2', 'De R$100 Por R$35'));
    await sink.publish(deal('comum', 'De R$100 Por R$50'));
    await sink.flush();
    for (let i = 0; i < 3; i++) {
      mock.timers.tick(1000);
      await settle();
    }
    assert.deepEqual(inner.published.slice(3), ['forte1', 'forte2'], '65% fura o ritmo; 50% não');
  });

  describe('marcas', () => {
    const at20h = () => new Date('2026-12-02T20:00:00');
    async function runWindow(captions: Record<string, string>) {
      const inner = fakeSink();
      const sink = new CuratedSink(inner, { ...NO_CAPS, windowMs: 3000, classify, now: at20h });
      for (const [key, caption] of Object.entries(captions)) await sink.publish(deal(key, caption));
      await sink.flush();
      for (let i = 0; i < 3; i++) {
        mock.timers.tick(1000);
        await settle();
      }
      return inner.published;
    }

    test('janela movimentada: genérico que compensa vence; marca passa à frente das genéricas', async () => {
      const published = await runWindow({
        capinha: 'Capinha genérica De R$100 Por R$30',
        camisetas: 'Kit 5 Camisetas Básicas De R$100 Por R$45',
        airfryer: 'Air Fryer 4L De R$100 Por R$50',
        nike: 'Tênis Nike Revolution De R$100 Por R$60',
        jbl: 'Fone JBL Tune De R$100 Por R$65',
        lacoste: 'Polo Lacoste De R$100 Por R$75',
      });
      // capinha 70; nike 40+20=60; camisetas 55 (roupa genérica, atinge 55%); jbl 35+15=50; airfryer 50
      assert.deepEqual(published, ['capinha', 'nike', 'camisetas']);
    });

    test('janela fraca: marca vence e genérico abaixo de 45% não vira 3ª', async () => {
      const published = await runWindow({
        mochila: 'Mochila De R$100 Por R$60',
        jbl: 'Fone JBL De R$100 Por R$70',
        garrafa: 'Garrafa térmica De R$100 Por R$67',
      });
      // jbl 30+15=45 (1ª); mochila 40 (2ª garantida); garrafa 33% genérica < 45% (fora)
      assert.deepEqual(published, ['jbl', 'mochila']);
    });

    test('roupa genérica precisa de 55% para ser 3ª; genérico comum, de 45%', async () => {
      const published = await runWindow({
        top: 'Smart TV De R$100 Por R$20',
        segunda: 'Air Fryer De R$100 Por R$40',
        camisa: 'Camisa Social De R$100 Por R$50',
        panela: 'Jogo de Panelas De R$100 Por R$53',
      });
      // top 80; segunda 60 (2ª); panela 47% genérico >= 45% (3ª); camisa 50% roupa < 55% (fora)
      assert.deepEqual(published, ['top', 'segunda', 'panela']);
    });
  });
});

describe('CuratedSink: limite diário por categoria', () => {
  const CAPS = parseDailyCaps('perfume: 2 | perfume*');
  const categorize = (d: Deal) => matchCategory(CAPS, d.sourceCaption);

  beforeEach(() => {
    mock.method(console, 'log', () => {});
    mock.method(console, 'error', () => {});
  });
  afterEach(() => {
    mock.restoreAll();
  });

  test('depois do limite, perfume é descartado e o resto segue; zera no dia seguinte', async () => {
    const inner = fakeSink();
    let now = new Date('2026-12-02T10:00:00');
    const sink = new CuratedSink(inner, { windowMs: 1000, maxPerWindow: 1, categorize, categoryStateFile: null, now: () => now });
    for (const key of ['p1', 'p2', 'p3']) {
      await sink.publish(deal(key, 'Perfume De R$100 Por R$40'));
      await sink.flush();
    }
    await sink.publish(deal('t1', 'Tênis De R$100 Por R$80'));
    await sink.flush();
    assert.deepEqual(inner.published, ['p1', 'p2', 't1']);

    now = new Date('2026-12-03T08:00:00');
    await sink.publish(deal('p4', 'Perfume De R$100 Por R$40'));
    await sink.flush();
    assert.deepEqual(inner.published, ['p1', 'p2', 't1', 'p4']);
  });

  test('numa janela com vários perfumes, a melhor e as extras somadas não passam do limite', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const inner = fakeSink();
      const sink = new CuratedSink(inner, { windowMs: 3000, maxPerWindow: 3, categorize, categoryStateFile: null });
      await sink.publish(deal('p1', 'Perfume De R$100 Por R$10'));
      await sink.publish(deal('p2', 'Perfume De R$100 Por R$20'));
      await sink.publish(deal('p3', 'Perfume De R$100 Por R$30'));
      await sink.publish(deal('t1', 'Fone De R$100 Por R$35'));
      await sink.flush();
      for (let i = 0; i < 3; i++) {
        mock.timers.tick(1000);
        await settle();
      }
      assert.deepEqual(inner.published.filter((k) => k.startsWith('p')), ['p1', 'p2']);
      assert.ok(inner.published.includes('t1'), 'a não-perfume ocupa a vaga');
    } finally {
      mock.timers.reset();
    }
  });

  test('melhor da janela barrada pelo limite cede a vez à próxima', async () => {
    const inner = fakeSink();
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const sink = new CuratedSink(inner, { windowMs: 3000, maxPerWindow: 3, categorize, categoryStateFile: null });
      // Janela 1: sai p1 (1 de 2) e p2 fica na fila como extra.
      await sink.publish(deal('p1', 'Perfume De R$100 Por R$10'));
      await sink.publish(deal('p2', 'Perfume De R$100 Por R$20'));
      await sink.flush();
      assert.deepEqual(inner.published, ['p1']);
      // p3 entra na janela 2 enquanto ainda há vaga (só 1 publicado)...
      await sink.publish(deal('p3', 'Perfume De R$100 Por R$5'));
      await sink.publish(deal('t1', 'Fone De R$100 Por R$50'));
      // ...mas a extra p2 sai antes de a janela fechar e completa o limite.
      mock.timers.tick(1000);
      await settle();
      assert.deepEqual(inner.published, ['p1', 'p2']);
      // Quando a janela 2 fecha, p3 (a melhor, 95%) é barrada e a vez passa para t1.
      await sink.flush();
      assert.deepEqual(inner.published, ['p1', 'p2', 't1']);
      sink.stop();
    } finally {
      mock.timers.reset();
    }
  });

  test('contagem do dia sobrevive a um reinício e zera no dia seguinte', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'curadoria-'));
    const file = path.join(dir, 'limites-hoje.json');
    let now = new Date('2026-12-02T10:00:00');
    const first = fakeSink();
    const before = new CuratedSink(first, { windowMs: 1000, maxPerWindow: 1, categorize, categoryStateFile: file, now: () => now });
    for (const key of ['p1', 'p2']) {
      await before.publish(deal(key, 'Perfume De R$100 Por R$40'));
      await before.flush();
    }
    assert.deepEqual(first.published, ['p1', 'p2']);

    // "Reinício": outra instância lendo o mesmo arquivo.
    const second = fakeSink();
    const after = new CuratedSink(second, { windowMs: 1000, maxPerWindow: 1, categorize, categoryStateFile: file, now: () => now });
    await after.publish(deal('p3', 'Perfume De R$100 Por R$40'));
    await after.flush();
    assert.deepEqual(second.published, [], 'o limite continua valendo depois do reinício');

    now = new Date('2026-12-03T08:00:00');
    await after.publish(deal('p4', 'Perfume De R$100 Por R$40'));
    await after.flush();
    assert.deepEqual(second.published, ['p4']);
    before.stop();
    after.stop();
  });
});