// Framework-free WebSocket connection manager implementing the liveness,
// backoff and hello rules of PROTOCOL.md. No React, no globals beyond the
// injected dependencies, so it can be unit-tested with fake timers.

import type { ClientFrame, ServerFrame, Subscription } from './types';

export type ConnState = 'connecting' | 'open' | 'reconnecting' | 'offline' | 'restarting' | 'expired';

export interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export type AuthProbeResult = 'ok' | 'expired' | 'error';

export interface ConnectionOptions {
  url: string | (() => string);
  createSocket?: (url: string) => SocketLike;
  /** GET /api/v2/status; 'expired' when it answered 401. */
  probeAuth: () => Promise<AuthProbeResult>;
  isOnline?: () => boolean;
  /** Called at every (re)connect to build the hello subscriptions. */
  getSubscriptions: () => Subscription[];
  onFrame: (frame: ServerFrame) => void;
  onStateChange?: (state: ConnState) => void;
  /** Called right after hello has been sent on a fresh connection. */
  onOpen?: () => void;
  /** Called once when the login has ended (401 probe). */
  onExpired?: () => void;
  now?: () => number;
  random?: () => number;
  pingIntervalMs?: number;
  idleTimeoutMs?: number;
  /** An open socket that never answers hello with `welcome` is treated as broken. */
  welcomeTimeoutMs?: number;
  stableMs?: number;
  backoffMs?: number[];
  jitter?: number;
}

const OPEN = 1;

export const DEFAULT_BACKOFF = [1000, 2000, 4000, 8000, 16000, 30000];

export class ConnectionManager {
  private opts: Required<
    Pick<ConnectionOptions, 'pingIntervalMs' | 'idleTimeoutMs' | 'welcomeTimeoutMs' | 'stableMs' | 'backoffMs' | 'jitter'>
  > &
    ConnectionOptions;
  private ws: SocketLike | null = null;
  private opened = false; // current socket has opened
  private everOpened = false;
  private attempt = 0;
  private restarting = false; // sticky after `bye` until the next successful open
  private stopped = true;
  private expired = false;
  private lastFrameAt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  private welcomeTimer: ReturnType<typeof setTimeout> | null = null;
  private _state: ConnState = 'connecting';
  /** Delay used for the most recent scheduled reconnect (for tests / UI). */
  lastDelayMs = 0;

  constructor(opts: ConnectionOptions) {
    this.opts = {
      pingIntervalMs: 15000,
      idleTimeoutMs: 25000,
      welcomeTimeoutMs: 10000,
      stableMs: 30000,
      backoffMs: DEFAULT_BACKOFF,
      jitter: 0.2,
      ...opts,
    };
  }

  get state(): ConnState {
    return this._state;
  }

  get isOpen(): boolean {
    return !!this.ws && this.opened && this.ws.readyState === OPEN;
  }

  start(): void {
    if (!this.stopped || this.expired) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearReconnect();
    this.teardownSocket();
  }

