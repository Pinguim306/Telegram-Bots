import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from '../log.js';
import { BASE_SIZE_SOL, type ClosedTrade } from './engine.js';
import { TRADES_PER_READ, type BigTrade, type Candle, type GraduatedToken, type Migration, type MigrationPage } from './history.js';
import type { StrategyInfo } from './strategies.js';
import { buyTokens, NETWORK_FEE_SOL, sellSol, type Reserves } from './virtual.js';

/**
 * Tokens operados por robô: um dono só segura quase toda a oferta, sobe o preço
 * aos poucos para atrair comprador e derruba tudo em segundos. São golpes. As
 * regras daqui medem, em paper, se daria para sair antes.
 *
 * Não usa a fita: as posições duram horas e tudo é lido de fontes que também
 * respondem pelo passado. O que venceu com o computador desligado é fechado
 * depois, pelo preço que o gráfico tinha naquela hora.
 */

export interface OperatedRule extends StrategyInfo {
  /** Reconhece o tipo de robô pelos primeiros minutos de graduado. */
  matches(token: GraduatedToken, candles: readonly Candle[]): boolean;
  /** Compra com estes minutos de graduado, se o preço não tiver desabado… */
  entryMin: number;
  /** …e vende, no máximo, com estes. */
  exitMin: number;
  /** Compra deste tamanho (SOL) por qualquer carteira: não entra, ou sai na hora. */
  alarmSol?: number;
}

/**
 * As regras foram escritas com os dados até aqui. Token graduado antes já foi
 * visto: contaria como acerto sem ser teste.
 */
export const RULES_SINCE = Date.parse('2026-12-26T16:50:00Z') / 1000;

/** Minutos completos desde a graduação. A vela que contém a graduação é o minuto 0. */
const minuteOf = (t: GraduatedToken, ts: number): number => Math.floor((ts - t.graduatedTs) / 60) + 1;
const volume = (t: GraduatedToken, candles: readonly Candle[], from: number, to: number): number =>
  candles.reduce((sum, c) => (minuteOf(t, c.ts) >= from && minuteOf(t, c.ts) <= to ? sum + c.volSol : sum), 0);
const priceAt = (t: GraduatedToken, candles: readonly Candle[], minute: number): number =>
  candles.findLast((c) => minuteOf(t, c.ts) <= minute)?.close ?? NaN;
const between = (x: number, low: number, high: number): boolean => x > low && x < high;
const SUPPLY = 1_000_000_000;

export const OPERATED_RULES: readonly OperatedRule[] = [
  {
    id: 'robo-1',
    rev: 1,
    name: 'Robô tipo 1: imita projeto real',
    why: 'Golpe que sobe cerca de 10% por hora e é derrubado em até 12h. Compra com 3h de graduado, se ninguém comprou 1,5 SOL de uma vez; vende na primeira compra desse tamanho ou com 10h.',
    /** O robô repete os mesmos volumes, quase iguais, logo depois de graduar. */
    matches(t, candles) {
      const first = minuteOf(t, candles[0]!.ts);
      const start = first > 0 ? 1 : 0;
      const opening = volume(t, candles, start, start);
      return (
        first >= 0 &&
        (between(opening, 18, 32) || between(opening, 102, 116)) &&
        between(volume(t, candles, start + 1, start + 1), 3, 8) &&
        between(volume(t, candles, 2, 5), 9, 19) &&
        Math.abs(priceAt(t, candles, 4) / priceAt(t, candles, 1) - 1.01) < 0.035
      );
    },
    entryMin: 180,
    exitMin: 600,
    alarmSol: 1.5,
  },
  {
    id: 'robo-2',
    rev: 1,
    name: 'Robô tipo 2: sobe 1% por hora',
    why: 'Golpe que fica parado 8h e depois sobe devagar. Compra com 8h de graduado e vende com 16h, sem stop: a derrubada leva segundos.',
    /** Nasce com milhares de SOL de volume, valendo milhões, e sem nenhum link do X. */
    matches: (t, candles) =>
      minuteOf(t, candles[0]!.ts) >= -1 &&
      volume(t, candles, 0, 2) >= 900 &&
      !t.hasX &&
      priceAt(t, candles, 5) * SUPPLY >= 50_000,
    entryMin: 480,
    exitMin: 960,
  },
];

