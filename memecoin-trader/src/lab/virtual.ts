/**
 * Compra e venda virtuais contra as reservas reais do token: o preço inclui o
 * impacto da própria ordem, a taxa do programa e a taxa de rede.
 */

export interface Reserves {
  vSol: number;
  vTok: number;
}

/** 1,25% por lado, na curve e nos pools recém-graduados do PumpSwap. */
export const FEE = 0.0125;
/** Taxa de rede + prioridade por ordem (medida nos trades reais). */
export const NETWORK_FEE_SOL = 0.0002;

export function buyTokens(r: Reserves, sol: number, fee = FEE): number {
  const net = Math.max(0, sol - NETWORK_FEE_SOL) * (1 - fee);
  return (r.vTok * net) / (r.vSol + net);
}

export function sellSol(r: Reserves, tokens: number, fee = FEE): number {
  const gross = (r.vSol * tokens) / (r.vTok + tokens);
  return Math.max(0, gross * (1 - fee) - NETWORK_FEE_SOL);
}

/**
 * As reservas como estariam com a nossa compra dentro. A leitura da rede não a
 * inclui, e sem isto a venda pagaria de novo o impacto que a compra já pagou.
 * Vale a conta mais pessimista entre os outros terem negociado as mesmas
 * quantias em SOL (pior quando o preço sobe) ou em tokens (pior quando cai).
 */
export function withHeld(r: Reserves, tokens: number, sol: number): Reserves {
  const k = r.vSol * r.vTok;
  const byTokens = r.vTok > tokens ? k / (r.vTok - tokens) : Infinity;
  const vSol = Math.min(byTokens, r.vSol + sol);
  return { vSol, vTok: k / vSol };
}

export interface ExitRule {
  /** Todos em % sobre o preço de entrada; ausente = regra desligada. */
  stopPct?: number;
  targetPct?: number;
  /** Quanto vender no alvo (%). Padrão: tudo. */
  targetSellPct?: number;
  trailActivatePct?: number;
  trailPct?: number;
  maxSec: number;
}

export type ExitReason = 'stop' | 'alvo' | 'trailing' | 'tempo';

export class VirtualPosition {
  private readonly tokens: number;
  private left: number;
  private received = 0;
  private peak = 1;
  private tookTarget = false;

  constructor(
    readonly entryTs: number,
    readonly sizeSol: number,
    entry: Reserves,
    readonly rule: ExitRule,
    /** Soma a própria compra às reservas lidas depois. Pesa em ordem grande para o pool. */
    private readonly countOwnBuy = false,
  ) {
    this.tokens = this.left = buyTokens(entry, sizeSol);
  }

  private sellAt(r: Reserves, amount: number): number {
    if (!this.countOwnBuy) return sellSol(r, amount);
    const held = this.sizeSol * (1 - FEE) * (this.left / this.tokens);
    return sellSol(withHeld(r, this.left, held), amount);
  }

  /** O que fazer agora. A venda sai depois, com o preço de quando ela executar. */
  check(now: number, r: Reserves): { reason: ExitReason; pct: number } | null {
    // Preço executável por token contra o mesmo cálculo no instante da compra,
    // sem as taxas: assim um stop de 25% mede queda de PREÇO, não pedágio.
    const paid = (this.sizeSol * (1 - FEE) ** 2) / this.tokens;
    const level = this.sellAt(r, this.left) / this.left / paid;
    this.peak = Math.max(this.peak, level);
    const e = this.rule;
    if (e.stopPct !== undefined && level <= 1 - e.stopPct / 100) return { reason: 'stop', pct: 100 };
    if (
      e.trailPct !== undefined &&
      this.peak >= 1 + (e.trailActivatePct ?? 0) / 100 &&
      level <= this.peak * (1 - e.trailPct / 100)
    ) {
      return { reason: 'trailing', pct: 100 };
    }
    if (e.targetPct !== undefined && !this.tookTarget && level >= 1 + e.targetPct / 100) {
      return { reason: 'alvo', pct: e.targetSellPct ?? 100 };
    }
    if (now - this.entryTs >= e.maxSec) return { reason: 'tempo', pct: 100 };
    return null;
  }

  /** Executa uma venda. Devolve true quando a posição zerou. */
  sell(r: Reserves, pct: number): boolean {
    const amount = pct >= 100 ? this.left : (this.left * pct) / 100;
    this.received += this.sellAt(r, amount);
    this.left -= amount;
    this.tookTarget = true;
    return this.left <= this.tokens * 1e-9;
  }

  get pnlSol(): number {
    return this.received - this.sizeSol;
  }
  get pnlPct(): number {
    return (this.pnlSol / this.sizeSol) * 100;
  }
}
