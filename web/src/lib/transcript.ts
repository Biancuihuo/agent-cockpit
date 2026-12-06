// Pure transcript logic: merging history pages with live run events
// (de-duplicated by Message.id) and grouping messages for display.

import type { Block, Message, MessagesPage, RunUploadInfo, ToolResultBlock, ToolUseBlock } from './types';

/** Local preview of an attachment the user sent from this tab. */
export type LocalAttachment = { name: string; kind: string; thumbUrl?: string };

export type TItem = {
  msg: Message;
  /** Set for items that arrived through run events (live, not yet confirmed by a history fetch). */
  runId?: string;
  /** A user bubble built from run_started / user_input / an optimistic send; not a transcript line. */
  synthetic?: boolean;
  /** Idempotence key of a synthetic item, e.g. `start:<runId>` or `input:<runId>:<seq>`. */
  key?: string;
  /** Uploads named by run_started / user_input (shown as chips). */
  uploads?: RunUploadInfo[];
  /** Thumbnails of our own attachments for an optimistic bubble. */
  local?: LocalAttachment[];
  /** Arrived through session_append: a transcript line another window wrote (not one of our runs). */
  ext?: boolean;
  /** Sent while Claude was working and not taken into the turn yet (desktop shows "queued"). */
  queued?: boolean;
};

export type TranscriptState = {
  items: TItem[];
  /** Cursor for the next older page; null = start of the session reached. */
  before: string | null;
  /** Newest page has been loaded at least once. */
  loaded: boolean;
};

export function emptyTranscript(): TranscriptState {
  return { items: [], before: null, loaded: false };
}

export function isToolResultOnly(msg: Message): boolean {
  return msg.blocks.length > 0 && msg.blocks.every((b) => b.type === 'tool_result');
}

/** A user message that should render as a bubble (has text or images). */
export function isUserBubble(msg: Message): boolean {
  if (msg.role !== 'user') return false;
  return msg.blocks.some((b) => (b.type === 'text' && b.text.trim() !== '') || b.type === 'image');
}

function indexOfId(items: TItem[], id: string): number {
  for (let i = items.length - 1; i >= 0; i--) if (items[i].msg.id === id) return i;
  return -1;
}

/**
 * Older page (fetched with `before`): prepend the items we do not have yet.
 */
export function applyOlderPage(state: TranscriptState, page: MessagesPage): TranscriptState {
  const have = new Set(state.items.map((i) => i.msg.id));
  const fresh = page.items.filter((m) => !have.has(m.id)).map((msg): TItem => ({ msg }));
  return { ...state, items: [...fresh, ...state.items], before: page.before };
}

/**
 * Newest page (no `before`). The transcript is the source of truth: items that
 * overlap with the page are replaced by the page's version, live items of runs
 * that are no longer active are dropped, and live items of still-active runs
 * (which the server omits from the newest page) are kept after the page.
 * Appended lines (session_append) newer than everything on the page are kept
 * too: they were written after the page was read, or during one of our runs
 * (which the page leaves out).
 */
export function applyNewestPage(
  state: TranscriptState,
  page: MessagesPage,
  activeRunIds: ReadonlySet<string>,
): TranscriptState {
  const pageItems = page.items.map((msg): TItem => ({ msg }));
  const pageIds = new Set(page.items.map((m) => m.id));
  let newest = '';
  for (const m of page.items) if (m.ts > newest) newest = m.ts;
  const keepLive = (i: TItem) =>
    !pageIds.has(i.msg.id) && ((!!i.runId && activeRunIds.has(i.runId)) || (!!i.ext && !!i.msg.ts && i.msg.ts > newest));

  if (!state.loaded || state.items.length === 0 || page.items.length === 0) {
    const tail = state.items.filter(keepLive);
    return { items: [...pageItems, ...tail], before: page.before, loaded: true };
  }
  const idx = state.items.findIndex((i) => i.msg.id === page.items[0].id);
  if (idx < 0) {
    // No overlap: there is a gap between what we had and the newest page.
    const tail = state.items.filter(keepLive);
    return { items: [...pageItems, ...tail], before: page.before, loaded: true };
  }
  const prefix = state.items.slice(0, idx);
  const tail = state.items.slice(idx).filter(keepLive);
  return { items: [...prefix, ...pageItems, ...tail], before: state.before, loaded: true };
}

/**
 * A complete `message` run event. De-duplicates by id; a real user prompt
 * replaces the first synthetic bubble of the same run.
 */
