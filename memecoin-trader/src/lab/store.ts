import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import type { ClosedTrade } from './engine.js';
import type { Outcome } from './report.js';
import type { WalletRow } from './wallets.js';

/**
 * Banco do laboratório, separado do banco do bot: apagar um não mexe no outro,
 * e nenhum trade virtual aparece como posição do bot.
 */
export class LabStore {
  private readonly db: Database.Database;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.db = new Database(resolve(dataDir, 'lab.sqlite'));
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS trades (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        strategy      TEXT NOT NULL,
        rev           INTEGER NOT NULL,
        mint          TEXT NOT NULL,
        symbol        TEXT NOT NULL,
        entry_ts      REAL NOT NULL,
        exit_ts       REAL NOT NULL,
        size_sol      REAL NOT NULL,
        pnl_sol       REAL NOT NULL,
        pnl_pct       REAL NOT NULL,
        reason        TEXT NOT NULL,
        features_json TEXT NOT NULL,
        UNIQUE (strategy, rev, mint)
      );
      -- Tempo de observação: sem ele não dá para saber quantos trades por dia.
      CREATE TABLE IF NOT EXISTS sessions (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        start_ts REAL NOT NULL,
        last_ts  REAL NOT NULL,
        gap_sec  REAL NOT NULL DEFAULT 0
      );
      -- Notas das carteiras: sem isto, cada reinício começaria a aprender do zero.
      CREATE TABLE IF NOT EXISTS wallets (
        wallet  TEXT PRIMARY KEY,
        tokens  INTEGER NOT NULL,
        sum_pct REAL NOT NULL,
        last_ts REAL NOT NULL
      ) WITHOUT ROWID;
      -- O que precisa sobreviver a um reinício e não é resultado, em JSON.
      CREATE TABLE IF NOT EXISTS state (
        key  TEXT PRIMARY KEY,
        json TEXT NOT NULL
      ) WITHOUT ROWID;
    `);
  }

  save(t: ClosedTrade<object>): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO trades
         (strategy, rev, mint, symbol, entry_ts, exit_ts, size_sol, pnl_sol, pnl_pct, reason, features_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        t.strategy, t.rev, t.mint, t.symbol, t.entryTs, t.exitTs,
        t.sizeSol, t.pnlSol, t.pnlPct, t.reason, JSON.stringify(t.features),
      );
  }

  outcomes(strategy: string, rev: number): Outcome[] {
    return this.db
      .prepare(
        `SELECT mint, entry_ts AS entryTs, size_sol AS sizeSol, pnl_sol AS pnlSol, pnl_pct AS pnlPct
         FROM trades WHERE strategy = ? AND rev = ? ORDER BY entry_ts`,
      )
      .all(strategy, rev) as Outcome[];
  }

  /** Últimos trades fechados, de todas as estratégias ou só das citadas. */
  recent(
    limit: number,
    only?: readonly string[],
  ): (Outcome & { strategy: string; symbol: string; exitTs: number; reason: string })[] {
    const where = only ? `WHERE strategy IN (${only.map(() => '?').join(', ')})` : '';
    return this.db
      .prepare(
        `SELECT strategy, symbol, mint, entry_ts AS entryTs, exit_ts AS exitTs, size_sol AS sizeSol,
                pnl_sol AS pnlSol, pnl_pct AS pnlPct, reason
         FROM trades ${where} ORDER BY exit_ts DESC LIMIT ?`,
      )
      .all(...(only ?? []), limit) as ReturnType<LabStore['recent']>;
  }

  readState<T>(key: string): T | null {
    const row = this.db.prepare('SELECT json FROM state WHERE key = ?').get(key) as { json: string } | undefined;
    return row ? (JSON.parse(row.json) as T) : null;
  }

  writeState(key: string, value: unknown): void {
    this.db.prepare('INSERT OR REPLACE INTO state (key, json) VALUES (?, ?)').run(key, JSON.stringify(value));
  }

  wallets(): WalletRow[] {
    return this.db
      .prepare('SELECT wallet, tokens, sum_pct AS sumPct, last_ts AS lastTs FROM wallets')
      .all() as WalletRow[];
  }

  saveWallets(rows: readonly WalletRow[], forgetBefore: number): void {
    const put = this.db.prepare(
      `INSERT INTO wallets (wallet, tokens, sum_pct, last_ts) VALUES (?, ?, ?, ?)
       ON CONFLICT (wallet) DO UPDATE SET tokens = excluded.tokens, sum_pct = excluded.sum_pct, last_ts = excluded.last_ts`,
    );
    this.db.transaction(() => {
      for (const r of rows) put.run(r.wallet, r.tokens, r.sumPct, r.lastTs);
      this.db.prepare('DELETE FROM wallets WHERE last_ts < ?').run(forgetBefore);
    })();
  }

  startSession(ts: number): number {
    return Number(
      this.db.prepare('INSERT INTO sessions (start_ts, last_ts) VALUES (?, ?)').run(ts, ts).lastInsertRowid,
    );
  }

  touchSession(id: number, ts: number, gapSec: number): void {
    this.db.prepare('UPDATE sessions SET last_ts = ?, gap_sec = ? WHERE id = ?').run(ts, gapSec, id);
  }

  observedHours(): number {
    const row = this.db
      .prepare('SELECT COALESCE(SUM(last_ts - start_ts - gap_sec), 0) AS sec FROM sessions')
      .get() as { sec: number };
    return row.sec / 3600;
  }

  close(): void {
    this.db.close();
  }
}
