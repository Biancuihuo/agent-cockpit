// Transcript reader: indexes Claude Code JSONL files incrementally and reads
// only the requested page. Memory stays bounded by one line + one page, no
// matter how large a transcript grows (images are never sent inline).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const MAX_LINE_BYTES = 24 * 1024 * 1024;   // larger lines are listed as "too large"
const CHUNK = 4 * 1024 * 1024;
const TEXT_LIMIT = 20000;
const INPUT_LIMIT = 20000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// 3 (2026-11-15): messages typed while Claude was working are indexed too
// (`attachment` lines of type queued_command), so old indexes are rebuilt.
const INDEX_VERSION = 3;

export function isSessionId(value) { return typeof value === 'string' && UUID.test(value); }

function truncateText(text, limit = TEXT_LIMIT) {
  if (typeof text !== 'string') return { text: '', truncated: false };
  if (text.length <= limit) return { text, truncated: false };
  return { text: text.slice(0, limit) + `\n…（已截断，共 ${text.length} 字）`, truncated: true };
}

const INTERRUPT = /^\[Request interrupted by user/;
const SYSTEM_PROMPT = /^<(task-notification|system-reminder|command-name|command-message|local-command-stdout|local-command-caveat|bash-input|bash-stdout|bash-stderr)\b/;

// A message the user typed while Claude was working: the CLI queues it and,
// when it folds it into the running turn, writes an `attachment` line of type
// queued_command instead of a user line. Background-task notifications use the
// same attachment type; they are not something the user wrote.
function queuedPrompt(obj) {
  const att = obj?.attachment;
  if (obj?.type !== 'attachment' || !att || att.type !== 'queued_command') return null;
  if (att.commandMode && att.commandMode !== 'prompt') return null;
  if (att.origin && typeof att.origin === 'object' && att.origin.kind && att.origin.kind !== 'human') return null;
  const prompt = att.prompt;
  const first = typeof prompt === 'string' ? prompt : Array.isArray(prompt) ? prompt.find(p => p?.type === 'text')?.text : null;
  if (typeof first === 'string' && SYSTEM_PROMPT.test(first.trim())) return null;
  if (typeof prompt === 'string') return prompt.trim() ? prompt : null;
  return Array.isArray(prompt) && prompt.length ? prompt : null;
}

// Decide whether a parsed transcript line is shown, without building blocks.
export function displayable(obj) {
  if (!obj || typeof obj !== 'object' || obj.isSidechain) return false;
  if (obj.type === 'attachment') return !obj.isMeta && queuedPrompt(obj) !== null;
  if (obj.type === 'system') return obj.subtype === 'compact_boundary';
  if (obj.type !== 'user' && obj.type !== 'assistant') return false;
  if (obj.isMeta || obj.isCompactSummary || obj.isVisibleInTranscriptOnly) return false;
  const content = obj.message?.content;
  if (typeof content === 'string') return content.trim().length > 0;
  return Array.isArray(content) && content.length > 0;
}

function userText(text) {
  if (typeof text !== 'string') return null;
  const value = text.trim();
  if (!value) return null;
  if (INTERRUPT.test(value)) return { type: 'notice', text: '已中断' };
  if (value.startsWith('<system-reminder>')) return null;
  if (/^<(command-name|command-message|local-command-stdout|local-command-caveat)>/.test(value)) return null;
  return { type: 'text', text: truncateText(text, 100000).text };
}

// imageRef(path) builds an opaque ref for an image block at a nested path.
export function normalizeEntry(obj, imageRef) {
  const base = { id: obj.uuid || '', ts: obj.timestamp || '' };
  if (obj.type === 'system') {
    return { ...base, role: 'system', blocks: [{ type: 'notice', text: '上下文已压缩（之前的对话由 Claude 自动总结）' }] };
  }
  const queued = obj.type === 'attachment' ? queuedPrompt(obj) : null;
  if (obj.type === 'attachment' && queued === null) return null;
  const message = obj.message || {};
  const content = queued ?? message.content;
  const blocks = [];
  if (obj.type === 'user' || queued !== null) {
    if (typeof content === 'string') {
      const block = userText(content);
      if (block) blocks.push(block);
    } else if (Array.isArray(content)) {
      content.forEach((part, i) => {
        if (!part || typeof part !== 'object') return;
        if (part.type === 'text') { const block = userText(part.text); if (block) blocks.push(block); }
        else if (part.type === 'image') blocks.push({ type: 'image', ref: imageRef(String(i)), mediaType: part.source?.media_type || 'image/png' });
        else if (part.type === 'tool_result') {
          const items = [];
          const raw = part.content;
          if (typeof raw === 'string') { const t = truncateText(raw); items.push({ type: 'text', text: t.text, ...(t.truncated ? { truncated: true } : {}) }); }
          else if (Array.isArray(raw)) raw.forEach((item, j) => {
            if (item?.type === 'text') { const t = truncateText(item.text); items.push({ type: 'text', text: t.text, ...(t.truncated ? { truncated: true } : {}) }); }
            else if (item?.type === 'image') items.push({ type: 'image', ref: imageRef(i + '-' + j), mediaType: item.source?.media_type || 'image/png' });
          });
          blocks.push({ type: 'tool_result', toolUseId: part.tool_use_id || '', isError: part.is_error === true, content: items });
        }
      });
    }
    if (!blocks.length) return null;
    return { ...base, role: 'user', blocks };
  }
  if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) blocks.push({ type: 'text', text: part.text });
      else if (part.type === 'thinking' && typeof part.thinking === 'string' && part.thinking.trim()) blocks.push({ type: 'thinking', text: truncateText(part.thinking).text });
      else if (part.type === 'tool_use') {
        let input = part.input ?? {};
        let inputTruncated = false;
        const serialized = JSON.stringify(input);
        if (serialized && serialized.length > INPUT_LIMIT) { input = serialized.slice(0, INPUT_LIMIT) + '…'; inputTruncated = true; }
        blocks.push({ type: 'tool_use', id: part.id || '', name: part.name || '', input, ...(inputTruncated ? { inputTruncated } : {}) });
      }
    }
  } else if (typeof content === 'string' && content.trim()) blocks.push({ type: 'text', text: content });
  if (!blocks.length) return null;
  return { ...base, role: 'assistant', apiMessageId: message.id || undefined, blocks };
}

