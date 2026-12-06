// @vitest-environment jsdom
// 2026-11-04: lines another window (VS Code through the session host, a
// background turn) writes to an open conversation arrive as session_append.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { hostText } from '../src/components/WorkingBar';
import { Store, store, type AppState } from '../src/lib/store';
import {
  addSyntheticUser,
  applyAppended,
  applyLiveMessage,
  applyNewestPage,
  buildDisplay,
  emptyTranscript,
  type TranscriptState,
} from '../src/lib/transcript';
import type { Bootstrap, HostState, Message, ServerFrame } from '../src/lib/types';

const BOOT: Bootstrap = {
  protocol: 1, workspaceId: 'w', portalUrl: 'https://portal/',
  models: [{ value: 'opus', displayName: 'Opus', description: '', efforts: ['high'] }],
  defaults: { model: 'opus', effort: 'high' }, limits: { maxUploadBytes: 1024, maxImageEdge: 1568 },
};

let clock = Date.parse('2026-11-04T10:00:00Z');
const ts = () => new Date((clock += 1000)).toISOString();
const user = (id: string, text: string, at = ts()): Message => ({ id, role: 'user', ts: at, blocks: [{ type: 'text', text }] });
const asst = (id: string, text: string, at = ts()): Message => ({ id, role: 'assistant', ts: at, apiMessageId: 'api', blocks: [{ type: 'text', text }] });
const ids = (s: TranscriptState) => s.items.map((i) => i.msg.id);
const page = (items: Message[], before: string | null = null) => ({ items, before });
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('applyAppended', () => {
  it('appends new lines, skips ids already shown (history or our run), keeps time order', () => {
    const h1 = user('h1', '旧问题');
    const h2 = asst('h2', '旧回答');
    let s = applyNewestPage(emptyTranscript(), page([h1, h2]), new Set());
    const live = asst('r1', '我们这轮的');
    s = applyLiveMessage(s, live, 'R1');
    const u = user('x1', '电脑上问的');
    const a = asst('x2', '电脑上的回答');
    s = applyAppended(s, [h2, live, u, a]);
    expect(ids(s)).toEqual(['h1', 'h2', 'r1', 'x1', 'x2']);
    expect(s.items.slice(3).every((i) => i.ext && !i.runId)).toBe(true);
    const again = applyAppended(s, [u, a]);
    expect(again).toBe(s); // nothing new: same state object (no re-render)
    // A line older than the last shown transcript line goes before it.
    const late = asst('x0', '晚到的', '2026-11-04T09:00:00Z');
    s = applyAppended(s, [late]);
    expect(ids(s)).toEqual(['x0', 'h1', 'h2', 'r1', 'x1', 'x2']);
  });

  it('a prompt matching our optimistic bubble replaces it instead of showing twice', () => {
    let s = applyNewestPage(emptyTranscript(), page([user('h1', 'a')]), new Set());
    s = addSyntheticUser(s, { key: 'start:R1', runId: 'R1', ts: ts(), text: '看附件', local: [{ name: 'a.txt', kind: 'file' }] });
    s = applyAppended(s, [user('p1', '看附件\n\n（附件已保存到我的 Mac 工作文件夹，可以用工具读取）\n- 附件/a.txt')]);
    expect(ids(s)).toEqual(['h1', 'p1']);
    expect(s.items[1]).toMatchObject({ runId: 'R1', ext: true, local: [{ name: 'a.txt', kind: 'file' }] });
  });

  it('appended lines group with the conversation like history lines', () => {
    let s = applyNewestPage(emptyTranscript(), page([user('h1', 'a'), asst('h2', 'b')]), new Set());
    s = applyAppended(s, [user('x1', '电脑上问的'), asst('x2', '一'), asst('x3', '二')]);
    expect(buildDisplay(s.items).map((d) => d.kind)).toEqual(['user', 'assistant', 'user', 'assistant']);
  });

  it('the newest page keeps appended lines it does not have yet and replaces the ones it has', () => {
    const h1 = user('h1', 'a');
    let s = applyNewestPage(emptyTranscript(), page([h1]), new Set());
    const x1 = asst('x1', '一');
    const x2 = asst('x2', '二');
    s = applyAppended(s, [x1, x2]);
    // Page read after x1 was written but before x2 (or x2 belongs to one of our runs).
    s = applyNewestPage(s, page([h1, x1]), new Set());
    expect(ids(s)).toEqual(['h1', 'x1', 'x2']);
    expect(s.items[1].ext).toBeUndefined(); // the page's copy
    expect(s.items[2].ext).toBe(true);
    s = applyNewestPage(s, page([h1, x1, x2]), new Set());
    expect(ids(s)).toEqual(['h1', 'x1', 'x2']);
    expect(s.items.every((i) => !i.ext)).toBe(true);
  });

  it('lines appended before the first page loads survive it', () => {
    let s = applyAppended(emptyTranscript(), [asst('x1', '先到的', '2026-11-04T12:00:00Z')]);
    s = applyNewestPage(s, page([user('h1', 'a', '2026-11-04T11:00:00Z')]), new Set());
    expect(ids(s)).toEqual(['h1', 'x1']);
  });
});

type Frame = Record<string, unknown>;

