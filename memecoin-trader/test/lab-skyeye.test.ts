import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { gmgnWaitSec, parseSignals, type SkySignal } from '../src/datasources/gmgn.js';
import { HttpError } from '../src/http.js';
import type { ClosedTrade } from '../src/lab/engine.js';
import { OPERATED_RULES } from '../src/lab/operated.js';
import { SKY_RULES, SKY_SIZE_SOL, SkyWatch, type SkyFeatures, type SkyRule } from '../src/lab/skyeye.js';
import { STRATEGIES } from '../src/lab/strategies.js';
import { VirtualPosition, withHeld, type Reserves } from '../src/lab/virtual.js';

const T0 = 1_798_000_000;
const MINT = '3JHcpoouqYkMBir2hokhBzZ5AYkqPH2FAvp3vc2qpump';
const K = 30 * 1_073_000_000;
/** Reservas com o preço multiplicado por `x`. */
const at = (x: number): Reserves => {
  const vSol = 45 * Math.sqrt(x);
  return { vSol, vTok: K / vSol };
};
const signal = (over: Partial<SkySignal> = {}): SkySignal => ({
  mint: MINT, symbol: 'INUX', type: 12, ts: T0 - 8, mcapUsd: 20_000, ...over,
});
const rule = (over: Partial<SkyRule> = {}): SkyRule => ({
  id: 'teste', rev: 1, name: '', why: '', type: 12, exit: { targetPct: 13, stopPct: 28, maxSec: 2700 }, ...over,
});

function world(rules: SkyRule[] = [rule()]) {
  const w = {
    now: T0,
    list: [] as SkySignal[],
    fail: null as Error | null,
    price: at(1) as Reserves | null,
    polls: 0,
    closed: [] as ClosedTrade<SkyFeatures>[],
    watch: null as unknown as SkyWatch,
    /** Avança o relógio de segundo em segundo, como no laboratório. */
    async run(sec: number) {
      for (let i = 0; i < sec; i++) {
        w.now++;
        await w.watch.follow();
      }
    },
  };
  w.watch = new SkyWatch({
    rules,
    signals: async () => {
      w.polls++;
      if (w.fail) throw w.fail;
      return w.list;
    },
    reserves: async (mints) => new Map(w.price ? mints.map((m) => [m, w.price!]) : []),
    onClose: (t) => w.closed.push(t),
    now: () => w.now,
    log: pino({ level: 'silent' }),
  });
  return w;
}

describe('parseSignals', () => {
  it('lê o que interessa e ignora item estranho', () => {
    const raw = {
      code: 0,
      data: [
        { token_address: MINT, signal_type: 12, trigger_at: T0, trigger_mc: 1171.9, data: { symbol: 'INUX' } },
        { token_address: MINT, signal_type: 1, trigger_at: T0, trigger_mc: 5000 },
        { token_address: 'curto', signal_type: 12, trigger_at: T0, trigger_mc: 1 },
        null,
      ],
    };
    expect(parseSignals(raw)).toEqual([
      { mint: MINT, symbol: 'INUX', type: 12, ts: T0, mcapUsd: 1171.9 },
      { mint: MINT, symbol: '?', type: 1, ts: T0, mcapUsd: 5000 },
    ]);
  });
});

describe('gmgnWaitSec', () => {
  const error = (status: number, body = ''): HttpError => new HttpError(status, 'https://x', body);
  it('respeita a hora de liberação do bloqueio', () => {
    expect(gmgnWaitSec(error(429, `{"code":429,"reset_at":${T0 + 90}}`), T0)).toBe(91);
    expect(gmgnWaitSec(error(429), T0)).toBe(300);
    expect(gmgnWaitSec(error(401), T0)).toBe(300);
    expect(gmgnWaitSec(error(502), T0)).toBe(0);
    expect(gmgnWaitSec(new Error('rede'), T0)).toBe(0);
  });
});

