import { PublicKey, type Connection } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { computeTxFill } from '../src/chains/solana/index.js';
import { curveAddress, parseCurveAccount, type CurveState } from '../src/chains/solana/pumpcurve.js';
import { isNoRouteError } from '../src/chains/solana/pumpportal-trade.js';
import {
  canonicalPoolAddress,
  parsePumpswapPool,
  PumpPricer,
  pumpswapBuyOut,
  pumpswapSellOut,
} from '../src/chains/solana/pumpprice.js';
import { CurveScreener } from '../src/chains/solana/watchlist.js';
import { repriceSnap, spotToUsd } from '../src/snapshot.js';
import type { Candidate, PairSnapshot } from '../src/types.js';

const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const MINT_A = '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs';
const MINT_B = '9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E';

function curveData(o: { vt?: bigint; vs?: bigint; rs?: bigint; complete?: boolean; mayhem?: boolean; quote?: string } = {}) {
  const data = Buffer.alloc(151);
  data.writeBigUInt64LE(o.vt ?? 600_000_000_000_000n, 8);
  data.writeBigUInt64LE(o.vs ?? 53_650_000_000n, 16);
  data.writeBigUInt64LE(320_000_000_000_000n, 24);
  data.writeBigUInt64LE(o.rs ?? 23_650_000_000n, 32);
  data.writeUInt8(o.complete ? 1 : 0, 48);
  data.writeUInt8(o.mayhem ? 1 : 0, 81);
  if (o.quote) new PublicKey(o.quote).toBuffer().copy(data, 83);
  return data;
}

const vault = (n: number) => new PublicKey(Buffer.alloc(32, n));

function poolData(virtualQuote: bigint) {
  const data = Buffer.alloc(300);
  new PublicKey(WSOL).toBuffer().copy(data, 75);
  vault(1).toBuffer().copy(data, 139);
  vault(2).toBuffer().copy(data, 171);
  data.writeBigInt64LE(virtualQuote, 245);
  data.writeBigInt64LE(virtualQuote < 0n ? -1n : 0n, 253);
  return data;
}

function tokenAccount(amount: bigint) {
  const data = Buffer.alloc(165);
  data.writeBigUInt64LE(amount, 64);
  return data;
}

function fakeConn(accounts: Record<string, Buffer>) {
  const calls: number[] = [];
  const conn = {
    getMultipleAccountsInfo: async (keys: PublicKey[]) => {
      calls.push(keys.length);
      return keys.map((k) => (accounts[k.toBase58()] ? { data: accounts[k.toBase58()] } : null));
    },
  } as unknown as Connection;
  return { conn, calls };
}

describe('conta da bonding curve', () => {
  it('lê mayhem e a moeda de cotação; conta antiga (curta) vale normal em SOL', () => {
    expect(parseCurveAccount(curveData({ mayhem: true }))!.mayhem).toBe(true);
    expect(parseCurveAccount(curveData())!.solQuoted).toBe(true);
    expect(parseCurveAccount(curveData({ quote: WSOL }))!.solQuoted).toBe(true);
    expect(parseCurveAccount(curveData({ quote: USDC }))!.solQuoted).toBe(false);
    const old = parseCurveAccount(curveData({ mayhem: true, quote: USDC }).subarray(0, 81))!;
    expect(old).toMatchObject({ mayhem: false, solQuoted: true });
  });
});