// One complete transcript line (starting at byte `offset`) as the history page
// shows it; the live follow (live.mjs) uses the same function so both paths
// produce identical messages and image refs. `bytes === null` marks a line too
// large to load. Returns null for lines that are not shown.
export function lineMessage(sessionId, offset, length, bytes) {
  if (bytes === null) {
    return { id: 'oversize-' + offset, role: 'system', ts: '', blocks: [{ type: 'notice', text: `这条记录太大（${Math.round(length / 1048576)} MB），未加载` }] };
  }
  let obj;
  try { obj = JSON.parse(bytes.toString('utf8')); } catch { return null; }
  if (!displayable(obj)) return null;
  const message = normalizeEntry(obj, blockPath => `t.${sessionId}.${offset}.${blockPath}`);
  if (message && !message.id) message.id = 'line-' + offset;
  return message;
}

// Find the image block for a nested path ("3" or "2-1") inside a parsed line.
export function imageAt(obj, blockPath) {
  const content = obj?.type === 'attachment' ? obj.attachment?.prompt : obj?.message?.content;
  if (!Array.isArray(content)) return null;
  const [i, j] = String(blockPath).split('-').map(Number);
  let part = content[i];
  if (j !== undefined && !Number.isNaN(j)) part = Array.isArray(part?.content) ? part.content[j] : null;
  if (part?.type !== 'image' || part.source?.type !== 'base64' || typeof part.source.data !== 'string') return null;
  return { mediaType: part.source.media_type || 'image/png', data: Buffer.from(part.source.data, 'base64') };
}

