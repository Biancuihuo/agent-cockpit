import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { createApp } from '../server/main.mjs';
import { fakeEngine } from '../server/engines.mjs';
import { RunManager } from '../server/runs.mjs';
import { Meta } from '../server/meta.mjs';
import { LocalFsBridge } from '../server/bridge.mjs';

class FakeBridge {
  constructor() { this.online = true; this.files = new Map(); }
  async status() { return { online: this.online }; }
  async write(file, data) { if (!this.online) throw Object.assign(new Error('你的 Mac 离线了'), { status: 503, code: 'DEVICE_OFFLINE' }); this.files.set(file, data); return { path: file }; }
  async list() { return { path: '.', parent: null, entries: [{ name: 'a.txt', kind: 'file', size: 3 }] }; }
  async read() { return { path: 'a.txt', data: Buffer.from('abc') }; }
}

// lifecycle: the stand-in behaves like CLI 2.1.325 (command_lifecycle, folds mid-turn messages in).
async function start({ delayMs = 5, lifecycle = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-server-'));
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, 'workspace'), { recursive: true });
  const projectsDir = path.join(home, '.claude', 'projects', 'p');
  const settings = { workspaceId: 'w', home, cwd: path.join(home, 'workspace'), projectsDir, stateDir: path.join(home, '.workspace-v2'),
    staticDir: path.join(dir, 'dist'), bridgeConfig: null, cliPath: '/bin/false', engine: 'fake', portalUrl: 'https://portal/',
    cloudcliDb: path.join(dir, 'none.db'), modelsFile: path.join(dir, 'none.json') };
  fs.mkdirSync(settings.staticDir);
  fs.writeFileSync(path.join(settings.staticDir, 'index.html'), '<!doctype html><title>v2</title>');
  const bridge = new FakeBridge();
  const app = await createApp(settings, { bridge, engine: fakeEngine({ projectsDir, delayMs, steer: lifecycle }) });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  return { app, base, bridge, settings, close: () => new Promise(resolve => { app.server.closeAllConnections?.(); app.server.close(resolve); }) };
}

function connect(base, path = '/ws?v=2') {
  const ws = new WebSocket(base.replace('http', 'ws') + path);
  const frames = [];
  const waiters = [];
  ws.on('message', raw => {
    const frame = JSON.parse(raw.toString());
    frames.push(frame);
    for (const waiter of [...waiters]) if (waiter.match(frame)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(frame); }
  });
  const next = (match, timeout = 5000) => new Promise((resolve, reject) => {
    const found = frames.find(match);
    if (found) { frames.splice(frames.indexOf(found), 1); return resolve(found); }
    const timer = setTimeout(() => reject(new Error('timeout waiting for frame; got ' + JSON.stringify(frames.map(f => f.type + ':' + (f.event?.kind || ''))))), timeout);
    waiters.push({ match, resolve: frame => { clearTimeout(timer); frames.splice(frames.indexOf(frame), 1); resolve(frame); } });
  });
  const opened = new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); ws.once('unexpected-response', (_, res) => reject(new Error('status ' + res.statusCode))); });
  return { ws, frames, next, opened, send: frame => ws.send(JSON.stringify(frame)) };
}

const finished = sessionId => f => f.type === 'run_event' && f.sessionId === sessionId && f.event.kind === 'run_finished';

test('new chat runs end to end, transcript becomes history, duplicate send is ignored', async () => {
  const s = await start();
  const c = connect(s.base);
  await c.opened;
  await c.next(f => f.type === 'welcome');
  const clientSendId = randomUUID();
  c.send({ type: 'send', clientSendId, sessionId: null, text: '你好', uploads: [], model: 'opus', effort: 'high' });
  const ack = await c.next(f => f.type === 'send_ack');
  assert.equal(ack.ok, true);
  assert.equal(ack.queued, false);
  c.send({ type: 'send', clientSendId, sessionId: null, text: '你好', uploads: [], model: 'opus' });
  const again = await c.next(f => f.type === 'send_ack');
  assert.equal(again.sessionId, ack.sessionId);
  assert.equal(again.runId, ack.runId);
  const done = await c.next(finished(ack.sessionId));
  assert.equal(done.event.outcome, 'completed');
  const kinds = c.frames.filter(f => f.type === 'run_event').map(f => f.event.kind);
  assert.ok(kinds.includes('delta'));
  assert.equal([...s.app.runs.runs.values()].length, 1);
  const page = await (await fetch(`${s.base}/api/v2/sessions/${ack.sessionId}/messages`)).json();
  assert.equal(page.items[0].blocks[0].text, '你好');
  assert.equal(page.items.at(-1).blocks[0].text, '完成。');
  const list = await (await fetch(`${s.base}/api/v2/sessions`)).json();
  assert.equal(list.sessions[0].id, ack.sessionId);
  assert.equal(list.sessions[0].title, '你好');
  assert.equal(list.sessions[0].model, 'opus');
  c.ws.close();
  await s.close();
});

