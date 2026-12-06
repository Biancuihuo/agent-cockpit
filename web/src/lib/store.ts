// Application store: one framework-free object holding sessions, transcripts,
// runs, optimistic sends and drafts. React reads it with useSyncExternalStore.

import { api, ApiError, probeAuth, setUnauthorizedHandler, uploadFile } from './api';
import { ConnectionManager, type ConnState } from './connection';
import { errorText, outcomeText } from './errors';
import { uuid } from './format';
import { prepareFile } from './image';
import { getLaunchContext, isNewSessionKey, type LaunchContext } from './launch';
import { applyDefaultsRevision, copySelection } from './selection';
import { loadJSON, saveJSON, sessionGet, sessionSet } from './storage';
import {
  addSyntheticUser,
  applyAppended,
  applyDelta,
  applyLiveMessage,
  applyNewestPage,
  applyOlderPage,
  consumeStream,
  dropRunUserBubbles,
  emptyTranscript,
  markDelivered,
  removeSynthetic,
  type LocalAttachment,
  type StreamBuffer,
  type TranscriptState,
} from './transcript';
import type {
  Bootstrap,
  DshStatus,
  AgyStatus,
  HostState,
  MacStatus,
  RunEvent,
  RunOutcome,
  RunState,
  ServerFrame,
  SessionSummary,
  Subscription,
  Upload,
} from './types';

export const NEW_KEY = 'new';
const ACK_TIMEOUT_MS = 15000;
const MAX_VIEWS = 12;
const STATUS_POLL_MS = 20000;

export type Attachment = {
  localId: string;
  name: string;
  size: number;
  mediaType: string;
  kind: 'image' | 'file';
  thumbUrl?: string;
  status: 'processing' | 'uploading' | 'done' | 'error';
  progress: number;
  error?: string;
  upload?: Upload;
};

/** Composer attachments; `rev` bumps when the store puts text back into the composer. */
export type Draft = { attachments: Attachment[]; rev: number };

export type PendingState = 'queued' | 'sending' | 'unconfirmed' | 'failed' | 'waiting';

export type PendingSend = {
  clientSendId: string;
  sessionKey: string; // session id, or a new-chat draft key
  sessionId: string | null;
  text: string;
  attachments: Attachment[];
  model: string;
  effort?: string;
  state: PendingState;
  error?: string;
  sentAt?: number;
  runId?: string;
  createdAt: number;
  /** Retry must use a new clientSendId (the old one is known to the server as handled). */
  newIdOnRetry?: boolean;
  /** The frame went out at least once (the server may have it). */
  sentOnce?: boolean;
};

export type RunInfo = {
  runId: string;
  startedAt: string;
  seenAt: number;
  state: 'starting' | 'running' | 'stopping';
  status?: string;
  stream?: StreamBuffer;
  stopRequested?: boolean;
};

export type OutcomeInfo = {
  runId: string;
  outcome: RunOutcome;
  text: string;
  retryText?: string;
  retryAttachments?: Attachment[];
};

export type View = {
  sessionId: string;
  t: TranscriptState;
  loadingNewest: boolean;
  loadingOlder: boolean;
  error: string | null;
  /** Last seq rendered for runId. */
  seq: { runId: string; seq: number } | null;
  /** Bumped when the transcript was replaced wholesale (scroll to bottom). */
  resetToken: number;
  /** Bumped when an older page was prepended (keep scroll position). */
  prependToken: number;
  /** History answered 404: the transcript file does not exist (yet). */
  missing: boolean;
};

export type Toast = { id: number; text: string };

export type AppState = {
  bootstrap: Bootstrap | null;
  bootError: string | null;
  conn: ConnState;
  mac: MacStatus['mac'] | null;
  /** DSH on the Mac (owner workspace with DSH): reachable through the tunnel? null = not checked / not there. */
  dsh: DshStatus | null;
  /** Antigravity on the Mac (owner workspace with it): reachable, and running? null = not checked / not there. */
  agy: AgyStatus | null;
  sessions: SessionSummary[];
  sessionsLoaded: boolean;
  sessionsError: string | null;
  showArchived: boolean;
  viewing: string | null;
  openSessions: string[];
  views: Record<string, View>;
  runs: Record<string, RunInfo>;
  outcomes: Record<string, OutcomeInfo>;
  /** Session host state of subscribed conversations (another window may be replying). */
  hosts: Record<string, HostState>;
  pending: PendingSend[];
  drafts: Record<string, Draft>;
  expired: boolean;
  expiredNoReload: boolean;
  toast: Toast | null;
};

type Persisted = Omit<PendingSend, 'attachments'> & { attachments: Omit<Attachment, 'thumbUrl'>[] };

function emptyView(sessionId: string): View {
  return {
    sessionId,
    t: emptyTranscript(),
    loadingNewest: false,
    loadingOlder: false,
    error: null,
    seq: null,
    resetToken: 0,
    prependToken: 0,
    missing: false,
  };
}

function sameText(a: string, b: string): boolean {
  return a.trim() === b.trim();
}

function localThumbs(atts: Attachment[]): LocalAttachment[] | undefined {
  if (!atts.length) return undefined;
  return atts.map((a) => ({ name: a.name, kind: a.kind, thumbUrl: a.thumbUrl }));
}

export class Store {
  readonly newSessionKey: string;
  private readonly pendingStorageKey: string;

  constructor(launch: LaunchContext = getLaunchContext()) {
    this.newSessionKey = launch.newSessionKey;
    this.pendingStorageKey = `pending:${launch.tabScope}`;
  }