export interface OperatedToken {
  mint: string;
  symbol: string;
  rule: string;
  graduatedTs: number;
  /** null = esperando a hora de comprar. */
  entry: { ts: number; tokens: number; live: boolean } | null;
}

/** Linha da página. */
export interface RobotRow {
  symbol: string;
  name: string;
  graduatedTs: number;
  entryTs: number | null;
  /** Hora da compra, para quem espera; hora limite da venda, para quem comprou. */
  nextTs: number;
}

/** Tudo que precisa sobreviver a um reinício. */
export interface OperatedState {
  /** Migração mais nova já listada. */
  cursor: string | null;
  /** Listagem pela metade: falta de `older` para trás. */
  scan: { newest: string; older: string } | null;
  /** Migrações que ainda não olhamos; `at` = quando olhar. */
  pending: (Migration & { at: number; tries: number })[];
  /** Últimos tokens já olhados: cada graduação aparece em até 5 transações seguidas. */
  seen: string[];
  tokens: OperatedToken[];
}

export interface OperatedFeatures {
  graduatedTs: number;
  /** true = preço de cotação na hora; false = preço do gráfico, lido depois. */
  entryLive: boolean;
  exitLive: boolean;
  alarmTs: number | null;
}

export interface OperatedDeps {
  rules: readonly OperatedRule[];
  /** Token graduado antes disto não conta. */
  since: number;
  /** Estado salvo, ou null na primeira vez. */
  state: OperatedState | null;
  save(state: OperatedState): void;
  history: {
    migrations(range: { before: string | null; until: string | null; since: number }): Promise<MigrationPage>;
    mints(signature: string): Promise<string[] | null>;
    tokens(mints: readonly string[]): Promise<GraduatedToken[]>;
    candles(mint: string, fromTs: number, toTs: number): Promise<Candle[]>;
    bigBuys(mint: string, minUsd: number): Promise<BigTrade[]>;
    bigSells(mint: string, minUsd: number): Promise<BigTrade[]>;
  };
  /** Cotação de verdade, já com taxa do pool e impacto. Nunca vira ordem. */
  quotes: {
    buy(mint: string, sol: number): Promise<number>;
    sell(mint: string, tokens: number): Promise<number>;
  };
  solUsd(): number | null;
  onClose(trade: ClosedTrade<OperatedFeatures>): void;
  now(): number;
  log: Logger;
}

const TICK_MS = 20_000;
const LIST_EVERY_SEC = 180;
const LOOKBACK_SEC = 14 * 86_400;
/** Espera para o gráfico dos primeiros minutos estar completo. */
const SETTLE_SEC = 600;
/** Migrações por volta. Os tokens de todas são buscados numa chamada só. */
const BATCH = 20;
const MAX_TRIES = 10;
const SEEN = 300;
/** Os dois robôs lançam e graduam na mesma hora: quem demorou não precisa de gráfico. */
const MAX_CURVE_SEC = 120;
/** Compra grande nos 10 primeiros minutos é o próprio robô montando o token. */
const ALARM_FROM_SEC = 600;
/** Atrasou mais que isto: o preço de agora já não é o da regra. */
const LIVE_SEC = 180;
const SELL_MIN_USD = 80;

/** Toda pool do PumpSwap nasce com 85 SOL × 206,9M de tokens, e o produto se mantém. */
const POOL_K = 85 * 206_900_000;
const poolAt = (price: number): Reserves => {
  const vSol = Math.sqrt(POOL_K * price);
  return { vSol, vTok: vSol / price };
};

