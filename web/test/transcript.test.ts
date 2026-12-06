import { describe, expect, it } from 'vitest';
import {
  addSyntheticUser,
  applyDelta,
  applyLiveMessage,
  applyNewestPage,
  applyOlderPage,
  buildDisplay,
  consumeStream,
  dropRunUserBubbles,
  emptyTranscript,
  type AssistantDisplay,
  type TranscriptState,
} from '../src/lib/transcript';
import type { Message } from '../src/lib/types';

let clock = Date.parse('2026-10-20T10:00:00Z');
const ts = () => new Date((clock += 1000)).toISOString();

const user = (id: string, text: string): Message => ({ id, role: 'user', ts: ts(), blocks: [{ type: 'text', text }] });
const asst = (id: string, text: string, api = 'api1'): Message => ({ id, role: 'assistant', ts: ts(), apiMessageId: api, blocks: [{ type: 'text', text }] });
const toolUse = (id: string, toolId: string, name = 'mcp__employee_mac__read_file'): Message => ({
  id,
  role: 'assistant',
  ts: ts(),
  apiMessageId: 'api1',
  blocks: [{ type: 'tool_use', id: toolId, name, input: { path: 'a.txt' } }],
});
const toolResult = (id: string, toolId: string, isError = false): Message => ({
  id,
  role: 'user',
  ts: ts(),
  blocks: [{ type: 'tool_result', toolUseId: toolId, isError, content: [{ type: 'text', text: 'ok' }] }],
});
const ids = (s: TranscriptState) => s.items.map((i) => i.msg.id);
const page = (items: Message[], before: string | null = null) => ({ items, before });

describe('history paging', () => {
  it('loads the newest page and prepends older pages without duplicates', () => {
    let s = applyNewestPage(emptyTranscript(), page([user('u3', 'c'), asst('a3', 'C')], '2'), new Set());
    expect(s.loaded).toBe(true);
    expect(s.before).toBe('2');
    s = applyOlderPage(s, page([user('u2', 'b'), asst('a2', 'B'), user('u3', 'c')], '0'));
    expect(ids(s)).toEqual(['u2', 'a2', 'u3', 'a3']);
    expect(s.before).toBe('0');
    s = applyOlderPage(s, page([user('u1', 'a')], null));
    expect(ids(s)).toEqual(['u1', 'u2', 'a2', 'u3', 'a3']);
    expect(s.before).toBeNull();
  });
});

