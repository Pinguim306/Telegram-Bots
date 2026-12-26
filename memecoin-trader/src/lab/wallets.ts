import type { ExitRule } from './virtual.js';

/** Resultado médio de quem copiou uma carteira. */
export interface WalletScore {
  /** Tokens em que ela já foi copiada (virtualmente) até o fim. */
  tokens: number;
  /** Retorno médio de quem copiou (%), puxado para a média geral. */
  score: number;
}

export interface WalletRow {
  wallet: string;
  tokens: number;
  sumPct: number;
  lastTs: number;
}

/** Como se avalia uma carteira: copiar toda 1ª compra dela com esta saída. */
export const COPY_EXIT: ExitRule = { stopPct: 25, targetPct: 50, maxSec: 600 };

/**
 * Peso da média geral na nota, em tokens. Sem isso o topo da lista seria só de
 * carteiras que acertaram uma vez por sorte.
 */
const PRIOR_TOKENS = 3;
/** Com menos carteiras avaliadas que isto, "as melhores" não quer dizer nada. */
const MIN_RANKED = 10;
const RERANK_SEC = 60;
export const FORGET_SEC = 14 * 86_400;

/** Nota de cada carteira. Só entra resultado já encerrado: nada espia o futuro. */
export class WalletBook {
  private readonly wallets = new Map<string, { tokens: number; sumPct: number; lastTs: number }>();
  private readonly dirty = new Set<string>();
  private readonly cutoffs = new Map<string, { at: number; value: number }>();
  private totalTokens = 0;
  private totalPct = 0;

  constructor(rows: readonly WalletRow[] = []) {
    for (const { wallet, tokens, sumPct, lastTs } of rows) {
      this.wallets.set(wallet, { tokens, sumPct, lastTs });
      this.totalTokens += tokens;
      this.totalPct += sumPct;
    }
  }

  get size(): number {
    return this.wallets.size;
  }

  record(wallet: string, pnlPct: number, ts: number): void {
    const w = this.wallets.get(wallet) ?? { tokens: 0, sumPct: 0, lastTs: 0 };
    w.tokens++;
    w.sumPct += pnlPct;
    w.lastTs = ts;
    this.wallets.set(wallet, w);
    this.dirty.add(wallet);
    this.totalTokens++;
    this.totalPct += pnlPct;
  }

  score(wallet: string): WalletScore | null {
    const w = this.wallets.get(wallet);
    return w ? { tokens: w.tokens, score: this.shrink(w) } : null;
  }

  /** A carteira está entre as `topPct`% melhores das que têm `minTokens` ou mais? Com 0, qualquer uma serve. */
  isTop(wallet: string, minTokens: number, topPct: number, now: number): boolean {
    if (minTokens <= 0) return true;
    const own = this.score(wallet);
    if (!own || own.tokens < minTokens) return false;
    return own.score >= this.cutoff(minTokens, topPct, now);
  }

  private shrink(w: { tokens: number; sumPct: number }): number {
    const average = this.totalTokens > 0 ? this.totalPct / this.totalTokens : 0;
    return (w.sumPct + PRIOR_TOKENS * average) / (w.tokens + PRIOR_TOKENS);
  }

  private cutoff(minTokens: number, topPct: number, now: number): number {
    const key = `${minTokens}:${topPct}`;
    const cached = this.cutoffs.get(key);
    if (cached && now - cached.at < RERANK_SEC) return cached.value;
    const scores: number[] = [];
    for (const w of this.wallets.values()) if (w.tokens >= minTokens) scores.push(this.shrink(w));
    scores.sort((a, b) => b - a);
    const value = scores.length >= MIN_RANKED ? scores[Math.floor((scores.length * topPct) / 100)]! : Infinity;
    this.cutoffs.set(key, { at: now, value });
    return value;
  }

  /** Carteiras alteradas desde a última chamada, para gravar. */
  takeChanged(): WalletRow[] {
    const rows: WalletRow[] = [];
    for (const wallet of this.dirty) {
      const w = this.wallets.get(wallet);
      if (w) rows.push({ wallet, ...w });
    }
    this.dirty.clear();
    return rows;
  }

  /** Quem sumiu há duas semanas sai da conta. */
  forget(now: number): void {
    for (const [wallet, w] of this.wallets) {
      if (now - w.lastTs < FORGET_SEC) continue;
      this.wallets.delete(wallet);
      this.totalTokens -= w.tokens;
      this.totalPct -= w.sumPct;
    }
  }
}