describe('SkyWatch', () => {
  it('compra 4s depois de ver o sinal e vende no alvo', async () => {
    const w = world();
    w.list = [signal()];
    await w.watch.poll();
    await w.run(3);
    w.price = at(1.5);
    await w.run(1); // compra aqui, já no preço novo
    w.price = at(1.5 * 1.2);
    await w.run(6);
    expect(w.closed).toHaveLength(1);
    const [t] = w.closed;
    expect(t).toMatchObject({ strategy: 'teste', mint: MINT, reason: 'alvo', entryTs: T0 + 4, features: { delaySec: 12 } });
    expect(t!.pnlPct).toBeGreaterThan(14);
    expect(t!.pnlPct).toBeLessThan(18);
    expect(w.watch.openCount).toBe(0);
  });

  it('a venda usa o preço de depois da ordem, não o da decisão', async () => {
    const w = world();
    w.list = [signal()];
    await w.watch.poll();
    await w.run(4);
    w.price = at(1.2);
    await w.run(3); // decide vender
    expect(w.closed).toHaveLength(0);
    w.price = at(0.02);
    await w.run(2);
    expect(w.closed[0]!.pnlPct).toBeLessThan(-90);
  });

  it('uma compra por token em cada regra, e só do tipo dela', async () => {
    const w = world([rule(), rule({ id: 'geral', type: 1 })]);
    w.list = [signal()];
    await w.watch.poll();
    await w.watch.poll();
    w.list = [signal(), signal({ ts: T0 + 1 })];
    await w.watch.poll();
    expect(w.watch.openCount).toBe(1);
  });

  it('sinal velho não compra, nem quando o token repete o sinal', async () => {
    const w = world();
    w.list = [signal({ ts: T0 - 31 })];
    await w.watch.poll();
    w.list = [signal()];
    await w.watch.poll();
    expect(w.watch.openCount).toBe(0);
  });

  it('sem preço: desiste da compra e descarta a posição aberta', async () => {
    const w = world();
    w.price = null;
    w.list = [signal()];
    await w.watch.poll();
    await w.run(70);
    expect(w.watch.counts.noPrice).toBe(1);
    w.now = T0;
    w.price = at(1);
    w.list = [signal({ mint: `${MINT}2` })];
    await w.watch.poll();
    await w.run(5);
    w.price = null;
    await w.run(40);
    expect(w.watch.counts.discarded).toBe(1);
    expect(w.watch.openCount).toBe(0);
    expect(w.closed).toHaveLength(0);
  });

  it('bloqueado pelo GMGN, para de perguntar até a hora marcada', async () => {
    const w = world();
    w.fail = new HttpError(429, 'https://x', `{"reset_at":${T0 + 60}}`);
    await w.watch.poll();
    w.now = T0 + 30;
    await w.watch.poll();
    expect(w.polls).toBe(1);
    w.now = T0 + 62;
    await w.watch.poll();
    expect(w.polls).toBe(2);
  });
});

describe('peso da própria compra', () => {
  const exit = { maxSec: 60 };
  const pct = (x: number, own: boolean): number => {
    const p = new VirtualPosition(T0, SKY_SIZE_SOL, at(1), exit, own);
    p.sell(at(x), 100);
    return p.pnlPct;
  };

  it('preço parado custa só as taxas', () => {
    expect(pct(1, true)).toBeCloseTo(-2.55, 1);
    expect(pct(1, false)).toBeLessThan(-4.5);
  });

  it('não devolve a nossa compra quando o token desaba', () => {
    expect(pct(0.0001, true)).toBeLessThan(-99.9);
  });

  it('o stop mede a queda do preço, não o impacto da ordem', () => {
    const p = new VirtualPosition(T0, SKY_SIZE_SOL, at(1), { stopPct: 12, maxSec: 60 }, true);
    expect(p.check(T0 + 1, at(0.9))).toBeNull();
    expect(p.check(T0 + 2, at(0.86))?.reason).toBe('stop');
  });

  it('pool com menos tokens que a posição não quebra a conta', () => {
    const r = withHeld({ vSol: 10, vTok: 5 }, 8, 0.5);
    expect(r.vSol).toBe(10.5);
    expect(r.vSol * r.vTok).toBeCloseTo(50);
  });
});

it('ids não se repetem com os das outras estratégias', () => {
  const ids = [...STRATEGIES, ...SKY_RULES, ...OPERATED_RULES].map((s) => s.id);
  expect(new Set(ids).size).toBe(ids.length);
});
