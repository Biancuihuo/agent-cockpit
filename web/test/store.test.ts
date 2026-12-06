// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NEW_KEY, Store, type Attachment } from '../src/lib/store';
import { errorText } from '../src/lib/errors';
import type { Bootstrap, Message, ServerFrame } from '../src/lib/types';

const BOOT: Bootstrap = {
  protocol: 1,
  workspaceId: 'w',
  portalUrl: 'https://portal/',
  models: [{ value: 'opus', displayName: 'Opus', description: '', efforts: ['low', 'high'] }],
  defaults: { model: 'opus', effort: 'high' },
  limits: { maxUploadBytes: 10 * 1024 * 1024, maxImageEdge: 1568 },
};

type Frame = Record<string, unknown>;

function makeStore(pages: Record<string, { items: Message[]; before: string | null }> = {}, tabScope?: string) {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const m = /sessions\/([^/]+)\/messages/.exec(url);
    const body = m ? (pages[decodeURIComponent(m[1])] ?? { items: [], before: null }) : { sessions: [] };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const st = tabScope ? new Store({ tabScope, newSessionKey: `new:${tabScope}` }) : new Store();
  const sent: Frame[] = [];
  let open = true;
  const conn = {
    send: (f: Frame) => {
      if (!open) return false;
      sent.push(f);
      return true;
    },
    get isOpen() {
      return open;
    },
    markExpired() {},
    stop() {},
  };
  const any = st as unknown as {
    conn: unknown;
    state: { bootstrap: Bootstrap | null };
    handleFrame(f: ServerFrame): void;
    handleConnState(s: string): void;
    handleOpen(): void;
    buildSubscriptions(): unknown[];
  };
  any.conn = conn;
  any.state = { ...any.state, bootstrap: BOOT };
  return {
    st,
    sent,
    setOpen(v: boolean) {
      open = v;
      any.handleConnState(v ? 'open' : 'reconnecting');
      if (v) any.handleOpen();
    },
    frame: (f: unknown) => any.handleFrame(f as ServerFrame),
    subs: () => any.buildSubscriptions(),
  };
}

const sends = (sent: Frame[]) => sent.filter((f) => f.type === 'send');
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

const attachment = (id: string): Attachment => ({
  localId: id,
  name: `${id}.txt`,
  size: 10,
  mediaType: 'text/plain',
  kind: 'file',
  status: 'done',
  progress: 1,
  upload: { id: `upload-${id}`, name: `${id}.txt`, kind: 'file', size: 10, mediaType: 'text/plain' },
});

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('Store sending', () => {
  it('keeps a send queued while disconnected and sends it on connect; new chat navigates on ack', async () => {
    const { st, sent, setOpen, frame } = makeStore();
    setOpen(false);
    const nav = vi.fn();
    st.onNavigate(nav);
    const id = st.send(NEW_KEY, '你好', [], 'opus', 'high');
    expect(st.getState().pending[0]).toMatchObject({ clientSendId: id, state: 'queued' });
    expect(sends(sent)).toHaveLength(0);
    setOpen(true);
    expect(sends(sent)).toEqual([{ type: 'send', clientSendId: id, sessionId: null, text: '你好', uploads: [], model: 'opus', effort: 'high' }]);
    expect(st.getState().pending[0].state).toBe('sending');
    frame({ type: 'send_ack', clientSendId: id, ok: true, sessionId: 'S1', runId: 'R1', queued: false });
    expect(nav).toHaveBeenCalledWith('S1', id, NEW_KEY);
    expect(st.getState().pending).toHaveLength(0);
    const v = st.getState().views.S1;
    expect(v.t.items.map((i) => i.msg.id)).toEqual(['local:start:R1']);
    // subscribed to the new session (server subscribes the sender; we ask for a replay)
    expect(sent.find((f) => f.type === 'subscribe')).toMatchObject({ sessionId: 'S1', runId: 'R1' });
  });

  it('no ack within 15 s → 未确认; 重试 resends with the SAME clientSendId; reconnect resends automatically', () => {
    const { st, sent, setOpen } = makeStore();
    const id = st.send('S1', 'hi', [], 'opus');
    vi.advanceTimersByTime(15000);
    expect(st.getState().pending[0].state).toBe('unconfirmed');
    st.retry(id);
    expect(sends(sent).map((f) => f.clientSendId)).toEqual([id, id]);
    setOpen(false);
    expect(st.getState().pending[0].state).toBe('queued');
    setOpen(true);
    expect(sends(sent).map((f) => f.clientSendId)).toEqual([id, id, id]);
  });

  it('ack failure keeps the text, shows the Chinese error and retries with the same id', () => {
    const { st, sent, frame } = makeStore();
    const id = st.send('S1', '整理文件', [], 'opus');
    frame({ type: 'send_ack', clientSendId: id, ok: false, code: 'DEVICE_OFFLINE', message: 'offline' });
    const p = st.getState().pending[0];
    expect(p.state).toBe('failed');
    expect(p.text).toBe('整理文件');
    expect(p.error).toContain('你的 Mac 离线了');
    st.retry(id);
    expect(sends(sent).map((f) => f.clientSendId)).toEqual([id, id]);
  });
});

