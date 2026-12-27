import { readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { traderFileSchema, type TraderConfig } from './config.js';
import {
  getDailyStats,
  listClosedPositions,
  listDecisions,
  listOpenPositions,
  type Db,
} from './db.js';
import { ALERT_CSP, alertPage } from './alert-html.js';
import { marketLinks, type Alert } from './alerts.js';
import { DASHBOARD_HTML } from './dashboard-html.js';
import type { AlertView, TraderEngine } from './engine.js';
import type { Logger } from './log.js';
import { computeTradeStats, MIN_SAMPLE_FOR_DECISION } from './stats.js';
import type { Broker } from './types.js';

/**
 * Painel web LOCAL do bot: visualização (posições, PnL, funil do tick) e
 * operação (pausar compras, vender posição, editar o config com validação).
 *
 * Segurança: escuta APENAS em 127.0.0.1 — nunca é exposto para a rede. Mas o
 * NAVEGADOR está na máquina, e qualquer site aberto nele consegue mandar
 * requisição para localhost: sem a checagem de origem abaixo, uma página
 * qualquer podia vender posições ou reescrever o config. Nenhum segredo (.env,
 * chave) passa por este servidor.
 */

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Recusa o que não veio do próprio painel. null = pode seguir.
 *   - Host de fora: DNS rebinding (um domínio alheio apontado para 127.0.0.1);
 *   - Origin diferente: requisição disparada por outro site;
 *   - escrita sem application/json: é o tipo que um site alheio consegue enviar
 *     sem o navegador pedir permissão antes.
 */
export function refusal(req: http.IncomingMessage): { status: number; error: string } | null {
  const host = req.headers.host ?? '';
  if (!LOCAL_HOSTS.has(host.replace(/:\d+$/, ''))) {
    return { status: 403, error: 'acesso só por localhost' };
  }
  const { origin } = req.headers;
  if (origin !== undefined && origin !== `http://${host}`) {
    return { status: 403, error: 'origem não permitida' };
  }
  const writes = req.method !== 'GET' && req.method !== 'HEAD';
  if (writes && !/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
    return { status: 415, error: 'content-type precisa ser application/json' };
  }
  return null;
}

export interface DashboardDeps {
  db: Db;
  engine: TraderEngine;
  broker: Broker;
  walletAddress: string | null;
  /** Caminho do trader.json — o PUT /api/config valida e grava aqui. */
  configPath: string;
  /** Aplica o config validado em execução (engine + broker). */
  applyConfig: (cfg: TraderConfig) => void;
  /** Abre a janela do alerta na tela (0 = a de teste). Ausente = botão de teste desligado. */
  openPopup?: (id: number) => void;
  log: Logger;
}

/** O alerta 0 é inventado: serve para testar se a janela abre no seu computador. */
function sampleAlert(mode: Alert['mode'], chain: Alert['details']['chain']): AlertView {
  const now = Math.floor(Date.now() / 1000);
  const mint = 'So11111111111111111111111111111111111111112';
  const snap = {
    mint, symbol: 'TESTE', name: 'Token de exemplo', pairAddress: '', dexId: 'pumpfun', quoteSymbol: 'SOL',
    priceUsd: 0.0000124, priceNative: null, liquidityUsd: null, fdvUsd: 12_400, marketCapUsd: 12_400,
    vol5mUsd: 6_300, vol1hUsd: 18_900, vol24hUsd: 18_900, buys5m: 74, sells5m: 31, buys1h: 210, sells1h: 118,
    change5mPct: 18.4, change1hPct: 63, change6hPct: 63, change24hPct: 63, ageMin: 14, url: null,
  };
  return {
    id: 0, ts: now, mode, mint, symbol: snap.symbol, source: 'filtros', priceUsd: snap.priceUsd, status: 'aberto',
    decidedTs: null, buySol: null, pct15m: null, pct60m: null, priceNowUsd: 0.0000131, secondsLeft: 300,
    details: {
      chain, snap, curve: true, signalTs: null, entryScore: 85, entryReasons: ['Momentum 5m', 'Pressão compradora 1h'],
      risk: { score: 8, verdict: 'approved', flags: [{ id: 'exemplo', severity: 'low', label: 'Top 10 carteiras com 58.0% do circulante' }] },
      holders: { top1Pct: 9.1, top10Pct: 58, holderCount: null, source: 'onchain' },
      linkage: { checkedWallets: 10, sameSlotCluster: 1, sharedFunderCluster: 1, freshWallets: 1 },
      lpLockedPct: null, suggestedSol: 0.25, links: marketLinks(chain, mint, snap),
      ai: { decision: 'pular', confidence: 60, reason: 'Exemplo de opinião da IA.' },
      story: { description: 'Exemplo de descrição.', links: [], social: null },
    },
  };
}

const MAX_BODY_BYTES = 1_000_000;

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Corpo grande demais'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('JSON inválido'));
      }
    });
    req.on('error', reject);
  });
}

