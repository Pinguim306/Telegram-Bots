import type { Logger } from '../log.js';
import { eventsFromLogs, isGraduation, PUMP_PROGRAM, type PumpEvent } from './events.js';

/** O subconjunto de WebSocket que usamos (o global do Node não está nas libs). */
export interface WsLike {
  readyState: number;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
  send(data: string): void;
  close(): void;
}
export type WsFactory = (url: string) => WsLike;

interface LogsNotification {
  context: { slot: number };
  value: { signature: string; err: unknown; logs: string[] | null };
}

const defaultWs: WsFactory = (url) => {
  const WS = (globalThis as Record<string, unknown>).WebSocket as new (url: string) => WsLike;
  return new WS(url);
};

const OPEN = 1;
/** Sem nenhuma mensagem por este tempo, a conexão morreu sem avisar. */
const STALL_MS = 15_000;
const RECONNECT_MS = 250;
const RECONNECT_MAX_MS = 30_000;
/** Intervalo entre trocas de conexão: começa curto e se ajusta ao atraso medido. */
const ROTATE_START_MS = 6_000;
const ROTATE_MIN_MS = 4_000;
const ROTATE_MAX_MS = 5 * 60_000;
/** Slots que a conexão velha estava atrás da nova na hora da troca. */
const LAG_OK = 3;
const LAG_HIGH = 9;
/** Quanto a conexão nova espera a velha terminar de entregar o atrasado. */
const HANDOVER_MS = 12_000;
/** Depois de graduar, por quanto tempo seguir o pool. */
const POOL_WATCH_MS = 90 * 60_000;
const SEEN_MAX = 60_000;

export type StreamListener = (event: PumpEvent, ts: number, slot: number) => void;

interface Conn {
  socket: WsLike;
  startedAt: number;
  lastMessage: number;
  /** Primeiro slot entregue. 0 = ainda não entregou nada. */
  firstSlot: number;
  /** Mensagens guardadas enquanto a conexão anterior termina a parte dela. */
  held: LogsNotification[];
}

/**
 * Fita de trades do pump.fun. Medido no RPC público: cada conexão recebe uns
 * 600 KB/s, menos do que a fita precisa. Ela vai ficando para trás (1 a 2 slots
 * por segundo) e é derrubada com uns 30 slots de atraso, levando junto o que ainda
 * não tinha entregado. Com reconexão simples, ou mesmo com duas conexões abertas,
 * isso custava de 8% a 14% dos slots.
 *
 * Por isso a troca é planejada: a conexão nova abre antes de o atraso crescer, e o
 * que ela entrega espera a velha chegar ao mesmo ponto. Nada se perde e os trades
 * saem em ordem.
 */
export class PumpStream {
  private current: Conn | null = null;
  private incoming: Conn | null = null;
  private rotateMs = ROTATE_START_MS;
  private retryMs = RECONNECT_MS;
  private retryTimer: NodeJS.Timeout | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  private readonly seen = new Set<string>();
  private readonly pools = new Map<string, number>();
  private nextId = 1;
  private stopped = false;
  private firstSlot = 0;
  private lastSlot = 0;
  /** Slots da rede que nenhuma conexão entregou. */
  lostSlots = 0;
  transactions = 0;
  bytes = 0;

  constructor(
    private readonly url: string,
    private readonly onEvent: StreamListener,
    private readonly log: Logger,
    private readonly open: WsFactory = defaultWs,
  ) {}

  /** Parte da rede que a fita perdeu, em %. */
  get lostPct(): number {
    const span = this.lastSlot - this.firstSlot + 1;
    return this.firstSlot > 0 ? (100 * this.lostSlots) / span : 0;
  }

  start(): void {
    this.connect();
    this.watchdog = setInterval(() => this.watch(), 500);
  }

  stop(): void {
    this.stopped = true;
    if (this.watchdog) clearInterval(this.watchdog);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.current?.socket.close();
    this.incoming?.socket.close();
  }

  private connect(): void {
    if (this.stopped || this.incoming) return;
    let socket: WsLike;
    try {
      socket = this.open(this.url);
    } catch (err) {
      // A URL pode ter chave de API: só o tipo do erro vai para o log.
      this.log.warn({ erro: (err as Error).name }, 'Fita: não abriu o websocket');
      this.retry();
      return;
    }
    const now = Date.now();
    const conn: Conn = { socket, startedAt: now, lastMessage: now, firstSlot: 0, held: [] };
    this.incoming = conn;
    socket.addEventListener('open', () => {
      this.subscribe(socket, PUMP_PROGRAM);
      const now = Date.now();
      for (const [pool, since] of this.pools) {
        if (now - since > POOL_WATCH_MS) this.pools.delete(pool);
        else this.subscribe(socket, pool);
      }
    });
    socket.addEventListener('message', (event) => this.receive(conn, String(event.data)));
    socket.addEventListener('close', () => this.lost(conn));
    socket.addEventListener('error', () => {
      // O 'close' vem em seguida e reconecta.
    });
  }

