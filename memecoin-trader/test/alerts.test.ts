import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Advisor } from '../src/advisor.js';
import { listAlerts, marketLinks } from '../src/alerts.js';
import { PaperBroker } from '../src/brokers.js';
import { loadTraderConfig, traderFileSchema, type TraderConfig } from '../src/config.js';
import type { SkySignal } from '../src/datasources/gmgn.js';
import { sharedSignals, SignalFeed } from '../src/datasources/signals.js';
import { creatorLinks } from '../src/datasources/social.js';
import { listDecisions, listOpenPositions, openTraderDb, type Db } from '../src/db.js';
import { TraderEngine, type Sources } from '../src/engine.js';
import { HttpError } from '../src/http.js';
import { isWsl, popupCommand } from '../src/popup.js';
import { startDashboard } from '../src/server.js';
import type { ChainAdapter, HolderStats, OnchainTokenInfo, PairSnapshot, RugcheckSummary } from '../src/types.js';

const MINT = 'MintPump11111111111111111111111111111111111';
const T0 = 1_755_600_000;
const base = loadTraderConfig();
const log = pino({ level: 'silent' });

function snap(overrides: Partial<PairSnapshot> = {}): PairSnapshot {
  return {
    mint: MINT,
    symbol: 'PUMP',
    name: 'Pumping',
    pairAddress: 'Pair1111111111111111111111111111111111111111',
    dexId: 'pumpswap',
    quoteSymbol: 'SOL',
    priceUsd: 0.001,
    priceNative: 0.000005,
    liquidityUsd: 80_000,
    fdvUsd: 25_000,
    marketCapUsd: 25_000,
    vol5mUsd: 8_000,
    vol1hUsd: 60_000,
    vol24hUsd: 200_000,
    buys5m: 40,
    sells5m: 15,
    buys1h: 220,
    sells1h: 90,
    change5mPct: 4,
    change1hPct: 18,
    change6hPct: 35,
    change24hPct: 60,
    ageMin: 300,
    url: null,
    ...overrides,
  };
}

class FakeChain implements ChainAdapter {
  readonly key = 'solana' as const;
  walletAddress(): string | null {
    return null;
  }
  async nativeBalanceSol(): Promise<number> {
    return 0;
  }
  async getOnchainTokenInfo(): Promise<OnchainTokenInfo | null> {
    return {
      mintAuthorityActive: false,
      freezeAuthorityActive: false,
      token2022: true,
      dangerousExtensions: [],
      taxingExtensions: [],
      decimals: 6,
      supplyRaw: 1_000_000_000_000n,
      supplyUi: 1_000_000,
      metadataUri: 'https://exemplo.test/meta.json',
    };
  }
  async getTopHolders(): Promise<HolderStats | null> {
    return { top1Pct: 4, top10Pct: 22, holderCount: null, source: 'onchain' };
  }
  async tokenBalanceUi(): Promise<number> {
    return 0;
  }
}

const cleanRugcheck: RugcheckSummary = {
  available: true,
  rugged: false,
  scoreNormalized: 5,
  dangerFlags: [],
  lpDangerFlags: [],
  warnFlags: [],
  lpLockedPct: 95,
  holderCount: 5_000,
  top10Pct: 20,
};

let dir: string;
let db: Db;
let state: { snap: PairSnapshot | null; signals: SkySignal[] };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'trader-alerts-'));
  db = openTraderDb(dir);
  state = { snap: snap(), signals: [] };
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function build(over: { alerts?: Partial<TraderConfig['alerts']>; sources?: Partial<Sources>; advisor?: Advisor } = {}) {
  const cfg: TraderConfig = { ...base, alerts: { ...base.alerts, ...over.alerts } };
  const sources: Sources = {
    pumpportal: async () => [],
    trending: async () => [{ mint: MINT, symbol: 'PUMP', sources: ['gt-trending'] }],
    newPools: async () => [],
    boosts: async () => [],
    dexPools: async () => [],
    pairs: async (mints) => new Map(state.snap ? mints.map((m) => [m, { ...state.snap!, mint: m }]) : []),
    rugcheck: async () => cleanRugcheck,
    solPriceUsd: async () => 200,
    signals: async () => state.signals.splice(0),
    ...over.sources,
  };
  const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
  const engine = new TraderEngine(cfg, db, broker, new FakeChain(), sources, log, over.advisor ?? null);
  const opened: number[] = [];
  engine.onAlert = (id) => opened.push(id);
  return { engine, broker, opened, cfg };
}
const alerts = () => listAlerts(db, 'paper', 0);
const signal = (over: Partial<SkySignal> = {}): SkySignal => ({ mint: MINT, symbol: 'PUMP', type: 12, ts: T0 - 5, mcapUsd: 20_000, ...over });
const sky = { sources: { trending: async () => [] } };

