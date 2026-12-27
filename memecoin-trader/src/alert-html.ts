import { windowTitle } from './popup.js';

/**
 * A janela do alerta. Todo texto vindo do token entra por textContent (nunca
 * innerHTML) e todo link é conferido: nome, descrição e site são escritos por
 * quem criou o token.
 */
const PAGE = `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>__TITLE__</title>
<style>
  :root { --bg: #0d1117; --panel: #161b22; --border: #30363d; --text: #e6edf3; --dim: #9aa4af;
          --green: #3fb950; --red: #f85149; --accent: #58a6ff; --amber: #d29922; }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.45 system-ui, "Segoe UI", sans-serif; }
  main { padding: 14px 16px 150px; max-width: 720px; margin: 0 auto; }
  .row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .spacer { flex: 1; }
  h1 { font-size: 24px; margin: 0; overflow-wrap: anywhere; }
  h2 { font-size: 13px; margin: 0 0 8px; color: var(--dim); font-weight: 600; }
  .dim { color: var(--dim); } .pos { color: var(--green); } .neg { color: var(--red); } .warn { color: var(--amber); }
  .badge { padding: 2px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; background: #1f6feb33; color: var(--accent); }
  .badge.live { background: #f8514933; color: var(--red); }
  .big { font-size: 28px; font-weight: 700; font-variant-numeric: tabular-nums; }
  section { background: var(--panel); border: 1px solid var(--border); border-radius: 8px; padding: 12px; margin-top: 12px; }
  dl { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin: 0; }
  dt { color: var(--dim); font-size: 12px; } dd { margin: 0; font-weight: 600; font-variant-numeric: tabular-nums; }
  a.chip, button { display: inline-block; background: var(--bg); color: var(--text); border: 1px solid var(--border);
    border-radius: 6px; padding: 7px 12px; cursor: pointer; font: inherit; text-decoration: none; }
  a.chip:hover, button:hover { border-color: var(--accent); }
  button:disabled { opacity: .5; cursor: default; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  code { overflow-wrap: anywhere; font-size: 13px; }
  ul { margin: 0; padding-left: 18px; } li { margin: 3px 0; }
  p { margin: 0 0 8px; overflow-wrap: anywhere; } p:last-child { margin-bottom: 0; }
  iframe { width: 100%; height: 320px; border: 0; border-radius: 6px; display: block; }
  footer { position: fixed; inset: auto 0 0; background: var(--panel); border-top: 1px solid var(--border); padding: 12px 16px; }
  footer > div { max-width: 688px; margin: 0 auto; }
  #buy { background: #238636; border-color: #238636; color: #fff; font-weight: 700; flex: 1; min-width: 170px; }
  #buy.live { background: #b62324; border-color: #b62324; }
  #sol { width: 84px; background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 7px 8px; font: inherit; }
  #msg { margin-top: 8px; font-size: 13px; }
</style>
</head>
<body>
<main>
  <div class="row">
    <h1 id="symbol">…</h1><span id="name" class="dim"></span>
    <span class="spacer"></span><span id="timer" class="dim"></span><span id="mode" class="badge" hidden></span>
  </div>
  <p id="why" class="dim"></p>
  <div class="row">
    <span id="change" class="big">…</span>
    <span class="dim">desde o alerta · <span id="price"></span></span>
  </div>
  <p id="late" class="warn" hidden></p>

  <section>
    <div class="row"><code id="mint"></code><button id="copy" type="button">Copiar contrato</button></div>
    <div class="row" id="links" style="margin-top:10px"></div>
  </section>

  <section><h2>Mercado no momento do alerta</h2><dl id="market"></dl></section>
  <section><h2>Risco</h2><dl id="risk"></dl><ul id="flags" style="margin-top:10px"></ul></section>
  <section><h2>De onde veio o token</h2><div id="story"></div></section>
  <section id="aiBox" hidden><h2>Opinião da IA</h2><p id="ai"></p></section>
  <section id="chartBox" hidden><h2>Gráfico (DexScreener)</h2>
    <iframe id="chart" title="Gráfico do token" referrerpolicy="no-referrer" sandbox="allow-scripts allow-same-origin allow-popups"></iframe></section>
</main>
<footer><div>
  <div class="row" id="actions">
    <label for="sol" class="dim">SOL</label><input id="sol" type="number" min="0.001" step="any">
    <button id="buy" type="button">Comprar</button>
    <button id="outside" type="button">Comprei por fora</button>
    <button id="ignore" type="button">Ignorar</button>
  </div>
  <div id="msg" role="status" class="dim"></div>
</div></footer>
<script>
'use strict';
const ID = __ID__;
const $ = (id) => document.getElementById(id);
const usd = (v) => (v == null ? '?' : '$' + Math.round(v).toLocaleString('pt-BR'));
const price = (v) => (v == null ? '?' : '$' + (v >= 1 ? v.toFixed(2) : v.toFixed(Math.min(18, 3 - Math.floor(Math.log10(v)))).replace(/0+$/, '')));
const pct = (v) => (v == null ? '?' : (v >= 0 ? '+' : '') + v.toFixed(1) + '%');
const age = (min) => (min == null ? '?' : min < 60 ? Math.floor(min) + ' min' : min < 2880 ? (min / 60).toFixed(1) + ' h' : Math.floor(min / 1440) + ' dias');
const num = (v) => (v == null ? '?' : Number(v).toLocaleString('pt-BR'));
const SOURCES = {
  'filtros': 'Passou nos filtros do bot',
  'smart-money': 'SkyEye: smart money comprou',
  'sinal-geral': 'SkyEye: disparo de preço',
};
const ENDED = {
  comprado: 'Comprado. O bot acompanha e vende pelas regras de saída dele.',
  por_fora: 'Anotado: você comprou por fora. O bot não acompanha essa posição.',
  ignorado: 'Alerta ignorado.',
  expirado: 'Este alerta venceu: o preço já não é o do aviso.',
};
let view = null, busy = false, drawn = false;

function item(dl, label, value, cls) {
  const box = document.createElement('div');
  const dt = document.createElement('dt'), dd = document.createElement('dd');
  dt.textContent = label; dd.textContent = value;
  if (cls) dd.className = cls;
  box.append(dt, dd); dl.append(box);
}
function line(parent, text, cls) {
  const p = document.createElement('p');
  p.textContent = text;
  if (cls) p.className = cls;
  parent.append(p);
}
function link(parent, l) {
  if (!/^https?:/.test(l.url)) return;
  const a = document.createElement('a');
  a.className = 'chip'; a.textContent = l.label; a.href = l.url; a.target = '_blank'; a.rel = 'noopener noreferrer';
  parent.append(a);
}
async function api(path, body) {
  const res = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || res.statusText);
  return json;
}

/** O que não muda enquanto a janela está aberta. */
function drawOnce(a) {
  const d = a.details, s = d.snap;
  $('symbol').textContent = a.symbol;
  $('name').textContent = s.name === a.symbol ? '' : s.name;
  $('mode').hidden = false;
  $('mode').textContent = a.id === 0 ? 'EXEMPLO' : a.mode === 'live' ? 'DINHEIRO REAL' : 'SIMULADO';
  $('mode').classList.toggle('live', a.mode === 'live');
  $('why').textContent = SOURCES[a.source] + (a.source === 'filtros' ? ': ' + d.entryReasons.join(', ') : '');
  $('mint').textContent = a.mint;
  for (const l of d.links) link($('links'), l);
  const m = $('market');
  item(m, 'Market cap', usd(s.marketCapUsd ?? s.fdvUsd));
  item(m, 'Liquidez', d.curve ? 'na bonding curve' : usd(s.liquidityUsd));
  item(m, 'Idade', age(s.ageMin));
  item(m, 'Volume 5 min', usd(s.vol5mUsd));
  item(m, 'Volume 1 h', usd(s.vol1hUsd));
  item(m, 'Compras / vendas 5 min', num(s.buys5m) + ' / ' + num(s.sells5m));
  item(m, 'Preço em 5 min', pct(s.change5mPct), s.change5mPct >= 0 ? 'pos' : 'neg');
  item(m, 'Preço em 1 h', pct(s.change1hPct), s.change1hPct >= 0 ? 'pos' : 'neg');
  item(m, 'Compras / vendas 1 h', num(s.buys1h) + ' / ' + num(s.sells1h));
  const r = $('risk'), l = d.linkage, h = d.holders;
  item(r, 'Nota de risco (0 é melhor)', d.risk.score + ' de 100', d.risk.score > 20 ? 'warn' : 'pos');
  item(r, 'Maior carteira', h ? h.top1Pct.toFixed(1) + '%' : '?');
  item(r, '10 maiores carteiras', h ? h.top10Pct.toFixed(1) + '%' : '?');
  if (l) {
    item(r, 'Carteiras descartáveis', l.freshWallets + ' de ' + l.checkedWallets, l.freshWallets ? 'warn' : 'pos');
    item(r, 'Compraram juntas', l.sameSlotCluster > 1 ? l.sameSlotCluster + ' no mesmo bloco' : 'nenhuma', l.sameSlotCluster > 1 ? 'warn' : 'pos');
    item(r, 'Mesma carteira-mãe', l.sharedFunderCluster > 1 ? l.sharedFunderCluster + ' carteiras' : 'nenhuma', l.sharedFunderCluster > 1 ? 'warn' : 'pos');
  }
  if (d.lpLockedPct != null) item(r, 'Liquidez travada', d.lpLockedPct.toFixed(0) + '%');
  for (const f of d.risk.flags) {
    const li = document.createElement('li');
    li.textContent = f.label;
    if (f.severity === 'high') li.className = 'neg'; else if (f.severity === 'medium') li.className = 'warn';
    $('flags').append(li);
  }
  if (!d.risk.flags.length) { const li = document.createElement('li'); li.textContent = 'Nenhum aviso.'; $('flags').append(li); }
  $('sol').value = d.suggestedSol;
  $('buy').classList.toggle('live', a.mode === 'live');
  if (s.pairAddress && a.id !== 0) {
    $('chartBox').hidden = false;
    $('chart').src = 'https://dexscreener.com/' + d.chain + '/' + encodeURIComponent(s.pairAddress) + '?embed=1&theme=dark&info=0&trades=0&interval=1';
  }
}

let lastLate = '';
function drawLate(a) {
  const d = a.details, waiting = Date.now() / 1000 - a.ts < 60;
  const key = JSON.stringify([d.story, d.ai, waiting]);
  if (key === lastLate) return;
  lastLate = key;
  const box = $('story');
  box.replaceChildren();
  if (d.story === 'lendo' && waiting) line(box, 'Lendo o post e o site do token…', 'dim');
  else if (!d.story || d.story === 'lendo') line(box, 'Não consegui ler o que o criador publicou.', 'dim');
  else {
    const s = d.story.social;
    if (!s) line(box, 'O X não respondeu.', 'dim');
    else if (s.kind === 'nada') line(box, 'O criador não publicou nenhum link.', 'warn');
    else if (s.kind === 'post' || s.kind === 'perfil') {
      if (!s.found) line(box, 'O link do X não existe mais, ou nunca existiu.', 'neg');
      else {
        line(box, '@' + s.author + ' · ' + num(s.followers) + ' seguidores' + (s.verified ? ' · verificado' : '') +
          (s.accountAgeDays == null ? '' : ' · conta de ' + age(s.accountAgeDays * 1440)));
        if (s.kind === 'post') line(box, 'Post de ' + age(s.postAgeMin) + ' atrás · ' + num(s.likes) + ' curtidas · ' + num(s.views) + ' visualizações', s.postAgeMin != null && s.postAgeMin < 60 ? 'warn' : 'dim');
        if (s.text) line(box, '“' + s.text + '”');
      }
    }
    if (d.story.description && d.story.description !== d.snap.name) line(box, 'Descrição: ' + d.story.description);
    if (d.story.links.length) {
      const row = document.createElement('div');
      row.className = 'row';
      for (const l of d.story.links) link(row, l);
      box.append(row);
      line(box, 'Links escritos por quem criou o token: não conecte sua carteira neles.', 'warn');
    }
  }
  $('aiBox').hidden = d.ai === null;
  const ai = $('ai');
  if (d.ai === 'lendo') ai.textContent = waiting ? 'Pensando…' : 'A IA não respondeu.';
  else if (d.ai) {
    ai.textContent = (d.ai.decision === 'comprar' ? 'Compraria' : 'Não compraria') + ' (' + d.ai.confidence + '% de confiança): ' + d.ai.reason;
    ai.className = d.ai.decision === 'comprar' ? 'pos' : 'warn';
  }
}

function draw() {
  const a = view, open = a.status === 'aberto';
  if (!drawn) { drawn = true; drawOnce(a); }
  drawLate(a);
  const mcap = a.details.snap.marketCapUsd ?? a.details.snap.fdvUsd;
  if (a.priceNowUsd != null) {
    const change = (a.priceNowUsd / a.priceUsd - 1) * 100;
    $('change').textContent = pct(change);
    $('change').className = 'big ' + (change >= 0 ? 'pos' : 'neg');
    $('price').textContent = price(a.priceNowUsd) + (mcap == null ? '' : ' · market cap ' + usd(mcap * a.priceNowUsd / a.priceUsd));
  } else {
    $('change').textContent = '—';
    $('change').className = 'big dim';
    $('price').textContent = price(a.priceUsd) + ' no alerta';
  }
  const from = a.details.signalTs ?? a.ts, sec = Math.max(0, Math.floor(Date.now() / 1000 - from));
  const left = Math.max(0, Math.floor(a.secondsLeft - (Date.now() - fetchedAt) / 1000));
  $('timer').textContent = open ? 'vence em ' + Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0') : '';
  $('late').hidden = !open || sec < 90 || a.details.signalTs == null;
  $('late').textContent = 'O sinal saiu há ' + sec + ' s. No histórico, comprar 90 s depois já perdia de 4% a 5% em média.';
  $('actions').hidden = !open;
  for (const id of ['buy', 'outside', 'ignore', 'sol']) $(id).disabled = busy || a.id === 0;
  $('buy').textContent = busy ? 'Comprando…' : a.mode === 'live' ? 'Comprar com dinheiro real' : 'Comprar (simulado)';
  if (a.id === 0) $('msg').textContent = 'Janela de teste: os dados são inventados e os botões não funcionam.';
  if (!open) $('msg').textContent = ENDED[a.status];
}

let fetchedAt = 0, wasOpen = false;
async function refresh() {
  try {
    view = await api('/api/alerts/' + ID);
    fetchedAt = Date.now();
    draw();
    // Venceu com a janela aberta: ela sai da frente. Reaberta pelo painel, fica.
    if (view.status === 'expirado' && wasOpen) setTimeout(() => window.close(), 5000);
    wasOpen = view.status === 'aberto';
  } catch (e) {
    $('msg').textContent = 'O bot não respondeu: ' + e.message;
    $('msg').className = 'neg';
  }
}
async function answer(action, body) {
  if (busy) return;
  busy = true; $('msg').textContent = ''; $('msg').className = 'dim'; draw();
  let failed = null;
  try { await api('/api/alerts/' + ID + '/' + action, body); }
  catch (e) { failed = e.message; }
  busy = false;
  await refresh();
  if (failed) { $('msg').textContent = failed; $('msg').className = 'neg'; return; }
  setTimeout(() => window.close(), action === 'ignore' ? 300 : 2500);
}
$('buy').onclick = () => {
  const sol = Number($('sol').value);
  if (!(sol > 0)) { $('msg').textContent = 'Digite quanto quer comprar, em SOL.'; return; }
  if (view.mode === 'live' && !confirm('Comprar ' + sol + ' SOL de ' + view.symbol + ' com DINHEIRO REAL?')) return;
  answer('buy', { sol });
};
$('outside').onclick = () => answer('outside', {});
$('ignore').onclick = () => answer('ignore', {});
$('copy').onclick = async () => {
  try { await navigator.clipboard.writeText(view.mint); $('copy').textContent = 'Copiado'; }
  catch { $('copy').textContent = 'Selecione e copie'; }
  setTimeout(() => { $('copy').textContent = 'Copiar contrato'; }, 1500);
};
refresh();
setInterval(() => { if (!busy && (!view || view.status === 'aberto')) refresh(); }, 2500);
setInterval(() => { if (view && !busy) draw(); }, 1000);
</script>
</body>
</html>
`;

/** Só a própria página e o gráfico; ninguém pode embutir a janela para roubar o clique. */
export const ALERT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-src https://dexscreener.com; frame-ancestors 'none'";

export function alertPage(id: number): string {
  return PAGE.replace('__TITLE__', `${windowTitle(id)} token para decidir`).replace('__ID__', String(id));
}
