import type { JupiterClient } from '../chains/solana/jupiter.js';
import { ANALYSIS_FALLBACK_RPC, createRpc } from '../chains/solana/rpc.js';
import { fetchNativePriceUsd } from '../datasources/dexscreener.js';
import type { Logger } from '../log.js';
import { readCreator } from './creator.js';
import { Lab, type ClosedTrade } from './engine.js';
import { WSOL } from './events.js';
import { readBigBuys, readBigSells, readCandles, readMigratedMints, readMigrations, readTokens } from './history.js';
import { OperatedWatch, RULES_SINCE, type OperatedRule } from './operated.js';
import { startLabPage } from './page.js';
import { strategyStats, type StrategyStats } from './report.js';
import { readSocial } from '../datasources/social.js';
import type { Strategy, StrategyInfo } from './strategies.js';
import { LabStore } from './store.js';
import { PumpStream } from './stream.js';
import { FORGET_SEC, WalletBook } from './wallets.js';

export interface LabRow {
  strategy: StrategyInfo;
  stats: StrategyStats;
}

export interface LabReport {
  hours: number;
  rows: LabRow[];
}

/** Resultado por estratégia, da melhor para a pior. */
export function buildReport(store: LabStore, strategies: readonly StrategyInfo[]): LabReport {
  const rows = strategies.map((strategy) => ({
    strategy,
    stats: strategyStats(store.outcomes(strategy.id, strategy.rev), strategies.length),
  }));
  return { hours: store.observedHours(), rows };
}

const HEARTBEAT_MS = 60_000;

export interface LabOptions {
  store: LabStore;
  strategies: readonly Strategy[];
  /** Regras de muitas horas, para tokens operados por robô. */
  rules: readonly OperatedRule[];
  wsUrl: string;
  rpcUrls: string[];
  /** Só para cotação. */
  jupiter: Pick<JupiterClient, 'quote'>;
  port: number;
  log: Logger;
}

const LAMPORTS = 1e9;
/** Todo token do pump.fun tem 6 casas. */
const TOKEN_UNITS = 1e6;
const SLIPPAGE_BPS = 100;
const ROBOTS_KEY = 'robos';

/** Liga o laboratório e só volta quando `signal` for acionado. Nunca envia ordem. */
export async function runLab(opts: LabOptions, signal: AbortSignal): Promise<void> {
  const { store, strategies, rules, jupiter, log } = opts;
  let solUsd: number | null = null;
  const refreshPrice = async (): Promise<void> => {
    const price = await fetchNativePriceUsd('solana').catch(() => null);
    if (price !== null && price > 0) solUsd = price;
  };
  await refreshPrice();

  const onClose = (trade: ClosedTrade<object>): void => {
    store.save(trade);
    log.info(
      { estrategia: trade.strategy, token: trade.symbol, saida: trade.reason, pct: Number(trade.pnlPct.toFixed(1)) },
      'Trade virtual fechado',
    );
  };
  const lab = new Lab({
    strategies,
    solUsd: () => solUsd,
    readSocial: (uri, ts) => readSocial(uri, ts),
    readCreator: (creator, mint, ts) => readCreator(creator, mint, ts),
    wallets: new WalletBook(store.wallets()),
    onClose,
    log,
  });
  // O nó de reserva responde rápido, mas só guarda o último dia: o que é mais velho vem do seu RPC.
  // A lista vem sempre dele, porque na reserva ela acabaria cedo sem avisar.
  const full = createRpc(opts.rpcUrls, { timeoutMs: 20_000 });
  const recent = createRpc([ANALYSIS_FALLBACK_RPC, ...opts.rpcUrls], { timeoutMs: 10_000 });
  const robots = new OperatedWatch({
    rules,
    since: RULES_SINCE,
    state: store.readState(ROBOTS_KEY),
    save: (state) => store.writeState(ROBOTS_KEY, state),
    history: {
      migrations: (range) => readMigrations(full, range),
      mints: async (signature) =>
        (await readMigratedMints(recent, signature)) ?? (await readMigratedMints(full, signature)),
      tokens: readTokens,
      candles: readCandles,
      bigBuys: readBigBuys,
      bigSells: readBigSells,
    },
    quotes: {
      buy: async (mint, sol) =>
        Number((await jupiter.quote(WSOL, mint, BigInt(Math.round(sol * LAMPORTS)), SLIPPAGE_BPS)).outAmount) / TOKEN_UNITS,
      sell: async (mint, tokens) =>
        Number((await jupiter.quote(mint, WSOL, BigInt(Math.floor(tokens * TOKEN_UNITS)), SLIPPAGE_BPS)).outAmount) / LAMPORTS,
    },
    solUsd: () => solUsd,
    onClose,
    now: () => Date.now() / 1000,
    log,
  });
  const stream = new PumpStream(opts.wsUrl, (event, ts, slot) => lab.onEvent(event, ts, slot), log);
  const started = Date.now() / 1000;
  const session = store.startSession(started);

  const page = await startLabPage(opts.port, {
    report: () => buildReport(store, [...strategies, ...rules]),
    recent: () => store.recent(30, strategies.map((s) => s.id)),
    robots: () => ({ tracked: robots.rows(), closed: store.recent(15, rules.map((r) => r.id)) }),
    status: () => ({
      watching: lab.watching,
      open: lab.openCount,
      wallets: lab.wallets.size,
      transactions: stream.transactions,
      lostPct: Number(stream.lostPct.toFixed(2)),
      ...lab.counts,
    }),
  }).catch((err: Error) => {
    log.warn({ err: err.message }, 'Página do laboratório não subiu — os testes seguem sem ela');
    return null;
  });
  if (page) log.info(`Laboratório em http://localhost:${opts.port}`);

  const persist = (): void => {
    const now = Date.now() / 1000;
    store.touchSession(session, now, ((now - started) * stream.lostPct) / 100);
    store.saveWallets(lab.wallets.takeChanged(), now - FORGET_SEC);
  };
  stream.start();
  void robots.run(signal);
  // O relógio anda mesmo sem trades: é o que fecha posição em token parado.
  const clock = setInterval(() => lab.advance(Date.now() / 1000), 250);
  const price = setInterval(() => void refreshPrice(), 60_000);
  const heartbeat = setInterval(() => {
    persist();
    log.info(
      {
        tokens: lab.counts.tokens,
        acompanhando: lab.watching,
        graduados: lab.counts.graduated,
        posicoes: lab.openCount,
        carteirasAvaliadas: lab.wallets.size,
        redesLidas: lab.counts.social,
        redesFalhas: lab.counts.socialFailed,
        criadorFalhas: lab.counts.creatorFailed,
        fitaPerdidaPct: Number(stream.lostPct.toFixed(2)),
        recebidoMB: Math.round(stream.bytes / 1e6),
        robosSeguidos: robots.rows().length,
        graduacoesNaFila: robots.pending,
        robosFalhas: robots.failures,
      },
      'Laboratório rodando',
    );
  }, HEARTBEAT_MS);

  await new Promise<void>((done) => {
    if (signal.aborted) done();
    else signal.addEventListener('abort', () => done(), { once: true });
  });
  for (const timer of [clock, price, heartbeat]) clearInterval(timer);
  stream.stop();
  page?.close();
  page?.closeAllConnections();
  persist();
}