describe('modo em que você decide', () => {
  it('é o padrão, inclusive num config antigo sem a seção', () => {
    const { alerts: _omit, ...old } = base;
    expect(traderFileSchema.parse(old).alerts).toMatchObject({ enabled: true, openWindow: true, expiresMin: 5 });
  });

  it('token aprovado abre a janela e não compra nada', async () => {
    const { engine, broker, opened, cfg } = build();
    await engine.tick(T0);
    expect(listOpenPositions(db, 'paper')).toHaveLength(0);
    expect(await broker.balanceSol()).toBe(cfg.sizing.paperStartBalanceSol);
    expect(alerts()).toHaveLength(1);
    expect(opened).toEqual([alerts()[0]!.id]);
    expect(engine.lastTick).toMatchObject({ alerted: 1, bought: 0 });
    expect(listDecisions(db, 'paper', 0)[0]!.stage).toBe('alerta');
    // Mesmo com o cooldown vencido, o token não volta a incomodar.
    await engine.tick(T0 + 3600);
    expect(alerts()).toHaveLength(1);
  });

  it('comprar no alerta abre a posição uma vez só', async () => {
    const { engine } = build();
    await engine.tick(T0);
    const { id } = alerts()[0]!;
    const clicks = await Promise.allSettled([engine.buyAlert(id, 0.3, T0 + 20), engine.buyAlert(id, 0.3, T0 + 20)]);
    expect(clicks.map((c) => c.status).sort()).toEqual(['fulfilled', 'rejected']);
    const open = listOpenPositions(db, 'paper');
    expect(open).toHaveLength(1);
    expect(open[0]!.solSpent).toBe(0.3);
    expect(open[0]!.entryReasons).toContain('você decidiu');
    expect(alerts()[0]).toMatchObject({ status: 'comprado', buySol: 0.3 });
    expect(() => engine.dismissAlert(id, 'ignorado')).toThrow('encerrado');
  });

  it('recusa compra vencida, acima do saldo ou depois da perda máxima do dia', async () => {
    const { engine } = build();
    await engine.tick(T0);
    const { id } = alerts()[0]!;
    await expect(engine.buyAlert(id, 50, T0 + 20)).rejects.toThrow('Saldo disponível');
    await expect(engine.buyAlert(id, 0.1, T0 + 301)).rejects.toThrow('encerrado');
    db.prepare('INSERT INTO daily_stats (day, trades, wins, losses, realized_pnl_sol, realized_pnl_usd) VALUES (?, 1, 0, 1, -9, -9)').run(
      new Date(T0 * 1000).toISOString().slice(0, 10),
    );
    await expect(engine.buyAlert(id, 0.1, T0 + 20)).rejects.toThrow('perda diária');
    expect(listOpenPositions(db, 'paper')).toHaveLength(0);
    // Uma compra recusada não encerra o alerta.
    expect(alerts()[0]!.status).toBe('aberto');
  });

  it('vence sozinho e anota o preço de 15 e 60 minutos depois', async () => {
    const { engine } = build({ sources: { solPriceUsd: async () => 200 } });
    await engine.tick(T0);
    await engine.followAlerts(T0 + 200);
    expect(alerts()[0]!.status).toBe('aberto');
    state.snap = snap({ priceUsd: 0.0015 });
    await engine.followAlerts(T0 + 905);
    expect(alerts()[0]).toMatchObject({ status: 'expirado', pct60m: null });
    expect(alerts()[0]!.pct15m).toBeCloseTo(50, 5);
    // Leitura muito atrasada não vale como "60 minutos depois".
    await engine.followAlerts(T0 + 3600 + 181);
    expect(alerts()[0]!.pct60m).toBeNull();
  });

  it('IA e história do token chegam depois, sem segurar a janela', async () => {
    let answer: (v: { decision: 'pular'; confidence: number; reason: string }) => void = () => {};
    const { engine, opened } = build({
      advisor: { judge: () => new Promise((resolve) => (answer = resolve)) },
      sources: { story: async () => ({ description: 'gato', links: [], social: null }) },
    });
    await engine.tick(T0);
    expect(opened).toHaveLength(1);
    expect(alerts()[0]!.details.ai).toBe('lendo');
    answer({ decision: 'pular', confidence: 95, reason: 'topo do pump' });
    await new Promise((r) => setTimeout(r, 10));
    expect(alerts()[0]!.details).toMatchObject({ ai: { reason: 'topo do pump' }, story: { description: 'gato' } });
    // A opinião contrária informa, não esconde o alerta.
    expect(alerts()[0]!.status).toBe('aberto');
  });

  it('respeita o limite por hora e deixa de abrir janela com muitos sem resposta', async () => {
    const { engine, opened } = build({ ...sky, alerts: { maxPerHour: 3, maxWaiting: 2 } });
    for (let i = 0; i < 4; i++) {
      state.signals = [signal({ mint: `Token${i}`.padEnd(40, '1') })];
      await Promise.all(await engine.checkSignals(T0));
    }
    // A hora do alerta do SkyEye é a do relógio, por isso listo tudo.
    expect(alerts()).toHaveLength(3);
    expect(opened).toHaveLength(2);
  });
});

