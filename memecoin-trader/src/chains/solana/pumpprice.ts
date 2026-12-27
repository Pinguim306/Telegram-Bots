import { PublicKey, type AccountInfo, type Connection } from '@solana/web3.js';
import {
  PUMP_PROGRAM_ID,
  curveAddress,
  curveSellSolOut,
  parseCurveAccount,
  curveBuyTokensOut,
  type CurveState,
} from './pumpcurve.js';
import type { SwapPricer } from '../../types.js';

/**
 * Preço EXECUTÁVEL do pump.fun lido direto da rede, em lote: bonding curve e
 * pool do pumpswap, com uma chamada de RPC para todas as posições.
 *
 * Existe porque a saída era decidida uma vez por tick de 15s, com uma quote
 * HTTP por posição. Nos 53 trades reais do bot a mediana de permanência foi de
 * 39s, e a perda média ficou em -23% com stop de -12%: na velocidade dessas
 * moedas, 15s é o trade inteiro. Ler reservas é barato o bastante para vigiar
 * a cada poucos segundos sem encostar no limite da Jupiter.
 */

export const PUMPSWAP_PROGRAM_ID = new PublicKey('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA');
const WSOL = new PublicKey('So11111111111111111111111111111111111111112');

/** Limite do RPC público por chamada de getMultipleAccounts. */
const BATCH = 100;

const LAMPORTS = 1e9;
/** Todo token do pump.fun nasce com 6 casas decimais. */
const TOKEN_UNIT = 1e6;

/** Contas de um pool do pumpswap que mudam a cada trade ou definem o preço. */
export interface PumpswapPool {
  baseVault: string;
  quoteVault: string;
  quoteMint: string;
  mayhem: boolean;
  /**
   * Ajuste COM SINAL das reservas de quote. Desde set/2026 fica negativo: as
   * taxas retidas no vault não são liquidez, e ignorá-las superestima o preço.
   */
  virtualQuoteReserves: bigint;
}

/** Endereço do pool canônico (o que a graduação cria) de um mint. */
export function canonicalPoolAddress(mint: string): PublicKey {
  const base = new PublicKey(mint);
  const [authority] = PublicKey.findProgramAddressSync(
    [Buffer.from('pool-authority'), base.toBuffer()],
    PUMP_PROGRAM_ID,
  );
  const index = Buffer.alloc(2); // índice 0, u16 little-endian
  const [pool] = PublicKey.findProgramAddressSync(
    [Buffer.from('pool'), index, authority.toBuffer(), base.toBuffer(), WSOL.toBuffer()],
    PUMPSWAP_PROGRAM_ID,
  );
  return pool;
}

function readI128LE(data: Buffer, offset: number): bigint {
  const low = data.readBigUInt64LE(offset);
  const high = data.readBigInt64LE(offset + 8);
  return (high << 64n) + low;
}

/**
 * Layout (Anchor): discriminator(8) + bump(1) + index(2) + creator(32) +
 * baseMint(32) + quoteMint(32) + lpMint(32) + baseVault(32) + quoteVault(32) +
 * lpSupply(8) + coinCreator(32) + mayhem(1) + cashback(1) + virtualQuote(i128).
 * Pools antigos são mais curtos: os campos que faltam valem zero.
 */
export function parsePumpswapPool(data: Buffer): PumpswapPool | null {
  if (data.length < 211) return null;
  const key = (offset: number): string => new PublicKey(data.subarray(offset, offset + 32)).toBase58();
  return {
    quoteMint: key(75),
    baseVault: key(139),
    quoteVault: key(171),
    mayhem: data.length > 243 && data.readUInt8(243) !== 0,
    virtualQuoteReserves: data.length >= 261 ? readI128LE(data, 245) : 0n,
  };
}

/** Saldo (u64 no offset 64) de uma conta de token SPL ou Token-2022. */
export function parseTokenAmount(data: Buffer): bigint | null {
  return data.length >= 72 ? data.readBigUInt64LE(64) : null;
}

const BPS = 10_000n;
/** Taxa total do pumpswap para market cap baixo: 1,25% por lado (tabela on-chain). */
const PUMPSWAP_FEE_BPS = 125n;

/** Venda de `tokensRaw` num pool x·y=k, taxa descontada. Pura, exportada para teste. */
export function pumpswapSellOut(baseReserve: bigint, quoteReserve: bigint, tokensRaw: bigint): bigint {
  if (tokensRaw <= 0n || baseReserve <= 0n || quoteReserve <= 0n) return 0n;
  const gross = (quoteReserve * tokensRaw) / (baseReserve + tokensRaw);
  return (gross * (BPS - PUMPSWAP_FEE_BPS)) / BPS;
}

/** Compra de `lamports` num pool x·y=k, taxa descontada antes. Pura, exportada para teste. */
export function pumpswapBuyOut(baseReserve: bigint, quoteReserve: bigint, lamports: bigint): bigint {
  if (lamports <= 0n || baseReserve <= 0n || quoteReserve <= 0n) return 0n;
  const net = (lamports * (BPS - PUMPSWAP_FEE_BPS)) / BPS;
  return (baseReserve * net) / (quoteReserve + net);
}

/** Reservas efetivas de um mint, na curve ou no pool. */
type Market = { curve: CurveState } | { base: bigint; quote: bigint };