describe('live events merged with history', () => {
  it('de-duplicates live messages by Message.id (replay + live)', () => {
    let s = applyNewestPage(emptyTranscript(), page([user('u1', 'hi')]), new Set());
    const m = asst('a1', 'hello');
    s = applyLiveMessage(s, m, 'r1');
    s = applyLiveMessage(s, m, 'r1'); // replayed
    s = applyLiveMessage(s, { ...m, blocks: [{ type: 'text', text: 'hello!' }] }, 'r1'); // same id, newer content
    expect(ids(s)).toEqual(['u1', 'a1']);
    expect((s.items[1].msg.blocks[0] as { text: string }).text).toBe('hello!');
  });

  it('a live message already present in history is updated in place, not appended', () => {
    let s = applyNewestPage(emptyTranscript(), page([user('u1', 'hi'), asst('a1', 'x')]), new Set());
    s = applyLiveMessage(s, asst('a1', 'x'), 'r1');
    expect(ids(s)).toEqual(['u1', 'a1']);
  });

  it('after run_finished the newest page replaces live items (transcript is the source of truth)', () => {
    let s = applyNewestPage(emptyTranscript(), page([user('u0', 'old'), asst('a0', 'old')], '5'), new Set());
    s = addSyntheticUser(s, { key: 'start:r1', runId: 'r1', ts: ts(), text: 'do it' });
    s = applyLiveMessage(s, asst('a1', 'working'), 'r1');
    s = applyLiveMessage(s, toolUse('t1', 'toolu_1'), 'r1');
    s = applyLiveMessage(s, toolResult('tr1', 'toolu_1'), 'r1');
    expect(ids(s)).toEqual(['u0', 'a0', 'local:start:r1', 'a1', 't1', 'tr1']);
    // Run r1 finished: refetch newest page (now contains the prompt line and the run's lines).
    const fresh = page([asst('a0', 'old'), user('u1', 'do it'), asst('a1', 'working'), toolUse('t1', 'toolu_1'), toolResult('tr1', 'toolu_1'), asst('a2', 'done')], '4');
    s = applyNewestPage(s, fresh, new Set());
    expect(ids(s)).toEqual(['u0', 'a0', 'u1', 'a1', 't1', 'tr1', 'a2']);
    expect(s.items.every((i) => !i.runId && !i.synthetic)).toBe(true);
    expect(s.before).toBe('5'); // older cursor kept: we still have u0
  });

  it('keeps live items of a still-active run that the newest page omits', () => {
    let s = applyNewestPage(emptyTranscript(), page([user('u0', 'a')]), new Set());
    s = addSyntheticUser(s, { key: 'start:r2', runId: 'r2', ts: ts(), text: 'go' });
    s = applyLiveMessage(s, asst('a1', 'partial'), 'r2');
    s = applyNewestPage(s, page([user('u0', 'a')]), new Set(['r2']));
    expect(ids(s)).toEqual(['u0', 'local:start:r2', 'a1']);
  });

  it('replaces everything when the newest page does not overlap (gap)', () => {
    let s = applyNewestPage(emptyTranscript(), page([user('u0', 'a'), asst('a0', 'b')], '10'), new Set());
    s = applyNewestPage(s, page([user('u9', 'x'), asst('a9', 'y')], '70'), new Set());
    expect(ids(s)).toEqual(['u9', 'a9']);
    expect(s.before).toBe('70');
  });

  it('live events that arrive before the first page are kept after it', () => {
    let s = emptyTranscript();
    s = addSyntheticUser(s, { key: 'start:r1', runId: 'r1', ts: ts(), text: 'q' });
    s = applyLiveMessage(s, asst('a1', 'x'), 'r1');
    s = applyNewestPage(s, page([user('u0', 'old')]), new Set(['r1']));
    expect(ids(s)).toEqual(['u0', 'local:start:r1', 'a1']);
  });

  it('synthetic prompt bubbles are idempotent and replaced by the real user message of the run', () => {
    let s = applyNewestPage(emptyTranscript(), page([]), new Set());
    s = addSyntheticUser(s, { key: 'start:r1', runId: 'r1', ts: ts(), text: 'hi' });
    s = addSyntheticUser(s, { key: 'start:r1', runId: 'r1', ts: ts(), text: 'hi', local: [{ name: 'a.png', kind: 'image', thumbUrl: 'blob:1' }] });
    expect(ids(s)).toEqual(['local:start:r1']);
    expect(s.items[0].local?.[0].thumbUrl).toBe('blob:1'); // upgraded with our thumbnails
    s = applyLiveMessage(s, asst('a1', 'x'), 'r1');
    s = applyLiveMessage(s, user('real-u1', 'hi'), 'r1');
    expect(ids(s)).toEqual(['real-u1', 'a1']);
  });

  it('retryText: drops the run’s optimistic and live user bubbles', () => {
    let s = applyNewestPage(emptyTranscript(), page([user('u0', 'a'), asst('a0', 'b')]), new Set());
    s = addSyntheticUser(s, { key: 'start:r1', runId: 'r1', ts: ts(), text: 'again' });
    s = addSyntheticUser(s, { key: 'input:r1:4', runId: 'r1', ts: ts(), text: 'more' });
    s = dropRunUserBubbles(s, 'r1');
    expect(ids(s)).toEqual(['u0', 'a0']);
  });
});