describe('sinais do SkyEye', () => {
  it('viram alerta com a origem certa e respeitam pausa e risco', async () => {
    const { engine } = build(sky);
    engine.setPaused(true);
    state.signals = [signal()];
    expect(await engine.checkSignals(T0)).toHaveLength(0);
    engine.setPaused(false);
    await Promise.all(await engine.checkSignals(T0));
    expect(alerts()[0]).toMatchObject({ source: 'smart-money', details: { signalTs: T0 - 5 } });

    const risky = build({ sources: { ...sky.sources, rugcheck: async () => ({ ...cleanRugcheck, rugged: true }) } });
    state.signals = [signal({ mint: 'Outro'.padEnd(40, '1') })];
    await Promise.all(await risky.engine.checkSignals(T0));
    expect(alerts()).toHaveLength(1);
    expect(listDecisions(db, 'paper', 0, 'risco')[0]!.outcome).toContain('SkyEye, vetado');
  });

  it('espera o token aparecer no indexador, mas não para sempre', async () => {
    const { engine } = build(sky);
    const found = state.snap;
    state.snap = null;
    state.signals = [signal(), signal({ mint: 'Lento'.padEnd(40, '1'), ts: T0 - 50 })];
    expect(await engine.checkSignals(T0)).toHaveLength(0);
    state.snap = found;
    expect(await engine.checkSignals(T0 + 20)).toHaveLength(1);
  });

  it('entrega cada token uma vez, só enquanto é recente, e espera depois de um bloqueio', async () => {
    let now = T0;
    let fail = false;
    let calls = 0;
    const feed = new SignalFeed(
      async () => {
        calls++;
        if (fail) throw new HttpError(429, 'x', '{}');
        return [signal(), signal({ type: 1, ts: T0 - 2 }), signal({ mint: 'velho', ts: T0 - 31 })];
      },
      log,
      () => now,
    );
    expect(await feed.fresh()).toEqual([signal()]);
    expect(await feed.fresh()).toEqual([]);
    fail = true;
    expect(await feed.fresh()).toEqual([]);
    now += 5;
    await feed.fresh();
    expect(calls).toBe(3);
  });
});

