/** Socket-layer pure helpers: reconnect backoff + session persistence keys. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  backoffDelay,
  connect,
  disconnect,
  findMatch,
  loadSessionToken,
  sessionKey,
  TERMINAL_CLOSE,
} from '../src/socket';
import { useStore } from '../src/store';

describe('backoffDelay', () => {
  it('doubles from 250ms and caps at 5s', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map(backoffDelay)).toEqual([
      250, 500, 1000, 2000, 4000, 5000, 5000, 5000,
    ]);
  });
});

describe('session token persistence (per-tab: sessionStorage)', () => {
  beforeEach(() => sessionStorage.clear());

  it('keys are per room code, case-normalized', () => {
    expect(sessionKey('abcde')).toBe('hp:session:ABCDE');
    expect(sessionKey('ABCDE')).toBe(sessionKey('abcde'));
  });

  it('loads what was stored (in sessionStorage) for the room', () => {
    sessionStorage.setItem(sessionKey('QWXYZ'), 'token-1');
    expect(loadSessionToken('qwxyz')).toBe('token-1');
    expect(loadSessionToken('OTHER')).toBeNull();
    // Per-tab: a localStorage entry must NOT be picked up.
    localStorage.setItem(sessionKey('LSKEY'), 'ls-token');
    expect(loadSessionToken('LSKEY')).toBeNull();
  });
});

// A tiny WebSocket stand-in: records instances and lets the test drive the
// open/close lifecycle the socket layer reacts to.
class MockWebSocket {
  static instances: MockWebSocket[] = [];
  static OPEN = 1;
  static CLOSED = 3;
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: string[] = [];
  constructor(readonly url: string) {
    MockWebSocket.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code: 1000 });
  }
  fireOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }
  fireClose(code: number): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code });
  }
}

describe('reconnect vs terminal close', () => {
  const realWs = globalThis.WebSocket;

  beforeEach(() => {
    MockWebSocket.instances = [];
    // biome-ignore lint/suspicious/noExplicitAny: swapping the global for a test double
    globalThis.WebSocket = MockWebSocket as any;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    disconnect(); // resets the module singletons (desired/ws/fatal) between tests
    globalThis.WebSocket = realWs;
  });

  const welcome = (code: string, token: string, seat: number | null): string =>
    JSON.stringify({
      t: 'welcome',
      sessionToken: token,
      seat,
      seq: 0,
      room: { code, status: 'lobby', matchmaking: { ranked: false }, seats: [], config: {} },
      view: null,
      turn: null,
    });
  const hello = (i: number) => JSON.parse(MockWebSocket.instances[i]?.sent[0] ?? '{}');

  it('queues again when the connection drops while waiting for a match', () => {
    findMatch(2, false, 'A');
    MockWebSocket.instances[0]?.fireOpen();
    MockWebSocket.instances[0]?.onmessage?.({ data: welcome('AAAAA', 'tok-1', 0) });
    MockWebSocket.instances[0]?.fireClose(1006);
    vi.advanceTimersByTime(300);
    MockWebSocket.instances[1]?.fireOpen();
    expect(hello(1)).toMatchObject({
      sessionToken: 'tok-1',
      matchmaking: { players: 2, ranked: false },
    });
    expect(hello(1).roomCode).toBeUndefined();
  });

  it('a spectator session is not stored over a seat this device may hold', () => {
    sessionStorage.clear();
    connect('BBBBB');
    MockWebSocket.instances[0]?.fireOpen();
    MockWebSocket.instances[0]?.onmessage?.({ data: welcome('BBBBB', 'spectator', null) });
    expect(loadSessionToken('BBBBB')).toBeNull();
  });

  it('maps every server dead-end code, leaves network blips alone', () => {
    expect(TERMINAL_CLOSE[4001]).toBe('error.sessionReplaced');
    expect(TERMINAL_CLOSE[4004]).toBe('error.roomNotFound');
    expect(TERMINAL_CLOSE[4000]).toBe('error.roomClosed');
    expect(TERMINAL_CLOSE[1006]).toBeUndefined(); // abnormal network close still retries
  });

  it('stops reconnecting and surfaces the reason on a terminal close (4001)', () => {
    connect('ABCDE');
    const sock = MockWebSocket.instances.at(-1);
    if (!sock) throw new Error('no socket opened');
    sock.fireOpen();
    sock.fireClose(4001); // "session replaced" — another tab took the seat

    expect(useStore.getState().server.fatal).toBe('error.sessionReplaced');
    const opened = MockWebSocket.instances.length;
    vi.advanceTimersByTime(10_000);
    expect(MockWebSocket.instances.length).toBe(opened); // never retried
  });

  it('reconnects after a non-terminal close (1006) and clears no dead-end', () => {
    connect('ABCDE');
    const sock = MockWebSocket.instances.at(-1);
    if (!sock) throw new Error('no socket opened');
    sock.fireOpen();
    const opened = MockWebSocket.instances.length;
    sock.fireClose(1006);

    expect(useStore.getState().server.fatal).toBeNull();
    vi.advanceTimersByTime(backoffDelay(1));
    expect(MockWebSocket.instances.length).toBe(opened + 1); // reconnected
  });

  it('treats a terminal error MESSAGE as a dead-end, even when the close is a bare 1006', () => {
    // Proxy rewrites the app close code (4004) to 1006, but the JSON error
    // frame still lands: the client must stop retrying on the message alone.
    connect('ABCDE');
    const sock = MockWebSocket.instances.at(-1);
    if (!sock) throw new Error('no socket opened');
    sock.fireOpen();
    sock.onmessage?.({ data: JSON.stringify({ t: 'error', code: 'error.roomNotFound' }) });

    expect(useStore.getState().server.fatal).toBe('error.roomNotFound');
    const opened = MockWebSocket.instances.length;
    sock.fireClose(1006); // the follow-up close, code stripped by the proxy
    vi.advanceTimersByTime(10_000);
    expect(MockWebSocket.instances.length).toBe(opened); // never retried
  });

  it('leaves a normal (non-terminal) error message on the reconnect path', () => {
    connect('ABCDE');
    const sock = MockWebSocket.instances.at(-1);
    if (!sock) throw new Error('no socket opened');
    sock.fireOpen();
    sock.onmessage?.({ data: JSON.stringify({ t: 'error', code: 'error.mustHeadTrick' }) });

    expect(useStore.getState().server.fatal).toBeNull(); // just a toast, keep playing
  });

  it('disconnect() wipes the room slice so Home shows no reconnecting banner', () => {
    // biome-ignore lint/suspicious/noExplicitAny: minimal room stub for the reset assertion
    useStore.setState((s) => ({ server: { ...s.server, room: { code: 'ABCDE' } as any } }));
    disconnect();
    expect(useStore.getState().server.room).toBeNull();
  });

  it('ignores a frame already queued by the socket after disconnect()', () => {
    connect('ABCDE');
    const sock = MockWebSocket.instances.at(-1);
    if (!sock) throw new Error('no socket opened');
    sock.fireOpen();

    disconnect();
    // A browser is allowed to deliver networking tasks that were queued before
    // close(). The departed socket must no longer be able to repopulate state.
    sock.onmessage?.({
      data: JSON.stringify({ t: 'room', seq: 99, room: { code: 'ABCDE' } }),
    });
    expect(useStore.getState().server.room).toBeNull();
    expect(useStore.getState().server.seq).toBe(0);
  });
});