/** Leitor com cache do que é imutável (endereços e vaults do pool). */
export class PumpPricer implements SwapPricer {
  private readonly pools = new Map<string, { address: PublicKey; pool: PumpswapPool }>();

  /** `batch`: contas por chamada. Nó gratuito pode aceitar menos que o padrão da rede. */
  constructor(
    private readonly conn: Connection,
    private readonly batch = BATCH,
  ) {}

  private async accounts(keys: PublicKey[]): Promise<(AccountInfo<Buffer> | null)[]> {
    const out: (AccountInfo<Buffer> | null)[] = [];
    for (let i = 0; i < keys.length; i += this.batch) {
      out.push(...(await this.conn.getMultipleAccountsInfo(keys.slice(i, i + this.batch), 'processed')));
    }
    return out;
  }

  /** Estado das curves de vários mints. Ausente do mapa = sem conta ou ilegível. */
  async curves(mints: string[]): Promise<Map<string, CurveState>> {
    const infos = await this.accounts(mints.map(curveAddress));
    const out = new Map<string, CurveState>();
    infos.forEach((info, i) => {
      const state = info ? parseCurveAccount(info.data) : null;
      if (state) out.set(mints[i]!, state);
    });
    return out;
  }

  /**
   * Reservas de cada mint. Fora do mapa = não dá para precificar por aqui
   * (outra DEX ou par que não é SOL). Quem chama cai para a quote da Jupiter e,
   * por último, para o indexador.
   */
  private async markets(mints: string[]): Promise<Map<string, Market>> {
    const out = new Map<string, Market>();
    const curves = await this.curves(mints);
    const graduated: string[] = [];
    for (const mint of mints) {
      const curve = curves.get(mint);
      if (!curve) continue;
      if (curve.complete) graduated.push(mint);
      else if (curve.solQuoted) out.set(mint, { curve });
    }
    if (graduated.length === 0) return out;

    const unknown = graduated.filter((mint) => !this.pools.has(mint));
    if (unknown.length > 0) {
      const addresses = unknown.map(canonicalPoolAddress);
      const infos = await this.accounts(addresses);
      infos.forEach((info, i) => {
        const pool = info ? parsePumpswapPool(info.data) : null;
        if (pool && pool.quoteMint === WSOL.toBase58()) {
          this.pools.set(unknown[i]!, { address: addresses[i]!, pool });
        }
      });
    }

    const ready = graduated.filter((mint) => this.pools.has(mint));
    const infos = await this.accounts(
      ready.flatMap((mint) => {
        const { address, pool } = this.pools.get(mint)!;
        return [address, new PublicKey(pool.baseVault), new PublicKey(pool.quoteVault)];
      }),
    );
    ready.forEach((mint, i) => {
      const [poolInfo, baseInfo, quoteInfo] = infos.slice(i * 3, i * 3 + 3);
      if (!poolInfo || !baseInfo || !quoteInfo) return;
      const pool = parsePumpswapPool(poolInfo.data);
      const base = parseTokenAmount(baseInfo.data);
      const quote = parseTokenAmount(quoteInfo.data);
      if (!pool || base === null || quote === null) return;
      out.set(mint, { base, quote: quote + pool.virtualQuoteReserves });
    });
    return out;
  }

  /** Reservas em SOL e em tokens. Fora do mapa = sem preço por aqui. */
  async reserves(mints: string[]): Promise<Map<string, { vSol: number; vTok: number }>> {
    const out = new Map<string, { vSol: number; vTok: number }>();
    if (mints.length === 0) return out;
    for (const [mint, market] of await this.markets(mints)) {
      const [sol, tokens] =
        'curve' in market
          ? [market.curve.virtualSolReserves, market.curve.virtualTokenReserves]
          : [market.quote, market.base];
      if (sol > 0n && tokens > 0n) out.set(mint, { vSol: Number(sol) / LAMPORTS, vTok: Number(tokens) / TOKEN_UNIT });
    }
    return out;
  }

  async quoteSells(positions: { mint: string; tokensQty: number }[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (positions.length === 0) return out;
    const markets = await this.markets(positions.map((p) => p.mint));
    for (const { mint, tokensQty } of positions) {
      const market = markets.get(mint);
      if (!market) continue;
      const raw = BigInt(Math.floor(tokensQty * TOKEN_UNIT));
      const lamports =
        'curve' in market
          ? curveSellSolOut(market.curve, raw)
          : pumpswapSellOut(market.base, market.quote, raw);
      if (lamports > 0n) out.set(mint, Number(lamports) / LAMPORTS);
    }
    return out;
  }

  async spotPrices(mints: string[]): Promise<Map<string, number>> {
    return new Map([...(await this.reserves(mints))].map(([mint, { vSol, vTok }]) => [mint, vSol / vTok]));
  }

  async quoteBuy(mint: string, solAmount: number): Promise<number | null> {
    const market = (await this.markets([mint])).get(mint);
    if (!market) return null;
    const lamports = BigInt(Math.floor(solAmount * LAMPORTS));
    const raw =
      'curve' in market
        ? curveBuyTokensOut(market.curve, lamports)
        : pumpswapBuyOut(market.base, market.quote, lamports);
    return raw > 0n ? Number(raw) / TOKEN_UNIT : null;
  }
}
