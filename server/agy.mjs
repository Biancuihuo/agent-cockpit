// Antigravity (反重力, Google's agent: Gemini models) inside cc — 2026-11-21.
//
// Antigravity runs only on the owner's Mac. cc drives the hub the VS Code
// Antigravity panel itself uses (`agy --hub`), through the Mac's
// agy-cc-bridge (bridges/agy-bridge, 127.0.0.1:3091) and a dedicated
// reverse SSH tunnel that makes it reachable here as V2_AGY_URL (default
// http://127.0.0.1:18681). Every request carries the bridge token (read from
// V2_AGY_TOKEN_FILE) and no Origin header. One writer per conversation: the
// same process the VS Code panel talks to, so a chat continued on the phone
// shows up in the panel live and nothing is overwritten.
//
// To RunManager, Antigravity is one more engine (like DSH): AgyEngine.createQuery
// returns an object that speaks the Claude Agent SDK's message stream
// (system/init, stream_event text deltas, assistant and user(tool_result)
// messages, result, command_lifecycle), translated from the bridge's follow
// stream: transcript steps (the hub writes one line per finished step), run
// status, partial replies and which step carries our clientMessageId. History
// pages and turns driven from VS Code use the same step converter, so ids and
// shapes match everywhere.
//
// cc ids are `agy-<uuid>` (Antigravity's own ids are plain UUIDs, the same
// shape as Claude's); model values are `agy:<family>` (gemini-4-neon, …) with
// the family's thinking levels as efforts.
import http from 'node:http';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { normalizeEntry } from './history.mjs';

export const AGY_PREFIX = 'agy:';
const AGY_ID = /^agy-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AGY_BRAIN_PATH = /^\/Users\/[^/\0]+\/\.gemini\/antigravity\/brain\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/.+$/;
export const isAgyId = id => typeof id === 'string' && AGY_ID.test(id);
export const isAgyModel = value => typeof value === 'string' && value.startsWith(AGY_PREFIX);
export const isAgyBrainPath = value => typeof value === 'string' && !value.includes('\0') && !value.includes('\\') && !value.split('/').includes('..') && AGY_BRAIN_PATH.test(value);
export const newAgyId = () => 'agy-' + randomUUID();
export const agyUuid = id => id.slice(4);

const RPC_TIMEOUT_MS = 25000;
const PING_TIMEOUT_MS = 8000;
const STREAM_IDLE_MS = 45000;          // the bridge pings every 15 s
const LIST_TTL_MS = 4000;
const STATUS_ONLINE_TTL_MS = 10000;
const STATUS_OFFLINE_TTL_MS = 3000;
const HUB_LINGER_MS = 30000;
const DOWN_FAIL_MS = 90000;            // an active run with the bridge unreachable this long ends with AGY_OFFLINE
const IDLE_SETTLE_MS = 1500;           // the hub flips idle → running when background work resumes the turn
const START_TIMEOUT_MS = 90000;        // a prompt the hub never starts working on
const READONLY_RPC = new Set(['list', 'models', 'page']);
const RETRYABLE_SOCKET_ERR = /ECONNRESET|EPIPE|ERR_SOCKET_CLOSED|socket hang up/i;

export const AGY_ERROR_TEXT = {
  AGY_OFFLINE: '电脑上的反重力连不上（Mac 离线、桥没在运行，或隧道断了）。稍后再发。',
  AGY_AUTH: '反重力的桥拒绝了连接（令牌不对），需要重新配置。',
  AGY_HUB_DOWN: '电脑上的反重力没在运行（VS Code 里的反重力和桌面版都没开）。打开 VS Code 再发。',
  AGY_STALLED: '反重力一直没开始处理这条消息（电脑上的反重力可能卡住了）。可以再发一次。',
};

export class AgyError extends Error {
  constructor(code, message, details) {
    super(message || AGY_ERROR_TEXT[code] || code);
    this.code = code;
    this.details = details;
  }
}

// --------------------------------------------------------------- HTTP client

export class AgyClient {
  constructor({ url = 'http://127.0.0.1:18681', tokenFile, logger = console } = {}) {
    const parsed = new URL(url);
    this.host = parsed.hostname;
    this.port = Number(parsed.port || 80);
    this.tokenFile = tokenFile;
    this.logger = logger;
    this.agent = new http.Agent({ keepAlive: true, maxSockets: 8, keepAliveMsecs: 15000 });
    this.cachedToken = null;
  }

  token() {
    if (this.cachedToken) return this.cachedToken;
    const value = fs.readFileSync(this.tokenFile, 'utf8').trim();
    if (!/^[0-9a-f]{64}$/.test(value)) throw new AgyError('AGY_AUTH');
    this.cachedToken = value;
    return value;
  }

  headers(extra = {}) { return { 'x-cc-bridge-token': this.token(), host: '127.0.0.1', ...extra }; }

