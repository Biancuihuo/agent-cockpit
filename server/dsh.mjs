// DSH (DeepSeek Harness) inside cc — 2026-11-15.
//
// DSH runs only on the owner's Mac (`dsh web`, 127.0.0.1:3080) with the
// dsh-cc-bridge plugin (bridges/dsh-bridge/dsh-cc-bridge). A dedicated reverse
// SSH tunnel started on the Mac makes it reachable here as V2_DSH_URL
// (default http://127.0.0.1:18680). Every request carries the bridge token
// (read from V2_DSH_TOKEN_FILE, never from the unit's environment) and no
// Origin header; the bridge refuses anything else.
//
// To RunManager, DSH is one more engine: DshEngine.createQuery returns an
// object that speaks the Claude Agent SDK's message stream (system/init,
// stream_event text deltas, assistant and user(tool_result) messages, result,
// command_lifecycle), translated from the session's follow stream. Sending,
// send-while-running (DSH "steer"), stop, replay after reconnect and the error
// banners therefore behave exactly like Claude conversations. History pages
// and turns driven from elsewhere (the VS Code DSH panel) go through the same
// event converter, so ids and shapes match everywhere.
import http from 'node:http';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { normalizeEntry } from './history.mjs';

export const DSH_PREFIX = 'dsh:';
const DSH_ID = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isDshId = id => typeof id === 'string' && DSH_ID.test(id);
export const isDshModel = value => typeof value === 'string' && value.startsWith(DSH_PREFIX);
export const newDshId = () => 'session-' + randomUUID();

const PROVIDER = 'deepseek-official';
const RPC_TIMEOUT_MS = 25000;
const PING_TIMEOUT_MS = 3000;
const STREAM_IDLE_MS = 45000;          // the bridge pings every 15 s
const SNAPSHOT_MESSAGES = 12;
const LIST_TTL_MS = 4000;
const HUB_LINGER_MS = 30000;
const DOWN_FAIL_MS = 90000;            // an active run with DSH unreachable this long ends with DSH_OFFLINE
const TIME_ZONE = 'Asia/Shanghai';

export const DSH_ERROR_TEXT = {
  DSH_OFFLINE: '电脑上的 DSH 连不上（Mac 离线、DSH 没在运行，或隧道断了）。稍后再发。',
  DSH_AUTH: 'DSH 拒绝了连接（令牌不对），需要重新配置。',
  DSH_MIGRATE: '这个 DSH 对话需要先在电脑上打开一次完成升级。',
};

export class DshError extends Error {
  constructor(code, message, details) {
    super(message || DSH_ERROR_TEXT[code] || code);
    this.code = code;
    this.details = details;
  }
}

// --------------------------------------------------------------- HTTP client

export class DshClient {
  constructor({ url = 'http://127.0.0.1:18680', tokenFile, logger = console } = {}) {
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
    if (!/^[0-9a-f]{64}$/.test(value)) throw new DshError('DSH_AUTH');
    this.cachedToken = value;
    return value;
  }

  headers(extra = {}) {
    // Host stays a loopback name (the bridge strips the port); never an Origin.
    return { 'x-cc-bridge-token': this.token(), host: '127.0.0.1', ...extra };
  }

