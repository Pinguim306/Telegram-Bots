import { describe, expect, it } from 'vitest';
import pino from 'pino';
import { decodePumpEvent, eventsFromLogs, PUMP_PROGRAM, WSOL, type PumpEvent } from '../src/lab/events.js';
import { PumpStream, type WsLike } from '../src/lab/stream.js';

/** Capturados da rede em 26/12/2026: um evento real de cada tipo. */
const CREATE =
  'G3KpTd7rY3YHAAAASHVwc2Z1bgcAAABIdXBzZnVuQwAAAGh0dHBzOi8vaXBmcy5pby9pcGZzL1FtZWdRV0hFTkt1Qnh0MXBSTlBhNHBodGladjdtZXlWWWN3eGM2RkZmVE00aWmRZVlJ0SThuPUZFsb6jdi97Nb1/+QBt9aO8uLSHW/yHwgb0rn8GdeQ+1XzDrkynHTUmuxQUK+rPASTWDWraOIA+xspXxXC4aQabeOsjdTyWBW4ruXfoFMFb6GqmX5hDNz7GylfFcLhpBpt46yN1PJYFbiu5d+gUwVvoaqZfmEM3LxAL2sAAAAAABDYR+PPAwAArCP8BgAAAAB4xftR0QIAAIDGpH6NAwAG3fbh7nWP3hhCXbzkbM3athr8TYO5DSf+vfko2KGL/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAArCP8BgAAAAAAAAAAAAAAAAA=';
const BUY =
  'vdt/007mYe5xGc9W1Rx/NjVEtN6Fm61c9nhnNFY2065/V8W6V+oTbz4dDQIAAAAABayRTR0BAAAB5fuVI20+aNGf7x44lv3UCAjSXsybAUuNSzA/s8PpR+e5QC9rAAAAAFwFLQEHAAAA+ytIliXNAwBcWQkFAAAAAPuTNUqUzgIA';
const SELL =
  'vdt/007mYe5aDfN+jXNeiPAKzYXOKi6v9v3AXpU2MUc/qpPESL5Uz8wagAMAAAAALCvKNTsBAAAAonuKwrVEoWhZcRtJcArX1/bGNZDt/U+fGnA9R1XB8Gu5QC9rAAAAADyDjrEIAAAAmOxMgRUQAwA812q1AQAAAJhUOjWEEQIA';
const POOL =
  'sTEM0qB2p3TCQC9rAAAAAAAAWxczLfMfhReJxhsFzXc1W/rpy1B0E1MObEeT1T+lbkUGm4hX/quBhPtof2NGGMA12sQ53BrrO1WYoPAAAAAAAaKYDiZszvOiSCCcEY1/3viTNWkedqJaG1kQnoIUvtc+CQYAeu7TEwAAAEAIgM/9tAAAAHru0xMAAABACIDP/bQAAGQAAAAAAAAA9R0Ofb4DAACRHQ59vgMAAP/bP0GTpf156xY4IYApflx2YtgkIVOXR/VS6A79AAGCGbNBw7Ps2JhPI6bpGxed1bX0Dtz1LmUIf2Xw79MhPRYRFRj7nTRs7xMfDrCmoP6HBYiE7Gepo91DK6TkqJzATAW1pDQmQSzQmCYZFkThjVXS2m58E391fXUsESdHrKZ2';
const AMM_BUY =
  'Z/RSHyz1d3e5QC9rAAAAAN0TLCgAAAAAsTLsuwIAAAAAAAAAAAAAALA97hsDAAAAxNIRNjgAAAAj/XG3zQMAALEy7LsCAAAAGQAAAAAAAABVnL4BAAAAAAUAAAAAAAAAeFJZAAAAAAA54JK7AgAAAORD1LkCAAAAB+qhMLwwAA0g1qUoelZOI1PTeOgZtHjuRQaW+ryexs4h2iDV6MXE4/r3yBSsbkJF/Om6/nOie2TND/AzrQUlyLqP+cdgNQ==';
const AMM_SELL =
  'Pi83CqUD3Cq5QC9rAAAAALOkAAAAAAAAQu6aCAAAAACzpAAAAAAAAAAAAAAAAAAAE7OgDkEAAADhnTOoEG8DAMpysQgAAAAAGQAAAAAAAABKkAUAAAAAAAUAAAAAAAAA3BwBAAAAAACA4qsIAAAAAKTFqggAAAAA/S/LPF6CJPcUZ8nde8lPRy1HGF7mEE3rSFLOy1RDEt443dEXH//QvjiigdJG04Kizb2KCYjTiRmp3sZzGfF6nkx17lvDdWjRWl08iiJJim5z1tYRqKLBbCVBvmMnPrt1';

const decode = (b64: string): PumpEvent | null => decodePumpEvent(Buffer.from(b64, 'base64'));

