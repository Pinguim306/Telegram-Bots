import type { Logger } from '../log.js';
import { cleanLabel } from '../format.js';
import type { CreatorInfo } from './creator.js';
import type { PumpEvent } from './events.js';
import type { SocialInfo } from '../datasources/social.js';
import type { Strategy, Trigger } from './strategies.js';
import { TokenState, type Features, type TapeTrade } from './token.js';
import { VirtualPosition, type ExitReason, type ExitRule } from './virtual.js';
import { COPY_EXIT, WalletBook, type WalletScore } from './wallets.js';

/** Da decisão à compra confirmada: análise + envio, medido no bot real. */
export const BUY_DELAY_SEC = 4;
/** Entre uma checagem de saída e outra, e da decisão de vender à venda. */
export const CHECK_SEC = 3;
export const SELL_DELAY_SEC = 1.5;
export const BASE_SIZE_SOL = 0.1;

/** Só consulta metadado, X e criador de quem mostrou alguma vida: poupa as fontes. */
const LOOKUP_AT_SEC = 10;
const LOOKUP_MIN_TRADES = 5;
const MIN_TRADES_TO_JUDGE = 6;
const IDLE_SEC = 15 * 60;
const SWEEP_SEC = 60;
/** Compra de carteira que vale copiar: valor mínimo, nem no bloco do lançamento nem em token velho. */
const COPY_MIN_SOL = 0.05;
const COPY_MIN_AGE_SEC = 5;
const COPY_MAX_AGE_SEC = 30 * 60;
/** Posição atravessada por um buraco maior que este na fita não conta. */
const MAX_GAP_SEC = 30;

export interface ClosedTrade<F = Features> {
  strategy: string;
  rev: number;
  mint: string;
  symbol: string;
  entryTs: number;
  exitTs: number;
  sizeSol: number;
  pnlSol: number;
  pnlPct: number;
  reason: string;
  /** O que se sabia na hora, para análise posterior. */
  features: F;
}

export interface LabDeps {
  strategies: readonly Strategy[];
  solUsd(): number | null;
  readSocial(uri: string, createdTs: number): Promise<SocialInfo | null>;
  readCreator(creator: string, mint: string, createdTs: number): Promise<CreatorInfo | null>;
  /** Notas já aprendidas em execuções anteriores. */
  wallets?: WalletBook;
  onClose(trade: ClosedTrade): void;
  log: Logger;
}

interface Job {
  at: number;
  seq: number;
  run(at: number): void;
}

/** Fila por horário. Empate sai na ordem em que entrou. */
class Agenda {
  private readonly heap: Job[] = [];
  private seq = 0;

  push(at: number, run: (at: number) => void): void {
    const h = this.heap;
    h.push({ at, seq: this.seq++, run });
    for (let i = h.length - 1; i > 0; ) {
      const up = (i - 1) >> 1;
      if (!before(h[i]!, h[up]!)) break;
      [h[i], h[up]] = [h[up]!, h[i]!];
      i = up;
    }
  }

  /** Tira a próxima tarefa vencida, ou undefined. */
  takeDue(now: number): Job | undefined {
    const h = this.heap;
    if (h.length === 0 || h[0]!.at > now) return undefined;
    const top = h[0]!;
    const tail = h.pop()!;
    if (h.length > 0) {
      h[0] = tail;
      for (let i = 0; ; ) {
        const left = 2 * i + 1;
        let min = i;
        if (left < h.length && before(h[left]!, h[min]!)) min = left;
        if (left + 1 < h.length && before(h[left + 1]!, h[min]!)) min = left + 1;
        if (min === i) break;
        [h[i], h[min]] = [h[min]!, h[i]!];
        i = min;
      }
    }
    return top;
  }
}
const before = (a: Job, b: Job): boolean => a.at < b.at || (a.at === b.at && a.seq < b.seq);

/**
 * Toda curve em SOL sem mayhem mantém vSol × vTok neste valor. Curve cotada em
 * outra moeda ou com preço mexido pelo programa não mantém, e o "preço em SOL"
 * dela seria inventado.
 */
const CURVE_K = 30 * 1_073_000_000;
const isPlainSolCurve = (vSol: number, vTok: number): boolean => Math.abs((vSol * vTok) / CURVE_K - 1) < 0.02;