  // Raw request; `binary` returns the body as a Buffer (images).
  // `retry`: retries once on a fresh socket if a pooled keep-alive socket was closed mid-flight.
  request(path, { method = 'GET', body = null, timeoutMs = RPC_TIMEOUT_MS, binary = false, retry = false, fresh = false } = {}) {
    return new Promise((resolve, reject) => {
      let headers;
      try { headers = this.headers(body ? { 'content-type': 'application/json' } : {}); } catch (error) { reject(error); return; }
      const data = body ? Buffer.from(JSON.stringify(body)) : null;
      if (data) headers['content-length'] = data.length;
      let responded = false;
      const req = http.request({ host: this.host, port: this.port, path, method, headers, agent: fresh ? false : this.agent }, res => {
        responded = true;
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          clearTimeout(timer);
          const buffer = Buffer.concat(chunks);
          if (binary && res.statusCode === 200) { resolve({ status: 200, data: buffer, type: res.headers['content-type'] || 'application/octet-stream' }); return; }
          let json = null;
          try { json = buffer.length ? JSON.parse(buffer.toString('utf8')) : null; } catch {
            if (res.statusCode === 403) { this.cachedToken = null; reject(new AgyError('AGY_AUTH')); return; }
            reject(new AgyError('AGY_OFFLINE', '反重力的桥返回的内容看不懂')); return;
          }
          if (res.statusCode === 403 && (!json?.error?.code || json.error.code === 'FORBIDDEN')) { this.cachedToken = null; reject(new AgyError('AGY_AUTH')); return; }
          resolve({ status: res.statusCode, json });
        });
        res.on('error', error => { clearTimeout(timer); reject(offline(error)); });
      });
      const timer = setTimeout(() => req.destroy(new AgyError('AGY_OFFLINE', '反重力的桥没有响应（超时）')), timeoutMs);
      req.on('error', error => {
        clearTimeout(timer);
        if (retry && !fresh && !responded && !(error instanceof AgyError) && RETRYABLE_SOCKET_ERR.test(String(error?.code || error?.message || ''))) {
          this.request(path, { method, body, timeoutMs, binary, retry: false, fresh: true }).then(resolve, reject);
          return;
        }
        reject(offline(error));
      });
      if (data) req.write(data);
      req.end();
    });
  }

  async rpc(method, params = {}, { timeoutMs = RPC_TIMEOUT_MS } = {}) {
    const { json } = await this.request('/agy/rpc', { method: 'POST', body: { method, params }, timeoutMs, retry: READONLY_RPC.has(method) });
    if (json?.error) throw bridgeError(json.error);
    return json?.result ?? null;
  }

  async ping() {
    const { json } = await this.request('/agy/ping', { timeoutMs: PING_TIMEOUT_MS, retry: true });
    return {
      ok: json?.ok === true, version: json?.version, hub: json?.hub || null,
      summaryVersion: Number.isInteger(json?.summaryVersion) ? json.summaryVersion : null,
    };
  }

  async media(uuid, step, n) {
    const res = await this.request(`/agy/media?id=${encodeURIComponent(uuid)}&step=${Number(step)}&n=${Number(n)}`, { binary: true, timeoutMs: 20000, retry: true });
    if (res.status !== 200) return null;
    return { mediaType: res.type, data: res.data };
  }

  async file(filePath) {
    const res = await this.request(`/agy/file?path=${encodeURIComponent(filePath)}`, { binary: true, timeoutMs: 20000, retry: true });
    if (res.status === 200) return { path: filePath, data: res.data };
    const code = res.json?.error?.code || (res.status === 404 ? 'NOT_FOUND' : 'AGY_FILE_ERROR');
    const message = res.json?.error?.message || (res.status === 404 ? '文件不存在' : '读取反重力文件失败');
    throw Object.assign(new Error(message), { status: res.status || 502, code });
  }

  // GET an NDJSON stream. onLine(obj) per line; onClose(error|null) once.
  stream(path, { onLine, onClose, idleMs = STREAM_IDLE_MS }) {
    let closed = false;
    let watchdog = null;
    let req = null;
    const finish = error => {
      if (closed) return;
      closed = true;
      clearTimeout(watchdog);
      try { req?.destroy(); } catch {}
      onClose(error || null);
    };
    const arm = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => finish(new AgyError('AGY_OFFLINE', '反重力的桥没有心跳')), idleMs);
      watchdog.unref?.();
    };
    let headers;
    try { headers = this.headers(); } catch (error) { queueMicrotask(() => finish(error)); return { close() {} }; }
    req = http.request({ host: this.host, port: this.port, path, method: 'GET', headers, agent: false }, res => {
      if (res.statusCode === 403) { this.cachedToken = null; finish(new AgyError('AGY_AUTH')); return; }
      if (res.statusCode !== 200) { finish(new AgyError('AGY_OFFLINE', '反重力的桥返回 ' + res.statusCode)); return; }
      arm();
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        arm();
        buffer += chunk;
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          let obj;
          try { obj = JSON.parse(line); } catch { continue; }
          if (obj.type === 'ping') continue;
          if (obj.type === 'error') { finish(bridgeError(obj.error || {})); return; }
          try { onLine(obj); } catch (error) { this.logger.error?.('agy stream handler failed', error.message); }
        }
      });
      res.on('end', () => finish(null));
      res.on('error', error => finish(offline(error)));
    });
    req.on('error', error => finish(offline(error)));
    arm();
    req.end();
    return { close: () => finish(null) };
  }
}

function bridgeError(error) {
  const code = error.code === 'AGY_HUB_DOWN' ? 'AGY_HUB_DOWN' : error.code || 'AGY_FAILED';
  return new AgyError(code, code === 'AGY_HUB_DOWN' ? AGY_ERROR_TEXT.AGY_HUB_DOWN : error.message || String(code));
}

function offline(error) {
  if (error instanceof AgyError) return error;
  return new AgyError('AGY_OFFLINE', AGY_ERROR_TEXT.AGY_OFFLINE, { cause: error?.code || error?.message });
}