test('a reconnecting client replays only what it missed', async () => {
  const s = await start({ delayMs: 20 });
  const a = connect(s.base);
  await a.opened;
  a.send({ type: 'send', clientSendId: randomUUID(), sessionId: null, text: 'slow 任务', uploads: [], model: 'default' });
  const ack = await a.next(f => f.type === 'send_ack');
  const firstMessage = await a.next(f => f.type === 'run_event' && f.event.kind === 'message');
  a.ws.terminate();
  const b = connect(s.base);
  await b.opened;
  b.send({ type: 'hello', protocol: 1, subscriptions: [{ sessionId: ack.sessionId, runId: ack.runId, afterSeq: firstMessage.seq }] });
  const replayed = await b.next(f => f.type === 'run_event' && f.seq !== null);
  assert.ok(replayed.seq > firstMessage.seq);
  // While the run is active, history excludes the run's own lines.
  const page = await (await fetch(`${s.base}/api/v2/sessions/${ack.sessionId}/messages`)).json();
  assert.equal(page.items.length, 0);
  b.send({ type: 'stop', sessionId: ack.sessionId });
  const done = await b.next(finished(ack.sessionId), 15000);
  assert.equal(done.event.outcome, 'stopped');
  b.ws.close();
  await s.close();
});

// 2026-11-15：员工也是运行中直接发（以前第二条要等这一轮结束、另起进程）。
test('employees too: a message sent while Claude works goes straight into the running turn', async () => {
  const s = await start({ delayMs: 15, lifecycle: true });
  const c = connect(s.base);
  await c.opened;
  const boot = await (await fetch(`${s.base}/api/v2/bootstrap`)).json();
  assert.equal(boot.features.steer, true);
  c.send({ type: 'send', clientSendId: randomUUID(), sessionId: null, text: '第一件', uploads: [], model: 'default' });
  const ack = await c.next(f => f.type === 'send_ack');
  const secondId = randomUUID();
  c.send({ type: 'send', clientSendId: secondId, sessionId: ack.sessionId, text: '第二件', uploads: [], model: 'default' });
  const steered = await c.next(f => f.type === 'send_ack' && f.clientSendId === secondId);
  assert.equal(steered.queued, false);
  assert.equal(steered.steered, true);
  assert.equal(steered.runId, ack.runId);
  const input = await c.next(f => f.type === 'run_event' && f.event.kind === 'user_input');
  assert.equal(input.event.clientSendId, secondId);
  assert.equal(input.event.pending, true);
  await c.next(f => f.type === 'run_event' && f.event.kind === 'input_state' && f.event.clientSendId === secondId && f.event.state === 'delivered', 10000);
  const done = await c.next(finished(ack.sessionId), 10000);
  assert.equal(done.event.outcome, 'completed');
  assert.ok(!c.frames.some(f => f.type === 'run_event' && f.event.kind === 'run_started' && f.runId !== ack.runId), 'no second run');
  const page = await (await fetch(`${s.base}/api/v2/sessions/${ack.sessionId}/messages`)).json();
  const users = page.items.filter(item => item.role === 'user' && item.blocks[0].type === 'text').map(item => item.blocks[0].text);
  assert.deepEqual(users, ['第一件', '第二件']);
  c.ws.close();
  await s.close();
});

test('a failure before any output returns the Chinese reason and the text to retry', async () => {
  const s = await start();
  const c = connect(s.base);
  await c.opened;
  c.send({ type: 'send', clientSendId: randomUUID(), sessionId: null, text: 'please fail', uploads: [], model: 'default' });
  const ack = await c.next(f => f.type === 'send_ack');
  const done = await c.next(finished(ack.sessionId));
  assert.equal(done.event.outcome, 'error');
  assert.equal(done.event.error.code, 'DEVICE_OFFLINE');
  assert.match(done.event.error.message, /Mac 离线/);
  assert.equal(done.event.retryText, 'please fail');
  c.ws.close();
  await s.close();
});