describe('eventos do pump.fun', () => {
  it('lê o lançamento de um token', () => {
    expect(decode(CREATE)).toEqual({
      kind: 'create',
      mint: 'AnZkUVgooTc7ogKdmw85Lwe8CHRENbVqwryFvL92pump',
      name: 'Hupsfun',
      symbol: 'Hupsfun',
      uri: 'https://ipfs.io/ipfs/QmegQWHENKuBxt1pRNPa4phtiZv7meyVYcwxc6FFfTM4ii',
      creator: 'HuDMXrsBeYBDHWNLBzrA4Fh6a5ucxxrDJCincLFD7cZ1',
      mayhem: false,
    });
  });

  it('lê compra e venda na curve, com as reservas depois do trade', () => {
    expect(decode(BUY)).toMatchObject({
      kind: 'trade',
      mint: '8cVtz42VkpboFr25fPZEAWLUpBgoTuhG2Y4nAwuspump',
      buy: true,
      sol: 0.034413886,
      vSol: 30.08449878,
    });
    expect(decode(SELL)).toMatchObject({ kind: 'trade', buy: false, sol: 0.058727116, vSol: 37.338645308 });
    // As duas curves são em SOL: o produto das reservas é o mesmo.
    for (const raw of [BUY, SELL]) {
      const t = decode(raw) as Extract<PumpEvent, { kind: 'trade' }>;
      expect((t.vSol * t.vTok) / (30 * 1_073_000_000)).toBeCloseTo(1, 3);
    }
  });

  it('lê a criação do pool, com a moeda de cotação', () => {
    expect(decode(POOL)).toEqual({
      kind: 'pool',
      pool: 'FkrELJsZktD2AxSXskZQg6zAhUKBzBAThnhqVYGJRByJ',
      mint: WSOL,
      quote: 'BwhXUkrftfYg2PgPcRNuXqb5Hpi3mvWD5ePgm4PR8ez9',
    });
  });

  it('no PumpSwap, traz as reservas para depois do trade', () => {
    expect(decode(AMM_BUY)).toMatchObject({
      kind: 'ammTrade',
      pool: 'XuMyD32NMy869cn2gzrN7nKZW4HxWvM7RsSH4NwbBpq',
      buy: true,
      sol: 11.742753457,
      vSol: 4193.823633364,
    });
    const sell = decode(AMM_SELL) as Extract<PumpEvent, { kind: 'ammTrade' }>;
    expect(sell.buy).toBe(false);
    expect(sell.vSol).toBeCloseTo(966542.1164, 4);
  });

  it('evento cortado ou desconhecido vira null, nunca exceção nem lixo', () => {
    for (const raw of [CREATE, BUY, POOL, AMM_BUY]) {
      const bytes = Buffer.from(raw, 'base64');
      for (const size of [0, 7, 20, 41, 90]) expect(decodePumpEvent(bytes.subarray(0, size))).toBeNull();
    }
    expect(decodePumpEvent(Buffer.alloc(300, 7))).toBeNull();
    expect(eventsFromLogs(['Program log: oi', 'Program data: ###', `Program data: ${BUY}`])).toHaveLength(1);
  });
});

class FakeSocket implements WsLike {
  readyState = 0;
  sent: string[] = [];
  private readonly listeners = new Map<string, ((e: { data?: unknown }) => void)[]>();
  addEventListener(type: string, fn: (e: { data?: unknown }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  emit(type: string, data?: unknown): void {
    if (type === 'open') this.readyState = 1;
    for (const fn of this.listeners.get(type) ?? []) fn({ data });
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
  }
  deliver(signature: string, logs: string[], err: unknown = null): void {
    this.emit('message', JSON.stringify({ params: { result: { context: { slot: 9 }, value: { signature, err, logs } } } }));
  }
}

describe('PumpStream', () => {
  const setup = () => {
    const sockets: FakeSocket[] = [];
    const events: { event: PumpEvent; slot: number }[] = [];
    const warnings: string[] = [];
    const log = pino({ level: 'warn' }, { write: (line: string) => void warnings.push(line) });
    const stream = new PumpStream(
      'wss://rpc.example/?api-key=SEGREDO',
      (event, _ts, slot) => events.push({ event, slot }),
      log,
      () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
    );
    return { stream, sockets, events, warnings };
  };

  it('duas conexões: a mesma transação conta uma vez, e a que falhou não conta', async () => {
    const { vi } = await import('vitest');
    vi.useFakeTimers();
    try {
      const { stream, sockets, events } = setup();
      stream.start();
      vi.advanceTimersByTime(3_100);
      expect(sockets).toHaveLength(2);
      for (const s of sockets) s.emit('open');
      expect(sockets[0]!.sent[0]).toContain(PUMP_PROGRAM);
      for (const s of sockets) s.deliver('tx1', [`Program data: ${BUY}`]);
      sockets[1]!.deliver('tx2', [`Program data: ${SELL}`], { InstructionError: [0, 'x'] });
      expect(events).toHaveLength(1);
      expect(events[0]!.slot).toBe(9);
      stream.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconecta quando cai e quando a conexão fica muda', async () => {
    const { vi } = await import('vitest');
    vi.useFakeTimers();
    try {
      const { stream, sockets } = setup();
      stream.start();
      vi.advanceTimersByTime(3_100);
      sockets[0]!.emit('open');
      sockets[0]!.emit('close');
      vi.advanceTimersByTime(1_100);
      expect(sockets).toHaveLength(3);
      vi.advanceTimersByTime(20_000); // ninguém falou nada
      expect(sockets.length).toBeGreaterThanOrEqual(5);
      const total = sockets.length;
      stream.stop();
      vi.advanceTimersByTime(60_000);
      expect(sockets).toHaveLength(total);
    } finally {
      vi.useRealTimers();
    }
  });

  it('erro ao abrir não vaza a chave do RPC no log', () => {
    const { warnings } = setup();
    const log = pino({ level: 'warn' }, { write: (line: string) => void warnings.push(line) });
    const stream = new PumpStream('wss://rpc.example/?api-key=SEGREDO', () => {}, log, (url) => {
      throw new Error(`falhou em ${url}`);
    });
    stream.start();
    stream.stop();
    expect(warnings).toHaveLength(1);
    expect(warnings.join()).not.toContain('SEGREDO');
  });
});
