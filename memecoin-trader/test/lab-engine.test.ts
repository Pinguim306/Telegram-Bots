import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUY_DELAY_SEC, CHECK_SEC, Lab, SELL_DELAY_SEC, type ClosedTrade } from '../src/lab/engine.js';
import { startLabPage } from '../src/lab/page.js';
import { returnInterval, strategyStats, type Outcome } from '../src/lab/report.js';
import type { CreatorInfo } from '../src/lab/creator.js';
import type { SocialInfo } from '../src/datasources/social.js';
import { LabStore } from '../src/lab/store.js';
import type { Strategy } from '../src/lab/strategies.js';
import { buyTokens, FEE, sellSol, VirtualPosition, type Reserves } from '../src/lab/virtual.js';

const K = 30 * 1_073_000_000;
/** Reservas de uma curve em SOL com `vSol` virtuais. */
const curve = (vSol: number): Reserves => ({ vSol, vTok: K / vSol });
const log = pino({ level: 'silent' });
const T0 = 1_798_000_000;

const strategy = (over: Partial<Strategy> = {}): Strategy => ({
  id: 'teste',
  rev: 1,
  name: 'Teste',
  why: '',
  trigger: { kind: 'idade', sec: 30 },
  accept: () => true,
  exit: { maxSec: 60 },
  ...over,
});

describe('VirtualPosition', () => {
  it('comprar e vender no mesmo preço custa as duas taxas', () => {
    const r = curve(40);
    const p = new VirtualPosition(0, 0.1, r, { maxSec: 10 });
    const net = (0.1 - 0.0002) * (1 - FEE);
    p.sell({ vSol: r.vSol + net, vTok: K / (r.vSol + net) }, 100);
    expect(p.pnlPct).toBeGreaterThan(-3.2);
    expect(p.pnlPct).toBeLessThan(-2.4);
  });

  it('impacto: ordem maior recebe menos por SOL', () => {
    const r = curve(35);
    expect(buyTokens(r, 5) / 5).toBeLessThan(buyTokens(r, 0.1) / 0.1);
    expect(sellSol(r, 5e7) / 5e7).toBeLessThan(sellSol(r, 1e7) / 1e7);
  });

  it('stop mede queda de preço, não pedágio', () => {
    const p = new VirtualPosition(0, 0.1, curve(40), { stopPct: 10, maxSec: 999 });
    expect(p.check(1, curve(40))).toBeNull();
    expect(p.check(2, curve(38.5))).toBeNull(); // −7%
    expect(p.check(3, curve(37))).toMatchObject({ reason: 'stop', pct: 100 }); // −14%
  });

  it('alvo parcial vende uma vez só; o resto segue no trailing', () => {
    const p = new VirtualPosition(0, 0.1, curve(40), {
      targetPct: 20,
      targetSellPct: 50,
      trailActivatePct: 30,
      trailPct: 10,
      maxSec: 999,
    });
    const up = curve(44.5); // +24%
    expect(p.check(1, up)).toEqual({ reason: 'alvo', pct: 50 });
    expect(p.sell(up, 50)).toBe(false);
    expect(p.check(2, up)).toBeNull();
    expect(p.check(3, curve(48))).toBeNull(); // +44%, arma o trailing
    expect(p.check(4, curve(45))).toMatchObject({ reason: 'trailing' });
    expect(p.sell(curve(45), 100)).toBe(true);
    expect(p.pnlPct).toBeGreaterThan(15);
  });

  it('tempo máximo encerra', () => {
    const p = new VirtualPosition(0, 0.1, curve(40), { maxSec: 60 });
    expect(p.check(59, curve(40))).toBeNull();
    expect(p.check(60, curve(40))).toMatchObject({ reason: 'tempo' });
  });
});

const SOCIAL: SocialInfo = {
  kind: 'post', id: '1', website: false, telegram: false, found: true, author: 'a', followers: 10,
  verified: false, accountAgeDays: 1, postAgeMin: 1, likes: 0, views: 0, text: '',
};

