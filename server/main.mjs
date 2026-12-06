#!/usr/bin/env node
// Employee workspace server v2: one small process per employee, listening on
// the private Unix socket the Canada gateway already proxies to.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { History, isSessionId } from './history.mjs';
import { Meta } from './meta.mjs';
import { Bridge, LocalBridge, LocalFsBridge, fail, MAX_FILE_BYTES } from './bridge.mjs';
import { Uploads, MAX_UPLOAD_BYTES } from './uploads.mjs';
import { DocNotes } from './notes.mjs';
import { DocEditor, RemoteDocEditor } from './edits.mjs';
import { RunManager, isAnySessionId } from './runs.mjs';
import { LiveTranscripts } from './live.mjs';
import { sdkEngine, fakeEngine, employeeOptions, personalOptions } from './engines.mjs';
import { DshClient, DshEngine, DshLive, DshSessions, isDshId } from './dsh.mjs';
import { AgyClient, AgyEngine, AgyLive, AgySessions, isAgyBrainPath, isAgyId } from './agy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.pdf': 'application/pdf', '.csv': 'text/csv; charset=utf-8', '.py': 'text/plain; charset=utf-8',
  '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.zip': 'application/zip' };
const FALLBACK_MODELS = [
  { value: 'default', displayName: '默认（推荐）', description: 'Sonnet 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'sonnet', displayName: 'Sonnet', description: 'Sonnet 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'claude-fable-5-1', displayName: 'Fable', description: 'Fable 5.1', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'opus', displayName: 'Opus', description: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'haiku', displayName: 'Haiku', description: '', efforts: [] },
];
// The owner's automations (external bot bridge's day secretary and job tickets) open every conversation
// with this mark; automation runner's talk.py uses the same mark to tell them from the owner's own chats.
const AUTO_MARK = '[自动]';
export function isAutoPrompt(text) { return typeof text === 'string' && text.trimStart().startsWith(AUTO_MARK); }
// Retires the old CloudCLI service worker on employees' browsers.
const RETIRE_SW = `self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil((async()=>{for(const k of await caches.keys())await caches.delete(k);await self.registration.unregister();for(const c of await self.clients.matchAll({type:'window'}))c.navigate(c.url);})()));`;

export function settingsFromEnv(env = process.env) {
  const home = env.HOME;
  const cwd = env.EMPLOYEE_LOCAL_CWD || path.join(home, 'workspace');
  return {
    mode: env.V2_MODE === 'personal' ? 'personal' : 'employee',
    workspaceId: env.EMPLOYEE_WORKSPACE_ID || 'local',
    socketPath: env.EMPLOYEE_WEB_SOCKET || null,
    host: env.V2_HOST || '127.0.0.1',
    port: env.V2_PORT ? Number(env.V2_PORT) : null,
    home, cwd,
    readRoots: (env.V2_EXTRA_READ_ROOTS || '').split(':').filter(Boolean),
    projectsDir: env.V2_PROJECTS_DIR || path.join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-')),
    stateDir: env.V2_STATE_DIR || path.join(home, '.workspace-v2'),
    staticDir: env.V2_STATIC_DIR || path.join(HERE, '..', 'web', 'dist'),
    bridgeConfig: env.EMPLOYEE_BRIDGE_CONFIG || null,
    cliPath: env.CLAUDE_CLI_PATH || 'claude',
    engine: env.V2_ENGINE || 'sdk',
    // Send while running goes straight into the running process (desktop behaviour), for the owner and
    // employees alike (enabled by default in both modes). V2_STEER=0 turns it off.
    steer: env.V2_STEER !== '0',
    // Personal mode: the session host (optional local session host daemon) keeps its state here;
    // the browser shows "电脑上正在回复…" from it. Employees have no session host.
    sessionHostDir: env.V2_MODE === 'personal' ? env.V2_SESSION_HOST_DIR || path.join(home, '.local', 'state', 'claude-session-host') : null,
    sdkPath: env.V2_SDK_PATH || path.join(HERE, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs'),
    portalUrl: env.V2_PORTAL_URL || '',
    cloudcliDb: env.DATABASE_PATH || path.join(home, '.cloudcli', 'auth.db'),
    modelsFile: path.join(home, '.cloudcli', 'claude-native-models.json'),
    // Default model / effort for new chats (optional runtime defaults file).
    // Reads optional runtime-defaults.json if present
    // (falls back to first model + high when absent).
    runtimeDefaultsFile: env.V2_RUNTIME_DEFAULTS_FILE
      || (env.V2_MODE === 'personal'
        ? path.join(home, '.config', 'claude-mac-bridge', 'runtime-defaults.json')
        : path.join(home, '.config', 'agent-cockpit', 'runtime-defaults.json')),
    // DSH on the owner's Mac, reached through the dedicated reverse tunnel (personal mode only;
    // switched on by the token file being present, the token itself never sits in the unit file).
    dshUrl: env.V2_DSH_URL || 'http://127.0.0.1:18680',
    dshTokenFile: env.V2_MODE === 'personal' ? env.V2_DSH_TOKEN_FILE || path.join(home, '.config', 'workspace-v2', 'dsh-bridge.token') : null,
    // Antigravity (反重力) on the owner's Mac through agy-cc-bridge and its own reverse tunnel (2026-11-21);
    // same switch: the token file being present.
    agyUrl: env.V2_AGY_URL || 'http://127.0.0.1:18681',
    agyTokenFile: env.V2_MODE === 'personal' ? env.V2_AGY_TOKEN_FILE || path.join(home, '.config', 'workspace-v2', 'agy-bridge.token') : null,
  };
}

function json(response, status, body, headers = {}) {
  const data = JSON.stringify(body);
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(data), ...headers });
  response.end(data);
}
function errorBody(error) { return { error: { code: error.code || 'SERVER_ERROR', message: error.status ? error.message : '服务出错了，请稍后再试' } }; }