  private state: AppState = {
    bootstrap: null,
    bootError: null,
    conn: 'connecting',
    mac: null,
    dsh: null,
    agy: null,
    sessions: [],
    sessionsLoaded: false,
    sessionsError: null,
    showArchived: false,
    viewing: null,
    openSessions: [],
    views: {},
    runs: {},
    outcomes: {},
    hosts: {},
    pending: [],
    drafts: {},
    expired: false,
    expiredNoReload: false,
    toast: null,
  };
  private listeners = new Set<() => void>();
  private navListeners = new Set<(sessionId: string, clientSendId: string, sourceKey: string) => void>();
  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  conn: ConnectionManager | null = null;
  private subscribed = new Set<string>();
  private ackTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private newestInflight = new Set<string>();
  private newestAgain = new Set<string>();
  private finalizeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private sentByRun = new Map<string, { text: string; attachments: Attachment[] }>();
  /** Messages sent into a running process (by clientSendId), kept until the run ends so a cancelled one can come back. */
  private sentInputs = new Map<string, { text: string; attachments: Attachment[]; runId: string }>();
  private uploadAborts = new Map<string, () => void>();
  private sessionsTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionsInflight = false;
  private sessionsAgain = false;
  private lastSessionsAt = 0;
  private statusTimer: ReturnType<typeof setInterval> | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private toastSeq = 0;
  private started = false;
  private viewUsed = new Map<string, number>();
  private draftText = new Map<string, string>();
  private draftCache = new Map<string, Draft>();
  /** Runs we got an ack for recently; treated as active until `runs` says otherwise. */
  private recentAcks = new Map<string, number>();
  /** Finished runs replayed by the server after (re)subscribe; already in history. */
  private ignoredRuns = new Set<string>();
  /** Runs we saw finish; late frames must not resurrect them as active. */
  private doneRuns = new Set<string>();

  // ---------------------------------------------------------------- plumbing

  getState = (): AppState => this.state;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  onNavigate(fn: (sessionId: string, clientSendId: string, sourceKey: string) => void): () => void {
    this.navListeners.add(fn);
    return () => this.navListeners.delete(fn);
  }

  private set(patch: Partial<AppState>, sync = false): void {
    this.state = { ...this.state, ...patch };
    if (sync) this.flush();
    else if (!this.emitTimer) this.emitTimer = setTimeout(() => this.flush(), 16);
  }

  private flush(): void {
    if (this.emitTimer) clearTimeout(this.emitTimer);
    this.emitTimer = null;
    for (const l of this.listeners) l();
  }

  private updateView(sessionId: string, fn: (v: View) => View): void {
    const v = this.state.views[sessionId];
    if (!v) return;
    const next = fn(v);
    if (next !== v) this.set({ views: { ...this.state.views, [sessionId]: next } });
  }

  private setRun(sessionId: string, info: RunInfo | null): void {
    const runs = { ...this.state.runs };
    if (info) runs[sessionId] = info;
    else delete runs[sessionId];
    this.set({ runs });
  }

  private setPending(list: PendingSend[]): void {
    this.set({ pending: list });
    this.persistPending();
  }

  private patchPending(id: string, patch: Partial<PendingSend>): void {
    this.setPending(this.state.pending.map((p) => (p.clientSendId === id ? { ...p, ...patch } : p)));
  }