/** Resumo dos holders gravado na decisão. null = decisão antiga ou ilegível. */
function parseAnalysis(json: string | null): unknown {
  if (json === null) return null;
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(payload);
}

export function createDashboardServer(deps: DashboardDeps): http.Server {
  const { db, engine, broker, log } = deps;

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err: Error) => {
      log.warn({ err: err.message, url: req.url }, 'Painel: requisição falhou');
      if (!res.headersSent) sendJson(res, 500, { error: err.message });
      else res.end();
    });
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const refused = refusal(req);
    if (refused) {
      sendJson(res, refused.status, { error: refused.error });
      return;
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    const route = `${req.method} ${url.pathname}`;

    if (route === 'GET /') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(DASHBOARD_HTML);
      return;
    }

    const alert = /^\/(api\/alerts|alerta)\/(\d{1,9})(?:\/(buy|outside|ignore))?$/.exec(url.pathname);
    if (alert) {
      const id = Number(alert[2]);
      const action = alert[3];
      if (alert[1] === 'alerta' && !action && req.method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-security-policy': ALERT_CSP,
        });
        res.end(alertPage(id));
        return;
      }
      if (alert[1] === 'api/alerts' && !action && req.method === 'GET') {
        const view = id === 0 ? sampleAlert(broker.mode, engine.chainKey) : await engine.alertView(id);
        if (view) sendJson(res, 200, view);
        else sendJson(res, 404, { error: 'alerta não encontrado' });
        return;
      }
      if (alert[1] === 'api/alerts' && action && req.method === 'POST') {
        const body = (await readBody(req)) as { sol?: unknown } | null;
        const sol = body?.sol;
        if (action === 'buy' && !(typeof sol === 'number' && Number.isFinite(sol) && sol > 0)) {
          sendJson(res, 400, { error: 'Quantidade de SOL inválida' });
          return;
        }
        try {
          if (action === 'buy') await engine.buyAlert(id, sol as number);
          else engine.dismissAlert(id, action === 'ignore' ? 'ignorado' : 'por_fora');
        } catch (err) {
          sendJson(res, 409, { error: (err as Error).message });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }
    }

    if (route === 'POST /api/alerts/test') {
      if (!deps.openPopup) {
        sendJson(res, 409, { error: 'O bot não está rodando pelo comando "run"' });
        return;
      }
      deps.openPopup(0);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (route === 'GET /api/overview') {
      const nowTs = Math.floor(Date.now() / 1000);
      const open = listOpenPositions(db, broker.mode);
      const history = listClosedPositions(db, broker.mode, 500);
      const closed = history.slice(0, 30);
      sendJson(res, 200, {
        mode: broker.mode,
        wallet: deps.walletAddress,
        paused: engine.isPaused(),
        balanceSol: await broker.balanceSol().catch(() => null),
        daily: getDailyStats(db, nowTs),
        /** Buraco/lucro ABERTO pela marca executável — o breaker já usa, o operador não via. */
        unrealizedSol: engine.unrealizedSol,
        lastTick: engine.lastTick,
        alertsOn: engine.alertsOn,
        alerts: engine.recentAlerts(nowTs).slice(0, 25).map((a) => ({
          id: a.id,
          ts: a.ts,
          symbol: a.symbol,
          source: a.source,
          mcapUsd: a.details.snap.marketCapUsd ?? a.details.snap.fdvUsd,
          status: a.status,
          buySol: a.buySol,
          pct15m: a.pct15m,
          pct60m: a.pct60m,
        })),
        /** Desempenho dos últimos 500 trades — a resposta para "isto dá lucro?". */
        stats: { ...computeTradeStats(history), minSample: MIN_SAMPLE_FOR_DECISION },
        /** O que chegou à análise nas últimas 24h e por que entrou ou não. */
        decisions: listDecisions(db, broker.mode, nowTs - 86_400)
          .slice(0, 25)
          .map((d) => ({
            ts: d.ts,
            symbol: d.symbol,
            mint: d.mint,
            stage: d.stage,
            outcome: d.outcome,
            entryScore: d.entryScore,
            analysis: parseAnalysis(d.analysisJson),
          })),
        open: open.map((p) => ({
          id: p.id,
          mint: p.mint,
          symbol: p.symbol,
          solSpent: p.solSpent,
          entryPriceUsd: p.entryPriceUsd,
          entryMarkPriceUsd: p.entryMarkPriceUsd,
          lastPriceUsd: p.lastPriceUsd,
          peakPriceUsd: p.peakPriceUsd,
          entryMcapUsd: p.entryMcapUsd,
          entryTs: p.entryTs,
          tookProfit: p.tookProfit,
          entryReasons: p.entryReasons,
        })),
        closed: closed.map((p) => ({
          symbol: p.symbol,
          solSpent: p.solSpent,
          pnlSol: p.pnlSol,
          pnlPct: p.pnlPct,
          exitTs: p.exitTs,
          exitReason: p.exitReason,
        })),
      });
      return;
    }

    if (route === 'POST /api/pause') {
      const body = (await readBody(req)) as { paused?: unknown };
      if (typeof body.paused !== 'boolean') {
        sendJson(res, 400, { error: 'esperado {"paused": true|false}' });
        return;
      }
      engine.setPaused(body.paused);
      sendJson(res, 200, { ok: true, paused: engine.isPaused() });
      return;
    }

    if (route === 'POST /api/sell') {
      const body = (await readBody(req)) as { mint?: unknown; pct?: unknown };
      const mint = typeof body.mint === 'string' ? body.mint : '';
      const pct = typeof body.pct === 'number' ? body.pct : 100;
      if (!mint || pct <= 0 || pct > 100) {
        sendJson(res, 400, { error: 'esperado {"mint": "...", "pct": 1-100}' });
        return;
      }
      await engine.manualSell(mint, pct);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (route === 'GET /api/config') {
      // Parse pelo schema para as seções novas (com default) aparecerem no
      // editor mesmo num arquivo antigo que não as tem.
      const cfg = traderFileSchema.parse(JSON.parse(readFileSync(deps.configPath, 'utf8')));
      sendJson(res, 200, cfg);
      return;
    }

    if (route === 'PUT /api/config') {
      const body = await readBody(req);
      const parsed = traderFileSchema.safeParse(body);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((i) => `${i.path.join('.')}: ${i.message}`)
          .join('\n');
        sendJson(res, 400, { error: issues });
        return;
      }
      // Grava, depois aplica — o arquivo é a fonte de verdade no próximo boot.
      writeFileSync(deps.configPath, JSON.stringify(parsed.data, null, 2) + '\n');
      deps.applyConfig(parsed.data);
      log.info('Painel: config salvo e aplicado');
      sendJson(res, 200, { ok: true });
      return;
    }

    sendJson(res, 404, { error: 'rota desconhecida' });
  }

  return server;
}

/** Sobe o painel em 127.0.0.1:port. Resolve quando estiver escutando. */
export function startDashboard(port: number, deps: DashboardDeps): Promise<http.Server> {
  const server = createDashboardServer(deps);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      deps.log.info(`Painel web: http://localhost:${port}`);
      resolve(server);
    });
  });
}