  request(path, { method = 'GET', body = null, timeoutMs = RPC_TIMEOUT_MS } = {}) {
    return new Promise((resolve, reject) => {
      let headers;
      try { headers = this.headers(body ? { 'content-type': 'application/json' } : {}); } catch (error) { reject(error); return; }
      const data = body ? Buffer.from(JSON.stringify(body)) : null;
      if (data) headers['content-length'] = data.length;
      const req = http.request({ host: this.host, port: this.port, path, method, headers, agent: this.agent }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          clearTimeout(timer);
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode === 403) { this.cachedToken = null; reject(new DshError('DSH_AUTH')); return; }
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch { reject(new DshError('DSH_OFFLINE', 'DSH 返回的内容看不懂')); return; }
          resolve({ status: res.statusCode, json });
        });
        res.on('error', error => { clearTimeout(timer); reject(offline(error)); });
      });
      const timer = setTimeout(() => req.destroy(new DshError('DSH_OFFLINE', 'DSH 没有响应（超时）')), timeoutMs);
      req.on('error', error => { clearTimeout(timer); reject(offline(error)); });
      if (data) req.write(data);
      req.end();
    });
  }

  async rpc(method, params = {}, { timeoutMs = RPC_TIMEOUT_MS } = {}) {
    const { json } = await this.request('/cc-bridge/rpc', { method: 'POST', body: { method, params }, timeoutMs });
    if (json?.error) throw new DshError(json.error.code || 'DSH_FAILED', json.error.message || String(json.error.code), json.error.details);
    return json?.result ?? null;
  }

  async ping() {
    const { json } = await this.request('/cc-bridge/ping', { timeoutMs: PING_TIMEOUT_MS });
    return { ok: json?.ok === true, version: json?.version };
  }

  // GET an NDJSON stream. onLine(obj) per line; onClose(error|null) once. Any
  // line (the bridge pings every 15 s) feeds the idle watchdog.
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
      watchdog = setTimeout(() => finish(new DshError('DSH_OFFLINE', 'DSH 连接没有心跳')), idleMs);
      watchdog.unref?.();
    };
    let headers;
    try { headers = this.headers(); } catch (error) { queueMicrotask(() => finish(error)); return { close() {} }; }
    req = http.request({ host: this.host, port: this.port, path, method: 'GET', headers, agent: false }, res => {
      if (res.statusCode === 403) { this.cachedToken = null; finish(new DshError('DSH_AUTH')); return; }
      if (res.statusCode !== 200) { finish(new DshError('DSH_OFFLINE', 'DSH 返回 ' + res.statusCode)); return; }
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
          if (obj.type === 'end') { finish(null); return; }
          if (obj.type === 'error') { finish(new DshError(obj.error?.code || 'DSH_FAILED', obj.error?.message)); return; }
          try { onLine(obj); } catch (error) { this.logger.error?.('dsh stream handler failed', error.message); }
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

function offline(error) {
  if (error instanceof DshError) return error;
  return new DshError('DSH_OFFLINE', DSH_ERROR_TEXT.DSH_OFFLINE, { cause: error?.code || error?.message });
}

// --------------------------------------------------------------- events → messages

const textOf = content => (Array.isArray(content) ? content : []).filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n');

function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try { return JSON.parse(raw); } catch { return { arguments: raw }; }
}

function imagePart(part) { return { type: 'image', source: { type: 'base64', media_type: part.mediaType || part.mimeType || 'image/png' } }; }

function answerText(content) {
  const text = textOf(content);
  try {
    const value = JSON.parse(text);
    const answers = (value.answers || []).map(item => [...(item.selected || []), item.custom].filter(Boolean).join('、')).filter(Boolean);
    if (answers.length) return '回答：' + answers.join('；');
  } catch {}
  return '回答：' + text;
}

export const ourSource = source => source?.kind === 'user' && typeof source.rpcId === 'string' ? source.rpcId : null;

// One DSH event as a Claude-Code-shaped transcript line, so normalizeEntry
// (the same function the Claude history and live runs use) builds the
// message. null = not shown. Ids are `dsh-<seq>`, stable for history and live.
export function dshLine(event) {
  const data = event?.data || {};
  const base = { uuid: 'dsh-' + event.seq, timestamp: new Date(event.time || Date.now()).toISOString() };
  switch (event?.type) {
    case 'user/message': {
      const source = data.source || {};
      if (source.kind === 'user') {
        const content = (data.content || []).map(part => part?.type === 'image' ? imagePart(part) : part).filter(part => part && (part.type === 'text' || part.type === 'image'));
        if (!content.length) return null;
        return { ...base, type: 'user', message: { role: 'user', content } };
      }
      if (source.kind === 'user-question-reply') return { ...base, type: 'user', message: { role: 'user', content: [{ type: 'text', text: answerText(data.content) }] } };
      return null;
    }
    case 'assistant/message': {
      const message = data.message || {};
      const content = [];
      for (const part of message.content || []) {
        if (part?.type === 'reasoning' && typeof part.text === 'string') content.push({ type: 'thinking', thinking: part.text });
        else if (part?.type === 'text' && typeof part.text === 'string') content.push({ type: 'text', text: part.text });
        else if (part?.type === 'tool-call') content.push({ type: 'tool_use', id: part.id || '', name: part.name || '', input: parseArgs(part.arguments) });
      }
      if (!content.length) return null;
      return { ...base, type: 'assistant', message: { id: `dsh-${data.turn ?? 0}-${data.step ?? event.seq}`, role: 'assistant', content } };
    }
    case 'tool/result': {
      const message = data.message || {};
      const items = [];
      const text = textOf(message.content) || (data.error?.message ? String(data.error.message) : '');
      if (text) items.push({ type: 'text', text });
      for (const part of message.content || []) if (part?.type === 'image') items.push(imagePart(part));
      return { ...base, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: message.toolCallId || '', content: items, is_error: message.isError === true }] } };
    }
    default:
      return null;
  }
}

const TURN_END_TEXT = { aborted: '已中断', interrupted: '已中断（DSH 重启）', 'max-tokens': '回复太长，到上限停了', blocked: '这一轮被拦下了', forked: '对话已分叉' };

// History-only notices (a live run shows the same as its outcome banner).
function noticeOf(event) {
  const data = event?.data || {};
  const base = { id: 'dsh-' + event.seq, role: 'system', ts: new Date(event.time || Date.now()).toISOString() };
  if (event.type === 'turn/end') {
    const kind = data.reason?.kind;
    if (!kind || kind === 'completed') return null;
    const text = kind === 'error' ? '出错了：' + String(data.reason.error?.message || data.reason.error?.code || '未知错误').slice(0, 300) : TURN_END_TEXT[kind] || kind;
    return { ...base, blocks: [{ type: 'notice', text }] };
  }
  if (event.type === 'compaction/summary' || event.type === 'compaction/applied') return { ...base, blocks: [{ type: 'notice', text: '之前的对话已压缩' }] };
  if (event.type === 'user/message' && data.source?.kind === 'subagent-report') return { ...base, blocks: [{ type: 'notice', text: '子任务汇报：' + textOf(data.content).slice(0, 200) }] };
  if (event.type === 'goal/change') {
    const op = data.operation === 'create' ? '创建目标' : data.operation === 'complete' ? '目标完成' : '更新目标';
    return { ...base, blocks: [{ type: 'notice', text: `${op}：${String(data.goal?.objective || '').slice(0, 120)}` }] };
  }
  return null;
}

const noImage = () => null;

// One event as a cc Message (history pages and turns from other windows).
export function dshMessage(event) {
  const line = dshLine(event);
  if (line) return normalizeEntry(line, noImage);
  return noticeOf(event);
}