describe('Lab', () => {
  let closed: ClosedTrade[];
  const make = (strategies: Strategy[], readSocial = vi.fn(async (): Promise<SocialInfo | null> => SOCIAL)) => {
    closed = [];
    const readCreator = vi.fn(async (): Promise<CreatorInfo | null> => ({ launches: 3, graduated: 1, bestUsd: 90_000 }));
    const lab = new Lab({ strategies, solUsd: () => 60, readSocial, readCreator, onClose: (t) => closed.push(t), log });
    return { lab, readSocial, readCreator };
  };
  const create = (lab: Lab, mint = 'M', ts = T0, over: object = {}) =>
    lab.onEvent({ kind: 'create', mint, name: mint, symbol: mint, uri: 'u', creator: 'dev', mayhem: false, ...over }, ts, 100);
  const trade = (lab: Lab, ts: number, vSol: number, over: object = {}) =>
    lab.onEvent({ kind: 'trade', mint: 'M', buy: true, sol: 0.5, tokens: 1e6, user: `u${ts}${vSol}`, ...curve(vSol), ...over }, ts, 100 + Math.floor((ts - T0) * 2.5));
  /** Dez compras do segundo 1 ao 20. */
  const warmUp = (lab: Lab, vSol = 40): void => {
    for (let i = 0; i < 10; i++) trade(lab, T0 + 1 + i * 2, vSol);
  };

  it('compra com atraso, ao preço de quando a ordem chega, e vende com atraso', () => {
    const { lab } = make([strategy({ exit: { stopPct: 20, maxSec: 600 } })]);
    create(lab);
    warmUp(lab);
    trade(lab, T0 + 30 + BUY_DELAY_SEC - 1, 50); // preço subiu entre decidir e comprar
    trade(lab, T0 + 40, 40); // −36% sobre a compra
    lab.advance(T0 + 100);
    expect(closed).toHaveLength(1);
    const t = closed[0]!;
    expect(t.entryTs).toBe(T0 + 30 + BUY_DELAY_SEC);
    expect(t.reason).toBe('stop');
    expect(t.pnlPct).toBeLessThan(-35);
    expect((t.exitTs - t.entryTs - SELL_DELAY_SEC) % CHECK_SEC).toBeCloseTo(0);
    // A decisão só viu o que existia no segundo 30.
    expect(t.features.mcapUsd).toBeCloseTo((40 / (K / 40)) * 1e9 * 60, 3);
  });

  it('a decisão não enxerga trades futuros, mesmo com eventos chegando em lote', () => {
    const seen: number[] = [];
    const { lab } = make([strategy({ accept: (f) => (seen.push(f.trades60), false) })]);
    create(lab);
    warmUp(lab);
    trade(lab, T0 + 31, 80); // depois do gatilho
    lab.advance(T0 + 50);
    expect(seen).toEqual([10]);
  });

  it('estratégias diferentes operam o mesmo token sem se misturar', () => {
    const { lab } = make([
      strategy({ id: 'a' }),
      strategy({ id: 'b', exit: { maxSec: 120 }, size: () => 3 }),
      strategy({ id: 'c', accept: () => false }),
    ]);
    create(lab);
    warmUp(lab);
    lab.advance(T0 + 300);
    expect(closed.map((t) => [t.strategy, t.sizeSol])).toEqual([['a', 0.1], ['b', expect.closeTo(0.3)]]);
    expect(lab.openCount).toBe(0);
  });

  it('gatilho de market cap dispara uma vez, na primeira passagem', () => {
    const { lab } = make([strategy({ trigger: { kind: 'mcap', usd: 4000 }, exit: { maxSec: 6 } })]);
    create(lab);
    warmUp(lab, 40); // ~US$3,0 mil
    trade(lab, T0 + 30, 50); // ~US$4,7 mil
    trade(lab, T0 + 60, 40);
    trade(lab, T0 + 90, 50);
    lab.advance(T0 + 200);
    expect(closed).toHaveLength(1);
    expect(closed[0]!.entryTs).toBe(T0 + 30 + BUY_DELAY_SEC);
  });

  it('gatilho de graduação usa o preço do pool e ignora quem ainda está na curve', () => {
    const { lab } = make([
      strategy({ id: 'pos', trigger: { kind: 'graduou', sec: 60 } }),
      strategy({ id: 'idade', trigger: { kind: 'idade', sec: 100 } }),
    ]);
    create(lab);
    warmUp(lab);
    lab.onEvent({ kind: 'pool', pool: 'P', mint: 'M', quote: 'SOL' }, T0 + 50, 1);
    lab.onEvent({ kind: 'ammTrade', pool: 'P', buy: true, sol: 1, tokens: 1e6, user: 'z', vSol: 90, vTok: 2e8 }, T0 + 51, 1);
    lab.onEvent({ kind: 'ammTrade', pool: 'OUTRO', buy: true, sol: 1, tokens: 1e6, user: 'z', vSol: 1, vTok: 2e8 }, T0 + 52, 1);
    lab.advance(T0 + 400);
    expect(closed.map((t) => t.strategy)).toEqual(['pos']);
    expect(closed[0]!.features.graduated).toBe(true);
    expect(closed[0]!.features.mcapUsd).toBeCloseTo((90 / 2e8) * 1e9 * 60);
  });

  it('ignora mayhem e curve cotada em outra moeda', () => {
    const { lab } = make([strategy()]);
    create(lab, 'M', T0, { mayhem: true });
    warmUp(lab);
    create(lab, 'N', T0 + 21);
    for (let i = 0; i < 10; i++) trade(lab, T0 + 22 + i, 40, { mint: 'N', vSol: 4, vTok: 1e9 });
    lab.advance(T0 + 300);
    expect(closed).toHaveLength(0);
  });

  it('curve com reserva zero em SOL (outra moeda) não vira graduação', () => {
    const { lab } = make([strategy({ trigger: { kind: 'graduou', sec: 60 } })]);
    create(lab);
    for (let i = 0; i < 10; i++) trade(lab, T0 + 2 + i, 0, { vSol: 0, vTok: 9e8 });
    lab.onEvent({ kind: 'pool', pool: 'P', mint: 'M', quote: 'X' }, T0 + 50, 1);
    lab.onEvent({ kind: 'ammTrade', pool: 'P', buy: true, sol: 1, tokens: 1e6, user: 'z', vSol: 30_000, vTok: 2e5 }, T0 + 51, 1);
    lab.advance(T0 + 1000);
    expect(lab.counts.graduated).toBe(0);
    expect(closed).toHaveLength(0);
  });

  it('descarta a posição atravessada por um buraco na fita', () => {
    const { lab } = make([strategy({ exit: { maxSec: 120 } })]);
    create(lab);
    warmUp(lab);
    trade(lab, T0 + 40, 40);
    trade(lab, T0 + 90, 40); // 50s sem receber nada
    lab.advance(T0 + 300);
    expect(closed).toHaveLength(0);
    expect(lab.counts.discarded).toBe(1);
  });

  it('consulta a rede social uma vez por token, e só de quem tem trades', async () => {
    const { lab, readSocial } = make([strategy({ trigger: { kind: 'idade', sec: 40 }, accept: (f) => f.social?.kind === 'post' })]);
    create(lab, 'M');
    create(lab, 'PARADO');
    warmUp(lab);
    await vi.waitFor(() => expect(lab.counts.social).toBe(1));
    lab.advance(T0 + 300);
    expect(readSocial).toHaveBeenCalledTimes(1);
    expect(closed).toHaveLength(1);
  });

  it('histórico do criador chega à decisão, consultado uma vez por token', async () => {
    const { lab, readCreator } = make([strategy({ trigger: { kind: 'idade', sec: 40 }, accept: (f) => (f.creator?.launches ?? 99) < 5 })]);
    create(lab);
    warmUp(lab);
    await vi.waitFor(() => expect(lab.counts.social).toBe(1));
    lab.advance(T0 + 300);
    expect(readCreator).toHaveBeenCalledTimes(1);
    expect(readCreator).toHaveBeenCalledWith('dev', 'M', T0);
    expect(closed[0]!.features.creator).toEqual({ launches: 3, graduated: 1, bestUsd: 90_000 });
  });

  it('esquece tokens parados', () => {
    const { lab } = make([strategy()]);
    create(lab);
    warmUp(lab);
    lab.advance(T0 + 3600);
    expect(lab.watching).toBe(0);
  });

  it('características: concentração, criador, bundle e janelas', () => {
    const { lab } = make([strategy({ trigger: { kind: 'idade', sec: 100 }, exit: { maxSec: 5 } })]);
    create(lab);
    const at = (dt: number, user: string, tokens: number, buy = true, vSol = 40, slot = 999) =>
      lab.onEvent({ kind: 'trade', mint: 'M', buy, sol: 1, tokens, user, ...curve(vSol) }, T0 + dt, slot);
    at(0, 'dev', 40, true, 40, 100);
    at(0, 'b1', 30, true, 40, 101);
    at(0, 'b2', 10, true, 40, 102);
    at(30, 'c', 20, true, 50);
    at(60, 'dev', 20, false, 45);
    at(70, 'd', 20, true, 44);
    lab.advance(T0 + 200);
    const f = closed[0]!.features;
    expect(f).toMatchObject({ holders: 5, bundleWallets: 3, buyers: 5, trades60: 2, buyers60: 1, sellers60: 1, netSol60: 0 });
    expect(f.top1).toBeCloseTo(30);
    expect(f.creatorPct).toBeCloseTo(20);
    expect(f.creatorSold).toBeCloseTo(50);
    expect(f.bundlePct).toBeCloseTo(60);
    expect(f.fromPeak).toBeCloseTo(((44 / 50) ** 2 - 1) * 100);
    expect(f.chg60).toBeCloseTo(((44 / 50) ** 2 - 1) * 100);
  });
});