describe('chave do GMGN dividida entre bot e laboratório', () => {
  it('dois processos fazem uma consulta só, e um bloqueio vale para os dois', async () => {
    let now = T0;
    let calls = 0;
    let fail = false;
    const read = async (): Promise<SkySignal[]> => {
      calls++;
      if (fail) throw new HttpError(429, 'x', `{"reset_at":${T0 + 60}}`);
      return [signal()];
    };
    const [bot, lab] = [sharedSignals(dir, read, () => now), sharedSignals(dir, read, () => now)];
    expect(await bot()).toEqual([signal()]);
    expect(await lab()).toEqual([signal()]);
    expect(calls).toBe(1);
    now += 5;
    fail = true;
    await expect(lab()).rejects.toThrow('429');
    now += 5;
    expect(await bot()).toEqual([signal()]);
    expect(calls).toBe(2);
    now = T0 + 62;
    fail = false;
    await bot();
    expect(calls).toBe(3);
  });
});

describe('janela', () => {
  it('no Windows e no WSL chama o PowerShell só com números', () => {
    const { file, args } = popupCommand(3877, 12, { platform: 'linux', wsl: true });
    expect(file).toBe('powershell.exe');
    expect(args.at(-1)).toContain("'http://localhost:3877/alerta/12'");
    expect(args.at(-1)).toContain("AppActivate('ALERTA 12 -')");
    expect(popupCommand(3877, 1, { platform: 'linux', wsl: false }).file).toBe('xdg-open');
    expect(() => popupCommand(3877, Number("1'; calc"), { platform: 'win32', wsl: false })).toThrow();
    expect(isWsl({}, '5.15.0-microsoft-standard-WSL2')).toBe(true);
    expect(isWsl({}, '6.8.0-generic')).toBe(false);
  });

  it('links do criador: X remontado pelo ID e nada além de http', () => {
    expect(
      creatorLinks({ twitter: 'https://x.com/a/status/1234567', website: 'javascript:alert(1)', telegram: 'https://t.me/x' }),
    ).toEqual([
      { label: 'Post no X', url: 'https://x.com/i/status/1234567' },
      { label: 'Telegram', url: 'https://t.me/x' },
    ]);
    expect(marketLinks('bsc', '0xabc', snap()).map((l) => l.label)).toContain('BscScan');
  });

  it('página e respostas pelo painel', async () => {
    const { engine, broker } = build();
    const popups: number[] = [];
    const server = await startDashboard(0, {
      db, engine, broker, walletAddress: null, configPath: '', applyConfig: () => {}, openPopup: (id) => popups.push(id), log,
    });
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const post = (path: string, body: unknown, headers = {}) =>
        fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
      await engine.tick();
      const { id } = alerts()[0]!;

      const page = await fetch(`${url}/alerta/${id}`);
      expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      expect(await page.text()).toContain(`<title>ALERTA ${id} -`);
      const view = (await (await fetch(`${url}/api/alerts/${id}`)).json()) as Record<string, unknown>;
      expect(view).toMatchObject({ status: 'aberto', priceNowUsd: 0.001 });

      expect((await post(`/api/alerts/${id}/buy`, { sol: 0.1 }, { origin: 'https://site-alheio.test' })).status).toBe(403);
      expect((await post(`/api/alerts/${id}/buy`, { sol: 'x' })).status).toBe(400);
      expect((await post(`/api/alerts/${id}/buy`, { sol: 0.1 })).status).toBe(200);
      expect((await post(`/api/alerts/${id}/ignore`, {})).status).toBe(409);
      expect((await fetch(`${url}/api/alerts/999`)).status).toBe(404);

      // A janela de teste não compra nada.
      expect((await post('/api/alerts/test', {})).status).toBe(200);
      expect(popups).toEqual([0]);
      expect((await post('/api/alerts/0/buy', { sol: 0.1 })).status).toBe(409);
      const o = (await (await fetch(`${url}/api/overview`)).json()) as { alerts: unknown[]; alertsOn: boolean };
      expect(o.alertsOn).toBe(true);
      expect(o.alerts).toEqual([expect.objectContaining({ id, status: 'comprado', buySol: 0.1 })]);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
