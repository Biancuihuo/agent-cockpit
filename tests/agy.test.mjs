// 2026-11-21：cc 里接入电脑上的反重力（Antigravity，VS Code 里那个反重力后台）。用一个讲同样协议的假 agy-cc-bridge
// 跑完整链路：步骤转换、列表、历史、新建、发送、运行中插话、停止、VS Code 面板里的回合、图片、桥连不上。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { createApp } from '../server/main.mjs';
import { fakeEngine } from '../server/engines.mjs';
import { AgyClient, agyMessage, isAgyBrainPath, isAgyId, userRequestText, toolOutputText } from '../server/agy.mjs';
import { startFakeAgy } from './fake-agy-bridge.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, ms = 6000, what = 'condition') {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + what);
    await pause(5);
  }
}

class FakeBridge {
  async status() { return { online: true }; }
  async write(file, data) { return { path: file, size: data.length }; }
  async list() { return { path: '.', parent: null, entries: [] }; }
  async read() { return { path: 'a.txt', data: Buffer.from('abc') }; }
}

async function start(t, { fakeOptions = {}, agyUrl } = {}) {
  const fake = await startFakeAgy({ stepMs: 25, ...fakeOptions });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-agy-'));
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, 'workspace'), { recursive: true });
  const projectsDir = path.join(home, '.claude', 'projects', 'p');
  fs.mkdirSync(projectsDir, { recursive: true });
  const tokenFile = path.join(dir, 'agy.token');
  fs.writeFileSync(tokenFile, fake.token + '\n', { mode: 0o600 });
  const settings = { mode: 'personal', workspaceId: 'w', home, cwd: path.join(home, 'workspace'), projectsDir, stateDir: path.join(home, '.workspace-v2'),
    staticDir: path.join(dir, 'dist'), bridgeConfig: null, cliPath: '/bin/false', engine: 'fake', portalUrl: 'https://portal/',
    cloudcliDb: path.join(dir, 'none.db'), modelsFile: path.join(dir, 'none.json'), sessionHostDir: null, readRoots: [],
    dshTokenFile: null, agyUrl: agyUrl || fake.url, agyTokenFile: tokenFile };
  fs.mkdirSync(settings.staticDir);
  fs.writeFileSync(path.join(settings.staticDir, 'index.html'), '<!doctype html><title>v2</title>');
  const app = await createApp(settings, { bridge: new FakeBridge(), engine: fakeEngine({ projectsDir, delayMs: 5, steer: true }) });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const sockets = [];
  t.after(async () => {
    for (const ws of sockets) ws.terminate();
    await app.runs.shutdown();
    app.live.close();
    app.agyLive?.close();
    app.agyEngine?.close();
    clearTimeout(app.runs.pruneTimer);
    await new Promise(resolve => { app.server.closeAllConnections?.(); app.server.close(resolve); });
    await fake.close();
    await pause(30);
    clearTimeout(app.meta.timer);
    app.meta.timer = null;
    clearTimeout(app.agySessions?.changedTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const connect = async () => {
    const ws = new WebSocket(base.replace('http', 'ws') + '/ws?v=2');
    sockets.push(ws);
    const frames = [];
    ws.on('message', raw => frames.push(JSON.parse(raw.toString())));
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    await until(() => frames.some(f => f.type === 'welcome'), 5000, 'welcome');
    const runEvents = (runId, kind) => frames.filter(f => f.type === 'run_event' && f.runId === runId && (!kind || f.event.kind === kind));
    return {
      ws, frames, runEvents,
      send: frame => ws.send(JSON.stringify(frame)),
      ack: id => frames.find(f => f.type === 'send_ack' && f.clientSendId === id),
      appended: sessionId => frames.filter(f => f.type === 'session_append' && f.sessionId === sessionId).flatMap(f => f.messages),
      hosts: sessionId => frames.filter(f => f.type === 'session_host' && f.sessionId === sessionId).map(f => f.host),
    };
  };
  const get = async p => { const res = await fetch(base + p); const type = res.headers.get('content-type') || ''; return { status: res.status, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()), type }; };
  return { app, fake, base, connect, get };
}

async function sendAndAck(c, frame) {
  const clientSendId = frame.clientSendId || randomUUID();
  c.send({ type: 'send', uploads: [], ...frame, clientSendId });
  await until(() => c.ack(clientSendId), 6000, 'ack');
  return c.ack(clientSendId);
}

test('step converter: typed words without the hub\'s wrappers, thinking + text + tool calls, tool output paired and trimmed, injections hidden', () => {
  assert.equal(userRequestText('<USER_REQUEST>\n列文件\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nx\n</ADDITIONAL_METADATA>'), '列文件');
  assert.equal(toolOutputText('Created At: a\nCompleted At: b\nCreated At: a\nCompleted At: b\nCommand exited with code 0.'), 'Command exited with code 0.');
  const uuid = randomUUID();
  const user = agyMessage({ step_index: 3, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\n列文件\n</USER_REQUEST>', created_at: '2026-11-21T00:00:00Z',
    media: [{ mime_type: 'image/png', uri: 'file:///x.png' }] }, uuid);
  assert.equal(user.id, 'agy-3');
  assert.deepEqual(user.blocks.map(b => b.type), ['image', 'text']);
  assert.equal(user.blocks[0].ref, `a.${uuid}.3.0`);
  assert.equal(user.blocks[1].text, '列文件');
  const planner = agyMessage({ step_index: 4, type: 'PLANNER_RESPONSE', thinking: '想', content: '好', tool_calls: [{ id: 'agy-4-0', name: 'run_command', args: { CommandLine: 'ls', toolSummary: 'x' } }] }, uuid);
  assert.deepEqual(planner.blocks.map(b => b.type), ['thinking', 'text', 'tool_use']);
  assert.deepEqual(planner.blocks[2], { type: 'tool_use', id: 'agy-4-0', name: 'run_command', input: { command: 'ls', summary: 'x' } });
  assert.equal(planner.apiMessageId, 'agy-msg-4');
  const result = agyMessage({ step_index: 5, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: 'Created At: a\nCompleted At: b\nok', tool: { id: 'agy-4-0', name: 'run_command' } }, uuid);
  assert.deepEqual(result.blocks[0], { type: 'tool_result', toolUseId: 'agy-4-0', isError: false, content: [{ type: 'text', text: 'ok' }] });
  const failed = agyMessage({ step_index: 6, type: 'GENERIC', source: 'MODEL', status: 'ERROR', error: 'file does not exist', content: 'Created At: a\nCompleted At: b\nEncountered error', tool: { id: 'agy-4-1', name: 'read_file' } }, uuid);
  assert.equal(failed.blocks[0].isError, true);
  assert.equal(agyMessage({ step_index: 7, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: 'Reminder: work efficiently' }, uuid), null);
  assert.match(agyMessage({ step_index: 8, type: 'CHECKPOINT', source: 'SYSTEM', content: '# Resuming' }, uuid).blocks[0].text, /压缩/);
});

test('client: wrong token is AGY_AUTH, nothing listening is AGY_OFFLINE (fast)', async t => {
  const fake = await startFakeAgy();
  t.after(() => fake.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-agy-client-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const good = path.join(dir, 'good'); fs.writeFileSync(good, fake.token);
  const bad = path.join(dir, 'bad'); fs.writeFileSync(bad, 'b'.repeat(64));
  assert.equal((await new AgyClient({ url: fake.url, tokenFile: good }).ping()).ok, true);
  await assert.rejects(new AgyClient({ url: fake.url, tokenFile: bad }).rpc('list'), error => error.code === 'AGY_AUTH');
  const startedAt = Date.now();
  await assert.rejects(new AgyClient({ url: 'http://127.0.0.1:1', tokenFile: good }).rpc('list'), error => error.code === 'AGY_OFFLINE');
  assert.ok(Date.now() - startedAt < 3000);
});

test('session list, models and status: Antigravity conversations sit beside the others with an agy- id', async t => {
  const s = await start(t);
  const id = randomUUID();
  s.fake.methods.prompt({ id, clientMessageId: 'seed', text: '整理一下目录' });
  await until(() => s.fake.sessions.get(id).steps.length >= 4 && !s.fake.sessions.get(id).running, 6000, 'seed turn');
  s.app.agySessions.listAt = 0;
  const list = (await s.get('/api/v2/sessions')).body.sessions;
  const item = list.find(x => x.id === 'agy-' + id);
  assert.ok(item, 'listed');
  assert.equal(item.engine, 'agy');
  assert.equal(item.title, '整理一下目录');
  const boot = (await s.get('/api/v2/bootstrap')).body;
  assert.equal(boot.features.agy, true);
  assert.deepEqual(boot.models.filter(m => m.engine === 'agy').map(m => [m.value, m.efforts.join('/')]), [['agy:gemini-4-neon', 'low/medium/high/xhigh'], ['agy:gemini-3.8-flash', 'low/medium/high']]);
  assert.equal((await s.get('/api/v2/status')).body.agy.online, true);
  s.fake.hubDown = true;
  s.app.agySessions.status.checkedAt = 0;
  assert.deepEqual((await s.get('/api/v2/status')).body.agy, { online: false, reason: 'hub' });
});

test('history page: pages back with a step cursor, our words without the hub\'s wrappers, missing chats are 404', async t => {
  const s = await start(t);
  const id = randomUUID();
  const sess = s.fake.session(id);
  for (let i = 0; i < 3; i++) {
    s.fake.methods.prompt({ id, clientMessageId: 'h' + i, text: '问题 ' + i });
    await until(() => sess.turns === i + 1 && !sess.running, 6000, 'turn ' + i);
  }
  const page = (await s.get(`/api/v2/sessions/agy-${id}/messages?limit=4`)).body;
  assert.ok(page.items.length >= 3);
  assert.ok(page.before);
  assert.ok(!JSON.stringify(page).includes('ADDITIONAL_METADATA'));
  const older = (await s.get(`/api/v2/sessions/agy-${id}/messages?limit=200&before=${page.before}`)).body;
  const texts = [...older.items, ...page.items].filter(m => m.role === 'user' && m.blocks[0]?.type === 'text').map(m => m.blocks[0].text);
  assert.deepEqual(texts, ['问题 0', '问题 1', '问题 2']);
  assert.equal((await s.get(`/api/v2/sessions/agy-${randomUUID()}/messages`)).status, 404);
});

test('a new Antigravity chat: created with our id and model, streams like a Claude run, ends completed, history matches', async t => {
  const s = await start(t);
  const c = await s.connect();
  const ack = await sendAndAck(c, { sessionId: null, text: '列出当前目录前 3 个文件', model: 'agy:gemini-3.8-flash', effort: 'low' });
  assert.equal(ack.ok, true);
  assert.ok(isAgyId(ack.sessionId));
  await until(() => c.runEvents(ack.runId, 'run_finished').length === 1, 8000, 'run finished');
  assert.equal(c.runEvents(ack.runId, 'run_finished')[0].event.outcome, 'completed');
  const uuid = ack.sessionId.slice(4);
  const created = s.fake.calls.find(call => call.method === 'create');
  assert.deepEqual([created.params.id, created.params.family, created.params.effort, created.params.text], [uuid, 'gemini-3.8-flash', 'low', '列出当前目录前 3 个文件']);
  const prompt = s.fake.calls.find(call => call.method === 'prompt');
  assert.equal(prompt.params.text, '列出当前目录前 3 个文件');
  assert.ok(prompt.params.clientMessageId);
  assert.ok(c.runEvents(ack.runId, 'delta').length > 0, 'streamed text');
  const messages = c.runEvents(ack.runId, 'message').map(f => f.event.message);
  assert.ok(messages.some(m => m.role === 'assistant' && m.blocks.some(b => b.type === 'tool_use' && b.name === 'run_command' && b.input.command === 'ls')));
  assert.ok(messages.some(m => m.role === 'user' && m.blocks[0].type === 'tool_result' && m.blocks[0].content[0].text.startsWith('Command exited')));
  assert.ok(!messages.some(m => m.role === 'user' && m.blocks[0].type === 'text'), 'our own prompt is not echoed back');
  assert.equal(c.runEvents(ack.runId, 'input_state')[0].event.state, 'delivered');
  const page = (await s.get(`/api/v2/sessions/${ack.sessionId}/messages`)).body;
  for (const m of messages) assert.ok(page.items.some(item => item.id === m.id), 'history has ' + m.id);
  const list = (await s.get('/api/v2/sessions')).body.sessions;
  assert.equal(list.find(x => x.id === ack.sessionId)?.engine, 'agy');
});

test('sent while Antigravity is working: folded into the running turn, one run, delivered, answered in the same turn', async t => {
  const s = await start(t, { fakeOptions: { slowSteps: 150 } });
  const id = randomUUID();
  const sess = s.fake.session(id);
  const c = await s.connect();
  const ack = await sendAndAck(c, { sessionId: 'agy-' + id, text: 'slow job', model: 'agy:gemini-4-neon', effort: 'high' });
  await until(() => sess.running && sess.steps.some(st => st.type === 'PLANNER_RESPONSE'), 6000, 'tool running');
  const second = await sendAndAck(c, { sessionId: 'agy-' + id, text: '顺便看看日志', model: 'agy:gemini-4-neon', effort: 'high' });
  assert.equal(second.steered, true);
  assert.equal(second.runId, ack.runId);
  assert.equal(c.runEvents(ack.runId, 'user_input')[0].event.pending, true);
  await until(() => c.runEvents(ack.runId, 'run_finished').length === 1, 8000, 'finished');
  const states = c.runEvents(ack.runId, 'input_state').map(f => [f.event.clientSendId, f.event.state]);
  assert.ok(states.some(([cid, state]) => cid === second.clientSendId && state === 'delivered'));
  const texts = c.runEvents(ack.runId, 'message').flatMap(f => f.event.message.blocks).filter(b => b.type === 'text').map(b => b.text).join(' ');
  assert.match(texts, /也看到了补充：顺便看看日志/);
  assert.equal(sess.turns, 1, 'one Antigravity turn');
});

test('stop: cancels the turn in Antigravity, the run ends stopped', async t => {
  const s = await start(t, { fakeOptions: { slowSteps: 2000 } });
  const id = randomUUID();
  const sess = s.fake.session(id);
  const c = await s.connect();
  const ack = await sendAndAck(c, { sessionId: 'agy-' + id, text: 'slow job', model: 'agy:gemini-4-neon' });
  await until(() => sess.running && sess.steps.some(st => st.type === 'PLANNER_RESPONSE'), 6000, 'tool running');
  c.send({ type: 'stop', sessionId: 'agy-' + id });
  await until(() => c.runEvents(ack.runId, 'run_finished').length === 1, 8000, 'finished');
  assert.equal(c.runEvents(ack.runId, 'run_finished')[0].event.outcome, 'stopped');
  assert.ok(s.fake.calls.some(call => call.method === 'cancel' && call.params.id === id));
  await until(() => sess.status === 'idle', 2000, 'idle');
});

test('turns typed in the VS Code Antigravity panel reach the open page live, with a replying indicator', async t => {
  const s = await start(t);
  const id = randomUUID();
  s.fake.session(id);
  const c = await s.connect();
  c.send({ type: 'subscribe', sessionId: 'agy-' + id });
  await until(() => s.app.agyLive.watchers.get('agy-' + id)?.hub.up, 6000, 'following');
  s.fake.promptFromElsewhere(id, '面板里发的问题');
  await until(() => c.appended('agy-' + id).some(m => m.role === 'assistant' && m.blocks.some(b => b.type === 'text' && /完成/.test(b.text))), 8000, 'panel turn appended');
  assert.ok(c.appended('agy-' + id).some(m => m.role === 'user' && m.blocks[0].text === '面板里发的问题'));
  assert.ok(c.hosts('agy-' + id).some(h => h?.busy === true && h.engine === 'agy'));
  await until(() => c.hosts('agy-' + id).at(-1)?.busy === false, 6000, 'idle again');
});

test('pictures go to Antigravity with the prompt, and show from the Mac copy in the run and in history', async t => {
  const s = await start(t);
  const c = await s.connect();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const upload = await (await fetch(s.base + '/api/v2/uploads', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'a.png', mediaType: 'image/png', dataBase64: png.toString('base64') }) })).json();
  const ack = await sendAndAck(c, { sessionId: null, text: '看这张图', model: 'agy:gemini-4-neon', effort: 'high', uploads: [upload.upload.id] });
  await until(() => c.runEvents(ack.runId, 'run_finished').length === 1, 8000, 'finished');
  const prompt = s.fake.calls.find(call => call.method === 'prompt');
  assert.equal(prompt.params.images.length, 1);
  assert.equal(prompt.params.images[0].mimeType, 'image/png');
  const page = (await s.get(`/api/v2/sessions/${ack.sessionId}/messages`)).body;
  const image = page.items.find(m => m.role === 'user').blocks.find(b => b.type === 'image');
  assert.match(image.ref, /^a\.[0-9a-f-]{36}\.\d+\.0$/);
  const served = await s.get('/api/v2/images/' + image.ref);
  assert.equal(served.status, 200);
  assert.deepEqual(served.body, png);
});