test('uploads: images stay on the server, files go to the Mac, both reach Claude', async () => {
  const s = await start();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const post = body => fetch(`${s.base}/api/v2/uploads`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
  const image = (await post({ name: '截图.png', mediaType: 'image/png', dataBase64: png.toString('base64') })).upload;
  assert.equal(image.kind, 'image');
  const file = (await post({ name: '合同.pdf', mediaType: 'application/pdf', dataBase64: Buffer.from('%PDF-1.4').toString('base64') })).upload;
  assert.equal(file.kind, 'file');
  assert.match(file.macPath, /^附件\/\d{4}-\d{2}-\d{2}\/\d{6}-合同\.pdf$/);
  assert.ok(s.bridge.files.has(file.macPath));
  const c = connect(s.base);
  await c.opened;
  c.send({ type: 'send', clientSendId: randomUUID(), sessionId: null, text: '看看', uploads: [image.id, file.id], model: 'default' });
  const ack = await c.next(f => f.type === 'send_ack');
  await c.next(finished(ack.sessionId));
  const page = await (await fetch(`${s.base}/api/v2/sessions/${ack.sessionId}/messages`)).json();
  const first = page.items[0];
  assert.equal(first.blocks[0].type, 'image');
  assert.match(first.blocks[1].text, /附件\/\d{4}-\d{2}-\d{2}\/\d{6}-合同\.pdf/);
  const bytes = Buffer.from(await (await fetch(`${s.base}/api/v2/images/${first.blocks[0].ref}`)).arrayBuffer());
  assert.deepEqual(bytes, png);
  s.bridge.online = false;
  const offline = await fetch(`${s.base}/api/v2/uploads`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'a.txt', dataBase64: 'YQ==' }) });
  assert.equal(offline.status, 503);
  c.ws.close();
  await s.close();
});

test('old CloudCLI tabs are refused so they reload; SPA and old SW are served', async () => {
  const s = await start();
  try {
    const old = connect(s.base, '/ws');
    await assert.rejects(old.opened, /426/);
    assert.equal((await fetch(`${s.base}/api/providers/sessions/running`)).status, 401);
    assert.match(await (await fetch(`${s.base}/s/abc`)).text(), /<title>v2/);
    assert.match(await (await fetch(`${s.base}/sw.js`)).text(), /unregister/);
    const raw = await new Promise(resolve => http.get(s.base + '/%2e%2e/%2e%2e/%2e%2e/etc/passwd', res => {
      let body = ''; res.on('data', d => { body += d; }); res.on('end', () => resolve({ status: res.statusCode, body }));
    }));
    assert.ok(!raw.body.includes('root:'));
    assert.ok(raw.status === 404 || /<title>v2/.test(raw.body));
  } finally { await s.close(); }
});