const triggerKey = (t: Trigger): string => JSON.stringify(Object.entries(t).sort());

/**
 * Roda todas as estratégias virtuais sobre a mesma fita. O relógio é o da fita:
 * ao vivo e na reprodução de uma gravação o código e o resultado são os mesmos.
 */
export class Lab {
  private readonly tokens = new Map<string, TokenState>();
  private readonly pools = new Map<string, string>();
  private readonly launches = new Map<string, number>();
  private readonly links = new Map<string, number>();
  private readonly agenda = new Agenda();
  private readonly groups = new Map<string, { trigger: Trigger; strategies: Strategy[] }>();
  private readonly mcapGroups: { usd: number; key: string }[] = [];
  private readonly walletGroups: { minTokens: number; topPct: number; key: string }[] = [];
  /** Gatilhos de market cap e de carteira que cada token já disparou. */
  private readonly crossed = new Map<string, Set<string>>();
  private readonly openByMint = new Map<string, number>();
  /** Quem comprou cada token no segundo corrente: uma cópia virtual serve a todos. */
  private readonly copying = new Map<string, { sec: number; users: string[] }>();
  readonly wallets: WalletBook;
  private lastEventTs = 0;
  private gaps: { from: number; to: number }[] = [];
  /** Relógio da fita: nunca anda para trás. */
  now = 0;
  openCount = 0;
  readonly counts = { tokens: 0, trades: 0, graduated: 0, social: 0, socialFailed: 0, creatorFailed: 0, discarded: 0 };

  constructor(private readonly deps: LabDeps) {
    this.wallets = deps.wallets ?? new WalletBook();
    for (const s of deps.strategies) {
      const key = triggerKey(s.trigger);
      const group = this.groups.get(key) ?? { trigger: s.trigger, strategies: [] };
      group.strategies.push(s);
      this.groups.set(key, group);
      if (s.trigger.kind === 'mcap' && group.strategies.length === 1) {
        this.mcapGroups.push({ usd: s.trigger.usd, key });
      }
      if (s.trigger.kind === 'carteira' && group.strategies.length === 1) {
        this.walletGroups.push({ minTokens: s.trigger.minTokens, topPct: s.trigger.topPct, key });
      }
    }
  }

  get watching(): number {
    return this.tokens.size;
  }

  /** Executa tudo que venceu até `now`, em ordem. */
  advance(now: number): void {
    for (let job = this.agenda.takeDue(now); job; job = this.agenda.takeDue(now)) {
      this.now = Math.max(this.now, job.at);
      job.run(job.at);
    }
    this.now = Math.max(this.now, now);
  }

  onEvent(event: PumpEvent, ts: number, slot: number): void {
    if (this.lastEventTs === 0) this.agenda.push(ts + SWEEP_SEC, (at) => this.sweep(at));
    else if (ts - this.lastEventTs > MAX_GAP_SEC) this.gaps.push({ from: this.lastEventTs, to: ts });
    this.lastEventTs = ts;
    this.advance(ts);
    switch (event.kind) {
      case 'create':
        return this.onCreate(event, ts);
      case 'trade':
        return this.onTrade(event.mint, { ...event, ts, slot, amm: false });
      case 'pool':
        return this.onPool(event.pool, event.mint, ts);
      case 'ammTrade': {
        const mint = this.pools.get(event.pool);
        if (mint) this.onTrade(mint, { ...event, ts, slot, amm: true });
      }
    }
  }

  private onCreate(e: Extract<PumpEvent, { kind: 'create' }>, ts: number): void {
    if (this.tokens.has(e.mint)) return;
    this.counts.tokens++;
    const creatorLaunches = this.launches.get(e.creator) ?? 0;
    this.launches.set(e.creator, creatorLaunches + 1);
    // Mayhem: o programa mexe no preço sem trade nenhum. O bot real também veta.
    if (e.mayhem) return;
    const symbol = cleanLabel(e.symbol, 12);
    const token = new TokenState({
      mint: e.mint,
      symbol,
      uri: e.uri,
      creator: e.creator,
      mayhem: e.mayhem,
      ts,
      creatorLaunches,
    });
    this.tokens.set(e.mint, token);
    this.agenda.push(ts + LOOKUP_AT_SEC, () => this.lookUp(token));
    for (const group of this.groups.values()) {
      if (group.trigger.kind !== 'idade') continue;
      this.agenda.push(ts + group.trigger.sec, (at) => {
        if (token.graduatedTs === null) this.judge(token, group.strategies, at);
      });
    }
  }