// --------------------------------------------------------------- steps → messages

// What the person typed: the hub wraps it in <USER_REQUEST> plus metadata blocks.
export function userRequestText(content) {
  const text = String(content || '');
  const match = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(text);
  if (match) return match[1].trim();
  return text.replace(/<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|EPHEMERAL_MESSAGE)>[\s\S]*?<\/\1>/g, '').trim();
}

// Tool output starts with "Created At: … / Completed At: …" (twice); drop those lines.
export function toolOutputText(content) {
  const lines = String(content || '').split('\n');
  let i = 0;
  while (i < lines.length && /^(Created At|Completed At): /.test(lines[i])) i++;
  return lines.slice(i).join('\n').replace(/^\n+/, '');
}

// Antigravity's argument names (CommandLine, Path, …) in the shape cc's tool line reads.
const ARG_NAMES = { CommandLine: 'command', Path: 'path', Content: 'content', Query: 'query', Prompt: 'prompt', Message: 'message', Recipient: 'recipient',
  TargetFile: 'path', Url: 'url', toolSummary: 'summary', TaskId: 'task_id', Action: 'action', Replacement: 'replacement', Target: 'target' };
export function toolInput(args) {
  if (!args || typeof args !== 'object') return {};
  const out = {};
  for (const [key, value] of Object.entries(args)) {
    const name = ARG_NAMES[key] || (key[0] ? key[0].toLowerCase() + key.slice(1) : key);
    if (!(name in out)) out[name] = value;
  }
  return out;
}

const NOT_SHOWN = new Set(['SYSTEM_MESSAGE']);

// One transcript step as a Claude-Code-shaped line, so normalizeEntry (the same
// function the Claude history and live runs use) builds the message. Returns
// { line, refs } (refs: blockPath → media index for images) or null.
export function agyLine(step) {
  if (!step || !Number.isInteger(step.step_index) || NOT_SHOWN.has(step.type)) return null;
  const base = { uuid: 'agy-' + step.step_index, timestamp: step.created_at || new Date().toISOString() };
  const media = Array.isArray(step.media) ? step.media : [];
  const refs = {};
  switch (step.type) {
    case 'USER_INPUT': {
      if (step.source && step.source !== 'USER_EXPLICIT') return null;
      const content = [];
      media.forEach((item, n) => { refs[String(content.length)] = n; content.push({ type: 'image', source: { type: 'base64', media_type: item.mime_type || 'image/png' } }); });
      const text = userRequestText(step.content);
      if (text) content.push({ type: 'text', text });
      if (!content.length) return null;
      return { line: { ...base, type: 'user', message: { role: 'user', content } }, refs };
    }
    case 'PLANNER_RESPONSE': {
      const content = [];
      if (typeof step.thinking === 'string' && step.thinking.trim()) content.push({ type: 'thinking', thinking: step.thinking });
      if (typeof step.content === 'string' && step.content.trim()) content.push({ type: 'text', text: step.content });
      for (const call of step.tool_calls || []) content.push({ type: 'tool_use', id: call.id || '', name: call.name || '', input: toolInput(call.args) });
      if (!content.length) return null;
      return { line: { ...base, type: 'assistant', message: { id: 'agy-msg-' + step.step_index, role: 'assistant', content } }, refs };
    }
    case 'GENERIC': {
      const items = [];
      const text = toolOutputText(step.content) || (step.error ? String(step.error) : '');
      if (text) items.push({ type: 'text', text });
      media.forEach((item, n) => { refs['0-' + items.length] = n; items.push({ type: 'image', source: { type: 'base64', media_type: item.mime_type || 'image/png' } }); });
      const toolUseId = step.tool?.id || 'agy-orphan-' + step.step_index;
      const result = { type: 'tool_result', tool_use_id: toolUseId, content: items, is_error: step.status === 'ERROR' };
      if (!step.tool) {
        // A result whose call we cannot place: show it under a generic tool line.
        return { line: { ...base, type: 'user', message: { role: 'user', content: [result] } }, refs, orphan: { id: toolUseId } };
      }
      return { line: { ...base, type: 'user', message: { role: 'user', content: [result] } }, refs };
    }
    default:
      return null;
  }
}

function noticeOf(step) {
  const base = { id: 'agy-' + step.step_index, role: 'system', ts: step.created_at || new Date().toISOString() };
  if (step.type === 'CHECKPOINT') return { ...base, blocks: [{ type: 'notice', text: '之前的对话已压缩（反重力自动总结）' }] };
  return null;
}

// One step as a cc Message (history pages and turns from VS Code).
export function agyMessage(step, uuid) {
  const built = agyLine(step);
  if (built) {
    const message = normalizeEntry(built.line, path => (path in built.refs ? `a.${uuid}.${step.step_index}.${built.refs[path]}` : null));
    if (message && built.orphan) message.blocks.unshift({ type: 'tool_use', id: built.orphan.id, name: 'tool', input: {} });
    return message;
  }
  return step ? noticeOf(step) : null;
}

// --------------------------------------------------------------- one follow per conversation

