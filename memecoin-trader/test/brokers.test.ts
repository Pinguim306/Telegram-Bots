import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveBroker, PaperBroker } from '../src/brokers.js';
import { loadTraderConfig } from '../src/config.js';
import { openTraderDb, type Db } from '../src/db.js';
import type { JupiterClient } from '../src/chains/solana/jupiter.js';
import type { SolanaChain } from '../src/chains/solana/index.js';
import type { PairSnapshot, SwapPricer } from '../src/types.js';

/**
 * Guardas de custo/segurança da COMPRA no LiveBroker. O ponto central: uma
 * guarda que não consegue rodar não pode virar "pode comprar" em silêncio.
 */

const cfg = loadTraderConfig();
const log = pino({ level: 'silent' });

const snap = {
  mint: 'MintX',
  symbol: 'X',
  name: 'X',
  pairAddress: '',
  dexId: 'pumpfun',
  quoteSymbol: 'SOL',
  priceUsd: 0.001,
  priceNative: null,
  liquidityUsd: null,
  fdvUsd: 20_000,
  marketCapUsd: 20_000,
  vol5mUsd: 0,
  vol1hUsd: 0,
  vol24hUsd: 0,
  buys5m: 0,
  sells5m: 0,
  buys1h: 0,
  sells1h: 0,
  change5mPct: 0,
  change1hPct: 0,
  change6hPct: 0,
  change24hPct: 0,
  ageMin: 10,
  url: null,
} satisfies PairSnapshot;

const fakeChain = {
  getOnchainTokenInfo: async () => ({
    mintAuthorityActive: false,
    freezeAuthorityActive: false,
    token2022: false,
    dangerousExtensions: [],
    taxingExtensions: [],
    decimals: 6,
    supplyRaw: 1_000_000_000_000n,
    supplyUi: 1_000_000,
  }),
  walletAddress: () => 'Wallet1111111111111111111111111111111111111',
} as unknown as SolanaChain;

/** Jupiter falso: a quote de COMPRA funciona; a de VENDA falha como pedido. */
function jupiterWithSellError(sellError: Error) {
  return {
    quote: async (inputMint: string) => {
      const WSOL = 'So11111111111111111111111111111111111111112';
      if (inputMint === WSOL) {
        // compra: rota existe, impacto baixo
        return { inAmount: 100_000_000n, outAmount: 1_000_000n, priceImpactPct: 1 };
      }
      throw sellError; // venda
    },
  } as unknown as JupiterClient;
}

describe('LiveBroker.buy — guardas que não podem falhar abertas', () => {
  it('SEM ROTA DE VENDA (com rota de compra) aborta: é assinatura de honeypot', async () => {
    const broker = new LiveBroker(
      fakeChain,
      jupiterWithSellError(new Error('COULD_NOT_FIND_ANY_ROUTE')),
      cfg.execution,
      log,
    );
    await expect(broker.buy('MintX', 0.1, snap, 200)).rejects.toThrow(/honeypot/i);
  });

  it('NO_ROUTES_FOUND na venda também aborta', async () => {
    const broker = new LiveBroker(
      fakeChain,
      jupiterWithSellError(new Error('NO_ROUTES_FOUND')),
      cfg.execution,
      log,
    );
    await expect(broker.buy('MintX', 0.1, snap, 200)).rejects.toThrow(/honeypot/i);
  });

  it('falha de REDE na quote de venda não é honeypot — segue, sem medir o custo', async () => {
    // Aqui a compra prossegue e morre adiante (sem carteira/RPC de verdade);
    // o que importa é NÃO ter sido barrada como honeypot.
    const broker = new LiveBroker(
      fakeChain,
      jupiterWithSellError(new Error('fetch failed: ETIMEDOUT')),
      cfg.execution,
      log,
    );
    await expect(broker.buy('MintX', 0.1, snap, 200)).rejects.not.toThrow(/honeypot/i);
  });

  it('custo round-trip acima do teto aborta com a conta explícita', async () => {
    const jupiter = {
      quote: async (inputMint: string) => {
        const WSOL = 'So11111111111111111111111111111111111111112';
        if (inputMint === WSOL) return { inAmount: 100_000_000n, outAmount: 1_000_000n, priceImpactPct: 1 };
        // Vender de volta devolve só 80% do que entrou → 20% de pedágio.
        return { inAmount: 1_000_000n, outAmount: 80_000_000n, priceImpactPct: 1 };
      },
    } as unknown as JupiterClient;
    const broker = new LiveBroker(fakeChain, jupiter, cfg.execution, log);
    await expect(broker.buy('MintX', 0.1, snap, 200)).rejects.toThrow(/round-trip/i);
  });
});