describe('new-chat tab isolation', () => {
  it('opens blank drafts without sending and keeps text and uploaded attachments independent', () => {
    const first = makeStore({}, 'tab-a');
    const second = makeStore({}, 'tab-b');
    const keyA = first.st.newSessionKey;
    const keyB = second.st.newSessionKey;
    first.st.saveDraftText(keyA, '第一份草稿');
    localStorage.setItem(`ws2:draftatt:${keyA}`, JSON.stringify([{ localId: 'file-a', name: 'a.txt', status: 'done', upload: { id: 'upload-a' } }]));
    expect(second.st.getDraftText(keyB)).toBe('');
    expect(second.st.getDraft(keyB).attachments).toHaveLength(0);
    second.st.saveDraftText(keyB, '第二份草稿');
    first.st.clearDraft(keyA);
    expect(second.st.getDraftText(keyB)).toBe('第二份草稿');
    expect(sends(first.sent)).toHaveLength(0);
    expect(sends(second.sent)).toHaveLength(0);
  });

  it('treats scoped draft keys as new sessions and copies their model selection on ack', () => {
    const { st, sent, frame } = makeStore({}, 'tab-a');
    localStorage.setItem(`ws2:sel:${st.newSessionKey}`, JSON.stringify({ model: 'opus', effort: 'high' }));
    const nav = vi.fn();
    st.onNavigate(nav);
    const id = st.send(st.newSessionKey, '新消息', [], 'opus', 'high');
    expect(sends(sent)[0].sessionId).toBeNull();
    frame({ type: 'send_ack', clientSendId: id, ok: true, sessionId: 'S2', runId: 'R2', queued: false });
    expect(nav).toHaveBeenCalledWith('S2', id, st.newSessionKey);
    expect(JSON.parse(localStorage.getItem('ws2:sel:S2')!)).toEqual({ model: 'opus', effort: 'high' });
  });

  it('restores only its own tab queue after a refresh, including on an existing-session URL', () => {
    const first = makeStore({}, 'tab-a');
    first.setOpen(false);
    const id = first.st.send(first.st.newSessionKey, '等待网络', [], 'opus');
    const queued = localStorage.getItem('ws2:pending:tab-a');
    expect(queued).toContain(id);
    localStorage.setItem('ws2:pending', queued!); // legacy data must remain untouched
    const other = makeStore({}, 'tab-b');
    (other.st as unknown as { restorePending(): void }).restorePending();
    other.setOpen(true);
    expect(other.st.getState().pending).toHaveLength(0);
    expect(sends(other.sent)).toHaveLength(0);
    expect(localStorage.getItem('ws2:pending')).toBe(queued);

    const refreshed = makeStore({}, 'tab-a');
    (refreshed.st as unknown as { restorePending(): void }).restorePending();
    expect(refreshed.st.getState().pending[0].clientSendId).toBe(id);
    refreshed.setOpen(true);
    expect(sends(refreshed.sent).map((f) => f.clientSendId)).toEqual([id]);
    expect(localStorage.getItem('ws2:pending:tab-b')).toBeNull();
  });

  it('still restores the existing root draft and uploaded files', () => {
    localStorage.setItem('ws2:draft:new', JSON.stringify('原来的未发草稿'));
    localStorage.setItem('ws2:draftatt:new', JSON.stringify([{ localId: 'old-file', name: '原文件.txt', upload: { id: 'old-upload' } }]));
    const st = new Store({ tabScope: 'root-tab', newSessionKey: NEW_KEY });
    expect(st.getDraftText(st.newSessionKey)).toBe('原来的未发草稿');
    expect(st.getDraft(st.newSessionKey).attachments[0].name).toBe('原文件.txt');
  });
});

