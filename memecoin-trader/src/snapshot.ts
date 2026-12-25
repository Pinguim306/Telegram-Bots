import type { PairSnapshot } from './types.js';

/**
 * Snapshot do indexador com o PREÇO trocado por um lido direto da rede.
 *
 * O DexScreener acerta o preço de token parado e erra feio o de token quente —
 * que é o único que a estratégia compra. Medido em dez/2026, comparando no
 * mesmo segundo com a curve on-chain (68 leituras de tokens com volume de 5m
 * >= $1.500): erro mediano de 7%, e metade das leituras fora por mais de 12%,
 * o tamanho do stop inteiro.
 *
 * As variações percentuais são corrigidas junto: se o indexador diz +20% em 5m
 * mas o preço real já está 40% abaixo do que ele mostra, a variação verdadeira
 * é -28% — um pós-dump que os gates precisam enxergar.
 */
export function repriceSnap(snap: PairSnapshot, priceUsd: number): PairSnapshot {
  if (!(snap.priceUsd > 0) || !(priceUsd > 0)) return snap;
  const ratio = priceUsd / snap.priceUsd;
  const scale = (value: number | null): number | null => (value === null ? null : value * ratio);
  const change = (pct: number): number => ((1 + pct / 100) * ratio - 1) * 100;
  return {
    ...snap,
    priceUsd,
    priceNative: scale(snap.priceNative),
    marketCapUsd: scale(snap.marketCapUsd),
    fdvUsd: scale(snap.fdvUsd),
    change5mPct: change(snap.change5mPct),
    change1hPct: change(snap.change1hPct),
    change6hPct: change(snap.change6hPct),
    change24hPct: change(snap.change24hPct),
  };
}

/**
 * Preço em USD a partir do preço em SOL lido on-chain. Quando o par é cotado em
 * SOL, usa a razão contra o `priceNative` do próprio snapshot: assim a cotação
 * do SOL usada pelo indexador se cancela e não vira variação falsa.
 */
export function spotToUsd(snap: PairSnapshot, spotSol: number, solUsd: number): number {
  const solPair = snap.quoteSymbol === 'SOL' || snap.quoteSymbol === 'WSOL';
  return solPair && snap.priceNative !== null && snap.priceNative > 0
    ? snap.priceUsd * (spotSol / snap.priceNative)
    : spotSol * solUsd;
}
