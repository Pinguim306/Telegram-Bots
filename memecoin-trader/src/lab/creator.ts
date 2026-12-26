import { z } from 'zod';

/** O que a carteira criadora já tinha feito ANTES deste token. */
export interface CreatorInfo {
  launches: number;
  /** Quantos dos anteriores saíram da curve. Conta só os 50 mais recentes. */
  graduated: number;
  /** Maior market cap (USD) que um anterior já alcançou. */
  bestUsd: number;
}

const responseSchema = z.object({
  count: z.number(),
  coins: z.array(
    z.object({
      mint: z.string(),
      created_timestamp: z.number().nullish(),
      complete: z.boolean().nullish(),
      ath_market_cap: z.number().nullish(),
      ath_market_cap_timestamp: z.number().nullish(),
    }),
  ),
});

const API = 'https://frontend-api-v3.pump.fun/coins-v2/user-created-coins/';

/**
 * Exportada para teste. Descarta o próprio token e tudo que veio depois dele:
 * senão a característica contaria o resultado que queremos prever.
 */
export function parseCreator(raw: unknown, mint: string, createdTs: number): CreatorInfo | null {
  const parsed = responseSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { count, coins } = parsed.data;
  const at = (ms: number | null | undefined): number => (ms ?? Infinity) / 1000;
  const earlier = coins.filter((c) => c.mint !== mint && at(c.created_timestamp) < createdTs - 1);
  // Sem data não dá para saber: fica na contagem, mas fora do histórico.
  const undated = coins.filter((c) => c.mint !== mint && c.created_timestamp == null);
  // O topo pode ter sido feito depois do lançamento deste: aí ainda não existia.
  const known = earlier.filter((c) => at(c.ath_market_cap_timestamp) < createdTs);
  return {
    launches: Math.max(0, count - (coins.length - earlier.length - undated.length)),
    graduated: known.filter((c) => c.complete).length,
    bestUsd: Math.max(0, ...known.map((c) => c.ath_market_cap ?? 0)),
  };
}

/** Consulta pública do pump.fun, sem chave. null = fora do ar ou formato novo. */
export async function readCreator(
  creator: string,
  mint: string,
  createdTs: number,
  timeoutMs = 8_000,
): Promise<CreatorInfo | null> {
  try {
    const res = await fetch(`${API}${encodeURIComponent(creator)}?offset=0&limit=50`, {
      headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok ? parseCreator(await res.json(), mint, createdTs) : null;
  } catch {
    return null;
  }
}
