// Runs: one Claude process per user turn. Every completed event is
// appended to a per-run log on disk, so a reconnecting browser can replay
// everything it missed no matter how long it was away.
//
// Background work (2026-10-30): when a turn ends while the process still has
// background tasks (subagents, background shells, monitors), the process is
// kept alive instead of being closed CLEANUP_MS after the result. The run
// stays open, later turns that those tasks trigger stream into the same run,
// and a message sent meanwhile goes straight into the same process (shown as
// `user_input`). The process is closed once a turn ends with nothing left in
// the background, when the CLI reports it is idle, or after the grace /
// safety timers below. Applies to both personal and employee workspaces
// (2026-11-21: employees can also run parallel subagents).
//
// Send while running (2026-11-15, personal mode, `steer`): like the desktop
// VS Code panel, a message typed while Claude is working goes straight into
// the running process instead of waiting in this service until the turn ends.
// Each prompt carries a uuid and origin {kind:'human'}; the CLI (2.1.325)
// queues it and folds it into the current turn at the next tool boundary, or
// starts the next turn with it if the current one is already finishing. Its
// `command_lifecycle` frames (queued → started → completed / cancelled) tell
// the browser when Claude has actually seen the message, and the run stays
// open while a prompt is still waiting for its turn. Stop interrupts with
// cancelQueued, so prompts Claude never saw come back to the composer.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { normalizeEntry, imageAt, isSessionId } from './history.mjs';
import { isDshId, isDshModel, newDshId, DSH_ERROR_TEXT } from './dsh.mjs';
import { isAgyId, isAgyModel, newAgyId, AGY_ERROR_TEXT } from './agy.mjs';

// Claude conversations use the transcript's UUID; DSH conversations DSH's own `session-<uuid>`;
// Antigravity conversations `agy-<uuid>` (2026-11-21).
export const isAnySessionId = id => isSessionId(id) || isDshId(id) || isAgyId(id);

const KEEP_FINISHED_MS = 10 * 60 * 1000;
const SEND_TTL_MS = 60 * 60 * 1000;
const MEMORY_EVENTS = 3000;
const CLEANUP_MS = 2000;
const STOP_GRACE_MS = 6000;
const BG_GRACE_MS = 2 * 60 * 1000;          // background emptied but no new turn began: close after this
const BG_MAX_SILENT_MS = 6 * 3600 * 1000;   // kept alive and nothing at all arrived for this long: close
const DELIVERED_PER_SESSION = 5000;         // message ids our runs pushed, so the live follow skips them
const PROMPT_COMPARE = 4000;
const NEXT_TURN_MS = 90 * 1000;             // a turn ended with prompts still queued in the CLI: wait this long for the next turn
const DROPPED = new Set(['cancelled', 'discarded', 'refused']);

function samePrompt(sent, written) {
  return sent.trim().slice(0, PROMPT_COMPARE) === written.trim().slice(0, PROMPT_COMPARE);
}

export const ERROR_TEXT = {
  DEVICE_OFFLINE: '你的 Mac 离线了。请确认 Mac 开机联网、连接器在运行，再发一次。',
  BINDING_CHANGED: '工作区绑定的 Mac 变了，请重新发送。',
  RUNTIME_BUSY: '同时运行的任务已满，稍等一会儿再发。',
  CAPACITY_UNAVAILABLE: '服务器内存暂时不够，稍等一会儿再发。',
  AUTH_UNAVAILABLE: '公司的 Claude 登录暂时不可用，请联系管理员。',
  AUTH_EXPIRED: '本轮使用的 Claude 登录凭据已失效，任务已停止。请在当前对话继续；若仍失败，请联系管理员。',
  WORKSPACE_DISABLED: '这个工作区已停用，请联系管理员。',
  RUNTIME_UNAVAILABLE: '运行服务暂时不可用，稍后再试。',
  SERVER_RESTARTED: '服务重启，这次任务中断了。可以点「继续」接着做。',
  RUN_FAILED: '任务出错了。',
  ...DSH_ERROR_TEXT,
  ...AGY_ERROR_TEXT,
};

// Only use this on SDK error fields / result errors / process diagnostics.
// A normal assistant response may quote an OAuth error without failing itself.
function isAuthFailure(error, stderr = '') {
  const status = error?.status ?? error?.statusCode ?? error?.status_code;
  if (Number(status) === 401) return true;
  const text = [stderr, error?.message, error?.error?.message, error?.code, error?.type,
    typeof error === 'string' ? error : ''].filter(value => typeof value === 'string').join('\n');
  return /\b(?:authentication_failed|authentication_error|invalid_api_key|AUTH_EXPIRED|AUTH_UNAVAILABLE)\b/i.test(text)
    || /\b(?:API\s+Error|HTTP(?:\s+Error)?|status(?:\s+code)?)\s*:?\s*401\b/i.test(text)
    || /\bOAuth\b[^\n]{0,200}\b(?:revoked|expired|invalid)\b|\b(?:revoked|expired|invalid)\b[^\n]{0,100}\b(?:OAuth|access token|bearer token)\b/i.test(text)
    || /(?:OAuth|访问令牌|登录令牌)[^\n]{0,100}(?:已被撤销|已撤销|过期|失效|无效)/i.test(text);
}