// --------------------------------------------------------------- one follow per session

// Shared live view of one DSH session: a single follow stream, its persisted
// events in order (deduplicated by seq), the assistant stream frames, whether
// a turn is open and what waits in the inbox. Consumers: the run adapter
// (DshQuery) and the page follow (DshLive).
export class DshHub {
  constructor({ client, sessionId, logger = console, runningHint = async () => false, onIdle = () => {} }) {
    this.client = client;
    this.sessionId = sessionId;
    this.logger = logger;
    this.runningHint = runningHint;
    this.onIdle = onIdle;
    this.listeners = new Set();
    this.seq = -1;
    this.turnOpen = false;
    this.up = false;
    this.downSince = null;
    this.inbox = { 'next-turn': [], 'next-step': [] };
    this.title = null;
    this.modelSelection = null;
    this.stream = null;
    this.retry = null;
    this.backoff = 1000;
    this.stopped = false;
    this.lingerTimer = null;
    this.upWaiters = [];
    this.bornAt = Date.now();
    this.everUp = false;
    this.connect();
  }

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

  emit(item) { for (const listener of [...this.listeners]) { try { listener(item); } catch (error) { this.logger.error?.('dsh hub listener failed', error.message); } } }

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
    const path = `/cc-bridge/follow?sessionId=${encodeURIComponent(this.sessionId)}&maxMessages=${SNAPSHOT_MESSAGES}`;
    let gotSnapshot = false;
    this.stream = this.client.stream(path, {
      onLine: obj => {
        if (obj.type === 'snapshot') { gotSnapshot = true; this.onSnapshot(obj); }
        else if (obj.type === 'event' && gotSnapshot) this.onEvent(obj.event);
        else if (obj.type === 'assistant-stream' && gotSnapshot) this.emit({ kind: 'stream', frame: obj.frame });
      },
      onClose: error => {
        this.stream = null;
        const wasUp = this.up;
        this.up = false;
        if (this.stopped) return;
        if (wasUp || this.downSince === null) this.downSince = Date.now();
        // A chat cc is creating right now may be followed a moment before DSH has it: keep trying briefly.
        if (error?.code === 'session/not-found' && (this.everUp || Date.now() - this.bornAt > 10000)) { this.emit({ kind: 'gone' }); this.close(); return; }
        if (error?.code === 'session/not-found') this.backoff = 500;
        if (wasUp) this.emit({ kind: 'down', error });
        // Refused or rejected outright (nothing listening, wrong token): whoever waits for the
        // first connection hears it now instead of after the full wait. Retries continue.
        this.lastError = error || null;
        if (!wasUp && (error?.code === 'DSH_AUTH' || (error?.code === 'DSH_OFFLINE' && /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENOTFOUND/.test(String(error.details?.cause))))) {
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
    const values = snapshot.projections?.values || {};
    if (values.inbox) this.inbox = { 'next-turn': [...(values.inbox['next-turn'] || [])], 'next-step': [...(values.inbox['next-step'] || [])] };
    if (typeof values.title === 'string') this.title = values.title;
    if (values.modelSelection) this.modelSelection = values.modelSelection;
    const records = (snapshot.records || []).map(record => record.event).filter(Boolean);
    const first = this.seq < 0;
    // Turn state from the snapshot window; when it shows no turn marker, ask
    // the list below (the follow mounted the session, so its flag is current).
    let open = null;
    for (let i = records.length - 1; i >= 0 && open === null; i--) {
      if (records[i].type === 'turn/end') open = false;
      else if (records[i].type === 'turn/start') open = true;
    }
    const missed = first ? [] : records.filter(event => event.seq > this.seq);
    const gap = !first && records.length > 0 && records[0].seq > this.seq + 1 && Number(snapshot.cursor) > this.seq;
    // Events we missed while disconnected are applied in order; then the base state.
    for (const event of missed) { this.seq = event.seq; this.apply(event, true); }
    this.seq = Math.max(this.seq, Number(snapshot.cursor ?? -1));
    if (open !== null) this.turnOpen = open;
    this.up = true;
    this.everUp = true;
    this.downSince = null;
    this.backoff = 1000;
    this.turnEvents = 0;
    for (const waiter of this.upWaiters.splice(0)) waiter();
    this.emit({ kind: 'up', cursor: this.seq, first });
    if (gap) this.emit({ kind: 'resync' });
    this.emit({ kind: 'state' });
    if (open === null) {
      this.runningHint(this.sessionId).then(running => {
        if (this.stopped || this.turnEvents > 0 || running === this.turnOpen) return;   // a turn event since then is more current
        this.turnOpen = running;
        this.emit({ kind: 'state' });
      }).catch(() => {});
    }
  }

  onEvent(event) {
    if (!event || !Number.isInteger(event.seq) || event.seq <= this.seq) return;
    this.seq = event.seq;
    this.apply(event, false);
  }

  apply(event, replayed) {
    const data = event.data || {};
    let changed = false;
    if (event.type === 'turn/start') { this.turnOpen = true; this.turnEvents = (this.turnEvents || 0) + 1; changed = true; }
    else if (event.type === 'turn/end') { this.turnOpen = false; this.turnEvents = (this.turnEvents || 0) + 1; changed = true; }
    else if (event.type === 'agent/inbox/spliced') {
      const list = this.inbox[data.target];
      if (list) { list.splice(Number(data.start) || 0, Number(data.removedCount) || 0, ...(data.inserted || [])); changed = true; }
    } else if (event.type === 'session/title' && typeof data.title === 'string') this.title = data.title;
    else if (event.type === 'request/header' && data.header?.config?.model) {
      const config = data.header.config;
      this.modelSelection = { ...(this.modelSelection || {}), lastUsed: { provider: config.provider, model: config.model, reasoningEffort: config.reasoningEffort } };
    }
    this.emit({ kind: 'event', event, replayed });
    if (changed) this.emit({ kind: 'state' });
    if (event.type === 'turn/end' && !this.turnOpen && !this.queued()) this.onIdle(this.sessionId);
  }

  queued() { return this.inbox['next-turn'].length + this.inbox['next-step'].length; }

  // Inbox item id of a prompt we sent (requestId = rpcId), while it waits.
  itemFor(requestId) {
    for (const target of ['next-step', 'next-turn']) {
      const item = this.inbox[target].find(entry => ourSource(entry.source) === requestId);
      if (item) return item.id;
    }
    return null;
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

function claudeResult(reason) {
  const kind = reason?.kind;
  if (!kind || kind === 'completed') return { type: 'result', subtype: 'success', is_error: false, result: '' };
  if (kind === 'aborted') return { type: 'result', subtype: 'error_during_execution', is_error: true, result: '' };
  const detail = kind === 'error' ? 'DSH 出错：' + String(reason.error?.message || reason.error?.code || '未知错误').slice(0, 300) : TURN_END_TEXT[kind] || kind;
  return { type: 'result', subtype: 'error_during_execution', is_error: true, result: detail };
}

// createQuery({prompt, options}) for DSH sessions. options: sessionId (DSH id),
// isNew, model ('dsh:<model>'), effort, cwd, abortController, stderr, plus
// the services DshEngine adds (hubs, client, saveImage, remember).
export class DshQuery {
  constructor({ prompt, options, engine }) {
    this.prompt = prompt;
    this.options = options;
    this.engine = engine;
    this.client = engine.client;
    this.sessionId = options.sessionId || options.resume;
    this.out = new Channel();
    this.sent = new Map();          // requestId → { started, ended }
    this.release = null;
    this.hub = null;
    this.closed = false;
    this.attempt = null;
    this.downTimer = null;
    options.abortController?.signal?.addEventListener('abort', () => this.close(), { once: true });
    this.run().catch(error => this.out.fail(error));
  }

  [Symbol.asyncIterator]() { return this; }
  next() { return this.out.next(); }
  return() { this.close(); return Promise.resolve({ value: undefined, done: true }); }

  async run() {
    const { options } = this;
    // A new chat, or one cc started whose creation never went through (retry after DSH was offline).
    if (options.isNew || this.engine.needsCreate(this.sessionId)) {
      try {
        await this.client.rpc('create', { sessionId: this.sessionId, ...(options.cwd ? { cwd: options.cwd } : {}) });
      } catch (error) {
        if (!/exist|duplicate|conflict/i.test(String(error.code) + ' ' + error.message)) throw error;
      }
      this.engine.created(this.sessionId);
    }
    if (this.closed) return;
    this.hub = this.engine.hub(this.sessionId);
    this.release = this.hub.add(item => this.onHub(item));
    if (!(await this.hub.waitUp(15000))) throw new DshError(this.hub.lastError?.code === 'DSH_AUTH' ? 'DSH_AUTH' : 'DSH_OFFLINE');
    if (this.closed) return;
    this.out.push({ type: 'system', subtype: 'init', session_id: this.sessionId, model: options.model || '' });
    await this.selectModel();
    for await (const input of this.prompt) {
      if (this.closed) break;
      await this.send(input);
    }
  }

  async selectModel() {
    const { model, effort, isNew } = this.options;
    if (!isDshModel(model)) return;
    const wanted = model.slice(DSH_PREFIX.length);
    const next = this.hub.modelSelection?.next || this.hub.modelSelection?.lastUsed;
    if (!isNew && next && next.model === wanted && (!effort || next.reasoningEffort === effort)) return;
    try {
      await this.client.rpc('selectModel', { sessionId: this.sessionId, provider: next?.provider || PROVIDER, model: wanted, ...(effort ? { reasoningEffort: effort } : {}) });
      this.hub.modelSelection = { ...(this.hub.modelSelection || {}), next: { provider: next?.provider || PROVIDER, model: wanted, reasoningEffort: effort } };
    } catch (error) {
      this.engine.logger.error?.('dsh selectModel failed', this.sessionId, error.message);
    }
  }

  // An SDK user message (RunManager.userMessage) as a DSH prompt.
  async send(input) {
    const requestId = typeof input.uuid === 'string' ? input.uuid : randomUUID();
    const content = input.message?.content;
    let text = typeof content === 'string' ? content : textOf(content);
    const images = Array.isArray(content) ? content.filter(part => part?.type === 'image' && part.source?.data) : [];
    try {
      if (images.length) {
        const paths = [];
        for (const image of images) paths.push(await this.engine.saveImage(Buffer.from(image.source.data, 'base64'), image.source.media_type));
        text = (text && text !== '请看图片。' ? text + '\n\n' : '') + '（发来的图片已存到 Mac，可以用 view_image 看）\n' + paths.map(p => '- ' + p).join('\n');
      }
      this.sent.set(requestId, { started: false });
      this.engine.remember(this.sessionId, requestId);
      // Running: fold into the current turn at the next step (DSH "steer", like Claude's mid-turn delivery).
      const mode = this.hub.turnOpen ? 'steer' : 'queue';
      await this.client.rpc('prompt', { sessionId: this.sessionId, requestId, content: [{ type: 'text', text: text || '（空消息）' }], mode, clientTimeZone: TIME_ZONE });
      this.lifecycle(requestId, 'queued');
    } catch (error) {
      this.sent.delete(requestId);
      if (!this.started) throw error;          // the first prompt never reached DSH: the run fails with retryText
      this.lifecycle(requestId, 'cancelled');  // a later one goes back to the composer
      this.engine.logger.error?.('dsh prompt failed', this.sessionId, error.message);
    }
  }

  get started() { for (const item of this.sent.values()) if (item.started) return true; return this.produced === true; }

  lifecycle(requestId, state) { this.out.push({ type: 'command_lifecycle', command_uuid: requestId, state, uuid: randomUUID(), session_id: this.sessionId }); }

  onHub(item) {
    if (this.closed) return;
    if (item.kind === 'down') {
      clearTimeout(this.downTimer);
      this.downTimer = setTimeout(() => { if (!this.hub?.up) this.out.fail(new DshError('DSH_OFFLINE')); }, DOWN_FAIL_MS);
      this.downTimer.unref?.();
      return;
    }
    if (item.kind === 'up') { clearTimeout(this.downTimer); return; }
    if (item.kind === 'gone') { this.out.fail(new DshError('session/not-found', '这个 DSH 对话在电脑上找不到了')); return; }
    if (item.kind === 'closed') { this.out.end(); return; }
    if (item.kind === 'stream') { this.onStream(item.frame); return; }
    if (item.kind !== 'event') return;
    const event = item.event;
    const data = event.data || {};
    if (event.type === 'user/message') {
      const requestId = ourSource(data.source);
      const ours = requestId && this.sent.get(requestId);
      if (ours) {
        if (!ours.started) { ours.started = true; this.lifecycle(requestId, 'started'); }
        return;
      }
      if (requestId && this.engine.isOurs(this.sessionId, requestId)) return;   // ours from an earlier run
    }
    if (event.type === 'turn/end') {
      this.attempt = null;
      this.out.push(claudeResult(data.reason));
      for (const [requestId, state] of this.sent) if (state.started) { this.sent.delete(requestId); this.lifecycle(requestId, 'completed'); }
      return;
    }
    const line = dshLine(event);
    if (!line) return;
    this.produced = true;
    this.out.push({ ...line, parent_tool_use_id: null, session_id: this.sessionId });
  }

  onStream(frame) {
    if (!frame) return;
    if (frame.type === 'start') {
      this.attempt = frame.attemptId;
      this.out.push({ type: 'stream_event', event: { type: 'message_start', message: { id: `dsh-${frame.turn ?? 0}-${frame.step ?? 0}` } }, session_id: this.sessionId });
    } else if (frame.type === 'chunk' && frame.attemptId === this.attempt && frame.chunk?.type === 'text-delta' && frame.chunk.text) {
      this.out.push({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: frame.chunk.text } }, session_id: this.sessionId });
    }
  }

  // Stop means stop: cancel the turn and take back our prompts DSH has not
  // taken yet (cancel itself keeps DSH's inbox), so they return to the composer.
  async interrupt(opts) {
    const cancelled = [];
    try { await this.client.rpc('cancel', { sessionId: this.sessionId }, { timeoutMs: 8000 }); }
    catch (error) { if (error.code !== 'session/not-found') this.engine.logger.error?.('dsh cancel failed', this.sessionId, error.message); }
    if (opts?.cancelQueued) {
      for (const [requestId, state] of [...this.sent]) {
        if (state.started) continue;
        const itemId = this.hub?.itemFor(requestId);
        if (!itemId) continue;
        try {
          await this.client.rpc('updateQueue', { sessionId: this.sessionId, itemId, action: { kind: 'remove' } }, { timeoutMs: 8000 });
          this.sent.delete(requestId);
          cancelled.push(requestId);
          this.lifecycle(requestId, 'cancelled');
        } catch (error) {
          if (error.code !== 'session/queue-item-not-found') this.engine.logger.error?.('dsh queue remove failed', this.sessionId, error.message);
        }
      }
    }
    return { still_queued: [], cancelled };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.downTimer);
    this.release?.();
    this.out.end();
  }
}

// The engine RunManager calls for DSH sessions; owns the per-session hubs.
export class DshEngine {
  constructor({ client, saveImage, logger = console, runningHint, meta = null }) {
    this.name = 'dsh';
    this.client = client;
    this.saveImage = saveImage;
    this.logger = logger;
    this.runningHint = runningHint || (async () => false);
    this.meta = meta;
    this.hubs = new Map();
    this.ours = new Map();          // sessionId → Set of requestIds cc sent (bounded)
  }

  // cc records createdAt when it starts a new chat; dshCreated once DSH has it.
  needsCreate(sessionId) {
    const info = this.meta?.get(sessionId);
    return !!info?.createdAt && info.engine === 'dsh' && info.dshCreated !== true;
  }

  created(sessionId) { this.meta?.update(sessionId, { dshCreated: true }); }

  hub(sessionId) {
    let hub = this.hubs.get(sessionId);
    if (!hub || hub.stopped) {
      hub = new DshHub({ client: this.client, sessionId, logger: this.logger, runningHint: this.runningHint });
      const close = hub.close.bind(hub);
      hub.close = () => { close(); if (this.hubs.get(sessionId) === hub) this.hubs.delete(sessionId); };
      this.hubs.set(sessionId, hub);
    }
    return hub;
  }

  remember(sessionId, requestId) {
    let set = this.ours.get(sessionId);
    if (!set) { set = new Set(); this.ours.set(sessionId, set); }
    set.add(requestId);
    if (set.size > 500) set.delete(set.values().next().value);
  }

  isOurs(sessionId, requestId) { return !!this.ours.get(sessionId)?.has(requestId); }

  createQuery({ prompt, options }) { return new DshQuery({ prompt, options, engine: this }); }

  close() { for (const hub of [...this.hubs.values()]) hub.close(); }
}

// --------------------------------------------------------------- list, history, catalog

export const FALLBACK_DSH_MODELS = [
  { value: DSH_PREFIX + 'deepseek-v4-pro', displayName: 'DeepSeek Pro', description: 'DSH · DeepSeek-V4-Pro（电脑上的 DeepSeek，不能直接看图）', efforts: ['off', 'low', 'high', 'max'], engine: 'dsh' },
  { value: DSH_PREFIX + 'deepseek-flash', displayName: 'DeepSeek Flash', description: 'DSH · DeepSeek-V4.1-Flash（快、便宜）', efforts: ['off', 'low', 'high', 'max'], engine: 'dsh' },
];
// The composer bar is narrow on a phone: short names for the known models.
const SHORT_NAMES = { 'deepseek-v4-pro': 'DeepSeek Pro', 'deepseek-flash': 'DeepSeek Flash' };

export class DshSessions {
  constructor({ client, meta, logger = console, onChanged = () => {} }) {
    this.client = client;
    this.meta = meta;
    this.logger = logger;
    this.onChanged = onChanged;
    this.listCache = null;
    this.listAt = 0;
    this.listing = null;
    this.legacy = new Set();
    this.filling = new Set();
    this.fillQueue = [];
    this.fillActive = 0;
    this.models = FALLBACK_DSH_MODELS;
    this.modelsAt = 0;
    this.status = { online: false, checkedAt: 0 };
  }

  async rawList() {
    if (this.listCache && Date.now() - this.listAt < LIST_TTL_MS) return this.listCache;
    if (this.listing) return this.listing;
    this.listing = this.client.rpc('list', {}, { timeoutMs: 15000 }).then(result => {
      this.listCache = Array.isArray(result?.items) ? result.items : [];
      this.listAt = Date.now();
      for (const item of this.listCache) {
        if (item.formatStatus === 'migration-required') this.legacy.add(item.sessionId); else this.legacy.delete(item.sessionId);
      }
      return this.listCache;
    }).finally(() => { this.listing = null; });
    return this.listing;
  }

  // Old-format conversations (written before DSH 0.2): DSH upgrades one in place
  // the first time it is followed or prompted; an upgrade that fails drops it
  // from DSH's sidebar (seen 2026-11-03). cc only reads them (page works on them
  // as they are) and never follows them; a message sent to one upgrades it, as
  // opening it in the VS Code panel would.
  isLegacy(sessionId) { return this.legacy.has(sessionId); }

  // page() needs the newest seq; projections has none for old-format logs, and
  // the page call names it when asked past it.
  async legacyCursor(sessionId) {
    try {
      await this.client.rpc('page', { address: { kind: 'session', sessionId }, throughSeq: 2 ** 31, maxMessages: 1 });
    } catch (error) {
      const match = /past cursor (-?\d+)/.exec(error.message || '');
      if (match) return Number(match[1]);
      throw error;
    }
    throw new DshError('DSH_MIGRATE');
  }

  async cursorOf(sessionId) {
    const projections = await this.client.rpc('projections', { sessionId });
    if (!projections) throw Object.assign(new Error('对话不存在'), { status: 404, code: 'NOT_FOUND' });
    if (projections.kind === 'migration-required') { this.legacy.add(sessionId); return { cursor: await this.legacyCursor(sessionId), values: {} }; }
    return { cursor: Number(projections.asOfSeq), values: projections.values || {} };
  }

  async running(sessionId) {
    this.listAt = 0;
    const items = await this.rawList();
    return !!items.find(item => item.sessionId === sessionId)?.running;
  }

  // The list crosses the ocean (≈230 KB, ≈1.3 s): answer from the last copy at
  // once and refresh behind it; the page hears sessions_changed only when
  // something it shows changed. The very first time, wait a little for it.
  async quickList() {
    if (this.listCache && Date.now() - this.listAt < LIST_TTL_MS) return this.listCache;
    if (this.listCache) {
      const before = this.signature(this.listCache);
      this.rawList().then(items => { if (this.signature(items) !== before) this.changedSoon(); }).catch(() => {});
      return this.listCache;
    }
    const first = this.rawList();
    const timer = new Promise(resolve => setTimeout(() => resolve(null), 4000));
    const items = await Promise.race([first, timer]);
    if (items) return items;
    first.then(() => this.changedSoon()).catch(() => {});
    return [];
  }

  signature(items) {
    return items.map(item => `${item.sessionId}:${item.updatedAt}:${item.running ? 1 : 0}:${item.projections?.values?.title || ''}`).join('|');
  }

  // Top-level sessions as cc session summaries. Titles missing from the list
  // are fetched in the background (projections) and kept in meta.
  async list(includeArchived, activeIds = new Set()) {
    let items;
    try { items = await this.quickList(); } catch (error) { this.logger.error?.('dsh list failed', error.message); return []; }
    const out = [];
    // Newest first, so background title lookups start with what the page shows at the top.
    for (const item of [...items].sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))) {
      if (!isDshId(item.sessionId) || item.parentSessionId || item.origin === 'subagent' || item.blank) continue;
      const info = this.meta.get(item.sessionId);
      if (info.archived && !includeArchived) continue;
      if (info.dshEmpty && !activeIds.has(item.sessionId) && !item.running) continue;
      const values = item.projections?.values || {};
      let title = info.title || (typeof values.title === 'string' && values.title) || info.dshTitle || (info.firstPrompt !== 'DSH 对话' && info.firstPrompt);
      if (typeof values.title === 'string' && values.title && values.title !== info.dshTitle) this.meta.update(item.sessionId, { dshTitle: values.title });
      // No title yet: look it up in the background (again an hour after a lookup that found nothing).
      if (!title && !(info.dshFillTried > Date.now() - 3600 * 1000)) this.queueFill(item.sessionId);
      const selection = values.modelSelection?.next || values.modelSelection?.lastUsed || info.dshSelection;
      const updated = Number(item.updatedAt) || Date.now();
      out.push({
        id: item.sessionId, engine: 'dsh', title: title || 'DSH 对话',
        createdAt: info.createdAt || new Date(updated).toISOString(), updatedAt: new Date(Math.max(updated, info.updatedAt ? Date.parse(info.updatedAt) || 0 : 0)).toISOString(),
        sizeBytes: 0, archived: info.archived === true, running: !!item.running || activeIds.has(item.sessionId),
        ...(selection?.model ? { model: DSH_PREFIX + selection.model } : {}), ...(selection?.reasoningEffort ? { effort: selection.reasoningEffort } : {}),
        ...(item.cwd ? { cwd: item.cwd } : {}),
      });
    }
    return out;
  }