describe('PumpPricer', () => {
  it('precifica curve e pumpswap na mesma leitura, já com taxa e impacto', async () => {
    const pool = canonicalPoolAddress(MINT_B);
    const { conn } = fakeConn({
      [curveAddress(MINT_A).toBase58()]: curveData(),
      [curveAddress(MINT_B).toBase58()]: curveData({ complete: true }),
      [pool.toBase58()]: poolData(-5_000_000_000n),
      [vault(1).toBase58()]: tokenAccount(200_000_000_000_000n),
      [vault(2).toBase58()]: tokenAccount(105_000_000_000n),
    });
    const pricer = new PumpPricer(conn);
    const sells = await pricer.quoteSells([
      { mint: MINT_A, tokensQty: 1_000_000 },
      { mint: MINT_B, tokensQty: 1_000_000 },
    ]);
    // Curve: 53,65 × 1M / (600M + 1M) × 0,9875.
    expect(sells.get(MINT_A)!).toBeCloseTo((53.65 / 601) * 0.9875, 7);
    // Pool: a reserva efetiva é 105 − 5 = 100 SOL, não o saldo cheio do vault.
    expect(sells.get(MINT_B)!).toBeCloseTo((100 / 201) * 0.9875, 7);
    const spot = await pricer.spotPrices([MINT_A, MINT_B]);
    expect(spot.get(MINT_B)!).toBeCloseTo(100 / 200e6, 15);
  });

  it('comprar e vender em seguida custa as duas taxas', async () => {
    const tokens = pumpswapBuyOut(200_000_000_000_000n, 100_000_000_000n, 250_000_000n);
    const net = (250_000_000n * 9875n) / 10_000n;
    const back = pumpswapSellOut(200_000_000_000_000n - tokens, 100_000_000_000n + net, tokens);
    expect(1 - Number(back) / 250_000_000).toBeCloseTo(0.0248, 3);
  });

  it('não inventa preço: curve em outra moeda e token desconhecido ficam de fora', async () => {
    const { conn } = fakeConn({ [curveAddress(MINT_A).toBase58()]: curveData({ quote: USDC }) });
    const pricer = new PumpPricer(conn);
    expect((await pricer.spotPrices([MINT_A, MINT_B])).size).toBe(0);
    expect(await pricer.quoteBuy(MINT_B, 0.1)).toBeNull();
  });

  it('reserva virtual negativa de 128 bits é lida com sinal', () => {
    expect(parsePumpswapPool(poolData(-123_456_789n))!.virtualQuoteReserves).toBe(-123_456_789n);
    expect(parsePumpswapPool(poolData(42n))!.virtualQuoteReserves).toBe(42n);
  });
});

describe('CurveScreener', () => {
  const cand = (mint: string): Candidate => ({ mint, symbol: mint, sources: ['pp-new'] });
  const curve = (mcapSol: number, o: Partial<CurveState> = {}): CurveState => {
    const vs = Math.sqrt(mcapSol * 32.19);
    return {
      virtualSolReserves: BigInt(Math.round(vs * 1e9)),
      virtualTokenReserves: BigInt(Math.round((32190 / vs) * 1e12)),
      realTokenReserves: 1n,
      realSolReserves: BigInt(Math.round((vs - 30) * 1e9)),
      complete: false,
      mayhem: false,
      solQuoted: true,
      ...o,
    };
  };

  function setup(curves: Record<string, CurveState>, rules = {}) {
    let now = 0;
    const reads: string[][] = [];
    const screener = new CurveScreener(
      async (mints) => {
        reads.push(mints);
        return new Map(mints.flatMap((m) => (curves[m] ? [[m, curves[m]!]] : [])));
      },
      () => ({ minMarketCapUsd: 4_000, solUsd: 60, vetoMayhem: true, ...rules }),
      () => now,
    );
    return { screener, reads, advance: (ms: number) => (now += ms) };
  }

  it('só passa quem está perto da faixa, graduou — e nunca mayhem ou curve sem SOL', async () => {
    // Piso: $4.000 / $60 × 0,7 = 46,7 SOL de market cap.
    const { screener } = setup({
      frio: curve(30),
      quente: curve(80),
      graduado: curve(400, { complete: true }),
      mayhem: curve(200, { mayhem: true }),
      usdc: curve(200, { solQuoted: false }),
    });
    const out = await screener.screen(['frio', 'quente', 'graduado', 'mayhem', 'usdc', 'sumido'].map(cand));
    expect(out.map((c) => c.mint)).toEqual(['quente', 'graduado']);
  });

  it('operador que desliga o veto de mayhem volta a ver essas moedas', async () => {
    const { screener } = setup({ m: curve(200, { mayhem: true }) }, { vetoMayhem: false });
    expect(await screener.screen([cand('m')])).toHaveLength(1);
  });

  it('relê as quentes sempre e as mortas raramente; a que esquenta tarde é encontrada', async () => {
    const curves: Record<string, CurveState> = { morta: curve(28.5), quente: curve(80) };
    const { screener, reads, advance } = setup(curves);
    const list = [cand('morta'), cand('quente')];
    await screener.screen(list);
    advance(15_000);
    await screener.screen(list);
    expect(reads[1]).toEqual(['quente']);
    curves.morta = curve(90);
    advance(300_000);
    expect((await screener.screen(list)).map((c) => c.mint)).toEqual(['morta', 'quente']);
  });
});

