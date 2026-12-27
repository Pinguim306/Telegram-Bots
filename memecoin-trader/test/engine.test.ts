import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NoBalanceError, PaperBroker } from '../src/brokers.js';
import { loadTraderConfig } from '../src/config.js';
import { getDailyStats, listClosedPositions, listDecisions, listOpenPositions, openTraderDb, type Db } from '../src/db.js';
import type { Advisor, AdvisorInput, AdvisorVerdict } from '../src/advisor.js';
import { cachedSource, TraderEngine, type Sources } from '../src/engine.js';
import type {
  Candidate,
  ChainAdapter,
  HolderStats,
  OnchainTokenInfo,
  PairSnapshot,
  RugcheckSummary,
} from '../src/types.js';

/**
 * Teste de integração do laço completo — descoberta → risco → compra → gestão →
 * venda — sem tocar rede nenhuma: fontes, chain e preço são falsos; o broker é
 * o PaperBroker real e o banco é um SQLite de verdade em diretório temporário.
 */

const MINT = 'MintPump11111111111111111111111111111111111';
const T0 = 1_755_600_000;

/** Modo automático: o de alertas tem os próprios testes. */
const cfg = { ...loadTraderConfig(), alerts: { ...loadTraderConfig().alerts, enabled: false } };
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
    };
  }
  async getTopHolders(): Promise<HolderStats | null> {
    return { top1Pct: 4, top10Pct: 22, holderCount: null, source: 'onchain' };
  }
  async tokenBalanceUi(): Promise<number> {
    return 0;
  }
}

/** PaperBroker que grava o flag `urgent` recebido em cada venda. */
class UrgentSpyBroker extends PaperBroker {
  urgentSeen: boolean[] = [];
  override async sell(
    mint: string,
    tokensQty: number,
    portionPct: number,
    snap: PairSnapshot,
    solPriceUsd: number,
    urgent = false,
  ) {
    this.urgentSeen.push(urgent);
    return super.sell(mint, tokensQty, portionPct, snap, solPriceUsd, urgent);
  }
}

/** PaperBroker com marca executável controlável — simula o live, cuja marca vem da quote real. */
class MarkSpyBroker extends PaperBroker {
  markSol: number | null = null;
  override async markValueSol(_mint: string, _tokensQty: number): Promise<number | null> {
    return this.markSol;
  }
}

/** PaperBroker com leitura em lote — o caminho da passagem rápida. */
class BatchMarkBroker extends PaperBroker {
  markSol: number | null = null;
  sells = 0;
  /** Segura a venda no ar, como uma confirmação demorada no live. */
  gate: Promise<void> | null = null;
  override async markManySol(positions: { mint: string }[]): Promise<Map<string, number>> {
    return new Map(this.markSol === null ? [] : positions.map((p) => [p.mint, this.markSol!]));
  }
  override async sell(...args: Parameters<PaperBroker['sell']>) {
    this.sells++;
    await this.gate;
    return super.sell(...args);
  }
}

/** PaperBroker cujas VENDAS sempre falham — exercita o watchdog de posição presa. */
class FailingSellBroker extends PaperBroker {
  failures = 0;
  /** Depois de N falhas, passa a lançar NoBalanceError (carteira esvaziada por fora). */
  noBalanceAfter = Number.POSITIVE_INFINITY;
  override async sell(...args: Parameters<PaperBroker['sell']>): Promise<never> {
    this.failures++;
    if (this.failures > this.noBalanceAfter) throw new NoBalanceError(args[0]);
    throw new Error('rota congestionada');
  }
}

