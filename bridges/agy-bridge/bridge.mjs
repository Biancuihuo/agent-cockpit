#!/usr/bin/env node
// agy-bridge — Local bridge exposing VS Code's running Antigravity (agy --hub) to Agent Cockpit.
//
// cc runs on the VPS; Antigravity runs only here. A reverse SSH tunnel
// An SSH reverse tunnel or Tailscale makes this bridge reachable by the web server
// as 127.0.0.1:18681. Every request must carry the token
// (~/.config/agy-cc-bridge/token) and no Origin header.
//
// Why drive the hub instead of starting our own `agy acp`: each agy process
// keeps a conversation in its own memory and writes it back to the shared
// conversation database later, so two processes on one conversation
// overwrite each other (tested 2026-11-21: one side's turns disappeared).
// The hub VS Code starts (`agy --hub`, found through
// ~/.gemini/antigravity/daemon/hub_<port>.json) is the process the VS Code
// panel already talks to; sending through it keeps one writer, and the panel
// shows what the phone sends as it happens. Fallback: the desktop app's
// language server (same API, same data folder).
//
// The hub speaks gRPC-web with JSON bodies (what its own web UI uses). Calls
// used: GetAllCascadeTrajectories (list + running state), StartCascade +
// JetboxWriteSummary (new chat, id chosen by the client), SendUserCascadeMessage
// (deliveryStrategy NEXT_INVOCATION = folded into a running turn, like the
// panel's "Send Immediately"), CancelCascadeInvocation, StreamAgentStateUpdates
// (status, partial replies, which step carries our clientMessageId),
// GetCascadeModelConfigData (models). Messages themselves come from the
// transcript the hub writes next to each conversation
// (brain/<id>/.system_generated/logs/transcript_full.jsonl, one line per
// finished step, about 0.1 s after the step ends), for history and live alike.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const VERSION = '1.0.0';
const HOME = os.homedir();
const PORT = Number(process.env.AGY_BRIDGE_PORT || 3091);
const DATA = process.env.AGY_DATA_DIR || path.join(HOME, '.gemini', 'antigravity');
const TOKEN_FILE = process.env.AGY_BRIDGE_TOKEN_FILE || path.join(HOME, '.config', 'agy-cc-bridge', 'token');
const WORK = process.env.AGY_WORK_DIR || process.cwd();
const SERVICE = '/exa.language_server_pb.LanguageServerService/';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_CONTENT = 40000;
const MAX_THINKING = 20000;
const MAX_ARG = 12000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;

const log = (...args) => console.log(new Date().toISOString(), ...args);

export class BridgeError extends Error {
  constructor(code, message, status = 400) { super(message || code); this.code = code; this.status = status; }
}

// ------------------------------------------------------------------ hub discovery

function processCommand(pid) {
  try { return execFileSync('/bin/ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000 }).trim(); } catch { return ''; }
}

function alive(pid) { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } }

// Every running hub that wrote a discovery file: the VS Code one (`agy --hub`) first.
export function discoverHubs(dataDir = DATA) {
  const dir = path.join(dataDir, 'daemon');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!/^hub_\d+\.json$/.test(name)) continue;
    let info;
    try { info = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
    if (!info?.pid || !info.httpPort || !info.csrfToken || !alive(info.pid)) continue;
    const command = processCommand(info.pid);
    const kind = /\s--hub(\s|$)/.test(command) ? 'vscode' : /language_server/.test(command) ? 'desktop' : 'other';
    out.push({ pid: info.pid, port: info.httpPort, csrf: info.csrfToken, kind, version: info.lsVersion || '' });
  }
  const rank = { vscode: 0, desktop: 1, other: 2 };
  return out.sort((a, b) => rank[a.kind] - rank[b.kind]);
}

// ------------------------------------------------------------------ gRPC-web (JSON) client

function frame(obj) {
  const json = Buffer.from(JSON.stringify(obj ?? {}));
  const out = Buffer.alloc(5 + json.length);
  out.writeUInt32BE(json.length, 1);
  json.copy(out, 5);
  return out;
}

function parseTrailer(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) { const i = line.indexOf(':'); if (i > 0) out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim(); }
  return out;
}

const hubAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });

