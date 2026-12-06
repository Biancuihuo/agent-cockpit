import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionManager, type AuthProbeResult, type ConnState, type SocketLike } from '../src/lib/connection';
import type { ServerFrame, Subscription } from '../src/lib/types';

class FakeSocket implements SocketLike {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closed = false;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(public url: string) {
    FakeSocket.all.push(this);
  }
  send(d: string) {
    this.sent.push(d);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  // test helpers
  open(welcome = true) {
    this.readyState = 1;
    this.onopen?.({});
    if (welcome) this.receive({ type: 'welcome', protocol: 1, serverStartedAt: 'x', runs: [] });
  }
  receive(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  serverClose() {
    this.readyState = 3;
    this.onclose?.({});
  }
  frames(): Array<Record<string, unknown>> {
    return this.sent.map((s) => JSON.parse(s));
  }
}

const last = () => FakeSocket.all[FakeSocket.all.length - 1];

type Setup = {
  probe?: () => Promise<AuthProbeResult>;
  online?: () => boolean;
  subs?: () => Subscription[];
  random?: () => number;
};

function setup(o: Setup = {}) {
  const states: ConnState[] = [];
  const frames: ServerFrame[] = [];
  const probe = vi.fn(o.probe ?? (async () => 'ok' as AuthProbeResult));
  const onExpired = vi.fn();
  const onOpen = vi.fn();
  const getSubscriptions = vi.fn(o.subs ?? (() => [{ sessionId: 's1' }]));
  const cm = new ConnectionManager({
    url: 'ws://test/ws?v=2',
    createSocket: (u) => new FakeSocket(u),
    probeAuth: probe,
    isOnline: o.online,
    getSubscriptions,
    onFrame: (f) => frames.push(f),
    onStateChange: (s) => states.push(s),
    onOpen,
    onExpired,
    random: o.random ?? (() => 0.5), // no jitter
  });
  return { cm, states, frames, probe, onExpired, onOpen, getSubscriptions };
}

/** Let probe promises settle. */
async function flush() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ConnectionManager', () => {
  it('sends hello with the current subscriptions right after open', () => {
    const { cm, states, onOpen } = setup({ subs: () => [{ sessionId: 'a', runId: 'r1', afterSeq: 7 }] });
    cm.start();
    expect(cm.state).toBe('connecting');
    expect(states).toEqual([]); // initial state, no transition yet
    expect(last().url).toBe('ws://test/ws?v=2');
    last().open();
    expect(cm.state).toBe('open');
    expect(last().frames()[0]).toEqual({ type: 'hello', protocol: 1, subscriptions: [{ sessionId: 'a', runId: 'r1', afterSeq: 7 }] });
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('pings every 15 s', () => {
    const { cm } = setup();
    cm.start();
    const ws = last();
    ws.open();
    vi.advanceTimersByTime(14999);
    expect(ws.frames().filter((f) => f.type === 'ping')).toHaveLength(0);
    ws.receive({ type: 'pong', t: 1 });
    vi.advanceTimersByTime(1);
    expect(ws.frames().filter((f) => f.type === 'ping')).toHaveLength(1);
    ws.receive({ type: 'pong', t: 2 });
    vi.advanceTimersByTime(15000);
    expect(ws.frames().filter((f) => f.type === 'ping')).toHaveLength(2);
  });

  it('closes and reconnects when no frame arrived for 25 s', () => {
    const { cm, states } = setup();
    cm.start();
    const ws = last();
    ws.open();
    vi.advanceTimersByTime(20000);
    ws.receive({ type: 'pong', t: 1 }); // any frame resets the timer
    vi.advanceTimersByTime(24999);
    expect(ws.closed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(ws.closed).toBe(true);
    expect(cm.state).toBe('reconnecting');
    expect(states).toContain('reconnecting');
    expect(FakeSocket.all).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('backs off 1 → 2 → 4 → 8 → 16 → 30 → 30 s for sockets that never open', async () => {
    const { cm, probe } = setup();
    cm.start();
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      last().serverClose();
      await flush();
      delays.push(cm.lastDelayMs);
      const n = FakeSocket.all.length;
      vi.advanceTimersByTime(cm.lastDelayMs - 1);
      expect(FakeSocket.all).toHaveLength(n);
      vi.advanceTimersByTime(1);
      expect(FakeSocket.all).toHaveLength(n + 1);
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
    expect(probe).toHaveBeenCalledTimes(7); // every never-opened close probes /status
  });

  it('applies ±20 % jitter', async () => {
    const lo = setup({ random: () => 0 });
    lo.cm.start();
    last().serverClose();
    await flush();
    expect(lo.cm.lastDelayMs).toBe(800);
    lo.cm.stop();
    const hi = setup({ random: () => 1 });
    hi.cm.start();
    last().serverClose();
    await flush();
    expect(hi.cm.lastDelayMs).toBe(1200);
  });

  it('resets the backoff only after a connection stayed up 30 s', async () => {
    const { cm } = setup();
    cm.start();
    for (let i = 0; i < 3; i++) {
      last().serverClose();
      await flush();
      vi.advanceTimersByTime(cm.lastDelayMs);
    }
    expect(cm.lastDelayMs).toBe(4000);
    // Opens but drops after 10 s: no reset.
    last().open();
    vi.advanceTimersByTime(10000);
    last().serverClose();
    expect(cm.lastDelayMs).toBe(8000);
    vi.advanceTimersByTime(8000);
    // Stays up 30 s (frames keep it alive): reset.
    last().open();
    for (let t = 0; t < 30000; t += 10000) {
      last().receive({ type: 'pong', t });
      vi.advanceTimersByTime(10000);
    }
    last().serverClose();
    expect(cm.lastDelayMs).toBe(1000);
  });

  it('after bye shows restarting and reconnects from the first backoff step', async () => {
    const { cm, states, frames } = setup();
    cm.start();
    for (let i = 0; i < 4; i++) {
      last().serverClose();
      await flush();
      vi.advanceTimersByTime(cm.lastDelayMs);
    }
    last().open();
    last().receive({ type: 'bye', reason: 'restarting' });
    expect(frames.at(-1)).toEqual({ type: 'bye', reason: 'restarting' });
    last().serverClose();
    expect(cm.state).toBe('restarting');
    expect(cm.lastDelayMs).toBe(1000);
    vi.advanceTimersByTime(1000);
    // Server still down: stays "restarting" while backing off.
    last().serverClose();
    await flush();
    expect(cm.state).toBe('restarting');
    expect(cm.lastDelayMs).toBe(2000);
    vi.advanceTimersByTime(2000);
    last().open();
    expect(cm.state).toBe('open');
    expect(states.filter((s) => s === 'restarting').length).toBeGreaterThan(0);
  });

  it('probes /status when the socket closes without opening; 401 → expired, no more reconnects', async () => {
    const onlyExpired = vi.fn(async () => 'expired' as AuthProbeResult);
    const { cm, onExpired } = setup({ probe: onlyExpired });
    cm.start();
    last().serverClose();
    await flush();
    expect(onlyExpired).toHaveBeenCalledTimes(1);
    expect(cm.state).toBe('expired');
    expect(onExpired).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('does not probe when an opened socket closes', async () => {
    const { cm, probe } = setup();
    cm.start();
    last().open();
    last().serverClose();
    await flush();
    expect(probe).not.toHaveBeenCalled();
  });

  it('re-sends hello with fresh subscriptions (afterSeq) on every reconnect', () => {
    let seq = 3;
    const { cm, getSubscriptions } = setup({ subs: () => [{ sessionId: 's', runId: 'r', afterSeq: seq }] });
    cm.start();
    last().open();
    expect(last().frames()[0]).toMatchObject({ type: 'hello', subscriptions: [{ afterSeq: 3 }] });
    seq = 9;
    last().serverClose();
    vi.advanceTimersByTime(1000);
    last().open();
    expect(last().frames()[0]).toMatchObject({ type: 'hello', subscriptions: [{ sessionId: 's', runId: 'r', afterSeq: 9 }] });
    expect(getSubscriptions).toHaveBeenCalledTimes(2);
  });

  it('reconnects immediately on visible / online while waiting', async () => {
    const { cm } = setup();
    cm.start();
    for (let i = 0; i < 4; i++) {
      last().serverClose();
      await flush();
      vi.advanceTimersByTime(cm.lastDelayMs);
    }
    last().serverClose();
    await flush();
    expect(cm.lastDelayMs).toBe(16000);
    const n = FakeSocket.all.length;
    cm.notifyVisible();
    expect(FakeSocket.all).toHaveLength(n + 1);
    last().serverClose();
    await flush();
    const m = FakeSocket.all.length;
    cm.notifyOnline();
    expect(FakeSocket.all).toHaveLength(m + 1);
    // The scheduled timer was cancelled: no extra socket later.
    last().open();
    vi.advanceTimersByTime(40000);
    expect(FakeSocket.all).toHaveLength(m + 1);
  });

  it('on visible, drops an open socket that has been silent for 25 s (timers throttled in background)', () => {
    let now = 1_000_000;
    const states: ConnState[] = [];
    const cm = new ConnectionManager({
      url: 'ws://t/ws?v=2',
      createSocket: (u) => new FakeSocket(u),
      probeAuth: async () => 'ok',
      getSubscriptions: () => [],
      onFrame: () => {},
      onStateChange: (s) => states.push(s),
      now: () => now,
      random: () => 0.5,
    });
    cm.start();
    last().open();
    now += 26000; // timers did not fire (background tab)
    cm.notifyVisible();
    expect(last().closed).toBe(true);
    expect(cm.state).toBe('reconnecting');
  });

  it('reports offline while navigator is offline', async () => {
    let online = true;
    const { cm } = setup({ online: () => online });
    cm.start();
    last().open();
    online = false;
    last().serverClose();
    expect(cm.state).toBe('offline');
    online = true;
    cm.notifyOnline();
    expect(cm.state).toBe('reconnecting');
    last().open();
    expect(cm.state).toBe('open');
  });

  it('send() returns false unless the socket is open', () => {
    const { cm } = setup();
    expect(cm.send({ type: 'ping', t: 1 })).toBe(false);
    cm.start();
    expect(cm.send({ type: 'ping', t: 1 })).toBe(false);
    last().open();
    expect(cm.send({ type: 'stop', sessionId: 'x' })).toBe(true);
    expect(last().frames().at(-1)).toEqual({ type: 'stop', sessionId: 'x' });
    last().serverClose();
    expect(cm.send({ type: 'ping', t: 1 })).toBe(false);
  });

  it('ignores events from a stale socket', () => {
    const { cm, frames } = setup();
    cm.start();
    const first = last();
    first.open();
    vi.advanceTimersByTime(25000); // idle → dropped, handlers detached
    vi.advanceTimersByTime(1000);
    const second = last();
    expect(second).not.toBe(first);
    const seen = frames.length; // the first socket's welcome
    first.receive({ type: 'sessions_changed' });
    expect(frames).toHaveLength(seen);
    second.open(false);
    second.receive({ type: 'sessions_changed' });
    expect(frames.slice(seen)).toEqual([{ type: 'sessions_changed' }]);
  });

  it('drops an open socket that never answers hello with welcome (10 s)', () => {
    const { cm } = setup();
    cm.start();
    const ws = last();
    ws.open(false);
    ws.receive({ type: 'pong', t: 1 });
    vi.advanceTimersByTime(9999);
    expect(ws.closed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(ws.closed).toBe(true);
    expect(cm.state).toBe('reconnecting');
    vi.advanceTimersByTime(1000);
    last().open();
    vi.advanceTimersByTime(20000);
    expect(last().closed).toBe(false);
  });

  it('a hung connect attempt times out like an idle socket', () => {
    const { cm } = setup();
    cm.start();
    const ws = last();
    vi.advanceTimersByTime(25000);
    expect(ws.closed).toBe(true);
    expect(cm.state).toBe('reconnecting');
  });
});