test('the bridge is unreachable: sending fails at once with the Chinese reason and the text comes back to retry', async t => {
  const s = await start(t, { agyUrl: 'http://127.0.0.1:1' });
  const c = await s.connect();
  const ack = await sendAndAck(c, { sessionId: null, text: '在吗', model: 'agy:gemini-4-neon' });
  assert.equal(ack.ok, true);
  await until(() => c.runEvents(ack.runId, 'run_finished').length === 1, 8000, 'finished');
  const finished = c.runEvents(ack.runId, 'run_finished')[0].event;
  assert.equal(finished.outcome, 'error');
  assert.equal(finished.error.code, 'AGY_OFFLINE');
  assert.equal(finished.retryText, '在吗');
  // Created later on retry: the chat is remembered as not yet in Antigravity.
  assert.equal(s.app.agyEngine.needsCreate(ack.sessionId), true);
});

test('Antigravity brain artifact files: served through /api/v2/files/content (and missing returns 404, traversal rejected)', async t => {
  const s = await start(t);
  const id = randomUUID();
  const artifact = `/Users/demo/.gemini/antigravity/brain/${id}/report.md`;
  assert.equal(isAgyBrainPath(artifact), true);
  assert.equal(isAgyBrainPath(`/Users/demo/.gemini/antigravity/brain/${id}/../secret.md`), false);
  assert.equal(isAgyBrainPath('/Users/demo/.gemini/antigravity/daemon/hub_1234.json'), false);
  s.fake.files.set(artifact, '# 训练报告\n\n正文');
  const hit = await s.get('/api/v2/files/content?path=' + encodeURIComponent(artifact));
  assert.equal(hit.status, 200);
  assert.match(hit.type, /^text\/markdown/);
  assert.equal(hit.body.toString('utf8'), '# 训练报告\n\n正文');
  const miss = await s.get('/api/v2/files/content?path=' + encodeURIComponent(`/Users/demo/.gemini/antigravity/brain/${id}/nope.md`));
  assert.equal(miss.status, 404);
});

test('summaryVersion bump on ping invalidates list cache and broadcasts sessions_changed', async t => {
  const s = await start(t);
  const c = await s.connect();
  assert.equal((await s.get('/api/v2/status')).body.agy.online, true);
  // Drain any initial sessions_changed from transitioning offline -> online.
  await pause(1700);
  const beforeCount = c.frames.filter(f => f.type === 'sessions_changed').length;
  // Same summaryVersion -> no extra sessions_changed.
  s.app.agySessions.status.checkedAt = 0;
  await s.get('/api/v2/status');
  await pause(50);
  assert.equal(c.frames.filter(f => f.type === 'sessions_changed').length, beforeCount);
  // New conversation starts on Mac -> summaryVersion increments -> sessions_changed broadcast.
  s.fake.summaryVersion = 2;
  s.app.agySessions.status.checkedAt = 0;
  await s.get('/api/v2/status');
  await until(() => c.frames.filter(f => f.type === 'sessions_changed').length > beforeCount, 4000, 'sessions_changed broadcast');
});