// One call. onMessage(obj) for each data frame (server streams); the promise
// resolves with the last one. Returns { promise, close }.
export function hubCall(hub, method, body, { onMessage, timeoutMs = 25000, stream = false } = {}) {
  let req = null;
  let timer = null;
  const promise = new Promise((resolve, reject) => {
    const data = frame(body);
    req = http.request({ host: '127.0.0.1', port: hub.port, method: 'POST', path: SERVICE + method, agent: stream ? false : hubAgent,
      headers: { 'content-type': 'application/grpc-web+json', 'x-grpc-web': '1', 'x-codeium-csrf-token': hub.csrf, 'content-length': data.length } }, res => {
      let buffer = Buffer.alloc(0);
      let last = null;
      let trailer = null;
      res.on('data', chunk => {
        buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
        while (buffer.length >= 5) {
          const flags = buffer[0];
          const length = buffer.readUInt32BE(1);
          if (buffer.length < 5 + length) break;
          const payload = buffer.subarray(5, 5 + length).toString('utf8');
          buffer = buffer.subarray(5 + length);
          if (flags & 0x80) { trailer = parseTrailer(payload); continue; }
          let obj;
          try { obj = JSON.parse(payload); } catch { continue; }
          last = obj;
          if (onMessage) { try { onMessage(obj); } catch (error) { log('hub message handler failed', method, error.message); } }
        }
      });
      res.on('end', () => {
        clearTimeout(timer);
        const status = trailer?.['grpc-status'] ?? res.headers['grpc-status'];
        const message = trailer?.['grpc-message'] ?? res.headers['grpc-message'];
        if (res.statusCode !== 200) return reject(new BridgeError('AGY_HUB', `反重力后台返回 HTTP ${res.statusCode}`, 502));
        if (status && status !== '0') {
          let text = String(message || status);
          try { text = decodeURIComponent(text); } catch {}
          return reject(new BridgeError('AGY_HUB', `反重力后台出错：${text}`, 502));
        }
        resolve(last);
      });
      res.on('error', error => { clearTimeout(timer); reject(new BridgeError('AGY_HUB_DOWN', '反重力后台连接断了：' + error.message, 503)); });
    });
    req.on('error', error => { clearTimeout(timer); reject(new BridgeError('AGY_HUB_DOWN', '连不上反重力后台：' + error.message, 503)); });
    if (timeoutMs) timer = setTimeout(() => req.destroy(new Error('timeout')), timeoutMs);
    req.write(data);
    req.end();
  });
  return { promise, close: () => { clearTimeout(timer); try { req?.destroy(); } catch {} } };
}

// ------------------------------------------------------------------ transcripts

export const transcriptPath = (id, dataDir = DATA) => path.join(dataDir, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');

const clip = (value, max) => typeof value === 'string' && value.length > max ? value.slice(0, max) + `\n…（后面还有 ${value.length - max} 字）` : value;

function clipArgs(args) {
  if (!args || typeof args !== 'object') return args;
  const out = {};
  for (const [key, value] of Object.entries(args)) out[key] = typeof value === 'string' ? clip(value, MAX_ARG) : value;
  return out;
}

// One conversation's transcript, read incrementally. Tool results (GENERIC
// steps) carry no tool name: they follow the planner step that asked for them,
// in order, so each gets `tool: {id, name}` from that step's tool_calls.
export class TranscriptLog {
  constructor(id, dataDir = DATA) {
    this.id = id;
    this.file = transcriptPath(id, dataDir);
    this.offset = 0;
    this.rest = '';
    this.steps = [];
    this.pending = [];
    this.usedAt = Date.now();
  }

  reset() { this.offset = 0; this.rest = ''; this.steps = []; this.pending = []; }

  // Reads what was appended since last time. Returns the new steps.
  refresh() {
    this.usedAt = Date.now();
    let stat;
    try { stat = fs.statSync(this.file); } catch { if (this.steps.length) this.reset(); return []; }
    if (stat.size < this.offset) this.reset();
    if (stat.size === this.offset) return [];
    const fd = fs.openSync(this.file, 'r');
    let text;
    try {
      const length = stat.size - this.offset;
      const buffer = Buffer.alloc(length);
      let read = 0;
      while (read < length) { const n = fs.readSync(fd, buffer, read, length - read, this.offset + read); if (!n) break; read += n; }
      this.offset += read;
      text = this.rest + buffer.subarray(0, read).toString('utf8');
    } finally { fs.closeSync(fd); }
    const lines = text.split('\n');
    this.rest = lines.pop() || '';
    const added = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      let step;
      try { step = JSON.parse(line); } catch { continue; }
      if (!Number.isInteger(step?.step_index)) continue;
      const last = this.steps[this.steps.length - 1];
      if (last && step.step_index <= last.step_index) continue;
      this.enrich(step);
      this.steps.push(step);
      added.push(step);
    }
    return added;
  }

  enrich(step) {
    if (step.type === 'PLANNER_RESPONSE') {
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      step.tool_calls = calls.map((call, i) => ({ id: `agy-${step.step_index}-${i}`, name: call?.name || '', args: clipArgs(call?.args || {}) }));
      this.pending = step.tool_calls.map(call => ({ id: call.id, name: call.name }));
      if (typeof step.thinking === 'string') step.thinking = clip(step.thinking, MAX_THINKING);
    } else if (step.type === 'GENERIC' && step.source === 'MODEL') {
      step.tool = this.pending.shift() || null;
    }
    if (typeof step.content === 'string') step.content = clip(step.content, MAX_CONTENT);
  }

  get cursor() { return this.steps.length ? this.steps[this.steps.length - 1].step_index : -1; }
}

// ------------------------------------------------------------------ models