export function mapFailure(error, stderr = '') {
  if (typeof error?.code === 'string' && DSH_ERROR_TEXT[error.code]) return { code: error.code, message: DSH_ERROR_TEXT[error.code] };
  if (typeof error?.code === 'string' && AGY_ERROR_TEXT[error.code]) return { code: error.code, message: AGY_ERROR_TEXT[error.code] };
  const text = String(stderr || '') + '\n' + String(error?.message || '');
  const match = text.match(/\b(DEVICE_OFFLINE|BINDING_CHANGED|RUNTIME_BUSY|CAPACITY_UNAVAILABLE|AUTH_UNAVAILABLE|AUTH_EXPIRED|WORKSPACE_DISABLED|UNKNOWN_WORKSPACE|UNAUTHORIZED_RUNTIME)\b/);
  if (match) {
    const code = match[1] === 'UNKNOWN_WORKSPACE' ? 'WORKSPACE_DISABLED' : match[1] === 'UNAUTHORIZED_RUNTIME' ? 'RUNTIME_UNAVAILABLE' : match[1];
    return { code, message: ERROR_TEXT[code] };
  }
  if (isAuthFailure(error, stderr)) return { code: 'AUTH_EXPIRED', message: ERROR_TEXT.AUTH_EXPIRED };
  if (/Employee runtime unavailable/.test(text)) return { code: 'RUNTIME_UNAVAILABLE', message: ERROR_TEXT.RUNTIME_UNAVAILABLE };
  const detail = (String(error?.message || '').split('\n')[0] || '').slice(0, 300);
  return { code: 'RUN_FAILED', message: ERROR_TEXT.RUN_FAILED + (detail ? '（' + detail + '）' : '') };
}

class InputQueue {
  constructor() { this.items = []; this.waiters = []; this.closed = false; }
  push(item) {
    if (this.closed) return false;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false }); else this.items.push(item);
    return true;
  }
  close() {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise(resolve => this.waiters.push(resolve));
      },
      return: () => { this.close(); return Promise.resolve({ value: undefined, done: true }); },
    };
  }
}

const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

export class RunManager {
  constructor({ stateDir, engine, buildOptions, meta, uploads, logger = console, cleanupMs = CLEANUP_MS, stopGraceMs = STOP_GRACE_MS,
    bgGraceMs = BG_GRACE_MS, bgMaxSilentMs = BG_MAX_SILENT_MS, steer = false, nextTurnMs = NEXT_TURN_MS, dshEngine = null, agyEngine = null }) {
    this.engine = engine;
    this.dshEngine = dshEngine;      // DSH conversations (personal mode, when the Mac bridge is configured)
    this.agyEngine = agyEngine;      // Antigravity conversations (personal mode, when the Mac agy bridge is configured)
    this.steer = steer === true;
    this.nextTurnMs = nextTurnMs;
    this.buildOptions = buildOptions;
    this.meta = meta;
    this.uploads = uploads;
    this.logger = logger;
    this.cleanupMs = cleanupMs;
    this.stopGraceMs = stopGraceMs;
    this.bgGraceMs = bgGraceMs;
    this.bgMaxSilentMs = bgMaxSilentMs;
    this.runDir = path.join(stateDir, 'runs');
    this.liveDir = path.join(stateDir, 'live-images');
    fs.mkdirSync(this.runDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.liveDir, { recursive: true, mode: 0o700 });
    this.runs = new Map();       // sessionId -> run (active or recently finished)
    this.sends = new Map();      // clientSendId -> { ack, at }
    this.clients = new Set();
    this.delivered = new Map();  // sessionId -> Set of Message ids our runs pushed as `message` events
    this.subListeners = [];      // (kind: 'add' | 'remove', client, sessionId) — live.mjs / DshLive follow subscribed sessions
    this.startedAt = new Date().toISOString();
    this.shuttingDown = false;
    this.recoverInterrupted();
    this.prune();
  }

  // --- persistence -------------------------------------------------------
  logFile(runId) { return path.join(this.runDir, runId + '.jsonl'); }