function makeStore(pages: Record<string, { items: Message[]; before: string | null }> = {}) {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const m = /sessions\/([^/]+)\/messages/.exec(url);
    const body = m ? (pages[decodeURIComponent(m[1])] ?? { items: [], before: null }) : { sessions: [] };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const st = new Store({ tabScope: 'append-tab', newSessionKey: 'new:append-tab' });
  const sent: Frame[] = [];
  const conn = { send: (f: Frame) => (sent.push(f), true), isOpen: true, markExpired() {}, stop() {} };
  const any = st as unknown as { conn: unknown; state: AppState; handleFrame(f: ServerFrame): void; handleConnState(s: string): void };
  any.conn = conn;
  any.state = { ...any.state, bootstrap: BOOT };
  return { st, sent, frame: (f: unknown) => any.handleFrame(f as ServerFrame), connState: (s: string) => any.handleConnState(s) };
}

describe('Store: session_append and session_host', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
  });
  afterEach(() => vi.useRealTimers());

  it('merges appended lines into the open conversation, de-duplicated against our run', async () => {
    const { st, frame } = makeStore({ S1: page([user('h1', '旧问题'), asst('h2', '旧回答')]) });
    st.openSession('S1');
    await flush();
    const tokenBefore = st.getState().views.S1.resetToken;
    frame({ type: 'session_append', sessionId: 'S1', messages: [user('x1', '电脑上问的'), asst('x2', '电脑上的回答')] });
    expect(ids(st.getState().views.S1.t)).toEqual(['h1', 'h2', 'x1', 'x2']);
    // Same line again through one of our runs, then the page again: still once.
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R1', seq: 1, event: { kind: 'message', message: asst('x2', '电脑上的回答') } });
    frame({ type: 'session_append', sessionId: 'S1', messages: [asst('x2', '电脑上的回答')] });
    expect(ids(st.getState().views.S1.t)).toEqual(['h1', 'h2', 'x1', 'x2']);
    // New messages follow the normal "stick to the bottom if already there" rule: no wholesale reset.
    expect(st.getState().views.S1.resetToken).toBe(tokenBefore);
    // Not for a conversation we do not show.
    frame({ type: 'session_append', sessionId: 'S9', messages: [asst('z', 'z')] });
    expect(st.getState().views.S9).toBeUndefined();
  });

  it('resync reloads the newest page', async () => {
    const { st, frame } = makeStore({ S1: page([user('h1', 'a')]) });
    st.openSession('S1');
    await flush();
    const calls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length;
    frame({ type: 'session_append', sessionId: 'S1', messages: [], resync: true });
    await flush();
    expect((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(calls + 1);
  });

  it('keeps the host state while subscribed; clears it on leaving the conversation or losing the socket', async () => {
    const { st, sent, frame, connState } = makeStore();
    st.openSession('S1');
    await flush();
    const busy: HostState = { busy: true, turnOpen: true, backgroundTasks: 0, windows: ['vscode'] };
    frame({ type: 'session_host', sessionId: 'S1', host: busy });
    expect(st.getState().hosts.S1).toEqual(busy);
    frame({ type: 'session_host', sessionId: 'S1', host: null });
    expect(st.getState().hosts.S1).toBeUndefined();
    frame({ type: 'session_host', sessionId: 'S1', host: busy });
    st.openSession('S2');
    expect(sent.some((f) => f.type === 'unsubscribe' && f.sessionId === 'S1')).toBe(true);
    expect(st.getState().hosts.S1).toBeUndefined();
    frame({ type: 'session_host', sessionId: 'S2', host: busy });
    connState('reconnecting');
    expect(st.getState().hosts).toEqual({});
  });
});

describe('host bar', () => {
  let root: Root;
  let el: HTMLDivElement;
  const show = (patch: Partial<AppState>) => {
    vi.spyOn(store, 'getState').mockReturnValue({ ...store.getState(), bootstrap: BOOT, sessionsLoaded: true, conn: 'open', ...patch });
  };

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    localStorage.clear();
    history.replaceState(null, '', '/s/S1');
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
    vi.spyOn(store, 'openSession').mockImplementation(() => undefined);
    el = document.createElement('div');
    document.body.append(el);
    root = createRoot(el);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    el.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('says the computer is replying while VS Code drives the turn, hides behind our own run', async () => {
    show({ hosts: { S1: { busy: true, turnOpen: true, backgroundTasks: 0, windows: ['vscode'] } } });
    await act(async () => root.render(createElement(App)));
    expect(el.querySelector('.working-host')?.textContent).toBe('电脑上正在回复…');
    show({
      hosts: { S1: { busy: true, turnOpen: true, backgroundTasks: 0, windows: ['vscode', 'web'] } },
      runs: { S1: { runId: 'R1', startedAt: new Date().toISOString(), seenAt: Date.now(), state: 'running' } },
    });
    await act(async () => root.render(createElement(App)));
    expect(el.querySelector('.working-host')).toBeNull();
    expect(el.querySelector('.working')?.textContent).toContain('Claude 正在工作');
  });

  it('wording for background turns and waiting background tasks', () => {
    expect(hostText({ busy: true, turnOpen: true, backgroundTasks: 1, windows: [] })).toBe('Claude 正在后台接着回复…');
    expect(hostText({ busy: false, turnOpen: false, backgroundTasks: 2, windows: ['vscode'] })).toBe('后台还有 2 个任务在跑，跑完会接着回复');
    expect(hostText({ busy: false, turnOpen: false, backgroundTasks: 0, windows: ['vscode'] })).toBe('');
  });
});