describe('Store run events', () => {
  it('run_started (before the ack) takes over the optimistic bubble by text', async () => {
    const { st, frame } = makeStore({ S1: { items: [{ id: 'h1', role: 'user', ts: '2026-10-20T09:00:00Z', blocks: [{ type: 'text', text: 'old' }] }], before: null } });
    st.openSession('S1');
    await flush();
    const id = st.send('S1', '新问题', [], 'opus');
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R2', seq: 1, event: { kind: 'run_started', ts: '2026-10-20T10:00:00Z', text: '新问题', uploads: [] } });
    expect(st.getState().pending).toHaveLength(0);
    frame({ type: 'send_ack', clientSendId: id, ok: true, sessionId: 'S1', runId: 'R2', queued: false });
    const items = st.getState().views.S1.t.items;
    expect(items.map((i) => i.msg.id)).toEqual(['h1', 'local:start:R2']);
    expect(st.getState().runs.S1.runId).toBe('R2');
  });

  it('user_input replaces the queued optimistic bubble at its position in the run', async () => {
    const { st, frame } = makeStore();
    st.openSession('S1');
    await flush();
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R1', seq: 1, event: { kind: 'run_started', ts: '2026-10-20T10:00:00Z', text: 'first', uploads: [] } });
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R1', seq: 2, event: { kind: 'message', message: { id: 'a1', role: 'assistant', ts: '2026-10-20T10:00:01Z', blocks: [{ type: 'text', text: 'working' }] } } });
    const id = st.send('S1', '补充一句', [], 'opus');
    frame({ type: 'send_ack', clientSendId: id, ok: true, sessionId: 'S1', runId: 'R1', queued: true });
    expect(st.getState().pending[0].state).toBe('waiting');
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R1', seq: 3, event: { kind: 'user_input', ts: '2026-10-20T10:00:02Z', text: '补充一句', uploads: [] } });
    expect(st.getState().pending).toHaveLength(0);
    expect(st.getState().views.S1.t.items.map((i) => i.msg.id)).toEqual(['local:start:R1', 'a1', 'local:input:R1:3']);
  });

  it('replayed events with an already-rendered seq are ignored', async () => {
    const { st, frame } = makeStore();
    st.openSession('S1');
    await flush();
    const ev = { type: 'run_event', sessionId: 'S1', runId: 'R1', seq: 1, event: { kind: 'run_started', ts: '2026-10-20T10:00:00Z', text: 'x', uploads: [] } };
    frame(ev);
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R1', seq: 2, event: { kind: 'status', text: '正在连接你的 Mac' } });
    frame(ev);
    expect(st.getState().views.S1.seq).toEqual({ runId: 'R1', seq: 2 });
    expect(st.getState().runs.S1.status).toBe('正在连接你的 Mac');
  });

  it('hello subscriptions carry the viewed session with its run and last seq', async () => {
    const { st, frame, subs } = makeStore();
    st.openSession('S1');
    await flush();
    frame({ type: 'runs', runs: [{ sessionId: 'S1', runId: 'R1', state: 'running', startedAt: '2026-10-20T10:00:00Z', lastSeq: 0 }] });
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R1', seq: 5, event: { kind: 'status', text: 's' } });
    expect(subs()).toEqual([{ sessionId: 'S1', runId: 'R1', afterSeq: 5 }]);
  });

  it('run_finished with retryText puts the text back into an empty composer and offers 重新发送', async () => {
    const { st, frame } = makeStore();
    st.openSession('S1');
    await flush();
    const id = st.send('S1', '帮我做周报', [], 'opus');
    frame({ type: 'send_ack', clientSendId: id, ok: true, sessionId: 'S1', runId: 'R1', queued: false });
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R1', seq: 1, event: { kind: 'run_started', ts: '2026-10-20T10:00:00Z', text: '帮我做周报', uploads: [] } });
    const rev = st.getDraft('S1').rev;
    frame({
      type: 'run_event',
      sessionId: 'S1',
      runId: 'R1',
      seq: 2,
      event: { kind: 'run_finished', ts: '2026-10-20T10:00:03Z', outcome: 'error', error: { code: 'RUNTIME_BUSY', message: 'busy' }, retryText: '帮我做周报' },
    });
    expect(st.getDraftText('S1')).toBe('帮我做周报');
    expect(st.getDraft('S1').rev).toBe(rev + 1);
    expect(st.getState().views.S1.t.items).toHaveLength(0);
    expect(st.getState().outcomes.S1).toMatchObject({ retryText: '帮我做周报', text: '同时运行的任务已满，稍等一会儿再发。' });
    expect(st.getState().runs.S1).toBeUndefined();
  });

  it('retryText does not overwrite text the user already typed', async () => {
    const { st, frame } = makeStore();
    st.openSession('S1');
    await flush();
    st.saveDraftText('S1', '我正在写别的');
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R1', seq: 1, event: { kind: 'run_started', ts: '2026-10-20T10:00:00Z', text: 'q', uploads: [] } });
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R1', seq: 2, event: { kind: 'run_finished', ts: '2026-10-20T10:00:01Z', outcome: 'error', error: { code: 'DEVICE_OFFLINE', message: '' }, retryText: 'q' } });
    expect(st.getDraftText('S1')).toBe('我正在写别的');
    expect(st.getState().outcomes.S1.retryText).toBe('q');
  });

  it('interrupted run shows the Chinese message with 继续 and refetches the newest page', async () => {
    const { st, frame } = makeStore();
    st.openSession('S1');
    await flush();
    const calls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length;
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R1', seq: 1, event: { kind: 'run_started', ts: '2026-10-20T10:00:00Z', text: 'q', uploads: [] } });
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R1', seq: 2, event: { kind: 'message', message: { id: 'a1', role: 'assistant', ts: '2026-10-20T10:00:01Z', blocks: [{ type: 'text', text: 'x' }] } } });
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R1', seq: 3, event: { kind: 'run_finished', ts: '2026-10-20T10:00:02Z', outcome: 'interrupted', error: { code: 'SERVER_RESTARTED', message: '' } } });
    expect(st.getState().outcomes.S1).toMatchObject({ outcome: 'interrupted', text: '服务重启，这次任务中断了。可以点「继续」接着做。' });
    expect(st.getState().outcomes.S1.retryText).toBeUndefined();
    await flush();
    expect((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(calls);
  });
});

describe('authentication recovery and queued turns', () => {
  it('retains the active and queued attachments after auth failure and only resends on an explicit retry', async () => {
    const { st, sent, frame, setOpen } = makeStore({}, 'auth-tab');
    st.openSession('S1');
    await flush();
    const original = attachment('original');
    const followUp = attachment('follow-up');
    const first = st.send('S1', '生成交付物', [original], 'opus');
    frame({ type: 'send_ack', clientSendId: first, ok: true, sessionId: 'S1', runId: 'R1', queued: false });
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R1', seq: 1, event: { kind: 'run_started', ts: '2026-10-24T10:00:00Z', text: '生成交付物', uploads: [{ name: original.name, kind: 'file' }], clientSendId: first } });
    const queued = st.send('S1', '把结果发给我', [followUp], 'opus');
    frame({ type: 'send_ack', clientSendId: queued, ok: true, sessionId: 'S1', runId: 'R1', queued: true });
    const queuedAgain = st.send('S1', '再补一份说明', [], 'opus');
    frame({ type: 'send_ack', clientSendId: queuedAgain, ok: true, sessionId: 'S1', runId: 'R1', queued: true });

    frame({ type: 'run_event', sessionId: 'S1', runId: 'R1', seq: 2, event: { kind: 'run_finished', ts: '2026-10-24T10:00:01Z', outcome: 'error', error: { code: 'AUTH_EXPIRED', message: 'OAuth token revoked' }, retryText: '生成交付物' } });
    expect(st.getState().runs.S1).toBeUndefined();
    expect(st.getState().expired).toBe(false);
    expect(st.getState().outcomes.S1.text).toBe('这轮对话的登录凭据已失效。请在当前对话继续；若仍失败，请联系管理员。');
    expect(st.getState().outcomes.S1.retryAttachments).toEqual([original]);
    expect(st.getDraftText('S1')).toBe('生成交付物');
    expect(st.getDraft('S1').attachments).toEqual([original]);
    expect(st.getState().pending.map((p) => ({ id: p.clientSendId, state: p.state, newIdOnRetry: p.newIdOnRetry }))).toEqual([
      { id: queued, state: 'failed', newIdOnRetry: true },
      { id: queuedAgain, state: 'failed', newIdOnRetry: true },
    ]);
    expect(st.getState().pending[0].attachments).toEqual([followUp]);
    expect(st.getState().pending[0].error).toContain('没有被处理');

    // A reconnect, elapsed timers, and a late SDK status must never replay these requests.
    setOpen(false);
    setOpen(true);
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R1', seq: 3, event: { kind: 'status', text: 'still running' } });
    await vi.advanceTimersByTimeAsync(20000);
    expect(st.getState().runs.S1).toBeUndefined();
    expect(sends(sent)).toHaveLength(3);
    st.retry(queued);
    const resent = sends(sent).at(-1)!;
    expect(resent.clientSendId).not.toBe(queued);
    expect(resent).toMatchObject({ sessionId: 'S1', text: '把结果发给我', uploads: [followUp.upload!.id] });
    expect(errorText('AUTH_UNAVAILABLE')).toBe('公司的 Claude 登录暂时不可用，请联系管理员。');
  });

  it('matches same-text follow-ups by clientSendId when each starts in a new run', async () => {
    const { st, sent, frame } = makeStore();
    st.openSession('S1');
    await flush();
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R1', seq: 1, event: { kind: 'run_started', ts: '2026-10-24T10:00:00Z', text: 'first', uploads: [] } });
    const first = st.send('S1', '看附件', [attachment('one')], 'opus');
    frame({ type: 'send_ack', clientSendId: first, ok: true, sessionId: 'S1', runId: 'R1', queued: true });
    const second = st.send('S1', '看附件', [attachment('two')], 'opus');
    frame({ type: 'send_ack', clientSendId: second, ok: true, sessionId: 'S1', runId: 'R1', queued: true });
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R1', seq: 2, event: { kind: 'run_finished', ts: '2026-10-24T10:00:01Z', outcome: 'completed' } });
    // A different tab's identical prompt is not one of our queued requests.
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R2', seq: 1, event: { kind: 'run_started', ts: '2026-10-24T10:00:02Z', text: '看附件', uploads: [], clientSendId: 'other-tab' } });
    expect(st.getState().pending).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(8000);
    expect(st.getState().pending.map((p) => p.state)).toEqual(['waiting', 'waiting']);
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R2', seq: 2, event: { kind: 'run_finished', ts: '2026-10-24T10:00:03Z', outcome: 'completed' } });
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R3', seq: 1, event: { kind: 'run_started', ts: '2026-10-24T10:00:04Z', text: '看附件', uploads: [{ name: 'one.txt', kind: 'file' }], clientSendId: first } });
    expect(st.getState().pending.map((p) => p.clientSendId)).toEqual([second]);
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R3', seq: 2, event: { kind: 'run_finished', ts: '2026-10-24T10:00:05Z', outcome: 'completed' } });
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R4', seq: 1, event: { kind: 'run_started', ts: '2026-10-24T10:00:06Z', text: '看附件', uploads: [{ name: 'two.txt', kind: 'file' }], clientSendId: second } });
    expect(st.getState().pending).toHaveLength(0);
    expect(sends(sent)).toHaveLength(2);
  });

  it('preserves a server-acknowledged follow-up across refresh without sending it again', async () => {
    const previous = makeStore({}, 'refresh-tab');
    const file = attachment('saved');
    const id = previous.st.send('S1', '保留这条消息', [file], 'opus');
    previous.frame({ type: 'send_ack', clientSendId: id, ok: true, sessionId: 'S1', runId: 'R1', queued: true });
    const refreshed = makeStore({}, 'refresh-tab');
    (refreshed.st as unknown as { restorePending(): void }).restorePending();
    expect(refreshed.st.getState().pending[0]).toMatchObject({ clientSendId: id, state: 'waiting', attachments: [file] });
    expect(refreshed.subs()).toEqual([{ sessionId: 'S1' }]);
    refreshed.setOpen(false);
    refreshed.setOpen(true);
    refreshed.frame({ type: 'welcome', protocol: 1, serverStartedAt: '2026-10-24T10:00:00Z', runs: [] });
    await vi.advanceTimersByTimeAsync(8000);
    expect(sends(refreshed.sent)).toHaveLength(0);
    expect(refreshed.st.getState().pending[0]).toMatchObject({ clientSendId: id, state: 'failed', attachments: [file], newIdOnRetry: true });
  });

  it('releases remaining follow-ups after a later run fails even though their acks named the first run', async () => {
    const { st, frame } = makeStore();
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R1', seq: 1, event: { kind: 'run_started', ts: '2026-10-24T10:00:00Z', text: 'first', uploads: [] } });
    const second = st.send('S1', 'second', [], 'opus');
    const third = st.send('S1', 'third', [attachment('third')], 'opus');
    for (const id of [second, third]) frame({ type: 'send_ack', clientSendId: id, ok: true, sessionId: 'S1', runId: 'R1', queued: true });
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R1', seq: 2, event: { kind: 'run_finished', ts: '2026-10-24T10:00:01Z', outcome: 'completed' } });
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R2', seq: 1, event: { kind: 'run_started', ts: '2026-10-24T10:00:02Z', text: 'second', uploads: [], clientSendId: second } });
    await vi.advanceTimersByTimeAsync(8000);
    expect(st.getState().pending[0]).toMatchObject({ clientSendId: third, state: 'waiting', runId: 'R1' });
    frame({ type: 'run_event', sessionId: 'S1', runId: 'R2', seq: 2, event: { kind: 'run_finished', ts: '2026-10-24T10:00:03Z', outcome: 'error', error: { code: 'RUN_FAILED', message: 'test failure' } } });
    await vi.advanceTimersByTimeAsync(8000);
    expect(st.getState().pending[0]).toMatchObject({ clientSendId: third, state: 'failed', newIdOnRetry: true, attachments: [attachment('third')] });
  });

  it('replays terminal auth after reconnect without leaving queued messages stuck running', () => {
    const previous = makeStore({}, 'replay-tab');
    const id = previous.st.send('S1', '留待处理', [attachment('replay')], 'opus');
    previous.frame({ type: 'send_ack', clientSendId: id, ok: true, sessionId: 'S1', runId: 'R1', queued: true });
    const refreshed = makeStore({}, 'replay-tab');
    (refreshed.st as unknown as { restorePending(): void }).restorePending();
    refreshed.setOpen(true);
    refreshed.frame({ type: 'welcome', protocol: 1, serverStartedAt: '2026-10-24T10:00:00Z', runs: [] });
    refreshed.frame({ type: 'run_event', sessionId: 'S1', runId: 'R1', seq: 2, event: { kind: 'run_finished', ts: '2026-10-24T10:00:01Z', outcome: 'error', error: { code: 'AUTH_EXPIRED', message: 'revoked' } } });
    expect(refreshed.st.getState().runs.S1).toBeUndefined();
    expect(refreshed.st.getState().pending[0]).toMatchObject({ clientSendId: id, state: 'failed', newIdOnRetry: true });
    expect(refreshed.st.getState().outcomes.S1.text).toContain('这轮对话的登录凭据已失效');
    expect(sends(refreshed.sent)).toHaveLength(0);
  });

  it('reconciles a processed follow-up covered by history and keeps its replayed auth failure terminal', async () => {
    const previous = makeStore({}, 'history-replay-tab');
    const id = previous.st.send('S1', '已进入的追加消息', [], 'opus');
    previous.frame({ type: 'send_ack', clientSendId: id, ok: true, sessionId: 'S1', runId: 'R1', queued: true });
    const refreshed = makeStore({ S1: { items: [{ id: 'history-user', role: 'user', ts: '2026-10-24T10:00:02Z', blocks: [{ type: 'text', text: '已进入的追加消息' }] }], before: null } }, 'history-replay-tab');
    (refreshed.st as unknown as { restorePending(): void }).restorePending();
    refreshed.st.openSession('S1');
    await flush();
    refreshed.frame({ type: 'run_event', sessionId: 'S1', runId: 'R2', seq: 1, event: { kind: 'run_started', ts: '2026-10-24T10:00:01Z', text: '已进入的追加消息', uploads: [], clientSendId: id } });
    expect(refreshed.st.getState().pending).toHaveLength(0);
    refreshed.frame({ type: 'run_event', sessionId: 'S1', runId: 'R2', seq: 2, event: { kind: 'run_finished', ts: '2026-10-24T10:00:03Z', outcome: 'error', error: { code: 'AUTH_EXPIRED', message: 'revoked' } } });
    refreshed.frame({ type: 'run_event', sessionId: 'S1', runId: 'R2', seq: 3, event: { kind: 'status', text: 'late status' } });
    expect(refreshed.st.getState().runs.S1).toBeUndefined();
    expect(refreshed.st.getState().outcomes.S1.text).toContain('这轮对话的登录凭据已失效');
    expect(sends(refreshed.sent)).toHaveLength(0);
  });
});

// 2026-11-15：运行中发的消息直接进正在跑的进程（steer），立刻出现在对话里，送达前带「Claude 下一步会看到」。
describe('Store send while running (steer)', () => {
  const SID = '11111111-1111-4111-8111-111111111111';
  const RUN = 'run-1';
  const started = (frame: (f: unknown) => void, text = 'first') => {
    frame({ type: 'runs', runs: [{ sessionId: SID, runId: RUN, state: 'running', startedAt: new Date().toISOString(), lastSeq: 1 }] });
    frame({ type: 'run_event', sessionId: SID, runId: RUN, seq: 1, event: { kind: 'run_started', ts: new Date().toISOString(), text, uploads: [] } });
  };
  const items = (st: Store) => st.getState().views[SID].t.items;

  it('shows the message at once, tagged queued until Claude takes it, then untagged', async () => {
    const { st, sent, frame } = makeStore();
    st.openSession(SID);
    await flush();
    started(frame);
    const id = st.send(SID, 'also check the logs', [], 'opus', 'high');
    expect(sends(sent).at(-1)).toMatchObject({ clientSendId: id, sessionId: SID, text: 'also check the logs' });
    // The server emits user_input before the ack.
    frame({ type: 'run_event', sessionId: SID, runId: RUN, seq: 2, event: { kind: 'user_input', ts: new Date().toISOString(), text: 'also check the logs', uploads: [], clientSendId: id, uuid: 'u2', pending: true } });
    frame({ type: 'send_ack', clientSendId: id, ok: true, sessionId: SID, runId: RUN, queued: false, steered: true });
    expect(st.getState().pending).toHaveLength(0);           // not a "已排队" card any more
    const bubble = items(st).filter((i) => i.key === `input:${id}`);
    expect(bubble).toHaveLength(1);
    expect(bubble[0].queued).toBe(true);
    frame({ type: 'run_event', sessionId: SID, runId: RUN, seq: 3, event: { kind: 'input_state', uuid: 'u2', clientSendId: id, state: 'delivered' } });
    expect(items(st).find((i) => i.key === `input:${id}`)?.queued).toBeUndefined();
  });

  it('a steered ack that arrives first still makes exactly one bubble', async () => {
    const { st, frame } = makeStore();
    st.openSession(SID);
    await flush();
    started(frame);
    const id = st.send(SID, 'ack first', [], 'opus');
    frame({ type: 'send_ack', clientSendId: id, ok: true, sessionId: SID, runId: RUN, queued: false, steered: true });
    frame({ type: 'run_event', sessionId: SID, runId: RUN, seq: 2, event: { kind: 'user_input', ts: new Date().toISOString(), text: 'ack first', uploads: [], clientSendId: id, uuid: 'u2', pending: true } });
    expect(items(st).filter((i) => i.key === `input:${id}`)).toHaveLength(1);
    expect(items(st).filter((i) => i.msg.blocks.some((b) => b.type === 'text' && b.text === 'ack first'))).toHaveLength(1);
  });

  it('a message Claude never saw (stop) is removed and its text and attachments go back to the composer', async () => {
    const { st, frame } = makeStore();
    st.openSession(SID);
    await flush();
    started(frame);
    const att = attachment('a');
    const id = st.send(SID, 'never mind, do X', [att], 'opus');
    frame({ type: 'run_event', sessionId: SID, runId: RUN, seq: 2, event: { kind: 'user_input', ts: new Date().toISOString(), text: 'never mind, do X', uploads: [{ name: 'a.txt', kind: 'file' }], clientSendId: id, uuid: 'u2', pending: true } });
    st.saveDraftText(SID, '我正在写的');
    frame({ type: 'run_event', sessionId: SID, runId: RUN, seq: 3, event: { kind: 'input_state', uuid: 'u2', clientSendId: id, state: 'cancelled', text: 'never mind, do X', uploads: [{ name: 'a.txt', kind: 'file' }] } });
    expect(items(st).some((i) => i.key === `input:${id}`)).toBe(false);
    expect(st.getDraftText(SID)).toBe('我正在写的\nnever mind, do X');
    expect(st.getDraft(SID).attachments.map((a) => a.upload?.id)).toEqual(['upload-a']);
    expect(st.getState().toast?.text).toContain('放回输入框');
    // A replay of the same event (reconnect) does not add it twice.
    frame({ type: 'run_event', sessionId: SID, runId: RUN, seq: 4, event: { kind: 'input_state', uuid: 'u2', clientSendId: id, state: 'cancelled', text: 'never mind, do X' } });
    expect(st.getDraftText(SID)).toBe('我正在写的\nnever mind, do X');
  });

  it('the opening prompt cancelled before Claude took it also comes back', async () => {
    const { st, frame } = makeStore();
    st.openSession(SID);
    await flush();
    started(frame, 'from the phone');
    expect(items(st).some((i) => i.key === `start:${RUN}`)).toBe(true);
    frame({ type: 'run_event', sessionId: SID, runId: RUN, seq: 2, event: { kind: 'input_state', uuid: 'u1', first: true, state: 'cancelled', text: 'from the phone' } });
    expect(items(st).some((i) => i.key === `start:${RUN}`)).toBe(false);
    expect(st.getDraftText(SID)).toBe('from the phone');
  });
});