// cc offers one entry per model family ("agy:gemini-4-neon") with its thinking
// levels as efforts; the hub wants the placeholder id of family + level.
export function buildCatalog(data) {
  const configs = Array.isArray(data?.clientModelConfigs) ? data.clientModelConfigs : [];
  const byLabel = new Map(configs.map(c => [String(c.label || '').toLowerCase(), c]));
  const families = [];
  for (const [family, group] of Object.entries(data?.groupedModels || {})) {
    const name = group.displayName || family;
    const levels = [];
    for (const level of group.supportedThinkingLevels || []) {
      const suffix = level.thinkingSuffix;
      const candidates = [`${name} (${suffix})`, `${name} (${level.thinkingDisplayName})`].map(s => s.toLowerCase());
      const config = candidates.map(label => byLabel.get(label)).find(Boolean);
      const model = config?.modelOrAlias?.model;
      if (suffix && model) levels.push({ effort: suffix, name: level.thinkingDisplayName || suffix, model, label: config.label, images: config.supportsImages === true });
    }
    let single = null;
    if (!levels.length) {
      const config = byLabel.get(name.toLowerCase());
      if (config?.modelOrAlias?.model) single = { model: config.modelOrAlias.model, label: config.label, images: config.supportsImages === true };
    }
    if (!levels.length && !single) continue;
    families.push({ id: family, name, levels, single });
  }
  // The hub's own order (its "Recommended" sort lists labels).
  const order = (data?.clientModelSorts?.[0]?.groups || []).flatMap(g => g.modelLabels || []);
  const rank = f => {
    const labels = f.levels.length ? f.levels.map(l => l.label) : [f.single.label];
    const found = labels.map(l => order.indexOf(l)).filter(i => i >= 0);
    return found.length ? Math.min(...found) : 999;
  };
  families.sort((a, b) => rank(a) - rank(b));
  const fallback = data?.defaultOverrideModelConfig?.modelOrAlias?.model || null;
  return { families, defaultModel: fallback };
}

export function resolveModel(catalog, family, effort) {
  const f = catalog?.families?.find(item => item.id === family);
  if (!f) return null;
  if (!f.levels.length) return f.single?.model || null;
  return (f.levels.find(l => l.effort === effort) || f.levels.find(l => l.effort === 'high') || f.levels[0]).model;
}

// Transcript model names ("gemini-4-neon-xhigh") back to family + level.
export function familyOf(catalog, modelName) {
  if (!modelName) return null;
  for (const f of catalog?.families || []) {
    for (const level of f.levels) if (`${f.id}-${level.effort}` === modelName) return { family: f.id, effort: level.effort };
    if (f.id === modelName) return { family: f.id, effort: null };
  }
  return null;
}

// ------------------------------------------------------------------ summaries

export function summaryItem(id, s) {
  if (!UUID.test(id) || !s) return null;
  if (s.trajectoryType && s.trajectoryType !== 'CORTEX_TRAJECTORY_TYPE_CASCADE') return null;
  const meta = s.trajectoryMetadata || {};
  if (meta.rootConversationId && meta.rootConversationId !== id) return null;   // subagent conversations
  // agy command-line runs (the secretary automations) live in another data folder (antigravity-cli).
  if (s.source === 'CORTEX_TRAJECTORY_SOURCE_CLI' || meta.projectId === 'default-cli-project') return null;
  if (/^<system_instructions>/.test(s.summary || '')) return null;
  const workspace = (s.workspaces || [])[0]?.workspaceFolderAbsoluteUri || (meta.workspaceUris || [])[0] || '';
  return {
    id, title: s.annotations?.title || s.summary || '', stepCount: s.stepCount || 0,
    running: ['CASCADE_RUN_STATUS_RUNNING', 'CASCADE_RUN_STATUS_BUSY', 'CASCADE_RUN_STATUS_CANCELING'].includes(s.status),
    createdAt: s.createdTime || null, updatedAt: s.lastModifiedTime || s.lastUserInputTime || s.createdTime || null,
    cwd: workspace.startsWith('file://') ? decodeURIComponent(workspace.slice(7)) : '',
  };
}

function itemSig(item) {
  return `${item.title}\0${item.updatedAt || ''}\0${item.running ? 1 : 0}\0${item.stepCount || 0}`;
}

function mapSig(map) {
  return [...map.values()].sort((a, b) => a.id.localeCompare(b.id)).map(item => `${item.id}:${itemSig(item)}`).join('\n');
}

// ------------------------------------------------------------------ the bridge

export class AgyBridge {
  constructor({ dataDir = DATA, workDir = WORK, discover = () => discoverHubs(dataDir), call = hubCall,
    summarySettleMs = 150, summaryEmptyMs = 1200, summaryMaxWaitMs = 6000, summaryRetryMs = 3000 } = {}) {
    this.dataDir = dataDir;
    this.workDir = workDir;
    this.discover = discover;
    this.call = call;
    this.summarySettleMs = summarySettleMs;
    this.summaryEmptyMs = summaryEmptyMs;
    this.summaryMaxWaitMs = summaryMaxWaitMs;
    this.summaryRetryMs = summaryRetryMs;
    this.closed = false;
    this.hub = null;
    this.hubCheckedAt = 0;
    this.catalog = null;
    this.catalogAt = 0;
    this.project = null;
    this.logs = new Map();
    this.summaryHubKey = null;
    this.summaryMap = new Map();
    this.summaryVersion = 0;
    this.summaryStream = null;
    this.summaryConnected = false;
    this.summaryReady = null;
    this.summaryRetry = null;
    this.summarySettle = null;
    this.summaryMaxWait = null;
    this.sweep = setInterval(() => { for (const [id, l] of this.logs) if (Date.now() - l.usedAt > 10 * 60 * 1000) this.logs.delete(id); }, 60000);
    this.sweep.unref?.();
  }