describe('relatório', () => {
  const list = (pcts: number[], perDay = 1000): Outcome[] =>
    pcts.map((pnlPct, i) => ({
      mint: `m${i}`, entryTs: T0 + Math.floor(i / perDay) * 86_400 + i, sizeSol: 0.1, pnlSol: pnlPct / 1000, pnlPct,
    }));
  const repeat = (pattern: number[], n: number) => Array.from({ length: n }, (_, i) => pattern[i % pattern.length]!);

  it('sem trades não quebra', () => {
    expect(strategyStats([])).toMatchObject({ n: 0, returnPct: 0, verdict: 'poucos dados' });
  });

  it.each([
    ['poucos dados', repeat([50], 20), 1000],
    ['perde', repeat([-20, -10, 5], 90), 1000],
    ['inconclusivo', repeat([-30, 31], 60), 1000],
    // Ganha com folga, mas num dia só.
    ['promissora', repeat([-10, 25], 300), 1000],
    ['aprovada', repeat([-10, 25], 300), 50],
    // O lucro inteiro vem de três trades.
    ['inconclusivo', [...repeat([-5], 297), 900, 900, 900], 50],
  ] as const)('%s', (verdict, pcts, perDay) => {
    expect(strategyStats(list([...pcts], perDay)).verdict).toBe(verdict);
  });

  it('retorno pesa pelo tamanho da posição', () => {
    const trades = list([100, -50]);
    trades[1]!.sizeSol = 0.3;
    trades[1]!.pnlSol = -0.15;
    expect(strategyStats(trades).returnPct).toBeCloseTo(-12.5);
  });

  it('margem é reprodutível e alarga com a exigência', () => {
    const trades = list(repeat([-20, 30, 5], 60));
    const a = returnInterval(trades);
    expect(returnInterval(trades)).toEqual(a);
    const strict = returnInterval(trades, 0.995);
    expect(strict[0]).toBeLessThan(a[0]);
    expect(strict[1]).toBeGreaterThan(a[1]);
  });
});

