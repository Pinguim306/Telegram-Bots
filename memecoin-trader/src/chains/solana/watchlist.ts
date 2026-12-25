import type { Candidate } from '../../types.js';
import type { CurveState } from './pumpcurve.js';

/**
 * Filtro da watchlist do pump.fun pela própria curve, lida on-chain em lote.
 *
 * O pump.fun lança ~30 moedas por minuto e só uma pequena parte recebe algum
 * dinheiro. O engine enriquece no máximo `maxCandidatesPerTick` por tick, dos
 * mais novos para os mais velhos — com 200 vagas, uma moeda só era avaliada
 * entre ~5 e ~12 minutos de vida; a que esquentasse depois nunca mais era
 * vista. Olhando o market cap de TODAS na curve, só segue adiante quem está
 * perto da faixa da estratégia, com qualquer idade.
 *
 * Custo: uma chamada de RPC por 100 moedas. A frequência da releitura depende
 * de quanto dinheiro já entrou, então as mortas (a grande maioria) quase não
 * pesam na cota do RPC.
 */

const LAMPORTS = 1e9;
const TOKEN_UNIT = 1e6;
/** Todo token do pump.fun nasce com 1 bilhão de unidades. */
const SUPPLY = 1e9;
/** Teto de moedas lidas por passagem (5 chamadas de RPC). */
const MAX_READS = 500;
/** O indexador e a curve podem divergir; não corta quem está logo abaixo do piso. */
const FLOOR_MARGIN = 0.7;

interface Seen {
  at: number;
  realSol: number;
  mcapSol: number;
  /** Graduou: quem decide daqui em diante é o par do pumpswap. */
  complete: boolean;
  mayhem: boolean;
  /** false = curve cotada em outro token: não dá para operar em SOL. */
  solQuoted: boolean;
}

/** Intervalo até reler uma curve, pelo SOL que já entrou nela. */
function recheckMs(seen: Seen): number {
  if (seen.realSol >= 6) return 0;
  return seen.realSol >= 1 ? 45_000 : 300_000;
}

export class CurveScreener {
  private readonly seen = new Map<string, Seen>();

  constructor(
    private readonly readCurves: (mints: string[]) => Promise<Map<string, CurveState>>,
    /** Critérios vigentes (o painel muda em execução). solUsd null = ainda não sei. */
    private readonly rules: () => {
      minMarketCapUsd: number;
      solUsd: number | null;
      vetoMayhem: boolean;
    },
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Mantém a ordem da entrada. Uma falha de RPC propaga: quem chama decide. */
  async screen(candidates: Candidate[]): Promise<Candidate[]> {
    const now = this.now();
    const present = new Set(candidates.map((c) => c.mint));
    for (const mint of this.seen.keys()) if (!present.has(mint)) this.seen.delete(mint);

    const due = candidates
      .filter(({ mint }) => {
        const seen = this.seen.get(mint);
        return !seen || (seen.solQuoted && !seen.complete && now - seen.at >= recheckMs(seen));
      })
      // Nunca vistas primeiro, depois as de leitura mais antiga.
      .sort((a, b) => (this.seen.get(a.mint)?.at ?? 0) - (this.seen.get(b.mint)?.at ?? 0))
      .slice(0, MAX_READS)
      .map((c) => c.mint);

    if (due.length > 0) {
      const curves = await this.readCurves(due);
      for (const mint of due) {
        const curve = curves.get(mint);
        const tokens = curve ? Number(curve.virtualTokenReserves) / TOKEN_UNIT : 0;
        this.seen.set(mint, {
          at: now,
          realSol: curve ? Number(curve.realSolReserves) / LAMPORTS : 0,
          mcapSol:
            curve && tokens > 0 ? (Number(curve.virtualSolReserves) / LAMPORTS / tokens) * SUPPLY : 0,
          complete: curve?.complete ?? false,
          mayhem: curve?.mayhem ?? false,
          solQuoted: curve?.solQuoted ?? true,
        });
      }
    }

    const { minMarketCapUsd, solUsd, vetoMayhem } = this.rules();
    const floorSol = solUsd ? (minMarketCapUsd / solUsd) * FLOOR_MARGIN : 0;
    return candidates.filter(({ mint }) => {
      const seen = this.seen.get(mint);
      if (!seen || !seen.solQuoted || (seen.mayhem && vetoMayhem)) return false;
      return seen.complete || seen.mcapSol >= floorSol;
    });
  }
}