// Shared live view of one conversation: a single follow stream, its steps in
// order (deduplicated by index), partial replies, run status, and which steps
// carry which clientMessageId. Consumers: the run adapter (AgyQuery) and the
// page follow (AgyLive).
export class AgyHub {
  constructor({ client, sessionId, logger = console }) {
    this.client = client;
    this.sessionId = sessionId;          // cc id (agy-<uuid>)
    this.uuid = agyUuid(sessionId);
    this.logger = logger;
    this.listeners = new Set();
    this.cursor = null;                  // last step index seen
    this.status = 'idle';
    this.hubOk = true;
    this.up = false;
    this.stream = null;
    this.retry = null;
    this.backoff = 1000;
    this.stopped = false;
    this.lingerTimer = null;
    this.upWaiters = [];
    this.inputs = new Map();             // step index → clientMessageId
    this.everUp = false;
    this.connect();
  }

  get running() { return this.status === 'running' || this.status === 'busy' || this.status === 'canceling'; }

  add(listener) {
    clearTimeout(this.lingerTimer);
    this.lingerTimer = null;
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) {
        clearTimeout(this.lingerTimer);
        this.lingerTimer = setTimeout(() => { if (!this.listeners.size) this.close(); }, HUB_LINGER_MS);
        this.lingerTimer.unref?.();
      }
    };
  }

  emit(item) { for (const listener of [...this.listeners]) { try { listener(item); } catch (error) { this.logger.error?.('agy hub listener failed', error.message); } } }

  waitUp(ms) {
    if (this.up) return Promise.resolve(true);
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.upWaiters = this.upWaiters.filter(w => w !== done); resolve(false); }, ms);
      const done = (ok = true) => { clearTimeout(timer); resolve(ok && this.up); };
      this.upWaiters.push(done);
    });
  }

  connect() {
    if (this.stopped) return;
    const after = Number.isInteger(this.cursor) ? `&after=${this.cursor}` : '';
    let gotSnapshot = false;
    this.stream = this.client.stream(`/agy/follow?id=${encodeURIComponent(this.uuid)}${after}`, {
      onLine: obj => {
        if (obj.type === 'snapshot') { gotSnapshot = true; this.onSnapshot(obj); return; }
        if (!gotSnapshot) return;
        if (obj.type === 'step') this.onStep(obj.step);
        else if (obj.type === 'status') this.onStatus(obj.status, obj.reason);
        else if (obj.type === 'input') { this.inputs.set(obj.step, obj.clientMessageId); if (this.inputs.size > 500) this.inputs.delete(this.inputs.keys().next().value); this.emit({ kind: 'input', step: obj.step, clientMessageId: obj.clientMessageId }); }
        else if (obj.type === 'partial') this.emit({ kind: 'partial', step: obj.step, text: obj.text });
        else if (obj.type === 'hub') { const ok = obj.ok !== false; if (ok !== this.hubOk) { this.hubOk = ok; if (!ok) this.status = 'idle'; this.emit({ kind: 'state' }); } }
        else if (obj.type === 'waiting') this.emit({ kind: 'waiting', step: obj.step });
      },
      onClose: error => {
        this.stream = null;
        const wasUp = this.up;
        this.up = false;
        if (this.stopped) return;
        if (wasUp) this.emit({ kind: 'down', error });
        this.lastError = error || null;
        if (!wasUp && (error?.code === 'AGY_AUTH' || (error?.code === 'AGY_OFFLINE' && /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENOTFOUND/.test(String(error.details?.cause))))) {
          for (const waiter of this.upWaiters.splice(0)) waiter(false);
        }
        clearTimeout(this.retry);
        this.retry = setTimeout(() => this.connect(), this.backoff);
        this.retry.unref?.();
        this.backoff = Math.min(15000, this.backoff * 2);
      },
    });
  }

  onSnapshot(snapshot) {
    const first = !Number.isInteger(this.cursor);
    if (first) this.cursor = Number.isInteger(snapshot.cursor) ? snapshot.cursor : -1;
    this.up = true;
    this.everUp = true;
    this.backoff = 1000;
    for (const waiter of this.upWaiters.splice(0)) waiter();
    this.emit({ kind: 'up', cursor: this.cursor, first });
    this.emit({ kind: 'state' });
  }

  onStep(step) {
    if (!step || !Number.isInteger(step.step_index)) return;
    if (Number.isInteger(this.cursor) && step.step_index <= this.cursor) return;
    this.cursor = step.step_index;
    this.emit({ kind: 'step', step });
  }

  onStatus(status, reason) {
    if (status === this.status) return;
    this.status = status;
    this.emit({ kind: 'status', status, reason });
    this.emit({ kind: 'state' });
  }

  close() {
    this.stopped = true;
    clearTimeout(this.retry);
    clearTimeout(this.lingerTimer);
    this.stream?.close();
    this.stream = null;
    this.up = false;
    for (const waiter of this.upWaiters.splice(0)) waiter();
    this.emit({ kind: 'closed' });
    this.listeners.clear();
  }
}

// --------------------------------------------------------------- the engine adapter

class Channel {
  constructor() { this.items = []; this.waiters = []; this.ended = false; this.error = null; }
  push(item) { if (this.ended) return; const w = this.waiters.shift(); if (w) w.resolve({ value: item, done: false }); else this.items.push(item); }
  fail(error) { if (this.ended) return; this.error = error; this.end(); }
  end() {
    if (this.ended) return;
    this.ended = true;
    for (const w of this.waiters.splice(0)) this.error ? w.reject(this.error) : w.resolve({ value: undefined, done: true });
  }
  next() {
    if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false });
    if (this.ended) return this.error ? Promise.reject(this.error) : Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }
}

