import { fetchNativePriceUsd } from '../datasources/dexscreener.js';
import type { Logger } from '../log.js';
import { readCreator } from './creator.js';
import { Lab } from './engine.js';
import { startLabPage } from './page.js';
import { strategyStats, type StrategyStats } from './report.js';
import { readSocial } from '../datasources/social.js';
import type { Strategy } from './strategies.js';
import { LabStore } from './store.js';
import { PumpStream } from './stream.js';
import { FORGET_SEC, WalletBook } from './wallets.js';

export interface LabRow {
  strategy: Strategy;
  stats: StrategyStats;
}

export interface LabReport {
  hours: number;
  rows: LabRow[];
}

/** Resultado por estratégia, da melhor para a pior. */
export function buildReport(store: LabStore, strategies: readonly Strategy[]): LabReport {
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
  wsUrl: string;
  port: number;
  log: Logger;
}

/** Liga o laboratório e só volta quando `signal` for acionado. Nunca envia ordem. */
export async function runLab(opts: LabOptions, signal: AbortSignal): Promise<void> {
  const { store, strategies, log } = opts;
  let solUsd: number | null = null;
  const refreshPrice = async (): Promise<void> => {
    const price = await fetchNativePriceUsd('solana').catch(() => null);
    if (price !== null && price > 0) solUsd = price;
  };
  await refreshPrice();

  const lab = new Lab({
    strategies,
    solUsd: () => solUsd,
    readSocial: (uri, ts) => readSocial(uri, ts),
    readCreator: (creator, mint, ts) => readCreator(creator, mint, ts),
    wallets: new WalletBook(store.wallets()),
    onClose: (trade) => {
      store.save(trade);
      log.info(
        { estrategia: trade.strategy, token: trade.symbol, saida: trade.reason, pct: Number(trade.pnlPct.toFixed(1)) },
        'Trade virtual fechado',
      );
    },
    log,
  });
  const stream = new PumpStream(opts.wsUrl, (event, ts, slot) => lab.onEvent(event, ts, slot), log);
  const started = Date.now() / 1000;
  const session = store.startSession(started);

  const page = await startLabPage(opts.port, {
    report: () => buildReport(store, strategies),
    recent: () => store.recent(30),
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