  /** Quem ainda não entregou nada espera cada vez mais para tentar de novo. */
  private retry(): void {
    if (this.stopped || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, RECONNECT_MAX_MS);
  }

  private lost(conn: Conn): void {
    if (conn === this.incoming) this.incoming = null;
    else if (conn === this.current) {
      this.current = null;
      // Caiu antes da troca planejada: a próxima precisa ser bem mais cedo.
      this.rotateMs = Math.max(ROTATE_MIN_MS, (Date.now() - conn.startedAt) / 2);
      if (this.incoming && this.incoming.firstSlot > 0) this.promote(this.incoming);
    } else return; // já substituída
    if (!this.incoming && !this.current) this.retry();
  }

  /** A conexão nova assume: entrega o que guardou e a velha fecha. */
  private promote(conn: Conn): void {
    const old = this.current;
    this.current = conn;
    this.incoming = null;
    this.retryMs = RECONNECT_MS;
    old?.socket.close();
    // Slot sem líder existe; só conta como perda quando some mais de um seguido.
    const hole = conn.firstSlot - this.lastSlot - 1;
    if (this.lastSlot > 0 && hole > 1) this.lostSlots += hole;
    const held = conn.held;
    conn.held = [];
    for (const message of held) this.deliver(message);
  }

  private watch(): void {
    const now = Date.now();
    for (const conn of [this.incoming, this.current]) {
      if (!conn || now - conn.lastMessage < STALL_MS) continue;
      conn.socket.close();
      this.lost(conn);
    }
    const next = this.incoming;
    if (next && next.firstSlot > 0 && now - next.startedAt > HANDOVER_MS) this.promote(next);
    if (this.current && now - this.current.startedAt >= this.rotateMs) this.connect();
  }

  private subscribe(socket: WsLike | null, address: string): void {
    if (socket?.readyState !== OPEN) return;
    socket.send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: this.nextId++,
        method: 'logsSubscribe',
        params: [{ mentions: [address] }, { commitment: 'confirmed' }],
      }),
    );
  }

  private receive(conn: Conn, raw: string): void {
    this.bytes += raw.length;
    let result: LogsNotification | undefined;
    try {
      result = (JSON.parse(raw) as { params?: { result?: LogsNotification } }).params?.result;
    } catch {
      return;
    }
    if (!result?.value) return; // confirmação de assinatura
    conn.lastMessage = Date.now();
    const slot = result.context.slot;
    if (conn === this.current) {
      this.deliver(result);
      // O slot em que a nova entrou pode ter vindo pela metade: a velha o termina.
      const next = this.incoming;
      if (next && next.firstSlot > 0 && slot > next.firstSlot) this.promote(next);
      return;
    }
    if (conn !== this.incoming) return; // já substituída, ainda fechando
    if (conn.firstSlot === 0) {
      conn.firstSlot = slot;
      if (this.current) this.tune(slot - this.lastSlot);
    }
    conn.held.push(result);
    if (!this.current || this.lastSlot > conn.firstSlot) this.promote(conn);
  }

  /** Atraso pequeno na troca: dá para trocar menos. Grande: trocar mais cedo. */
  private tune(lagSlots: number): void {
    if (lagSlots <= LAG_OK) this.rotateMs = Math.min(this.rotateMs * 2, ROTATE_MAX_MS);
    else if (lagSlots >= LAG_HIGH) this.rotateMs = Math.max(this.rotateMs * 0.7, ROTATE_MIN_MS);
  }

  private deliver({ value, context }: LogsNotification): void {
    this.firstSlot ||= context.slot;
    this.lastSlot = Math.max(this.lastSlot, context.slot);
    // Transação que falhou também gera log, mas não mexeu em preço nenhum.
    if (value.err || this.seen.has(value.signature)) return;
    this.remember(value.signature);
    this.transactions++;
    const now = Date.now();
    for (const event of eventsFromLogs(value.logs ?? [])) {
      if (event.kind === 'pool' && !isGraduation(event)) continue;
      if (event.kind === 'pool' && !this.pools.has(event.pool)) {
        this.pools.set(event.pool, now);
        for (const conn of [this.current, this.incoming]) this.subscribe(conn?.socket ?? null, event.pool);
      }
      this.onEvent(event, now / 1000, context.slot);
    }
  }

  private remember(signature: string): void {
    this.seen.add(signature);
    if (this.seen.size <= SEEN_MAX) return;
    let drop = SEEN_MAX / 2;
    for (const old of this.seen) {
      this.seen.delete(old);
      if (--drop <= 0) break;
    }
  }
}