function firstPromptOf(obj) {
  if (obj?.type !== 'user' || obj.isSidechain || obj.isMeta) return null;
  const content = obj.message?.content;
  let text = typeof content === 'string' ? content : Array.isArray(content) ? content.find(p => p?.type === 'text')?.text : null;
  if (typeof text !== 'string') return null;
  text = text.trim();
  if (!text || text.startsWith('<') || INTERRUPT.test(text)) return null;
  return text.replace(/\s+/g, ' ').slice(0, 80);
}

// Iterate complete lines of a file region without holding more than one line.
async function scanLines(file, start, onLine) {
  const handle = await fsp.open(file, 'r');
  try {
    const { size } = await handle.stat();
    let position = start;
    let pending = [];
    let pendingBytes = 0;
    let lineStart = start;
    let oversize = false;
    const buffer = Buffer.allocUnsafe(CHUNK);
    let lastComplete = start;
    while (position < size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(CHUNK, size - position), position);
      if (!bytesRead) break;
      let cursor = 0;
      while (cursor < bytesRead) {
        const newline = buffer.indexOf(10, cursor);
        const end = newline === -1 || newline >= bytesRead ? bytesRead : newline;
        const piece = buffer.subarray(cursor, end);
        if (!oversize) {
          if (pendingBytes + piece.length > MAX_LINE_BYTES) { oversize = true; pending = []; pendingBytes = 0; }
          else { pending.push(Buffer.from(piece)); pendingBytes += piece.length; }
        }
        if (end === bytesRead && (newline === -1 || newline >= bytesRead)) { cursor = bytesRead; break; }
        const lineLength = position + end - lineStart;
        await onLine(lineStart, lineLength, oversize ? null : Buffer.concat(pending, pendingBytes));
        pending = []; pendingBytes = 0; oversize = false;
        cursor = end + 1;
        lineStart = position + cursor;
        lastComplete = lineStart;
      }
      position += bytesRead;
    }
    return { scannedTo: lastComplete, size };
  } finally { await handle.close(); }
}

export class History {
  constructor({ projectsDir, stateDir }) {
    this.projectsDir = projectsDir;
    this.indexDir = path.join(stateDir, 'index');
    fs.mkdirSync(this.indexDir, { recursive: true, mode: 0o700 });
    this.indexes = new Map();     // sessionId -> index
    this.building = new Map();    // sessionId -> promise
    this.heads = new Map();       // sessionId -> { size, firstPrompt }
  }

  file(sessionId) { return path.join(this.projectsDir, sessionId + '.jsonl'); }

