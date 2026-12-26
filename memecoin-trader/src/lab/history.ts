import { z } from 'zod';
import { MAX_TX_VERSION, type RpcCall } from '../chains/solana/rpc.js';
import { cleanLabel } from '../format.js';
import { fetchJson } from '../http.js';
import { WSOL } from './events.js';

/**
 * Passado público de um token, sem chave: graduações pela rede, velas de um
 * minuto e trades grandes pelo Jupiter. É o que permite testar regra de muitas
 * horas num computador que desliga: o que foi perdido dá para ler depois.
 */

export interface Migration {
  signature: string;
  ts: number;
}

export interface GraduatedToken {
  mint: string;
  symbol: string;
  createdTs: number;
  graduatedTs: number;
  /** Tem link do X no metadado. */
  hasX: boolean;
}

export interface Candle {
  /** Começo do minuto. */
  ts: number;
  /** SOL por token. */
  close: number;
  volSol: number;
}

export interface BigTrade {
  ts: number;
  sol: number;
  /** Preço médio do trade, em SOL por token. */
  price: number;
}

/** Espaça as chamadas a uma fonte gratuita. */
function pace(gapMs: number): () => Promise<void> {
  let next = 0;
  return async () => {
    const at = Math.max(Date.now(), next);
    next = at + gapMs;
    await new Promise((r) => setTimeout(r, at - Date.now()));
  };
}
/** Neste ritmo, horas seguidas lendo gráficos e trades não deram nenhum HTTP 429. */
const jupiterTurn = pace(350);
/** A busca de tokens tem limite próprio: 5 chamadas a cada 10s. */
const searchTurn = pace(2_100);
const rpcTurn = pace(300);

/** Carteira do pump.fun que assina toda migração para o PumpSwap. */
const MIGRATOR = '39azUYFWPz3VHgKCf3VChUwbpURdCHRxjWVowf5jUJjg';
const PAGE = 1000;

export interface MigrationPage {
  /** Só as que deram certo, da mais nova para a mais antiga. */
  found: Migration[];
  newest: string | null;
  /** Continue daqui (`before`). null = chegou ao fim. */
  older: string | null;
}

/** Uma página de migrações entre `before` e `until`, sem passar de `since`. */
export async function readMigrations(
  rpc: RpcCall,
  { before, until, since }: { before: string | null; until: string | null; since: number },
): Promise<MigrationPage> {
  await rpcTurn();
  const page =
    (await rpc<{ signature: string; blockTime: number | null; err: unknown }[]>('getSignaturesForAddress', [
      MIGRATOR,
      { limit: PAGE, ...(before && { before }), ...(until && { until }) },
    ])) ?? [];
  const last = page.at(-1);
  return {
    found: page
      .filter((s) => s.err === null && (s.blockTime ?? 0) >= since)
      .map((s) => ({ signature: s.signature, ts: s.blockTime! })),
    newest: page[0]?.signature ?? null,
    older: last && page.length === PAGE && (last.blockTime ?? 0) >= since ? last.signature : null,
  };
}

/** Tokens de uma migração. null = o nó não tem essa transação; vazio = ela não migrou nada. */
export async function readMigratedMints(rpc: RpcCall, signature: string): Promise<string[] | null> {
  await rpcTurn();
  const tx = await rpc<{ meta: { postTokenBalances?: { mint: string }[] } | null }>('getTransaction', [
    signature,
    { encoding: 'json', maxSupportedTransactionVersion: MAX_TX_VERSION, commitment: 'confirmed' },
  ]);
  if (!tx) return null;
  const mints = new Set((tx.meta?.postTokenBalances ?? []).map((b) => b.mint));
  mints.delete(WSOL);
  return [...mints];
}

async function jupiter(url: string, turn = jupiterTurn): Promise<unknown> {
  await turn();
  return fetchJson(url, { timeoutMs: 15_000 });
}

const seconds = (iso: string): number => Date.parse(iso) / 1000;

