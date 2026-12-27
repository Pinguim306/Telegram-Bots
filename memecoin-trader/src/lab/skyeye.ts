import { setTimeout as sleep } from 'node:timers/promises';
import { gmgnWaitSec, type SkySignal } from '../datasources/gmgn.js';
import { HttpError } from '../http.js';
import type { Logger } from '../log.js';
import { BUY_DELAY_SEC, CHECK_SEC, SELL_DELAY_SEC, type ClosedTrade } from './engine.js';
import type { StrategyInfo } from './strategies.js';
import { VirtualPosition, type ExitReason, type ExitRule, type Reserves } from './virtual.js';

/**
 * Compra virtual dos sinais do SkyEye (GMGN), uma vez por token em cada regra.
 * Não usa a fita: o sinal pode ser de token mais velho que o laboratório, então
 * o preço vem das reservas lidas na rede.
 */

export interface SkyRule extends StrategyInfo {
  type: number;
  exit: ExitRule;
}

/** Por compra. Ao mudar, suba o `rev` das regras: o tamanho muda o retorno, e os trades não se somam. */
export const SKY_SIZE_SOL = 0.5;

/** A saída que o bot usa hoje. */
const BOT_EXIT: ExitRule = {
  stopPct: 12, targetPct: 25, targetSellPct: 60, trailActivatePct: 8, trailPct: 8, maxSec: 2700,
};
/** Com as taxas dos dois lados, dá +10% ou −30% no bolso. */
const QUICK_EXIT: ExitRule = { targetPct: 13, stopPct: 28, maxSec: 2700 };

const SMART_MONEY = 12;
const GENERAL = 1;

export const SKY_RULES: readonly SkyRule[] = [
  {
    id: 'sky-smart',
    rev: 2,
    name: 'SkyEye: smart money, saída do bot',
    why: 'Compra quando o GMGN avisa que carteiras "smart money" compraram. No histórico ficou entre +1% e −4% por trade, conforme o atraso.',
    type: SMART_MONEY,
    exit: BOT_EXIT,
  },
  {
    id: 'sky-smart-10',
    rev: 2,
    name: 'SkyEye: smart money, vende com 10%',
    why: 'Mesma compra, com alvo de 10% e stop de 30%, já descontadas as taxas.',
    type: SMART_MONEY,
    exit: QUICK_EXIT,
  },
  {
    id: 'sky-geral',
    rev: 2,
    name: 'SkyEye: sinal geral, saída do bot',
    why: 'Compra no aviso de disparo de preço do GMGN. No histórico ficou entre 0% e −2% por trade.',
    type: GENERAL,
    exit: BOT_EXIT,
  },
  {
    id: 'sky-geral-10',
    rev: 2,
    name: 'SkyEye: sinal geral, vende com 10%',
    why: 'Mesma compra, com alvo de 10% e stop de 30%, já descontadas as taxas.',
    type: GENERAL,
    exit: QUICK_EXIT,
  },
];

export interface SkyFeatures {
  signalTs: number;
  /** Do sinal até a compra: é o que mais muda o resultado. */
  delaySec: number;
  mcapUsd: number;
}

export interface SkyDeps {
  rules: readonly SkyRule[];
  signals(): Promise<SkySignal[]>;
  /** Fora do mapa = sem preço agora. */
  reserves(mints: string[]): Promise<Map<string, Reserves>>;
  onClose(trade: ClosedTrade<SkyFeatures>): void;
  now(): number;
  log: Logger;
}

const POLL_SEC = 5;
/** Sinal mais velho que isto já não é o que a regra testa. */
const MAX_SIGNAL_AGE_SEC = 30;
/** Tanto tempo sem preço: a saída teria usado um valor velho. */
const MAX_GAP_SEC = 30;

interface Waiting {
  rule: SkyRule;
  signal: SkySignal;
  buyAt: number;
}
interface Open {
  rule: SkyRule;
  signal: SkySignal;
  position: VirtualPosition;
  seenAt: number;
  order: { reason: ExitReason; pct: number; at: number } | null;
}

export class SkyWatch {
  private waiting: Waiting[] = [];
  private open: Open[] = [];
  /** Regra + token já usados. */
  private readonly done = new Set<string>();
  private blockedUntil = 0;
  private warnedKey = false;
  readonly counts = { signals: 0, late: 0, noPrice: 0, discarded: 0, failures: 0 };

  constructor(private readonly deps: SkyDeps) {}

  get openCount(): number {
    return this.open.length + this.waiting.length;
  }