/** Advisor de teste: devolve sempre o mesmo veredito (ou null = IA fora do ar). */
class FakeAdvisor implements Advisor {
  calls = 0;
  constructor(private readonly verdict: AdvisorVerdict | null) {}
  async judge(): Promise<AdvisorVerdict | null> {
    this.calls++;
    return this.verdict;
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

function fakeSources(state: { snap: PairSnapshot | null }): Sources {
  return {
    pumpportal: async () => [],
    trending: async (): Promise<Candidate[]> => [{ mint: MINT, symbol: 'PUMP', sources: ['gt-trending'] }],
    newPools: async () => [],
    boosts: async () => [],
    dexPools: async () => [],
    pairs: async (mints) => {
      const map = new Map<string, PairSnapshot>();
      if (state.snap && mints.includes(MINT)) map.set(MINT, state.snap);
      return map;
    },
    rugcheck: async () => cleanRugcheck,
    solPriceUsd: async () => 200,
  };
}

let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'trader-engine-'));
  db = openTraderDb(dir);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('TraderEngine', () => {
  it('descobre, aprova no risco, compra — e o stop loss fecha no crash', async () => {
    const state = { snap: snap() as PairSnapshot | null };
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), fakeSources(state), log);

    // Tick 1: token em alta -> entra.
    await engine.tick(T0);
    const open = listOpenPositions(db, 'paper');
    expect(open).toHaveLength(1);
    expect(open[0]!.mint).toBe(MINT);
    expect(open[0]!.solSpent).toBeCloseTo(cfg.sizing.maxPositionSol, 5);
    expect(await broker.balanceSol()).toBeCloseTo(
      cfg.sizing.paperStartBalanceSol - cfg.sizing.maxPositionSol,
      5,
    );

    // Tick 2: -30% -> stop loss fecha tudo.
    state.snap = snap({ priceUsd: 0.0007 });
    await engine.tick(T0 + 60);

    expect(listOpenPositions(db, 'paper')).toHaveLength(0);
    const closed = listClosedPositions(db, 'paper');
    expect(closed).toHaveLength(1);
    expect(closed[0]!.exitReason).toContain('stop loss');
    expect(closed[0]!.pnlSol!).toBeLessThan(0);

    const daily = getDailyStats(db, T0 + 60);
    expect(daily.trades).toBe(1);
    expect(daily.losses).toBe(1);
    expect(daily.realizedPnlSol).toBeCloseTo(closed[0]!.pnlSol!, 10);

    // O SOL da venda voltou para o caixa simulado.
    const expectedBalance =
      cfg.sizing.paperStartBalanceSol - closed[0]!.solSpent + closed[0]!.solReceived;
    expect(await broker.balanceSol()).toBeCloseTo(expectedBalance, 5);

    // Tick 3: o token está em cooldown — não recompra.
    state.snap = snap();
    await engine.tick(T0 + 120);
    expect(listOpenPositions(db, 'paper')).toHaveLength(0);
  });

  it('token vetado no risco nunca vira posição', async () => {
    const state = { snap: snap() as PairSnapshot | null };
    const sources = fakeSources(state);
    sources.rugcheck = async () => ({
      ...cleanRugcheck,
      dangerFlags: ['Freeze Authority still enabled'],
    });
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), sources, log);

    await engine.tick(T0);
    expect(listOpenPositions(db, 'paper')).toHaveLength(0);
    expect(await broker.balanceSol()).toBe(cfg.sizing.paperStartBalanceSol);

    // A decisão fica GRAVADA com o snapshot da hora — é o que o replay lê.
    // Sem isso, cada reprovação era uma linha de log que rolava para cima e
    // sumia, e calibrar limiar continuava sendo palpite.
    const decisions = listDecisions(db, 'paper', 0);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]!.stage).toBe('risco');
    expect(decisions[0]!.outcome).toContain('vetado: RugCheck danger');
    // Holders e carteiras vão junto: sem eles não dá para conferir o filtro depois.
    expect(JSON.parse(decisions[0]!.analysisJson!)).toHaveProperty('holders.top10Pct');
    expect(decisions[0]!.configHash).toHaveLength(8);
    const savedSnap = JSON.parse(decisions[0]!.snapshotJson) as PairSnapshot;
    expect(savedSnap.pairAddress).toBe(snap().pairAddress);
    expect(savedSnap.priceUsd).toBe(snap().priceUsd);
  });

  describe('post do X recente', () => {
    /** Um tick com o token graduado (ou na curve) e a leitura do post simulada. */
    const run = async (read: () => Promise<{ ageMin: number | null } | null>, opts: { curve?: boolean; uri?: string; minPostAgeMin?: number } = {}) => {
      const reads: string[] = [];
      const sources = fakeSources({ snap: snap(opts.curve ? { dexId: 'pumpfun', liquidityUsd: null } : {}) });
      sources.linkedPost = async (uri) => {
        reads.push(uri);
        return read();
      };
      const chain = new FakeChain();
      const uri = 'uri' in opts ? opts.uri : 'https://exemplo.com/m.json';
      chain.getOnchainTokenInfo = async () => ({ ...(await new FakeChain().getOnchainTokenInfo())!, ...(uri ? { metadataUri: uri } : {}) });
      const config = { ...cfg, risk: { ...cfg.risk, minPostAgeMin: opts.minPostAgeMin ?? cfg.risk.minPostAgeMin } };
      const engine = new TraderEngine(config, db, new PaperBroker(db, cfg.execution, cfg.sizing), chain, sources, log);
      await engine.tick(T0);
      return { reads, bought: listOpenPositions(db, 'paper').length, outcome: listDecisions(db, 'paper', 0)[0]?.outcome ?? '' };
    };

    it('recusa token graduado e grava o motivo', async () => {
      const r = await run(async () => ({ ageMin: 23 }));
      expect(r).toMatchObject({ bought: 0, reads: ['https://exemplo.com/m.json'] });
      expect(r.outcome).toContain('vetado: Post do X com só 23 min');
    });

    it('compra quando o post é antigo', async () => {
      expect((await run(async () => ({ ageMin: 300 }))).bought).toBe(1);
    });

    it('não se aplica na bonding curve, onde não foi medido', async () => {
      expect(await run(async () => ({ ageMin: 23 }), { curve: true })).toMatchObject({ bought: 1, reads: [] });
    });

    it('desligado no config, nem lê o metadado', async () => {
      expect(await run(async () => ({ ageMin: 23 }), { minPostAgeMin: 0 })).toMatchObject({ bought: 1, reads: [] });
    });

    it('leitura que falha não trava a compra', async () => {
      expect((await run(async () => Promise.reject(new Error('fora do ar')))).bought).toBe(1);
    });

    it('token sem metadado na rede não chama a leitura', async () => {
      expect(await run(async () => ({ ageMin: 23 }), { uri: undefined })).toMatchObject({ bought: 1, reads: [] });
    });
  });

  it('token que some do indexador: sai após N ticks e o paper contabiliza PERDA TOTAL', async () => {
    const state = { snap: snap() as PairSnapshot | null };
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), fakeSources(state), log);

    await engine.tick(T0);
    const open = listOpenPositions(db, 'paper');
    expect(open).toHaveLength(1);
    const solSpent = open[0]!.solSpent;

    // O indexador responde, mas o token não está mais lá.
    state.snap = null;
    for (let i = 0; i < cfg.exit.staleTicksToExit; i++) {
      await engine.tick(T0 + 60 * (i + 1));
    }

    const closed = listClosedPositions(db, 'paper');
    expect(closed).toHaveLength(1);
    expect(closed[0]!.exitReason).toContain('sem dados');
    // Token sumido do indexador costuma ser pool drenado: o paper NÃO pode
    // creditar o último preço visto — seria transformar rug de -100% em -1,5%
    // e inflar a estatística que decide a ida para o live.
    expect(closed[0]!.pnlSol!).toBeCloseTo(-solSpent, 5);
    expect(getDailyStats(db, T0 + 600).realizedPnlSol).toBeCloseTo(-solSpent, 5);
  });

  it('take profit realiza a PARCELA configurada (não urgente) e deixa o resto correr no trailing', async () => {
    const state = { snap: snap() as PairSnapshot | null };
    const broker = new UrgentSpyBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), fakeSources(state), log);

    await engine.tick(T0);
    expect(listOpenPositions(db, 'paper')).toHaveLength(1);
    const entryPrice = listOpenPositions(db, 'paper')[0]!.entryPriceUsd;
    const qtyBefore = listOpenPositions(db, 'paper')[0]!.tokensQty;

    // Preço no alvo (sem drawdown do topo) -> vende a parcela do TP, não urgente.
    // Vender 100% no alvo era o que impedia qualquer vencedor de correr — o
    // payoff ficava travado em +10 contra perdas reais de -26.
    state.snap = snap({ priceUsd: entryPrice * (1 + cfg.exit.takeProfitPct / 100 + 0.02) });
    await engine.tick(T0 + 60);
    expect(broker.urgentSeen).toEqual([false]);

    const open = listOpenPositions(db, 'paper');
    if (cfg.exit.takeProfitSellPct >= 100) {
      expect(open).toHaveLength(0);
    } else {
      expect(open).toHaveLength(1);
      expect(open[0]!.tokensQty).toBeCloseTo(qtyBefore * (1 - cfg.exit.takeProfitSellPct / 100), 5);
      expect(open[0]!.tookProfit).toBe(true);
      // O que já saiu, saiu com lucro.
      expect(open[0]!.solReceived).toBeGreaterThan(0);
    }
  });

  it('dreno de liquidez sai com urgent=true', async () => {
    const state = { snap: snap() as PairSnapshot | null };
    const broker = new UrgentSpyBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), fakeSources(state), log);

    await engine.tick(T0);
    expect(listOpenPositions(db, 'paper')).toHaveLength(1);

    // Liquidez despenca abaixo de liquidityDrainPct da entrada -> saída urgente.
    state.snap = snap({ liquidityUsd: 10_000 });
    await engine.tick(T0 + 60);
    expect(listOpenPositions(db, 'paper')).toHaveLength(0);
    expect(broker.urgentSeen).toEqual([true]);
  });

  it('IA reprovando ("pular") bloqueia a compra e aparece no funil como gate "ia"', async () => {
    const state = { snap: snap() as PairSnapshot | null };
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
    const advisor = new FakeAdvisor({ decision: 'pular', confidence: 90, reason: 'topo do pump' });
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), fakeSources(state), log, advisor);

    await engine.tick(T0);
    expect(advisor.calls).toBe(1);
    expect(listOpenPositions(db, 'paper')).toHaveLength(0);
    expect(engine.lastTick!.gateTally['ia']).toBe(1);
    expect(await broker.balanceSol()).toBe(cfg.sizing.paperStartBalanceSol);
  });

  it('na curve, a IA recebe a concentração on-chain — a do RugCheck inclui o vault', async () => {
    const seen: AdvisorInput[] = [];
    const advisor: Advisor = {
      judge: async (input) => {
        seen.push(input);
        return { decision: 'pular', confidence: 99, reason: 'teste' };
      },
    };
    const sources = fakeSources({ snap: snap({ dexId: 'pumpfun', liquidityUsd: null }) });
    sources.rugcheck = async () => ({ ...cleanRugcheck, top10Pct: 100, holderCount: 0 });
    const chain = new FakeChain();
    chain.getTopHolders = async () => ({ top1Pct: 4, top10Pct: 22, holderCount: 41, source: 'onchain' });
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
    await new TraderEngine(cfg, db, broker, chain, sources, log, advisor).tick(T0);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ curve: true, top10Pct: 22, holderCount: 41 });
  });

  it('IA "pular" com confiança BAIXA não veta — a dúvida da IA não é certeza', async () => {
    // O veto era assimétrico: minConfidence filtrava só aprovações e qualquer
    // "pular" bloqueava. Medido em produção: 11 de 11 candidatos que passaram
    // em gates+risco morreram num "pular" de 66–78 — abaixo do minSkipConfidence.
    const state = { snap: snap() as PairSnapshot | null };
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
    const advisor = new FakeAdvisor({
      decision: 'pular',
      confidence: cfg.ai.minSkipConfidence - 1,
      reason: 'na dúvida',
    });
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), fakeSources(state), log, advisor);

    await engine.tick(T0);
    const open = listOpenPositions(db, 'paper');
    expect(open).toHaveLength(1);
    // O motivo fica gravado como dúvida, para o replay/history saberem depois.
    expect(open[0]!.entryReasons).toContain('IA em dúvida');
  });

  it('IA "comprar" com confiança abaixo do mínimo também bloqueia', async () => {
    const state = { snap: snap() as PairSnapshot | null };
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
    const advisor = new FakeAdvisor({
      decision: 'comprar',
      confidence: cfg.ai.minConfidence - 1,
      reason: 'sinal fraco',
    });
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), fakeSources(state), log, advisor);

    await engine.tick(T0);
    expect(listOpenPositions(db, 'paper')).toHaveLength(0);
  });

  it('IA aprovando compra — e o veredito fica gravado nos motivos da posição', async () => {
    const state = { snap: snap() as PairSnapshot | null };
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
    const advisor = new FakeAdvisor({ decision: 'comprar', confidence: 88, reason: 'momentum nascendo' });
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), fakeSources(state), log, advisor);

    await engine.tick(T0);
    const open = listOpenPositions(db, 'paper');
    expect(open).toHaveLength(1);
    expect(open[0]!.entryReasons).toContain('IA 88%: momentum nascendo');

    // As COMPRAS também entram em `decisions`: o replay compara o que foi
    // comprado com o que foi reprovado sob a mesma régua.
    const bought = listDecisions(db, 'paper', 0, 'comprado');
    expect(bought).toHaveLength(1);
    expect(bought[0]!.mint).toBe(MINT);
  });

  it('IA fora do ar (veredito null) é FAIL-OPEN: a compra segue pelos critérios quantitativos', async () => {
    const state = { snap: snap() as PairSnapshot | null };
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
    const advisor = new FakeAdvisor(null);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), fakeSources(state), log, advisor);

    await engine.tick(T0);
    expect(advisor.calls).toBe(1);
    expect(listOpenPositions(db, 'paper')).toHaveLength(1);
  });

  it('pausado pelo painel: gestão continua, novas entradas não acontecem', async () => {
    const state = { snap: snap() as PairSnapshot | null };
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), fakeSources(state), log);

    engine.setPaused(true);
    await engine.tick(T0);
    expect(listOpenPositions(db, 'paper')).toHaveLength(0);
    expect(engine.lastTick!.blocked).toContain('pausado');

    engine.setPaused(false);
    await engine.tick(T0 + 60);
    expect(listOpenPositions(db, 'paper')).toHaveLength(1);
  });

  it('marca executável manda nas saídas: tela mentindo -60% não vende; marca -20% vende', async () => {
    const state = { snap: snap() as PairSnapshot | null };
    const broker = new MarkSpyBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), fakeSources(state), log);

    // Tick 1: compra (sem marca ainda — markValueSol só roda na gestão).
    await engine.tick(T0);
    const pos = listOpenPositions(db, 'paper')[0]!;
    const solUsd = 200;
    // Marca 5% abaixo do preço de entrada: o custo real de entrar (impacto + taxas).
    const baselinePrice = pos.entryPriceUsd * 0.95;
    broker.markSol = (baselinePrice * pos.tokensQty) / solUsd;

    // Tick 2: o indexador MENTE -60% (cenário BALDCHUA real). Com marca
    // disponível, este tick só define o baseline — nada de stop loss.
    state.snap = snap({ priceUsd: pos.entryPriceUsd * 0.4 });
    await engine.tick(T0 + 15);
    const afterBaseline = listOpenPositions(db, 'paper');
    expect(afterBaseline).toHaveLength(1);
    expect(afterBaseline[0]!.entryMarkPriceUsd!).toBeCloseTo(baselinePrice, 10);
    // O pico RESETA para a marca: o pico antigo (preço de tela da entrada)
    // armaria o trailing num topo que nunca existiu em valor executável.
    expect(afterBaseline[0]!.peakPriceUsd).toBeCloseTo(baselinePrice, 10);

    // Tick 3: o token some do indexador, mas a marca segue estável -> HOLD,
    // sem acumular tick "stale" — a quote real é dado de preço de verdade.
    state.snap = null;
    await engine.tick(T0 + 30);
    const held = listOpenPositions(db, 'paper');
    expect(held).toHaveLength(1);
    expect(held[0]!.staleTicks).toBe(0);

    // Tick 4: a marca cai 20% do baseline -> stop loss real fecha, e o fill
    // sai pela marca (não é a perda total do caminho "sumiu do indexador").
    broker.markSol = (baselinePrice * 0.8 * pos.tokensQty) / solUsd;
    await engine.tick(T0 + 45);
    expect(listOpenPositions(db, 'paper')).toHaveLength(0);
    const closed = listClosedPositions(db, 'paper')[0]!;
    expect(closed.exitReason).toContain('stop loss');
    expect(closed.pnlSol!).toBeLessThan(0);
    expect(closed.solReceived).toBeGreaterThan(pos.solSpent * 0.5);
  });

  it('token que morre no chão após a compra sai por "morto" — sem esperar o tempo máximo', async () => {
    const state = { snap: snap() as PairSnapshot | null };
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), fakeSources(state), log);

    // Tick 1: compra com o mercado quente.
    await engine.tick(T0);
    expect(listOpenPositions(db, 'paper')).toHaveLength(1);
    const entryPrice = listOpenPositions(db, 'paper')[0]!.entryPriceUsd;

    // O mercado MORRE: preço congela perto da entrada (nunca stopa), volume e
    // txns de 5m zeram — o caso Hashbrown real ($23k de volume na 1ª hora,
    // depois zero absoluto).
    state.snap = snap({
      priceUsd: entryPrice * 0.99,
      vol5mUsd: 0,
      buys5m: 0,
      sells5m: 0,
    });

    // Dentro da carência pós-compra: ainda não conta como morto.
    await engine.tick(T0 + 60);
    expect(listOpenPositions(db, 'paper')).toHaveLength(1);
    expect(listOpenPositions(db, 'paper')[0]!.deadTicks).toBe(0);

    // Passada a carência, cada tick morto conta — e no limiar, vende tudo.
    const afterGrace = T0 + (cfg.exit.deadMinHoldMin + 1) * 60;
    for (let i = 0; i < cfg.exit.deadTicksToExit; i++) {
      await engine.tick(afterGrace + i * 15);
    }
    expect(listOpenPositions(db, 'paper')).toHaveLength(0);
    const closed = listClosedPositions(db, 'paper')[0]!;
    expect(closed.exitReason).toContain('morto');
    // Saiu pelo preço que ainda havia (-1% e slippage) — NÃO é a perda total
    // do caminho "sumiu do indexador".
    expect(closed.solReceived).toBeGreaterThan(closed.solSpent * 0.9);
  });

  it('volume 5m voltando zera a contagem de morto — mercado vivo não sai por faxina', async () => {
    const state = { snap: snap() as PairSnapshot | null };
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), fakeSources(state), log);

    await engine.tick(T0);
    const entryPrice = listOpenPositions(db, 'paper')[0]!.entryPriceUsd;
    const afterGrace = T0 + (cfg.exit.deadMinHoldMin + 1) * 60;

    // Alguns ticks mortos (abaixo do limiar)...
    state.snap = snap({ priceUsd: entryPrice, vol5mUsd: 0, buys5m: 0, sells5m: 0 });
    for (let i = 0; i < cfg.exit.deadTicksToExit - 1; i++) {
      await engine.tick(afterGrace + i * 15);
    }
    // ...o volume volta: contagem zera.
    state.snap = snap({ priceUsd: entryPrice, vol5mUsd: 5_000, buys5m: 30, sells5m: 10 });
    await engine.tick(afterGrace + 60);
    expect(listOpenPositions(db, 'paper')).toHaveLength(1);
    expect(listOpenPositions(db, 'paper')[0]!.deadTicks).toBe(0);
  });

  it('idade desconhecida no indexador: o nascimento visto no PumpPortal preenche e o gate decide', async () => {
    // Sem data no indexador E sem testemunho do PumpPortal -> idade_null reprova.
    const state = { snap: snap({ ageMin: null }) as PairSnapshot | null };
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), fakeSources(state), log);
    await engine.tick(T0);
    expect(listOpenPositions(db, 'paper')).toHaveLength(0);
    expect(engine.lastTick!.gateTally['idade_null']).toBe(1);

    // Com firstSeenTs de 10min atrás, a idade sintetizada passa no gate e compra.
    const sources = fakeSources(state);
    sources.trending = async () => [
      { mint: MINT, symbol: 'PUMP', sources: ['gt-trending'], firstSeenTs: (T0 - 600) * 1000 },
    ];
    const engine2 = new TraderEngine(cfg, db, broker, new FakeChain(), sources, log);
    await engine2.tick(T0 + 60 * 60); // fora do cooldown da 1ª avaliação
    expect(listOpenPositions(db, 'paper')).toHaveLength(1);
  });

  it('breaker diário enxerga o buraco ABERTO: posição afundando trava novas compras', async () => {
    const cfgLoss = structuredClone(cfg);
    cfgLoss.sizing.maxDailyLossSol = 0.1;
    const state = { snap: snap() as PairSnapshot | null };
    const broker = new MarkSpyBroker(db, cfgLoss.execution, cfgLoss.sizing);
    const engine = new TraderEngine(cfgLoss, db, broker, new FakeChain(), fakeSources(state), log);

    await engine.tick(T0);
    const pos = listOpenPositions(db, 'paper')[0]!;

    // Tick 2 define o baseline; tick 3 mede: marca vale 0.05 SOL numa posição
    // de ~0.25 -> buraco aberto de -0.2 <= -0.1 -> trava.
    broker.markSol = 0.05;
    await engine.tick(T0 + 15);
    await engine.tick(T0 + 30);
    expect(pos.solSpent).toBeGreaterThan(0.1);
    expect(engine.lastTick!.blocked).toContain('perda diária');
  });

  it('watchdog de posição presa: após 3 vendas falhadas, escala para tranche de 50% urgente', async () => {
    class StuckBroker extends PaperBroker {
      attempts: { portion: number; urgent: boolean }[] = [];
      override async sell(
        _mint: string,
        _tokensQty: number,
        portionPct: number,
        _snap: PairSnapshot,
        _solPriceUsd: number,
        urgent = false,
      ): Promise<never> {
        this.attempts.push({ portion: portionPct, urgent });
        throw new Error('rota congestionada');
      }
    }
    const state = { snap: snap() as PairSnapshot | null };
    const broker = new StuckBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), fakeSources(state), log);

    await engine.tick(T0);
    const pos = listOpenPositions(db, 'paper')[0]!;
    for (let i = 0; i < 4; i++) {
      await engine.sellPosition(pos, 100, snap(), 200, 'stop loss (teste)', T0 + 60 + i);
    }
    expect(broker.attempts.map((a) => a.portion)).toEqual([100, 100, 100, 50]);
    expect(broker.attempts[3]!.urgent).toBe(true);
  });

  it('posição presa: após escalar para tranche, NoBalanceError ainda reconcilia e fecha', async () => {
    // Regressão: o watchdog passava a tranche de 50% para handleSellFailure, e
    // a guarda "portionPct >= 100" nunca mais era verdadeira — a posição-zumbi
    // ficava aberta para sempre, ocupando slot e escondendo a perda.
    const state = { snap: snap() as PairSnapshot | null };
    const broker = new FailingSellBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), fakeSources(state), log);

    // Compra com um broker que vende normalmente...
    const buyer = new PaperBroker(db, cfg.execution, cfg.sizing);
    const buyEngine = new TraderEngine(cfg, db, buyer, new FakeChain(), fakeSources(state), log);
    await buyEngine.tick(T0);
    expect(listOpenPositions(db, 'paper')).toHaveLength(1);
    const entryPrice = listOpenPositions(db, 'paper')[0]!.entryPriceUsd;

    // ...e agora as vendas passam a falhar, com o preço no stop loss.
    state.snap = snap({ priceUsd: entryPrice * 0.5 });
    // 3 falhas comuns escalam o watchdog para tranche de 50%.
    for (let i = 1; i <= 3; i++) await engine.tick(T0 + i * 60);
    expect(listOpenPositions(db, 'paper')).toHaveLength(1);

    // A carteira é esvaziada por fora: a venda seguinte devolve NoBalanceError.
    broker.noBalanceAfter = broker.failures;
    await engine.tick(T0 + 240);

    // A reconciliação TEM que fechar mesmo com o watchdog em tranche de 50%.
    expect(listOpenPositions(db, 'paper')).toHaveLength(0);
    const closed = listClosedPositions(db, 'paper')[0]!;
    expect(closed.exitReason).toContain('reconciliado');
  });

  it('PnL não-realizado: venda parcial não vira buraco fantasma no circuit breaker', async () => {
    // Regressão: openUnrealizedSol comparava a marca do RESTANTE com o custo
    // TOTAL, ignorando o SOL já recebido — uma posição lucrativa parcialmente
    // vendida lia como buraco e desligava as compras do dia.
    const state = { snap: snap() as PairSnapshot | null };
    const broker = new MarkSpyBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), fakeSources(state), log);

    await engine.tick(T0);
    const pos = listOpenPositions(db, 'paper')[0]!;
    await engine.manualSell(MINT, 50); // realiza metade

    const after = listOpenPositions(db, 'paper')[0]!;
    expect(after.solReceived).toBeGreaterThan(0);

    // Marca do restante ≈ metade do custo. Com o solReceived somado, a posição
    // está perto do zero a zero; sem ele (o bug), leria ~-50% do custo total.
    broker.markSol = pos.solSpent / 2;
    await engine.tick(T0 + 30);
    expect(engine.unrealizedSol).toBeCloseTo(
      pos.solSpent / 2 + after.solReceived - pos.solSpent,
      6,
    );
    expect(engine.unrealizedSol).toBeGreaterThan(-pos.solSpent / 4);
  });

  it('perda fechada no tick não conta duas vezes no PnL não-realizado', async () => {
    // Regressão: a posição fechada durante o laço mantinha o não-realizado no
    // acumulador enquanto o realizado já entrava na estatística diária — a
    // trava diária disparava com metade do drawdown configurado.
    const state = { snap: snap() as PairSnapshot | null };
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), fakeSources(state), log);

    await engine.tick(T0);
    const entryPrice = listOpenPositions(db, 'paper')[0]!.entryPriceUsd;

    // Crash: a posição fecha por stop loss DENTRO deste tick.
    state.snap = snap({ priceUsd: entryPrice * 0.5 });
    await engine.tick(T0 + 60);
    expect(listOpenPositions(db, 'paper')).toHaveLength(0);
    // Nada aberto ⇒ não-realizado tem que ser exatamente zero.
    expect(engine.unrealizedSol).toBe(0);
  });

  it('token sem snapshot mas com marca NÃO é liquidado como "token morto"', async () => {
    // Regressão: o snapshot sintético fabrica vol5m/txns em zero, que
    // satisfaziam a condição de "morto" trivialmente — 45s depois a posição
    // era vendida com dado que nunca foi observado.
    const state = { snap: snap() as PairSnapshot | null };
    const broker = new MarkSpyBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), fakeSources(state), log);

    await engine.tick(T0);
    const pos = listOpenPositions(db, 'paper')[0]!;
    const solUsd = 200;
    // Marca saudável e ESTÁVEL: nada de stop, nada de take profit.
    broker.markSol = (pos.entryPriceUsd * pos.tokensQty) / solUsd;
    await engine.tick(T0 + 15); // baseline

    // O indexador some, mas a marca continua boa.
    state.snap = null;
    const afterGrace = T0 + (cfg.exit.deadMinHoldMin + 1) * 60;
    for (let i = 0; i < cfg.exit.deadTicksToExit + 2; i++) {
      await engine.tick(afterGrace + i * 15);
    }
    const aberta = listOpenPositions(db, 'paper');
    expect(aberta).toHaveLength(1);
    expect(aberta[0]!.deadTicks).toBe(0);
  });

  it('rejeição por RISCO aparece no funil do tick', async () => {
    const state = { snap: snap() as PairSnapshot | null };
    const sources = fakeSources(state);
    sources.rugcheck = async () => ({
      ...cleanRugcheck,
      dangerFlags: ['Freeze Authority still enabled'],
    });
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), sources, log);

    await engine.tick(T0);
    expect(listOpenPositions(db, 'paper')).toHaveLength(0);
    // Antes, a camada de risco inteira era invisível no funil.
    expect(engine.lastTick!.gateTally['risco']).toBe(1);
  });

  it('fechar por tempo máximo re-arma o cooldown — sem recompra no MESMO tick', async () => {
    const state = { snap: snap() as PairSnapshot | null };
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), fakeSources(state), log);

    await engine.tick(T0);
    expect(listOpenPositions(db, 'paper')).toHaveLength(1);

    // Muito depois do cooldown de análise (tokenCooldownMin) expirar: o tempo máximo vende.
    // O token continua trending e passando nos gates — sem o re-arme do cooldown
    // na SAÍDA, o scanForEntries do MESMO tick recompraria na sequência.
    const exitTick = T0 + (cfg.exit.maxHoldMin + 1) * 60;
    await engine.tick(exitTick);

    const closed = listClosedPositions(db, 'paper');
    expect(closed).toHaveLength(1);
    expect(closed[0]!.exitReason).toContain('tempo máximo');
    expect(listOpenPositions(db, 'paper')).toHaveLength(0);

    // E também não recompra no tick seguinte.
    await engine.tick(exitTick + 60);
    expect(listOpenPositions(db, 'paper')).toHaveLength(0);
  });

  it('venda manual parcial não desarma o take profit da posição', async () => {
    const state = { snap: snap() as PairSnapshot | null };
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), fakeSources(state), log);

    await engine.tick(T0);
    expect(listOpenPositions(db, 'paper')).toHaveLength(1);

    await engine.manualSell(MINT, 30);
    const after = listOpenPositions(db, 'paper');
    expect(after).toHaveLength(1);
    expect(after[0]!.tookProfit).toBe(false);
    expect(after[0]!.tokensQty).toBeLessThan(after[0]!.tokensBought);
  });

  it('sem preço do SOL (e sem fallback), o tick inteiro é pulado', async () => {
    const state = { snap: snap() as PairSnapshot | null };
    const sources = fakeSources(state);
    sources.solPriceUsd = async () => null;
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), sources, log);

    await engine.tick(T0);
    expect(listOpenPositions(db, 'paper')).toHaveLength(0);
  });
});