/** Taxa por lado do PumpSwap (%), até cada market cap em SOL. */
const FEE_TIERS: readonly (readonly [number, number])[] = [
  [420, 1.25], [1_470, 1.2], [2_460, 1.15], [3_440, 1.1], [4_420, 1.05], [9_820, 1], [14_740, 0.95], [19_650, 0.9],
  [24_560, 0.85], [29_470, 0.8], [34_380, 0.75], [39_300, 0.7], [44_210, 0.65], [49_120, 0.6], [54_030, 0.55],
  [58_940, 0.525], [63_860, 0.5], [68_770, 0.475], [73_681, 0.45], [78_590, 0.425], [83_500, 0.4], [88_400, 0.375],
  [93_330, 0.35], [98_240, 0.325],
];
const feeAt = (price: number): number => (FEE_TIERS.find(([cap]) => price * SUPPLY < cap)?.[1] ?? 0.3) / 100;

/**
 * O gráfico às vezes leva minutos para mostrar uma derrubada, e a posição
 * pareceria vendida no topo. As vendas que derrubaram mostram a hora e o preço certos.
 */
export function withCrash(candles: readonly Candle[], sells: readonly BigTrade[]): Candle[] {
  let peak = 0;
  let next = 0;
  for (const [i, sell] of sells.entries()) {
    for (; next < candles.length && candles[next]!.ts + 60 <= sell.ts; next++) peak = Math.max(peak, candles[next]!.close);
    const before = candles[next - 1]?.close;
    if (before === undefined || before <= peak / 2 || sell.price >= before / 2) continue;
    // O preço médio de uma venda fica entre o de antes e o de depois (média geométrica).
    // A derrubada pode vir em várias vendas seguidas: vale o fundo delas.
    const close = Math.min(sell.price ** 2 / before, ...sells.slice(i).map((s) => s.price));
    const ts = sell.ts - 60;
    return [...candles.filter((c) => c.ts < ts), { ts, close, volSol: sell.sol }];
  }
  return [...candles];
}

export class OperatedWatch {
  private readonly state: OperatedState;
  private listedAt = -Infinity;
  failures = 0;

  constructor(private readonly deps: OperatedDeps) {
    this.state = deps.state ?? { cursor: null, scan: null, pending: [], seen: [], tokens: [] };
  }

