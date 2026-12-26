import pino from 'pino';
import { describe, expect, it } from 'vitest';
import type { ClosedTrade } from '../src/lab/engine.js';
import type { BigTrade, Candle, GraduatedToken } from '../src/lab/history.js';
import {
  OPERATED_RULES, OperatedWatch, RULES_SINCE, withCrash,
  type OperatedDeps, type OperatedFeatures, type OperatedState,
} from '../src/lab/operated.js';
import { STRATEGIES } from '../src/lab/strategies.js';

const G = RULES_SINCE + 3_600;
const MIN = 60;
const token = (over: Partial<GraduatedToken> = {}): GraduatedToken => ({
  mint: 'M', symbol: 'FOLIO', createdTs: G, graduatedTs: G, hasX: true, ...over,
});
const candles = (rows: [sec: number, close: number, vol: number][]): Candle[] =>
  rows.map(([sec, close, volSol]) => ({ ts: G + sec, close, volSol }));

/** Primeiros minutos de dois tokens reais, um de cada tipo. */
const FOLIO = candles([
  [-28, 4.569e-7, 24], [32, 4.625e-7, 4], [92, 4.576e-7, 3.7], [152, 4.67e-7, 2.9], [212, 4.693e-7, 2.4], [272, 4.743e-7, 3],
]);
const FCR = candles([[-7, 3.194e-4, 2388.8], [53, 3.207e-4, 2.2], [233, 3.214e-4, 1.1], [293, 3.234e-4, 1.8]]);
const kind = (t: GraduatedToken, c: Candle[]): string | undefined => OPERATED_RULES.find((r) => r.matches(t, c))?.id;