describe('vigia de preço (passagem rápida)', () => {
  const solUsd = 200;

  async function openPosition(state: { snap: PairSnapshot | null }, sources = fakeSources(state)) {
    const broker = new BatchMarkBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), sources, log);
    await engine.tick(T0);
    const pos = listOpenPositions(db, 'paper')[0]!;
    const setMark = (vsEntry: number) => {
      broker.markSol = (pos.entryPriceUsd * vsEntry * pos.tokensQty) / solUsd;
    };
    return { broker, engine, pos, setMark };
  }

  it('queda ANTES da primeira marca não rebaixa o baseline: o stop dispara na hora', async () => {
    const { engine, setMark } = await openPosition({ snap: snap() });
    // 25% abaixo já na primeira leitura. Antes, isso virava o baseline e o stop
    // só dispararia 12% abaixo DISSO.
    setMark(0.75);
    await Promise.all(await engine.watchPrices(T0 + 3));
    const closed = listClosedPositions(db, 'paper')[0]!;
    expect(closed.exitReason).toContain('stop loss');
    expect(closed.exitTs).toBe(T0 + 3);
  });

  it('pedágio normal de entrada não é stop; a queda depois dele é — sem consultar o indexador', async () => {
    let pairsCalls = 0;
    const state = { snap: snap() as PairSnapshot | null };
    const base = fakeSources(state);
    const { engine, setMark } = await openPosition(state, {
      ...base,
      pairs: (mints) => {
        pairsCalls++;
        return base.pairs(mints);
      },
    });
    const before = pairsCalls;
    setMark(0.97);
    await Promise.all(await engine.watchPrices(T0 + 3));
    expect(listOpenPositions(db, 'paper')).toHaveLength(1);
    setMark(0.97 * 0.87);
    await Promise.all(await engine.watchPrices(T0 + 6));
    expect(listOpenPositions(db, 'paper')).toHaveLength(0);
    expect(pairsCalls).toBe(before);
  });

  it('leitura que falha não vende nem conta como falta de dado', async () => {
    const { engine, broker } = await openPosition({ snap: snap() });
    broker.markSol = null;
    for (let i = 1; i <= 10; i++) await Promise.all(await engine.watchPrices(T0 + i * 3));
    const open = listOpenPositions(db, 'paper');
    expect(open).toHaveLength(1);
    expect(open[0]!.staleTicks).toBe(0);
  });

  it('venda em andamento não é repetida pela passagem seguinte nem pelo painel', async () => {
    const { engine, broker, setMark } = await openPosition({ snap: snap() });
    setMark(0.97);
    await engine.watchPrices(T0 + 3);
    let release = (): void => {};
    broker.gate = new Promise((resolve) => (release = resolve));
    setMark(0.6);
    const first = await engine.watchPrices(T0 + 6);
    expect(first).toHaveLength(1);
    expect(await engine.watchPrices(T0 + 9)).toHaveLength(0);
    await expect(engine.manualSell(MINT, 100)).rejects.toThrow(/andamento/);
    release();
    await Promise.all(first);
    expect(broker.sells).toBe(1);
    expect(listClosedPositions(db, 'paper')).toHaveLength(1);
  });

  it('com a busca de tokens travada, o laço de saída ainda fecha a posição', async () => {
    const state = { snap: snap() as PairSnapshot | null };
    const fast = { ...cfg, exit: { ...cfg.exit, pollSec: 1 }, loop: { ...cfg.loop, tickSec: 5 } };
    const broker = new BatchMarkBroker(db, fast.execution, fast.sizing);
    const sources = fakeSources(state);
    const engine = new TraderEngine(fast, db, broker, new FakeChain(), sources, log);
    await engine.tick();
    const pos = listOpenPositions(db, 'paper')[0]!;
    broker.markSol = (pos.entryPriceUsd * 0.5 * pos.tokensQty) / solUsd;

    let unblock = (): void => {};
    const stuck = new Promise<Candidate[]>((resolve) => (unblock = () => resolve([])));
    sources.trending = () => stuck;
    const running = engine.runLoop();
    await expect.poll(() => listOpenPositions(db, 'paper').length, { timeout: 4_000 }).toBe(0);
    engine.stop();
    unblock();
    await running;
  });
});