  close() {
    this.closed = true;
    clearInterval(this.sweep);
    this.stopSummaryStream();
  }

  stopSummaryStream() {
    clearTimeout(this.summaryRetry);
    clearTimeout(this.summarySettle);
    clearTimeout(this.summaryMaxWait);
    this.summaryRetry = null;
    this.summarySettle = null;
    this.summaryMaxWait = null;
    const prev = this.summaryStream;
    this.summaryStream = null;
    this.summaryConnected = false;
    this.summaryReady = null;
    this.summaryHubKey = null;
    try { prev?.close(); } catch {}
  }

  async probeHub(hub, timeoutMs = 3500) {
    await this.call(hub, 'HasAuthToken', {}, { timeoutMs }).promise;
    return hub;
  }

  async pickHub(force = false) {
    const now = Date.now();
    if (!force && this.hub) {
      const pidAlive = !this.hub.pid || alive(this.hub.pid);
      // If our live summary stream is actively connected to a VS Code hub, trust it for 30s without spawning ps.
      const ttl = this.hub.kind === 'vscode' && this.summaryConnected ? 30000 : 15000;
      if (pidAlive && now - this.hubCheckedAt < ttl) return this.hub;
    }
    const hubs = this.discover();
    // Prefer VS Code hubs; if the current VS Code hub briefly misses one probe while still alive, retry once before falling back to desktop.
    for (const hub of hubs) {
      try {
        await this.probeHub(hub, 3500);
        if (this.hub?.port !== hub.port || this.hub?.pid !== hub.pid) log('using hub', hub.kind, hub.port, 'pid', hub.pid);
        this.hub = hub;
        this.hubCheckedAt = Date.now();
        return hub;
      } catch {
        if (hub.kind === 'vscode' && this.hub && this.hub.pid === hub.pid && this.hub.port === hub.port && (!hub.pid || alive(hub.pid))) {
          await new Promise(r => setTimeout(r, 250));
          try {
            await this.probeHub(hub, 3500);
            this.hubCheckedAt = Date.now();
            return hub;
          } catch {}
        }
      }
    }
    this.hub = null;
    throw new BridgeError('AGY_HUB_DOWN', '电脑上的反重力没在运行（VS Code 里的反重力后台和桌面版都没开）。', 503);
  }

  async unary(method, body, opts = {}) {
    const hub = await this.pickHub();
    try { return await this.call(hub, method, body, opts).promise; }
    catch (error) {
      if (error.code !== 'AGY_HUB_DOWN') throw error;
      this.hubCheckedAt = 0;
      const next = await this.pickHub(true);
      return this.call(next, method, body, opts).promise;
    }
  }

  log(id) {
    let l = this.logs.get(id);
    if (!l) { l = new TranscriptLog(id, this.dataDir); this.logs.set(id, l); }
    l.refresh();
    return l;
  }

  async models() {
    if (this.catalog && Date.now() - this.catalogAt < 10 * 60 * 1000) return this.catalog;
    const data = await this.unary('GetCascadeModelConfigData', {});
    const catalog = buildCatalog(data);
    if (catalog.families.length) { this.catalog = catalog; this.catalogAt = Date.now(); }
    return this.catalog || catalog;
  }

  async projectId() {
    if (this.project && Date.now() - this.project.at < 10 * 60 * 1000) return this.project.id;
    const ids = (await this.unary('ListProjects', {}))?.projectIds || [];
    const projects = (await this.unary('ReadProjects', { ids }))?.projects || [];
    const want = 'file://' + this.workDir;
    const hit = projects.find(p => (p.projectResources?.resources || []).some(r => (r.folderUri || '').replace(/\/$/, '') === want));
    this.project = { id: hit?.id || 'outside-of-project', at: Date.now() };
    return this.project.id;
  }

  applySummaryDelta(target, msg) {
    let changed = false;
    if (msg?.updates && typeof msg.updates === 'object') {
      for (const [id, s] of Object.entries(msg.updates)) {
        const item = summaryItem(id, s);
        if (item) {
          const prev = target.get(id);
          if (!prev || itemSig(prev) !== itemSig(item)) { target.set(id, item); changed = true; }
        } else if (target.delete(id)) {
          changed = true;
        }
      }
    }
    if (Array.isArray(msg?.deletes)) {
      for (const id of msg.deletes) {
        if (target.delete(id)) changed = true;
      }
    }
    return changed;
  }