  /** Quem está sendo seguido, na ordem do que acontece primeiro. */
  rows(): RobotRow[] {
    return this.state.tokens
      .flatMap((t) => {
        const rule = this.ruleOf(t);
        if (!rule) return [];
        const { symbol, graduatedTs, entry } = t;
        const nextTs = graduatedTs + (entry ? rule.exitMin : rule.entryMin + 1) * 60;
        return [{ symbol, name: rule.name, graduatedTs, entryTs: entry?.ts ?? null, nextTs }];
      })
      .sort((a, b) => a.nextTs - b.nextTs);
  }
  get pending(): number {
    return this.state.pending.length;
  }
  private ruleOf(token: OperatedToken): OperatedRule | undefined {
    return this.deps.rules.find((r) => r.id === token.rule);
  }

  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const backlog = await this.tick();
      if (!backlog) await sleep(TICK_MS, undefined, { signal }).catch(() => {});
    }
  }

  /** Uma volta completa. Devolve true se avançou e ainda há fila para ler já. */
  async tick(): Promise<boolean> {
    const { state } = this;
    const listed = await this.attempt(() => this.discover());
    const now = this.deps.now();
    const due = state.pending.filter((m) => m.at <= now).sort((a, b) => b.ts - a.ts);
    const batch = due.slice(0, BATCH);
    const done = new Set<Migration>();
    await this.attempt(() => this.classify(batch, done));
    for (const m of batch) {
      if (done.has(m) || ++m.tries >= MAX_TRIES) state.pending.splice(state.pending.indexOf(m), 1);
      else m.at = now + 60 * 2 ** m.tries;
    }
    for (const token of [...state.tokens]) await this.attempt(() => this.follow(token));
    this.deps.save(state);
    return (done.size > 0 && due.length > BATCH) || (listed && state.scan !== null);
  }

  /** Fonte fora do ar não derruba o laboratório: a próxima volta tenta de novo. */
  private async attempt(step: () => Promise<boolean>): Promise<boolean> {
    try {
      return await step();
    } catch (err) {
      this.failures++;
      this.deps.log.debug({ err: (err as Error).message }, 'Leitura dos tokens de robô falhou');
      return false;
    }
  }

  /** Lista graduações novas, uma página por volta: a primeira vez pode ter vários dias. */
  private async discover(): Promise<boolean> {
    const { state } = this;
    const now = this.deps.now();
    if (!state.scan && now - this.listedAt < LIST_EVERY_SEC) return true;
    const since = Math.max(this.deps.since, now - LOOKBACK_SEC);
    const page = await this.deps.history.migrations({ before: state.scan?.older ?? null, until: state.cursor, since });
    state.pending.push(...page.found.map((m) => ({ ...m, at: m.ts + SETTLE_SEC, tries: 0 })));
    const newest = state.scan?.newest ?? page.newest;
    if (newest && page.older) {
      state.scan = { newest, older: page.older };
    } else {
      state.scan = null;
      state.cursor = newest ?? state.cursor;
      this.listedAt = now;
    }
    return true;
  }

  /** Marca em `done` as migrações resolvidas. As outras ficam para depois: ainda não dá para saber. */
  private async classify(batch: readonly Migration[], done: Set<Migration>): Promise<boolean> {
    const { state } = this;
    const fresh = new Map<Migration, string[]>();
    for (const m of batch) {
      await this.attempt(async () => {
        const mints = await this.deps.history.mints(m.signature);
        if (mints === null) return false;
        const unseen = mints.filter((mint) => !state.seen.includes(mint));
        if (unseen.length === 0) done.add(m);
        else fresh.set(m, unseen);
        return true;
      });
    }
    if (fresh.size === 0) return true;
    const tokens = await this.deps.history.tokens([...new Set([...fresh.values()].flat())]);
    for (const [m, mints] of fresh) {
      const graduated = tokens.filter((t) => mints.includes(t.mint));
      await this.attempt(async () => {
        for (const token of graduated) await this.recognize(token);
        if (graduated.length > 0) done.add(m);
        return true;
      });
    }
    return true;
  }

  private async recognize(token: GraduatedToken): Promise<void> {
    const { history, rules, since } = this.deps;
    const { state } = this;
    const { mint, symbol, createdTs, graduatedTs } = token;
    if (state.seen.includes(mint) || state.tokens.some((t) => t.mint === mint)) return;
    if (graduatedTs - createdTs <= MAX_CURVE_SEC && graduatedTs >= since) {
      const candles = await history.candles(mint, graduatedTs - 2 * MAX_CURVE_SEC, graduatedTs + 420);
      const rule = candles.length > 0 ? rules.find((r) => r.matches(token, candles)) : undefined;
      if (rule) {
        state.tokens.push({ mint, symbol, rule: rule.id, graduatedTs, entry: null });
        this.deps.log.info({ token: symbol, regra: rule.name }, 'Token de robô encontrado');
      }
    }
    state.seen = [...state.seen.slice(1 - SEEN), mint];
  }

  private async follow(token: OperatedToken): Promise<boolean> {
    const rule = this.ruleOf(token);
    if (!rule) return this.forget(token);
    return token.entry ? this.leave(token, token.entry, rule) : this.enter(token, rule);
  }

  private async enter(token: OperatedToken, rule: OperatedRule): Promise<boolean> {
    const { mint, graduatedTs } = token;
    const now = this.deps.now();
    // Decide no minuto combinado e compra no seguinte, como na análise.
    const at = graduatedTs + (rule.entryMin + 1) * 60;
    if (now < at) return true;
    const live = now - at <= LIVE_SEC;
    const ts = live ? now : at;
    if ((await this.alarm(mint, rule, graduatedTs + ALARM_FROM_SEC, ts)) !== null) return this.forget(token);
    const chart = await this.chart(token, ts, live);
    const peak = Math.max(...chart.map((c) => c.close));
    const chartPrice = chart.at(-1)?.close ?? 0;
    const tokens = live
      ? await this.deps.quotes.buy(mint, BASE_SIZE_SOL - NETWORK_FEE_SOL)
      : buyTokens(poolAt(chartPrice), BASE_SIZE_SOL, feeAt(chartPrice));
    const price = live ? BASE_SIZE_SOL / tokens : chartPrice;
    if (!(price > peak / 2)) return this.forget(token);
    token.entry = { ts, tokens, live };
    return true;
  }

  private async leave(
    token: OperatedToken,
    entry: NonNullable<OperatedToken['entry']>,
    rule: OperatedRule,
  ): Promise<boolean> {
    const { mint, symbol, graduatedTs } = token;
    const now = this.deps.now();
    const limit = graduatedTs + rule.exitMin * 60;
    const alarm = await this.alarm(mint, rule, entry.ts, Math.min(now, limit));
    if (alarm === null && now < limit) return true;
    // Vende no minuto seguinte ao da compra grande.
    const at = alarm === null ? limit : Math.min(limit, graduatedTs + (Math.floor((alarm - graduatedTs) / 60) + 1) * 60);
    const live = now - at <= LIVE_SEC;
    let received: number;
    if (live) {
      received = Math.max(0, (await this.deps.quotes.sell(mint, entry.tokens)) - NETWORK_FEE_SOL);
    } else {
      const price = (await this.chart(token, at, false)).at(-1)?.close;
      if (price === undefined) return false;
      received = sellSol(poolAt(price), entry.tokens, feeAt(price));
    }
    const pnlSol = received - BASE_SIZE_SOL;
    this.deps.onClose({
      strategy: rule.id,
      rev: rule.rev,
      mint,
      symbol,
      entryTs: entry.ts,
      exitTs: live ? now : at,
      sizeSol: BASE_SIZE_SOL,
      pnlSol,
      pnlPct: (pnlSol / BASE_SIZE_SOL) * 100,
      reason: (alarm === null ? 'tempo' : 'compra grande') + (live ? '' : ' (gráfico)'),
      features: { graduatedTs, entryLive: entry.live, exitLive: live, alarmTs: alarm },
    });
    return this.forget(token);
  }

  /** Hora da primeira compra grande depois de `from` e até `to`, ou null. */
  private async alarm(mint: string, { alarmSol }: OperatedRule, from: number, to: number): Promise<number | null> {
    if (alarmSol === undefined) return null;
    const solUsd = this.deps.solUsd();
    if (solUsd === null) throw new Error('sem preço do SOL');
    // Folga de 20%: o filtro do Jupiter é em dólar, e o SOL pode ter mudado de preço.
    const buys = await this.deps.history.bigBuys(mint, alarmSol * solUsd * 0.8);
    const hit = buys.find((b) => b.ts > from && b.ts <= to && b.sol >= alarmSol);
    if (hit) return hit.ts;
    // Lista cheia esconde o que veio depois dela: na dúvida, vale como alarme.
    const last = buys.at(-1);
    return last && buys.length >= TRADES_PER_READ && last.ts <= to ? Math.max(from, last.ts) : null;
  }

  /** Preço desde a graduação até `to`. */
  private async chart(token: OperatedToken, to: number, live: boolean): Promise<Candle[]> {
    const { history } = this.deps;
    const candles = (await history.candles(token.mint, token.graduatedTs, to)).filter(
      (c) => c.ts + 60 > token.graduatedTs && c.ts < to,
    );
    if (live) return candles;
    return withCrash(candles, await history.bigSells(token.mint, SELL_MIN_USD)).filter((c) => c.ts < to);
  }

  private forget(token: OperatedToken): boolean {
    this.state.tokens = this.state.tokens.filter((t) => t !== token);
    return true;
  }
}