  /** Send a frame if the socket is open. Returns false when it could not be sent. */
  send(frame: ClientFrame): boolean {
    if (!this.isOpen || !this.ws) return false;
    try {
      this.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  /** visibilitychange → visible */
  notifyVisible(): void {
    if (this.stopped || this.expired) return;
    if (this.ws && this.opened) {
      // Timers are throttled in background tabs; a stale socket is detected here.
      if (this.now() - this.lastFrameAt > this.opts.idleTimeoutMs) {
        this.dropSocket();
      } else {
        this.send({ type: 'ping', t: this.now() });
      }
      return;
    }
    if (this.ws) return; // a connect attempt is in flight
    this.connectNow();
  }

  /** window 'online' */
  notifyOnline(): void {
    if (this.stopped || this.expired) return;
    if (this.ws) {
      if (this.opened) this.send({ type: 'ping', t: this.now() });
      return;
    }
    this.connectNow();
  }

  /** window 'offline' */
  notifyOffline(): void {
    if (this.stopped || this.expired) return;
    if (!this.ws && !this.restarting) this.setState('offline');
  }

  /** Called by the app when any HTTP call returned 401. */
  markExpired(): void {
    if (this.expired) return;
    this.expired = true;
    this.stopped = true;
    this.clearReconnect();
    this.teardownSocket();
    this.setState('expired');
    this.opts.onExpired?.();
  }

  // ---------------------------------------------------------------- internals

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private isOnline(): boolean {
    return this.opts.isOnline ? this.opts.isOnline() : true;
  }

  private url(): string {
    return typeof this.opts.url === 'function' ? this.opts.url() : this.opts.url;
  }

  private setState(s: ConnState): void {
    if (this._state === s) return;
    this._state = s;
    this.opts.onStateChange?.(s);
  }

  private waitingState(): ConnState {
    if (this.restarting) return 'restarting';
    if (!this.isOnline()) return 'offline';
    return this.everOpened || this.attempt > 0 ? 'reconnecting' : 'connecting';
  }

  private connectNow(): void {
    this.clearReconnect();
    this.connect();
  }

  private connect(): void {
    this.reconnectTimer = null;
    if (this.stopped || this.expired || this.ws) return;
    this.setState(this.waitingState());
    let ws: SocketLike;
    try {
      const create = this.opts.createSocket ?? ((u: string) => new WebSocket(u) as unknown as SocketLike);
      ws = create(this.url());
    } catch {
      this.ws = null;
      this.afterClose(false, false);
      return;
    }
    this.ws = ws;
    this.opened = false;
    ws.onopen = () => this.handleOpen(ws);
    ws.onmessage = (ev) => this.handleMessage(ws, ev);
    ws.onclose = () => this.handleClose(ws);
    ws.onerror = () => {
      /* a close event always follows */
    };
    // A connect that hangs (black-holed TCP) is treated like an idle socket.
    this.armIdle();
  }

  private handleOpen(ws: SocketLike): void {
    if (ws !== this.ws) return;
    this.opened = true;
    this.everOpened = true;
    this.restarting = false;
    this.lastFrameAt = this.now();
    this.setState('open');
    this.send({ type: 'hello', protocol: 1, subscriptions: this.opts.getSubscriptions() });
    this.pingTimer = setInterval(() => {
      this.send({ type: 'ping', t: this.now() });
    }, this.opts.pingIntervalMs);
    this.armIdle();
    this.stableTimer = setTimeout(() => {
      this.stableTimer = null;
      this.attempt = 0;
    }, this.opts.stableMs);
    this.welcomeTimer = setTimeout(() => {
      this.welcomeTimer = null;
      this.dropSocket();
    }, this.opts.welcomeTimeoutMs);
    this.opts.onOpen?.();
  }

  private handleMessage(ws: SocketLike, ev: { data: unknown }): void {
    if (ws !== this.ws) return;
    this.lastFrameAt = this.now();
    this.armIdle();
    if (typeof ev.data !== 'string') return;
    let frame: ServerFrame;
    try {
      frame = JSON.parse(ev.data) as ServerFrame;
    } catch {
      return;
    }
    if (!frame || typeof frame !== 'object' || typeof (frame as { type?: unknown }).type !== 'string') return;
    if (frame.type === 'welcome' && this.welcomeTimer) {
      clearTimeout(this.welcomeTimer);
      this.welcomeTimer = null;
    }
    if (frame.type === 'bye') {
      this.restarting = true;
      this.attempt = 0;
    }
    try {
      this.opts.onFrame(frame);
    } catch (err) {
      // A rendering bug must not kill the connection loop.
      console.error('[ws] frame handler failed', err);
    }
  }

  private handleClose(ws: SocketLike): void {
    if (ws !== this.ws) return;
    const wasOpened = this.opened;
    this.teardownSocket();
    this.afterClose(wasOpened, true);
  }

  /** Close the current socket ourselves (idle timeout / stale on visible). */
  private dropSocket(): void {
    if (!this.ws) return;
    const wasOpened = this.opened;
    this.teardownSocket();
    this.afterClose(wasOpened, true);
  }

  private afterClose(wasOpened: boolean, probe: boolean): void {
    if (this.stopped || this.expired) return;
    if (!wasOpened && probe) {
      this.opts
        .probeAuth()
        .then((r) => {
          if (r === 'expired') this.markExpired();
        })
        .catch(() => {
          /* network trouble: keep retrying */
        });
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    this.clearReconnect();
    const steps = this.opts.backoffMs;
    const base = steps[Math.min(this.attempt, steps.length - 1)];
    const rnd = (this.opts.random ?? Math.random)();
    const delay = Math.max(0, Math.round(base * (1 + this.opts.jitter * (2 * rnd - 1))));
    this.attempt += 1;
    this.lastDelayMs = delay;
    this.setState(this.waitingState());
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.dropSocket();
    }, this.opts.idleTimeoutMs);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private teardownSocket(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.stableTimer) clearTimeout(this.stableTimer);
    if (this.welcomeTimer) clearTimeout(this.welcomeTimer);
    this.pingTimer = this.idleTimer = this.stableTimer = this.welcomeTimer = null;
    const ws = this.ws;
    this.ws = null;
    this.opened = false;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
  }
}
