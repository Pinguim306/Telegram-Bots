import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { cleanLabel } from '../format.js';
import { fetchJson, HttpError } from '../http.js';

/**
 * Sinais do SkyEye pela API oficial do GMGN (precisa de chave, gratuita em
 * https://gmgn.ai/ai). Só leitura: as rotas de ordem exigem uma chave privada
 * que este projeto não pede nem usa.
 */

export interface SkySignal {
  mint: string;
  symbol: string;
  /** Tipo do GMGN: 1 = geral (disparo de preço), 12 = compra de smart money. */
  type: number;
  ts: number;
  mcapUsd: number;
}

const itemSchema = z.object({
  token_address: z.string().min(32),
  signal_type: z.number(),
  trigger_at: z.number(),
  trigger_mc: z.number(),
  data: z.object({ symbol: z.string().nullish() }).nullish(),
});

/** Exportada para teste. Item estranho fica de fora sem derrubar os outros. */
export function parseSignals(raw: unknown): SkySignal[] {
  const { data } = z.object({ data: z.array(z.unknown()) }).parse(raw);
  return data.flatMap((item) => {
    const { data: s } = itemSchema.safeParse(item);
    if (!s) return [];
    return [{
      mint: s.token_address,
      symbol: cleanLabel(s.data?.symbol ?? '?', 12),
      type: s.signal_type,
      ts: s.trigger_at,
      mcapUsd: s.trigger_mc,
    }];
  });
}

/** Os 50 sinais mais novos de cada tipo. Sem repetição automática: insistir num 429 aumenta o bloqueio. */
export async function readSkySignals(apiKey: string, types: readonly number[]): Promise<SkySignal[]> {
  const query = `timestamp=${Math.floor(Date.now() / 1000)}&client_id=${randomUUID()}`;
  return parseSignals(
    await fetchJson(`https://openapi.gmgn.ai/v1/market/token_signal?${query}`, {
      method: 'POST',
      headers: { 'X-APIKEY': apiKey },
      body: { chain: 'sol', groups: types.map((type) => ({ signal_type: [type] })) },
      retries: 0,
    }),
  );
}

const BLOCK_SEC = 300;

/** Segundos para esperar depois de um erro da API; 0 = pode tentar na próxima volta. */
export function gmgnWaitSec(err: unknown, now: number): number {
  if (!(err instanceof HttpError)) return 0;
  if (err.status === 401 || err.status === 403) return BLOCK_SEC;
  if (err.status !== 429) return 0;
  const resetAt = Number(/"reset_at":\s*(\d+)/.exec(err.message)?.[1]);
  return resetAt > now ? Math.min(resetAt - now + 1, 2 * BLOCK_SEC) : BLOCK_SEC;
}
