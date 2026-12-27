import type { Advisor, AdvisorVerdict } from './advisor.js';
import {
  addAlertDetails,
  closeAlert,
  getAlert,
  insertAlert,
  listAlerts,
  marketLinks,
  setAlertResult,
  type Alert,
  type AlertSource,
} from './alerts.js';
import { NoBalanceError } from './brokers.js';
import { UnknownTxOutcomeError } from './chains/solana/index.js';
import type { LinkageReport } from './chains/solana/linkage.js';
import { configHash, type TraderConfig } from './config.js';
import {
  applySellFill,
  recordDecision,
  bumpDailyStats,
  getDailyStats,
  getOpenPositionByMint,
  getPosition,
  insertPosition,
  isOnCooldown,
  kvGet,
  kvSet,
  listOpenPositions,
  markTookProfit,
  recordOrder,
  setEntryMarkPrice,
  setTokenCooldown,
  updateTickState,
  upsertTokenLog,
  type Db,
  type DecisionStage,
  type Position,
} from './db.js';
import type { SkySignal } from './datasources/gmgn.js';
import { SMART_MONEY } from './datasources/signals.js';
import type { LinkedPost, TokenStory } from './datasources/social.js';
import type { Logger } from './log.js';
import { assessRisk, type RiskReport } from './risk.js';
import { blockReason, positionSizeSol } from './sizing.js';
import { repriceSnap, spotToUsd } from './snapshot.js';
import {
  evaluateEntry,
  evaluateExit,
  isCurvePair,
  type EntryResult,
  type ExitContext,
} from './strategy.js';
import type {
  Broker,
  BuyFill,
  Candidate,
  ChainAdapter,
  HolderStats,
  OnchainTokenInfo,
  PairSnapshot,
  RugcheckSummary,
  SellFill,
} from './types.js';

/**
 * O laço principal. Cada tick faz duas coisas, nesta ordem:
 *
 *   1. GERENCIA as posições abertas (atualiza preço, avalia saída, vende) —
 *      proteger o que já está em risco vem antes de procurar risco novo;
 *   2. DESCOBRE candidatos, analisa risco e compra, se houver capacidade.
 *
 * Todas as fontes externas são injetadas (interface Sources) — o engine inteiro
 * roda em teste sem rede nenhuma.
 */

export interface Sources {
  /** Watchlist do PumpPortal (tempo real). Vem PRIMEIRO na descoberta. */
  pumpportal(): Promise<Candidate[]>;
  trending(): Promise<Candidate[]>;
  newPools(): Promise<Candidate[]>;
  boosts(): Promise<Candidate[]>;
  /** Pools das plataformas de `discovery.gtDexes` (ex.: four-meme na BSC). */
  dexPools(): Promise<Candidate[]>;
  pairs(mints: string[]): Promise<Map<string, PairSnapshot>>;
  rugcheck(mint: string): Promise<RugcheckSummary>;
  solPriceUsd(): Promise<number | null>;
  /**
   * Preço atual lido direto da rede (SOL por token), em lote. Ausente em rede
   * sem essa leitura; mint fora do mapa = vale o preço do indexador.
   */
  spotPrices?(mints: string[]): Promise<Map<string, number>>;
  /** Post do X citado no metadado do token. Ausente em rede sem essa leitura. */
  linkedPost?(metadataUri: string): Promise<LinkedPost | null>;
  /** Tudo que o criador publicou sobre o token, para mostrar no alerta. */
  story?(metadataUri: string): Promise<TokenStory | null>;
  /** Sinais novos do SkyEye, cada token uma vez. Ausente sem a chave do GMGN. */
  signals?(): Promise<SkySignal[]>;
}

/**
 * Cacheia uma fonte de descoberta por `ttlMs`. Existe porque com tick curto
 * (15s) consultar o GeckoTerminal a cada tick estoura o rate limit gratuito e
 * a descoberta morre inteira em 429 — trending não muda a cada 15s mesmo.
 * Se a fonte falhar, serve o resultado anterior por até 5×TTL antes de
 * propagar o erro: candidato de 1 minuto atrás é melhor que nenhum.
 */
export function cachedSource<T>(
  fn: () => Promise<T>,
  ttlMs: number,
  now: () => number = () => Date.now(),
): () => Promise<T> {
  let last: T | null = null;
  let lastAt = 0;
  return async () => {
    if (ttlMs > 0 && last !== null && now() - lastAt < ttlMs) return last;
    try {
      const fresh = await fn();
      last = fresh;
      lastAt = now();
      return fresh;
    } catch (err) {
      if (ttlMs > 0 && last !== null && now() - lastAt < ttlMs * 5) return last;
      throw err;
    }
  };
}

export interface TokenAnalysis {
  onchain: OnchainTokenInfo | null;
  holders: HolderStats | null;
  /** undefined = não se aplica (fora da curve ou desligada); null = leitura falhou. */
  linkage: LinkageReport | null | undefined;
  rugcheck: RugcheckSummary;
  report: RiskReport;
}

/** Corrida contra o relógio que NUNCA rejeita — timeout vira null (fail-open). */
function withTimeoutNull<T>(promise: Promise<T | null>, ms: number): Promise<T | null> {
  return Promise.race([
    promise.catch(() => null),
    new Promise<null>((resolve) => {
      const timer = setTimeout(() => resolve(null), ms);
      timer.unref?.();
    }),
  ]);
}


/** Market cap "melhor esforço" de um snapshot (mcap, senão FDV, senão null). */
function snapMcap(snap: PairSnapshot | null): number | null {
  return snap?.marketCapUsd ?? snap?.fdvUsd ?? null;
}

const LAST_SOL_USD_KEY = 'last_sol_usd';
/** Pedágio máximo assumido (%) quando o teto de custo round-trip está desligado. */
const DEFAULT_MAX_TOLL_PCT = 6;

/** Foto do último tick — o que o painel web mostra sem refazer trabalho nenhum. */
export interface TickSummary {
  ts: number;
  solUsd: number;
  blocked: string | null;
  candidates: number;
  withPair: number;
  eligible: number;
  analyzed: number;
  bought: number;
  /** Tokens mostrados para você decidir neste tick. */
  alerted: number;
  gateTally: Record<string, number>;
}

/** O que a janela do alerta mostra: o registro mais o que muda a cada segundo. */
export interface AlertView extends Alert {
  /** null = sem leitura de preço agora. */
  priceNowUsd: number | null;
  secondsLeft: number;
}

/** Token do SkyEye ainda sem par no indexador: espera até isto depois do sinal. */
const SIGNAL_WAIT_SEC = 60;
const SIGNAL_POLL_MS = 5_000;
const FOLLOW_MS = 20_000;
/** Leitura atrasada além disto não vale como "15 minutos depois". */
const RESULT_LATE_SEC = 180;
const PRICE_CACHE_MS = 2_000;

export class TraderEngine {
  private stopped = false;
  private paused = false;
  /** Última foto do funil — consumida pelo painel web. */
  lastTick: TickSummary | null = null;
  /** PnL não-realizado de cada posição, na última leitura que deu certo. */
  private readonly unrealizedById = new Map<number, number>();
  /** Último snapshot do indexador por mint em carteira (mcap da saída rápida). */
  private lastSnaps = new Map<string, PairSnapshot>();
  /** Posições com venda em andamento — duas passagens não vendem a mesma coisa. */
  private readonly selling = new Set<number>();
  private lastSolUsd: number | null = null;
  /** Vendas FALHADAS consecutivas por posição — arma o watchdog de posição presa. */
  private readonly sellFailures = new Map<number, number>();
  /** Chamado a cada alerta que pede a sua atenção (o `run` abre a janela). */
  onAlert: ((id: number) => void) | null = null;
  /** Alertas com compra em andamento — clique duplo não compra duas vezes. */
  private readonly buyingAlerts = new Set<number>();
  private waitingSignals: SkySignal[] = [];
  private readonly alertPrices = new Map<string, { at: number; usd: number | null }>();

  constructor(
    private cfg: TraderConfig,
    private readonly db: Db,
    private readonly broker: Broker,
    private readonly chain: ChainAdapter,
    private readonly sources: Sources,
    private readonly log: Logger,
    private readonly advisor: Advisor | null = null,
  ) {}

  stop(): void {
    this.stopped = true;
  }

  /**
   * PnL NÃO-realizado das posições abertas, pela marca executável. Alimenta o
   * painel e o circuit breaker: uma posição afundando -0,3 SOL "não existia"
   * para a trava diária até virar venda. Soma só o que está ABERTO agora —
   * posição fechada já virou PnL realizado e não pode contar duas vezes.
   */
  get unrealizedSol(): number {
    let total = 0;
    const open = new Set(listOpenPositions(this.db, this.broker.mode).map((p) => p.id));
    for (const [id, value] of this.unrealizedById) {
      if (open.has(id)) total += value;
      else this.unrealizedById.delete(id);
    }
    return total;
  }