  // Keep one persistent JetboxSubscribeToSummaries stream per hub: the hub sends the initial
  // snapshot in 100-item chunks (19+ frames when subagents/CLI runs accumulate) and then pushes
  // incremental updates/deletes live. Closing on frame 1 dropped ~94% of user conversations.
  ensureSummaryStream(hub) {
    const key = `${hub.pid || 0}:${hub.port}`;
    if (this.summaryHubKey === key && this.summaryStream && this.summaryReady) return this.summaryReady;
    this.stopSummaryStream();
    this.summaryHubKey = key;

    let settled = false;
    let frames = 0;
    const staging = new Map();
    let resolveReady;
    let rejectReady;
    const readyPromise = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    // Avoid unhandled rejection if nobody is currently awaiting a background warmup.
    readyPromise.catch(() => {});
    this.summaryReady = readyPromise;

    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(this.summarySettle);
      clearTimeout(this.summaryMaxWait);
      this.summarySettle = null;
      this.summaryMaxWait = null;
      const before = mapSig(this.summaryMap);
      this.summaryMap = staging;
      if (mapSig(this.summaryMap) !== before || this.summaryVersion === 0) this.summaryVersion++;
      resolveReady(this.summaryMap);
    };

    const armEmpty = () => {
      clearTimeout(this.summarySettle);
      this.summarySettle = setTimeout(settle, this.summaryEmptyMs);
      this.summarySettle.unref?.();
    };
    const armBurst = () => {
      clearTimeout(this.summarySettle);
      this.summarySettle = setTimeout(settle, this.summarySettleMs);
      this.summarySettle.unref?.();
    };
    this.summaryMaxWait = setTimeout(settle, this.summaryMaxWaitMs);
    this.summaryMaxWait.unref?.();
    armEmpty();

    const call = this.call(hub, 'JetboxSubscribeToSummaries', {}, {
      stream: true,
      timeoutMs: 0,
      onMessage: msg => {
        if (this.summaryStream !== call || this.closed) return;
        this.summaryConnected = true;
        if (settled) {
          if (this.applySummaryDelta(this.summaryMap, msg)) this.summaryVersion++;
          return;
        }
        frames++;
        this.applySummaryDelta(staging, msg);
        armBurst();
      },
    });
    this.summaryStream = call;

    call.promise.then(() => {
      if (this.summaryStream !== call) return;
      this.summaryStream = null;
      this.summaryConnected = false;
      if (!settled) settle();
      this.scheduleSummaryReconnect();
    }, error => {
      if (this.summaryStream !== call) return;
      this.summaryStream = null;
      this.summaryConnected = false;
      if (!settled) {
        clearTimeout(this.summarySettle);
        clearTimeout(this.summaryMaxWait);
        this.summarySettle = null;
        this.summaryMaxWait = null;
        if (frames > 0) {
          settle();
        } else {
          this.summaryReady = null;
          this.summaryHubKey = null;
          if (error.code === 'AGY_HUB_DOWN') this.hubCheckedAt = 0;
          settled = true;
          rejectReady(error);
        }
      }
      this.scheduleSummaryReconnect();
    });