  queueFill(sessionId) {
    if (this.filling.has(sessionId)) return;
    this.filling.add(sessionId);
    this.fillQueue.push(sessionId);
    this.pumpFill();
  }

  pumpFill() {
    while (this.fillActive < 3 && this.fillQueue.length) {
      const sessionId = this.fillQueue.shift();
      this.fillActive++;
      this.fillOne(sessionId).then(patch => {
        this.meta.update(sessionId, patch);
        this.changedSoon();
      }).catch(() => { this.meta.update(sessionId, { dshFillTried: Date.now() }); }).finally(() => { this.filling.delete(sessionId); this.fillActive--; this.pumpFill(); });
    }
  }

  // A title for the list: DSH's own (projections), else the first turn's
  // session/title event or first prompt, read from the start of the log.
  async fillOne(sessionId) {
    const { cursor, values } = await this.cursorOf(sessionId);
    const patch = {};
    const selection = values.modelSelection?.next || values.modelSelection?.lastUsed;
    if (selection) patch.dshSelection = selection;
    if (typeof values.title === 'string' && values.title) return { ...patch, dshTitle: values.title };
    const outline = Array.isArray(values.turnOutline) ? values.turnOutline : [];
    if (outline[0]?.prompt) return { ...patch, firstPrompt: String(outline[0].prompt).replace(/\s+/g, ' ').slice(0, 80) };
    if (cursor < 0) return { ...patch, dshFillTried: Date.now() };
    const result = await this.client.rpc('page', { address: { kind: 'session', sessionId }, throughSeq: cursor, beforeSeq: Math.min(cursor + 1, 80), maxMessages: 60 }, { timeoutMs: 20000 });
    const events = (result?.records || []).map(record => record.event).filter(Boolean);
    let title = null;
    let prompt = null;
    for (const event of events) {
      if (event.type === 'session/title' && typeof event.data?.title === 'string') title = event.data.title;
      if (!prompt && event.type === 'user/message' && event.data?.source?.kind === 'user') prompt = textOf(event.data.content);
    }
    if (title) return { ...patch, dshTitle: title };
    if (prompt) return { ...patch, firstPrompt: prompt.replace(/\s+/g, ' ').slice(0, 80) };
    // The whole log was read and nobody ever wrote in it (old format does not mark these blank): hide it.
    if (cursor < 80 && !events.some(event => event.type === 'user/message' || event.type === 'assistant/message')) return { ...patch, dshEmpty: true };
    return { ...patch, dshFillTried: Date.now() };
  }

