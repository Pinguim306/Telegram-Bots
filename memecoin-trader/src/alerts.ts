import type { AdvisorVerdict } from './advisor.js';
import type { LinkageReport } from './chains/solana/linkage.js';
import type { TokenLink, TokenStory } from './datasources/social.js';
import type { Db } from './db.js';
import type { RiskReport } from './risk.js';
import type { ChainKey, HolderStats, PairSnapshot, TradeMode } from './types.js';

/**
 * Alertas: o token que o bot mostra para VOCÊ decidir. Cada um fica gravado com
 * a sua resposta e com o preço de 15 e 60 minutos depois — é o que permite
 * conferir se os alertas, e as suas escolhas, valem alguma coisa.
 */

export type AlertSource = 'filtros' | 'smart-money' | 'sinal-geral';
export type AlertStatus = 'aberto' | 'comprado' | 'por_fora' | 'ignorado' | 'expirado';

export interface AlertDetails {
  chain: ChainKey;
  snap: PairSnapshot;
  curve: boolean;
  /** Hora do sinal do GMGN; null = veio dos filtros do bot. */
  signalTs: number | null;
  entryScore: number;
  entryReasons: string[];
  risk: RiskReport;
  holders: HolderStats | null;
  /** null = não se aplica ou não deu para ler. */
  linkage: LinkageReport | null;
  /** % da liquidez travada ou queimada; null = desconhecida ou ainda na curve. */
  lpLockedPct: number | null;
  suggestedSol: number;
  links: TokenLink[];
  /** Chegam depois da janela abrir, para não atrasar o aviso. */
  ai: AdvisorVerdict | 'lendo' | null;
  story: TokenStory | 'lendo' | null;
}

export interface Alert {
  id: number;
  ts: number;
  mode: TradeMode;
  mint: string;
  symbol: string;
  source: AlertSource;
  priceUsd: number;
  status: AlertStatus;
  decidedTs: number | null;
  buySol: number | null;
  pct15m: number | null;
  pct60m: number | null;
  details: AlertDetails;
}

interface AlertRow {
  id: number;
  ts: number;
  mode: string;
  mint: string;
  symbol: string;
  source: string;
  price_usd: number;
  status: string;
  decided_ts: number | null;
  buy_sol: number | null;
  pct_15m: number | null;
  pct_60m: number | null;
  details_json: string;
}

function fromRow(r: AlertRow): Alert {
  return {
    id: r.id,
    ts: r.ts,
    mode: r.mode as TradeMode,
    mint: r.mint,
    symbol: r.symbol,
    source: r.source as AlertSource,
    priceUsd: r.price_usd,
    status: r.status as AlertStatus,
    decidedTs: r.decided_ts,
    buySol: r.buy_sol,
    pct15m: r.pct_15m,
    pct60m: r.pct_60m,
    details: JSON.parse(r.details_json) as AlertDetails,
  };
}

export type NewAlert = Pick<Alert, 'ts' | 'mode' | 'mint' | 'symbol' | 'source' | 'priceUsd' | 'details'>;

export function insertAlert(db: Db, a: NewAlert): number {
  const { lastInsertRowid } = db
    .prepare(
      'INSERT INTO alerts (ts, mode, mint, symbol, source, price_usd, details_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .run(a.ts, a.mode, a.mint, a.symbol, a.source, a.priceUsd, JSON.stringify(a.details));
  return Number(lastInsertRowid);
}

export function getAlert(db: Db, id: number): Alert | null {
  const row = db.prepare('SELECT * FROM alerts WHERE id = ?').get(id) as AlertRow | undefined;
  return row ? fromRow(row) : null;
}

/** Do mais novo para o mais velho. */
export function listAlerts(db: Db, mode: TradeMode, sinceTs: number): Alert[] {
  const rows = db
    .prepare('SELECT * FROM alerts WHERE mode = ? AND ts >= ? ORDER BY ts DESC, id DESC')
    .all(mode, sinceTs) as AlertRow[];
  return rows.map(fromRow);
}

/** Completa o alerta com o que chegou depois (IA, post do X). */
export function addAlertDetails(db: Db, id: number, extra: Partial<AlertDetails>): void {
  db.transaction(() => {
    const alert = getAlert(db, id);
    if (!alert) return;
    db.prepare('UPDATE alerts SET details_json = ? WHERE id = ?').run(
      JSON.stringify({ ...alert.details, ...extra }),
      id,
    );
  })();
}

/** Encerra um alerta ainda aberto. false = ele já estava encerrado. */
export function closeAlert(
  db: Db,
  id: number,
  status: Exclude<AlertStatus, 'aberto'>,
  nowTs: number,
  buySol: number | null = null,
): boolean {
  const { changes } = db
    .prepare("UPDATE alerts SET status = ?, decided_ts = ?, buy_sol = ? WHERE id = ? AND status = 'aberto'")
    .run(status, nowTs, buySol, id);
  return changes === 1;
}

export function setAlertResult(db: Db, id: number, after: 15 | 60, pct: number): void {
  db.prepare(`UPDATE alerts SET ${after === 15 ? 'pct_15m' : 'pct_60m'} = ? WHERE id = ?`).run(pct, id);
}

/** Endereços oficiais montados a partir do contrato, nunca de texto do criador. */
export function marketLinks(chain: ChainKey, mint: string, snap: PairSnapshot): TokenLink[] {
  const pair = snap.pairAddress || mint;
  if (chain === 'bsc') {
    return [
      { label: 'GMGN', url: `https://gmgn.ai/bsc/token/${mint}` },
      { label: 'DexScreener', url: `https://dexscreener.com/bsc/${pair}` },
      { label: 'GoPlus', url: `https://gopluslabs.io/token-security/56/${mint}` },
      { label: 'BscScan', url: `https://bscscan.com/token/${mint}` },
      { label: 'Falam no X', url: `https://x.com/search?q=${mint}&f=live` },
    ];
  }
  return [
    { label: 'GMGN', url: `https://gmgn.ai/sol/token/${mint}` },
    { label: 'DexScreener', url: `https://dexscreener.com/solana/${pair}` },
    ...(snap.dexId === 'pumpfun' || snap.dexId === 'pumpswap'
      ? [{ label: 'pump.fun', url: `https://pump.fun/coin/${mint}` }]
      : []),
    { label: 'RugCheck', url: `https://rugcheck.xyz/tokens/${mint}` },
    { label: 'Solscan', url: `https://solscan.io/token/${mint}` },
    { label: 'Falam no X', url: `https://x.com/search?q=${mint}&f=live` },
  ];
}