  private onTrade(mint: string, trade: TapeTrade): void {
    const token = this.tokens.get(mint);
    if (!token) return;
    // Curve em outra moeda traz reserva ZERO em SOL: tem que cair aqui, e não na
    // checagem de trade inválido, senão o token segue vivo até "graduar".
    if (!trade.amm && !isPlainSolCurve(trade.vSol, trade.vTok)) {
      if (!this.openByMint.has(mint)) this.tokens.delete(mint);
      return;
    }
    if (!(trade.vTok > 0) || !(trade.vSol > 0)) return;
    this.counts.trades++;
    const firstBuy = trade.buy && !token.hasBought(trade.user);
    token.add(trade);
    if (token.social === undefined && trade.ts - token.birth.ts >= LOOKUP_AT_SEC) this.lookUp(token);
    if (trade.amm) return;
    if (firstBuy && this.walletGroups.length > 0) this.onFirstBuy(token, trade);
    if (this.mcapGroups.length === 0) return;
    const solUsd = this.deps.solUsd();
    if (solUsd === null || trade.ts - token.birth.ts < LOOKUP_AT_SEC) return;
    const mcap = token.mcapUsd(solUsd);
    for (const { usd, key } of this.mcapGroups) {
      if (mcap >= usd && this.firstTime(mint, key)) this.judge(token, this.groups.get(key)!.strategies, trade.ts);
    }
  }

  private firstTime(mint: string, key: string): boolean {
    const done = this.crossed.get(mint) ?? new Set<string>();
    if (done.has(key)) return false;
    this.crossed.set(mint, done.add(key));
    return true;
  }

  /** Dá nota a toda carteira que compra e dispara as estratégias que copiam as melhores. */
  private onFirstBuy(token: TokenState, trade: TapeTrade): void {
    const { mint, creator, ts: birth } = token.birth;
    const age = trade.ts - birth;
    if (trade.sol < COPY_MIN_SOL || trade.user === creator || token.tradeCount < MIN_TRADES_TO_JUDGE) return;
    if (age < COPY_MIN_AGE_SEC || age > COPY_MAX_AGE_SEC) return;

    for (const { minTokens, topPct, key } of this.walletGroups) {
      if (!this.wallets.isTop(trade.user, minTokens, topPct, trade.ts) || !this.firstTime(mint, key)) continue;
      this.judge(token, this.groups.get(key)!.strategies, trade.ts, this.wallets.score(trade.user));
    }

    const sec = Math.floor(trade.ts);
    const batch = this.copying.get(mint);
    if (batch?.sec === sec) {
      batch.users.push(trade.user);
      return;
    }
    const users = [trade.user];
    this.copying.set(mint, { sec, users });
    this.hold(mint, 1);
    this.agenda.push(trade.ts + BUY_DELAY_SEC, (at) =>
      this.track(token, BASE_SIZE_SOL, COPY_EXIT, at, (position, _reason, exitTs) => {
        this.hold(mint, -1);
        if (this.sawGap(position.entryTs, exitTs)) return;
        for (const user of users) this.wallets.record(user, position.pnlPct, exitTs);
      }),
    );
  }

  private onPool(pool: string, mint: string, ts: number): void {
    const token = this.tokens.get(mint);
    if (!token || token.graduatedTs !== null) return;
    token.graduatedTs = ts;
    this.pools.set(pool, mint);
    this.counts.graduated++;
    this.lookUp(token);
    for (const group of this.groups.values()) {
      if (group.trigger.kind !== 'graduou') continue;
      this.agenda.push(ts + group.trigger.sec, (at) => {
        if (token.last?.amm) this.judge(token, group.strategies, at);
      });
    }
  }