  /** Pausa NOVAS entradas (painel web). A gestão das posições abertas continua. */
  setPaused(paused: boolean): void {
    this.paused = paused;
    this.log.info(paused ? 'PAUSADO pelo painel — sem novas compras' : 'Retomado pelo painel');
  }

  isPaused(): boolean {
    return this.paused;
  }

  /**
   * Troca o config em execução (salvamento pelo painel). O objeto inteiro é
   * substituído — o próximo tick já lê os valores novos. O chamador é
   * responsável por também atualizar o broker (seções execution/sizing).
   */
  updateConfig(cfg: TraderConfig): void {
    this.cfg = cfg;
    this.log.info('Config recarregado em execução (via painel)');
  }

  async runLoop(): Promise<void> {
    this.log.info(
      { mode: this.broker.mode, tickSec: this.cfg.loop.tickSec },
      'Engine iniciado — Ctrl+C para parar',
    );
    await Promise.all([this.exitLoop(), this.scanLoop(), this.signalLoop(), this.followLoop()]);
    this.log.info('Engine parado');
  }

  /**
   * Vigia as posições SEM depender da busca de tokens. Num laço só, o stop
   * esperava a análise dos candidatos terminar: RugCheck, ligação entre
   * carteiras e IA somam mais de meio minuto por token no pior caso.
   */
  private async exitLoop(): Promise<void> {
    const running = new Set<Promise<unknown>>();
    const track = (work: Promise<unknown>): void => {
      const guarded: Promise<unknown> = work
        // Uma passagem que explode não pode matar o processo: a posição aberta
        // continua lá e a próxima passagem é a chance de sair dela.
        .catch((err: Error) => this.log.error({ err: err.message }, 'Gestão de posições falhou'))
        .finally(() => running.delete(guarded));
      running.add(guarded);
    };
    let fullAt = 0;
    let fullRunning = false;
    while (!this.stopped) {
      const started = Date.now();
      if (!fullRunning && started - fullAt >= this.cfg.loop.tickSec * 1000) {
        fullAt = started;
        fullRunning = true;
        track(this.manageOnce().finally(() => (fullRunning = false)));
      }
      try {
        for (const sell of await this.watchPrices()) track(sell);
      } catch (err) {
        this.log.error({ err: (err as Error).message }, 'Vigia de preço falhou');
      }
      const waitMs = Math.max(500, this.cfg.exit.pollSec * 1000 - (Date.now() - started));
      await interruptibleSleep(waitMs, () => this.stopped);
    }
    // Venda em voo termina antes do processo sair.
    await Promise.all(running);
  }

  private async manageOnce(): Promise<void> {
    const solUsd = await this.solPriceUsd();
    if (solUsd === null) {
      this.log.warn('Sem preço do SOL — gestão pulada (nem venda cega)');
      return;
    }
    await this.managePositions(solUsd, Math.floor(Date.now() / 1000));
  }

  private async scanLoop(): Promise<void> {
    while (!this.stopped) {
      const started = Date.now();
      try {
        const nowTs = Math.floor(started / 1000);
        const solUsd = await this.solPriceUsd();
        if (solUsd === null) this.log.warn('Sem preço do SOL neste tick — sem novas compras');
        else await this.scan(solUsd, nowTs);
      } catch (err) {
        this.log.error({ err: (err as Error).message }, 'Tick falhou');
      }
      const elapsed = Date.now() - started;
      const waitMs = Math.max(1000, this.cfg.loop.tickSec * 1000 - elapsed);
      await interruptibleSleep(waitMs, () => this.stopped);
    }
  }

  /** Um ciclo completo em sequência (comando `tick` e testes): gere, depois busca. */
  async tick(nowTs = Math.floor(Date.now() / 1000)): Promise<void> {
    const solUsd = await this.solPriceUsd();
    if (solUsd === null) {
      this.log.warn('Sem preço do SOL neste tick — pulando (nem compra nem venda cega)');
      return;
    }
    await this.managePositions(solUsd, nowTs);
    await this.scan(solUsd, nowTs);
  }