const REASON_TEXT = {
  error: '反重力出错了，这一轮没做完',
  max_invocations: '反重力这一轮的步数到上限停了',
  max_forced_invocations: '反重力这一轮的步数到上限停了',
  max_token_budget_exceeded: '反重力这一轮用量到上限停了',
};

function claudeResult(reason) {
  if (!reason || !REASON_TEXT[reason]) return { type: 'result', subtype: 'success', is_error: false, result: '' };
  return { type: 'result', subtype: 'error_during_execution', is_error: true, result: REASON_TEXT[reason] };
}

const textOf = content => (Array.isArray(content) ? content : []).filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n');

// createQuery({prompt, options}) for Antigravity conversations. options:
// sessionId (agy-<uuid>), isNew, model ('agy:<family>'), effort, abortController.
export class AgyQuery {
  constructor({ prompt, options, engine }) {
    this.prompt = prompt;
    this.options = options;
    this.engine = engine;
    this.client = engine.client;
    this.sessionId = options.sessionId || options.resume;
    this.uuid = agyUuid(this.sessionId);
    this.out = new Channel();
    this.sent = new Map();          // clientMessageId → { started, text }
    this.release = null;
    this.hub = null;
    this.closed = false;
    this.turnSeen = false;          // the hub ran since our prompt went in
    this.idleTimer = null;
    this.downTimer = null;
    this.startTimer = null;
    this.streamStep = null;
    options.abortController?.signal?.addEventListener('abort', () => this.close(), { once: true });
    this.run().catch(error => this.out.fail(error));
  }

  [Symbol.asyncIterator]() { return this; }
  next() { return this.out.next(); }
  return() { this.close(); return Promise.resolve({ value: undefined, done: true }); }

  family() { const { model } = this.options; return isAgyModel(model) ? model.slice(AGY_PREFIX.length) : undefined; }

  async run() {
    const { options } = this;
    // A new chat, or one cc started whose creation never went through (retry after the Mac was offline).
    if (options.isNew || this.engine.needsCreate(this.sessionId)) {
      await this.client.rpc('create', { id: this.uuid, text: options.firstText || '', family: this.family(), effort: options.effort });
      this.engine.created(this.sessionId);
    }
    if (this.closed) return;
    this.hub = this.engine.hub(this.sessionId);
    this.release = this.hub.add(item => this.onHub(item));
    if (!(await this.hub.waitUp(15000))) throw new AgyError(this.hub.lastError?.code === 'AGY_AUTH' ? 'AGY_AUTH' : 'AGY_OFFLINE');
    if (this.closed) return;
    this.out.push({ type: 'system', subtype: 'init', session_id: this.sessionId, model: options.model || '', capabilities: ['msg_lifecycle_v1'] });
    for await (const input of this.prompt) {
      if (this.closed) break;
      await this.send(input);
    }
  }

  // An SDK user message (RunManager.userMessage) as an Antigravity prompt; pictures go along (Gemini sees them).
  async send(input) {
    const requestId = typeof input.uuid === 'string' ? input.uuid : randomUUID();
    const content = input.message?.content;
    const text = typeof content === 'string' ? content : textOf(content);
    const images = Array.isArray(content) ? content.filter(part => part?.type === 'image' && part.source?.data).map(part => ({ data: part.source.data, mimeType: part.source.media_type || 'image/png' })) : [];
    try {
      this.sent.set(requestId, { started: false, text });
      this.engine.remember(this.sessionId, requestId, text);
      await this.client.rpc('prompt', { id: this.uuid, clientMessageId: requestId, text: text || '（空消息）', images, family: this.family(), effort: this.options.effort }, { timeoutMs: 40000 });
      this.lifecycle(requestId, 'queued');
      this.armStart();
    } catch (error) {
      this.sent.delete(requestId);
      if (!this.started) throw error;          // the first prompt never reached Antigravity: the run fails with retryText
      this.lifecycle(requestId, 'cancelled');  // a later one goes back to the composer
      this.engine.logger.error?.('agy prompt failed', this.sessionId, error.message);
    }
  }

  get started() { for (const item of this.sent.values()) if (item.started) return true; return this.produced === true; }

  lifecycle(requestId, state) { this.out.push({ type: 'command_lifecycle', command_uuid: requestId, state, uuid: randomUUID(), session_id: this.sessionId }); }

  armStart() {
    clearTimeout(this.startTimer);
    this.startTimer = setTimeout(() => {
      if (this.closed || this.turnSeen || this.hub?.running) return;
      for (const [requestId, item] of this.sent) if (!item.started) { this.out.fail(new AgyError('AGY_STALLED')); return; }
    }, START_TIMEOUT_MS);
    this.startTimer.unref?.();
  }

  markStarted(requestId) {
    const item = this.sent.get(requestId);
    if (!item || item.started) return;
    item.started = true;
    this.turnSeen = true;
    this.lifecycle(requestId, 'started');
  }

  endTurn(reason) {
    if (!this.turnSeen) return;
    this.turnSeen = false;
    this.streamStep = null;
    this.out.push(claudeResult(reason));
    for (const [requestId, state] of [...this.sent]) if (state.started) { this.sent.delete(requestId); this.lifecycle(requestId, 'completed'); }
  }