async function readJson(request, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw fail(413, 'UPLOAD_TOO_LARGE', '请求太大');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw fail(400, 'INVALID_REQUEST', '请求格式不对'); }
}

export function loadModels(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    const unavailable = new Set((value.unavailable_models || []).map(m => m.value || m));
    const models = (value.models || []).filter(m => m && typeof m.value === 'string' && !unavailable.has(m.value)).map(m => ({
      value: m.value, displayName: m.displayName || m.value, description: m.description || '',
      efforts: m.supportsEffort && Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels : [],
    }));
    if (models.length) return models;
  } catch {}
  return FALLBACK_MODELS;
}

// Default model / effort for a new chat. Owner workspace (default rev: 之后所有 Claude 对话默认
// Opus 5.5 + xhigh): the top-level model / effort of runtime-defaults.json, the file that also sets the
// owner's VS Code and background launches. `rev` names that choice: when it changes, every browser drops
// its remembered pick once (web selection.ts applyDefaultsRevision). Without the file: first model + high.
export function loadDefaults(models, modelsFile, defaultsFile) {
  const fallback = { model: models[0]?.value || 'default', effort: 'high' };
  if (!defaultsFile) return fallback;
  let wanted = null;
  try { wanted = JSON.parse(fs.readFileSync(defaultsFile, 'utf8')); } catch {}
  if (!wanted || typeof wanted.model !== 'string') return fallback;
  const resolved = {};
  try {
    for (const m of JSON.parse(fs.readFileSync(modelsFile, 'utf8')).models || []) {
      if (m && typeof m.value === 'string') resolved[m.value] = m.resolvedModel;
    }
  } catch {}
  // "claude-opus-5-5" is offered as "opus" (and as "default"): pick the named one so the menu says Opus.
  const model = models.find(m => m.value === wanted.model)
    || models.find(m => m.value !== 'default' && resolved[m.value] === wanted.model)
    || models.find(m => resolved[m.value] === wanted.model);
  if (!model) return fallback;
  const effort = model.efforts.includes(wanted.effort) ? wanted.effort : fallback.effort;
  return { model: model.value, effort, rev: `${model.value}/${effort}` };
}