describe('banco e página', () => {
  let dir: string;
  let store: LabStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lab-'));
    store = new LabStore(dir);
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const trade = (over: Partial<ClosedTrade> = {}): ClosedTrade => ({
    strategy: 's', rev: 1, mint: 'M', symbol: '<b>X</b>', entryTs: T0, exitTs: T0 + 60, sizeSol: 0.1,
    pnlSol: 0.01, pnlPct: 10, reason: 'alvo', features: {} as ClosedTrade['features'], ...over,
  });

  it('não repete o token na mesma estratégia e separa por revisão', () => {
    store.save(trade());
    store.save(trade({ pnlPct: 99 }));
    store.save(trade({ rev: 2, pnlPct: -5 }));
    expect(store.outcomes('s', 1).map((o) => o.pnlPct)).toEqual([10]);
    expect(store.outcomes('s', 2).map((o) => o.pnlPct)).toEqual([-5]);
  });

  it('guarda estado entre execuções', () => {
    expect(store.readState('x')).toBeNull();
    store.writeState('x', { a: 1 });
    store.writeState('x', { a: 2 });
    expect(store.readState('x')).toEqual({ a: 2 });
  });

  it('soma as horas observadas sem os buracos', () => {
    const id = store.startSession(T0);
    store.touchSession(id, T0 + 7200, 1800);
    expect(store.observedHours()).toBeCloseTo(1.5);
  });

  it('página só lê e só responde ao próprio navegador', async () => {
    store.save(trade());
    const s = strategy({ id: 's' });
    const server = await startLabPage(0, {
      report: () => ({ hours: 1, rows: [{ strategy: s, stats: strategyStats(store.outcomes('s', 1)) }] }),
      recent: () => store.recent(5),
      robots: () => ({ tracked: [], closed: store.recent(5, ['robo']) }),
      status: () => ({ open: 0 }),
    });
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    try {
      const body = (await (await fetch(`${base}/api/lab`)).json()) as {
        strategies: { stats: { n: number } }[];
        recent: unknown[];
        robots: { closed: unknown[] };
      };
      expect(body.strategies[0]!.stats.n).toBe(1);
      expect(body.recent).toHaveLength(1);
      expect(body.robots.closed).toHaveLength(0);
      expect((await fetch(`${base}/api/lab`, { headers: { origin: 'http://site.example' } })).status).toBe(403);
      const post = await fetch(`${base}/api/lab`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(post.status).toBe(405);
      const html = await (await fetch(base)).text();
      expect(html).not.toContain('innerHTML');
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
});