export function applyLiveMessage(state: TranscriptState, msg: Message, runId: string): TranscriptState {
  const items = state.items;
  const idx = indexOfId(items, msg.id);
  if (idx >= 0) {
    const prev = items[idx];
    if (prev.msg === msg) return state;
    const next = items.slice();
    next[idx] = { ...prev, msg };
    // The real prompt may already exist (e.g. replay); drop a synthetic twin of the same run.
    return { ...state, items: isUserBubble(msg) ? dropFirstSynthetic(next, runId, idx) : next };
  }
  if (isUserBubble(msg)) {
    const sIdx = items.findIndex((i) => i.synthetic && i.runId === runId);
    if (sIdx >= 0) {
      const next = items.slice();
      next[sIdx] = { msg, runId, local: items[sIdx].local };
      return { ...state, items: next };
    }
  }
  return { ...state, items: [...items, { msg, runId }] };
}

function bubbleText(msg: Message): string {
  return msg.blocks
    .filter((b) => b.type === 'text')
    .map((b) => (b as { text: string }).text)
    .join('\n')
    .trim();
}

/**
 * session_append: transcript lines another window wrote (VS Code through the
 * session host, a background turn). Skips ids we already have; a prompt that
 * matches one of our optimistic bubbles replaces it (the server normally
 * leaves our own prompts out); everything else goes in time order — at the
 * end unless it is older than the transcript lines already shown last.
 */
export function applyAppended(state: TranscriptState, msgs: Message[]): TranscriptState {
  let items = state.items;
  const have = new Set(items.map((i) => i.msg.id));
  for (const msg of msgs) {
    if (have.has(msg.id)) continue;
    have.add(msg.id);
    if (isUserBubble(msg)) {
      const text = bubbleText(msg);
      const sIdx = items.findIndex((i) => {
        if (!i.synthetic) return false;
        const own = bubbleText(i.msg);
        return own !== '' && text.startsWith(own);
      });
      if (sIdx >= 0) {
        const s = items[sIdx];
        items = items.slice();
        items[sIdx] = { msg, runId: s.runId, local: s.local, ext: true };
        continue;
      }
    }
    let at = items.length;
    while (at > 0 && !items[at - 1].synthetic && msg.ts && items[at - 1].msg.ts > msg.ts) at--;
    items = [...items.slice(0, at), { msg, ext: true }, ...items.slice(at)];
  }
  return items === state.items ? state : { ...state, items };
}

function dropFirstSynthetic(items: TItem[], runId: string, realIdx: number): TItem[] {
  const sIdx = items.findIndex((i, n) => n !== realIdx && i.synthetic && i.runId === runId);
  if (sIdx < 0) return items;
  return items.filter((_, n) => n !== sIdx);
}

export type SyntheticInput = {
  key: string;
  runId: string;
  ts: string;
  text: string;
  uploads?: RunUploadInfo[];
  local?: LocalAttachment[];
  queued?: boolean;
};

/** Add a synthetic user bubble (idempotent by key). */
export function addSyntheticUser(state: TranscriptState, input: SyntheticInput): TranscriptState {
  const existing = state.items.findIndex((i) => i.key === input.key);
  if (existing >= 0) {
    // Upgrade with our local thumbnails if we have them now.
    if (input.local && !state.items[existing].local) {
      const next = state.items.slice();
      next[existing] = { ...next[existing], local: input.local };
      return { ...state, items: next };
    }
    return state;
  }
  const msg: Message = {
    id: `local:${input.key}`,
    role: 'user',
    ts: input.ts,
    blocks: input.text ? [{ type: 'text', text: input.text }] : [],
  };
  const item: TItem = {
    msg,
    runId: input.runId,
    synthetic: true,
    key: input.key,
    uploads: input.uploads,
    local: input.local,
    ...(input.queued ? { queued: true } : {}),
  };
  return { ...state, items: [...state.items, item] };
}

/** Claude took a message sent while running into the turn: drop its "queued" tag. */
export function markDelivered(state: TranscriptState, key: string): TranscriptState {
  const idx = state.items.findIndex((i) => i.key === key);
  if (idx < 0 || !state.items[idx].queued) return state;
  const next = state.items.slice();
  const { queued: _q, ...rest } = next[idx];
  next[idx] = rest;
  return { ...state, items: next };
}

/** A synthetic bubble whose message never reached Claude (it goes back to the composer). */
export function removeSynthetic(state: TranscriptState, key: string): TranscriptState {
  const items = state.items.filter((i) => i.key !== key);
  return items.length === state.items.length ? state : { ...state, items };
}

/** run_finished with retryText: the prompt never reached Claude; drop the run's user bubbles. */
export function dropRunUserBubbles(state: TranscriptState, runId: string): TranscriptState {
  const items = state.items.filter((i) => !(i.runId === runId && (i.synthetic || isUserBubble(i.msg))));
  return items.length === state.items.length ? state : { ...state, items };
}

/** True when some items came from run events and are not confirmed by history yet. */
export function hasLiveItems(state: TranscriptState): boolean {
  return state.items.some((i) => !!i.runId);
}

// ------------------------------------------------------------------ display

