import http from 'node:http';
import { refusal, sendJson } from '../server.js';
import type { LabReport } from './run.js';
import type { LabStore } from './store.js';
import { MIN_DAYS, MIN_TRADES } from './report.js';

export interface LabPageDeps {
  report(): LabReport;
  recent(): ReturnType<LabStore['recent']>;
  status(): Record<string, number>;
}

/** Página local, só leitura: não há nada aqui que compre, venda ou configure. */
export function startLabPage(port: number, deps: LabPageDeps): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const refused = refusal(req);
    if (refused) return sendJson(res, refused.status, { error: refused.error });
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'só leitura' });
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(LAB_HTML);
      return;
    }
    if (req.url !== '/api/lab') return sendJson(res, 404, { error: 'não existe' });
    const { hours, rows } = deps.report();
    sendJson(res, 200, {
      hours,
      minTrades: MIN_TRADES,
      minDays: MIN_DAYS,
      status: deps.status(),
      strategies: rows.map(({ strategy: s, stats }) => ({
        id: s.id,
        name: s.name,
        why: s.why,
        control: s.control ?? null,
        stats,
      })),
      recent: deps.recent(),
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

/** Nome de token é texto de estranho: tudo entra por textContent, nunca innerHTML. */
const LAB_HTML = `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Laboratório de estratégias</title>
<style>
  :root { --bg:#0d1117; --panel:#161b22; --border:#30363d; --text:#e6edf3; --dim:#8b949e;
          --green:#3fb950; --red:#f85149; --accent:#58a6ff; --amber:#d29922; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text);
         font:14px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .wrap { max-width:1100px; margin:0 auto; padding:16px; }
  h1 { font-size:18px; margin:0 0 4px; }
  h2 { font-size:14px; margin:0 0 10px; color:var(--accent); }
  p { margin:0 0 14px; color:var(--dim); font-size:13px; max-width:80ch; }
  section { background:var(--panel); border:1px solid var(--border); border-radius:8px; padding:14px; margin-bottom:16px; }
  .scroll { overflow-x:auto; }
  table { border-collapse:collapse; width:100%; font-size:13px; }
  th { text-align:left; color:var(--dim); font-weight:500; padding:4px 14px 4px 0; white-space:nowrap; }
  td { padding:8px 14px 8px 0; border-top:1px solid var(--border); vertical-align:top; white-space:nowrap; }
  td.name { white-space:normal; min-width:260px; }
  .why { color:var(--dim); font-size:12px; }
  .center { text-align:center; width:220px; }
  .num { text-align:right; font-variant-numeric:tabular-nums; }
  .pos { color:var(--green); } .neg { color:var(--red); } .dim { color:var(--dim); }
  .bar { width:220px; height:18px; display:block; }
  .tag { padding:1px 8px; border-radius:999px; border:1px solid var(--border); font-size:12px; }
  .tag.aprovada { color:var(--green); border-color:var(--green); }
  .tag.promissora { color:var(--accent); border-color:var(--accent); }
  .tag.perde { color:var(--red); border-color:var(--red); }
</style>
</head>
<body>
<div class="wrap">
  <h1>Laboratório de estratégias</h1>
  <p id="status">Carregando…</p>
  <section>
    <h2>Resultado por estratégia</h2>
    <p id="rule"></p>
    <div class="scroll"><table>
      <thead><tr><th>Estratégia</th><th class="num">Trades</th><th class="num">Acerto</th>
        <th class="num">Retorno médio</th><th>Margem de 95% (traço no meio = zero)</th><th class="num">Resultado</th><th>Situação</th></tr></thead>
      <tbody id="rows"></tbody>
    </table></div>
  </section>
  <section>
    <h2>Últimos trades virtuais</h2>
    <div class="scroll"><table>
      <thead><tr><th>Saída</th><th>Token</th><th>Estratégia</th><th class="num">Resultado</th><th>Motivo</th></tr></thead>
      <tbody id="recent"></tbody>
    </table></div>
  </section>
</div>
<script>
const el = (tag, text, cls) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (cls) e.className = cls; return e; };
const num = (v, d = 1) => v.toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d });
const signed = (v, d = 1) => (v > 0 ? '+' : v < 0 ? '\\u2212' : '') + num(Math.abs(v), d);
const tone = (v) => (v > 0 ? 'pos' : v < 0 ? 'neg' : 'dim');
const NS = 'http://www.w3.org/2000/svg';
// Faixa de −60% a +60%: a linha do zero fica sempre no mesmo lugar em todas as linhas.
function interval(ci, mean) {
  const x = (v) => 110 + Math.max(-60, Math.min(60, v)) * (106 / 60);
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 220 18'); svg.setAttribute('class', 'bar'); svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'de ' + signed(ci[0], 0) + '% a ' + signed(ci[1], 0) + '%');
  const line = (x1, x2, y1, y2, color, w) => { const l = document.createElementNS(NS, 'line');
    for (const [k, v] of Object.entries({ x1, x2, y1, y2, stroke: color, 'stroke-width': w, 'stroke-linecap': 'round' })) l.setAttribute(k, v); svg.append(l); };
  line(110, 110, 1, 17, '#30363d', 1);
  const color = ci[0] > 0 ? '#3fb950' : ci[1] < 0 ? '#f85149' : '#8b949e';
  line(x(ci[0]), x(ci[1]), 9, 9, color, 3);
  const dot = document.createElementNS(NS, 'circle');
  for (const [k, v] of Object.entries({ cx: x(mean), cy: 9, r: 4.5, fill: color, stroke: '#161b22', 'stroke-width': 2 })) dot.setAttribute(k, v);
  svg.append(dot);
  const title = document.createElementNS(NS, 'title'); title.textContent = 'De ' + signed(ci[0]) + '% a ' + signed(ci[1]) + '%'; svg.prepend(title);
  return svg;
}
async function refresh() {
  let d;
  try { d = await (await fetch('/api/lab')).json(); }
  catch { document.getElementById('status').textContent = 'O laboratório está desligado. Os números abaixo são os últimos recebidos.'; return; }
  const s = d.status;
  document.getElementById('status').textContent =
    num(d.hours) + ' h de mercado gravadas. Agora: ' + s.watching + ' tokens acompanhados e ' + s.open + ' posições virtuais abertas. Nenhuma ordem real é enviada.';
  document.getElementById('rule').textContent =
    'Uma estratégia só é aprovada com pelo menos ' + d.minTrades + ' trades em ' + d.minDays + ' dias diferentes, margem toda acima de zero, lucro nas duas metades do período e lucro mesmo sem os 3 melhores trades.';
  const names = Object.fromEntries(d.strategies.map((x) => [x.id, x.name]));
  document.getElementById('rows').replaceChildren(...d.strategies.map((x) => {
    const tr = el('tr'); const t = x.stats;
    const name = el('td', undefined, 'name'); name.append(el('div', x.name), el('div', x.why + (x.control ? ' Compare com: ' + names[x.control] + '.' : ''), 'why'));
    const bar = el('td'); if (t.n >= 2) bar.append(interval(t.returnCi, t.returnPct), el('div', signed(t.returnCi[0], 0) + '% a ' + signed(t.returnCi[1], 0) + '%', 'why center')); else bar.textContent = '—';
    const tag = el('td'); tag.append(el('span', t.verdict, 'tag ' + t.verdict));
    tr.append(name, el('td', String(t.n), 'num'), el('td', t.n ? num(t.winRatePct, 0) + '%' : '—', 'num'),
      el('td', t.n ? signed(t.returnPct) + '%' : '—', 'num ' + (t.n ? tone(t.returnPct) : 'dim')), bar,
      el('td', t.n ? signed(t.pnlSol, 3) + ' SOL' : '—', 'num ' + (t.n ? tone(t.pnlSol) : 'dim')), tag);
    return tr;
  }));
  document.getElementById('recent').replaceChildren(...(d.recent.length ? d.recent.map((t) => {
    const tr = el('tr');
    tr.append(el('td', new Date(t.exitTs * 1000).toLocaleTimeString('pt-BR'), 'dim'), el('td', t.symbol), el('td', names[t.strategy] || t.strategy),
      el('td', signed(t.pnlPct) + '%', 'num ' + tone(t.pnlPct)), el('td', t.reason, 'dim'));
    return tr;
  }) : [(() => { const tr = el('tr'); const td = el('td', 'Nenhum trade fechado ainda. Os primeiros costumam aparecer em poucos minutos.', 'dim'); td.colSpan = 5; tr.append(td); return tr; })()]));
}
refresh(); setInterval(refresh, 5000);
</script>
</body>
</html>
`;