describe('LiveBroker — o histórico registra o que aconteceu na carteira', () => {
  const quotes = {
    quote: async (inputMint: string, _out: string, amount: bigint) =>
      inputMint.startsWith('So111')
        ? { inAmount: amount, outAmount: 5_000_000n, priceImpactPct: 1 }
        : { inAmount: amount, outAmount: 98_000_000n, priceImpactPct: 1 },
    swapTransaction: async () => ({ txBase64: 'AA==', lastValidBlockHeight: 1 }),
  } as unknown as JupiterClient;

  function wallet(fill: { solDelta: number; tokenDeltaRaw: bigint } | null) {
    const closed: string[] = [];
    const chain = {
      ...fakeChain,
      tokenBalanceRaw: async () => ({ raw: 5_000_000n, decimals: 6 }),
      signSendAndConfirm: async () => 'sig',
      readFill: async () => fill,
      closeEmptyTokenAccounts: async (mint: string) => {
        closed.push(mint);
        return 0.002;
      },
    } as unknown as SolanaChain;
    return { broker: new LiveBroker(chain, quotes, cfg.execution, log), closed };
  }

  it('compra: usa o gasto e os tokens medidos na transação, não a quote', async () => {
    const { broker } = wallet({ solDelta: -0.1002, tokenDeltaRaw: 4_800_000n });
    const fill = await broker.buy('MintX', 0.1, snap, 200);
    expect(fill.solSpent).toBeCloseTo(0.1002, 9);
    expect(fill.tokensQty).toBeCloseTo(4.8, 9);
    expect(fill.priceUsd).toBeCloseTo((0.1002 * 200) / 4.8, 9);
  });

  it('venda: usa o SOL que chegou; sem leitura da transação, vale a quote', async () => {
    const real = await wallet({ solDelta: 0.081, tokenDeltaRaw: -5_000_000n }).broker.sell('MintX', 5, 100, snap, 200, true);
    expect(real.solReceived).toBeCloseTo(0.081, 9);
    const quoted = await wallet(null).broker.sell('MintX', 5, 100, snap, 200);
    expect(quoted.solReceived).toBeCloseTo(0.098, 9);
  });

  it('só fecha a conta do token quando a venda foi total', async () => {
    const { broker, closed } = wallet({ solDelta: 0.04, tokenDeltaRaw: -2_500_000n });
    await broker.sell('MintX', 5, 50, snap, 200);
    expect(closed).toEqual([]);
    await broker.sell('MintX', 5, 100, snap, 200);
    expect(closed).toEqual(['MintX']);
  });

  it('erro ao fechar a conta não derruba a venda', async () => {
    const { broker } = wallet({ solDelta: 0.09, tokenDeltaRaw: -5_000_000n });
    (broker as unknown as { chain: { closeEmptyTokenAccounts: unknown } }).chain.closeEmptyTokenAccounts =
      async () => {
        throw new Error('rpc fora');
      };
    await expect(broker.sell('MintX', 5, 100, snap, 200)).resolves.toMatchObject({ soldAll: true });
  });
});

describe('LiveBroker — taxa de prioridade via PumpPortal', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('a venda normal paga a taxa menor; a urgente, o teto', async () => {
    const fees: number[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      fees.push(Number((JSON.parse(init.body) as { priorityFee: number }).priorityFee));
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    });
    const chain = {
      ...fakeChain,
      tokenBalanceRaw: async () => ({ raw: 5_000_000n, decimals: 6 }),
      nativeBalanceSol: async () => 1,
      signSendAndConfirm: async () => 'sig',
      readFill: async () => ({ solDelta: 0.09, tokenDeltaRaw: -5_000_000n }),
      closeEmptyTokenAccounts: async () => 0,
    } as unknown as SolanaChain;
    const jupiter = {
      quote: async () => {
        throw new Error('HTTP 400 em x: {"errorCode":"TOKEN_NOT_TRADABLE"}');
      },
    } as unknown as JupiterClient;
    const broker = new LiveBroker(chain, jupiter, cfg.execution, log);
    await broker.sell('MintX', 5, 100, snap, 200, false);
    await broker.sell('MintX', 5, 100, snap, 200, true);
    expect(fees).toEqual([0.0004, 0.002]);
  });
});

describe('PaperBroker — fill pelo preço executável', () => {
  let dir: string;
  let db: Db;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'trader-brokers-'));
    db = openTraderDb(dir);
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const pricer: SwapPricer = {
    quoteBuy: async () => 4_000,
    quoteSells: async (list) => new Map(list.map((p) => [p.mint, 0.09])),
    spotPrices: async () => new Map(),
  };

  it('usa as reservas on-chain e desconta a taxa de rede dos dois lados', async () => {
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing, pricer);
    const buy = await broker.buy('MintX', 0.1, snap, 200);
    expect(buy.tokensQty).toBe(4_000);
    expect(buy.priceUsd).toBeCloseTo(20 / 4_000, 12);
    const sell = await broker.sell('MintX', 4_000, 100, snap, 200);
    expect(sell.solReceived).toBeCloseTo(0.09 - cfg.execution.paperTxFeeSol, 12);
    expect(await broker.balanceSol()).toBeCloseTo(cfg.sizing.paperStartBalanceSol - 0.1 + sell.solReceived, 12);
  });

  it('leitura fora do ar cai para o preço de tela com slippage', async () => {
    const down: SwapPricer = {
      ...pricer,
      quoteBuy: async () => {
        throw new Error('429');
      },
    };
    const broker = new PaperBroker(db, cfg.execution, cfg.sizing, down);
    const buy = await broker.buy('MintX', 0.1, snap, 200);
    expect(buy.priceUsd).toBeCloseTo(snap.priceUsd * (1 + cfg.execution.paperSlippagePct / 100), 12);
  });
});