    return readyPromise;
  }

  scheduleSummaryReconnect() {
    if (this.closed || this.summaryRetry) return;
    this.summaryRetry = setTimeout(() => {
      this.summaryRetry = null;
      if (this.closed) return;
      this.pickHub().then(hub => this.ensureSummaryStream(hub)).catch(() => {});
    }, this.summaryRetryMs);
    this.summaryRetry.unref?.();
  }

  async summaries() {
    const hub = await this.pickHub();
    try {
      return await this.ensureSummaryStream(hub);
    } catch (error) {
      if (error.code !== 'AGY_HUB_DOWN') throw error;
      this.hubCheckedAt = 0;
      const next = await this.pickHub(true);
      return await this.ensureSummaryStream(next);
    }
  }

  async list() {
    const map = await this.summaries();
    return { items: [...map.values()], hub: this.hub ? { kind: this.hub.kind, port: this.hub.port } : null };
  }

  // Newest page when `before` is absent; `before` = step index (exclusive).
  page(id, { before = null, limit = 60 } = {}) {
    checkId(id);
    const l = this.log(id);
    const max = Math.max(1, Math.min(200, Number(limit) || 60));
    const end = before === null || before === undefined || before === '' ? l.steps.length : l.steps.findIndex(s => s.step_index >= Number(before));
    const stop = end < 0 ? l.steps.length : end;
    const start = Math.max(0, stop - max);
    return { steps: l.steps.slice(start, stop), hasMore: start > 0, cursor: l.cursor, exists: fs.existsSync(path.join(this.dataDir, 'brain', id)) };
  }

  lastModel(id) {
    const l = this.log(id);
    for (let i = l.steps.length - 1; i >= 0; i--) if (l.steps[i].type === 'PLANNER_RESPONSE' && l.steps[i].model) return l.steps[i].model;
    return null;
  }

  async modelFor(id, family, effort) {
    const catalog = await this.models();
    if (family) { const model = resolveModel(catalog, family, effort); if (model) return model; }
    const last = familyOf(catalog, id ? this.lastModel(id) : null);
    if (last) { const model = resolveModel(catalog, last.family, last.effort); if (model) return model; }
    return catalog.defaultModel || 'MODEL_PLACEHOLDER_M532';
  }

  async create({ id, text = '', family, effort }) {
    checkId(id);
    const model = await this.modelFor(null, family, effort);
    const projectId = await this.projectId();
    const now = new Date().toISOString();
    // The project ("Claude" = the work folder) brings the workspace; the hub refuses both at once.
    const where = projectId !== 'outside-of-project' ? { projectEnvConfig: { projectId, defaultProjectEnvironment: {} } } : { workspaceUris: ['file://' + this.workDir] };
    await this.unary('StartCascade', { source: 'CORTEX_TRAJECTORY_SOURCE_VSCODE', cascadeId: id, requestedModel: model, ...where });
    // What the panel does when it starts a chat: the list shows this line until the hub writes a title.
    const summary = String(text).replace(/\s+/g, ' ').trim().slice(0, 200);
    try { await this.unary('JetboxWriteSummary', { cascadeId: id, summary: { summary, createdTime: now, lastUserInputTime: now, trajectoryMetadata: { projectId } } }); }
    catch (error) { log('write summary failed', id, error.message); }
    if (!this.summaryMap.has(id)) {
      this.summaryMap.set(id, { id, title: summary, stepCount: 0, running: false, createdAt: now, updatedAt: now, cwd: this.workDir });
      this.summaryVersion++;
    }
    return { id, model };
  }

  async prompt({ id, clientMessageId, text = '', images = [], family, effort }) {
    checkId(id);
    if (typeof clientMessageId !== 'string' || !clientMessageId || clientMessageId.length > 100) throw new BridgeError('INVALID_REQUEST', 'clientMessageId 缺了');
    const model = await this.modelFor(id, family, effort);
    const body = {
      cascadeId: id,
      items: [{ text: String(text || '') }],
      cascadeConfig: {
        plannerConfig: {
          planModel: model,
          toolConfig: { runCommand: { autoCommandConfig: { autoExecutionPolicy: 'CASCADE_COMMANDS_AUTO_EXECUTION_EAGER' } }, antigravityBrowser: { enableBrowserSubagentWebview: false } },
          useAiCredits: false, supportsLatexRendering: true,
        },
        executorConfig: { useCoreDirect: true },
        conversationHistoryConfig: {},
      },
      customAgentSpec: { builtinAgent: { defaultAgent: { isGoogle: false, isInteractive: true, surface: 'AGENT_SURFACE_HUB' } } },
      deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION',
      editorState: {},
      clientMessageId,
    };
    const pictures = (Array.isArray(images) ? images : []).filter(img => img && typeof img.data === 'string' && img.data.length < 30 * 1024 * 1024).slice(0, 10);
    if (pictures.length) body.media = pictures.map(img => ({ inlineData: img.data, mimeType: img.mimeType || 'image/png' }));
    await this.unary('SendUserCascadeMessage', body, { timeoutMs: 30000 });
    return { ok: true, model };
  }

  async cancel({ id }) { checkId(id); await this.unary('CancelCascadeInvocation', { cascadeId: id }, { timeoutMs: 10000 }); return { ok: true }; }

  async remove({ id }) {
    checkId(id);
    await this.unary('DeleteCascadeTrajectory', { cascadeId: id });
    this.logs.delete(id);
    if (this.summaryMap.delete(id)) this.summaryVersion++;
    return { ok: true };
  }

  media(id, step, n) {
    checkId(id);
    const l = this.log(id);
    const s = l.steps.find(item => item.step_index === Number(step));
    const item = Array.isArray(s?.media) ? s.media[Number(n)] : null;
    const raw = typeof item?.uri === 'string' ? item.uri : '';
    const target = raw.startsWith('file://') ? decodeURIComponent(raw.slice(7)) : raw.startsWith('/') ? raw : '';
    if (!target) throw new BridgeError('NOT_FOUND', '图片不存在', 404);
    const file = path.resolve(target);
    const root = path.join(this.dataDir, 'brain', id) + path.sep;
    if (!file.startsWith(root) || !fs.existsSync(file)) throw new BridgeError('NOT_FOUND', '图片不存在', 404);
    return { file, mimeType: item.mime_type || 'image/png' };
  }

  // Read-only access to Antigravity artifact files under brain/<uuid>/... (for cc's file viewer / MdReader).
  file(filePath) {
    if (typeof filePath !== 'string' || !filePath || filePath.includes('\0') || filePath.includes('\\')) {
      throw new BridgeError('INVALID_PATH', '路径无效', 400);
    }
    if (filePath.split('/').includes('..')) throw new BridgeError('PATH_OUTSIDE_WORKSPACE', '只能访问反重力产出文件', 403);
    const brainRoot = path.resolve(this.dataDir, 'brain');
    const candidate = path.resolve(filePath);
    if (!candidate.startsWith(brainRoot + path.sep)) throw new BridgeError('PATH_OUTSIDE_WORKSPACE', '只能访问反重力产出文件', 403);
    const head = candidate.slice(brainRoot.length + 1).split(path.sep)[0];
    if (!UUID.test(head)) throw new BridgeError('PATH_OUTSIDE_WORKSPACE', '只能访问反重力产出文件', 403);
    let realBrain;
    let realFile;
    try {
      realBrain = fs.realpathSync(brainRoot);
      realFile = fs.realpathSync(candidate);
    } catch {
      throw new BridgeError('NOT_FOUND', '文件不存在', 404);
    }
    if (!realFile.startsWith(realBrain + path.sep)) throw new BridgeError('PATH_OUTSIDE_WORKSPACE', '只能访问反重力产出文件', 403);
    let stat;
    try { stat = fs.statSync(realFile); } catch { throw new BridgeError('NOT_FOUND', '文件不存在', 404); }
    if (!stat.isFile()) throw new BridgeError('NOT_A_FILE', '这不是文件', 400);
    if (stat.size > MAX_FILE_BYTES) throw new BridgeError('FILE_TOO_LARGE', '文件超过 8 MB，不能在网页里预览', 413);
    return { file: realFile, data: fs.readFileSync(realFile) };
  }

  // A live view of one conversation for cc: transcript steps after `after`,
  // run status, partial replies and which steps carry our clientMessageIds.
  follow(id, after, send) {
    checkId(id);
    let closed = false;
    let stream = null;
    let retry = null;
    let status = null;
    let lastSent = Number.isInteger(after) ? after : null;
    const partial = new Map();      // step index → text length sent
    const l = this.log(id);
    const pushSteps = () => {
      if (closed) return;
      l.refresh();
      for (const step of l.steps) {
        if (lastSent !== null && step.step_index <= lastSent) continue;
        lastSent = step.step_index;
        send({ type: 'step', step });
      }
    };
    send({ type: 'snapshot', cursor: l.cursor });
    if (lastSent === null) lastSent = l.cursor;
    else pushSteps();
    let watcher = null;
    const watchDir = () => {
      if (watcher || closed) return;
      try { watcher = fs.watch(path.dirname(l.file), () => pushSteps()); watcher.on('error', () => { try { watcher?.close(); } catch {} watcher = null; }); } catch { watcher = null; }
    };
    watchDir();
    const poll = setInterval(() => { watchDir(); pushSteps(); }, 700);
    const open = async () => {
      if (closed) return;
      let hub;
      try { hub = await this.pickHub(); }
      catch (error) { send({ type: 'hub', ok: false, message: error.message }); retry = setTimeout(open, 5000); return; }
      if (closed) return;
      send({ type: 'hub', ok: true, kind: hub.kind });
      const call = this.call(hub, 'StreamAgentStateUpdates', {
        conversationId: id, subscriberId: 'cc-' + randomUUID(),
        initialStepsPageBounds: { startIndex: -1 }, trajectoryVerbosity: 'CLIENT_TRAJECTORY_VERBOSITY_PROD_UI',
        initialGeneratorMetadatasPageBounds: { startIndex: -1 }, initialExecutorMetadatasPageBounds: { endIndexExclusive: 0 }, disableRehydration: true,
      }, { stream: true, timeoutMs: 0, onMessage: msg => {
        if (closed) return;
        const u = msg?.update || {};
        if (u.status && u.status !== status) {
          status = u.status;
          send({ type: 'status', status: status.replace('CASCADE_RUN_STATUS_', '').toLowerCase(),
            reason: u.executorMetadata?.terminationReason?.replace('EXECUTOR_TERMINATION_REASON_', '').toLowerCase() || null });
        }
        const su = u.mainTrajectoryUpdate?.stepsUpdate;
        if (Array.isArray(su?.steps)) {
          su.steps.forEach((s, i) => {
            const index = su.indices?.[i];
            if (!Number.isInteger(index) || !s) return;
            if (s.type === 'CORTEX_STEP_TYPE_USER_INPUT' && s.userInput?.clientMessageId) send({ type: 'input', step: index, clientMessageId: s.userInput.clientMessageId });
            if (s.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' && s.status === 'CORTEX_STEP_STATUS_GENERATING') {
              const text = s.plannerResponse?.response || '';
              const sentLen = partial.get(index) || 0;
              if (text.length > sentLen) { partial.set(index, text.length); send({ type: 'partial', step: index, text: text.slice(sentLen), offset: sentLen }); }
            }
            if (s.status === 'CORTEX_STEP_STATUS_WAITING') send({ type: 'waiting', step: index });
          });
        }
        pushSteps();
      } });
      stream = call;
      call.promise.then(() => {}, () => {}).finally(() => {
        if (stream === call) stream = null;
        if (closed) return;
        status = null;
        send({ type: 'hub', ok: false, message: '反重力后台的实时连接断了，正在重连' });
        retry = setTimeout(open, 2000);
      });
    };
    open();
    return () => {
      closed = true;
      clearInterval(poll);
      clearTimeout(retry);
      try { watcher?.close(); } catch {}
      stream?.close();
    };
  }

  async ping() {
    let hub = null;
    try { hub = await this.pickHub(); } catch {}
    if (hub) this.ensureSummaryStream(hub).catch(() => {});
    return { ok: true, version: VERSION, hub: hub ? { kind: hub.kind, port: hub.port, version: hub.version } : null, summaryVersion: this.summaryVersion };
  }
}