describe('display grouping', () => {
  const items = (msgs: Message[]) => msgs.map((msg) => ({ msg }));

  it('groups consecutive assistant messages into one turn across tool_result-only user messages', () => {
    const d = buildDisplay(
      items([
        user('u1', 'read it'),
        asst('a1', 'sure'),
        toolUse('t1', 'toolu_1'),
        toolResult('tr1', 'toolu_1'),
        toolUse('t2', 'toolu_2', 'mcp__employee_mac__run_command'),
        toolResult('tr2', 'toolu_2', true),
        asst('a2', 'done', 'api2'),
        user('u2', 'thanks'),
        asst('a3', 'np', 'api3'),
      ]),
    );
    expect(d.map((x) => x.kind)).toEqual(['user', 'assistant', 'user', 'assistant']);
    const turn = d[1] as AssistantDisplay;
    expect(turn.messages.map((m) => m.id)).toEqual(['a1', 't1', 't2', 'a2']);
    expect(turn.results.map((r) => r?.toolUseId)).toEqual(['toolu_1', 'toolu_2']);
    expect(turn.results[1]?.isError).toBe(true);
  });

  it('tool_use without a result yet has an undefined slot; the result attaches when it arrives', () => {
    let s = applyNewestPage(emptyTranscript(), page([user('u1', 'go')]), new Set());
    s = applyLiveMessage(s, toolUse('t1', 'toolu_9'), 'r');
    let turn = buildDisplay(s.items)[1] as AssistantDisplay;
    expect(turn.results).toEqual([undefined]);
    s = applyLiveMessage(s, toolResult('tr1', 'toolu_9'), 'r');
    turn = buildDisplay(s.items)[1] as AssistantDisplay;
    expect(turn.results[0]?.toolUseId).toBe('toolu_9');
  });

  it('user messages with only tool_results are not bubbles; user images are', () => {
    const d = buildDisplay(
      items([
        toolResult('tr0', 'orphan'),
        { id: 'img', role: 'user', ts: ts(), blocks: [{ type: 'image', ref: 'r1', mediaType: 'image/png' }] },
      ]),
    );
    expect(d.map((x) => x.kind)).toEqual(['user']);
    expect(d[0].key).toBe('u:img');
  });

  it('notices and system messages are centred notices that split turns', () => {
    const d = buildDisplay(
      items([
        asst('a1', 'one'),
        { id: 'sys', role: 'system', ts: ts(), blocks: [{ type: 'notice', text: '上下文已压缩' }] },
        asst('a2', 'two'),
      ]),
    );
    expect(d.map((x) => x.kind)).toEqual(['assistant', 'notice', 'assistant']);
    expect(d[1]).toMatchObject({ kind: 'notice', text: '上下文已压缩' });
  });

  it('group keys are stable while a turn grows (memoisation-friendly)', () => {
    const base = [user('u1', 'x'), asst('a1', 'y')];
    const k1 = buildDisplay(items(base))[1].key;
    const k2 = buildDisplay(items([...base, toolUse('t1', 'tt')]))[1].key;
    expect(k1).toBe(k2);
  });
});

describe('streaming buffer', () => {
  it('appends deltas and is consumed by the complete message', () => {
    let b = applyDelta(undefined, 'm1', 'Hel');
    b = applyDelta(b, 'm1', 'lo');
    expect(b.text).toBe('Hello');
    expect(consumeStream(b, asst('a', 'Hello'))).toBeUndefined();
  });

  it('keeps the part of the next block that already started streaming', () => {
    const b = applyDelta(applyDelta(undefined, 'm1', 'First.'), 'm1', ' Second par');
    expect(consumeStream(b, asst('a', 'First.'))?.text).toBe('Second par');
  });

  it('a new apiMessageId starts a fresh buffer; non-text messages keep it', () => {
    let b = applyDelta(undefined, 'm1', 'abc');
    b = applyDelta(b, 'm2', 'x');
    expect(b).toEqual({ apiMessageId: 'm2', text: 'x' });
    expect(consumeStream(b, toolUse('t', 'tt'))).toBe(b);
  });
});