export type UserDisplay = { kind: 'user'; key: string; item: TItem };
export type AssistantDisplay = {
  kind: 'assistant';
  key: string;
  messages: Message[];
  /** tool_result for each tool_use of the group, in order of appearance (undefined = no result yet). */
  results: (ToolResultBlock | undefined)[];
};
export type NoticeDisplay = { kind: 'notice'; key: string; text: string };
export type DisplayItem = UserDisplay | AssistantDisplay | NoticeDisplay;

function hasBlocks(msg: Message, pred: (b: Block) => boolean): boolean {
  return msg.blocks.some(pred);
}

/**
 * Group transcript items for rendering:
 * - consecutive assistant messages form one turn; user messages that only carry
 *   tool_results do not break the turn and are not shown as bubbles;
 * - tool_result blocks are attached to their tool_use (matched by id anywhere);
 * - notice blocks and system messages become centred notices.
 */
export function buildDisplay(items: TItem[]): DisplayItem[] {
  const resultById = new Map<string, ToolResultBlock>();
  for (const it of items) {
    if (it.msg.role !== 'user') continue;
    for (const b of it.msg.blocks) if (b.type === 'tool_result') resultById.set(b.toolUseId, b);
  }

  const out: DisplayItem[] = [];
  let group: AssistantDisplay | null = null;
  const closeGroup = () => {
    group = null;
  };
  const pushToGroup = (m: Message) => {
    if (!group) {
      group = { kind: 'assistant', key: `a:${m.id}`, messages: [], results: [] };
      out.push(group);
    }
    group.messages.push(m);
    for (const b of m.blocks) {
      if (b.type === 'tool_use') group.results.push(resultById.get((b as ToolUseBlock).id));
    }
  };

  for (const it of items) {
    const m = it.msg;
    if (m.role === 'user') {
      const notices = m.blocks.filter((b) => b.type === 'notice');
      if (isUserBubble(m)) {
        closeGroup();
        out.push({ kind: 'user', key: `u:${m.id}`, item: it });
      } else if (it.synthetic && m.blocks.length === 0 && (it.uploads?.length || it.local?.length)) {
        closeGroup();
        out.push({ kind: 'user', key: `u:${m.id}`, item: it });
      }
      notices.forEach((b, n) => {
        closeGroup();
        out.push({ kind: 'notice', key: `n:${m.id}:${n}`, text: (b as { text: string }).text });
      });
      continue; // tool_result-only messages: attached to their tool_use, no bubble
    }
    if (m.role === 'system') {
      m.blocks.forEach((b, n) => {
        if ((b.type === 'notice' || b.type === 'text') && b.text.trim()) {
          closeGroup();
          out.push({ kind: 'notice', key: `n:${m.id}:${n}`, text: b.text });
        }
      });
      continue;
    }
    // assistant
    if (!hasBlocks(m, (b) => b.type === 'notice')) {
      pushToGroup(m);
      continue;
    }
    // Mixed message: split around notice blocks (rare; copies lose identity, which is fine).
    let chunk: Block[] = [];
    let part = 0;
    const flush = () => {
      if (chunk.length) pushToGroup({ ...m, id: part === 0 ? m.id : `${m.id}#${part}`, blocks: chunk });
      chunk = [];
      part++;
    };
    m.blocks.forEach((b, n) => {
      if (b.type === 'notice') {
        flush();
        closeGroup();
        out.push({ kind: 'notice', key: `n:${m.id}:${n}`, text: b.text });
      } else chunk.push(b);
    });
    flush();
  }
  return out;
}

/** Shallow equality used to memoise display groups. */
export function sameArray<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ------------------------------------------------------------------ streaming

export type StreamBuffer = { apiMessageId: string | null; text: string };

/** Append a delta to the temporary streaming bubble. */
export function applyDelta(buf: StreamBuffer | undefined, apiMessageId: string | null, text: string): StreamBuffer {
  if (!buf || (apiMessageId && buf.apiMessageId && buf.apiMessageId !== apiMessageId)) {
    return { apiMessageId, text };
  }
  return { apiMessageId: buf.apiMessageId ?? apiMessageId, text: buf.text + text };
}

/**
 * A complete assistant message arrived: remove the text it covers from the
 * streaming buffer (keeps the part of a following block that already started).
 */
export function consumeStream(buf: StreamBuffer | undefined, msg: Message): StreamBuffer | undefined {
  if (!buf || msg.role !== 'assistant') return buf;
  const text = msg.blocks
    .filter((b) => b.type === 'text')
    .map((b) => (b as { text: string }).text)
    .join('');
  if (!text) return buf;
  if (buf.text.startsWith(text)) {
    const rest = buf.text.slice(text.length);
    return rest.trim() ? { apiMessageId: buf.apiMessageId, text: rest.replace(/^\s+/, '') } : undefined;
  }
  return undefined;
}