  recoverInterrupted() {
    const now = Date.now();
    let names = [];
    try { names = fs.readdirSync(this.runDir); } catch {}
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const file = path.join(this.runDir, name);
      let info;
      try { info = fs.statSync(file); } catch { continue; }
      if (now - info.mtimeMs > 24 * 3600 * 1000) { fs.rmSync(file, { force: true }); continue; }
      const events = this.readLog(file);
      if (!events.length) continue;
      const last = events[events.length - 1];
      const { sessionId, runId } = events[0];
      if (last.event.kind !== 'run_finished') {
        const line = { seq: last.seq + 1, sessionId, runId, event: { kind: 'run_finished', ts: new Date().toISOString(), outcome: 'interrupted', error: { code: 'SERVER_RESTARTED', message: ERROR_TEXT.SERVER_RESTARTED } } };
        fs.appendFileSync(file, JSON.stringify(line) + '\n');
        events.push(line);
      }
      if (now - info.mtimeMs < KEEP_FINISHED_MS && !this.runs.has(sessionId)) {
        const started = events[0].event.ts || new Date(info.mtimeMs).toISOString();
        this.runs.set(sessionId, { sessionId, runId, state: 'finished', startedAt: started, seq: events[events.length - 1].seq,
          events: events.slice(-MEMORY_EVENTS), eventsComplete: events.length <= MEMORY_EVENTS, finishedAt: info.mtimeMs, subscribers: new Set() });
      }
    }
  }

  readLog(file) {
    try {
      return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    } catch { return []; }
  }

  prune() {
    const now = Date.now();
    for (const [id, value] of this.sends) if (now - value.at > SEND_TTL_MS) this.sends.delete(id);
    for (const [sessionId, run] of this.runs) if (run.state === 'finished' && now - run.finishedAt > KEEP_FINISHED_MS) this.runs.delete(sessionId);
    for (const sessionId of this.delivered.keys()) if (!this.runs.has(sessionId)) this.delivered.delete(sessionId);
    try {
      for (const name of fs.readdirSync(this.liveDir)) {
        const file = path.join(this.liveDir, name);
        if (now - fs.statSync(file).mtimeMs > 24 * 3600 * 1000) fs.rmSync(file, { force: true });
      }
    } catch {}
    clearTimeout(this.pruneTimer);
    this.pruneTimer = setTimeout(() => this.prune(), 60000);
    this.pruneTimer.unref?.();
  }

  // --- clients -----------------------------------------------------------
  addClient(client) {
    client.subs = new Set();
    this.clients.add(client);
    client.send({ type: 'welcome', protocol: 1, serverStartedAt: this.startedAt, runs: this.runStates() });
  }
  removeClient(client) {
    this.clients.delete(client);
    for (const sessionId of client.subs || []) this.notifySubs('remove', client, sessionId);
  }

  // --- subscriptions seen by the live transcript follow ---------------------
  watchSubscriptions(listener) { this.subListeners.push(listener); }
  notifySubs(kind, client, sessionId) {
    for (const listener of this.subListeners) {
      try { listener(kind, client, sessionId); } catch (error) { this.logger.error('subscription listener failed', error.message); }
    }
  }
  addSub(client, sessionId) {
    if (!client.subs) client.subs = new Set();
    if (client.subs.has(sessionId)) return;
    client.subs.add(sessionId);
    this.notifySubs('add', client, sessionId);
  }
  hasSubscriber(sessionId) {
    for (const client of this.clients) if (client.subs?.has(sessionId)) return true;
    return false;
  }
  sendToSubscribers(sessionId, frame) {
    for (const client of this.clients) if (client.subs?.has(sessionId)) client.send(frame);
  }
  // True when one of our runs already pushed this message (same transcript uuid).
  wasDelivered(sessionId, id) { return !!this.delivered.get(sessionId)?.has(id); }
  noteDelivered(sessionId, id) {
    let ids = this.delivered.get(sessionId);
    if (!ids) { ids = new Set(); this.delivered.set(sessionId, ids); }
    ids.add(id);
    if (ids.size > DELIVERED_PER_SESSION) ids.delete(ids.values().next().value);
  }
  // A transcript user line that is the prompt of this session's latest run:
  // the browser already shows it from run_started / user_input. Each prompt
  // is matched once, so the same words sent later from VS Code still show.
  takePrompt(sessionId, message) {
    const run = this.runs.get(sessionId);
    if (!run?.prompts?.length || message.role !== 'user' || (message.ts && message.ts < run.startedAt)) return false;
    const written = message.blocks.filter(block => block.type === 'text').map(block => block.text).join('\n');
    if (!written.trim()) return false;
    const index = run.prompts.findIndex(sent => samePrompt(sent, written));
    if (index < 0) return false;
    run.prompts.splice(index, 1);
    return true;
  }

  runStates() {
    return [...this.runs.values()].filter(run => run.state !== 'finished').map(run => ({
      sessionId: run.sessionId, runId: run.runId, state: run.state, startedAt: run.startedAt, lastSeq: run.seq }));
  }
  activeRun(sessionId) { const run = this.runs.get(sessionId); return run && run.state !== 'finished' ? run : null; }
  broadcast(frame) { for (const client of this.clients) client.send(frame); }
  broadcastRuns() { this.broadcast({ type: 'runs', runs: this.runStates() }); }

  subscribe(client, { sessionId, runId, afterSeq }) {
    if (!isAnySessionId(sessionId)) return;
    this.addSub(client, sessionId);
    const run = this.runs.get(sessionId);
    if (!run) return;
    const from = run.runId === runId && Number.isInteger(afterSeq) ? afterSeq : 0;
    const events = run.eventsComplete ? run.events : this.readLog(this.logFile(run.runId));
    for (const line of events) if (line.seq > from) client.send({ type: 'run_event', sessionId, runId: run.runId, seq: line.seq, event: line.event });
  }
  hello(client, subscriptions) {
    const previous = client.subs || new Set();
    client.subs = new Set();
    for (const item of Array.isArray(subscriptions) ? subscriptions.slice(0, 50) : []) this.subscribe(client, item || {});
    for (const sessionId of previous) if (!client.subs.has(sessionId)) this.notifySubs('remove', client, sessionId);
  }
  unsubscribe(client, sessionId) {
    if (!client.subs?.delete(sessionId)) return;
    this.notifySubs('remove', client, sessionId);
  }

  emit(run, event, persist = true) {
    let seq = null;
    if (event.kind === 'message' && event.message?.id) this.noteDelivered(run.sessionId, event.message.id);
    if (persist) {
      seq = ++run.seq;
      const line = { seq, sessionId: run.sessionId, runId: run.runId, event };
      try { fs.appendFileSync(this.logFile(run.runId), JSON.stringify(line) + '\n', { mode: 0o600 }); } catch (error) { this.logger.error('run log write failed', error.message); }
      run.events.push(line);
      if (run.events.length > MEMORY_EVENTS) { run.events.splice(0, run.events.length - MEMORY_EVENTS); run.eventsComplete = false; }
    }
    const frame = { type: 'run_event', sessionId: run.sessionId, runId: run.runId, seq, event };
    for (const client of this.clients) if (client.subs.has(run.sessionId)) client.send(frame);
  }

  // --- sending -----------------------------------------------------------
  async send(client, frame) {
    const reply = ack => { client.send({ type: 'send_ack', clientSendId: frame.clientSendId, ...ack }); return ack; };
    if (typeof frame.clientSendId !== 'string' || frame.clientSendId.length > 100) return reply({ ok: false, code: 'INVALID_REQUEST', message: '请求格式不对，请刷新页面再试。' });
    const previous = this.sends.get(frame.clientSendId);
    if (previous) return reply(previous.ack);
    if (this.shuttingDown) return reply({ ok: false, code: 'SERVER_RESTARTED', message: '服务正在更新，几秒后再发。' });
    const text = typeof frame.text === 'string' ? frame.text : '';
    const uploadIds = Array.isArray(frame.uploads) ? frame.uploads.filter(id => typeof id === 'string').slice(0, 20) : [];
    if (!text.trim() && !uploadIds.length) return reply({ ok: false, code: 'INVALID_REQUEST', message: '消息是空的。' });
    if (text.length > 200000) return reply({ ok: false, code: 'INVALID_REQUEST', message: '消息太长了。' });
    const isNew = frame.sessionId === null || frame.sessionId === undefined;
    if (!isNew && !isAnySessionId(frame.sessionId)) return reply({ ok: false, code: 'INVALID_REQUEST', message: '对话不存在。' });
    // A new chat with a DSH model becomes a DSH conversation (DSH accepts the id we propose);
    // with an Antigravity model an Antigravity one (its hub takes the id we choose, too).
    const dsh = isNew ? isDshModel(frame.model) : isDshId(frame.sessionId);
    const agy = isNew ? isAgyModel(frame.model) : isAgyId(frame.sessionId);
    if (dsh && !this.dshEngine) return reply({ ok: false, code: 'DSH_OFFLINE', message: '这里没有接入 DSH。' });
    if (agy && !this.agyEngine) return reply({ ok: false, code: 'AGY_OFFLINE', message: '这里没有接入反重力。' });
    const sessionId = isNew ? (dsh ? newDshId() : agy ? newAgyId() : randomUUID()) : frame.sessionId;
    let attachments;
    try { attachments = this.uploads.resolve(uploadIds); }
    catch (error) { return reply({ ok: false, code: error.code || 'INVALID_REQUEST', message: error.message }); }
    const model = typeof frame.model === 'string' && frame.model.length < 100 ? frame.model : undefined;
    const effort = typeof frame.effort === 'string' && frame.effort.length < 20 ? frame.effort : undefined;
    const input = { text, attachments, model, effort, clientSendId: frame.clientSendId };
    const metaPatch = { model, effort, updatedAt: new Date().toISOString() };
    if (isNew) {
      metaPatch.createdAt = new Date().toISOString();
      if (text.trim()) metaPatch.firstPrompt = text.trim().replace(/\s+/g, ' ').slice(0, 80);
      if (dsh) metaPatch.engine = 'dsh';
      if (agy) metaPatch.engine = 'agy';
    }
    this.meta.update(sessionId, metaPatch);

    const current = this.runs.get(sessionId);
    let ack;
    if (this.steer && current && current.state !== 'finished' && this.canSteer(current)) {
      // Desktop behaviour: straight into the running process; the CLI folds it
      // into the current turn at the next tool boundary (or runs it next).
      this.feed(current, input);
      ack = { ok: true, sessionId, runId: current.runId, queued: false, steered: true };
    } else if (current && current.state !== 'finished' && this.canFeed(current)) {
      // The process is being kept alive for background work: a second process
      // on the same session would fight over the transcript, so feed this one.
      this.feed(current, input);
      ack = { ok: true, sessionId, runId: current.runId, queued: false };
    } else if (current && current.state !== 'finished') {
      // A new query re-reads the supervisor's latest credential. Never keep a
      // user turn in a process whose environment can contain a revoked token.
      current.followUps.push(input);
      ack = { ok: true, sessionId, runId: current.runId, queued: true };
    } else {
      const run = this.start(sessionId, isNew, input);
      ack = { ok: true, sessionId, runId: run.runId, queued: false };
    }
    this.sends.set(frame.clientSendId, { ack, at: Date.now() });
    this.addSub(client, sessionId);
    return reply(ack);
  }

  // The prompt text exactly as Claude receives it (and writes it to the transcript).
  promptText({ text, attachments }) {
    const files = attachments.filter(a => a.kind === 'file');
    let body = text;
    if (files.length) {
      body += (body ? '\n\n' : '') + '（附件已保存到我的 Mac 工作文件夹，可以用工具读取）\n' + files.map(f => '- ' + f.macPath).join('\n');
    }
    return attachments.some(a => a.kind === 'image') ? body || '请看图片。' : body;
  }

  userMessage(input) {
    const images = input.attachments.filter(a => a.kind === 'image');
    const body = this.promptText(input);
    const content = images.length
      ? [...images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: this.uploads.read(image.id).toString('base64') } })),
         { type: 'text', text: body }]
      : body;
    const message = { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: '' };
    // uuid: the CLI reports this prompt's command_lifecycle under it. origin human:
    // without it a prompt folded in mid-turn is rendered beside the tool result
    // and the model may treat it as text from the tool (tested 2026-11-15).
    if (this.steer && input.uuid) Object.assign(message, { uuid: input.uuid, origin: { kind: 'human' } });
    return message;
  }

  uploadsInfo(input) { return input.attachments.map(a => ({ name: a.name, kind: a.kind })); }

  // Remember a prompt we handed to the CLI until it reports the prompt's fate.
  track(run, input, first = false) {
    if (!this.steer) return;
    input.uuid = randomUUID();
    run.inflight.set(input.uuid, { clientSendId: input.clientSendId, text: input.text, uploads: this.uploadsInfo(input), state: 'queued', first });
  }

  queuedInputs(run) {
    // A CLI that never reports a prompt's fate: nothing to wait for (old behaviour, close after the reply).
    if (run.lifecycle !== 'yes') return 0;
    let count = 0;
    if (run.inflight) for (const item of run.inflight.values()) if (item.state === 'queued') count++;
    return count;
  }

  // Without lifecycle reports, a prompt handed to the CLI counts as delivered once a turn ends.
  assumeDelivered(run) {
    if (run.lifecycle === 'yes' || !run.inflight) return;
    for (const [uuid, item] of run.inflight) {
      if (!item.first && item.state === 'queued') this.emit(run, { kind: 'input_state', uuid, ...(item.clientSendId ? { clientSendId: item.clientSendId } : {}), state: 'delivered' });
    }
    run.inflight.clear();
  }

  // command_lifecycle from the CLI (or a replayed user message) for one of our prompts.
  lifecycle(run, uuid, state) {
    run.lifecycle = 'yes';
    const item = run.inflight?.get(uuid);
    if (!item) return;
    const base = { kind: 'input_state', uuid, ...(item.clientSendId ? { clientSendId: item.clientSendId } : {}), ...(item.first ? { first: true } : {}) };
    if (state === 'started' || state === 'completed') {
      if (item.state !== 'started') {
        item.state = 'started';
        this.emit(run, { ...base, state: 'delivered' });
      }
      if (state === 'completed') run.inflight.delete(uuid);
      if (state === 'started' && run.nextTimer) { clearTimeout(run.nextTimer); run.nextTimer = null; }
    } else if (DROPPED.has(state)) {
      run.inflight.delete(uuid);
      this.emit(run, { ...base, state: 'cancelled', text: item.text, uploads: item.uploads });
      this.settleIfIdle(run);
    }
  }

  // A turn ended earlier and nothing is waiting any more: close as afterTurn would.
  settleIfIdle(run) {
    if (run.state === 'finished' || run.closing || run.turnOpen || !run.resultReceived) return;
    if (this.queuedInputs(run) || this.liveTasks(run)) return;
    this.closeRun(run);
  }

  // After a turn ended with prompts still queued, the CLI starts the next turn
  // on its own. If it never does, give the prompts back instead of hanging.
  armNext(run) {
    clearTimeout(run.nextTimer);
    run.nextTimer = setTimeout(() => {
      run.nextTimer = null;
      if (run.state === 'finished' || run.turnOpen) return;
      this.dropQueued(run, 'lost');
      this.settleIfIdle(run);
    }, this.nextTurnMs);
    run.nextTimer.unref?.();
  }

  // Prompts the CLI never took: hand them back to the browser (composer).
  dropQueued(run, state) {
    if (!run.inflight || run.lifecycle !== 'yes') return;   // unknown fate: do not hand back what may have been read
    for (const [uuid, item] of run.inflight) {
      if (item.state !== 'queued' || (item.first && !run.produced)) continue;   // a first prompt that never ran comes back as retryText
      run.inflight.delete(uuid);
      this.emit(run, { kind: 'input_state', uuid, ...(item.clientSendId ? { clientSendId: item.clientSendId } : {}), ...(item.first ? { first: true } : {}),
        state, text: item.text, uploads: item.uploads });
    }
  }

  start(sessionId, isNew, input) {
    const runId = randomUUID();
    const run = {
      sessionId, runId, state: 'starting', startedAt: new Date().toISOString(), seq: 0, events: [], eventsComplete: true,
      input: new InputQueue(), inputClosed: false, followUps: [], stderr: '', produced: false,
      firstText: input.text, abort: new AbortController(), query: null, outcome: null, error: null, apiMessageId: null,
      resultReceived: false, authFailure: null,
      prompts: [this.promptText(input)],   // our prompts not yet seen in the transcript (live follow skips them)
      // Background work: turnOpen = a turn is in progress; keepAlive = a turn
      // ended with background tasks still live; closing = we decided to end.
      turnOpen: true, keepAlive: false, closing: false,
      bg: { known: false, live: [], started: new Set(), ended: new Set() }, graceTimer: null, silentTimer: null,
      // Send while running: our prompts the CLI has not finished with (uuid → item).
      inflight: new Map(), nextTimer: null,
      lifecycle: 'unknown',   // 'yes' once the CLI reports command_lifecycle (msg_lifecycle_v1)
    };
    this.runs.set(sessionId, run);
    this.track(run, input, true);
    this.emit(run, { kind: 'run_started', ts: run.startedAt, clientSendId: input.clientSendId, text: input.text, uploads: this.uploadsInfo(input) });
    run.input.push(this.userMessage(input));
    try {
      const dsh = isDshId(sessionId);
      const agy = isAgyId(sessionId);
      const options = this.buildOptions({
        sessionId, isNew, model: input.model, effort: input.effort, abortController: run.abort, dsh, agy,
        ...(agy ? { firstText: input.text } : {}),
        stderr: data => {
          if (run.state === 'finished') return;
          run.stderr = (run.stderr + data).slice(-16384);
          if (isAuthFailure(null, run.stderr)) this.failAuth(run);
        },
      });
      run.query = (dsh ? this.dshEngine : agy ? this.agyEngine : this.engine).createQuery({ prompt: run.input, options });
    } catch (error) {
      queueMicrotask(() => {
        if (isAuthFailure(error, run.stderr)) this.failAuth(run);
        else this.finish(run, 'error', mapFailure(error, run.stderr));
      });
      this.broadcastRuns();
      return run;
    }
    this.broadcastRuns();
    this.broadcast({ type: 'sessions_changed' });
    if (run.state === 'finished') this.terminate(run);
    else this.consume(run);
    return run;
  }

  closeInput(run) {
    if (run.inputClosed) return;
    run.inputClosed = true;
    run.input.close();
  }

  terminate(run) {
    // A synchronous auth diagnostic can arrive before the SDK consumes the
    // initial prompt. Do not leave that prompt available after cancellation.
    run.input.items.length = 0;
    this.closeInput(run);
    try { run.abort.abort(); } catch {}
    if (run.queryClosed || !run.query) return;
    run.queryClosed = true;
    try { Promise.resolve(run.query.close?.()).catch(() => {}); } catch {}
  }

  failAuth(run) {
    if (run.state === 'finished' || run.authFailure || this.runs.get(run.sessionId) !== run) return;
    run.authFailure = { code: 'AUTH_EXPIRED', message: ERROR_TEXT.AUTH_EXPIRED };
    run.error = run.authFailure;
    // The failed request is never replayed automatically. Queued requests are
    // still present in the browser, where run_finished makes them retryable.
    run.followUps = [];
    this.terminate(run);
    this.finish(run, 'error', run.authFailure);
  }

  finishAfterCleanup(run) {
    if (run.state === 'finished' || run.cleanupTimer) return;
    run.cleanupTimer = setTimeout(() => {
      this.terminate(run);
      this.finish(run, run.stopRequested ? 'stopped' : run.error ? 'error' : 'completed', run.stopRequested ? null : run.error);
    }, this.cleanupMs);
    run.cleanupTimer.unref?.();
  }

  liveImage(run, obj) {
    let counter = 0;
    return blockPath => {
      const image = imageAt(obj, blockPath);
      if (!image) return null;
      const name = `${run.runId}-${run.seq + 1}-${counter++}.${EXT[image.mediaType] || 'bin'}`;
      try { fs.writeFileSync(path.join(this.liveDir, name), image.data, { mode: 0o600 }); } catch { return null; }
      return 'l.' + name;
    };
  }

  handle(run, message) {
    if (run.state === 'finished' || this.runs.get(run.sessionId) !== run || !message || typeof message !== 'object') return;
    if (message.type === 'system' && message.subtype === 'api_error' && !message.parent_tool_use_id && !message.isReplay
        && isAuthFailure(message.error)) {
      this.failAuth(run);
      return;
    }
    if (message.type === 'assistant' && !message.parent_tool_use_id && !message.isReplay
        && (message.error === 'authentication_failed'
          || ((message.error || message.isApiErrorMessage) && isAuthFailure({
            code: message.error,
            message: Array.isArray(message.message?.content)
              ? message.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
              : message.message?.content,
          })))) {
      this.failAuth(run);
      return;
    }
    if (this.steer && message.type === 'command_lifecycle') {
      if (typeof message.command_uuid === 'string') this.lifecycle(run, message.command_uuid, message.state);
      return;
    }
    if (this.steer && message.type === 'user' && message.isReplay && typeof message.uuid === 'string' && run.inflight?.has(message.uuid)) {
      this.lifecycle(run, message.uuid, 'started');     // CLIs without lifecycle frames still replay what they take
      return;
    }
    if (run.closing) return;
    if (run.keepAlive) this.armSilent(run);
    if (message.type === 'system' && this.trackBackground(run, message)) return;
    if (message.type === 'system' && message.subtype === 'init') {
      if (run.state === 'starting') { run.state = 'running'; this.broadcastRuns(); }
      // CLIs that report each prompt's fate say so here; without it we cannot wait for one.
      if (Array.isArray(message.capabilities) && run.lifecycle !== 'yes') run.lifecycle = message.capabilities.includes('msg_lifecycle_v1') ? 'yes' : 'no';
      return;
    }
    // Output after a result while kept alive: a turn the background work started.
    if (!run.turnOpen && !message.parent_tool_use_id && !message.isReplay
        && (message.type === 'stream_event' || message.type === 'assistant')) this.openTurn(run);
    if (message.type === 'stream_event') {
      const event = message.event || {};
      if (message.parent_tool_use_id) return;
      if (event.type === 'message_start') run.apiMessageId = event.message?.id || null;
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta' && event.delta.text) {
        this.emit(run, { kind: 'delta', apiMessageId: run.apiMessageId, text: event.delta.text }, false);
      }
      return;
    }
    if ((message.type === 'assistant' || message.type === 'user') && !message.parent_tool_use_id && !message.isReplay) {
      const obj = { type: message.type, uuid: message.uuid, timestamp: new Date().toISOString(), message: message.message };
      // Antigravity steps carry no picture data: their image blocks point at the Mac copy (see agy.mjs).
      const agyRefs = message.agyRefs;
      const imageRef = agyRefs ? blockPath => (blockPath in agyRefs.refs ? `a.${agyRefs.uuid}.${agyRefs.step}.${agyRefs.refs[blockPath]}` : null) : this.liveImage(run, obj);
      const normalized = normalizeEntry(obj, imageRef);
      if (normalized) {
        if (!normalized.id) normalized.id = 'live-' + run.runId + '-' + (run.seq + 1);
        run.produced = true;
        if (run.state === 'starting') { run.state = 'running'; this.broadcastRuns(); }
        this.emit(run, { kind: 'message', message: normalized });
      }
      return;
    }
    if (message.type === 'system' && message.subtype === 'compact_boundary') {
      this.emit(run, { kind: 'message', message: { id: message.uuid || 'compact-' + run.seq, role: 'system', ts: new Date().toISOString(), blocks: [{ type: 'notice', text: '上下文已压缩（之前的对话由 Claude 自动总结）' }] } });
      return;
    }
    if (message.type === 'result') {
      run.resultReceived = true;
      run.turnOpen = false;
      if (message.is_error && !run.stopRequested) {
        const detail = typeof message.result === 'string' ? message.result : (message.errors || []).join('；') || message.subtype;
        if (isAuthFailure(detail, run.stderr)) { this.failAuth(run); return; }
        run.error = mapFailure(new Error(detail || 'error'), run.stderr);
      }
      this.afterTurn(run);
    }
  }

  // --- background work -----------------------------------------------------
  // Returns true when the system message was a background-task bookkeeping
  // message (nothing to show in the transcript).
  trackBackground(run, message) {
    const bg = run.bg;
    switch (message.subtype) {
      case 'background_tasks_changed':
        if (!Array.isArray(message.tasks)) return true;
        bg.known = true;
        bg.live = message.tasks.filter(task => task && task.task_id && !task.ambient).map(task => task.task_id);
        this.checkBackground(run);
        return true;
      case 'task_started':
        if (message.task_id) bg.started.add(message.task_id);
        return true;
      case 'task_notification':
        if (message.task_id) bg.ended.add(message.task_id);
        this.checkBackground(run);
        return true;
      case 'task_progress': case 'task_updated':
        return true;
      case 'session_state_changed':
        // 'idle' is the CLI's own "nothing left to do" signal.
        if (message.state === 'idle' && (run.keepAlive || (this.steer && run.resultReceived)) && !run.turnOpen && !this.liveTasks(run)
            && !run.input.items.length && !this.queuedInputs(run)) this.closeRun(run);
        return true;
      default:
        return false;
    }
  }

  liveTasks(run) {
    const bg = run.bg;
    if (bg.known) return bg.live.length;
    let count = 0;
    for (const id of bg.started) if (!bg.ended.has(id)) count++;
    return count;
  }

  // A turn ended. Close as before unless background tasks are still live.
  afterTurn(run) {
    if (run.stopRequested || run.error || run.authFailure) return this.closeRun(run);
    if (this.steer) {
      // Prompts Claude already took ended with this turn (their 'completed' may follow the result).
      for (const [uuid, item] of run.inflight) if (item.state === 'started') run.inflight.delete(uuid);
      this.assumeDelivered(run);
    }
    const live = this.liveTasks(run);
    const queued = this.steer ? this.queuedInputs(run) : 0;
    if (!live && !queued) return this.closeRun(run);
    // A prompt sent as the turn was finishing: the CLI runs it next in this process.
    if (queued) this.armNext(run);
    if (!live) return;
    const first = !run.keepAlive;
    run.keepAlive = true;
    this.armSilent(run);
    // Messages queued during the turn go straight into this process now.
    for (const input of run.followUps.splice(0)) this.feed(run, input);
    if (!run.turnOpen) {
      this.emit(run, { kind: 'status', text: `后台还有 ${live} 个任务在跑，跑完会接着回复；现在发消息也会直接接上。` });
      if (first) this.logger.log?.('keeping process for background tasks', run.sessionId, live);
    }
  }

  canFeed(run) { return run.keepAlive && !run.closing && !run.stopRequested && !run.inputClosed && run.state !== 'stopping'; }

  // Send while running: anything but a run that is stopping, failed or already let go of its input.
  canSteer(run) {
    return run.state !== 'stopping' && !run.stopRequested && !run.inputClosed && !run.error && !run.authFailure;
  }

  feed(run, input) {
    if (run.closing && run.cleanupTimer && !run.inputClosed) {
      // The user wrote again during the short wait before we let go of the process: keep it.
      clearTimeout(run.cleanupTimer);
      run.cleanupTimer = null;
      run.closing = false;
    }
    this.track(run, input);
    run.input.push(this.userMessage(input));
    run.prompts.push(this.promptText(input));
    if (run.prompts.length > 50) run.prompts.shift();
    this.emit(run, { kind: 'user_input', ts: new Date().toISOString(), text: input.text, uploads: this.uploadsInfo(input),
      ...(input.clientSendId ? { clientSendId: input.clientSendId } : {}),
      ...(this.steer && input.uuid ? { uuid: input.uuid, pending: true } : {}) });
    this.openTurn(run);
  }

  openTurn(run) {
    run.turnOpen = true;
    clearTimeout(run.graceTimer);
    clearTimeout(run.nextTimer);       // the next turn began: queued prompts are on their way
    run.graceTimer = run.nextTimer = null;
  }

  // Background emptied while no turn is running: the CLI normally starts a turn
  // to report the results; if none begins within the grace period, close.
  checkBackground(run) {
    if (!run.keepAlive || run.closing || run.turnOpen || this.liveTasks(run) || run.graceTimer) return;
    run.graceTimer = setTimeout(() => {
      run.graceTimer = null;
      if (!run.turnOpen && !this.liveTasks(run)) this.closeRun(run);
    }, this.bgGraceMs);
    run.graceTimer.unref?.();
  }

  armSilent(run) {
    clearTimeout(run.silentTimer);
    run.silentTimer = setTimeout(() => { run.silentTimer = null; this.closeRun(run); }, this.bgMaxSilentMs);
    run.silentTimer.unref?.();
  }

  closeRun(run) {
    if (run.closing || run.state === 'finished') return;
    run.closing = true;
    clearTimeout(run.graceTimer);
    clearTimeout(run.silentTimer);
    clearTimeout(run.nextTimer);
    run.graceTimer = run.silentTimer = run.nextTimer = null;
    // Send while running keeps the input open during the short cleanup wait, so
    // a message typed just as Claude finished still goes into this process.
    if (!this.steer || run.stopRequested || run.error || run.authFailure) this.closeInput(run);
    this.finishAfterCleanup(run);
  }

  async consume(run) {
    let failure = null;
    try {
      for await (const message of run.query) this.handle(run, message);
    } catch (error) {
      if (run.state === 'finished') return;
      if (isAuthFailure(error, run.stderr)) { this.failAuth(run); return; }
      if (!run.stopRequested) failure = mapFailure(error, run.stderr);
    }
    if (run.state === 'finished') return;
    if (run.stopRequested) this.finish(run, 'stopped', null);
    else if (failure) this.finish(run, 'error', failure);
    else if (run.error) this.finish(run, 'error', run.error);
    else this.finish(run, 'completed', null);
  }

  finish(run, outcome, error) {
    if (run.state === 'finished') return;
    if (run.authFailure) { outcome = 'error'; error = run.authFailure; run.followUps = []; }
    this.closeInput(run);
    clearTimeout(run.killTimer);
    clearTimeout(run.cleanupTimer);
    clearTimeout(run.graceTimer);
    clearTimeout(run.silentTimer);
    clearTimeout(run.nextTimer);
    run.killTimer = run.cleanupTimer = run.graceTimer = run.silentTimer = run.nextTimer = null;
    // Prompts the CLI never took (process failed, restart, …) go back to the composer.
    if (this.steer) { this.dropQueued(run, 'lost'); run.inflight?.clear(); }
    run.state = 'finished';
    run.outcome = outcome;
    run.error = error;
    run.finishedAt = Date.now();
    const event = { kind: 'run_finished', ts: new Date().toISOString(), outcome };
    if (error) {
      event.error = error;
      if (!run.produced && run.firstText) event.retryText = run.firstText;
    }
    this.emit(run, event);
    this.meta.update(run.sessionId, { updatedAt: new Date().toISOString() });
    this.broadcastRuns();
    this.broadcast({ type: 'sessions_changed' });
    const [next, ...rest] = run.followUps;
    if (next && !this.shuttingDown && this.runs.get(run.sessionId) === run) {
      const followUp = this.start(run.sessionId, false, next);
      followUp.followUps.push(...rest);
    }
  }

  async stop(sessionId) {
    const run = this.activeRun(sessionId);
    if (!run) return false;
    if (run.stopRequested) return true;
    run.stopRequested = true;
    run.followUps = [];
    run.state = 'stopping';
    this.broadcastRuns();
    // Bound both an interrupt that never resolves and an iterator that ignores
    // abort. Do not await interrupt: some failed SDK processes never answer it.
    run.killTimer = setTimeout(() => {
      this.terminate(run);
      this.finish(run, 'stopped', null);
    }, this.stopGraceMs);
    run.killTimer.unref?.();
    if (this.steer) {
      // Stop means stop everything: prompts still queued in the CLI are
      // cancelled too and come back to the browser (composer), like the desktop.
      try {
        Promise.resolve(run.query?.interrupt?.({ cancelQueued: true }))
          .then(receipt => { for (const uuid of receipt?.cancelled || []) this.lifecycle(run, uuid, 'cancelled'); })
          .catch(() => {});
      } catch {}
    } else {
      try { Promise.resolve(run.query?.interrupt?.()).catch(() => {}); } catch {}
    }
    this.closeInput(run);
    return true;
  }

  // Graceful shutdown: tell clients, end runs with an explicit interruption.
  async shutdown() {
    this.shuttingDown = true;
    this.broadcast({ type: 'bye', reason: 'restarting' });
    for (const run of this.runs.values()) {
      if (run.state === 'finished') continue;
      this.finish(run, 'interrupted', { code: 'SERVER_RESTARTED', message: ERROR_TEXT.SERVER_RESTARTED });
      try { run.abort.abort(); } catch {}
    }
  }

  liveImageFile(name) {
    if (!/^[0-9a-f-]{36}-\d+-\d+\.(png|jpg|gif|webp|bin)$/.test(name)) return null;
    const file = path.join(this.liveDir, name);
    return fs.existsSync(file) ? file : null;
  }
}
