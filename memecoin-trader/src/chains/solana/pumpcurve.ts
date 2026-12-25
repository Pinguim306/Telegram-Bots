import { PublicKey, type Connection } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from './mint.js';

/**
 * Bonding curve do pump.fun lida DIRETO da conta on-chain, com a matemática
 * x*y=k reproduzida localmente. Existe por três motivos, todos vindos da
 * análise dos trades reais:
 *
 *  1. MARCA EXECUTÁVEL sem Jupiter: token novo na curve não tem rota no
 *     agregador — sem isso as saídas caíam no preço de indexador (que mente).
 *  2. CHECAGEM DE CUSTO ROUND-TRIP antes de comprar: 17 das 22 perdas do dia
 *     analisado fecharam ALÉM do stop de -12% (média -26%) — grande parte era
 *     custo de entrar+sair de curva rasa, pago sem nunca ter sido medido.
 *  3. A via de compra por fallback (PumpPortal) não tinha NENHUMA checagem de
 *     impacto — a via Jupiter aborta acima de 10%, a fallback comprava cega.
 */

export const PUMP_PROGRAM_ID = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');

/**
 * Taxa do pump.fun por lado do trade: 0,95% do protocolo + 0,30% do criador.
 * Conferida na conta FeeConfig on-chain (dez/2026). O valor antigo (1%)
 * subestimava o custo de ida e volta em meio ponto.
 */
export const PUMP_FEE_BPS = 125n;

export interface CurveState {
  virtualTokenReserves: bigint;
  virtualSolReserves: bigint;
  realTokenReserves: bigint;
  realSolReserves: bigint;
  /** true = curve completou (graduou) — não se negocia mais nela. */
  complete: boolean;
  /**
   * Moeda em "mayhem mode": o programa mexe nas reservas virtuais sem trade
   * nenhum, então x·y=k NÃO vale e o preço pode cair 90% sem ninguém vender.
   */
  mayhem: boolean;
  /**
   * false = curve pareada com outro token (USDC, outra moeda do pump.fun). As
   * "reservas de SOL" estão em outra unidade e não podem virar preço em SOL.
   */
  solQuoted: boolean;
}

const WSOL_MINT = 'So11111111111111111111111111111111111111112';

/** Endereço (PDA) da conta da bonding curve de um mint. */
export function curveAddress(mint: string): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from('bonding-curve'), new PublicKey(mint).toBuffer()],
    PUMP_PROGRAM_ID,
  );
  return pda;
}

/**
 * Layout da conta (Anchor): discriminator(8) + virtualTokenReserves(u64) +
 * virtualSolReserves(u64) + realTokenReserves(u64) + realSolReserves(u64) +
 * tokenTotalSupply(u64) + complete(u8) + creator(32) + mayhem(u8) +
 * cashback(u8) + quoteMint(32). Contas antigas são mais curtas: o que falta
 * vale false / SOL. Exportado para teste.
 */
export function parseCurveAccount(data: Buffer): CurveState | null {
  if (data.length < 8 + 8 * 5 + 1) return null;
  return {
    virtualTokenReserves: data.readBigUInt64LE(8),
    virtualSolReserves: data.readBigUInt64LE(16),
    realTokenReserves: data.readBigUInt64LE(24),
    realSolReserves: data.readBigUInt64LE(32),
    complete: data.readUInt8(48) !== 0,
    mayhem: data.length > 81 && data.readUInt8(81) !== 0,
    solQuoted: data.length < 115 || isSolQuote(data.subarray(83, 115)),
  };
}

function isSolQuote(key: Buffer): boolean {
  const quote = new PublicKey(key);
  return quote.equals(PublicKey.default) || quote.toBase58() === WSOL_MINT;
}

const ATA_PROGRAM_ID = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');

/**
 * Conta de TOKEN do vault da bonding curve (a ATA do curve PDA) — é onde fica
 * o supply ainda não vendido. A análise de concentração de holders EXCLUI esta
 * conta e mede sobre o circulante: sem isso, "maior holder com 90%" era sempre
 * a própria curve e a checagem inteira era pulada — deixando passar token com
 * o circulante inteiro na mão de meia dúzia de snipers.
 */
export function curveTokenAccount(mint: string, token2022: boolean): PublicKey {
  const owner = curveAddress(mint);
  const tokenProgram = new PublicKey(token2022 ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID);
  const [ata] = PublicKey.findProgramAddressSync(
    [owner.toBuffer(), tokenProgram.toBuffer(), new PublicKey(mint).toBuffer()],
    ATA_PROGRAM_ID,
  );
  return ata;
}

/** Lê o estado da curve de um mint. null = conta não existe ou ilegível. */
export async function fetchCurveState(conn: Connection, mint: string): Promise<CurveState | null> {
  try {
    const account = await conn.getAccountInfo(curveAddress(mint));
    if (!account) return null;
    return parseCurveAccount(account.data);
  } catch {
    return null;
  }
}

const BPS = 10_000n;

/**
 * Quanto SOL (lamports) uma venda de `tokensRaw` paga AGORA, já descontada a
 * taxa. É a marca executável da curve — o equivalente local da quote de venda.
 */
export function curveSellSolOut(curve: CurveState, tokensRaw: bigint): bigint {
  if (tokensRaw <= 0n || curve.virtualTokenReserves <= 0n) return 0n;
  const gross = (curve.virtualSolReserves * tokensRaw) / (curve.virtualTokenReserves + tokensRaw);
  // A curve nunca paga mais SOL do que realmente tem depositado.
  const capped = gross > curve.realSolReserves ? curve.realSolReserves : gross;
  return (capped * (BPS - PUMP_FEE_BPS)) / BPS;
}

/** Quantos tokens (raw) uma compra de `solLamports` recebe, taxa descontada. */
export function curveBuyTokensOut(curve: CurveState, solLamports: bigint): bigint {
  if (solLamports <= 0n || curve.virtualSolReserves <= 0n) return 0n;
  const solAfterFee = (solLamports * (BPS - PUMP_FEE_BPS)) / BPS;
  const out = (curve.virtualTokenReserves * solAfterFee) / (curve.virtualSolReserves + solAfterFee);
  return out > curve.realTokenReserves ? curve.realTokenReserves : out;
}

/**
 * Custo (%) de comprar `solLamports` e vender TUDO de volta em seguida.
 *
 * Fato matemático (aprendido em teste): em x·y=k o impacto da ida e da volta
 * se CANCELAM — o round-trip imediato devolve o que entrou menos as duas
 * taxas (~2,5%), independente do tamanho. O que esta função pega, então, não é
 * "impacto": é PATOLOGIA — curve drenada (realSolReserves não cobre a venda),
 * curve completa, ou estado ilegível. As perdas grandes reais vêm do fluxo
 * dos OUTROS entre a compra e a venda — contra isso o que protege é o gate de
 * idade, o teto de posição e a marca executável honesta.
 */
export function curveRoundTripCostPct(curve: CurveState, solLamports: bigint): number {
  if (solLamports <= 0n) return 0;
  const tokens = curveBuyTokensOut(curve, solLamports);
  if (tokens <= 0n) return 100;
  const solAfterFee = (solLamports * (BPS - PUMP_FEE_BPS)) / BPS;
  const after: CurveState = {
    ...curve,
    virtualSolReserves: curve.virtualSolReserves + solAfterFee,
    virtualTokenReserves: curve.virtualTokenReserves - tokens,
    realSolReserves: curve.realSolReserves + solAfterFee,
  };
  const solBack = curveSellSolOut(after, tokens);
  return (1 - Number(solBack) / Number(solLamports)) * 100;
}