  onHub(item) {
    if (this.closed) return;
    switch (item.kind) {
      case 'down':
        clearTimeout(this.downTimer);
        this.downTimer = setTimeout(() => { if (!this.hub?.up) this.out.fail(new AgyError('AGY_OFFLINE')); }, DOWN_FAIL_MS);
        this.downTimer.unref?.();
        return;
      case 'up': clearTimeout(this.downTimer); return;
      case 'closed': this.out.end(); return;
      case 'input': if (this.sent.has(item.clientMessageId)) this.markStarted(item.clientMessageId); return;
      case 'status':
        if (this.hub.running) {
          clearTimeout(this.idleTimer);
          this.idleTimer = null;
          if (this.sent.size) this.turnSeen = true;
        } else if (this.turnSeen) {
          // Background work can resume the turn a moment later: wait before calling it done.
          clearTimeout(this.idleTimer);
          const reason = item.reason;
          this.idleTimer = setTimeout(() => { this.idleTimer = null; if (!this.closed && !this.hub.running) this.endTurn(reason); }, IDLE_SETTLE_MS);
          this.idleTimer.unref?.();
        }
        return;
      case 'partial': this.onPartial(item); return;
      case 'step': this.onStep(item.step); return;
      default:
    }
  }

  onStep(step) {
    if (step.type === 'USER_INPUT') {
      const clientMessageId = this.hub.inputs.get(step.step_index);
      if (clientMessageId && this.sent.has(clientMessageId)) { this.markStarted(clientMessageId); return; }
      if (clientMessageId && this.engine.isOurs(this.sessionId, clientMessageId)) return;   // ours from an earlier run
      // The id can land after the line: our words, still waiting → ours.
      const text = userRequestText(step.content);
      for (const [requestId, state] of this.sent) if (!state.started && state.text.trim() && state.text.trim() === text) { this.markStarted(requestId); return; }
    }
    const built = agyLine(step);
    if (!built) return;
    this.produced = true;
    if (step.type === 'PLANNER_RESPONSE') this.streamStep = null;
    // agyRefs: image blocks point at the Mac copy (the transcript keeps no picture data).
    this.out.push({ ...built.line, agyRefs: { uuid: this.uuid, step: step.step_index, refs: built.refs }, parent_tool_use_id: null, session_id: this.sessionId });
  }

  onPartial(item) {
    if (!item.text) return;
    if (item.step !== this.streamStep) {
      this.streamStep = item.step;
      this.out.push({ type: 'stream_event', event: { type: 'message_start', message: { id: 'agy-msg-' + item.step } }, session_id: this.sessionId });
    }
    this.out.push({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: item.text } }, session_id: this.sessionId });
  }

  // Stop: cancel the running turn in Antigravity (the VS Code panel stops too).
  async interrupt() {
    try { await this.client.rpc('cancel', { id: this.uuid }, { timeoutMs: 10000 }); }
    catch (error) { this.engine.logger.error?.('agy cancel failed', this.sessionId, error.message); }
    return { still_queued: [], cancelled: [] };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idleTimer);
    clearTimeout(this.downTimer);
    clearTimeout(this.startTimer);
    this.release?.();
    this.out.end();
  }
}

// The engine RunManager calls for Antigravity conversations; owns the per-conversation hubs.
export class AgyEngine {
  constructor({ client, logger = console, meta = null }) {
    this.name = 'agy';
    this.client = client;
    this.logger = logger;
    this.meta = meta;
    this.hubs = new Map();
    this.ours = new Map();          // sessionId → Map clientMessageId → text (bounded)
  }

  // cc records createdAt when it starts a new chat; agyCreated once Antigravity has it.
  needsCreate(sessionId) {
    const info = this.meta?.get(sessionId);
    return !!info?.createdAt && info.engine === 'agy' && info.agyCreated !== true;
  }

  created(sessionId) { this.meta?.update(sessionId, { agyCreated: true }); }

  hub(sessionId) {
    let hub = this.hubs.get(sessionId);
    if (!hub || hub.stopped) {
      hub = new AgyHub({ client: this.client, sessionId, logger: this.logger });
      const close = hub.close.bind(hub);
      hub.close = () => { close(); if (this.hubs.get(sessionId) === hub) this.hubs.delete(sessionId); };
      this.hubs.set(sessionId, hub);
    }
    return hub;
  }

  remember(sessionId, requestId, text = '') {
    let map = this.ours.get(sessionId);
    if (!map) { map = new Map(); this.ours.set(sessionId, map); }
    map.set(requestId, text);
    if (map.size > 500) map.delete(map.keys().next().value);
  }

  isOurs(sessionId, requestId) { return !!this.ours.get(sessionId)?.has(requestId); }

  createQuery({ prompt, options }) { return new AgyQuery({ prompt, options, engine: this }); }

  close() { for (const hub of [...this.hubs.values()]) hub.close(); }
}

// --------------------------------------------------------------- list, history, catalog

export const FALLBACK_AGY_MODELS = [
  { value: AGY_PREFIX + 'gemini-4-neon', displayName: 'Gemini 4 Neon', description: '反重力 · Gemini 4 Neon（电脑上的反重力）', efforts: ['low', 'medium', 'high', 'xhigh'], engine: 'agy' },
  { value: AGY_PREFIX + 'gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', description: '反重力 · Gemini 3.8 Flash（快）', efforts: ['low', 'medium', 'high'], engine: 'agy' },
];

