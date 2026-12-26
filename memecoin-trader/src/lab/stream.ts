import type { Logger } from '../log.js';
import { eventsFromLogs, PUMP_PROGRAM, WSOL, type PumpEvent } from './events.js';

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
const RECONNECT_MS = 1_000;
/** Depois de graduar, por quanto tempo seguir o pool. */
const POOL_WATCH_MS = 90 * 60_000;
const SEEN_MAX = 60_000;

export type StreamListener = (event: PumpEvent, ts: number, slot: number) => void;

/**
 * Fita de trades do pump.fun. Mantém DUAS conexões iguais e descarta a cópia
 * de cada transação: o RPC público derruba o websocket a cada ~20s, e com uma
 * conexão só cada queda abria um buraco no histórico do token.
 */
export class PumpStream {
  private readonly sockets: (WsLike | null)[] = [null, null];
  private readonly lastMessage = [0, 0];
  private readonly seen = new Set<string>();
  private readonly pools = new Map<string, number>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private nextId = 1;
  private stopped = false;
  private lastAny = Date.now();
  /** Segundos somados em que NENHUMA conexão entregou nada. */
  gapSec = 0;
  transactions = 0;

  constructor(
    private readonly url: string,
    private readonly onEvent: StreamListener,
    private readonly log: Logger,
    private readonly open: WsFactory = defaultWs,
  ) {}

  start(): void {
    this.connect(0);
    this.later(() => this.connect(1), 3_000);
    const watchdog = setInterval(() => this.checkStalls(), 5_000);
    this.timers.add(watchdog);
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const socket of this.sockets) socket?.close();
  }

  private later(fn: () => void, ms: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.stopped) fn();
    }, ms);
    this.timers.add(timer);
  }

  private connect(slot: number): void {
    let socket: WsLike;
    try {
      socket = this.open(this.url);
    } catch (err) {
      // A URL pode ter chave de API: só o tipo do erro vai para o log.
      this.log.warn({ erro: (err as Error).name }, 'Fita: não abriu o websocket');
      this.later(() => this.connect(slot), RECONNECT_MS * 5);
      return;
    }
    this.sockets[slot] = socket;
    this.lastMessage[slot] = Date.now();
    socket.addEventListener('open', () => {
      this.subscribe(socket, PUMP_PROGRAM);
      const now = Date.now();
      for (const [pool, since] of this.pools) {
        if (now - since > POOL_WATCH_MS) this.pools.delete(pool);
        else this.subscribe(socket, pool);
      }
    });
    socket.addEventListener('message', (event) => this.receive(slot, String(event.data)));
    socket.addEventListener('close', () => {
      if (this.sockets[slot] !== socket) return; // já substituída pelo vigia
      this.sockets[slot] = null;
      this.later(() => this.connect(slot), RECONNECT_MS);
    });
    socket.addEventListener('error', () => {
      // O 'close' vem em seguida e reconecta.
    });
  }

  private subscribe(socket: WsLike | null, address: string): void {
    if (socket?.readyState !== OPEN) return;
    socket.send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: this.nextId++,
        method: 'logsSubscribe',
        params: [{ mentions: [address] }, { commitment: 'processed' }],
      }),
    );
  }

  private checkStalls(): void {
    const now = Date.now();
    this.sockets.forEach((socket, slot) => {
      if (!socket || now - this.lastMessage[slot]! < STALL_MS) return;
      this.sockets[slot] = null;
      socket.close();
      this.connect(slot);
    });
  }

  private receive(slot: number, raw: string): void {
    let result: LogsNotification | undefined;
    try {
      result = (JSON.parse(raw) as { params?: { result?: LogsNotification } }).params?.result;
    } catch {
      return;
    }
    if (!result?.value) return; // confirmação de assinatura
    const { value, context } = result;
    const now = Date.now();
    this.lastMessage[slot] = now;
    if (now - this.lastAny > 2_000) this.gapSec += (now - this.lastAny) / 1000;
    this.lastAny = now;
    // Transação que falhou também gera log, mas não mexeu em preço nenhum.
    if (value.err || this.seen.has(value.signature)) return;
    this.remember(value.signature);
    this.transactions++;
    for (const event of eventsFromLogs(value.logs ?? [])) {
      if (event.kind === 'pool' && event.quote === WSOL && !this.pools.has(event.pool)) {
        this.pools.set(event.pool, now);
        for (const socket of this.sockets) this.subscribe(socket, event.pool);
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
