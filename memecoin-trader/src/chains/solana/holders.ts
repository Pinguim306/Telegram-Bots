import { PublicKey } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from './mint.js';
import type { RpcCall } from './rpc.js';

/**
 * Quem segura o token, com o DONO de cada conta.
 *
 * `getTokenLargestAccounts` é bloqueado no RPC público padrão (429 em toda
 * chamada), e a falha virava "distribuição indisponível": +8 pontos de risco e
 * a compra seguia. Aconteceu em 92 de 92 tokens de curve aprovados em paper
 * nesse RPC. `getProgramAccounts` filtrado pelo mint funciona
 * lá, traz TODOS os holders e já vem com o dono; o método antigo fica de reserva.
 */

export interface HolderAccount {
  /** Conta de token. */
  address: string;
  /** Carteira dona da conta. */
  owner: string;
  raw: bigint;
}

export interface HolderList {
  /** Contas com saldo, da maior para a menor. */
  accounts: HolderAccount[];
  /** true = lista inteira; false = só as 20 maiores. */
  complete: boolean;
}

/** Dono (32 bytes) + saldo (u64), no layout comum ao SPL Token e ao Token-2022. */
const OWNER_AMOUNT = { offset: 32, length: 40 };
/** Conta do SPL Token tem tamanho fixo; no Token-2022 varia com as extensões. */
const SPL_ACCOUNT_SIZE = 165;

export function parseOwnerAmount(base64: string): { owner: string; raw: bigint } | null {
  const data = Buffer.from(base64, 'base64');
  if (data.length < OWNER_AMOUNT.length) return null;
  return {
    owner: new PublicKey(data.subarray(0, 32)).toBase58(),
    raw: data.readBigUInt64LE(32),
  };
}

type EncodedAccount = { data: [string, string] } | null;

function toList(rows: { address: string; account: EncodedAccount }[], complete: boolean): HolderList {
  const accounts: HolderAccount[] = [];
  for (const { address, account } of rows) {
    const parsed = account ? parseOwnerAmount(account.data[0]) : null;
    if (parsed && parsed.raw > 0n) accounts.push({ address, ...parsed });
  }
  accounts.sort((a, b) => (a.raw > b.raw ? -1 : a.raw < b.raw ? 1 : 0));
  return { accounts, complete };
}

/** null = nenhuma das duas consultas respondeu. */
export async function readHolders(
  rpc: RpcCall,
  mint: string,
  token2022: boolean,
): Promise<HolderList | null> {
  try {
    const rows = await rpc<{ pubkey: string; account: EncodedAccount }[]>('getProgramAccounts', [
      token2022 ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID,
      {
        encoding: 'base64',
        commitment: 'confirmed',
        dataSlice: OWNER_AMOUNT,
        filters: [
          { memcmp: { offset: 0, bytes: mint } },
          ...(token2022 ? [] : [{ dataSize: SPL_ACCOUNT_SIZE }]),
        ],
      },
    ]);
    if (rows && rows.length > 0) {
      return toList(rows.map((r) => ({ address: r.pubkey, account: r.account })), true);
    }
  } catch {
    // Provedor sem getProgramAccounts: tenta as 20 maiores.
  }
  try {
    const largest = await rpc<{ value: { address: string }[] }>('getTokenLargestAccounts', [
      mint,
      { commitment: 'confirmed' },
    ]);
    const addresses = largest?.value.map((a) => a.address) ?? [];
    if (addresses.length === 0) return null;
    const infos = await rpc<{ value: EncodedAccount[] }>('getMultipleAccounts', [
      addresses,
      { encoding: 'base64', commitment: 'confirmed', dataSlice: OWNER_AMOUNT },
    ]);
    if (!infos) return null;
    return toList(addresses.map((address, i) => ({ address, account: infos.value[i] ?? null })), false);
  } catch {
    return null;
  }
}