export class AgySessions {
  constructor({ client, meta, logger = console, onChanged = () => {} }) {
    this.client = client;
    this.meta = meta;
    this.logger = logger;
    this.onChanged = onChanged;
    this.listCache = null;
    this.listAt = 0;
    this.listing = null;
    this.models = FALLBACK_AGY_MODELS;
    this.modelsAt = 0;
    this.status = { online: false, checkedAt: 0 };
    this.lastSummaryVersion = null;
  }

  async rawList() {
    if (this.listCache && Date.now() - this.listAt < LIST_TTL_MS) return this.listCache;
    if (this.listing) return this.listing;
    this.listing = this.client.rpc('list', {}, { timeoutMs: 15000 }).then(result => {
      this.listCache = Array.isArray(result?.items) ? result.items : [];
      this.listAt = Date.now();
      return this.listCache;
    }).finally(() => { this.listing = null; });
    return this.listing;
  }

  // Answer from the last copy at once and refresh behind it (the list crosses the ocean).
  async quickList() {
    if (this.listCache && Date.now() - this.listAt < LIST_TTL_MS) return this.listCache;
    if (this.listCache) {
      const before = this.signature(this.listCache);
      this.rawList().then(items => { if (this.signature(items) !== before) this.changedSoon(); }).catch(() => {});
      return this.listCache;
    }
    const first = this.rawList();
    const timer = new Promise(resolve => setTimeout(() => resolve(null), 8000));
    const items = await Promise.race([first, timer]);
    if (items) return items;
    first.then(() => this.changedSoon()).catch(() => {});
    return [];
  }

  signature(items) { return items.map(item => `${item.id}:${item.updatedAt}:${item.running ? 1 : 0}:${item.title || ''}`).join('|'); }

  changedSoon() {
    if (this.changedTimer) return;
    this.changedTimer = setTimeout(() => { this.changedTimer = null; this.onChanged(); }, 1500);
    this.changedTimer.unref?.();
  }

  async list(includeArchived, activeIds = new Set()) {
    let items;
    try { items = await this.quickList(); } catch (error) { this.logger.error?.('agy list failed', error.message); return []; }
    const out = [];
    for (const item of items) {
      const id = 'agy-' + item.id;
      if (!isAgyId(id)) continue;
      const info = this.meta.get(id);
      if (info.archived && !includeArchived) continue;
      const updated = Date.parse(item.updatedAt || '') || Date.now();
      out.push({
        id, engine: 'agy', title: info.title || item.title || info.firstPrompt || '反重力对话',
        createdAt: info.createdAt || item.createdAt || new Date(updated).toISOString(),
        updatedAt: new Date(Math.max(updated, info.updatedAt ? Date.parse(info.updatedAt) || 0 : 0)).toISOString(),
        sizeBytes: 0, archived: info.archived === true, running: !!item.running || activeIds.has(id),
        ...(info.model ? { model: info.model } : {}), ...(info.effort ? { effort: info.effort } : {}),
        ...(item.cwd ? { cwd: item.cwd } : {}),
      });
    }
    return out;
  }

  async running(sessionId) {
    this.listAt = 0;
    const items = await this.rawList();
    return !!items.find(item => 'agy-' + item.id === sessionId)?.running;
  }

  // Newest page when `before` is absent; the cursor is a step index (exclusive).
  async page(sessionId, { limit = 40, before } = {}) {
    const params = { id: agyUuid(sessionId), limit: Math.max(1, Math.min(150, Math.round((Number(limit) || 40) * 1.5))) };
    if (before !== undefined && before !== null && before !== '') {
      const value = Number(before);
      if (!Number.isInteger(value) || value < 0) throw Object.assign(new Error('分页参数无效'), { status: 400, code: 'INVALID_REQUEST' });
      params.before = value;
    }
    const result = await this.client.rpc('page', params, { timeoutMs: 30000 });
    const steps = Array.isArray(result?.steps) ? result.steps : [];
    if (!steps.length && result?.exists === false) throw Object.assign(new Error('对话不存在'), { status: 404, code: 'NOT_FOUND' });
    const uuid = agyUuid(sessionId);
    const items = [];
    for (const step of steps) { const message = agyMessage(step, uuid); if (message) items.push(message); }
    return { items, before: result?.hasMore && steps.length ? String(steps[0].step_index) : null };
  }

  async catalog() {
    if (Date.now() - this.modelsAt < 10 * 60 * 1000) return this.models;
    try {
      const result = await this.client.rpc('models', {}, { timeoutMs: 8000 });
      const models = (result?.families || []).map(family => ({
        value: AGY_PREFIX + family.id, displayName: family.name || family.id,
        description: '反重力 · ' + (family.name || family.id) + '（电脑上的反重力）',
        efforts: (family.levels || []).map(level => level.effort).filter(Boolean), engine: 'agy',
      }));
      if (models.length) this.models = models;
    } catch (error) { this.logger.error?.('agy model catalog failed', error.message); }
    this.modelsAt = Date.now();
    return this.models;
  }