describe('repriceSnap', () => {
  const snap = {
    priceUsd: 0.001, priceNative: 0.00001, marketCapUsd: 10_000, fdvUsd: null, quoteSymbol: 'SOL',
    change5mPct: 20, change1hPct: 100, change6hPct: 0, change24hPct: 0,
  } as unknown as PairSnapshot;

  it('corrige market cap e variações junto com o preço', () => {
    const real = repriceSnap(snap, 0.0006);
    expect(real.marketCapUsd).toBeCloseTo(6_000, 6);
    expect(real.fdvUsd).toBeNull();
    expect(real.change5mPct).toBeCloseTo(-28, 6);
    expect(real.change1hPct).toBeCloseTo(20, 6);
  });

  it('par em SOL usa a razão do próprio snapshot — a cotação do SOL não vira variação', () => {
    expect(spotToUsd(snap, 0.00001, 999)).toBeCloseTo(0.001, 12);
    expect(spotToUsd({ ...snap, quoteSymbol: 'USDC' }, 0.00001, 60)).toBeCloseTo(0.0006, 12);
  });
});

describe('fill medido na transação', () => {
  const token = (accountIndex: number, amount: string) => ({
    accountIndex, mint: 'M', owner: 'EU', uiTokenAmount: { amount, decimals: 6, uiAmount: null },
  });

  it('compra: o custo inclui a taxa de rede e exclui o aluguel da conta', () => {
    const fill = computeTxFill(
      {
        preBalances: [1_000_000_000, 0, 5],
        postBalances: [797_760_720, 2_039_280, 200_000_005],
        preTokenBalances: [],
        postTokenBalances: [token(1, '5000000'), { ...token(2, '99'), owner: 'POOL' }],
      },
      ['EU', 'CONTA', 'POOL'], 'EU', 'M',
    )!;
    expect(fill.solDelta).toBeCloseTo(-0.2002, 9);
    expect(fill.tokenDeltaRaw).toBe(5_000_000n);
  });

  it('venda: SOL líquido e tokens que saíram', () => {
    const fill = computeTxFill(
      {
        preBalances: [500_000_000, 2_039_280],
        postBalances: [649_800_000, 2_039_280],
        preTokenBalances: [token(1, '5000000')],
        postTokenBalances: [token(1, '0')],
      },
      ['EU', 'CONTA'], 'EU', 'M',
    )!;
    expect(fill.solDelta).toBeCloseTo(0.1498, 9);
    expect(fill.tokenDeltaRaw).toBe(-5_000_000n);
  });
});

describe('isNoRouteError', () => {
  it('TOKEN_NOT_TRADABLE cai no fallback; erro de rede não', () => {
    expect(isNoRouteError(new Error('HTTP 400 em x: {"errorCode":"TOKEN_NOT_TRADABLE"}'))).toBe(true);
    expect(isNoRouteError(new Error('HTTP 429 em x'))).toBe(false);
  });
});
