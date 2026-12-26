import { wilsonCi95 } from '../stats.js';

/** O mínimo de um trade para a estatística. */
export interface Outcome {
  mint: string;
  entryTs: number;
  sizeSol: number;
  pnlSol: number;
  pnlPct: number;
}

export type Verdict = 'poucos dados' | 'perde' | 'inconclusivo' | 'promissora' | 'aprovada';

export interface StrategyStats {
  n: number;
  winRatePct: number;
  winRateCi: [number, number];
  /** Retorno por SOL investido (%): é o que conta quando o tamanho varia. */
  returnPct: number;
  returnCi: [number, number];
  medianPct: number;
  /** Retorno sem os 3 melhores trades: mostra se o lucro depende de sorte grande. */
  withoutTop3Pct: number;
  pnlSol: number;
  /** Retorno na primeira e na segunda metade do período. */
  halves: [number, number];
  days: number;
  verdict: Verdict;
}

/** Menos que isto não separa estratégia de sorte. */
export const MIN_TRADES = 200;
/** Mercado muda de um dia para o outro: um dia bom não prova nada. */
export const MIN_DAYS = 5;
const ROUNDS = 2000;

/** Sorteio com semente fixa: o mesmo banco dá sempre o mesmo intervalo. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const returnOf = (list: readonly Outcome[]): number => {
  const spent = list.reduce((a, t) => a + t.sizeSol, 0);
  return spent > 0 ? (list.reduce((a, t) => a + t.pnlSol, 0) / spent) * 100 : 0;
};

/**
 * Margem do retorno, sorteando os trades com repetição. `confidence` sobe com o
 * número de estratégias comparadas: testando dez, uma parece boa por acaso.
 */
export function returnInterval(list: readonly Outcome[], confidence = 0.95): [number, number] {
  if (list.length < 2) return [-100, 100];
  const rnd = random(list.length);
  const means: number[] = [];
  for (let r = 0; r < ROUNDS; r++) {
    let spent = 0;
    let pnl = 0;
    for (let i = 0; i < list.length; i++) {
      const t = list[Math.floor(rnd() * list.length)]!;
      spent += t.sizeSol;
      pnl += t.pnlSol;
    }
    means.push((pnl / spent) * 100);
  }
  means.sort((a, b) => a - b);
  const tail = (1 - confidence) / 2;
  return [means[Math.floor(tail * ROUNDS)]!, means[Math.min(ROUNDS - 1, Math.ceil((1 - tail) * ROUNDS))]!];
}

export function strategyStats(trades: readonly Outcome[], compared = 1): StrategyStats {
  const list = [...trades].sort((a, b) => a.entryTs - b.entryTs);
  const n = list.length;
  const wins = list.filter((t) => t.pnlSol > 0).length;
  const pcts = list.map((t) => t.pnlPct).sort((a, b) => a - b);
  const byPnl = [...list].sort((a, b) => b.pnlPct - a.pnlPct);
  const half = Math.floor(n / 2);
  const returnPct = returnOf(list);
  const returnCi = returnInterval(list);
  const withoutTop3Pct = returnOf(byPnl.slice(3));
  const halves: [number, number] = [returnOf(list.slice(0, half)), returnOf(list.slice(half))];
  const days = new Set(list.map((t) => Math.floor(t.entryTs / 86_400))).size;
  let verdict: Verdict;
  if (n < 30) verdict = 'poucos dados';
  else if (returnCi[1] < 0) verdict = 'perde';
  else if (returnCi[0] <= 0) verdict = 'inconclusivo';
  else {
    const strict = returnInterval(list, 1 - 0.05 / Math.max(1, compared));
    const solid = strict[0] > 0 && withoutTop3Pct > 0 && halves[0] > 0 && halves[1] > 0;
    verdict = solid && n >= MIN_TRADES && days >= MIN_DAYS ? 'aprovada' : 'promissora';
  }
  return {
    n,
    winRatePct: n > 0 ? (wins / n) * 100 : 0,
    winRateCi: wilsonCi95(wins, n),
    returnPct,
    returnCi,
    medianPct: n > 0 ? pcts[Math.floor(n / 2)]! : 0,
    withoutTop3Pct,
    pnlSol: list.reduce((a, t) => a + t.pnlSol, 0),
    halves,
    days,
    verdict,
  };
}
