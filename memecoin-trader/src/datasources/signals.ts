import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { HttpError } from '../http.js';
import type { Logger } from '../log.js';
import { gmgnWaitSec, type SkySignal } from './gmgn.js';

/** Tipos do GMGN que viram alerta. */
export const SMART_MONEY = 12;
export const GENERAL = 1;

/** Sinal mais velho que isto já perdeu o momento da entrada. */
const MAX_AGE_SEC = 30;

/** Intervalo mínimo entre consultas, somando todos os processos deste computador. */
const SHARED_EVERY_SEC = 4;

/**
 * O bot e o laboratório usam a mesma chave, e o plano grátis do GMGN não aceita
 * duas consultas coladas: ele bloqueia a conta. Aqui quem chega primeiro
 * consulta, e o outro lê o que ficou guardado na pasta de dados.
 */
export function sharedSignals(
  dataDir: string,
  read: () => Promise<SkySignal[]>,
  now: () => number = () => Date.now() / 1000,
): () => Promise<SkySignal[]> {
  mkdirSync(dataDir, { recursive: true });
  const db = new Database(join(dataDir, 'gmgn.sqlite'));
  db.exec("CREATE TABLE IF NOT EXISTS feed (id INTEGER PRIMARY KEY, next_ts REAL NOT NULL, json TEXT NOT NULL)");
  db.exec("INSERT OR IGNORE INTO feed VALUES (1, 0, '[]')");
  const claim = db.transaction((): boolean => {
    const { next_ts } = db.prepare('SELECT next_ts FROM feed WHERE id = 1').get() as { next_ts: number };
    if (now() < next_ts) return false;
    db.prepare('UPDATE feed SET next_ts = ? WHERE id = 1').run(now() + SHARED_EVERY_SEC);
    return true;
  });
  return async () => {
    if (!claim.immediate()) {
      const { json } = db.prepare('SELECT json FROM feed WHERE id = 1').get() as { json: string };
      return JSON.parse(json) as SkySignal[];
    }
    try {
      const list = await read();
      db.prepare('UPDATE feed SET json = ? WHERE id = 1').run(JSON.stringify(list));
      return list;
    } catch (err) {
      // Só o excesso de consultas vale para todos: chave errada se resolve reiniciando.
      if (err instanceof HttpError && err.status === 429) {
        db.prepare('UPDATE feed SET next_ts = ? WHERE id = 1').run(now() + gmgnWaitSec(err, now()));
      }
      throw err;
    }
  };
}

/** Entrega cada token uma vez só, no primeiro sinal, e apenas enquanto ele é recente. */
export class SignalFeed {
  private readonly seen = new Set<string>();
  private blockedUntil = 0;
  private warned = false;

  constructor(
    private readonly read: () => Promise<SkySignal[]>,
    private readonly log: Logger,
    private readonly now: () => number = () => Date.now() / 1000,
  ) {}

  /** Nunca rejeita: o GMGN fora do ar não pode parar o resto do bot. */
  async fresh(): Promise<SkySignal[]> {
    if (this.now() < this.blockedUntil) return [];
    let list: SkySignal[];
    try {
      list = await this.read();
    } catch (err) {
      this.blockedUntil = this.now() + gmgnWaitSec(err, this.now());
      const refused = err instanceof HttpError && (err.status === 401 || err.status === 403);
      if (refused && !this.warned) {
        this.warned = true;
        this.log.warn('O GMGN recusou a chave: confira GMGN_API_KEY no .env. Sem ela, não há alerta do SkyEye');
      } else this.log.debug({ err: (err as Error).message }, 'Leitura do SkyEye falhou');
      return [];
    }
    const now = this.now();
    return [...list]
      .sort((a, b) => a.ts - b.ts)
      .filter((s) => {
        if (this.seen.has(s.mint)) return false;
        this.seen.add(s.mint);
        return now - s.ts <= MAX_AGE_SEC;
      });
  }
}
