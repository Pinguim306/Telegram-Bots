import bs58 from 'bs58';
import { canonicalPoolAddress } from '../chains/solana/pumpprice.js';

/**
 * Eventos do pump.fun e do PumpSwap, decodificados dos logs das transações.
 *
 * O programa escreve cada compra e venda no log ("Program data: <base64>"), e
 * qualquer RPC entrega esses logs por websocket. Isso dá, de graça, TODOS os
 * trades de TODOS os tokens em tempo real, com carteira e preço exatos. O
 * indexador só dá um resumo de 5 minutos, atrasado.
 */

export const PUMP_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
export const WSOL = 'So11111111111111111111111111111111111111112';

export type PumpEvent =
  | { kind: 'create'; mint: string; name: string; symbol: string; uri: string; creator: string; mayhem: boolean }
  /** `vSol`/`vTok` são as reservas virtuais DEPOIS do trade: o preço é a razão. */
  | { kind: 'trade'; mint: string; buy: boolean; sol: number; tokens: number; user: string; vSol: number; vTok: number }
  | { kind: 'pool'; pool: string; mint: string; quote: string }
  /** Trade no PumpSwap (token graduado). Reservas também DEPOIS do trade. */
  | { kind: 'ammTrade'; pool: string; buy: boolean; sol: number; tokens: number; user: string; vSol: number; vTok: number };

/**
 * Qualquer um pode criar um pool para qualquer token, em qualquer moeda. Só o
 * endereço oficial, em SOL, significa que o token graduou.
 */
export const isGraduation = (e: Extract<PumpEvent, { kind: 'pool' }>): boolean =>
  e.pool === canonicalPoolAddress(e.mint).toBase58();

/** Primeiros 8 bytes de cada evento (sha256("event:Nome"), convenção do Anchor). */
const CREATE = '1b72a94ddeeb6376';
const TRADE = 'bddb7fd34ee661ee';
const POOL_CREATED = 'b1310cd2a076a774';
const AMM_BUY = '67f4521f2cf57777';
const AMM_SELL = '3e2f370aa503dc2a';

const LAMPORTS = 1e9;
/** Tokens do pump.fun têm sempre 6 casas decimais. */
const TOKEN_UNITS = 1e6;

class Reader {
  private at = 8;
  constructor(private readonly buf: Buffer) {}
  key(): string {
    this.need(32);
    const out = bs58.encode(this.buf.subarray(this.at, this.at + 32));
    this.at += 32;
    return out;
  }
  u64(): number {
    const out = Number(this.buf.readBigUInt64LE(this.at));
    this.at += 8;
    return out;
  }
  bool(): boolean {
    return this.buf.readUInt8(this.at++) === 1;
  }
  text(): string {
    const length = this.buf.readUInt32LE(this.at);
    this.need(4 + length);
    this.at += 4;
    const out = this.buf.subarray(this.at, this.at + length).toString('utf8');
    this.at += length;
    return out;
  }
  skip(bytes: number): this {
    this.at += bytes;
    return this;
  }
  /** subarray não reclama de fim de buffer: sem isto, lixo viraria endereço. */
  private need(bytes: number): void {
    if (this.at + bytes > this.buf.length) throw new RangeError('evento curto');
  }
}

/** null = não é um evento que interessa, ou veio truncado. */
export function decodePumpEvent(data: Buffer): PumpEvent | null {
  if (data.length < 40) return null;
  const r = new Reader(data);
  try {
    switch (data.subarray(0, 8).toString('hex')) {
      case CREATE: {
        const name = r.text();
        const symbol = r.text();
        const uri = r.text();
        const mint = r.key();
        r.skip(32); // conta da curve
        const creator = r.key();
        // criador declarado, horário, 4 reservas, programa do token, mayhem
        const mayhem = r.skip(32 + 8 + 8 * 4 + 32).bool();
        return { kind: 'create', mint, name, symbol, uri, creator, mayhem };
      }
      case TRADE: {
        const mint = r.key();
        const sol = r.u64() / LAMPORTS;
        const tokens = r.u64() / TOKEN_UNITS;
        const buy = r.bool();
        const user = r.key();
        r.skip(8);
        const vSol = r.u64() / LAMPORTS;
        const vTok = r.u64() / TOKEN_UNITS;
        return { kind: 'trade', mint, buy, sol, tokens, user, vSol, vTok };
      }
      case POOL_CREATED: {
        r.skip(8 + 2 + 32); // horário, índice, criador do pool
        const mint = r.key();
        const quote = r.key();
        const pool = r.skip(2 + 8 * 7 + 1).key();
        return { kind: 'pool', pool, mint, quote };
      }
      case AMM_BUY:
      case AMM_SELL: {
        const buy = data[0] === 0x67;
        r.skip(8);
        const tokens = r.u64() / TOKEN_UNITS;
        r.skip(8 * 3); // limite do pedido e saldos da carteira
        const poolTok = r.u64() / TOKEN_UNITS;
        const poolSol = r.u64() / LAMPORTS;
        const sol = r.u64() / LAMPORTS;
        r.skip(8 * 6); // taxas
        const pool = r.key();
        const user = r.key();
        // Aqui as reservas vêm de ANTES do trade; normaliza para depois.
        const vSol = buy ? poolSol + sol : poolSol - sol;
        const vTok = buy ? poolTok - tokens : poolTok + tokens;
        return { kind: 'ammTrade', pool, buy, sol, tokens, user, vSol, vTok };
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

const PREFIX = 'Program data: ';

/** Todos os eventos dos logs de uma transação, em ordem. */
export function eventsFromLogs(logs: readonly string[]): PumpEvent[] {
  const out: PumpEvent[] = [];
  for (const line of logs) {
    if (!line.startsWith(PREFIX)) continue;
    const event = decodePumpEvent(Buffer.from(line.slice(PREFIX.length), 'base64'));
    if (event) out.push(event);
  }
  return out;
}
