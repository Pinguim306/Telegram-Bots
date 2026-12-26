import { describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { decodePumpEvent, eventsFromLogs, isGraduation, PUMP_PROGRAM, WSOL, type PumpEvent } from '../src/lab/events.js';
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

  it('só o pool oficial em SOL conta como graduação', () => {
    const mint = 'A6KXRqzFwMoeLQA7GWLeY3pArHYKaJV8XUVHp1eWWTPb';
    const official = '83gny1uEyZ1ijGX5ankTQtUTHH2ujVoSkB2CdHNP9trz';
    expect(isGraduation({ kind: 'pool', mint, pool: official, quote: WSOL })).toBe(true);
    // Token cotado em outra moeda: o pool existe, mas não é o oficial em SOL.
    expect(isGraduation({ kind: 'pool', mint: 'A3phhhpQbK6B1N4v35uDbd14tjZ5bcdiuEyxZdV2pump', pool: 'FXA6R5eiAkcpCBc8gUpbg8wncwfLL7RH5NGBkhAwcVnM', quote: 'X' })).toBe(false);
    expect(isGraduation(decode(POOL) as Extract<PumpEvent, { kind: 'pool' }>)).toBe(false);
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
  deliver(signature: string, logs: string[], err: unknown = null, slot = 9): void {
    this.emit('message', JSON.stringify({ params: { result: { context: { slot }, value: { signature, err, logs } } } }));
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

  const withFakeTime = (run: () => void): void => {
    vi.useFakeTimers();
    try {
      run();
    } finally {
      vi.useRealTimers();
    }
  };

  it('ignora transação repetida e transação que falhou', () => {
    const { stream, sockets, events } = setup();
    stream.start();
    sockets[0]!.emit('open');
    expect(sockets[0]!.sent[0]).toContain(PUMP_PROGRAM);
    sockets[0]!.deliver('tx1', [`Program data: ${BUY}`]);
    sockets[0]!.deliver('tx1', [`Program data: ${BUY}`]);
    sockets[0]!.deliver('tx2', [`Program data: ${SELL}`], { InstructionError: [0, 'x'] });
    expect(events).toHaveLength(1);
    expect(events[0]!.slot).toBe(9);
    stream.stop();
  });

  /**
   * RPC de mentira com o defeito medido no real: a conexão entrega mais devagar do
   * que a rede anda, e cai quando o atraso passa de `maxLag` slots.
   */
  const slowRpc = (perSlot: number, seconds: number, maxLag = 30) => {
    const { stream, sockets, events } = setup();
    const reach = new Map<FakeSocket, number>();
    const longestLag = { value: 0 };
    let tip = 1000;
    stream.start();
    for (let ms = 0; ms < seconds * 1000; ms += 250) {
      vi.advanceTimersByTime(250);
      tip++;
      for (const socket of [...sockets]) {
        if (socket.readyState === 3) continue;
        if (socket.readyState === 0) {
          socket.emit('open');
          reach.set(socket, tip - 1); // entra na ponta da rede
        }
        const from = Math.floor(reach.get(socket)!);
        const to = Math.min(tip, reach.get(socket)! + perSlot);
        reach.set(socket, to);
        for (let slot = from + 1; slot <= Math.floor(to); slot++)
          for (const n of [0, 1]) socket.deliver(`${slot}-${n}`, [`Program data: ${BUY}`], null, slot);
        longestLag.value = Math.max(longestLag.value, tip - to);
        if (tip - to > maxLag) {
          socket.readyState = 3;
          socket.emit('close');
        }
      }
    }
    const lastLag = tip - Math.max(...events.map((e) => e.slot));
    stream.stop();
    return { stream, sockets, slots: events.map((e) => e.slot), longestLag: longestLag.value, lastLag };
  };

  it('conexão que atrasa: troca antes da queda, em ordem, sem perder nem repetir trade', () =>
    withFakeTime(() => {
      const { stream, sockets, slots, longestLag } = slowRpc(0.75, 240);
      const first = slots[0]!;
      expect(slots).toEqual(slots.map((_, i) => first + Math.floor(i / 2)));
      expect(slots.length).toBeGreaterThan(1800);
      expect(stream.lostSlots).toBe(0);
      expect(longestLag).toBeLessThan(30);
      expect(sockets.length).toBeGreaterThan(8);
    }));

  it('conexão que acompanha a rede quase não é trocada', () =>
    withFakeTime(() => {
      const { stream, sockets, slots } = slowRpc(1, 600);
      expect(new Set(slots).size).toBe(slots.length / 2);
      expect(stream.lostSlots).toBe(0);
      expect(sockets.length).toBeLessThan(8);
    }));

  it('queda sem aviso: conta os slots perdidos e segue', () =>
    withFakeTime(() => {
      const { stream, sockets, events } = setup();
      stream.start();
      sockets[0]!.emit('open');
      sockets[0]!.deliver('a', [`Program data: ${BUY}`], null, 100);
      sockets[0]!.readyState = 3;
      sockets[0]!.emit('close');
      vi.advanceTimersByTime(300);
      sockets[1]!.emit('open');
      sockets[1]!.deliver('b', [`Program data: ${BUY}`], null, 111);
      expect(events.map((e) => e.slot)).toEqual([100, 111]);
      expect(stream.lostSlots).toBe(10);
      expect(stream.lostPct).toBeCloseTo(100 * (10 / 12));
      stream.stop();
    }));

  it('a nova não espera para sempre uma velha que parou de avançar', () =>
    withFakeTime(() => {
      const { stream, sockets, events } = setup();
      stream.start();
      sockets[0]!.emit('open');
      for (let t = 0; t < 16; t++) {
        sockets[0]!.deliver(`o${t}`, [`Program data: ${BUY}`], null, 100);
        vi.advanceTimersByTime(1_000);
      }
      expect(sockets).toHaveLength(2);
      sockets[1]!.emit('open');
      sockets[1]!.deliver('n', [`Program data: ${BUY}`], null, 120);
      expect(events.at(-1)!.slot).toBe(100); // guardada, esperando a velha
      for (let t = 0; t < 13; t++) {
        sockets[0]!.deliver(`p${t}`, [`Program data: ${BUY}`], null, 100);
        vi.advanceTimersByTime(1_000);
      }
      expect(events.at(-1)!.slot).toBe(120);
      expect(sockets[0]!.readyState).toBe(3);
      stream.stop();
    }));

  it('reconecta quando fica muda, espaça as tentativas e para de vez no stop', () =>
    withFakeTime(() => {
      const { stream, sockets } = setup();
      stream.start();
      sockets[0]!.emit('open');
      vi.advanceTimersByTime(16_500); // aberta, mas não entregou nada
      expect(sockets).toHaveLength(2);
      for (let i = 1; i < 6; i++) {
        sockets.at(-1)!.emit('close');
        vi.advanceTimersByTime(250 * 2 ** i + 10);
        expect(sockets).toHaveLength(i + 2);
      }
      sockets.at(-1)!.emit('close');
      vi.advanceTimersByTime(3_000);
      expect(sockets).toHaveLength(7); // esperando mais
      stream.stop();
      vi.advanceTimersByTime(120_000);
      expect(sockets).toHaveLength(7);
    }));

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