test('renaming and archiving a session', async () => {
  const s = await start();
  const c = connect(s.base);
  await c.opened;
  c.send({ type: 'send', clientSendId: randomUUID(), sessionId: null, text: '题目', uploads: [], model: 'default' });
  const ack = await c.next(f => f.type === 'send_ack');
  await c.next(finished(ack.sessionId));
  const patch = body => fetch(`${s.base}/api/v2/sessions/${ack.sessionId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
  assert.equal((await patch({ title: '新名字' })).session.title, '新名字');
  await patch({ archived: true });
  assert.equal((await (await fetch(`${s.base}/api/v2/sessions`)).json()).sessions.length, 0);
  assert.equal((await (await fetch(`${s.base}/api/v2/sessions?archived=1`)).json()).sessions.length, 1);
  await patch({ archived: false });
  assert.equal((await (await fetch(`${s.base}/api/v2/sessions`)).json()).sessions.length, 1);
  c.ws.close();
  await s.close();
});

test('conversations the automations start (first prompt 「[自动]」) are archived unless unarchived by hand', async () => {
  const s = await start();
  try {
    fs.mkdirSync(s.settings.projectsDir, { recursive: true });
    const write = (prompt, extra = []) => {
      const id = randomUUID();
      const lines = [{ type: 'queue-operation', operation: 'enqueue' }, ...extra,
        { type: 'user', uuid: randomUUID(), sessionId: id, message: { role: 'user', content: prompt } },
        { type: 'assistant', uuid: randomUUID(), sessionId: id, message: { role: 'assistant', content: [{ type: 'text', text: '好' }] } }];
      fs.writeFileSync(path.join(s.settings.projectsDir, id + '.jsonl'), lines.map(line => JSON.stringify(line)).join('\n') + '\n');
      return id;
    };
    const secretary = write('[自动] 【系统·开工】2026-11-15 星期日 06:16（北京时间）\n\n## 昨天的交接');
    const ticket = write([{ type: 'text', text: '[自动] 秘书派的工单 1115-2，下面是工单文件全文。' }]);
    const mine = write('帮我看看秘书今天派了什么工单');
    const quoted = write('  我想问问 [自动] 这个前缀是做什么的');
    const list = async archived => (await (await fetch(`${s.base}/api/v2/sessions${archived ? '?archived=1' : ''}`)).json()).sessions;
    const patch = (id, body) => fetch(`${s.base}/api/v2/sessions/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());

    assert.deepEqual((await list(false)).map(item => item.id).sort(), [mine, quoted].sort());
    const all = await list(true);
    assert.equal(all.length, 4);
    assert.equal(all.find(item => item.id === secretary).archived, true);
    assert.match(all.find(item => item.id === ticket).title, /^\[自动\] 秘书派的工单 1115-2/);
    assert.equal(all.find(item => item.id === mine).archived, false);

    // 取消归档 sticks for an automatic conversation; 归档 hides it again.
    assert.equal((await patch(secretary, { archived: false })).session.archived, false);
    assert.ok((await list(false)).some(item => item.id === secretary));
    await patch(secretary, { archived: true });
    assert.ok(!(await list(false)).some(item => item.id === secretary));
    // Renaming does not bring one back.
    await patch(ticket, { title: '工单 1115-2' });
    assert.ok(!(await list(false)).some(item => item.id === ticket));
    assert.equal((await list(true)).find(item => item.id === ticket).title, '工单 1115-2');
  } finally { await s.close(); }
});

test('a run cut off by a restart is reported as interrupted', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-recover-'));
  const runDir = path.join(dir, 'runs');
  fs.mkdirSync(runDir, { recursive: true });
  const sessionId = randomUUID(), runId = randomUUID();
  fs.writeFileSync(path.join(runDir, runId + '.jsonl'), JSON.stringify({ seq: 1, sessionId, runId, event: { kind: 'run_started', ts: new Date().toISOString(), text: 'x', uploads: [] } }) + '\n');
  const manager = new RunManager({ stateDir: dir, engine: null, buildOptions: () => ({}), meta: new Meta(dir), uploads: null });
  const sent = [];
  const client = { send: frame => sent.push(frame) };
  manager.addClient(client);
  manager.subscribe(client, { sessionId, runId, afterSeq: 1 });
  const last = sent.at(-1);
  assert.equal(last.event.kind, 'run_finished');
  assert.equal(last.event.outcome, 'interrupted');
  assert.equal(last.event.error.code, 'SERVER_RESTARTED');
  clearTimeout(manager.pruneTimer);
});

test('personal bridge reads (but never writes) the extra Claude cache folder', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-bridge-'));
  const root = path.join(dir, 'Claude');
  const cache = path.join(dir, 'Caches', 'ClaudeVPSBridge');
  fs.mkdirSync(path.join(cache, '效果图'), { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(cache, '效果图', '1.png'), 'png');
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'no');
  const bridge = new LocalFsBridge({ root, readRoots: [cache] });
  const got = await bridge.read(path.join(cache, '效果图', '1.png'));
  assert.equal(got.data.toString(), 'png');
  assert.equal(path.posix.basename(got.path), '1.png');
  await assert.rejects(bridge.read(path.join(cache, '..', '..', 'secret.txt')), { code: 'PATH_OUTSIDE_WORKSPACE' });
  await assert.rejects(bridge.read(cache + 'X/1.png'), { code: 'PATH_OUTSIDE_WORKSPACE' });
  await assert.rejects(bridge.write(path.join(cache, 'new.txt'), Buffer.from('x')), { code: 'PATH_OUTSIDE_WORKSPACE' });
  const plain = new LocalFsBridge({ root });
  await assert.rejects(plain.read(path.join(cache, '效果图', '1.png')), { code: 'PATH_OUTSIDE_WORKSPACE' });
  fs.rmSync(dir, { recursive: true, force: true });
});