  changedSoon() {
    if (this.changedTimer) return;
    this.changedTimer = setTimeout(() => { this.changedTimer = null; this.onChanged(); }, 1500);
    this.changedTimer.unref?.();
  }

  // Newest page when `before` is absent; the cursor is a DSH seq (exclusive).
  async page(sessionId, { limit = 40, before } = {}) {
    const { cursor: throughSeq } = await this.cursorOf(sessionId);
    if (throughSeq < 0) return { items: [], before: null };
    const params = { address: { kind: 'session', sessionId }, throughSeq, maxMessages: Math.max(1, Math.min(120, Number(limit) || 40)) };
    if (before !== undefined && before !== null && before !== '') {
      const value = Number(before);
      if (!Number.isInteger(value) || value < 0) throw Object.assign(new Error('分页参数无效'), { status: 400, code: 'INVALID_REQUEST' });
      params.beforeSeq = value;
    }
    const result = await this.client.rpc('page', params, { timeoutMs: 30000 });
    const events = (result?.records || []).map(record => record.event).filter(Boolean);
    const items = [];
    for (const event of events) { const message = dshMessage(event); if (message) items.push(message); }
    return { items, before: result?.hasMore && events.length ? String(events[0].seq) : null };
  }

  async rename(sessionId, title) {
    await this.client.rpc('rename', { sessionId, title });
    this.meta.update(sessionId, { dshTitle: title, title: null });
    this.listAt = 0;
  }