describe('reconhecer o robô', () => {
  it('cada tipo pelos primeiros minutos', () => {
    expect(kind(token(), FOLIO)).toBe('robo-1');
    expect(kind(token({ hasX: false }), FCR)).toBe('robo-2');
  });

  it('muda um sinal e já não é', () => {
    expect(kind(token(), FCR)).toBeUndefined(); // tipo 2 não tem link do X
    expect(kind(token(), FOLIO.map((c, i) => (i === 0 ? { ...c, volSol: 60 } : c)))).toBeUndefined();
    expect(kind(token(), FOLIO.map((c) => (c.ts > G + 60 ? { ...c, close: c.close * 1.2 } : c)))).toBeUndefined();
    // Passou mais de um minuto na curve.
    expect(kind(token(), [{ ts: G - 90, close: 4e-7, volSol: 10 }, ...FOLIO])).toBeUndefined();
  });

  it('ids não se repetem com os das outras estratégias', () => {
    const ids = [...STRATEGIES, ...OPERATED_RULES].map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('withCrash', () => {
  const chart = candles([[0, 1, 1], [60, 1.1, 1], [120, 1.2, 1], [600, 1.2, 1]]);
  const sell = (sec: number, price: number): BigTrade => ({ ts: G + sec, sol: 5, price });

  it('a venda que derruba corrige o gráfico atrasado', () => {
    const fixed = withCrash(chart, [sell(150, 1.15), sell(300, 0.3), sell(302, 0.01)]);
    expect(fixed.map((c) => c.ts - G)).toEqual([0, 60, 120, 240]);
    // Várias vendas seguidas: vale o fundo, e não o preço da primeira.
    expect(fixed.at(-1)!.close).toBeCloseTo(0.01);
  });

  it('venda normal, ou de quem já tinha desabado, não muda nada', () => {
    expect(withCrash(chart, [sell(150, 0.9)])).toEqual(chart);
    const dead = candles([[0, 1, 1], [60, 0.2, 1]]);
    expect(withCrash(dead, [sell(300, 0.05)])).toEqual(dead);
  });
});

/** Mundo de mentira: um token, com preço, compras e vendas escolhidos pelo teste. */
function world(over: { state?: OperatedState | null } = {}) {
  const w = {
    now: G,
    price: (_sec: number) => 4.7e-7,
    buys: [] as BigTrade[],
    sells: [] as BigTrade[],
    quote: 1 as number | null,
    broken: false,
    closed: [] as ClosedTrade<OperatedFeatures>[],
    saved: null as OperatedState | null,
    calls: { migrations: 0, mints: 0, tokens: 0 },
    asked: [] as (readonly string[])[],
    mints: async (_signature: string): Promise<string[] | null> => ['M'],
    token: token(),
    opening: FOLIO,
  };
  const live = (): number => w.price(w.now - G) * (w.quote ?? NaN);
  const deps: OperatedDeps = {
    rules: OPERATED_RULES,
    since: RULES_SINCE,
    state: over.state ?? null,
    save: (s) => { w.saved = structuredClone(s); },
    history: {
      migrations: async ({ until }) => {
        w.calls.migrations++;
        if (w.broken) throw new Error('fora do ar');
        return until ? { found: [], newest: null, older: null }
          : { found: [{ signature: 'b', ts: G + 1 }, { signature: 'a', ts: G }], newest: 'b', older: null };
      },
      mints: async (s) => { w.calls.mints++; return w.mints(s); },
      tokens: async (mints) => { w.calls.tokens++; w.asked.push(mints); return mints.includes('M') ? [w.token] : []; },
      candles: async (_m, _from, to) => {
        const later: Candle[] = [];
        for (let sec = 332; G + sec <= to; sec += MIN) later.push({ ts: G + sec, close: w.price(sec), volSol: 1 });
        return [...w.opening, ...later].filter((c) => c.ts <= to);
      },
      bigBuys: async () => w.buys,
      bigSells: async () => w.sells,
    },
    quotes: {
      buy: async (_m, sol) => { if (w.quote === null) throw new Error('sem rota'); return sol / live(); },
      sell: async (_m, tokens) => { if (w.quote === null) throw new Error('sem rota'); return tokens * live(); },
    },
    solUsd: () => 60,
    onClose: (t) => w.closed.push(t),
    now: () => w.now,
    log: pino({ level: 'silent' }),
  };
  const watch = new OperatedWatch(deps);
  return Object.assign(w, {
    watch,
    at: async (min: number, sec = 5) => { w.now = G + min * MIN + sec; await watch.tick(); },
  });
}
const buy = (min: number, sol: number, sec = 10): BigTrade => ({ ts: G + min * MIN + sec, sol, price: 5e-7 });

describe('OperatedWatch', () => {
  it('compra com 3h pela cotação e vende na primeira compra grande', async () => {
    const w = world();
    await w.at(5);
    expect(w.watch.rows()).toHaveLength(0); // espera o gráfico dos primeiros minutos
    await w.at(11);
    expect(w.watch.rows()).toMatchObject([{ symbol: 'FOLIO', entryTs: null, nextTs: G + 181 * MIN }]);
    // Duas transações da mesma graduação: o token entra uma vez só.
    expect(w.calls).toMatchObject({ mints: 2, tokens: 1 });

    w.buys = [buy(2, 12), buy(100, 1.4)]; // montagem do robô e compra pequena: não atrapalham
    await w.at(180);
    expect(w.watch.rows()[0]!.entryTs).toBeNull();
    await w.at(181);
    expect(w.watch.rows()[0]).toMatchObject({ entryTs: G + 181 * MIN + 5, nextTs: G + 600 * MIN });

    w.price = () => 4.7e-7 * 1.5;
    await w.at(300);
    expect(w.closed).toHaveLength(0);
    w.buys.push(buy(301, 1.6));
    await w.at(301, 25);
    expect(w.closed).toHaveLength(1);
    expect(w.closed[0]).toMatchObject({
      strategy: 'robo-1', reason: 'compra grande', exitTs: G + 301 * MIN + 25,
      features: { entryLive: true, exitLive: true, alarmTs: G + 301 * MIN + 10 },
    });
    expect(w.closed[0]!.pnlPct).toBeGreaterThan(48);
    expect(w.closed[0]!.pnlPct).toBeLessThan(50);
    expect(w.watch.rows()).toHaveLength(0);
  });

  it('compra grande antes das 3h: nem entra', async () => {
    const w = world();
    await w.at(11);
    w.buys = [buy(90, 2)];
    await w.at(181);
    expect(w.watch.rows()).toHaveLength(0);
    expect(w.closed).toHaveLength(0);
  });

  it('sem alarme, vende com 10h', async () => {
    const w = world();
    await w.at(11);
    await w.at(181);
    await w.at(599);
    expect(w.closed).toHaveLength(0);
    await w.at(600);
    expect(w.closed[0]).toMatchObject({ reason: 'tempo', features: { alarmTs: null } });
  });

  it('preço abaixo da metade do topo na hora de comprar: não compra', async () => {
    const w = world();
    await w.at(11);
    w.price = (sec) => (sec < 170 * MIN ? 4.7e-7 : 2e-7);
    await w.at(181);
    expect(w.watch.rows()).toHaveLength(0);
  });

  it('computador desligado: refaz entrada e saída pelo gráfico, na hora certa', async () => {
    const w = world();
    w.price = (sec) => 4.7e-7 * (1 + sec / 36_000); // dobra em 10h
    w.buys = [buy(400, 3)];
    await w.at(2_000);
    await w.at(2_001);
    expect(w.closed).toHaveLength(1);
    const [t] = w.closed;
    expect(t).toMatchObject({
      reason: 'compra grande (gráfico)', entryTs: G + 181 * MIN, exitTs: G + 401 * MIN,
      features: { entryLive: false, exitLive: false },
    });
    // De 1,30x para 1,67x, menos 1,2% por lado e o impacto.
    expect(t!.pnlPct).toBeGreaterThan(22);
    expect(t!.pnlPct).toBeLessThan(26);
  });

  it('derrubada que o gráfico ainda não mostra conta como perda', async () => {
    const w = world();
    w.sells = [{ ts: G + 500 * MIN, sol: 8, price: 5e-8 }];
    await w.at(2_000);
    await w.at(2_001);
    expect(w.closed[0]!.pnlPct).toBeLessThan(-95);
  });

  it('reinício continua de onde parou', async () => {
    const w = world();
    await w.at(11);
    await w.at(181);
    const again = world({ state: w.saved });
    await again.at(600);
    expect(again.closed).toHaveLength(1);
    expect(again.closed[0]!.entryTs).toBe(G + 181 * MIN + 5);
    expect(again.calls.mints).toBe(0);
  });

  it('sem cotação espera, e depois de 3 minutos usa o gráfico', async () => {
    const w = world();
    await w.at(11);
    w.quote = null;
    await w.at(181);
    expect(w.watch.rows()[0]!.entryTs).toBeNull();
    expect(w.watch.failures).toBe(1);
    await w.at(184, 10);
    expect(w.watch.rows()[0]!.entryTs).toBe(G + 181 * MIN);
  });

  it('lista de compras cheia esconde o resto: na dúvida, sai', async () => {
    const w = world();
    await w.at(11);
    await w.at(181);
    w.buys = Array.from({ length: 30 }, (_, i) => buy(190 + i, 1.3));
    await w.at(230);
    expect(w.closed[0]).toMatchObject({ features: { alarmTs: G + 219 * MIN + 10 } });
  });

  it('fonte fora do ar não perde graduação nem para o laboratório', async () => {
    const w = world();
    w.broken = true;
    await w.at(11);
    expect(w.watch.failures).toBe(1);
    w.broken = false;
    w.mints = async () => null; // o nó ainda não tem a transação
    await w.at(20);
    expect(w.watch.pending).toBe(2);
    w.mints = async () => ['M'];
    await w.at(23);
    expect(w.watch.pending).toBe(0);
    expect(w.watch.rows()).toHaveLength(1);
  });

  it('busca os tokens de várias graduações numa chamada só, e volta depois aos que faltaram', async () => {
    const w = world();
    w.mints = async (signature) => [signature === 'a' ? 'M' : 'N']; // o Jupiter ainda não conhece N
    await w.at(11);
    expect(w.asked).toEqual([['N', 'M']]);
    expect(w.watch.rows()).toHaveLength(1);
    expect(w.watch.pending).toBe(1);
    await w.at(14);
    expect(w.asked.at(-1)).toEqual(['N']);
    expect(w.watch.rows()).toHaveLength(1);
  });

  it('a mesma graduação lida bem mais tarde não vira segunda posição', async () => {
    const first = world();
    await first.at(11);
    const w = world({
      state: { ...first.saved!, seen: [], pending: [{ signature: 'c', ts: G, at: G, tries: 1 }] },
    });
    await w.at(20);
    expect(w.watch.pending).toBe(0);
    expect(w.watch.rows()).toHaveLength(1);
  });

  it('token graduado antes de as regras existirem não conta', async () => {
    const w = world();
    w.token = token({ createdTs: RULES_SINCE - 60, graduatedTs: RULES_SINCE - 60 });
    await w.at(11);
    expect(w.watch.pending).toBe(0);
    expect(w.watch.rows()).toHaveLength(0);
  });
});