describe('preço on-chain na entrada', () => {
  it('gate decide pelo preço real: indexador atrasado escondendo um dump não compra', async () => {
    const state = { snap: snap() as PairSnapshot | null };
    const sources: Sources = {
      ...fakeSources(state),
      // Metade do priceNative do snapshot: o +4% de 5m do indexador é -48% real.
      spotPrices: async () => new Map([[MINT, 0.0000025]]),
    };
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), sources, log);
    await engine.tick(T0);
    expect(listOpenPositions(db, 'paper')).toHaveLength(0);
    expect(engine.lastTick!.gateTally).toEqual({ queda_5m: 1 });
  });

  it('preço que dispara durante a análise cancela a compra e fica registrado', async () => {
    const state = { snap: snap() as PairSnapshot | null };
    let reads = 0;
    const sources: Sources = {
      ...fakeSources(state),
      spotPrices: async () => new Map([[MINT, reads++ === 0 ? 0.000005 : 0.000006]]),
    };
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), sources, log);
    await engine.tick(T0);
    expect(listOpenPositions(db, 'paper')).toHaveLength(0);
    const [decision] = listDecisions(db, 'paper', T0 - 1);
    expect(decision!.stage).toBe('preco');
    expect(decision!.outcome).toContain('20.0%');
  });

  it('leitura on-chain fora do ar não para o bot: vale o preço do indexador', async () => {
    const sources: Sources = {
      ...fakeSources({ snap: snap() }),
      spotPrices: async () => {
        throw new Error('429');
      },
    };
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing);
    const engine = new TraderEngine(cfg, db, broker, new FakeChain(), sources, log);
    await engine.tick(T0);
    expect(listOpenPositions(db, 'paper')).toHaveLength(1);
  });
});