  async catalog() {
    if (Date.now() - this.modelsAt < 10 * 60 * 1000) return this.models;
    try {
      const result = await this.client.rpc('modelCatalog', {}, { timeoutMs: 8000 });
      const models = [];
      for (const group of result?.groups || []) {
        for (const model of group.models || []) {
          const efforts = (model.reasoning?.efforts || []).map(item => item.id).filter(Boolean);
          models.push({ value: DSH_PREFIX + model.id, displayName: SHORT_NAMES[model.id] || model.name || model.id,
            description: 'DSH · ' + [model.name, model.description].filter(Boolean).join('：'), efforts, engine: 'dsh' });
        }
      }
      const fallbackOrder = FALLBACK_DSH_MODELS.map(item => item.value);
      models.sort((a, b) => fallbackOrder.indexOf(a.value) - fallbackOrder.indexOf(b.value));
      if (models.length) this.models = models;
    } catch (error) { this.logger.error?.('dsh model catalog failed', error.message); }
    this.modelsAt = Date.now();
    return this.models;
  }

  async checkStatus() {
    if (Date.now() - this.status.checkedAt < 10000) return this.status;
    try {
      const { ok, version } = await this.client.ping();
      this.status = { online: ok, version, checkedAt: Date.now() };
    } catch (error) {
      this.status = { online: false, reason: error.code === 'DSH_AUTH' ? 'auth' : 'offline', checkedAt: Date.now() };
    }
    return this.status;
  }
}