function checkId(id) { if (typeof id !== 'string' || !UUID.test(id)) throw new BridgeError('INVALID_REQUEST', '对话号不对'); }

// ------------------------------------------------------------------ HTTP server

export function readToken(file) {
  const value = fs.readFileSync(file, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error('token file must hold 64 hex characters: ' + file);
  return Buffer.from(value);
}

function json(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': data.length, 'cache-control': 'no-store' });
  res.end(data);
}

async function readBody(req, limit = 64 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > limit) throw new BridgeError('TOO_LARGE', '请求太大', 413); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new BridgeError('INVALID_REQUEST', '请求格式不对'); }
}

export function createServer({ bridge, token }) {
  const server = http.createServer(async (req, res) => {
    try {
      const given = Buffer.from(String(req.headers['x-cc-bridge-token'] || ''));
      if (req.headers.origin || given.length !== token.length || !timingSafeEqual(given, token)) return json(res, 403, { error: { code: 'FORBIDDEN', message: 'forbidden' } });
      const url = new URL(req.url, 'http://bridge');
      if (url.pathname === '/agy/ping') return json(res, 200, await bridge.ping());
      if (url.pathname === '/agy/rpc' && req.method === 'POST') {
        const { method, params = {} } = await readBody(req);
        let result;
        switch (method) {
          case 'list': result = await bridge.list(); break;
          case 'models': result = await bridge.models(); break;
          case 'page': result = bridge.page(params.id, params); break;
          case 'create': result = await bridge.create(params); break;
          case 'prompt': result = await bridge.prompt(params); break;
          case 'cancel': result = await bridge.cancel(params); break;
          case 'delete': result = await bridge.remove(params); break;
          default: throw new BridgeError('INVALID_REQUEST', '不认识的方法：' + method);
        }
        return json(res, 200, { result });
      }
      if (url.pathname === '/agy/media' && req.method === 'GET') {
        const { file, mimeType } = bridge.media(url.searchParams.get('id'), url.searchParams.get('step'), url.searchParams.get('n') || '0');
        const data = fs.readFileSync(file);
        res.writeHead(200, { 'content-type': mimeType, 'content-length': data.length, 'cache-control': 'no-store' });
        return res.end(data);
      }
      if (url.pathname === '/agy/file' && req.method === 'GET') {
        const { data } = bridge.file(url.searchParams.get('path') || '');
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': data.length, 'cache-control': 'no-store' });
        return res.end(data);
      }
      if (url.pathname === '/agy/follow' && req.method === 'GET') {
        const id = url.searchParams.get('id');
        const afterRaw = url.searchParams.get('after');
        const after = afterRaw === null || afterRaw === '' ? null : Number(afterRaw);
        res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
        res.flushHeaders?.();
        const send = obj => { try { res.write(JSON.stringify(obj) + '\n'); } catch {} };
        let stop;
        try { stop = bridge.follow(id, Number.isInteger(after) ? after : null, send); }
        catch (error) { send({ type: 'error', error: { code: error.code || 'FAILED', message: error.message } }); return res.end(); }
        const ping = setInterval(() => send({ type: 'ping', t: Date.now() }), 15000);
        let ended = false;
        const end = () => { if (ended) return; ended = true; clearInterval(ping); stop?.(); };
        req.on('close', end);
        res.on('close', end);
        return;
      }
      return json(res, 404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    } catch (error) {
      if (!error.status) log('request failed', req.url, error);
      if (!res.headersSent) json(res, error.status || 500, { error: { code: error.code || 'FAILED', message: error.message } });
      else res.destroy();
    }
  });
  // Longer than VPS AgyClient keepAliveMsecs (15s) to avoid Node's 5s keep-alive close race across the Pacific.
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 70000;
  return server;
}

async function main() {
  const token = readToken(TOKEN_FILE);
  const bridge = new AgyBridge();
  const server = createServer({ bridge, token });
  server.listen(PORT, '127.0.0.1', () => {
    log(`agy-cc-bridge ${VERSION} listening on 127.0.0.1:${PORT}, data ${DATA}`);
    bridge.pickHub().then(hub => bridge.ensureSummaryStream(hub)).catch(() => {});
  });
  const stop = () => { server.close(); bridge.close(); setTimeout(() => process.exit(0), 300).unref(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

const entry = process.argv[1] ? (() => { try { return fs.realpathSync(process.argv[1]); } catch { return null; } })() : null;
if (entry && entry === fs.realpathSync(fileURLToPath(import.meta.url))) main().catch(error => { console.error(error); process.exit(1); });
