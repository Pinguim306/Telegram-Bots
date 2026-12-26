import { afterEach, describe, expect, it, vi } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { parseOwnerAmount, readHolders } from '../src/chains/solana/holders.js';
import { HISTORY_LIMIT, analyzeHolderLinkage } from '../src/chains/solana/linkage.js';
import { createRpc, type RpcCall } from '../src/chains/solana/rpc.js';

const MINT = '8pvFk4RnLBBWvQTnc246aAydWCTRHemL5A1RpvMWpump';
const key = (n: number): string => new PublicKey(new Uint8Array(32).fill(n)).toBase58();

/** Conta de token já recortada pelo dataSlice: dono (32) + saldo (u64). */
function slice(owner: string, raw: bigint): { data: [string, string] } {
  const data = Buffer.alloc(40);
  new PublicKey(owner).toBuffer().copy(data);
  data.writeBigUInt64LE(raw, 32);
  return { data: [data.toString('base64'), 'base64'] };
}

/** RPC falso: responde pelo método; Error = a chamada falha. */
function fakeRpc(handlers: Record<string, (params: any[]) => unknown>): RpcCall & { calls: string[] } {
  const calls: string[] = [];
  const rpc = async (method: string, params: unknown[]) => {
    calls.push(method);
    const result = handlers[method]?.(params as any[]) ?? null;
    if (result instanceof Error) throw result;
    return result;
  };
  return Object.assign(rpc as RpcCall, { calls });
}

describe('readHolders', () => {
  it('lista todos os holders com dono, do maior para o menor, sem contas vazias', async () => {
    const rpc = fakeRpc({
      getProgramAccounts: () => [
        { pubkey: 'A', account: slice(key(1), 5n) },
        { pubkey: 'B', account: slice(key(2), 0n) },
        { pubkey: 'C', account: slice(key(3), 90n) },
      ],
    });
    const list = (await readHolders(rpc, MINT, true))!;
    expect(list.complete).toBe(true);
    expect(list.accounts).toEqual([
      { address: 'C', owner: key(3), raw: 90n },
      { address: 'A', owner: key(1), raw: 5n },
    ]);
  });

  it('provedor sem getProgramAccounts cai para as 20 maiores contas', async () => {
    const rpc = fakeRpc({
      getProgramAccounts: () => new Error('bloqueado'),
      getTokenLargestAccounts: () => ({ value: [{ address: 'A' }, { address: 'B' }] }),
      getMultipleAccounts: () => ({ value: [slice(key(1), 7n), null] }),
    });
    const list = (await readHolders(rpc, MINT, false))!;
    expect(list.complete).toBe(false);
    expect(list.accounts).toEqual([{ address: 'A', owner: key(1), raw: 7n }]);
  });

  it('as duas consultas falhando devolve null, nunca uma lista vazia', async () => {
    const rpc = fakeRpc({
      getProgramAccounts: () => new Error('429'),
      getTokenLargestAccounts: () => new Error('429'),
    });
    expect(await readHolders(rpc, MINT, true)).toBeNull();
  });

  it('conta ilegível é ignorada', () => {
    expect(parseOwnerAmount(Buffer.alloc(10).toString('base64'))).toBeNull();
  });
});

describe('analyzeHolderLinkage', () => {
  const holders = Array.from({ length: 5 }, (_, i) => ({ address: `conta${i}`, owner: `dono${i}`, raw: 10n }));
  const opts = { topN: 10, slotTolerance: 2 };
  const old = Array.from({ length: HISTORY_LIMIT }, (_, i) => ({ signature: `v${i}`, slot: 1000 - i }));

  it('lê transação v1 e conta bundle, carteira-mãe e descartáveis', async () => {
    const rpc = fakeRpc({
      getSignaturesForAddress: ([address]) => {
        if (address.startsWith('conta')) return [{ signature: 's', slot: address === 'conta4' ? 900 : 500 }];
        return address === 'dono0' || address === 'dono1' ? old : [{ signature: address, slot: 400 }];
      },
      getTransaction: ([signature, options]) =>
        options.maxSupportedTransactionVersion >= 1
          ? { version: 1, transaction: { message: { accountKeys: [{ pubkey: 'mae' }, { pubkey: signature }] } } }
          : new Error('Transaction version (1) is not supported'),
    });
    expect(await analyzeHolderLinkage(rpc, holders, opts)).toEqual({
      checkedWallets: 5,
      sameSlotCluster: 4,
      sharedFunderCluster: 3,
      freshWallets: 3,
    });
  });

  it('uma transação ilegível só perde a carteira-mãe dela, não a análise toda', async () => {
    const rpc = fakeRpc({
      getSignaturesForAddress: ([address]) => [{ signature: address, slot: 500 }],
      getTransaction: ([signature]) =>
        signature === 'dono0'
          ? new Error('timeout')
          : { transaction: { message: { accountKeys: [{ pubkey: 'mae' }] } } },
    });
    const report = (await analyzeHolderLinkage(rpc, holders, opts))!;
    expect(report.sharedFunderCluster).toBe(4);
    expect(report.freshWallets).toBe(5);
  });

  it('RPC que não responde a maioria dos históricos vira null, não "nenhuma descartável"', async () => {
    const rpc = fakeRpc({
      getSignaturesForAddress: ([address]) =>
        address === 'dono0' || address.startsWith('conta') ? old : new Error('429'),
    });
    expect(await analyzeHolderLinkage(rpc, holders, opts)).toBeNull();
  });

  it('menos de 3 holders: não há o que ligar', async () => {
    expect(await analyzeHolderLinkage(fakeRpc({}), holders.slice(0, 2), opts)).toBeNull();
  });
});

describe('createRpc', () => {
  afterEach(() => vi.unstubAllGlobals());
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

  it('endpoint que recusa passa para o próximo', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply(429, { error: { message: 'Too many requests' } }))
      .mockResolvedValueOnce(reply(200, { result: 42 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await createRpc(['https://a', 'https://b'])('getSlot', [])).toBe(42);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(['https://a', 'https://b']);
  });

  it('o erro nunca carrega a URL, que costuma ter a chave de API', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('falhou em https://rpc.exemplo/?api-key=SEGREDO')),
    );
    const err = await createRpc(['https://rpc.exemplo/?api-key=SEGREDO'], { retries: 0 })('getSlot', []).catch(
      (e: Error) => e.message,
    );
    expect(err).toContain('getSlot');
    expect(err).not.toContain('SEGREDO');
  });
});