// --------------------------------------------------------------- live follow for pages

// For every DSH session a page is subscribed to: messages DSH writes outside
// our runs (the VS Code panel, queued turns) as session_append, and the
// session's state (replying / waiting in the inbox) as session_host, the same
// frames the Claude transcript follow (live.mjs) sends.
export class DshLive {
  constructor({ engine, runs, logger = console, graceMs = 2000, skipFollow = () => false }) {
    this.engine = engine;
    this.runs = runs;
    this.logger = logger;
    this.graceMs = graceMs;
    this.skipFollow = skipFollow;    // old-format conversations: read only, never followed (see DshSessions.isLegacy)
    this.watchers = new Map();
  }

  added(client, sessionId) {
    let w = this.watchers.get(sessionId);
    if (!w) { this.start(sessionId); return; }
    if (w.hostSig !== 'null') client.send({ type: 'session_host', sessionId, host: w.host });
  }

  removed(sessionId) { if (!this.runs.hasSubscriber(sessionId)) this.stop(sessionId); }

  start(sessionId) {
    const w = { sessionId, hub: null, held: [], flushTimer: null, host: null, hostSig: 'null', release: null, stopped: false, restartTimer: null };
    this.watchers.set(sessionId, w);
    Promise.resolve(this.skipFollow(sessionId)).catch(() => false).then(skip => {
      if (w.stopped || skip) return;
      w.hub = this.engine.hub(sessionId);
      w.release = w.hub.add(item => this.onHub(w, item));
      if (w.hub.up) this.sendHost(w);
    });
  }