  async checkStatus() {
    const ttl = this.status.online ? STATUS_ONLINE_TTL_MS : STATUS_OFFLINE_TTL_MS;
    if (Date.now() - this.status.checkedAt < ttl) return this.status;
    const wasOnline = this.status.online;
    const probe = async () => {
      const { ok, version, hub, summaryVersion } = await this.client.ping();
      if (summaryVersion !== null) {
        if (this.lastSummaryVersion !== null && summaryVersion !== this.lastSummaryVersion) {
          this.listAt = 0;
          this.changedSoon();
        }
        this.lastSummaryVersion = summaryVersion;
      }
      const nextOnline = ok && !!hub;
      if (nextOnline && !wasOnline) { this.listAt = 0; this.changedSoon(); }
      this.status = { online: nextOnline, ...(ok && !hub ? { reason: 'hub' } : {}), version, checkedAt: Date.now() };
      return this.status;
    };
    try {
      return await probe();
    } catch (error) {
      // Avoid flipping red on a single transient cross-Pacific blip when we were just online.
      if (wasOnline && error.code === 'AGY_OFFLINE') {
        await new Promise(resolve => setTimeout(resolve, 400));
        try { return await probe(); } catch (retryError) { error = retryError; }
      }
      this.status = { online: false, reason: error.code === 'AGY_AUTH' ? 'auth' : 'offline', checkedAt: Date.now() };
      return this.status;
    }
  }
}

// --------------------------------------------------------------- live follow for pages

// For every Antigravity conversation a page is subscribed to: steps written
// outside our runs (the VS Code panel, background work finishing) as
// session_append, and whether it is replying as session_host — the same
// frames the Claude transcript follow (live.mjs) sends.
export class AgyLive {
  constructor({ engine, runs, logger = console, graceMs = 2000, onChanged = null }) {
    this.engine = engine;
    this.runs = runs;
    this.logger = logger;
    this.graceMs = graceMs;
    this.onChanged = onChanged;
    this.changedTimer = null;
    this.watchers = new Map();
  }

  noteChanged() {
    if (!this.onChanged || this.changedTimer) return;
    this.changedTimer = setTimeout(() => { this.changedTimer = null; this.onChanged(); }, 5000);
    this.changedTimer.unref?.();
  }

  added(client, sessionId) {
    const w = this.watchers.get(sessionId);
    if (!w) { this.start(sessionId); return; }
    if (w.hostSig !== 'null') client.send({ type: 'session_host', sessionId, host: w.host });
  }

  removed(sessionId) { if (!this.runs.hasSubscriber(sessionId)) this.stop(sessionId); }

  start(sessionId) {
    const w = { sessionId, hub: this.engine.hub(sessionId), held: [], flushTimer: null, host: null, hostSig: 'null', release: null, stopped: false, restartTimer: null };
    this.watchers.set(sessionId, w);
    w.release = w.hub.add(item => this.onHub(w, item));
    if (w.hub.up) this.sendHost(w);
  }

  onHub(w, item) {
    if (item.kind === 'closed') {
      this.sendHost(w);
      if (!w.stopped && this.runs.hasSubscriber(w.sessionId)) {
        clearTimeout(w.restartTimer);
        w.restartTimer = setTimeout(() => { if (this.watchers.get(w.sessionId) === w && !w.stopped) { this.stop(w.sessionId); if (this.runs.hasSubscriber(w.sessionId)) this.start(w.sessionId); } }, 3000);
        w.restartTimer.unref?.();
      }
      return;
    }
    if (item.kind === 'state' || item.kind === 'up' || item.kind === 'down') { this.sendHost(w); return; }
    if (item.kind !== 'step') return;
    const step = item.step;
    if (step.type === 'USER_INPUT') {
      const clientMessageId = w.hub.inputs.get(step.step_index);
      if (clientMessageId && this.engine.isOurs(w.sessionId, clientMessageId)) return;   // the browser shows our prompts itself
    }
    const message = agyMessage(step, w.hub.uuid);
    if (!message) return;
    const run = this.runs.runs.get(w.sessionId);
    const due = Date.now() + (run && run.state !== 'finished' ? this.graceMs : 0);
    w.held.push({ message, due });
    this.flush(w);
  }

  flush(w) {
    clearTimeout(w.flushTimer);
    w.flushTimer = null;
    const now = Date.now();
    const out = [];
    while (w.held.length && w.held[0].due <= now) {
      const { message } = w.held.shift();
      if (!this.runs.wasDelivered(w.sessionId, message.id) && !this.runs.takePrompt(w.sessionId, message)) out.push(message);
    }
    if (out.length) {
      this.runs.sendToSubscribers(w.sessionId, { type: 'session_append', sessionId: w.sessionId, messages: out });
      this.noteChanged();
    }
    if (w.held.length) {
      w.flushTimer = setTimeout(() => this.flush(w), Math.max(10, w.held[0].due - now));
      w.flushTimer.unref?.();
    }
  }

  sendHost(w) {
    const hub = w.hub;
    const host = hub?.up && hub.hubOk ? { busy: hub.running, turnOpen: hub.running, backgroundTasks: 0, windows: ['agy'], engine: 'agy' } : null;
    const sig = JSON.stringify(host);
    if (sig === w.hostSig) return;
    w.hostSig = sig;
    w.host = host;
    this.runs.sendToSubscribers(w.sessionId, { type: 'session_host', sessionId: w.sessionId, host });
  }

  stop(sessionId) {
    const w = this.watchers.get(sessionId);
    if (!w) return;
    w.stopped = true;
    clearTimeout(w.flushTimer);
    clearTimeout(w.restartTimer);
    w.release?.();
    this.watchers.delete(sessionId);
  }

  close() { clearTimeout(this.changedTimer); this.changedTimer = null; for (const sessionId of [...this.watchers.keys()]) this.stop(sessionId); }
}