export async function createApp(settings, overrides = {}) {
  fs.mkdirSync(settings.stateDir, { recursive: true, mode: 0o700 });
  const history = overrides.history || new History({ projectsDir: settings.projectsDir, stateDir: settings.stateDir });
  const meta = new Meta(settings.stateDir);
  await meta.importCloudcli(settings.cloudcliDb);
  const bridge = overrides.bridge || (settings.mode === 'personal' ? new LocalFsBridge({ root: settings.cwd, readRoots: settings.readRoots || [] })
    : settings.engine === 'fake' && !settings.bridgeConfig ? new LocalBridge()
    : new Bridge({ configPath: settings.bridgeConfig, localRoot: settings.cwd }));
  const uploads = new Uploads({ stateDir: settings.stateDir, bridge });
  // Reading notes live in the owner's Mac folder; employees' readers don't keep notes.
  let agyClient = null;
  const notes = settings.mode === 'personal' && bridge.resolveRead
    ? new DocNotes({ root: settings.cwd, bridge, allowExtraPath: value => !!agyClient && isAgyBrainPath(value) }) : null;
  // Editing Markdown in the reader writes the owner's Mac folder; employees' readers stay read-only.
  // Employees too (2026-11-15): their Mac is reached through the connector, which writes atomically and checks the hash.
  const editor = settings.mode === 'personal' && bridge.resolve ? new DocEditor({ root: settings.cwd, bridge })
    : settings.mode !== 'personal' && bridge.writeChecked ? new RemoteDocEditor({ bridge }) : null;
  uploads.prune();
  const engine = overrides.engine || (settings.engine === 'fake'
    ? fakeEngine({ projectsDir: settings.projectsDir, delayMs: Number(process.env.V2_FAKE_DELAY || 40), steer: settings.steer !== false })
    : await sdkEngine(settings.sdkPath));

  // DSH (DeepSeek Harness on the owner's Mac): one more engine plus its own list / history / live follow.
  const dshEnabled = settings.mode === 'personal' && !!settings.dshTokenFile && (overrides.dshClient || fs.existsSync(settings.dshTokenFile));
  const dshClient = dshEnabled ? overrides.dshClient || new DshClient({ url: settings.dshUrl, tokenFile: settings.dshTokenFile }) : null;
  let runs = null;
  const dshSessions = dshClient ? new DshSessions({ client: dshClient, meta, onChanged: () => runs?.broadcast({ type: 'sessions_changed' }) }) : null;
  // DSH's main model cannot see pictures: they are saved on the Mac and the prompt names the file (view_image reads it).
  const saveImage = async (data, mediaType) => {
    const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }[mediaType] || 'png';
    const stamp = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' });
    const target = `附件/${stamp.slice(0, 10)}/${stamp.slice(11, 19).replace(/:/g, '')}-图片-${Math.random().toString(36).slice(2, 6)}.${ext}`;
    await bridge.write(target, data);
    return path.posix.join(settings.cwd, target);
  };
  const dshEngine = dshClient ? new DshEngine({ client: dshClient, meta, saveImage, runningHint: id => dshSessions.running(id) }) : null;

  // Antigravity (the hub the VS Code Antigravity panel uses, on the owner's Mac): one more engine like DSH.
  const agyEnabled = settings.mode === 'personal' && !!settings.agyTokenFile && (overrides.agyClient || fs.existsSync(settings.agyTokenFile));
  agyClient = agyEnabled ? overrides.agyClient || new AgyClient({ url: settings.agyUrl, tokenFile: settings.agyTokenFile }) : null;
  const agySessions = agyClient ? new AgySessions({ client: agyClient, meta, onChanged: () => runs?.broadcast({ type: 'sessions_changed' }) }) : null;
  const agyEngine = agyClient ? new AgyEngine({ client: agyClient, meta }) : null;

  runs = new RunManager({
    stateDir: settings.stateDir, engine, meta, uploads, dshEngine, agyEngine,
    // Send while running goes straight into the running process (desktop behaviour), owner and employees.
    // An employee process keeps the credential it started with until the turn ends; if the supervisor
    // revokes it meanwhile the turn fails as before (AUTH_EXPIRED) and unseen messages return to the composer.
    steer: settings.steer !== false,
    buildOptions: options => {
      if (options.dsh) {
        const efforts = ['off', 'low', 'high', 'max'];
        return { ...options, effort: efforts.includes(options.effort) ? options.effort : undefined, cwd: settings.cwd };
      }
      if (options.agy) return { ...options, effort: typeof options.effort === 'string' ? options.effort : undefined, cwd: settings.cwd };
      // Only pass an effort level the chosen model supports.
      const model = loadModels(settings.modelsFile).find(item => item.value === (options.model || 'default'));
      const effort = model && model.efforts.includes(options.effort) ? options.effort : undefined;
      const build = settings.mode === 'personal' ? personalOptions : employeeOptions;
      return build({ ...options, effort, cwd: settings.cwd, cliPath: settings.cliPath });
    },
  });
  // Turns written by other windows (VS Code through the session host, background turns) reach open pages.
  const live = new LiveTranscripts({ history, runs, hostDir: settings.sessionHostDir || null, ...(overrides.live || {}) });
  // The same for DSH conversations (the VS Code DSH panel, queued turns), from DSH's own follow stream.
  // Old-format DSH conversations are only read, never followed (following one upgrades it in place).
  const skipFollow = async id => {
    if (runs.activeRun(id)) return false;
    if (dshSessions.isLegacy(id)) return true;
    try {
      const projections = await dshClient.rpc('projections', { sessionId: id }, { timeoutMs: 8000 });
      if (projections?.kind === 'migration-required') { dshSessions.legacy.add(id); return true; }
    } catch {}
    return false;
  };
  const dshLive = dshEngine ? new DshLive({ engine: dshEngine, runs, skipFollow }) : null;
  if (dshLive) runs.watchSubscriptions((kind, client, sessionId) => {
    if (!isDshId(sessionId)) return;
    if (kind === 'add') dshLive.added(client, sessionId); else dshLive.removed(sessionId);
  });
  // Antigravity conversations: turns from the VS Code panel and background work, from the bridge's follow.
  const agyLive = agyEngine ? new AgyLive({ engine: agyEngine, runs, onChanged: () => { if (agySessions) agySessions.listAt = 0; runs?.broadcast({ type: 'sessions_changed' }); } }) : null;
  if (agyLive) runs.watchSubscriptions((kind, client, sessionId) => {
    if (!isAgyId(sessionId)) return;
    if (kind === 'add') agyLive.added(client, sessionId); else agyLive.removed(sessionId);
  });

  async function summaries(includeArchived) {
    const active = new Set(runs.runStates().map(run => run.sessionId));
    const [files, dshList, agyList] = await Promise.all([history.list(), dshSessions ? dshSessions.list(includeArchived, active) : [],
      agySessions ? agySessions.list(includeArchived, active) : []]);
    const byId = new Map(files.map(file => [file.id, file]));
    const dshIds = new Set(dshList.map(item => item.id));
    const agyIds = new Set(agyList.map(item => item.id));
    for (const run of runs.runs.values()) {
      if (byId.has(run.sessionId) || dshIds.has(run.sessionId) || agyIds.has(run.sessionId)) continue;
      if (isAgyId(run.sessionId)) {
        // An Antigravity chat cc just started: the hub's summary list may not show it yet.
        const info = meta.get(run.sessionId);
        if (info.archived && !includeArchived) continue;
        agyList.push({ id: run.sessionId, engine: 'agy', title: info.title || info.firstPrompt || '反重力对话', createdAt: info.createdAt || run.startedAt, updatedAt: run.startedAt,
          sizeBytes: 0, archived: info.archived === true, running: active.has(run.sessionId), ...(info.model ? { model: info.model } : {}), ...(info.effort ? { effort: info.effort } : {}) });
        continue;
      }
      if (isDshId(run.sessionId)) {
        // A DSH chat cc just started: DSH's list does not show it until its first prompt lands.
        const info = meta.get(run.sessionId);
        if (info.archived && !includeArchived) continue;
        dshList.push({ id: run.sessionId, engine: 'dsh', title: info.title || info.firstPrompt || 'DSH 对话', createdAt: info.createdAt || run.startedAt, updatedAt: run.startedAt,
          sizeBytes: 0, archived: info.archived === true, running: active.has(run.sessionId), ...(info.model ? { model: info.model } : {}), ...(info.effort ? { effort: info.effort } : {}) });
        continue;
      }
      byId.set(run.sessionId, { id: run.sessionId, sizeBytes: 0, mtime: new Date(run.startedAt), birthtime: new Date(run.startedAt) });
    }
    const out = [...dshList, ...agyList];
    for (const file of byId.values()) {
      const info = meta.get(file.id);
      if (info.archived === true && !includeArchived) continue;
      let first = info.firstPrompt || null;
      if (!first && !info.title) {
        first = await history.firstPrompt(file.id);
        if (first) meta.update(file.id, { firstPrompt: first });
      }
      // Conversations the secretary system starts on its own (first prompt begins with 「[自动]」: the day's
      // secretary chat, dispatched tickets) count as archived until unarchived by hand (archived: false).
      const archived = typeof info.archived === 'boolean' ? info.archived : isAutoPrompt(first);
      if (archived && !includeArchived) continue;
      const title = info.title || first || '新对话';
      const updated = Math.max(file.mtime.getTime(), info.updatedAt ? Date.parse(info.updatedAt) || 0 : 0);
      out.push({ id: file.id, title, createdAt: info.createdAt || file.birthtime.toISOString(), updatedAt: new Date(updated).toISOString(),
        sizeBytes: file.sizeBytes, archived, running: active.has(file.id),
        ...(info.model ? { model: info.model } : {}), ...(info.effort ? { effort: info.effort } : {}) });
    }
    out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return out;
  }

  function serveStatic(request, response, pathname) {
    if (pathname === '/sw.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      return response.end(RETIRE_SW);
    }
    let decoded;
    try { decoded = decodeURIComponent(pathname); } catch { return json(response, 400, { error: { code: 'INVALID_PATH', message: '路径无效' } }); }
    const root = path.resolve(settings.staticDir);
    let file = path.resolve(root, '.' + decoded);
    if (file !== root && !file.startsWith(root + path.sep)) return json(response, 404, { error: { code: 'NOT_FOUND', message: '页面不存在' } });
    let stat = null;
    try { stat = fs.statSync(file); } catch {}
    if (!stat || !stat.isFile()) {
      if (path.extname(decoded) && decoded.startsWith('/assets/')) return json(response, 404, { error: { code: 'NOT_FOUND', message: '文件不存在' } });
      file = path.join(root, 'index.html');
      try { stat = fs.statSync(file); } catch { return json(response, 503, { error: { code: 'NOT_BUILT', message: '网页还没有构建' } }); }
    }
    const immutable = file.includes(path.sep + 'assets' + path.sep);
    response.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Content-Length': stat.size,
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-store' });
    if (request.method === 'HEAD') return response.end();
    fs.createReadStream(file).on('error', () => response.destroy()).pipe(response);
  }

  async function api(request, response, url) {
    const parts = url.pathname.split('/').filter(Boolean).slice(2); // after api/v2
    const method = request.method;
    if (method === 'GET' && parts[0] === 'bootstrap') {
      const models = loadModels(settings.modelsFile);
      const [dshModels, agyModels] = await Promise.all([dshSessions ? dshSessions.catalog() : [], agySessions ? agySessions.catalog() : []]);
      // Absolute work folder on the Mac: links in replies inside it can be edited in the reader.
      const workFolder = editor ? editor.root || await editor.workFolder?.() : null;
      return json(response, 200, { protocol: 1, workspaceId: settings.workspaceId, portalUrl: settings.portalUrl, models: [...models, ...dshModels, ...agyModels],
        defaults: loadDefaults(models, settings.modelsFile, settings.runtimeDefaultsFile), limits: { maxUploadBytes: MAX_UPLOAD_BYTES, maxImageEdge: 1568 },
        features: { notes: !!notes, edit: !!editor, steer: runs.steer, dsh: !!dshSessions, agy: !!agySessions }, ...(workFolder ? { workFolder } : {}) });
    }
    if (method === 'GET' && parts[0] === 'status') {
      const [mac, dsh, agy] = await Promise.all([bridge.status(), dshSessions ? dshSessions.checkStatus() : null, agySessions ? agySessions.checkStatus() : null]);
      return json(response, 200, { mac, ...(dsh ? { dsh: { online: dsh.online, ...(dsh.reason ? { reason: dsh.reason } : {}) } } : {}),
        ...(agy ? { agy: { online: agy.online, ...(agy.reason ? { reason: agy.reason } : {}) } } : {}), checkedAt: new Date().toISOString() });
    }
    if (parts[0] === 'sessions' && parts.length === 1 && method === 'GET') {
      return json(response, 200, { sessions: await summaries(url.searchParams.get('archived') === '1') });
    }
    if (parts[0] === 'sessions' && parts.length === 2 && method === 'PATCH') {
      const id = parts[1];
      if (!isAnySessionId(id) || (isDshId(id) && !dshSessions) || (isAgyId(id) && !agySessions)) throw fail(404, 'NOT_FOUND', '对话不存在');
      const body = await readJson(request, 64 * 1024);
      const patch = {};
      if (typeof body.title === 'string') patch.title = body.title.trim().slice(0, 200) || null;
      // Kept as true / false: unarchiving a 「[自动]」 conversation has to stick (see summaries).
      if (typeof body.archived === 'boolean') patch.archived = body.archived;
      if (isDshId(id) && patch.title) {
        // DSH keeps its own title (the VS Code panel shows the same one).
        try { await dshSessions.rename(id, patch.title); delete patch.title; }
        catch (error) { if (error.code === 'DSH_OFFLINE' || error.code === 'DSH_AUTH') throw fail(503, error.code, error.message); }
      }
      meta.update(id, patch);
      runs.broadcast({ type: 'sessions_changed' });
      const session = (await summaries(true)).find(item => item.id === id);
      return json(response, 200, { session: session || null });
    }
    // DSH keeps unsent prompts in its own queue (they run one by one at the next wake-up): show / clear them.
    if (parts[0] === 'sessions' && parts.length === 3 && parts[2] === 'queue' && method === 'POST' && dshSessions && isDshId(parts[1])) {
      const id = parts[1];
      const body = await readJson(request, 64 * 1024);
      const hub = dshEngine.hub(id);
      if (!(await hub.waitUp(10000))) throw fail(503, 'DSH_OFFLINE', '电脑上的 DSH 连不上，稍后再试。');
      const ids = body.action === 'clear' ? hub.inbox['next-turn'].map(item => item.id) : typeof body.remove === 'string' ? [body.remove] : [];
      let removed = 0;
      for (const itemId of ids) {
        try { await dshClient.rpc('updateQueue', { sessionId: id, itemId, action: { kind: 'remove' } }); removed++; }
        catch (error) { if (error.code !== 'session/queue-item-not-found') throw fail(502, 'DSH_FAILED', '清理排队消息失败：' + error.message); }
      }
      return json(response, 200, { removed });
    }
    if (parts[0] === 'sessions' && parts.length === 3 && parts[2] === 'messages' && method === 'GET') {
      const id = parts[1];
      const before = url.searchParams.get('before');
      let page;
      if (isAgyId(id)) {
        if (!agySessions) throw fail(404, 'NOT_FOUND', '对话不存在');
        try { page = await agySessions.page(id, { limit: url.searchParams.get('limit'), before }); }
        catch (error) {
          if (error.code === 'AGY_OFFLINE' || error.code === 'AGY_AUTH' || error.code === 'AGY_HUB_DOWN') throw fail(503, error.code, error.message);
          // A chat cc just started: no transcript until the first step lands.
          if (error.code === 'NOT_FOUND' && (runs.runs.has(id) || meta.get(id).createdAt)) page = { items: [], before: null };
          else throw error;
        }
      } else if (isDshId(id)) {
        if (!dshSessions) throw fail(404, 'NOT_FOUND', '对话不存在');
        try { page = await dshSessions.page(id, { limit: url.searchParams.get('limit'), before }); }
        catch (error) {
          if (error.code === 'DSH_OFFLINE' || error.code === 'DSH_AUTH') throw fail(503, error.code, error.message);
          // A chat cc just started: DSH has no record of it until the first prompt lands.
          if ((error.code === 'NOT_FOUND' || error.code === 'session/not-found') && (runs.runs.has(id) || meta.get(id).createdAt)) page = { items: [], before: null };
          else if (error.code === 'session/not-found') throw fail(404, 'NOT_FOUND', '对话不存在');
          else throw error;
        }
      } else {
        try { page = await history.page(id, { limit: url.searchParams.get('limit'), before }); }
        catch (error) {
          // A brand-new chat has no transcript until Claude writes its first line.
          if (error.code === 'NOT_FOUND' && (runs.runs.has(id) || meta.get(id).createdAt)) page = { items: [], before: null };
          else throw error;
        }
      }
      const run = runs.activeRun(id);
      if (run && !before) page.items = page.items.filter(item => !item.ts || item.ts < run.startedAt);
      return json(response, 200, page);
    }
    if (parts[0] === 'images' && parts.length === 2 && method === 'GET') {
      const ref = parts[1];
      let image = null;
      if (ref.startsWith('t.')) {
        const match = ref.match(/^t\.([0-9a-f-]{36})\.(\d+)\.(\d+(?:-\d+)?)$/);
        if (match) image = await history.image(match[1], Number(match[2]), match[3]);
      } else if (ref.startsWith('a.') && agyClient) {
        // Pictures in Antigravity conversations stay on the Mac next to the transcript.
        const match = ref.match(/^a\.([0-9a-f-]{36})\.(\d+)\.(\d+)$/);
        if (match) { try { image = await agyClient.media(match[1], match[2], match[3]); } catch {} }
      } else if (ref.startsWith('l.')) {
        const file = runs.liveImageFile(ref.slice(2));
        if (file) image = { mediaType: MIME[path.extname(file)] || 'application/octet-stream', data: fs.readFileSync(file) };
      }
      if (!image) throw fail(404, 'NOT_FOUND', '图片不存在');
      response.writeHead(200, { 'Content-Type': image.mediaType, 'Content-Length': image.data.length, 'Cache-Control': 'private, max-age=604800, immutable' });
      return response.end(image.data);
    }
    if (parts[0] === 'uploads' && parts.length === 1 && method === 'POST') {
      const body = await readJson(request, Math.ceil(MAX_UPLOAD_BYTES * 1.4) + 4096);
      return json(response, 200, { upload: await uploads.create(body) });
    }
    if (parts[0] === 'files' && parts.length === 1 && method === 'GET') {
      return json(response, 200, await bridge.list(url.searchParams.get('path') || '.'));
    }
    if (parts[0] === 'files' && parts[1] === 'content' && method === 'GET') {
      const requested = url.searchParams.get('path') || '';
      let result;
      if (agyClient && isAgyBrainPath(requested)) {
        try { result = await agyClient.file(requested); }
        catch (error) {
          if (error.status) throw error;
          throw fail(503, error.code || 'AGY_OFFLINE', error.message || '暂时连不上电脑上的反重力');
        }
      } else {
        result = await bridge.read(requested);
      }
      const { path: relative, data } = result;
      const name = path.posix.basename(relative);
      const headers = { 'Content-Type': MIME[path.extname(name).toLowerCase()] || 'application/octet-stream', 'Content-Length': data.length, 'Cache-Control': 'no-store' };
      if (url.searchParams.get('download') === '1') headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;
      response.writeHead(200, headers);
      return response.end(data);
    }
    if (parts[0] === 'files' && parts[1] === 'content' && parts.length === 2 && method === 'POST' && editor) {
      return json(response, 200, await editor.save(await readJson(request, MAX_FILE_BYTES * 2 + 64 * 1024)));
    }
    if (parts[0] === 'notes' && parts.length === 1 && notes) {
      if (method === 'GET') return json(response, 200, await notes.get(url.searchParams.get('path') || ''));
      if (method === 'POST') return json(response, 200, await notes.apply(await readJson(request, 4 * 1024 * 1024)));
    }
    throw fail(404, 'NOT_FOUND', '接口不存在');
  }

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://workspace');
    try {
      if (url.pathname === '/health') return json(response, 200, { status: 'ok', engine: engine.name, runs: runs.runStates().length, following: live.watchers.size,
        ...(dshEngine ? { dsh: { hubs: dshEngine.hubs.size, following: dshLive.watchers.size } } : {}),
        ...(agyEngine ? { agy: { hubs: agyEngine.hubs.size, following: agyLive.watchers.size } } : {}) });
      if (url.pathname.startsWith('/api/v2/')) return await api(request, response, url);
      // An old CloudCLI tab polls this path when its socket fails; 401 makes it reload into v2.
      if (url.pathname.startsWith('/api/')) return json(response, 401, { error: { code: 'UPGRADED', message: '工作台已升级，请刷新页面' } });
      if (!['GET', 'HEAD'].includes(request.method)) throw fail(405, 'METHOD_NOT_ALLOWED', '不支持的请求');
      return serveStatic(request, response, url.pathname);
    } catch (error) {
      if (!error.status) console.error('request failed', url.pathname, error);
      if (!response.headersSent) json(response, error.status || 500, errorBody(error)); else response.destroy();
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });
  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url, 'http://workspace');
    // Old CloudCLI tabs connect without v=2; refusing them sends them through a reload.
    if (url.pathname !== '/ws' || url.searchParams.get('v') !== '2') {
      socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(request, socket, head, ws => {
      let alive = true;
      const client = {
        send(frame) {
          if (ws.readyState !== ws.OPEN) return;
          if (ws.bufferedAmount > 8 * 1024 * 1024) { ws.terminate(); return; }
          ws.send(JSON.stringify(frame));
        },
      };
      runs.addClient(client);
      ws.on('pong', () => { alive = true; });
      const heartbeat = setInterval(() => {
        if (!alive) { ws.terminate(); return; }
        alive = false;
        try { ws.ping(); } catch {}
      }, 30000);
      ws.on('message', async raw => {
        alive = true;
        let frame;
        try { frame = JSON.parse(raw.toString()); } catch { return client.send({ type: 'error', code: 'INVALID_REQUEST', message: '消息格式不对' }); }
        try {
          if (frame.type === 'ping') client.send({ type: 'pong', t: frame.t });
          else if (frame.type === 'hello') runs.hello(client, frame.subscriptions);
          else if (frame.type === 'subscribe') runs.subscribe(client, frame);
          else if (frame.type === 'unsubscribe') runs.unsubscribe(client, frame.sessionId);
          else if (frame.type === 'send') await runs.send(client, frame);
          else if (frame.type === 'stop') await runs.stop(frame.sessionId);
        } catch (error) {
          console.error('ws frame failed', frame?.type, error);
          if (frame?.type === 'send') client.send({ type: 'send_ack', clientSendId: frame.clientSendId, ok: false, code: 'SERVER_ERROR', message: '服务出错了，请再试一次' });
        }
      });
      ws.on('close', () => { clearInterval(heartbeat); runs.removeClient(client); });
      ws.on('error', () => {});
    });
  });

  return { server, runs, history, meta, bridge, uploads, engine, live, editor, dshEngine, dshLive, dshSessions, agyEngine, agyLive, agySessions };
}

async function main() {
  const settings = settingsFromEnv();
  const app = await createApp(settings);
  const { server, runs } = app;
  if (settings.socketPath) {
    fs.rmSync(settings.socketPath, { force: true });
    server.listen(settings.socketPath, () => { fs.chmodSync(settings.socketPath, 0o600); console.log('workspace v2 listening on', settings.socketPath, 'engine', app.engine.name); });
  } else {
    server.listen(settings.port || 5190, settings.host, () => console.log('workspace v2 listening on', settings.port || 5190, 'engine', app.engine.name));
  }
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await runs.shutdown();
    app.live.close();
    app.dshLive?.close();
    app.dshEngine?.close();
    app.agyLive?.close();
    app.agyEngine?.close();
    app.meta.flush();
    server.close();
    setTimeout(() => process.exit(0), 800).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

// The release is started through the `current` symlink; compare real paths.
const entry = process.argv[1] ? (() => { try { return fs.realpathSync(process.argv[1]); } catch { return null; } })() : null;
if (entry && entry === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().catch(error => { console.error(error); process.exit(1); });
}