  private async scan(solUsd: number, nowTs: number): Promise<void> {
    const scan = await this.scanForEntries(solUsd, nowTs);
    this.lastTick = { ts: nowTs, solUsd, ...scan };

    // Heartbeat: uma linha por tick SEMPRE, mesmo sem nenhuma ação. Sem isso,
    // minutos de gates reprovando tudo (normal no perfil de scalp) ficam
    // indistinguíveis de um bot travado.
    const abertas = listOpenPositions(this.db, this.broker.mode).length;
    if (scan.blocked) {
      this.log.info({ abertas, motivo: scan.blocked }, 'Tick: gestão ok — sem novas entradas');
    } else {
      // Os 4 gates que mais reprovaram — a resposta permanente para
      // "por que o bot não está comprando?".
      const gates = Object.fromEntries(
        Object.entries(scan.gateTally)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 4),
      );
      this.log.info(
        {
          abertas,
          candidatos: scan.candidates,
          comPar: scan.withPair,
          aptosNosGates: scan.eligible,
          analisados: scan.analyzed,
          ...(this.cfg.alerts.enabled ? { alertas: scan.alerted } : { compras: scan.bought }),
          ...(Object.keys(gates).length > 0 ? { gates } : {}),
        },
        'Tick concluído',
      );
    }
  }

  /** Preço do SOL com fallback para o último visto — e nunca um número inventado. */
  private async solPriceUsd(): Promise<number | null> {
    try {
      const price = await this.sources.solPriceUsd();
      if (price !== null && price > 0) {
        kvSet(this.db, LAST_SOL_USD_KEY, String(price));
        this.lastSolUsd = price;
        return price;
      }
    } catch (err) {
      this.log.warn({ err: (err as Error).message }, 'Falha ao buscar preço do SOL');
    }
    const last = Number(kvGet(this.db, LAST_SOL_USD_KEY));
    return Number.isFinite(last) && last > 0 ? last : null;
  }

  // ───────────────────────────────────────────────────────────
  //  Gestão de posições abertas
  // ───────────────────────────────────────────────────────────

  /**
   * Passagem COMPLETA: preço + dados do indexador (liquidez, volume). É a única
   * que conta tick sem dado e tick de mercado morto.
   */
  private async managePositions(solUsd: number, nowTs: number): Promise<void> {
    const open = listOpenPositions(this.db, this.broker.mode);
    if (open.length === 0) {
      this.lastSnaps.clear();
      return;
    }
    let snaps: Map<string, PairSnapshot> | null = null;
    try {
      snaps = await this.sources.pairs(open.map((p) => p.mint));
      this.lastSnaps = snaps;
    } catch (err) {
      // Indexador fora do ar ≠ token morto. Não conta como tick "stale" — venda
      // por falta de dados só quando o indexador responde e o token não está
      // lá. O preço executável continua protegendo a posição.
      this.log.warn({ err: (err as Error).message }, 'Enriquecimento indisponível neste tick');
    }
    await Promise.all(await this.reviewPositions(open, snaps, solUsd, nowTs));
  }

  /**
   * Passagem RÁPIDA: só o preço executável, lido em lote. Nos 53 trades reais
   * a permanência mediana foi de 39s e o stop de -12% fechou em média a -23%:
   * conferir o preço uma vez por tick era chegar depois do tombo.
   * Devolve as vendas disparadas (sem esperar por elas).
   */
  async watchPrices(nowTs = Math.floor(Date.now() / 1000)): Promise<Promise<void>[]> {
    if (!this.broker.markManySol) return [];
    const open = listOpenPositions(this.db, this.broker.mode);
    if (open.length === 0) return [];
    const solUsd = this.lastSolUsd ?? (await this.solPriceUsd());
    return solUsd === null ? [] : this.reviewPositions(open, null, solUsd, nowTs);
  }

  /**
   * Marca EXECUTÁVEL de cada posição: o que uma venda real pagaria agora. Na
   * escala de segundos de uma memecoin o preço de indexador atrasa e mente —
   * visto em produção: "stop loss -47%" que vendeu com +10% real, "take profit
   * +41%" que devolveu -39%. A leitura em lote vem primeiro; a cotação uma a
   * uma no agregador só entra na passagem completa, por limite de requisições.
   */
  private async markPositions(open: Position[], full: boolean): Promise<Map<string, number>> {
    const marks =
      (await this.broker.markManySol?.(open).catch((err: Error) => {
        this.log.debug({ err: err.message }, 'Leitura de preço em lote falhou');
        return null;
      })) ?? new Map<string, number>();
    if (full) {
      await Promise.all(
        open
          .filter((pos) => !marks.has(pos.mint))
          .map(async (pos) => {
            const sol = await this.broker.markValueSol(pos.mint, pos.tokensQty).catch(() => null);
            if (sol !== null) marks.set(pos.mint, sol);
          }),
      );
    }
    return marks;
  }

  /**
   * Avalia a saída de cada posição. `snaps` null = sem dado do indexador nesta
   * passagem. Depois de ler as marcas não há nenhum `await` até disparar as
   * vendas: é isso que deixa as passagens rápida e completa coexistirem sem
   * uma sobrescrever o pico da outra. Devolve as vendas em andamento.
   */
  private async reviewPositions(
    open: Position[],
    snaps: Map<string, PairSnapshot> | null,
    solUsd: number,
    nowTs: number,
  ): Promise<Promise<void>[]> {
    const marks = await this.markPositions(open, snaps !== null);
    const sells: Promise<void>[] = [];

    for (const seen of open) {
      // Relê: durante a leitura das marcas a posição pode ter sido vendida, no
      // todo ou em parte — e a marca é da quantidade antiga.
      const pos = getPosition(this.db, seen.id);
      if (!pos || pos.status !== 'open' || pos.tokensQty !== seen.tokensQty) continue;
      if (this.selling.has(pos.id)) continue;

      const markSol = marks.get(pos.mint) ?? null;
      const markPriceUsd =
        markSol !== null && markSol > 0 && pos.tokensQty > 0 && solUsd > 0
          ? (markSol * solUsd) / pos.tokensQty
          : null;
      if (snaps === null && markPriceUsd === null) continue;

      const snap = snaps?.get(pos.mint) ?? null;

      // PnL não-realizado. `solReceived` (vendas PARCIAIS já realizadas) entra
      // na conta — sem ele, uma posição lucrativa que vendeu metade lia como
      // buraco (custo total contra o valor de metade) e o buraco fantasma
      // desligava as compras do dia inteiro.
      const snapPriceSol =
        snap !== null && solUsd > 0 ? (snap.priceUsd * pos.tokensQty) / solUsd : null;
      const valueSol = markPriceUsd !== null ? markSol : snapPriceSol;
      if (valueSol !== null) {
        this.unrealizedById.set(pos.id, valueSol + pos.solReceived - pos.solSpent);
      }

      // Com marca, TODAS as decisões de saída usam ela; o preço de tela é só o
      // fallback (rede sem leitura direta, como a BSC).
      let effSnap = snap;
      let baseline = pos.entryMarkPriceUsd;
      let peakSeen = pos.peakPriceUsd;
      if (markPriceUsd !== null) {
        const base = snap ?? this.lastSnaps.get(pos.mint) ?? this.syntheticSnap(pos);
        effSnap = repriceSnap(base, markPriceUsd);
        // Liquidez de uma leitura antiga não prova dreno agora.
        if (snap === null) effSnap = { ...effSnap, liquidityUsd: null };

        if (baseline === null) {
          // Primeira marca pós-compra: vira o BASELINE das saídas. Comparar a
          // marca com o preço da entrada faria todo trade nascer "dentro do
          // stop": o pedágio (taxas + impacto) apareceria como queda. Mas o
          // baseline não desce além do pedágio máximo aceito na compra: uma
          // queda ANTES da primeira marca é perda de verdade. Sem esse piso, o
          // stop passava a contar a partir do fundo — parte dos -23% de perda
          // média com stop de -12%. O pico também recomeça daqui: o antigo
          // está em unidades de preço de tela e armaria o trailing num topo que
          // a posição nunca teve em valor executável.
          const maxToll = this.cfg.execution.maxRoundTripCostPct || DEFAULT_MAX_TOLL_PCT;
          baseline = Math.max(markPriceUsd, pos.entryPriceUsd * (1 - maxToll / 100));
          peakSeen = markPriceUsd;
          setEntryMarkPrice(this.db, pos.id, baseline);
          this.log.info(
            {
              symbol: pos.symbol,
              entrada: pos.entryPriceUsd,
              baselineExecutavel: baseline,
              custoEntradaPct: Number(((markPriceUsd / pos.entryPriceUsd - 1) * 100).toFixed(1)),
            },
            'Baseline executável definido — saídas passam a medir contra ele',
          );
        }
      }

      const tickPrice = effSnap?.priceUsd ?? null;

      // Mercado MORTO: volume e transações de 5m ~zero. O engine só CONTA os
      // ticks seguidos (com carência pós-compra — a janela de 5m do indexador
      // ainda contém o hype da entrada); a decisão de sair é do evaluateExit.
      // Visto em produção: compra pós-dump e o token congelou no chão — sem
      // uma transação sequer, o stop loss nunca dispararia.
      // Exige o snapshot REAL do indexador (`snap`), nunca o sintético: quando
      // o indexador falha mas a marca funciona, effSnap vira syntheticSnap com
      // vol5m/txns FABRICADOS em zero — que satisfazem esta condição
      // trivialmente e liquidariam em 45s uma posição com volume de verdade.
      // Dado que nunca foi observado não pode virar sinal de venda.
      const exitCfg = this.cfg.exit;
      const isDead =
        snap !== null &&
        (nowTs - pos.entryTs) / 60 >= exitCfg.deadMinHoldMin &&
        snap.vol5mUsd < exitCfg.deadVolume5mUsd &&
        snap.buys5m + snap.sells5m <= exitCfg.deadTxns5m;
      const deadTicks = snaps === null ? pos.deadTicks : isDead ? pos.deadTicks + 1 : 0;

      if (tickPrice !== null) {
        const peak = Math.max(peakSeen, tickPrice);
        updateTickState(this.db, pos.id, peak, tickPrice, 0, deadTicks);
      } else {
        updateTickState(
          this.db,
          pos.id,
          pos.peakPriceUsd,
          pos.lastPriceUsd,
          pos.staleTicks + 1,
          pos.deadTicks,
        );
      }

      const ctx: ExitContext = {
        entryPriceUsd: baseline ?? pos.entryPriceUsd,
        peakPriceUsd: Math.max(peakSeen, tickPrice ?? 0),
        entryLiquidityUsd: pos.entryLiquidityUsd,
        entryTs: pos.entryTs,
        tookProfit: pos.tookProfit,
        staleTicks: pos.staleTicks,
        deadTicks: tickPrice !== null ? deadTicks : pos.deadTicks,
      };
      const decision = evaluateExit(ctx, effSnap, this.cfg.exit, nowTs);
      if (decision.action === 'hold') continue;

      // Posição presa: a passagem rápida não martela uma venda que já falhou 3
      // vezes — a completa segue tentando a cada tick, em tranches.
      if (snaps === null && (this.sellFailures.get(pos.id) ?? 0) >= 3) continue;

      // Venda sem snapshot (token sumiu do indexador e sem marca). No live o
      // valor de verdade sai da quote do Jupiter. No PAPER, o fill simulado
      // vale ZERO: token que some do indexador costuma ser pool drenado, e
      // creditar o último preço visto transformaria um rug de -100% em -1,5%
      // — inflando a estatística paper exatamente nos piores trades e cegando
      // o circuit breaker diário, que é a base da decisão de ir para live.
      const sellSnap =
        effSnap ??
        (this.broker.mode === 'paper'
          ? { ...this.syntheticSnap(pos), priceUsd: 0 }
          : this.syntheticSnap(pos));
      sells.push(
        this.sellPosition(
          pos,
          decision.portionPct,
          sellSnap,
          solUsd,
          decision.reason,
          nowTs,
          decision.urgent,
        ),
      );
    }
    return sells;
  }

  private syntheticSnap(pos: Position): PairSnapshot {
    return {
      mint: pos.mint,
      symbol: pos.symbol,
      name: pos.symbol,
      pairAddress: '',
      dexId: '?',
      quoteSymbol: '?',
      priceUsd: pos.lastPriceUsd > 0 ? pos.lastPriceUsd : pos.entryPriceUsd,
      priceNative: null,
      liquidityUsd: null,
      fdvUsd: null,
      marketCapUsd: null,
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
      ageMin: null,
      url: null,
    };
  }

  async sellPosition(
    pos: Position,
    portionPct: number,
    snap: PairSnapshot,
    solUsd: number,
    reason: string,
    nowTs: number,
    urgent = false,
  ): Promise<void> {
    // Relê a posição: outro processo (um `sell` manual com o `run` ligado) pode
    // ter vendido/fechado entre a leitura do tick e agora. Vender de novo com o
    // objeto obsoleto creditaria o caixa paper em dobro e dobraria a estatística.
    const fresh = getPosition(this.db, pos.id);
    if (!fresh || fresh.status !== 'open') {
      this.log.debug({ mint: pos.mint }, 'Posição já não está aberta — venda ignorada');
      return;
    }

    // Uma venda por vez por posição: a passagem rápida, a completa e o painel
    // podem decidir sair ao mesmo tempo.
    if (this.selling.has(fresh.id)) {
      this.log.debug({ mint: fresh.mint }, 'Já existe venda em andamento — ignorada');
      return;
    }
    this.selling.add(fresh.id);
    try {
      await this.executeSell(fresh, portionPct, snap, solUsd, reason, nowTs, urgent);
    } finally {
      this.selling.delete(fresh.id);
    }
  }

  private async executeSell(
    fresh: Position,
    portionPct: number,
    snap: PairSnapshot,
    solUsd: number,
    reason: string,
    nowTs: number,
    urgent: boolean,
  ): Promise<void> {
    // Watchdog de posição PRESA (visto em produção: venda que nunca executa e
    // a posição assiste ao token derreter): depois de 3 vendas totais falhadas
    // seguidas, escala para TRANCHES de 50% com slippage de emergência — lote
    // menor tem impacto menor e passa onde a venda cheia reverte.
    const fails = this.sellFailures.get(fresh.id) ?? 0;
    let effPortion = portionPct;
    let effUrgent = urgent;
    if (fails >= 3 && portionPct >= 100) {
      effPortion = 50;
      effUrgent = true;
      this.log.warn(
        { mint: fresh.mint, symbol: fresh.symbol, falhas: fails },
        'Posição presa — escalando para venda em tranche de 50% com slippage de emergência',
      );
    }

    try {
      const fill = await this.broker.sell(
        fresh.mint,
        fresh.tokensQty,
        effPortion,
        snap,
        solUsd,
        effUrgent,
      );
      this.sellFailures.delete(fresh.id);
      recordOrder(this.db, {
        positionId: fresh.id,
        ts: nowTs,
        mode: this.broker.mode,
        side: 'sell',
        mint: fresh.mint,
        solAmount: fill.solReceived,
        tokenAmount: fill.tokensSold,
        priceUsd: fill.priceUsd,
        mcapUsd: snapMcap(snap),
        venue: fill.venue ?? null,
        txSig: fill.txSig,
        ok: true,
      });
      this.settleSell(fresh, fill, reason, nowTs, snapMcap(snap));
    } catch (err) {
      this.sellFailures.set(fresh.id, fails + 1);
      if (fails + 1 >= 6) {
        this.log.error(
          { mint: fresh.mint, symbol: fresh.symbol, falhas: fails + 1, err: (err as Error).message },
          'POSIÇÃO PRESA: 6+ vendas falhadas seguidas — verifique o token no explorer; o bot segue tentando em tranches',
        );
      }
      // `portionPct` (a INTENÇÃO original), não `effPortion`: a reconciliação
      // de posição-zumbi exige "isto era uma saída total". Passar a tranche de
      // 50% do watchdog desligava exatamente a reconciliação que ele deveria
      // destravar — a posição ficava aberta para sempre, ocupando slot e
      // escondendo a perda do circuit breaker.
      await this.handleSellFailure(fresh, portionPct, snap, solUsd, reason, nowTs, err as Error);
    }
  }

  /** Contabiliza um fill de venda: fecha/parcial, estatística diária, cooldown. */
  private settleSell(
    fresh: Position,
    fill: SellFill,
    reason: string,
    nowTs: number,
    exitMcapUsd: number | null = null,
  ): void {
    const { position, closed, applied } = applySellFill(this.db, fresh, fill, reason, nowTs, exitMcapUsd);
    if (!applied) {
      this.log.warn(
        { mint: fresh.mint, reason },
        'Fill não contabilizado: a posição foi fechada por outro processo no meio da venda',
      );
      return;
    }
    if (closed) {
      bumpDailyStats(this.db, nowTs, position.pnlSol ?? 0, position.pnlUsd ?? 0);
      // Re-arma o cooldown NA SAÍDA: o da entrada expira durante o hold, e sem
      // isso uma saída por tempo máximo/trailing recompra o token no mesmo tick.
      setTokenCooldown(
        this.db,
        fresh.mint,
        fresh.symbol,
        nowTs + this.cfg.loop.tokenCooldownMin * 60,
        nowTs,
      );
      this.log.info(
        {
          mint: fresh.mint,
          symbol: fresh.symbol,
          reason,
          pnlSol: position.pnlSol?.toFixed(4),
          pnlPct: position.pnlPct?.toFixed(1),
        },
        'Posição fechada',
      );
    } else {
      // Só a venda parcial do TAKE PROFIT desarma o take profit futuro — uma
      // venda manual parcial não pode roubar o TP da posição que continua.
      if (reason.startsWith('take profit')) markTookProfit(this.db, fresh.id);
      this.log.info(
        { mint: fresh.mint, symbol: fresh.symbol, reason },
        'Venda parcial executada',
      );
    }
  }

  /**
   * Falha de venda não é tudo igual — dois casos exigem RECONCILIAÇÃO em vez
   * de retry cego:
   *   - NoBalanceError numa venda total: a carteira já está vazia (crash após
   *     a venda confirmar, ou tokens movidos por fora). Re-tentar para sempre
   *     mantém uma posição-zumbi ocupando slot e escondendo a perda do circuit
   *     breaker. Fecha com fill zero e contabiliza.
   *   - UnknownTxOutcomeError: a tx PODE ter executado. O saldo real decide:
   *     carteira vazia = a venda aterrissou (contabiliza pelo preço de tela);
   *     carteira com token = não aterrissou, o próximo tick tenta de novo.
   */
  private async handleSellFailure(
    fresh: Position,
    portionPct: number,
    snap: PairSnapshot,
    solUsd: number,
    reason: string,
    nowTs: number,
    err: Error,
  ): Promise<void> {
    recordOrder(this.db, {
      positionId: fresh.id,
      ts: nowTs,
      mode: this.broker.mode,
      side: 'sell',
      mint: fresh.mint,
      solAmount: 0,
      tokenAmount: 0,
      priceUsd: snap.priceUsd,
      mcapUsd: snapMcap(snap),
      venue: null,
      txSig: err instanceof UnknownTxOutcomeError ? err.signature : null,
      ok: false,
      error: err.message,
    });

    if (err instanceof NoBalanceError && portionPct >= 100) {
      this.log.warn(
        { mint: fresh.mint, symbol: fresh.symbol },
        'Carteira sem saldo do token numa venda total — fechando a posição como perda (reconciliação)',
      );
      this.settleSell(
        fresh,
        { tokensSold: fresh.tokensQty, solReceived: 0, usdReceived: 0, priceUsd: 0, txSig: null, soldAll: true },
        `${reason} (reconciliado: carteira sem saldo)`,
        nowTs,
        snapMcap(snap),
      );
      return;
    }

    if (err instanceof UnknownTxOutcomeError) {
      const balance = await this.chain.tokenBalanceUi(fresh.mint).catch(() => null);
      if (balance !== null && balance <= fresh.tokensBought * 1e-6) {
        this.log.warn(
          { mint: fresh.mint, txSig: err.signature },
          'Venda com destino desconhecido, mas a carteira zerou — contabilizando pelo preço de tela',
        );
        const tokensSold = fresh.tokensQty;
        const usdReceived = tokensSold * snap.priceUsd;
        this.settleSell(
          fresh,
          {
            tokensSold,
            solReceived: solUsd > 0 ? usdReceived / solUsd : 0,
            usdReceived,
            priceUsd: snap.priceUsd,
            txSig: err.signature,
            soldAll: true,
          },
          `${reason} (reconciliado pós-timeout)`,
          nowTs,
          snapMcap(snap),
        );
        return;
      }
    }

    this.log.error(
      { mint: fresh.mint, symbol: fresh.symbol, err: err.message },
      'Venda FALHOU — vou tentar de novo no próximo tick',
    );
  }

  // ───────────────────────────────────────────────────────────
  //  Descoberta e entrada
  // ───────────────────────────────────────────────────────────

  private async scanForEntries(
    solUsd: number,
    nowTs: number,
  ): Promise<{
    blocked: string | null;
    candidates: number;
    withPair: number;
    eligible: number;
    analyzed: number;
    bought: number;
    alerted: number;
    gateTally: Record<string, number>;
  }> {
    const stats = {
      blocked: null as string | null,
      candidates: 0,
      withPair: 0,
      eligible: 0,
      analyzed: 0,
      bought: 0,
      alerted: 0,
      gateTally: {} as Record<string, number>,
    };
    if (this.paused) {
      stats.blocked = 'pausado pelo painel';
      return stats;
    }
    const daily = getDailyStats(this.db, nowTs);
    const open = listOpenPositions(this.db, this.broker.mode);

    // Saldo e travas só seguram compra: avisar não gasta nada, e você pode
    // comprar por fora. No clique em "Comprar" elas são conferidas de novo.
    if (!this.cfg.alerts.enabled) stats.blocked = await this.buyBlock(nowTs);
    if (stats.blocked) return stats;

    const candidates = await this.discover(open, nowTs);
    stats.candidates = candidates.length;
    if (candidates.length === 0) return stats;

    const snaps = await this.sources.pairs(candidates.map((c) => c.mint));
    await this.repriceCandidates(snaps, solUsd);
    const scored: { cand: Candidate; snap: PairSnapshot; entry: EntryResult }[] = [];
    for (const cand of candidates) {
      let snap = snaps.get(cand.mint);
      if (!snap) continue;
      stats.withPair++;
      // Indexador ainda sem data de criação, mas NÓS vimos o mint nascer no
      // PumpPortal: a idade vira (agora - nascimento). É um piso da idade real
      // — conservador para o gate de idade mínima, nunca frouxo.
      if (snap.ageMin === null && cand.firstSeenTs !== undefined) {
        snap = { ...snap, ageMin: Math.max(0, (nowTs * 1000 - cand.firstSeenTs) / 60_000) };
      }
      const entry = evaluateEntry(snap, cand.sources, this.cfg.entry);
      if (!entry.eligible) {
        const id = entry.rejectionId ?? '?';
        stats.gateTally[id] = (stats.gateTally[id] ?? 0) + 1;
        this.log.debug({ mint: cand.mint, symbol: snap.symbol, gate: entry.rejection }, 'Gate reprovou');
        continue;
      }
      if (entry.score < this.cfg.entry.minScore) {
        // Passou nos gates mas não somou sinal suficiente — contar separado é o
        // que distingue "mercado frio" de "filtros errados" na calibração.
        stats.gateTally['score'] = (stats.gateTally['score'] ?? 0) + 1;
        continue;
      }
      scored.push({ cand, snap, entry });
    }
    stats.eligible = scored.length;
    scored.sort((a, b) => b.entry.score - a.entry.score);

    for (const { cand, snap, entry } of scored.slice(0, this.cfg.loop.candidatesPerTick)) {
      stats.analyzed++;
      const result = await this.tryEnter(
        cand,
        snap,
        entry,
        solUsd,
        daily.realizedPnlSol,
        nowTs,
        stats.gateTally,
      );
      if (result === 'comprado') stats.bought++;
      if (result === 'alerta') stats.alerted++;
    }
    return stats;
  }

  /** Por que não dá para abrir posição agora, ou null se dá. */
  private async buyBlock(nowTs: number): Promise<string | null> {
    return blockReason(
      {
        balanceSol: await this.broker.balanceSol(),
        openPositions: listOpenPositions(this.db, this.broker.mode).length,
        dailyRealizedPnlSol: getDailyStats(this.db, nowTs).realizedPnlSol,
        openUnrealizedSol: this.unrealizedSol,
        riskScore: 0,
      },
      this.cfg.sizing,
    );
  }

  /**
   * Troca o preço do indexador pelo on-chain ANTES dos gates. Só para quem já
   * tem volume e DEX aceitos: os demais reprovariam com qualquer preço.
   */
  private async repriceCandidates(snaps: Map<string, PairSnapshot>, solUsd: number): Promise<void> {
    if (!this.sources.spotPrices) return;
    const g = this.cfg.entry.gates;
    const mints = [...snaps.values()]
      .filter(
        (s) =>
          s.vol1hUsd >= g.minVolume1hUsd &&
          (g.allowedDexIds.length === 0 || g.allowedDexIds.includes(s.dexId)),
      )
      .map((s) => s.mint);
    if (mints.length === 0) return;
    try {
      for (const [mint, spot] of await this.sources.spotPrices(mints)) {
        const snap = snaps.get(mint);
        if (snap) snaps.set(mint, repriceSnap(snap, spotToUsd(snap, spot, solUsd)));
      }
    } catch (err) {
      this.log.warn({ err: (err as Error).message }, 'Preço on-chain falhou — usando o do indexador');
    }
  }

  /** Quanto (%) o preço andou desde a aprovação nos gates. null = não deu para medir. */
  private async entryDriftPct(snap: PairSnapshot, solUsd: number): Promise<number | null> {
    if (!this.sources.spotPrices || this.cfg.execution.maxEntryDriftPct <= 0) return null;
    const spot = (await this.sources.spotPrices([snap.mint]).catch(() => null))?.get(snap.mint);
    if (spot === undefined || !(snap.priceUsd > 0)) return null;
    return (spotToUsd(snap, spot, solUsd) / snap.priceUsd - 1) * 100;
  }

  private async discover(open: Position[], nowTs: number): Promise<Candidate[]> {
    const d = this.cfg.discovery;
    // Ordem importa: o teto maxCandidatesPerTick corta o FIM da lista mesclada,
    // então a fonte em tempo real (PumpPortal) entra primeiro — um mint recém-
    // graduado não pode ser o cortado em favor de um trending genérico.
    const tasks: Promise<Candidate[]>[] = [];
    if (d.pumpportal.enabled) tasks.push(this.sources.pumpportal());
    // Plataformas específicas primeiro (é a população que a estratégia caça).
    if (d.gtDexes.length > 0 || d.flapsh) tasks.push(this.sources.dexPools());
    if (d.geckoTrending) tasks.push(this.sources.trending());
    if (d.geckoNew) tasks.push(this.sources.newPools());
    if (d.dexscreenerBoosts) tasks.push(this.sources.boosts());

    const settled = await Promise.allSettled(tasks);
    const merged = new Map<string, Candidate>();
    for (const result of settled) {
      if (result.status === 'rejected') {
        this.log.warn({ err: (result.reason as Error).message }, 'Fonte de descoberta falhou');
        continue;
      }
      for (const cand of result.value) {
        const existing = merged.get(cand.mint);
        if (existing) {
          for (const s of cand.sources) if (!existing.sources.includes(s)) existing.sources.push(s);
        } else {
          merged.set(cand.mint, { ...cand, sources: [...cand.sources] });
        }
      }
    }

    const exclude = new Set(d.excludeMints);
    const openMints = new Set(open.map((p) => p.mint));
    const alerted = this.recentlyAlerted(nowTs);
    const out: Candidate[] = [];
    for (const cand of merged.values()) {
      if (exclude.has(cand.mint) || openMints.has(cand.mint) || alerted.has(cand.mint)) continue;
      if (isOnCooldown(this.db, cand.mint, nowTs)) continue;
      out.push(cand);
      if (out.length >= d.maxCandidatesPerTick) break;
    }
    return out;
  }

  /**
   * Análise completa de segurança de um token. Também usada pelo `check` do CLI.
   * `curve` = token ainda na bonding curve: a leitura de top holders EXCLUI o
   * vault da curve e mede a concentração sobre o CIRCULANTE — antes ela era
   * pulada por inteiro, e token com o circulante todo na mão de snipers passava
   * sem nenhuma checagem de distribuição (visto nos trades reais).
   */
  async analyzeToken(mint: string, curve = false): Promise<TokenAnalysis> {
    const onchain = await this.chain.getOnchainTokenInfo(mint).catch((err: Error) => {
      this.log.warn({ mint, err: err.message }, 'Leitura on-chain falhou');
      return null;
    });
    // Só depois de graduar, onde o sinal foi medido. Corre junto com o resto da
    // análise: o servidor do metadado é escolhido por quem criou o token.
    const postRead =
      onchain && !curve && this.cfg.risk.minPostAgeMin > 0 && this.sources.linkedPost
        ? onchain.metadataUri
          ? withTimeoutNull(this.sources.linkedPost(onchain.metadataUri), 10_000)
          : null
        : undefined;
    // Quem sabe quais contas são estruturais é a REDE, não o engine: derivar
    // aqui um endereço de bonding curve da Solana derrubaria o tick inteiro
    // num token EVM marcado como curve (a fourmeme, na BSC).
    const structural = onchain ? (this.chain.structuralAccounts?.(mint, onchain, curve) ?? []) : [];
    const holders = onchain
      ? await this.chain.getTopHolders(mint, onchain, structural).catch(() => null)
      : null;
    // Ligação entre carteiras do topo — só na curve (é onde mora o bundle) e
    // só como ÚLTIMO custo do funil: ~20-30 chamadas de RPC. Timeout de 12s
    // vira null — a análise nunca segura o tick.
    const linkage =
      onchain && curve && this.cfg.risk.linkageEnabled && this.chain.getHolderLinkage
        ? await withTimeoutNull(
            this.chain.getHolderLinkage(mint, onchain, structural, {
              topN: this.cfg.risk.linkageTopN,
              slotTolerance: this.cfg.risk.linkageSlotTolerance,
            }),
            12_000,
          )
        : undefined;
    if (linkage) {
      this.log.info(
        {
          mint,
          carteirasChecadas: linkage.checkedWallets,
          mesmoBloco: linkage.sameSlotCluster,
          mesmaMae: linkage.sharedFunderCluster,
          descartaveis: linkage.freshWallets,
          top10Pct: holders?.top10Pct,
        },
        'Carteiras do topo analisadas',
      );
    }
    const rugcheck = await this.sources.rugcheck(mint);
    // Na EVM não há como listar os maiores holders pelo RPC sem indexar
    // Transfer — mas a fonte de segurança já traz a lista. Sem este fallback,
    // TODO token de curve da BSC caía em "distribuição indisponível" e a
    // checagem de concentração simplesmente não existia naquela rede.
    const distribution = holders ?? (rugcheck.available ? (rugcheck.distribution ?? null) : null);
    const report = assessRisk(
      { onchain, holders: distribution, rugcheck, curve, linkage, post: await postRead },
      this.cfg.risk,
    );
    return { onchain, holders: distribution, linkage, rugcheck, report };
  }

  /**
   * Toda decisão FINAL do funil fica gravada com o snapshot da hora. É o dado
   * que o log jogava fora: o comando `replay` lê daqui e responde, com OHLCV
   * real, se as reprovações teriam dado lucro — calibração vira medição.
   * Também arma o cooldown: o token não volta à análise logo em seguida.
   */
  private decisionLog(
    mint: string,
    snap: PairSnapshot,
    entryScore: number,
    analysis: TokenAnalysis,
    nowTs: number,
  ): (stage: DecisionStage, outcome: string, ai?: { decision: string; confidence: number }) => void {
    const { report } = analysis;
    upsertTokenLog(
      this.db,
      mint,
      snap.symbol,
      report.score,
      report.verdict,
      JSON.stringify(report.flags),
      nowTs + this.cfg.loop.tokenCooldownMin * 60,
      nowTs,
    );
    return (stage, outcome, ai) =>
      recordDecision(this.db, {
        ts: nowTs,
        mode: this.broker.mode,
        mint,
        symbol: snap.symbol,
        stage,
        outcome,
        entryScore,
        riskScore: report.score,
        aiDecision: ai?.decision ?? null,
        aiConfidence: ai?.confidence ?? null,
        priceUsd: snap.priceUsd,
        configHash: configHash(this.cfg),
        snapshotJson: JSON.stringify(snap),
        analysisJson: JSON.stringify({ holders: analysis.holders, linkage: analysis.linkage ?? null }),
      });
  }

  /** null = IA desligada ou fora do ar. */
  private async askAdvisor(
    cand: Pick<Candidate, 'sources'>,
    snap: PairSnapshot,
    entry: EntryResult,
    analysis: TokenAnalysis,
  ): Promise<AdvisorVerdict | null> {
    if (!this.advisor) return null;
    const curve = isCurvePair(snap.dexId, this.cfg.entry);
    const rc = analysis.rugcheck;
    // Na curve o RugCheck conta o vault como carteira (top 10 perto de 100% em
    // token normal) e costuma devolver 0 holders: vale a leitura on-chain, que
    // já exclui o vault. Sem ela, a IA recebe "desconhecido", não o número errado.
    const rcTop10 = rc.available && !curve ? rc.top10Pct : null;
    const rcHolders = rc.available && !(curve && rc.holderCount === 0) ? rc.holderCount : null;
    const seen = analysis.holders;
    return this.advisor.judge({
      snap,
      sources: cand.sources,
      entryScore: entry.score,
      entryReasons: entry.reasons,
      report: analysis.report,
      holderCount: (curve ? seen?.holderCount : null) ?? rcHolders ?? seen?.holderCount ?? null,
      top10Pct: rcTop10 ?? seen?.top10Pct ?? null,
      lpLockedPct: rc.available ? rc.lpLockedPct : null,
      linkage: analysis.linkage ?? null,
      curve,
    });
  }

  // ───────────────────────────────────────────────────────────
  //  Alertas: o bot mostra, você decide
  // ───────────────────────────────────────────────────────────

  private recentlyAlerted(nowTs: number): Set<string> {
    const { enabled, repeatAfterMin } = this.cfg.alerts;
    if (!enabled) return new Set();
    return new Set(listAlerts(this.db, this.broker.mode, nowTs - repeatAfterMin * 60).map((a) => a.mint));
  }

  /** Grava o alerta e chama a janela. Devolve o motivo quando não avisa. */
  private async raiseAlert(
    cand: Pick<Candidate, 'mint' | 'sources'>,
    snap: PairSnapshot,
    entry: EntryResult,
    analysis: TokenAnalysis,
    source: AlertSource,
    signalTs: number | null,
    nowTs: number,
  ): Promise<string | null> {
    const { sizing, alerts } = this.cfg;
    const { mode } = this.broker;
    const suggested = positionSizeSol(
      {
        balanceSol: await this.broker.balanceSol().catch(() => 0),
        openPositions: listOpenPositions(this.db, mode).length,
        dailyRealizedPnlSol: 0,
        riskScore: analysis.report.score,
      },
      sizing,
    );
    // Daqui até gravar não há espera: as duas fontes não avisam o mesmo token.
    if (this.recentlyAlerted(nowTs).has(cand.mint)) return 'token já avisado há pouco';
    const lastHour = listAlerts(this.db, mode, nowTs - 3600);
    if (lastHour.length >= alerts.maxPerHour) return `limite de ${alerts.maxPerHour} alertas por hora`;
    const waiting = lastHour.filter((a) => a.status === 'aberto').length;

    const curve = isCurvePair(snap.dexId, this.cfg.entry);
    const rug = analysis.rugcheck;
    const uri = analysis.onchain?.metadataUri;
    const { story } = this.sources;
    const id = insertAlert(this.db, {
      ts: nowTs,
      mode,
      mint: cand.mint,
      symbol: snap.symbol,
      source,
      priceUsd: snap.priceUsd,
      details: {
        chain: this.chain.key,
        snap,
        curve,
        signalTs,
        entryScore: entry.score,
        entryReasons: entry.reasons,
        risk: analysis.report,
        holders: analysis.holders,
        linkage: analysis.linkage ?? null,
        lpLockedPct: rug.available && !curve ? rug.lpLockedPct : null,
        suggestedSol: Number((suggested ?? (sizing.maxPositionSol || sizing.minPositionSol)).toFixed(3)),
        links: marketLinks(this.chain.key, cand.mint, snap),
        ai: this.advisor ? 'lendo' : null,
        story: uri && story ? 'lendo' : null,
      },
    });
    this.log.info({ alerta: id, mint: cand.mint, symbol: snap.symbol, origem: source }, 'ALERTA — você decide');
    if (this.advisor) {
      void this.askAdvisor(cand, snap, entry, analysis)
        .catch(() => null)
        .then((ai) => this.completeAlert(id, { ai }));
    }
    if (uri && story) {
      void withTimeoutNull(story(uri), 20_000).then((read) => this.completeAlert(id, { story: read }));
    }
    if (waiting < alerts.maxWaiting) this.onAlert?.(id);
    return null;
  }

  private completeAlert(id: number, extra: Parameters<typeof addAlertDetails>[2]): void {
    // Pode chegar com o bot já encerrando e o banco fechado.
    try {
      addAlertDetails(this.db, id, extra);
    } catch (err) {
      this.log.debug({ alerta: id, err: (err as Error).message }, 'Complemento do alerta não foi gravado');
    }
  }

  private async signalLoop(): Promise<void> {
    while (!this.stopped) {
      try {
        for (const work of await this.checkSignals()) {
          void work.catch((err: Error) => this.log.warn({ err: err.message }, 'Sinal do SkyEye não foi analisado'));
        }
      } catch (err) {
        this.log.warn({ err: (err as Error).message }, 'Leitura dos sinais falhou');
      }
      await interruptibleSleep(SIGNAL_POLL_MS, () => this.stopped);
    }
  }

  /**
   * Um token com sinal do SkyEye passa pela análise de risco e vira alerta.
   * Devolve as análises em andamento: esperar por elas atrasaria o próximo sinal.
   */
  async checkSignals(nowTs = Math.floor(Date.now() / 1000)): Promise<Promise<void>[]> {
    const { alerts, discovery } = this.cfg;
    if (!alerts.enabled || !alerts.skyeye || this.paused || !this.sources.signals) return [];
    const skip = this.recentlyAlerted(nowTs);
    for (const p of listOpenPositions(this.db, this.broker.mode)) skip.add(p.mint);
    this.waitingSignals.push(...(await this.sources.signals()));
    this.waitingSignals = this.waitingSignals.filter(
      (s) =>
        nowTs - s.ts <= SIGNAL_WAIT_SEC &&
        !skip.has(s.mint) &&
        !discovery.excludeMints.includes(s.mint) &&
        !isOnCooldown(this.db, s.mint, nowTs),
    );
    if (this.waitingSignals.length === 0) return [];
    const solUsd = this.lastSolUsd ?? (await this.solPriceUsd());
    if (solUsd === null) return [];
    const snaps = await this.sources.pairs(this.waitingSignals.map((s) => s.mint));
    const ready = this.waitingSignals.filter((s) => snaps.has(s.mint));
    this.waitingSignals = this.waitingSignals.filter((s) => !snaps.has(s.mint));
    return ready.map((s) => this.alertFromSignal(s, snaps.get(s.mint)!, solUsd, nowTs));
  }

  private async alertFromSignal(signal: SkySignal, found: PairSnapshot, solUsd: number, nowTs: number): Promise<void> {
    const source: AlertSource = signal.type === SMART_MONEY ? 'smart-money' : 'sinal-geral';
    const spot = (await this.sources.spotPrices?.([signal.mint]).catch(() => null))?.get(signal.mint);
    const snap = spot === undefined ? found : repriceSnap(found, spotToUsd(found, spot, solUsd));
    const analysis = await this.analyzeToken(signal.mint, isCurvePair(snap.dexId, this.cfg.entry));
    const decide = this.decisionLog(signal.mint, snap, 0, analysis, nowTs);
    const { report } = analysis;
    if (report.verdict !== 'approved') {
      const verdict = report.verdict === 'vetoed' ? 'vetado' : 'reprovado';
      decide('risco', `SkyEye, ${verdict}: ${report.flags.map((f) => f.label).join('; ')}`);
      this.log.info(
        { mint: signal.mint, symbol: snap.symbol, riskScore: report.score, flags: report.flags.map((f) => f.id) },
        'Sinal do SkyEye reprovado no risco — sem alerta',
      );
      return;
    }
    const entry: EntryResult = {
      eligible: true,
      score: 0,
      reasons: [source === 'smart-money' ? 'SkyEye: smart money comprou' : 'SkyEye: disparo de preço'],
    };
    const cand = { mint: signal.mint, sources: [`skyeye-${source}`] };
    const refused = await this.raiseAlert(cand, snap, entry, analysis, source, signal.ts, Math.floor(Date.now() / 1000));
    decide(refused ? 'capacidade' : 'alerta', refused ?? 'SkyEye, mostrado para você decidir');
  }

  private async followLoop(): Promise<void> {
    while (!this.stopped) {
      try {
        await this.followAlerts();
      } catch (err) {
        this.log.debug({ err: (err as Error).message }, 'Acompanhamento dos alertas falhou');
      }
      await interruptibleSleep(FOLLOW_MS, () => this.stopped);
    }
  }

  /** Encerra os vencidos e anota o preço de 15 e 60 minutos depois de cada alerta. */
  async followAlerts(nowTs = Math.floor(Date.now() / 1000)): Promise<void> {
    const alerts = listAlerts(this.db, this.broker.mode, nowTs - 3600 - RESULT_LATE_SEC);
    for (const a of alerts) {
      if (a.status === 'aberto' && !this.buyingAlerts.has(a.id) && this.secondsLeft(a, nowTs) <= 0) {
        closeAlert(this.db, a.id, 'expirado', nowTs);
      }
    }
    const due = alerts.flatMap((alert) =>
      ([15, 60] as const)
        .filter((min) => {
          const late = nowTs - alert.ts - min * 60;
          return (min === 15 ? alert.pct15m : alert.pct60m) === null && late >= 0 && late <= RESULT_LATE_SEC;
        })
        .map((min) => ({ alert, min })),
    );
    for (const { alert, min } of due) {
      const usd = await this.alertPrice(alert);
      if (usd !== null) setAlertResult(this.db, alert.id, min, (usd / alert.priceUsd - 1) * 100);
    }
  }

  private secondsLeft(alert: Alert, nowTs: number): number {
    return alert.ts + this.cfg.alerts.expiresMin * 60 - nowTs;
  }

  private async alertPrice(alert: Alert): Promise<number | null> {
    const known = this.alertPrices.get(alert.mint);
    if (known && Date.now() - known.at < PRICE_CACHE_MS) return known.usd;
    const { snap } = alert.details;
    const solUsd = this.lastSolUsd ?? (await this.solPriceUsd());
    const spot = (await this.sources.spotPrices?.([alert.mint]).catch(() => null))?.get(alert.mint);
    const usd =
      spot !== undefined && solUsd !== null
        ? spotToUsd(snap, spot, solUsd)
        : ((await this.sources.pairs([alert.mint]).catch(() => null))?.get(alert.mint)?.priceUsd ?? null);
    if (this.alertPrices.size > 200) this.alertPrices.clear();
    this.alertPrices.set(alert.mint, { at: Date.now(), usd });
    return usd;
  }

  /** O alerta com o preço de agora. null = não existe. */
  async alertView(id: number, nowTs = Math.floor(Date.now() / 1000)): Promise<AlertView | null> {
    const alert = getAlert(this.db, id);
    if (!alert) return null;
    const open = alert.status === 'aberto';
    return {
      ...alert,
      priceNowUsd: open ? await this.alertPrice(alert) : null,
      secondsLeft: open ? Math.max(0, this.secondsLeft(alert, nowTs)) : 0,
    };
  }

  get alertsOn(): boolean {
    return this.cfg.alerts.enabled;
  }

  get chainKey(): ChainAdapter['key'] {
    return this.chain.key;
  }

  /** Os alertas das últimas 24h, para o painel. */
  recentAlerts(nowTs = Math.floor(Date.now() / 1000)): Alert[] {
    return listAlerts(this.db, this.broker.mode, nowTs - 86_400);
  }

  /** Você respondeu sem comprar pelo bot. */
  dismissAlert(id: number, status: 'ignorado' | 'por_fora', nowTs = Math.floor(Date.now() / 1000)): void {
    if (this.buyingAlerts.has(id) || !closeAlert(this.db, id, status, nowTs)) {
      throw new Error('Este alerta já foi encerrado');
    }
  }

  /** Você clicou em "Comprar". Daí em diante a posição segue as saídas do bot. */
  async buyAlert(id: number, solAmount: number, nowTs = Math.floor(Date.now() / 1000)): Promise<void> {
    const alert = getAlert(this.db, id);
    if (!alert || alert.mode !== this.broker.mode) throw new Error('Alerta não encontrado');
    if (alert.status !== 'aberto' || this.secondsLeft(alert, nowTs) <= 0) throw new Error('Este alerta já foi encerrado');
    if (this.buyingAlerts.has(id)) throw new Error('Esta compra já está em andamento');
    this.buyingAlerts.add(id);
    try {
      const { mint, details } = alert;
      if (getOpenPositionByMint(this.db, this.broker.mode, mint)) throw new Error('Já existe posição aberta neste token');
      const blocked = await this.buyBlock(nowTs);
      if (blocked) throw new Error(`Compra recusada: ${blocked}`);
      const available = (await this.broker.balanceSol()) - this.cfg.sizing.reserveSol;
      if (solAmount > available) throw new Error(`Saldo disponível: ${available.toFixed(3)} SOL`);
      const solUsd = await this.solPriceUsd();
      if (solUsd === null) throw new Error('Sem preço do SOL — tente de novo em instantes');
      const priceNow = await this.alertPrice(alert);
      const snap = priceNow === null ? details.snap : repriceSnap(details.snap, priceNow);
      const failure = await this.placeBuy(mint, solAmount, snap, solUsd, {
        entryScore: details.entryScore,
        riskScore: details.risk.score,
        reasons: `você decidiu (${details.entryReasons.join(', ')})`,
        nowTs,
      });
      if (failure) throw failure;
      closeAlert(this.db, id, 'comprado', nowTs, solAmount);
    } finally {
      this.buyingAlerts.delete(id);
    }
  }

  private async tryEnter(
    cand: Candidate,
    snap: PairSnapshot,
    entry: EntryResult,
    solUsd: number,
    dailyPnlSol: number,
    nowTs: number,
    tally?: Record<string, number>,
  ): Promise<'comprado' | 'alerta' | null> {
    const curve = isCurvePair(snap.dexId, this.cfg.entry);
    const analysis = await this.analyzeToken(cand.mint, curve);
    const { report } = analysis;

    const decide = this.decisionLog(cand.mint, snap, entry.score, analysis, nowTs);

    if (report.verdict !== 'approved') {
      // Sem esta linha a camada de risco inteira (RugCheck/GoPlus, holders,
      // bundle) era INVISÍVEL no funil do heartbeat e do painel: o operador
      // via só os gates e não sabia quantos tokens o risco matou.
      if (tally) tally['risco'] = (tally['risco'] ?? 0) + 1;
      this.log.info(
        {
          mint: cand.mint,
          symbol: snap.symbol,
          verdict: report.verdict,
          riskScore: report.score,
          flags: report.flags.map((f) => f.id),
        },
        'Risco reprovou o token',
      );
      const verdict = report.verdict === 'vetoed' ? 'vetado' : 'reprovado';
      decide('risco', `${verdict}: ${report.flags.map((f) => f.label).join('; ')}`);
      return null;
    }

    if (this.cfg.alerts.enabled) {
      const refused = await this.raiseAlert(cand, snap, entry, analysis, 'filtros', null, nowTs);
      decide(refused ? 'capacidade' : 'alerta', refused ?? 'mostrado para você decidir');
      return refused ? null : 'alerta';
    }

    // ÚLTIMO filtro: segunda opinião da IA, com o dossiê completo já coletado.
    // Veredito null = IA indisponível → fail-open, a compra segue pelos
    // critérios quantitativos (o bot nunca depende da IA para operar).
    let aiNote = '';
    if (this.advisor) {
      const verdict = await this.askAdvisor(cand, snap, entry, analysis);
      if (verdict) {
        // O veto tem que ser SIMÉTRICO: minConfidence filtra as aprovações e
        // minSkipConfidence filtra os vetos. O prompt manda a IA, na dúvida,
        // pular com confiança baixa — sem o segundo limiar essa dúvida
        // bloqueava como se fosse certeza (medido: 11 de 11 candidatos que
        // passaram em gates+risco morreram num "pular" de 66–78).
        const lowConfidenceSkip =
          verdict.decision === 'pular' && verdict.confidence < this.cfg.ai.minSkipConfidence;
        const approved =
          (verdict.decision === 'comprar' && verdict.confidence >= this.cfg.ai.minConfidence) ||
          lowConfidenceSkip;
        this.log.info(
          {
            mint: cand.mint,
            symbol: snap.symbol,
            decisao: verdict.decision,
            confianca: verdict.confidence,
            motivo: verdict.reason,
          },
          approved
            ? lowConfidenceSkip
              ? 'IA em dúvida (pular com confiança baixa) — critérios quantitativos decidem'
              : 'IA aprovou a entrada'
            : 'IA reprovou a entrada',
        );
        if (!approved) {
          if (tally) tally['ia'] = (tally['ia'] ?? 0) + 1;
          decide('ia', verdict.reason, verdict);
          return null;
        }
        aiNote = lowConfidenceSkip
          ? ` · IA em dúvida (${verdict.confidence}%): ${verdict.reason}`
          : ` · IA ${verdict.confidence}%: ${verdict.reason}`;
      }
    }

    // Capacidade reavaliada AQUI: compras anteriores deste mesmo tick já podem
    // ter consumido saldo ou o teto de posições.
    const balanceNow = await this.broker.balanceSol();
    const openNow = listOpenPositions(this.db, this.broker.mode).length;
    const size = positionSizeSol(
      {
        balanceSol: balanceNow,
        openPositions: openNow,
        dailyRealizedPnlSol: dailyPnlSol,
        openUnrealizedSol: this.unrealizedSol,
        riskScore: report.score,
      },
      this.cfg.sizing,
    );
    if (size === null) {
      this.log.debug({ mint: cand.mint }, 'Sem tamanho de posição viável');
      decide('capacidade', 'sem tamanho de posição viável');
      return null;
    }

    const drift = await this.entryDriftPct(snap, solUsd);
    const maxDrift = this.cfg.execution.maxEntryDriftPct;
    if (drift !== null && Math.abs(drift) > maxDrift) {
      if (tally) tally['preco'] = (tally['preco'] ?? 0) + 1;
      this.log.info(
        { mint: cand.mint, symbol: snap.symbol, variacaoPct: Number(drift.toFixed(1)) },
        'Preço andou demais durante a análise — compra cancelada',
      );
      decide('preco', `preço andou ${drift.toFixed(1)}% durante a análise (máx ${maxDrift}%)`);
      return null;
    }

    const reasons = entry.reasons.join(', ') + aiNote;
    const failure = await this.placeBuy(cand.mint, size, snap, solUsd, {
      entryScore: entry.score,
      riskScore: report.score,
      reasons,
      nowTs,
    });
    if (failure) return null;
    decide('comprado', reasons);
    return 'comprado';
  }

  /** Envia a compra e grava o que aconteceu. null = comprou; senão, o erro. */
  private async placeBuy(
    mint: string,
    size: number,
    snap: PairSnapshot,
    solUsd: number,
    why: { entryScore: number; riskScore: number; reasons: string; nowTs: number },
  ): Promise<Error | null> {
    const { entryScore, riskScore, reasons, nowTs } = why;
    try {
      const fill = await this.broker.buy(mint, size, snap, solUsd);
      this.settleBuy(mint, snap, entryScore, riskScore, reasons, fill, nowTs);
      return null;
    } catch (err) {
      recordOrder(this.db, {
        positionId: null,
        ts: nowTs,
        mode: this.broker.mode,
        side: 'buy',
        mint,
        solAmount: size,
        tokenAmount: 0,
        priceUsd: snap.priceUsd,
        mcapUsd: snapMcap(snap),
        venue: null,
        txSig: err instanceof UnknownTxOutcomeError ? err.signature : null,
        ok: false,
        error: (err as Error).message,
      });
      // Compra com destino desconhecido: a tx PODE ter executado. Se os tokens
      // chegaram na carteira, adotá-los como posição é obrigatório — sem isso
      // eles ficam órfãos, fora do stop loss e de toda gestão de saída.
      if (err instanceof UnknownTxOutcomeError) {
        const balance = await this.chain.tokenBalanceUi(mint).catch(() => 0);
        if (balance > 0) {
          this.log.warn(
            { mint, txSig: err.signature, tokensQty: balance },
            'Compra com destino desconhecido ATERRISSOU — adotando os tokens como posição',
          );
          const fill = {
            tokensQty: balance,
            solSpent: size,
            usdSpent: size * solUsd,
            priceUsd: (size * solUsd) / balance,
            txSig: err.signature,
          };
          this.settleBuy(mint, snap, entryScore, riskScore, `${reasons} (adotada pós-timeout)`, fill, nowTs);
          return null;
        }
      }
      this.log.error({ mint, err: (err as Error).message }, 'Compra falhou');
      return err as Error;
    }
  }

  /** Grava posição + ordem de uma compra que (comprovadamente) aconteceu. */
  private settleBuy(
    mint: string,
    snap: PairSnapshot,
    entryScore: number,
    riskScore: number,
    entryReasons: string,
    fill: BuyFill,
    nowTs: number,
  ): void {
    const position = insertPosition(this.db, {
      mode: this.broker.mode,
      chain: this.chain.key,
      mint,
      symbol: snap.symbol,
      entryTs: nowTs,
      entryLiquidityUsd: snap.liquidityUsd ?? 0,
      entryMcapUsd: snapMcap(snap),
      entryScore,
      entryRiskScore: riskScore,
      entryReasons,
      fill,
    });
    recordOrder(this.db, {
      positionId: position.id,
      ts: nowTs,
      mode: this.broker.mode,
      side: 'buy',
      mint,
      solAmount: fill.solSpent,
      tokenAmount: fill.tokensQty,
      priceUsd: fill.priceUsd,
      mcapUsd: snapMcap(snap),
      venue: fill.venue ?? null,
      txSig: fill.txSig,
      ok: true,
    });
    this.log.info(
      {
        mint,
        symbol: snap.symbol,
        solSpent: fill.solSpent.toFixed(4),
        entryScore,
        riskScore,
      },
      'ENTRADA executada',
    );
  }

  // ───────────────────────────────────────────────────────────
  //  Operações manuais (CLI)
  // ───────────────────────────────────────────────────────────

  async manualBuy(mint: string, solAmount: number, force: boolean): Promise<void> {
    const nowTs = Math.floor(Date.now() / 1000);
    const solUsd = await this.solPriceUsd();
    if (solUsd === null) throw new Error('Sem preço do SOL — tente de novo em instantes');

    if (getOpenPositionByMint(this.db, this.broker.mode, mint)) {
      throw new Error('Já existe posição aberta neste token');
    }
    const snap = (await this.sources.pairs([mint])).get(mint);
    if (!snap) throw new Error('Token sem par negociável no indexador');

    const analysis = await this.analyzeToken(mint, isCurvePair(snap.dexId, this.cfg.entry));
    if (analysis.report.verdict !== 'approved' && !force) {
      const flags = analysis.report.flags.map((f) => `  - [${f.severity}] ${f.label}`).join('\n');
      throw new Error(
        `Risco reprovou (${analysis.report.verdict}, score ${analysis.report.score}):\n${flags}\nUse --force para comprar mesmo assim.`,
      );
    }

    const fill = await this.broker.buy(mint, solAmount, snap, solUsd);
    this.settleBuy(
      mint,
      snap,
      0,
      analysis.report.score,
      force ? 'manual (--force)' : 'manual',
      fill,
      nowTs,
    );
  }

  async manualSell(mint: string, portionPct: number): Promise<void> {
    const nowTs = Math.floor(Date.now() / 1000);
    const solUsd = await this.solPriceUsd();
    if (solUsd === null) throw new Error('Sem preço do SOL — tente de novo em instantes');

    const pos = getOpenPositionByMint(this.db, this.broker.mode, mint);
    if (!pos) throw new Error(`Nenhuma posição aberta em ${mint} no modo ${this.broker.mode}`);
    if (this.selling.has(pos.id)) {
      throw new Error(`Já existe uma venda de ${pos.symbol} em andamento — aguarde a confirmação`);
    }

    const snap = (await this.sources.pairs([mint])).get(mint) ?? this.syntheticSnap(pos);
    await this.sellPosition(pos, portionPct, snap, solUsd, 'manual', nowTs);
  }

  async manualSellAll(): Promise<void> {
    const open = listOpenPositions(this.db, this.broker.mode);
    for (const pos of open) {
      await this.manualSell(pos.mint, 100);
    }
  }
}

async function interruptibleSleep(ms: number, isStopped: () => boolean): Promise<void> {
  const step = 500;
  for (let waited = 0; waited < ms; waited += step) {
    if (isStopped()) return;
    await new Promise((r) => setTimeout(r, Math.min(step, ms - waited)));
  }
}
