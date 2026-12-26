import type { CreatorInfo } from './creator.js';
import type { SocialInfo } from '../datasources/social.js';
import type { WalletScore } from './wallets.js';

/** Um trade já no formato comum à curve e ao PumpSwap. */
export interface TapeTrade {
  ts: number;
  slot: number;
  buy: boolean;
  sol: number;
  tokens: number;
  user: string;
  vSol: number;
  vTok: number;
  amm: boolean;
}

/** O que se sabe de um token num instante. Só passado: nada aqui espia o futuro. */
export interface Features {
  ageMin: number;
  mcapUsd: number;
  /** Variação do preço nos últimos 60s e 20s (%). */
  chg60: number;
  chg20: number;
  /** Distância do topo histórico (%, sempre ≤ 0). */
  fromPeak: number;
  trades60: number;
  buyers60: number;
  sellers60: number;
  volSol60: number;
  netSol60: number;
  /** Volume total e compradores distintos desde o lançamento. */
  volSol: number;
  buyers: number;
  holders: number;
  /** % do que está em circulação, sem o cofre da curve. */
  top1: number;
  top10: number;
  creatorPct: number;
  /** % do que o criador comprou e já vendeu. */
  creatorSold: number;
  /** Carteiras que compraram no bloco do lançamento, e o quanto ainda seguram (%). */
  bundleWallets: number;
  bundlePct: number;
  /** Lançamentos anteriores da mesma carteira e tokens anteriores com o mesmo link. */
  creatorLaunches: number;
  linkReuse: number;
  graduated: boolean;
  /** undefined = ainda não consultado; null = metadado ou X fora do ar. */
  social: SocialInfo | null | undefined;
  /** Mesma convenção de `social`. */
  creator: CreatorInfo | null | undefined;
  /** Nota da carteira que disparou a decisão; null nos outros gatilhos. */
  leader: WalletScore | null;
}

const TOTAL_SUPPLY = 1e9;
/** Guarda um pouco mais que a maior janela usada nas características. */
const WINDOW_SEC = 75;
/** ~0,4s por bloco: criação e bundle caem no mesmo bloco ou nos dois seguintes. */
const BUNDLE_SLOTS = 2;

export interface TokenBirth {
  mint: string;
  symbol: string;
  uri: string;
  creator: string;
  mayhem: boolean;
  ts: number;
  creatorLaunches: number;
}

/** Estado vivo de um token, atualizado a cada trade da fita. */
export class TokenState {
  readonly balances = new Map<string, number>();
  private readonly buyers = new Set<string>();
  private readonly bundle = new Set<string>();
  private recent: TapeTrade[] = [];
  private firstSlot: number | null = null;
  private peak = 0;
  private volSol = 0;
  private creatorBought = 0;
  private creatorSoldTokens = 0;
  tradeCount = 0;
  last: TapeTrade | null = null;
  graduatedTs: number | null = null;
  social: SocialInfo | null | undefined = undefined;
  creatorInfo: CreatorInfo | null | undefined = undefined;
  linkReuse = 0;

  constructor(readonly birth: TokenBirth) {}

  get price(): number {
    return this.last ? this.last.vSol / this.last.vTok : 0;
  }

  mcapUsd(solUsd: number): number {
    return this.price * TOTAL_SUPPLY * solUsd;
  }

  hasBought(user: string): boolean {
    return this.buyers.has(user);
  }

  add(t: TapeTrade): void {
    this.firstSlot ??= t.slot;
    this.tradeCount++;
    this.last = t;
    this.volSol += t.sol;
    this.peak = Math.max(this.peak, this.price);
    this.balances.set(t.user, (this.balances.get(t.user) ?? 0) + (t.buy ? t.tokens : -t.tokens));
    if (t.buy) {
      this.buyers.add(t.user);
      if (t.slot - this.firstSlot <= BUNDLE_SLOTS) this.bundle.add(t.user);
    }
    if (t.user === this.birth.creator) {
      if (t.buy) this.creatorBought += t.tokens;
      else this.creatorSoldTokens += t.tokens;
    }
    this.recent.push(t);
    // Poda em lotes: cortar a cada trade custaria O(n) nos tokens agitados.
    if (this.recent.length > 64 && this.recent[0]!.ts < t.ts - 2 * WINDOW_SEC) this.prune(t.ts);
  }

  private prune(now: number): void {
    const cut = this.recent.findIndex((t) => t.ts >= now - WINDOW_SEC);
    // O último trade ANTES da janela fica: é ele que diz o preço no começo dela.
    if (cut > 1) this.recent = this.recent.slice(cut - 1);
  }

  /** Último preço conhecido em `ts`, ou o mais antigo que ainda temos. */
  private priceAt(ts: number): number {
    let found = this.recent[0];
    for (const t of this.recent) {
      if (t.ts > ts) break;
      found = t;
    }
    return found ? found.vSol / found.vTok : 0;
  }

  features(now: number, solUsd: number, leader: WalletScore | null = null): Features {
    const price = this.price;
    const change = (sec: number): number => {
      const before = this.priceAt(now - sec);
      return before > 0 ? (price / before - 1) * 100 : 0;
    };
    const window = this.recent.filter((t) => t.ts > now - 60);
    const bought = window.filter((t) => t.buy);
    const sold = window.filter((t) => !t.buy);
    const sum = (list: TapeTrade[]): number => list.reduce((a, t) => a + t.sol, 0);
    const held = [...this.balances.values()].filter((q) => q > 1).sort((a, b) => b - a);
    const circulating = held.reduce((a, q) => a + q, 0) || 1;
    const share = (tokens: number): number => (Math.max(0, tokens) / circulating) * 100;
    let bundled = 0;
    for (const user of this.bundle) bundled += Math.max(0, this.balances.get(user) ?? 0);
    return {
      ageMin: (now - this.birth.ts) / 60,
      mcapUsd: this.mcapUsd(solUsd),
      chg60: change(60),
      chg20: change(20),
      fromPeak: this.peak > 0 ? (price / this.peak - 1) * 100 : 0,
      trades60: window.length,
      buyers60: new Set(bought.map((t) => t.user)).size,
      sellers60: new Set(sold.map((t) => t.user)).size,
      volSol60: sum(window),
      netSol60: sum(bought) - sum(sold),
      volSol: this.volSol,
      buyers: this.buyers.size,
      holders: held.length,
      top1: share(held[0] ?? 0),
      top10: share(held.slice(0, 10).reduce((a, q) => a + q, 0)),
      creatorPct: share(this.balances.get(this.birth.creator) ?? 0),
      creatorSold: this.creatorBought > 0 ? (this.creatorSoldTokens / this.creatorBought) * 100 : 0,
      bundleWallets: this.bundle.size,
      bundlePct: share(bundled),
      creatorLaunches: this.birth.creatorLaunches,
      linkReuse: this.linkReuse,
      graduated: this.graduatedTs !== null,
      social: this.social,
      creator: this.creatorInfo,
      leader,
    };
  }
}
