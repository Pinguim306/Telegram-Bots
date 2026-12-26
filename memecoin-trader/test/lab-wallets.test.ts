import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { Lab, type ClosedTrade } from '../src/lab/engine.js';
import { LabStore } from '../src/lab/store.js';
import type { Strategy } from '../src/lab/strategies.js';
import { WalletBook, type WalletRow } from '../src/lab/wallets.js';

const T0 = 1_798_000_000;
const K = 30 * 1_073_000_000;
const row = (wallet: string, tokens: number, avg: number, lastTs = T0): WalletRow => ({ wallet, tokens, sumPct: tokens * avg, lastTs });
/** Vinte carteiras medianas e uma boa. */
const crowd = (good: WalletRow): WalletRow[] => [...Array.from({ length: 20 }, (_, i) => row(`c${i}`, 6, -10 - i)), good];

describe('WalletBook', () => {
  it('uma sorte só não passa na frente de quem acerta sempre', () => {
    const book = new WalletBook([...crowd(row('constante', 12, 20)), row('sorte', 1, 60)]);
    expect(book.score('constante')!.score).toBeGreaterThan(book.score('sorte')!.score);
  });

  it('exige o mínimo de tokens e o lugar no topo', () => {
    const book = new WalletBook([...crowd(row('boa', 6, 30)), row('novata', 2, 90)]);
    expect(book.isTop('boa', 5, 10, T0)).toBe(true);
    expect(book.isTop('novata', 5, 10, T0)).toBe(false);
    expect(book.isTop('c19', 5, 10, T0)).toBe(false);
    expect(book.isTop('desconhecida', 5, 10, T0)).toBe(false);
    expect(book.isTop('desconhecida', 0, 10, T0)).toBe(true);
  });

  it('com poucas carteiras avaliadas ninguém é "melhor"', () => {
    expect(new WalletBook([row('boa', 6, 30), row('ruim', 6, -30)]).isTop('boa', 5, 50, T0)).toBe(false);
  });

  it('esquece quem sumiu, sem estragar a média geral', () => {
    const book = new WalletBook([row('antiga', 10, 80, T0 - 15 * 86_400), row('atual', 10, -10)]);
    book.forget(T0);
    expect(book.size).toBe(1);
    expect(book.score('atual')!.score).toBeCloseTo(-10);
  });

  it('as notas sobrevivem a um reinício', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lab-'));
    try {
      const book = new WalletBook();
      book.record('a', 40, T0);
      book.record('a', 20, T0 + 5);
      const store = new LabStore(dir);
      store.saveWallets(book.takeChanged(), T0 - 100);
      expect(book.takeChanged()).toEqual([]);
      book.record('a', -30, T0 + 9);
      store.saveWallets(book.takeChanged(), T0 - 100);
      expect(store.wallets()).toEqual([{ wallet: 'a', tokens: 3, sumPct: 30, lastTs: T0 + 9 }]);
      store.saveWallets([], T0 + 10);
      expect(store.wallets()).toEqual([]);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Lab copiando carteiras', () => {
  const COPY: Strategy = {
    id: 'copia', rev: 1, name: 'Copia', why: '',
    trigger: { kind: 'carteira', minTokens: 5, topPct: 10 },
    accept: () => true,
    exit: { maxSec: 60 },
  };
  const make = (rows: WalletRow[]) => {
    const closed: ClosedTrade[] = [];
    const lab = new Lab({
      strategies: [COPY], solUsd: () => 60, wallets: new WalletBook(rows),
      readSocial: async () => null, readCreator: async () => null,
      onClose: (t) => closed.push(t), log: pino({ level: 'silent' }),
    });
    const buy = (sec: number, user: string, vSol = 40, over: object = {}) =>
      lab.onEvent({ kind: 'trade', mint: 'M', buy: true, sol: 0.5, tokens: 1e6, user, vSol, vTok: K / vSol, ...over }, T0 + sec, 100 + sec * 4);
    lab.onEvent({ kind: 'create', mint: 'M', name: 'M', symbol: 'M', uri: 'u', creator: 'dev', mayhem: false }, T0, 100);
    for (let i = 1; i <= 8; i++) buy(i, `x${i}`);
    return { lab, closed, buy };
  };

  it('compra quando uma carteira do topo compra, uma vez por token', () => {
    const { lab, closed, buy } = make(crowd(row('boa', 8, 30)));
    buy(20, 'c19');
    buy(30, 'boa');
    buy(40, 'boa');
    lab.advance(T0 + 200);
    expect(closed).toHaveLength(1);
    expect(closed[0]!.entryTs).toBeCloseTo(T0 + 34);
    expect(closed[0]!.features.leader).toMatchObject({ tokens: 8 });
  });

  it('não segue compra simbólica nem o próprio criador', () => {
    const { lab, closed, buy } = make([...crowd(row('boa', 8, 30)), row('dev', 8, 90)]);
    buy(30, 'boa', 40, { sol: 0.01 });
    buy(31, 'dev');
    lab.advance(T0 + 200);
    expect(closed).toHaveLength(0);
  });

  it('dá nota a quem comprou, só depois que a cópia encerra', () => {
    const { lab, buy } = make([]);
    buy(30, 'a', 40);
    buy(30, 'b', 40);
    buy(60, 'z', 40 * 1.3); // preço +69%: acima do alvo da cópia
    lab.advance(T0 + 61);
    expect(lab.wallets.score('a')).toBeNull();
    lab.advance(T0 + 80);
    expect(lab.wallets.score('a')).toEqual(lab.wallets.score('b'));
    expect(lab.wallets.score('a')!.score).toBeGreaterThan(50);
    expect(lab.wallets.score('a')!.tokens).toBe(1);
  });
});