  private lookUp(token: TokenState): void {
    if (token.social !== undefined || token.tradeCount < LOOKUP_MIN_TRADES) return;
    // Marca como pedido: uma consulta por token.
    token.social = null;
    token.creatorInfo = null;
    const { mint, uri, creator, ts } = token.birth;
    this.deps
      .readCreator(creator, mint, ts)
      .then((info) => {
        token.creatorInfo = info;
        if (!info) this.counts.creatorFailed++;
      })
      .catch(() => this.counts.creatorFailed++);
    this.deps
      .readSocial(uri, ts)
      .then((info) => {
        token.social = info;
        if (!info) {
          this.counts.socialFailed++;
          return;
        }
        this.counts.social++;
        if (!info.id) return;
        const key = `${info.kind}:${info.id}`;
        token.linkReuse = this.links.get(key) ?? 0;
        this.links.set(key, token.linkReuse + 1);
      })
      .catch(() => this.counts.socialFailed++);
  }

  private judge(token: TokenState, strategies: readonly Strategy[], at: number, leader: WalletScore | null = null): void {
    const solUsd = this.deps.solUsd();
    if (solUsd === null || token.tradeCount < MIN_TRADES_TO_JUDGE) return;
    const features = token.features(at, solUsd, leader);
    for (const strategy of strategies) {
      if (!strategy.accept(features)) continue;
      const size = BASE_SIZE_SOL * (strategy.size?.(features) ?? 1);
      if (!(size > 0)) continue;
      this.hold(token.birth.mint, 1);
      this.openCount++;
      this.agenda.push(at + BUY_DELAY_SEC, (t) =>
        this.track(token, size, strategy.exit, t, (position, reason, exitTs) => {
          this.hold(token.birth.mint, -1);
          this.openCount--;
          this.close(token, strategy, features, position, reason, exitTs);
        }),
      );
    }
  }

  private hold(mint: string, delta: number): void {
    const n = (this.openByMint.get(mint) ?? 0) + delta;
    if (n > 0) this.openByMint.set(mint, n);
    else this.openByMint.delete(mint);
  }

  /** Compra agora e acompanha até a saída. */
  private track(
    token: TokenState,
    size: number,
    rule: ExitRule,
    at: number,
    done: (position: VirtualPosition, reason: ExitReason, exitTs: number) => void,
  ): void {
    const position = new VirtualPosition(at, size, token.last!, rule);
    const check = (t: number): void => {
      const order = position.check(t, token.last!);
      if (!order) {
        this.agenda.push(t + CHECK_SEC, check);
        return;
      }
      this.agenda.push(t + SELL_DELAY_SEC, (sellAt) => {
        if (position.sell(token.last!, order.pct)) done(position, order.reason, sellAt);
        else this.agenda.push(sellAt + CHECK_SEC, check);
      });
    };
    this.agenda.push(at + CHECK_SEC, check);
  }

  /** Sem fita não há preço: a saída teria usado um valor velho. */
  private sawGap(entryTs: number, exitTs: number): boolean {
    return this.gaps.some((g) => g.to > entryTs - BUY_DELAY_SEC && g.from < exitTs);
  }

  private close(
    token: TokenState,
    strategy: Strategy,
    features: Features,
    position: VirtualPosition,
    reason: ExitReason,
    at: number,
  ): void {
    if (this.sawGap(position.entryTs, at)) {
      this.counts.discarded++;
      return;
    }
    this.deps.onClose({
      strategy: strategy.id,
      rev: strategy.rev,
      mint: token.birth.mint,
      symbol: token.birth.symbol,
      entryTs: position.entryTs,
      exitTs: at,
      sizeSol: position.sizeSol,
      pnlSol: position.pnlSol,
      pnlPct: position.pnlPct,
      reason,
      features,
    });
  }

  /** Esquece tokens parados: são ~40 mil lançamentos por dia. */
  private sweep(at: number): void {
    for (const [mint, token] of this.tokens) {
      const lastSeen = token.last?.ts ?? token.birth.ts;
      if (at - lastSeen < IDLE_SEC || this.openByMint.has(mint)) continue;
      this.tokens.delete(mint);
      this.crossed.delete(mint);
      this.copying.delete(mint);
    }
    this.wallets.forget(at);
    for (const [pool, mint] of this.pools) if (!this.tokens.has(mint)) this.pools.delete(pool);
    this.gaps = this.gaps.filter((g) => at - g.to < 6 * 3600);
    this.agenda.push(at + SWEEP_SEC, (t) => this.sweep(t));
  }
}
