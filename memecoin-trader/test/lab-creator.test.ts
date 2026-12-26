import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseCreator, readCreator } from '../src/lab/creator.js';

const T0 = 1_798_000_000;
const coin = (mint: string, ageSec: number, over: object = {}) => ({
  mint,
  created_timestamp: (T0 - ageSec) * 1000,
  complete: false,
  ath_market_cap: 5_000,
  ath_market_cap_timestamp: (T0 - ageSec + 60) * 1000,
  ...over,
});

describe('histórico do criador', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('ignora o próprio token e os lançados depois dele', () => {
    const raw = { count: 80, coins: [coin('depois', -300), coin('ESTE', 0), coin('a', 900), coin('b', 9000)] };
    expect(parseCreator(raw, 'ESTE', T0)).toEqual({ launches: 78, graduated: 0, bestUsd: 5_000 });
  });

  it('não conta topo nem graduação que só aconteceram depois', () => {
    const raw = {
      count: 3,
      coins: [
        coin('ESTE', 0),
        coin('jaGraduou', 9000, { complete: true, ath_market_cap: 70_000 }),
        coin('subiuDepois', 900, { complete: true, ath_market_cap: 900_000, ath_market_cap_timestamp: (T0 + 60) * 1000 }),
      ],
    };
    expect(parseCreator(raw, 'ESTE', T0)).toEqual({ launches: 2, graduated: 1, bestUsd: 70_000 });
  });

  it('primeiro lançamento: tudo zero', () => {
    expect(parseCreator({ count: 1, coins: [coin('ESTE', 0)] }, 'ESTE', T0)).toEqual({ launches: 0, graduated: 0, bestUsd: 0 });
  });

  it('registro sem datas não vira histórico', () => {
    const raw = { count: 2, coins: [coin('ESTE', 0), { mint: 'x', complete: true, ath_market_cap: 9e9 }] };
    expect(parseCreator(raw, 'ESTE', T0)).toEqual({ launches: 1, graduated: 0, bestUsd: 0 });
  });

  it('formato novo ou fonte fora do ar vira null, nunca zero', async () => {
    expect(parseCreator({ erro: 1 }, 'ESTE', T0)).toBeNull();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    expect(await readCreator('dev', 'ESTE', T0)).toBeNull();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('rede'); }));
    expect(await readCreator('dev', 'ESTE', T0)).toBeNull();
  });
});