  toast(text: string): void {
    const id = ++this.toastSeq;
    this.set({ toast: { id, text } });
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      if (this.state.toast?.id === id) this.set({ toast: null });
    }, 3200);
  }

  // ---------------------------------------------------------------- startup

  start(): void {
    if (this.started) return;
    this.started = true;
    setUnauthorizedHandler(() => this.handleExpired());
    this.restorePending();
    void this.loadBootstrap();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        this.conn?.notifyVisible();
        void this.pollStatus();
      }
    });
    window.addEventListener('online', () => {
      this.conn?.notifyOnline();
      void this.pollStatus();
    });
    window.addEventListener('offline', () => this.conn?.notifyOffline());
  }

  private async loadBootstrap(attempt = 0): Promise<void> {
    try {
      const boot = await api.bootstrap();
      applyDefaultsRevision(boot);
      this.set({ bootstrap: boot, bootError: null }, true);
      this.startConnection();
      void this.fetchSessions();
      void this.pollStatus();
      this.statusTimer = setInterval(() => {
        if (document.visibilityState === 'visible') void this.pollStatus();
      }, STATUS_POLL_MS);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      this.set({ bootError: err instanceof Error ? err.message : '无法连接服务' }, true);
      const delay = Math.min(15000, 1000 * 2 ** attempt);
      setTimeout(() => void this.loadBootstrap(attempt + 1), delay);
    }
  }

  private startConnection(): void {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    this.conn = new ConnectionManager({
      url: () => `${proto}//${location.host}/ws?v=2`,
      probeAuth,
      isOnline: () => navigator.onLine !== false,
      getSubscriptions: () => this.buildSubscriptions(),
      onFrame: (f) => this.handleFrame(f),
      onStateChange: (s) => this.handleConnState(s),
      onOpen: () => this.handleOpen(),
      onExpired: () => this.handleExpired(),
    });
    this.conn.start();
  }

  /** Stop timers and the socket (tests / teardown). */
  dispose(): void {
    if (this.statusTimer) clearInterval(this.statusTimer);
    this.statusTimer = null;
    this.conn?.stop();
  }

  handleExpired(): void {
    if (this.state.expired) return;
    this.conn?.markExpired();
    const last = Number(sessionGet('reloadAt') || 0);
    const loop = Date.now() - last < 60000;
    this.set({ expired: true, expiredNoReload: loop }, true);
    if (!loop) {
      sessionSet('reloadAt', String(Date.now()));
      setTimeout(() => location.reload(), 1500);
    }
  }

  async pollStatus(): Promise<void> {
    if (!this.state.bootstrap || this.state.expired) return;
    try {
      const s = await api.status();
      this.set({ mac: s.mac, dsh: s.dsh ?? null, agy: s.agy ?? null });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      this.set({ mac: null });
    }
  }

  // ---------------------------------------------------------------- connection

  private buildSubscriptions(): Subscription[] {
    const out: Subscription[] = [];
    const seen = new Set<string>();
    const add = (sid: string) => {
      if (seen.has(sid)) return;
      seen.add(sid);
      const run = this.state.runs[sid];
      const v = this.state.views[sid];
      const sub: Subscription = { sessionId: sid };
      if (run) {
        sub.runId = run.runId;
        if (v?.seq && v.seq.runId === run.runId) sub.afterSeq = v.seq.seq;
      } else if (v?.seq) {
        // A run we were following may have finished while we were away: replay its end.
        sub.runId = v.seq.runId;
        sub.afterSeq = v.seq.seq;
      }
      out.push(sub);
    };
    if (this.state.viewing) add(this.state.viewing);
    for (const sid of this.state.openSessions) add(sid);
    for (const sid of Object.keys(this.state.runs)) if (this.state.views[sid]) add(sid);
    for (const p of this.state.pending) if (p.state === 'waiting' && p.sessionId) add(p.sessionId);
    this.subscribed = seen;
    return out;
  }

  private handleConnState(s: ConnState): void {
    if (s !== 'open') {
      this.subscribed = new Set();
      // Frames in flight on a dead socket: resend after reconnect (server dedupes by clientSendId).
      const list = this.state.pending.map((p) =>
        p.state === 'sending' || p.state === 'unconfirmed' ? { ...p, state: 'queued' as const } : p,
      );
      for (const t of this.ackTimers.values()) clearTimeout(t);
      this.ackTimers.clear();
      // Host states are re-sent on subscribe; a stale "电脑上正在回复" must not linger.
      this.set({ conn: s, pending: list, hosts: {} }, true);
      this.persistPending();
      return;
    }
    this.set({ conn: s }, true);
  }

  private handleOpen(): void {
    for (const p of this.state.pending) if (p.state === 'queued') this.trySend(p.clientSendId);
    if (!this.sessionsInflight && Date.now() - this.lastSessionsAt > 3000) void this.fetchSessions();
    void this.pollStatus();
  }

  private handleFrame(f: ServerFrame): void {
    switch (f.type) {
      case 'welcome':
        this.applyRunStates(f.runs, true);
        return;
      case 'runs':
        this.applyRunStates(f.runs, false);
        return;
      case 'run_event':
        this.handleRunEvent(f.sessionId, f.runId, f.seq, f.event);
        return;
      case 'send_ack':
        this.handleAck(f);
        return;
      case 'sessions_changed':
        this.scheduleSessions();
        return;
      case 'session_append':
        this.handleAppend(f);
        return;
      case 'session_host':
        this.setHost(f.sessionId, f.host);
        return;
      case 'error':
        if (f.message) this.toast(f.message);
        return;
      default:
        return;
    }
  }

  /** Lines another window wrote to a conversation we show (VS Code, a background turn). */
  private handleAppend(f: Extract<ServerFrame, { type: 'session_append' }>): void {
    const sid = f.sessionId;
    if (!this.state.views[sid]) return;
    if (f.resync) void this.refetchNewest(sid);
    const msgs = Array.isArray(f.messages) ? f.messages : [];
    if (msgs.length) this.updateView(sid, (v) => {
      const t = applyAppended(v.t, msgs);
      return t === v.t ? v : { ...v, t };
    });
  }

  private setHost(sid: string, host: HostState | null): void {
    if (!host && !this.state.hosts[sid]) return;
    const hosts = { ...this.state.hosts };
    if (host) hosts[sid] = host;
    else delete hosts[sid];
    this.set({ hosts });
  }

  private applyRunStates(list: RunState[], fromWelcome: boolean): void {
    const prev = this.state.runs;
    const next: Record<string, RunInfo> = {};
    for (const rs of list) {
      const old = prev[rs.sessionId];
      next[rs.sessionId] =
        old && old.runId === rs.runId
          ? { ...old, state: rs.state, startedAt: rs.startedAt || old.startedAt }
          : { runId: rs.runId, startedAt: rs.startedAt, seenAt: Date.now(), state: rs.state };
    }
    this.set({ runs: next });
    for (const sid of Object.keys(prev)) {
      if (next[sid] && next[sid].runId === prev[sid].runId) continue;
      const endedRun = prev[sid].runId;
      if (fromWelcome) this.finalizeRun(sid, endedRun);
      else this.scheduleFinalize(sid, endedRun);
    }
    if (fromWelcome) {
      const open = new Set<string>(this.state.openSessions);
      if (this.state.viewing) open.add(this.state.viewing);
      for (const sid of open) {
        if (!next[sid] && this.state.views[sid]) void this.refetchNewest(sid);
      }
      // Restored, server-acknowledged follow-ups stay uncertain until a replay
      // proves they started. A missing run lets the employee retry explicitly.
      for (const p of this.state.pending) {
        if (p.state === 'waiting' && p.sessionId && p.runId && !next[p.sessionId]) this.expireWaiting(p.sessionId, p.runId);
      }
    }
  }

  /** A run vanished from `runs` without (yet) a run_finished event. */
  private scheduleFinalize(sid: string, runId: string): void {
    if (this.finalizeTimers.has(sid)) clearTimeout(this.finalizeTimers.get(sid)!);
    this.finalizeTimers.set(
      sid,
      setTimeout(() => {
        this.finalizeTimers.delete(sid);
        const cur = this.state.runs[sid];
        if (cur && cur.runId !== runId) return;
        this.finalizeRun(sid, runId);
      }, 2000),
    );
  }

  private finalizeRun(sid: string, runId: string): void {
    this.markDone(runId);
    const cur = this.state.runs[sid];
    if (cur && cur.runId === runId) this.setRun(sid, null);
    if (this.state.views[sid]) void this.refetchNewest(sid);
    this.expireWaiting(sid, runId);
  }

  private trySend(id: string): void {
    const p = this.state.pending.find((x) => x.clientSendId === id);
    if (!p) return;
    const ok =
      this.conn?.send({
        type: 'send',
        clientSendId: p.clientSendId,
        sessionId: p.sessionId,
        text: p.text,
        uploads: p.attachments.filter((a) => a.upload).map((a) => a.upload!.id),
        model: p.model,
        ...(p.effort ? { effort: p.effort } : {}),
      }) ?? false;
    if (!ok) {
      if (p.state !== 'queued') this.patchPending(id, { state: 'queued', error: undefined });
      return;
    }
    this.patchPending(id, { state: 'sending', sentAt: Date.now(), error: undefined, sentOnce: true });
    if (this.ackTimers.has(id)) clearTimeout(this.ackTimers.get(id)!);
    this.ackTimers.set(
      id,
      setTimeout(() => {
        this.ackTimers.delete(id);
        const cur = this.state.pending.find((x) => x.clientSendId === id);
        if (cur && cur.state === 'sending') this.patchPending(id, { state: 'unconfirmed' });
      }, ACK_TIMEOUT_MS),
    );
  }

  private handleAck(f: Extract<ServerFrame, { type: 'send_ack' }>): void {
    const p = this.state.pending.find((x) => x.clientSendId === f.clientSendId);
    const t = this.ackTimers.get(f.clientSendId);
    if (t) clearTimeout(t);
    this.ackTimers.delete(f.clientSendId);
    if (!p) return; // already matched by run_started / user_input
    if (!f.ok) {
      const max = this.state.bootstrap?.limits.maxUploadBytes;
      this.patchPending(p.clientSendId, { state: 'failed', error: errorText(f.code, f.message, max) });
      return;
    }
    const sid = f.sessionId;
    if (isNewSessionKey(p.sessionKey)) {
      copySelection(p.sessionKey, sid);
      if (!this.state.views[sid]) this.set({ views: { ...this.state.views, [sid]: emptyView(sid) } });
    }
    if (f.steered) {
      // Went straight into the running process (normally user_input got here first).
      this.sentInputs.set(p.clientSendId, { text: p.text, attachments: p.attachments, runId: f.runId });
      this.setPending(this.state.pending.filter((x) => x.clientSendId !== p.clientSendId));
      this.recentAcks.set(f.runId, Date.now());
      this.updateView(sid, (v) => ({
        ...v,
        t: addSyntheticUser(v.t, {
          key: `input:${p.clientSendId}`,
          runId: f.runId,
          ts: new Date().toISOString(),
          text: p.text,
          local: localThumbs(p.attachments),
          queued: true,
        }),
      }));
    } else if (!f.queued) {
      this.sentByRun.set(f.runId, { text: p.text, attachments: p.attachments });
      this.setPending(this.state.pending.filter((x) => x.clientSendId !== p.clientSendId));
      this.recentAcks.set(f.runId, Date.now());
      this.updateView(sid, (v) => ({
        ...v,
        t: addSyntheticUser(v.t, {
          key: `start:${f.runId}`,
          runId: f.runId,
          ts: new Date().toISOString(),
          text: p.text,
          local: localThumbs(p.attachments),
        }),
      }));
    } else {
      this.patchPending(p.clientSendId, { state: 'waiting', runId: f.runId, sessionId: sid });
    }
    const isOpen = this.state.viewing === sid || this.state.openSessions.includes(sid);
    if (!this.subscribed.has(sid) && (isOpen || isNewSessionKey(p.sessionKey) || this.state.views[sid])) {
      // The server subscribes the sender itself; an explicit subscribe replays what we may have missed.
      this.subscribed.add(sid);
      this.conn?.send({ type: 'subscribe', sessionId: sid, runId: f.runId });
    }
    if (isNewSessionKey(p.sessionKey)) {
      for (const fn of this.navListeners) fn(sid, p.clientSendId, p.sessionKey);
      this.scheduleSessions(0);
    }
  }

  /** Find our optimistic send that a run_started / user_input event stands for. */
  private takePending(
    sid: string,
    text: string,
    runId: string,
    kinds: PendingState[],
    clientSendId?: string,
    asInput = false,
  ): PendingSend | null {
    const p = this.state.pending.find(
      (x) =>
        (x.sessionId === sid || (x.runId && x.runId === runId)) &&
        kinds.includes(x.state) &&
        (x.state !== 'queued' || !!x.sentOnce) &&
        (clientSendId ? x.clientSendId === clientSendId : sameText(x.text, text)),
    );
    if (!p) return null;
    const t = this.ackTimers.get(p.clientSendId);
    if (t) clearTimeout(t);
    this.ackTimers.delete(p.clientSendId);
    this.setPending(this.state.pending.filter((x) => x.clientSendId !== p.clientSendId));
    if (asInput) this.sentInputs.set(p.clientSendId, { text: p.text, attachments: p.attachments, runId });
    else this.sentByRun.set(runId, { text: p.text, attachments: p.attachments });
    return p;
  }

  /** A message Claude never saw (stopped, failed): put it back into the composer so nothing typed is lost. */
  private restoreToComposer(sid: string, text: string, attachments: Attachment[]): void {
    const d = this.getDraft(sid);
    const cur = this.getDraftText(sid);
    const value = text.trim();
    // A replay after reconnect must not add the same words twice.
    const addText = !!value && !cur.includes(value);
    const addAtts = attachments.filter((a) => a.upload && !d.attachments.some((x) => x.upload?.id === a.upload?.id));
    if (!addText && !addAtts.length) return;
    if (addText) this.draftText.set(sid, cur.trim() ? `${cur}\n${value}` : value);
    this.setDraft(sid, { attachments: [...d.attachments, ...addAtts], rev: d.rev + 1 });
    this.persistDraft(sid);
    this.toast('还没送达的消息已放回输入框');
  }

  private handleRunEvent(sid: string, runId: string, seq: number | null, ev: RunEvent): void {
    const view = this.state.views[sid];
    if (seq != null && view) {
      if (view.seq && view.seq.runId === runId && seq <= view.seq.seq) return; // replay duplicate
      this.updateView(sid, (v) => ({ ...v, seq: { runId, seq } }));
    }
    if (this.ignoredRuns.has(runId)) {
      if (ev.kind === 'run_finished') this.handleOldRunFinished(sid, runId, ev);
      return;
    }
    if (ev.kind === 'run_started' && view?.t.loaded && !this.state.runs[sid] && !this.recentAcks.has(runId)) {
      // Replay of a run that already finished: its lines are in the history we loaded.
      const covered = view.t.items.some((i) => !i.synthetic && i.msg.ts >= ev.ts);
      if (covered) {
        this.takePending(sid, ev.text, runId, ['queued', 'sending', 'unconfirmed', 'waiting'], ev.clientSendId);
        this.ignoredRuns.add(runId);
        return;
      }
    }
    const run = this.state.runs[sid];
    const ensureRun = (startedAt?: string): RunInfo =>
      run && run.runId === runId
        ? run
        : { runId, startedAt: startedAt ?? new Date().toISOString(), seenAt: Date.now(), state: 'running' };

    switch (ev.kind) {
      case 'run_started': {
        this.doneRuns.delete(runId);
        if (this.finalizeTimers.has(sid)) {
          clearTimeout(this.finalizeTimers.get(sid)!);
          this.finalizeTimers.delete(sid);
        }
        const r = ensureRun(ev.ts);
        this.setRun(sid, run && run.runId === runId ? { ...r, startedAt: ev.ts || r.startedAt } : { ...r, state: 'starting' });
        if (this.state.outcomes[sid] && this.state.outcomes[sid].runId !== runId) this.clearOutcome(sid);
        const mine = this.takePending(sid, ev.text, runId, ['queued', 'sending', 'unconfirmed', 'waiting'], ev.clientSendId);
        this.updateView(sid, (v) => ({
          ...v,
          t: addSyntheticUser(v.t, {
            key: `start:${runId}`,
            runId,
            ts: ev.ts,
            text: ev.text,
            uploads: ev.uploads,
            local: mine ? localThumbs(mine.attachments) : undefined,
          }),
        }));
        return;
      }
      case 'user_input': {
        const mine = this.takePending(sid, ev.text, runId, ['waiting', 'sending', 'unconfirmed', 'queued'], ev.clientSendId, true);
        const known = ev.clientSendId ? this.sentInputs.get(ev.clientSendId) : undefined;
        const atts = mine?.attachments ?? known?.attachments;
        this.updateView(sid, (v) => ({
          ...v,
          t: addSyntheticUser(v.t, {
            // Same key as the steered send_ack, so whichever arrives second is a no-op.
            key: ev.clientSendId ? `input:${ev.clientSendId}` : `input:${runId}:${seq ?? ev.ts + ev.text.length}`,
            runId,
            ts: ev.ts,
            text: ev.text,
            uploads: ev.uploads,
            local: atts ? localThumbs(atts) : undefined,
            queued: !!ev.pending,
          }),
        }));
        return;
      }
      case 'input_state': {
        const key = ev.first ? `start:${runId}` : ev.clientSendId ? `input:${ev.clientSendId}` : null;
        if (ev.state === 'delivered') {
          if (key) this.updateView(sid, (v) => ({ ...v, t: markDelivered(v.t, key) }));
          return;
        }
        // cancelled / lost: Claude never saw it.
        if (key) this.updateView(sid, (v) => ({ ...v, t: removeSynthetic(v.t, key) }));
        const sent = ev.first ? this.sentByRun.get(runId) : ev.clientSendId ? this.sentInputs.get(ev.clientSendId) : undefined;
        if (ev.clientSendId) this.sentInputs.delete(ev.clientSendId);
        this.restoreToComposer(sid, ev.text ?? sent?.text ?? '', (sent?.attachments ?? []).filter((a) => a.upload));
        return;
      }
      case 'message': {
        if (this.doneRuns.has(runId)) {
          this.updateView(sid, (v) => ({ ...v, t: applyLiveMessage(v.t, ev.message, runId) }));
          return;
        }
        const r = ensureRun();
        this.setRun(sid, {
          ...r,
          state: r.state === 'starting' ? 'running' : r.state,
          stream: consumeStream(r.stream, ev.message),
          status: undefined,
        });
        this.updateView(sid, (v) => ({ ...v, t: applyLiveMessage(v.t, ev.message, runId) }));
        return;
      }
      case 'delta': {
        if (this.doneRuns.has(runId)) return;
        const r = ensureRun();
        this.setRun(sid, { ...r, stream: applyDelta(r.stream, ev.apiMessageId, ev.text) });
        return;
      }
      case 'status': {
        if (this.doneRuns.has(runId)) return;
        const r = ensureRun();
        this.setRun(sid, { ...r, status: ev.text });
        return;
      }
      case 'run_finished':
        this.handleRunFinished(sid, runId, ev);
        return;
      default:
        return;
    }
  }

  private markDone(runId: string): void {
    this.doneRuns.add(runId);
    if (this.doneRuns.size > 200) this.doneRuns.delete(this.doneRuns.values().next().value as string);
  }

  private handleRunFinished(sid: string, runId: string, ev: Extract<RunEvent, { kind: 'run_finished' }>): void {
    this.markDone(runId);
    const cur = this.state.runs[sid];
    if (cur && cur.runId === runId) this.setRun(sid, null);
    if (this.finalizeTimers.has(sid)) {
      clearTimeout(this.finalizeTimers.get(sid)!);
      this.finalizeTimers.delete(sid);
    }
    const bad = ev.outcome === 'error' || ev.outcome === 'interrupted' || !!ev.error;
    if (bad && ev.outcome !== 'stopped') {
      const sent = this.sentByRun.get(runId);
      const info: OutcomeInfo = {
        runId,
        outcome: ev.outcome,
        text: outcomeText(ev.outcome, ev.error) || '任务没有正常结束。',
        retryText: ev.retryText,
        retryAttachments: ev.retryText && sent ? sent.attachments.filter((a) => a.upload) : undefined,
      };
      this.set({ outcomes: { ...this.state.outcomes, [sid]: info } });
      if (ev.retryText != null) {
        this.updateView(sid, (v) => ({ ...v, t: dropRunUserBubbles(v.t, runId) }));
        const d = this.getDraft(sid);
        if (!this.getDraftText(sid).trim()) {
          const atts = d.attachments.length ? d.attachments : info.retryAttachments ?? [];
          this.draftText.set(sid, ev.retryText);
          this.setDraft(sid, { attachments: atts, rev: d.rev + 1 });
          this.persistDraft(sid);
        }
      }
    } else {
      this.clearOutcome(sid);
    }
    this.sentByRun.delete(runId);
    for (const [id, item] of this.sentInputs) if (item.runId === runId) this.sentInputs.delete(id);
    this.recentAcks.delete(runId);
    if (this.state.views[sid]) void this.refetchNewest(sid);
    if (ev.error?.code === 'AUTH_EXPIRED' && (!cur || cur.runId === runId)) this.failWaiting(sid);
    else this.expireWaiting(sid, runId);
    this.scheduleSessions();
  }

  private handleOldRunFinished(sid: string, runId: string, ev: Extract<RunEvent, { kind: 'run_finished' }>): void {
    this.ignoredRuns.delete(runId);
    this.markDone(runId);
    this.sentByRun.delete(runId);
    this.recentAcks.delete(runId);
    const bad = (ev.outcome === 'error' || ev.outcome === 'interrupted') && ev.retryText == null;
    if (bad && !this.state.runs[sid]) {
      const info: OutcomeInfo = { runId, outcome: ev.outcome, text: outcomeText(ev.outcome, ev.error) || '任务没有正常结束。' };
      this.set({ outcomes: { ...this.state.outcomes, [sid]: info } });
    }
    if (ev.error?.code === 'AUTH_EXPIRED' && !this.state.runs[sid]) this.failWaiting(sid);
  }

  /** Run ids whose live items must survive a newest-page reconcile. */
  private activeRunIds(): Set<string> {
    const active = new Set(Object.values(this.state.runs).map((r) => r.runId));
    const now = Date.now();
    for (const [runId, at] of this.recentAcks) {
      if (now - at > 30000) this.recentAcks.delete(runId);
      else active.add(runId);
    }
    return active;
  }

  /** Auth failures stop the queue; retain each unprocessed request for a manual retry. */
  private failWaiting(sid: string): void {
    const list = this.state.pending.map((p) =>
      p.state === 'waiting' && p.sessionId === sid
        ? { ...p, state: 'failed' as const, error: '上一轮登录凭据失效，这条追加的消息没有被处理，可以重新发送。', newIdOnRetry: true }
        : p,
    );
    if (list.some((p, i) => p !== this.state.pending[i])) this.setPending(list);
  }

  private expireWaiting(sid: string, runId: string): void {
    setTimeout(() => {
      const run = this.state.runs[sid];
      const list = this.state.pending.map((p) =>
        p.state === 'waiting' && p.sessionId === sid && (!run || (run.runId === runId && p.runId === runId))
          ? { ...p, state: 'failed' as const, error: '这条追加的消息没有被处理，可以重新发送。', newIdOnRetry: true }
          : p,
      );
      if (list.some((p, i) => p !== this.state.pending[i])) this.setPending(list);
    }, 8000);
  }

  // ---------------------------------------------------------------- sessions

  scheduleSessions(delay = 1200): void {
    if (this.sessionsTimer) clearTimeout(this.sessionsTimer);
    this.sessionsTimer = setTimeout(() => {
      this.sessionsTimer = null;
      void this.fetchSessions();
    }, delay);
  }

  async fetchSessions(): Promise<void> {
    if (!this.state.bootstrap || this.state.expired) return;
    if (this.sessionsInflight) {
      this.sessionsAgain = true;
      return;
    }
    this.sessionsInflight = true;
    this.lastSessionsAt = Date.now();
    try {
      const res = await api.sessions(this.state.showArchived);
      const sessions = [...res.sessions].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      this.set({ sessions, sessionsLoaded: true, sessionsError: null });
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        this.set({ sessionsError: err instanceof Error ? err.message : '加载失败' });
      }
    } finally {
      this.sessionsInflight = false;
      if (this.sessionsAgain) {
        this.sessionsAgain = false;
        void this.fetchSessions();
      }
    }
  }

  setShowArchived(on: boolean): void {
    this.set({ showArchived: on }, true);
    void this.fetchSessions();
  }

  async renameSession(id: string, title: string): Promise<void> {
    const t = title.trim();
    const before = this.state.sessions;
    const old = before.find((s) => s.id === id);
    if (!old || !t || t === old.title) return;
    this.set({ sessions: before.map((s) => (s.id === id ? { ...s, title: t } : s)) }, true);
    try {
      await api.patchSession(id, { title: t });
    } catch (err) {
      this.set({ sessions: this.state.sessions.map((s) => (s.id === id ? { ...s, title: old.title } : s)) });
      if (!(err instanceof ApiError && err.status === 401)) this.toast(`重命名失败：${(err as Error).message}`);
    }
  }

  async archiveSession(id: string, archived: boolean): Promise<boolean> {
    const before = this.state.sessions;
    this.set(
      {
        sessions: this.state.showArchived
          ? before.map((s) => (s.id === id ? { ...s, archived } : s))
          : before.filter((s) => s.id !== id || !archived),
      },
      true,
    );
    try {
      await api.patchSession(id, { archived });
      this.toast(archived ? '已归档' : '已取消归档');
      return true;
    } catch (err) {
      this.set({ sessions: before });
      if (!(err instanceof ApiError && err.status === 401)) this.toast(`操作失败：${(err as Error).message}`);
      return false;
    }
  }

  // ---------------------------------------------------------------- views

  openSession(sessionId: string | null): void {
    this.syncOpenSessions(sessionId, sessionId ? [sessionId] : []);
  }

  /**
   * Synchronize all visible sessions across split panes. Keeps every open pane
   * subscribed and loaded concurrently, while unsubscribing sessions closed from
   * all panes (unless they still have an active run).
   */
  syncOpenSessions(activeId: string | null, openIds: string[]): void {
    const nextOpen: string[] = [];
    const nextSet = new Set<string>();
    const addId = (id: string | null | undefined) => {
      if (!id || isNewSessionKey(id) || nextSet.has(id)) return;
      nextSet.add(id);
      nextOpen.push(id);
    };
    addId(activeId);
    for (const id of openIds) addId(id);

    const prevSet = new Set<string>(this.state.openSessions);
    if (this.state.viewing) prevSet.add(this.state.viewing);

    const sameActive = this.state.viewing === activeId;
    const sameSet = prevSet.size === nextSet.size && nextOpen.every((id) => prevSet.has(id));
    if (sameActive && sameSet && nextOpen.every((id) => !!this.state.views[id])) {
      for (const id of nextOpen) this.touchView(id);
      return;
    }

    let views = this.state.views;
    let viewsChanged = false;
    for (const sid of nextOpen) {
      if (!views[sid]) {
        if (!viewsChanged) {
          views = { ...views };
          viewsChanged = true;
        }
        views[sid] = emptyView(sid);
      }
    }
    if (viewsChanged) views = this.evictViews(views, nextSet);

    this.set({ viewing: activeId, openSessions: nextOpen, views }, true);

    for (const prev of prevSet) {
      if (!nextSet.has(prev) && !this.state.runs[prev] && this.subscribed.has(prev)) {
        this.subscribed.delete(prev);
        this.conn?.send({ type: 'unsubscribe', sessionId: prev });
        this.setHost(prev, null);
      }
    }

    for (const sid of nextOpen) {
      this.touchView(sid);
      if (!this.subscribed.has(sid) && this.conn?.isOpen) {
        const run = this.state.runs[sid];
        const v = this.state.views[sid];
        const frame: { type: 'subscribe'; sessionId: string; runId?: string; afterSeq?: number } = {
          type: 'subscribe',
          sessionId: sid,
        };
        if (run) {
          frame.runId = run.runId;
          if (v?.seq && v.seq.runId === run.runId && v.t.loaded) frame.afterSeq = v.seq.seq;
        }
        if (this.conn.send(frame)) this.subscribed.add(sid);
      }
      const v = this.state.views[sid];
      const newlyOpened = !prevSet.has(sid);
      if (v && (!v.t.loaded || (newlyOpened && !this.state.runs[sid]))) void this.refetchNewest(sid);
    }
  }

  private touchView(sid: string): void {
    this.viewUsed.set(sid, Date.now());
  }

  private evictViews(views: Record<string, View>, keep: Set<string>): Record<string, View> {
    const ids = Object.keys(views);
    const limit = Math.max(MAX_VIEWS, keep.size);
    if (ids.length <= limit) return views;
    const candidates = ids
      .filter((id) => !keep.has(id) && id !== this.state.viewing && !this.state.runs[id])
      .sort((a, b) => (this.viewUsed.get(a) ?? 0) - (this.viewUsed.get(b) ?? 0));
    const next = { ...views };
    for (const id of candidates.slice(0, ids.length - limit)) {
      delete next[id];
      this.viewUsed.delete(id);
      if (this.subscribed.has(id)) {
        this.subscribed.delete(id);
        this.conn?.send({ type: 'unsubscribe', sessionId: id });
        this.setHost(id, null);
      }
    }
    return next;
  }

  async refetchNewest(sid: string): Promise<void> {
    if (!this.state.views[sid] || this.state.expired) return;
    if (this.newestInflight.has(sid)) {
      this.newestAgain.add(sid);
      return;
    }
    this.newestInflight.add(sid);
    this.updateView(sid, (v) => ({ ...v, loadingNewest: true }));
    try {
      const page = await api.messages(sid);
      const active = this.activeRunIds();
      this.updateView(sid, (v) => {
        const wasLoaded = v.t.loaded;
        const t = applyNewestPage(v.t, page, active);
        return {
          ...v,
          t,
          error: null,
          missing: false,
          loadingNewest: false,
          resetToken: wasLoaded && t.before === v.t.before ? v.resetToken : v.resetToken + 1,
        };
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        // A brand-new chat has no transcript file until Claude writes it: show live items only.
        const active = this.activeRunIds();
        this.updateView(sid, (v) => {
          const t = applyNewestPage(v.t, { items: [], before: null }, active);
          return { ...v, t, error: null, missing: true, loadingNewest: false, resetToken: v.t.loaded ? v.resetToken : v.resetToken + 1 };
        });
        return;
      }
      const msg = err instanceof Error ? err.message : '加载失败';
      this.updateView(sid, (v) => ({ ...v, loadingNewest: false, error: v.t.loaded ? v.error : msg }));
    } finally {
      this.newestInflight.delete(sid);
      if (this.newestAgain.has(sid)) {
        this.newestAgain.delete(sid);
        void this.refetchNewest(sid);
      }
    }
  }

  async loadOlder(sid: string): Promise<void> {
    const v = this.state.views[sid];
    if (!v || !v.t.loaded || v.loadingOlder || v.t.before == null) return;
    const cursor = v.t.before;
    this.updateView(sid, (x) => ({ ...x, loadingOlder: true }));
    try {
      const page = await api.messages(sid, cursor);
      this.updateView(sid, (x) => {
        if (x.t.before !== cursor) return { ...x, loadingOlder: false }; // reset meanwhile
        return { ...x, t: applyOlderPage(x.t, page), loadingOlder: false, prependToken: x.prependToken + 1 };
      });
    } catch (err) {
      this.updateView(sid, (x) => ({ ...x, loadingOlder: false }));
      if (!(err instanceof ApiError && err.status === 401)) this.toast(`加载更早的消息失败：${(err as Error).message}`);
    }
  }

  /** Drop a huge loaded history and go back to the newest page. */
  resetToNewest(sid: string): void {
    const v = this.state.views[sid];
    if (!v || this.state.runs[sid]) return;
    this.updateView(sid, (x) => ({ ...x, t: emptyTranscript() }));
    void this.refetchNewest(sid);
  }

  // ---------------------------------------------------------------- sending

  send(sessionKey: string, text: string, attachments: Attachment[], model: string, effort?: string): string {
    const p: PendingSend = {
      clientSendId: uuid(),
      sessionKey,
      sessionId: isNewSessionKey(sessionKey) ? null : sessionKey,
      text,
      attachments: attachments.filter((a) => a.status === 'done' && a.upload),
      model,
      effort,
      state: 'queued',
      createdAt: Date.now(),
    };
    this.setPending([...this.state.pending, p]);
    if (!isNewSessionKey(sessionKey)) this.clearOutcome(sessionKey);
    this.trySend(p.clientSendId);
    this.flush();
    return p.clientSendId;
  }

  retry(clientSendId: string): void {
    const p = this.state.pending.find((x) => x.clientSendId === clientSendId);
    if (!p) return;
    if (p.newIdOnRetry) {
      const fresh = uuid();
      this.setPending(
        this.state.pending.map((x) =>
          x.clientSendId === clientSendId
            ? { ...x, clientSendId: fresh, newIdOnRetry: false, state: 'queued', error: undefined, runId: undefined }
            : x,
        ),
      );
      this.trySend(fresh);
      return;
    }
    this.patchPending(clientSendId, { state: 'queued', error: undefined });
    this.trySend(clientSendId);
  }

  /** Move a failed send back into the composer. */
  editPending(clientSendId: string): void {
    const p = this.state.pending.find((x) => x.clientSendId === clientSendId);
    if (!p) return;
    const key = p.sessionId ?? p.sessionKey;
    const d = this.getDraft(key);
    const cur = this.getDraftText(key);
    this.draftText.set(key, cur.trim() ? `${cur}\n${p.text}` : p.text);
    this.setDraft(key, { attachments: [...d.attachments, ...p.attachments], rev: d.rev + 1 });
    this.persistDraft(key);
    this.setPending(this.state.pending.filter((x) => x.clientSendId !== clientSendId));
  }

  discardPending(clientSendId: string): void {
    this.setPending(this.state.pending.filter((x) => x.clientSendId !== clientSendId));
  }

  /** DSH: drop the prompts waiting in DSH's own queue before they run. */
  async clearQueue(sid: string, itemId?: string): Promise<void> {
    try {
      const res = await api.clearQueue(sid, itemId);
      this.toast(res.removed ? `已清掉 ${res.removed} 条排队消息` : '没有排队的消息了');
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) this.toast(`清理失败：${(err as Error).message}`);
    }
  }

  stop(sid: string): void {
    const run = this.state.runs[sid];
    if (!run) return;
    if (this.conn?.send({ type: 'stop', sessionId: sid })) this.setRun(sid, { ...run, stopRequested: true });
    else this.toast('连接断开了，恢复后再停止');
  }

  clearOutcome(sid: string): void {
    if (!this.state.outcomes[sid]) return;
    const outcomes = { ...this.state.outcomes };
    delete outcomes[sid];
    this.set({ outcomes });
  }

  // ---------------------------------------------------------------- drafts & uploads

  getDraft(key: string): Draft {
    const d = this.state.drafts[key] ?? this.draftCache.get(key);
    if (d) return d;
    const atts = loadJSON<Omit<Attachment, 'thumbUrl'>[]>(`draftatt:${key}`, []);
    const draft: Draft = {
      attachments: (Array.isArray(atts) ? atts : []).filter((a) => a && a.upload) as Attachment[],
      rev: 0,
    };
    this.draftCache.set(key, draft);
    return draft;
  }

  getDraftText(key: string): string {
    const t = this.draftText.get(key);
    if (t !== undefined) return t;
    const stored = loadJSON<string>(`draft:${key}`, '');
    const text = typeof stored === 'string' ? stored : '';
    this.draftText.set(key, text);
    return text;
  }

  /** Composer text changes (no re-render: the composer owns its text state). */
  saveDraftText(key: string, text: string): void {
    this.draftText.set(key, text);
    saveJSON(`draft:${key}`, text || null);
  }

  private setDraft(key: string, d: Draft): void {
    this.draftCache.delete(key);
    this.set({ drafts: { ...this.state.drafts, [key]: d } });
  }

  private persistDraft(key: string): void {
    const d = this.state.drafts[key];
    saveJSON(`draft:${key}`, this.getDraftText(key) || null);
    if (!d) return;
    const done = d.attachments
      .filter((a) => a.status === 'done' && a.upload)
      .map(({ thumbUrl: _t, ...rest }) => rest);
    saveJSON(`draftatt:${key}`, done.length ? done : null);
  }

  /** Empty the composer (text + attachments) and make it reload from the store. */
  resetComposer(key: string): void {
    const d = this.getDraft(key);
    this.draftText.set(key, '');
    this.setDraft(key, { attachments: [], rev: d.rev + 1 });
    this.persistDraft(key);
  }

  /** Clear the composer after a send. Thumbnails stay alive for the sent bubble. */
  clearDraft(key: string): void {
    const d = this.getDraft(key);
    this.draftText.set(key, '');
    this.setDraft(key, { attachments: [], rev: d.rev });
    this.persistDraft(key);
  }

  private patchAttachment(key: string, localId: string, patch: Partial<Attachment>): void {
    const d = this.getDraft(key);
    this.setDraft(key, {
      ...d,
      attachments: d.attachments.map((a) => (a.localId === localId ? { ...a, ...patch } : a)),
    });
  }

  addFiles(key: string, files: File[]): void {
    const boot = this.state.bootstrap;
    if (!boot) return;
    const max = boot.limits.maxUploadBytes;
    const d = this.getDraft(key);
    const added: Attachment[] = files.map((f) => {
      const isImage = (f.type || '').startsWith('image/');
      return {
        localId: uuid(),
        name: f.name || (isImage ? '粘贴的图片' : '文件'),
        size: f.size,
        mediaType: f.type || 'application/octet-stream',
        kind: isImage ? 'image' : 'file',
        thumbUrl: isImage ? URL.createObjectURL(f) : undefined,
        status: 'processing',
        progress: 0,
      };
    });
    this.setDraft(key, { ...d, attachments: [...d.attachments, ...added] });
    this.flush();
    added.forEach((a, i) => void this.processUpload(key, a, files[i], max, boot.limits.maxImageEdge));
  }

  private async processUpload(key: string, a: Attachment, file: File, max: number, maxEdge: number): Promise<void> {
    const tooLarge = errorText('UPLOAD_TOO_LARGE', undefined, max);
    const alive = () => this.getDraft(key).attachments.some((x) => x.localId === a.localId);
    try {
      if (a.kind === 'file' && file.size > max) throw new ApiError(413, 'UPLOAD_TOO_LARGE', tooLarge);
      if (a.kind === 'image' && file.size > max * 8) throw new ApiError(413, 'UPLOAD_TOO_LARGE', tooLarge);
      const prepared = await prepareFile(file, maxEdge);
      if (!alive()) return;
      const bytes = Math.floor((prepared.dataBase64.length * 3) / 4);
      if (bytes > max) throw new ApiError(413, 'UPLOAD_TOO_LARGE', tooLarge);
      this.patchAttachment(key, a.localId, { status: 'uploading', progress: 0, size: prepared.size });
      const { promise, abort } = uploadFile(
        { name: prepared.name, mediaType: prepared.mediaType, dataBase64: prepared.dataBase64 },
        (fr) => this.patchAttachment(key, a.localId, { progress: fr }),
      );
      this.uploadAborts.set(a.localId, abort);
      const upload = await promise;
      this.uploadAborts.delete(a.localId);
      if (!alive()) return;
      this.patchAttachment(key, a.localId, { status: 'done', progress: 1, upload, kind: upload.kind });
      this.persistDraft(key);
    } catch (err) {
      this.uploadAborts.delete(a.localId);
      if (!alive()) return;
      const e = err as ApiError;
      if (e?.code === 'ABORTED') return;
      const text = e?.code ? errorText(e.code, e.message, max) : '上传失败';
      this.patchAttachment(key, a.localId, { status: 'error', error: text });
    }
  }

  removeAttachment(key: string, localId: string): void {
    const d = this.getDraft(key);
    const a = d.attachments.find((x) => x.localId === localId);
    this.uploadAborts.get(localId)?.();
    this.uploadAborts.delete(localId);
    if (a?.thumbUrl) URL.revokeObjectURL(a.thumbUrl);
    this.setDraft(key, { ...d, attachments: d.attachments.filter((x) => x.localId !== localId) });
    this.persistDraft(key);
  }

  // ---------------------------------------------------------------- persistence of unsent messages

  private persistPending(): void {
    const keep: Persisted[] = this.state.pending
      .map((p) => ({ ...p, attachments: p.attachments.map(({ thumbUrl: _t, ...rest }) => rest) }));
    saveJSON(this.pendingStorageKey, keep.length ? keep : null);
  }

  private restorePending(): void {
    // The old unscoped queue is left intact, never replayed by a newly opened tab.
    const list = loadJSON<Persisted[]>(this.pendingStorageKey, []);
    if (!Array.isArray(list) || !list.length) return;
    const dayAgo = Date.now() - 24 * 3600 * 1000;
    const pending: PendingSend[] = list
      .filter((p) => p && typeof p.clientSendId === 'string' && p.createdAt > dayAgo)
      .map((p) => ({
        ...p,
        attachments: (p.attachments || []) as Attachment[],
        // Never-sent messages go out automatically; maybe-sent ones wait for 重试 (no duplicate runs).
        state: p.state === 'failed' || p.state === 'waiting' ? p.state : p.sentOnce ? 'unconfirmed' : 'queued',
      }));
    this.state = { ...this.state, pending };
  }
}

export const store = new Store();