  async list() {
    let names = [];
    try { names = await fsp.readdir(this.projectsDir); } catch { return []; }
    const out = [];
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const id = name.slice(0, -6);
      if (!isSessionId(id)) continue;
      try {
        const info = await fsp.stat(path.join(this.projectsDir, name));
        if (!info.isFile()) continue;
        out.push({ id, sizeBytes: info.size, mtime: info.mtime, birthtime: info.birthtime });
      } catch {}
    }
    return out;
  }

  // First user prompt, read from the head of the file only.
  async firstPrompt(sessionId) {
    const cached = this.heads.get(sessionId);
    if (cached?.firstPrompt) return cached.firstPrompt;
    const index = this.indexes.get(sessionId);
    if (index?.firstPrompt) return index.firstPrompt;
    let found = null;
    const handle = await fsp.open(this.file(sessionId), 'r').catch(() => null);
    if (!handle) return null;
    try {
      for (const limit of [256 * 1024, 2 * 1024 * 1024]) {
        const buffer = Buffer.allocUnsafe(limit);
        const { bytesRead } = await handle.read(buffer, 0, limit, 0);
        const text = buffer.subarray(0, bytesRead).toString('utf8');
        for (const line of text.split('\n')) {
          if (!line.includes('"type":"user"')) continue;
          try { found = firstPromptOf(JSON.parse(line)); } catch { continue; }
          if (found) break;
        }
        if (found || bytesRead < limit) break;
      }
    } finally { await handle.close(); }
    this.heads.set(sessionId, { firstPrompt: found });
    return found;
  }

  indexFile(sessionId) { return path.join(this.indexDir, sessionId + '.json'); }

  loadPersisted(sessionId) {
    try {
      const value = JSON.parse(fs.readFileSync(this.indexFile(sessionId), 'utf8'));
      if (value.version !== INDEX_VERSION || !Array.isArray(value.entries)) return null;
      return value;
    } catch { return null; }
  }

  persist(sessionId, index) {
    const target = this.indexFile(sessionId);
    const temporary = target + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(index), { mode: 0o600 });
    fs.renameSync(temporary, target);
  }

  // Bring the index up to date with appended bytes. Coalesces concurrent calls.
  async ensureIndex(sessionId) {
    if (!isSessionId(sessionId)) throw Object.assign(new Error('对话不存在'), { status: 404, code: 'NOT_FOUND' });
    const running = this.building.get(sessionId);
    if (running) return running;
    const task = this.#update(sessionId).finally(() => this.building.delete(sessionId));
    this.building.set(sessionId, task);
    return task;
  }

  async #update(sessionId) {
    const file = this.file(sessionId);
    let info;
    try { info = await fsp.stat(file); } catch { throw Object.assign(new Error('对话不存在'), { status: 404, code: 'NOT_FOUND' }); }
    let index = this.indexes.get(sessionId) || this.loadPersisted(sessionId);
    if (!index || index.ino !== info.ino || info.size < index.scannedTo) {
      index = { version: INDEX_VERSION, ino: info.ino, scannedTo: 0, entries: [], firstPrompt: null };
    }
    if (info.size > index.scannedTo) {
      const before = index.entries.length;
      const result = await scanLines(file, index.scannedTo, async (offset, length, bytes) => {
        if (bytes === null) { index.entries.push([offset, length, 1]); return; }
        if (!bytes.length) return;
        let obj;
        try { obj = JSON.parse(bytes.toString('utf8')); } catch { return; }
        if (!index.firstPrompt) index.firstPrompt = firstPromptOf(obj);
        if (displayable(obj)) index.entries.push([offset, length, 0]);
      });
      index.scannedTo = result.scannedTo;
      if (index.entries.length !== before || !this.indexes.has(sessionId)) {
        try { this.persist(sessionId, index); } catch {}
      }
    }
    this.indexes.set(sessionId, index);
    if (this.indexes.size > 24) this.indexes.delete(this.indexes.keys().next().value);
    return index;
  }

  async readLine(sessionId, offset, length) {
    const handle = await fsp.open(this.file(sessionId), 'r');
    try {
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      return JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
    } finally { await handle.close(); }
  }

  // Newest page when `before` is absent; cursor is an entry position.
  async page(sessionId, { limit = 60, before } = {}) {
    const index = await this.ensureIndex(sessionId);
    const total = index.entries.length;
    let end = total;
    if (before !== undefined && before !== null && before !== '') {
      const value = Number(before);
      if (!Number.isInteger(value) || value < 0 || value > total) throw Object.assign(new Error('分页参数无效'), { status: 400, code: 'INVALID_REQUEST' });
      end = value;
    }
    const count = Math.max(1, Math.min(200, Number(limit) || 60));
    const start = Math.max(0, end - count);
    const items = [];
    const handle = await fsp.open(this.file(sessionId), 'r');
    try {
      for (let position = start; position < end; position++) {
        const [offset, length, flag] = index.entries[position];
        if (flag === 1) { items.push(lineMessage(sessionId, offset, length, null)); continue; }
        const buffer = Buffer.allocUnsafe(length);
        const { bytesRead } = await handle.read(buffer, 0, length, offset);
        const message = lineMessage(sessionId, offset, length, buffer.subarray(0, bytesRead));
        if (message) items.push(message);
      }
    } finally { await handle.close(); }
    return { items, before: start > 0 ? String(start) : null };
  }

  async image(sessionId, offset, blockPath) {
    const index = await this.ensureIndex(sessionId);
    const entry = index.entries.find(item => item[0] === offset);
    if (!entry || entry[2] === 1) return null;
    const obj = await this.readLine(sessionId, entry[0], entry[1]);
    return imageAt(obj, blockPath);
  }
}
