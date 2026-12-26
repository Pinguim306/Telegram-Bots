import { describe, expect, it } from 'vitest';
import type { RpcCall } from '../src/chains/solana/rpc.js';
import { WSOL } from '../src/lab/events.js';
import { parseCandles, parseTokens, parseTrades, readMigratedMints, readMigrations } from '../src/lab/history.js';

const rpc = (reply: (method: string, params: unknown[]) => unknown): RpcCall =>
  (async (method: string, params: unknown[]) => reply(method, params)) as RpcCall;
const sig = (i: number, blockTime: number | null, err: unknown = null) => ({ signature: `s${i}`, blockTime, err });

describe('migrações', () => {
  it('página cheia manda continuar; falhas ficam de fora', async () => {
    const page = Array.from({ length: 1000 }, (_, i) => sig(i, 5_000 - i, i % 2 ? { InstructionError: [] } : null));
    const calls: unknown[] = [];
    const read = await readMigrations(
      rpc((_m, params) => { calls.push(params[1]); return page; }),
      { before: 'x', until: 'y', since: 4_900 },
    );
    expect(calls).toEqual([{ limit: 1000, before: 'x', until: 'y' }]);
    expect(read.found).toHaveLength(51); // 5000, 4998, … 4900
    expect(read.newest).toBe('s0');
    // A última é de antes de `since`: não há por que continuar.
    expect(read.older).toBeNull();
    const more = await readMigrations(rpc(() => page), { before: null, until: null, since: 0 });
    expect(more.older).toBe('s999');
  });

  it('página curta ou vazia é o fim', async () => {
    expect(await readMigrations(rpc(() => [sig(1, 10)]), { before: null, until: null, since: 0 })).toEqual({
      found: [{ signature: 's1', ts: 10 }], newest: 's1', older: null,
    });
    expect(await readMigrations(rpc(() => []), { before: null, until: 'z', since: 0 })).toEqual({
      found: [], newest: null, older: null,
    });
  });

  it('nó sem a transação não é o mesmo que transação sem token', async () => {
    expect(await readMigratedMints(rpc(() => null), 's')).toBeNull();
    expect(await readMigratedMints(rpc(() => ({ meta: null })), 's')).toEqual([]);
    const meta = { postTokenBalances: [{ mint: WSOL }, { mint: 'A' }, { mint: 'A' }] };
    expect(await readMigratedMints(rpc(() => ({ meta })), 's')).toEqual(['A']);
  });
});

describe('leituras do Jupiter', () => {
  it('token: usa a data da primeira pool e ignora quem não graduou', () => {
    const base = { id: 'M', symbol: 'FOLIO', graduatedAt: '2026-12-26T14:26:28Z' };
    const tokens = parseTokens([
      { ...base, twitter: 'https://x.com/a', createdAt: '2026-01-01T00:00:00Z', firstPool: { createdAt: '2026-12-26T14:26:20Z' } },
      { ...base, id: 'N', graduatedAt: undefined },
      { ...base, id: 'O' }, // sem data de criação
      'lixo',
    ]);
    expect(tokens).toEqual([
      { mint: 'M', symbol: 'FOLIO', createdTs: 1798295180, graduatedTs: 1798295188, hasX: true },
    ]);
    expect(() => parseTokens({ error: 'fora do ar' })).toThrow();
  });

  it('velas e trades vêm em ordem, com texto virando número', () => {
    expect(parseCandles({ candles: [
      { time: 120, close: '2e-7', volume: '3.5' }, { time: 60, close: 1e-7, volume: 1 }, { time: 180, close: 0, volume: 1 },
    ] })).toEqual([{ ts: 60, close: 1e-7, volSol: 1 }, { ts: 120, close: 2e-7, volSol: 3.5 }]);
    expect(parseTrades({ txs: [
      { timestamp: '1970-01-01T00:02:00.000Z', nativeVolume: 3, amount: 1_000 },
      { timestamp: '1970-01-01T00:01:00.000Z', nativeVolume: 2, amount: 1_000 },
      { timestamp: '1970-01-01T00:01:00.000Z', nativeVolume: 2, amount: 0 },
    ] })).toEqual([{ ts: 60, sol: 2, price: 0.002 }, { ts: 120, sol: 3, price: 0.003 }]);
    expect(() => parseTrades({ message: 'limite' })).toThrow();
  });
});
