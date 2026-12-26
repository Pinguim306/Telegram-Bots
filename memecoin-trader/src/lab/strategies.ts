import type { Features } from './token.js';
import type { ExitRule } from './virtual.js';

export type Trigger =
  /** Segundos depois do lançamento. */
  | { kind: 'idade'; sec: number }
  /** Primeira vez que o market cap cruza este valor, ainda na curve. */
  | { kind: 'mcap'; usd: number }
  /** Segundos depois de graduar para o PumpSwap. */
  | { kind: 'graduou'; sec: number }
  /** 1ª compra, ainda na curve, de uma carteira entre as `topPct`% melhores com `minTokens`+ avaliados. */
  | { kind: 'carteira'; minTokens: number; topPct: number };

export interface Strategy {
  id: string;
  /** Aumente ao mudar qualquer regra: resultado antigo não se mistura com o novo. */
  rev: number;
  name: string;
  why: string;
  trigger: Trigger;
  accept(f: Features): boolean;
  /** Multiplicador do tamanho padrão. Ausente = sempre 1. */
  size?(f: Features): number;
  exit: ExitRule;
  /** Mesma entrada SEM o filtro: é contra ela que o filtro prova que serve. */
  control?: string;
}

export const STRATEGIES: readonly Strategy[] = [];