const tokenSchema = z.object({
  id: z.string(),
  symbol: z.string().nullish(),
  twitter: z.string().nullish(),
  createdAt: z.string().nullish(),
  graduatedAt: z.string(),
  firstPool: z.object({ createdAt: z.string().nullish() }).nullish(),
});

/** Exportada para teste. Quem ainda não graduou, ou veio sem data, fica de fora. */
export function parseTokens(raw: unknown): GraduatedToken[] {
  return z.array(z.unknown()).parse(raw).flatMap((item) => {
    const { data } = tokenSchema.safeParse(item);
    const created = data?.firstPool?.createdAt ?? data?.createdAt;
    if (!data || !created) return [];
    const token = {
      mint: data.id,
      symbol: cleanLabel(data.symbol ?? '?', 12),
      createdTs: seconds(created),
      graduatedTs: seconds(data.graduatedAt),
      hasX: Boolean(data.twitter),
    };
    return Number.isFinite(token.createdTs) && Number.isFinite(token.graduatedTs) ? [token] : [];
  });
}

/** Até 100 tokens por chamada: peça vários de uma vez. */
export async function readTokens(mints: readonly string[]): Promise<GraduatedToken[]> {
  return parseTokens(await jupiter(`https://lite-api.jup.ag/tokens/v2/search?query=${mints.join(',')}`, searchTurn));
}

const candlesSchema = z.object({
  candles: z.array(z.object({ time: z.number(), close: z.coerce.number(), volume: z.coerce.number() })),
});

/** Exportada para teste. */
export function parseCandles(raw: unknown): Candle[] {
  return candlesSchema
    .parse(raw)
    .candles.filter((c) => c.close > 0)
    .map((c) => ({ ts: c.time, close: c.close, volSol: c.volume }))
    .sort((a, b) => a.ts - b.ts);
}

/** Velas de um minuto que começam até `toTs`. Minuto sem trade não tem vela. */
export async function readCandles(mint: string, fromTs: number, toTs: number): Promise<Candle[]> {
  const count = Math.min(10_000, Math.ceil((toTs - fromTs) / 60) + 2);
  const query = `interval=1_MINUTE&to=${Math.floor(toTs) * 1000}&candles=${count}&type=price&quote=native`;
  return parseCandles(await jupiter(`https://datapi.jup.ag/v2/charts/${mint}?${query}`)).filter((c) => c.ts <= toTs);
}

const tradesSchema = z.object({
  txs: z.array(z.object({ timestamp: z.string(), nativeVolume: z.coerce.number(), amount: z.coerce.number() })),
});

/** Exportada para teste. */
export function parseTrades(raw: unknown): BigTrade[] {
  return tradesSchema
    .parse(raw)
    .txs.filter((t) => t.amount > 0 && t.nativeVolume > 0)
    .map((t) => ({ ts: seconds(t.timestamp), sol: t.nativeVolume, price: t.nativeVolume / t.amount }))
    .sort((a, b) => a.ts - b.ts);
}

/** O Jupiter devolve no máximo isto por consulta. */
export const TRADES_PER_READ = 30;

/** As PRIMEIRAS compras a partir de `minUsd`: a que dá o alarme é a primeira. */
export async function readBigBuys(mint: string, minUsd: number): Promise<BigTrade[]> {
  const query = `types=buy&minUsdVolume=${Math.floor(minUsd)}&dir=asc`;
  return parseTrades(await jupiter(`https://datapi.jup.ag/v1/txs/${mint}?${query}`));
}

/** As ÚLTIMAS vendas a partir de `minUsd`: depois de uma derrubada ninguém mais vende grande. */
export async function readBigSells(mint: string, minUsd: number): Promise<BigTrade[]> {
  const query = `types=sell&minUsdVolume=${Math.floor(minUsd)}`;
  return parseTrades(await jupiter(`https://datapi.jup.ag/v1/txs/${mint}?${query}`));
}