  /** Duas voltas separadas: o GMGN lento não pode atrasar uma venda. */
  async run(signal: AbortSignal): Promise<void> {
    const loop = async (step: () => Promise<void>, sec: number): Promise<void> => {
      while (!signal.aborted) {
        await step();
        await sleep(sec * 1000, undefined, { signal }).catch(() => {});
      }
    };
    await Promise.all([loop(() => this.poll(), POLL_SEC), loop(() => this.follow(), 1)]);
  }

  /** Lê o feed e agenda a compra dos sinais novos. */
  async poll(): Promise<void> {
    const { deps } = this;
    if (deps.now() < this.blockedUntil) return;
    let list: SkySignal[];
    try {
      list = await deps.signals();
    } catch (err) {
      this.counts.failures++;
      this.blockedUntil = deps.now() + gmgnWaitSec(err, deps.now());
      const refused = err instanceof HttpError && (err.status === 401 || err.status === 403);
      if (refused && !this.warnedKey) {
        this.warnedKey = true;
        deps.log.warn('O GMGN recusou a chave: confira GMGN_API_KEY no .env. A API deles também recusa conexão por IPv6');
      } else deps.log.debug({ err: (err as Error).message }, 'Leitura do SkyEye falhou');
      return;
    }
    const now = deps.now();
    // Do mais antigo para o mais novo: vale o primeiro sinal de cada token.
    for (const signal of [...list].sort((a, b) => a.ts - b.ts)) {
      for (const rule of deps.rules) {
        const key = `${rule.id}:${signal.mint}`;
        if (rule.type !== signal.type || this.done.has(key)) continue;
        // Token que já tinha sinal quando o laboratório ligou também não conta: não seria o primeiro.
        this.done.add(key);
        if (now - signal.ts > MAX_SIGNAL_AGE_SEC) {
          this.counts.late++;
          continue;
        }
        this.counts.signals++;
        this.waiting.push({ rule, signal, buyAt: now + BUY_DELAY_SEC });
      }
    }
  }

  /** Compra o que venceu e confere as saídas, com uma leitura de preço só. */
  async follow(): Promise<void> {
    const { deps } = this;
    const start = deps.now();
    const buying = this.waiting.filter((w) => w.buyAt <= start);
    const checking = this.open.filter((o) => start >= (o.order?.at ?? o.seenAt + CHECK_SEC));
    if (buying.length + checking.length === 0) return;
    let prices = new Map<string, Reserves>();
    try {
      prices = await deps.reserves([...new Set([...buying, ...checking].map((x) => x.signal.mint))]);
    } catch (err) {
      this.counts.failures++;
      deps.log.debug({ err: (err as Error).message }, 'Preço dos tokens do SkyEye falhou');
    }
    const now = deps.now();
    for (const w of buying) {
      const r = prices.get(w.signal.mint);
      if (!r && now - w.signal.ts <= MAX_SIGNAL_AGE_SEC) continue;
      this.waiting.splice(this.waiting.indexOf(w), 1);
      if (!r) {
        this.counts.noPrice++;
        continue;
      }
      const position = new VirtualPosition(now, SKY_SIZE_SOL, r, w.rule.exit, true);
      this.open.push({ rule: w.rule, signal: w.signal, position, seenAt: now, order: null });
    }
    for (const o of checking) {
      const r = prices.get(o.signal.mint);
      if (now - o.seenAt > MAX_GAP_SEC) {
        this.counts.discarded++;
        this.open.splice(this.open.indexOf(o), 1);
        continue;
      }
      if (r) this.check(o, r, now);
    }
  }

  private check(o: Open, r: Reserves, now: number): void {
    o.seenAt = now;
    if (!o.order) {
      const order = o.position.check(now, r);
      if (order) o.order = { ...order, at: now + SELL_DELAY_SEC };
      return;
    }
    const { pct, reason } = o.order;
    o.order = null;
    if (!o.position.sell(r, pct)) return;
    this.open.splice(this.open.indexOf(o), 1);
    const { rule, signal, position } = o;
    this.deps.onClose({
      strategy: rule.id,
      rev: rule.rev,
      mint: signal.mint,
      symbol: signal.symbol,
      entryTs: position.entryTs,
      exitTs: now,
      sizeSol: position.sizeSol,
      pnlSol: position.pnlSol,
      pnlPct: position.pnlPct,
      reason,
      features: { signalTs: signal.ts, delaySec: position.entryTs - signal.ts, mcapUsd: signal.mcapUsd },
    });
  }
}