describe('cachedSource', () => {
  it('serve do cache dentro do TTL e revalida depois', async () => {
    let clock = 0;
    let calls = 0;
    const source = cachedSource(
      async () => {
        calls++;
        return [calls];
      },
      60_000,
      () => clock,
    );

    expect(await source()).toEqual([1]);
    clock = 15_000;
    expect(await source()).toEqual([1]); // dentro do TTL: não chama de novo
    clock = 45_000;
    expect(await source()).toEqual([1]);
    expect(calls).toBe(1);

    clock = 61_000;
    expect(await source()).toEqual([2]); // TTL vencido: revalida
    expect(calls).toBe(2);
  });

  it('em falha, serve o resultado anterior (até 5×TTL) em vez de derrubar a descoberta', async () => {
    let clock = 0;
    let fail = false;
    const source = cachedSource(
      async () => {
        if (fail) throw new Error('429');
        return ['ok'];
      },
      60_000,
      () => clock,
    );

    expect(await source()).toEqual(['ok']);
    fail = true;
    clock = 61_000;
    expect(await source()).toEqual(['ok']); // stale é melhor que nada
    clock = 400_000; // além de 5×TTL: o erro passa a propagar
    await expect(source()).rejects.toThrow('429');
  });

  it('ttl 0 desliga o cache', async () => {
    let calls = 0;
    const source = cachedSource(
      async () => {
        calls++;
        return [calls];
      },
      0,
      () => 0,
    );
    await source();
    await source();
    expect(calls).toBe(2);
  });
});