  onHub(w, item) {
    if (item.kind === 'resync') { this.runs.sendToSubscribers(w.sessionId, { type: 'session_append', sessionId: w.sessionId, messages: [], resync: true }); return; }
    if (item.kind === 'closed') {
      // The follow ended (conversation not found yet, hub retired): try again while a page still shows it.
      this.sendHost(w);
      if (!w.stopped && this.runs.hasSubscriber(w.sessionId)) {
        clearTimeout(w.restartTimer);
        w.restartTimer = setTimeout(() => { if (this.watchers.get(w.sessionId) === w && !w.stopped) { this.stop(w.sessionId); if (this.runs.hasSubscriber(w.sessionId)) this.start(w.sessionId); } }, 3000);
        w.restartTimer.unref?.();
      }
      return;
    }
    if (item.kind === 'state' || item.kind === 'up' || item.kind === 'down') { this.sendHost(w); return; }
    if (item.kind !== 'event') return;
    const event = item.event;
    const requestId = event.type === 'user/message' ? ourSource(event.data?.source) : null;
    if (requestId && this.engine.isOurs(w.sessionId, requestId)) return;        // the browser shows our prompts itself
    const message = dshMessage(event);
    if (!message || event.type === 'turn/end') return;                           // outcomes show on the run / history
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
      if (!this.runs.wasDelivered(w.sessionId, message.id)) out.push(message);
    }
    if (out.length) this.runs.sendToSubscribers(w.sessionId, { type: 'session_append', sessionId: w.sessionId, messages: out });
    if (w.held.length) {
      w.flushTimer = setTimeout(() => this.flush(w), Math.max(10, w.held[0].due - now));
      w.flushTimer.unref?.();
    }
  }

  sendHost(w) {
    const hub = w.hub;
    const host = hub?.up ? { busy: hub.turnOpen, turnOpen: hub.turnOpen, backgroundTasks: 0, windows: ['dsh'], engine: 'dsh', queued: hub.inbox['next-turn'].length,
      queuedItems: hub.inbox['next-turn'].slice(0, 20).map(item => ({ id: item.id, text: textOf(item.content).slice(0, 200) })) } : null;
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

  close() { for (const sessionId of [...this.watchers.keys()]) this.stop(sessionId); }
}
