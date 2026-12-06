// 2026-11-04：网页打开的对话，别的窗口（VS Code 经对话托管、后台回合）写进对话记录的内容实时推给网页（session_append）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { createApp, settingsFromEnv } from '../server/main.mjs';
import { fakeEngine } from '../server/engines.mjs';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const POLL_MS = 40;
const GRACE_MS = 250;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(check, ms = 5000, what = 'condition') {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + what);
    await pause(5);
  }
}

class FakeBridge {
  async status() { return { online: true }; }
  async write(file) { return { path: file }; }
  async list() { return { path: '.', parent: null, entries: [] }; }
  async read() { return { path: 'a.txt', data: Buffer.from('abc') }; }
}

async function start(t, { delayMs = 5 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-live-'));
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, 'workspace'), { recursive: true });
  const projectsDir = path.join(home, '.claude', 'projects', 'p');
  fs.mkdirSync(projectsDir, { recursive: true });
  const hostDir = path.join(home, '.local', 'state', 'claude-session-host');
  fs.mkdirSync(hostDir, { recursive: true });
  const settings = { workspaceId: 'w', home, cwd: path.join(home, 'workspace'), projectsDir, stateDir: path.join(home, '.workspace-v2'),
    staticDir: path.join(dir, 'dist'), bridgeConfig: null, cliPath: '/bin/false', engine: 'fake', portalUrl: 'https://portal/',
    cloudcliDb: path.join(dir, 'none.db'), modelsFile: path.join(dir, 'none.json'), sessionHostDir: hostDir };
  fs.mkdirSync(settings.staticDir);
  fs.writeFileSync(path.join(settings.staticDir, 'index.html'), '<!doctype html><title>v2</title>');
  const app = await createApp(settings, { bridge: new FakeBridge(), engine: fakeEngine({ projectsDir, delayMs }),
    live: { pollMs: POLL_MS, graceMs: GRACE_MS, logger: { error() {} } } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const sockets = [];
  t.after(async () => {
    for (const ws of sockets) ws.terminate();
    await app.runs.shutdown();
    app.live.close();
    clearTimeout(app.runs.pruneTimer);
    await new Promise(resolve => { app.server.closeAllConnections?.(); app.server.close(resolve); });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const connect = async () => {
    const ws = new WebSocket(base.replace('http', 'ws') + '/ws?v=2');
    sockets.push(ws);
    const frames = [];
    ws.on('message', raw => frames.push(JSON.parse(raw.toString())));
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    await until(() => frames.some(f => f.type === 'welcome'), 5000, 'welcome');
    return {
      ws, frames,
      send: frame => ws.send(JSON.stringify(frame)),
      appended: sessionId => frames.filter(f => f.type === 'session_append' && f.sessionId === sessionId).flatMap(f => f.messages),
      hosts: sessionId => frames.filter(f => f.type === 'session_host' && f.sessionId === sessionId).map(f => f.host),
    };
  };
  const history = async sessionId => (await fetch(`${base}/api/v2/sessions/${sessionId}/messages?limit=200`)).json();
  const following = sessionId => app.live.watchers.get(sessionId);
  const followed = sessionId => until(() => following(sessionId)?.ready, 5000, 'watcher ready');
  return { app, base, settings, projectsDir, hostDir, connect, history, following, followed, file: id => path.join(projectsDir, id + '.jsonl') };
}

let clock = Date.now() - 3600 * 1000;
function line(obj) {
  clock += 1000;
  return JSON.stringify({ parentUuid: null, isSidechain: false, timestamp: new Date(clock).toISOString(), uuid: randomUUID(), ...obj }) + '\n';
}
const userLine = (sessionId, content, extra = {}) => line({ type: 'user', sessionId, message: { role: 'user', content }, ...extra });
const assistantLine = (sessionId, content, extra = {}) => line({ type: 'assistant', sessionId, message: { id: 'msg_' + randomUUID().slice(0, 6), role: 'assistant', content }, ...extra });
const idOf = jsonl => JSON.parse(jsonl).uuid;

function seed(file, sessionId) {
  fs.writeFileSync(file, line({ type: 'queue-operation', operation: 'enqueue', sessionId })
    + userLine(sessionId, '旧问题') + assistantLine(sessionId, [{ type: 'text', text: '旧回答' }]));
}

// Another process (the stand-in for VS Code's Claude) appends to the transcript.
function appendFromAnotherProcess(file, text) {
  execFileSync(process.execPath, ['-e', 'require("fs").appendFileSync(process.argv[1], process.argv[2])', file, text]);
}

test('another window\'s turn reaches the open page as session_append, same as the history API', async t => {
  const s = await start(t);
  const sid = randomUUID();
  seed(s.file(sid), sid);
  const c = await s.connect();
  c.send({ type: 'subscribe', sessionId: sid });
  await s.followed(sid);
  await pause(POLL_MS * 3);
  assert.deepEqual(c.appended(sid), [], 'what the history API already has is not pushed again');

  const toolId = 'toolu_' + randomUUID().slice(0, 6);
  const prompt = userLine(sid, '电脑上问的');
  const thinking = assistantLine(sid, [{ type: 'thinking', thinking: '想一想' }]);
  const tool = assistantLine(sid, [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'ls' } }]);
  const result = userLine(sid, [{ type: 'tool_result', tool_use_id: toolId, content: [{ type: 'text', text: 'a.txt' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }] }]);
  const answer = assistantLine(sid, [{ type: 'text', text: '电脑上的回答' }]);
  const hidden = [
    assistantLine(sid, [{ type: 'text', text: '子助手的话' }], { isSidechain: true }),
    userLine(sid, '系统附加', { isMeta: true }),
    userLine(sid, '<system-reminder>提醒</system-reminder>'),
    line({ type: 'mode', mode: 'default', sessionId: sid }),
  ];
  appendFromAnotherProcess(s.file(sid), prompt + hidden[0] + thinking + tool + hidden[1] + result + hidden[2] + answer + hidden[3]);

  await until(() => c.appended(sid).length >= 5, 5000, 'appended messages');
  await pause(POLL_MS * 3);
  const got = c.appended(sid);
  assert.deepEqual(got.map(m => m.id), [prompt, thinking, tool, result, answer].map(idOf));
  for (const jsonl of hidden) assert.ok(!got.some(m => m.id === idOf(jsonl)), 'hidden lines are not pushed');
  const page = await s.history(sid);
  assert.deepEqual(got, page.items.slice(-5), 'same messages, blocks and image refs as GET …/messages');
  const ref = got[3].blocks[0].content.find(item => item.type === 'image').ref;
  const image = Buffer.from(await (await fetch(`${s.base}/api/v2/images/${ref}`)).arrayBuffer());
  assert.deepEqual(image, Buffer.from(PNG, 'base64'));
  assert.ok(c.frames.some(f => f.type === 'sessions_changed'), 'the session list is told to refresh');
});

test('a half-written line waits for its newline', async t => {
  const s = await start(t);
  const sid = randomUUID();
  seed(s.file(sid), sid);
  const c = await s.connect();
  c.send({ type: 'subscribe', sessionId: sid });
  await s.followed(sid);
  const whole = assistantLine(sid, [{ type: 'text', text: '一句很长的回答，分两次写完' }]);
  const cut = Buffer.byteLength(whole) - 20;
  fs.appendFileSync(s.file(sid), Buffer.from(whole).subarray(0, cut));
  await pause(POLL_MS * 5);
  assert.deepEqual(c.appended(sid), []);
  fs.appendFileSync(s.file(sid), Buffer.from(whole).subarray(cut));
  await until(() => c.appended(sid).length === 1, 5000, 'completed line');
  assert.equal(c.appended(sid)[0].id, idOf(whole));
  assert.equal(c.appended(sid)[0].blocks[0].text, '一句很长的回答，分两次写完');
});

test('sessions nobody subscribed to are not watched and not pushed; leaving stops the watch', async t => {
  const s = await start(t);
  const one = randomUUID(), two = randomUUID();
  seed(s.file(one), one);
  seed(s.file(two), two);
  const a = await s.connect();
  const b = await s.connect();
  a.send({ type: 'subscribe', sessionId: one });
  b.send({ type: 'subscribe', sessionId: two });
  await s.followed(one);
  await s.followed(two);
  fs.appendFileSync(s.file(one), assistantLine(one, [{ type: 'text', text: '给一' }]));
  await until(() => a.appended(one).length === 1, 5000, 'append to one');
  await pause(POLL_MS * 3);
  assert.equal(b.frames.filter(f => f.type === 'session_append').length, 0, 'b only follows two');

  b.send({ type: 'unsubscribe', sessionId: two });
  await until(() => !s.following(two), 5000, 'watch of two stopped');
  fs.appendFileSync(s.file(two), assistantLine(two, [{ type: 'text', text: '给二' }]));
  await pause(POLL_MS * 5);
  assert.equal(b.frames.filter(f => f.type === 'session_append').length, 0);

  // hello replaces the subscription list; a closed socket leaves too.
  a.send({ type: 'hello', protocol: 1, subscriptions: [{ sessionId: two }] });
  await until(() => !s.following(one) && s.following(two)?.ready, 5000, 'hello moved the watch');
  a.ws.close();
  await until(() => s.app.live.watchers.size === 0, 5000, 'all watches stopped');
});

test('our own run is not pushed twice; another window\'s line during it is', async t => {
  const s = await start(t, { delayMs: 25 });
  const sid = randomUUID();
  seed(s.file(sid), sid);
  const c = await s.connect();
  c.send({ type: 'subscribe', sessionId: sid });
  await s.followed(sid);
  const before = (await s.history(sid)).items.map(m => m.id);
  c.send({ type: 'send', clientSendId: randomUUID(), sessionId: sid, text: '手机上问的', uploads: [], model: 'default' });
  await until(() => c.frames.some(f => f.type === 'run_event' && f.event.kind === 'message'), 5000, 'first run message');
  // VS Code's window writes a line while our run is going (it does not pass through our run).
  const outside = assistantLine(sid, [{ type: 'text', text: '电脑窗口写的' }], { timestamp: new Date().toISOString() });
  fs.appendFileSync(s.file(sid), outside);
  await until(() => c.frames.some(f => f.type === 'run_event' && f.event.kind === 'run_finished'), 10000, 'run finished');
  await pause(GRACE_MS + POLL_MS * 4);

  const runIds = c.frames.filter(f => f.type === 'run_event' && f.event.kind === 'message').map(f => f.event.message.id);
  const appendedIds = c.appended(sid).map(m => m.id);
  assert.ok(runIds.length >= 3);
  assert.deepEqual(appendedIds, [idOf(outside)], 'only the other window\'s line is pushed');
  assert.ok(!c.appended(sid).some(m => m.blocks.some(b => b.text === '手机上问的')), 'our prompt is shown from run_started, not pushed');
  const after = (await s.history(sid)).items;
  const prompt = after.find(m => m.role === 'user' && m.blocks[0]?.text === '手机上问的');
  assert.ok(prompt, 'the prompt is in the transcript');
  assert.deepEqual(new Set(after.map(m => m.id)), new Set([...before, prompt.id, ...runIds, ...appendedIds]),
    'every displayable line reached the page exactly once (history, run events or session_append)');
});

test('a new chat started here pushes nothing extra while its transcript appears', async t => {
  const s = await start(t, { delayMs: 10 });
  const c = await s.connect();
  c.send({ type: 'send', clientSendId: randomUUID(), sessionId: null, text: '新对话', uploads: [], model: 'default' });
  await until(() => c.frames.some(f => f.type === 'send_ack'), 5000, 'ack');
  const sid = c.frames.find(f => f.type === 'send_ack').sessionId;
  await until(() => c.frames.some(f => f.type === 'run_event' && f.event.kind === 'run_finished'), 10000, 'run finished');
  await pause(GRACE_MS + POLL_MS * 4);
  assert.ok(s.following(sid), 'the sender is subscribed, so the new transcript is followed');
  assert.deepEqual(c.appended(sid), []);
  // A later turn from the other window still arrives.
  const later = assistantLine(sid, [{ type: 'text', text: '后台回来接着写' }], { timestamp: new Date().toISOString() });
  appendFromAnotherProcess(s.file(sid), later);
  await until(() => c.appended(sid).length === 1, 5000, 'later line');
  assert.equal(c.appended(sid)[0].id, idOf(later));
});

test('a line too large to load is pushed as the same notice the history shows', async t => {
  const s = await start(t);
  const sid = randomUUID();
  seed(s.file(sid), sid);
  const c = await s.connect();
  c.send({ type: 'subscribe', sessionId: sid });
  await s.followed(sid);
  const huge = assistantLine(sid, [{ type: 'text', text: 'x'.repeat(25 * 1024 * 1024) }]);
  const small = assistantLine(sid, [{ type: 'text', text: '小的' }]);
  fs.appendFileSync(s.file(sid), huge + small);
  await until(() => c.appended(sid).length === 2, 10000, 'oversize + small');
  const page = await s.history(sid);
  assert.deepEqual(c.appended(sid), page.items.slice(-2));
  assert.match(c.appended(sid)[0].id, /^oversize-\d+$/);
});

test('a replaced transcript makes the page reload instead of re-sending the file', async t => {
  const s = await start(t);
  const sid = randomUUID();
  seed(s.file(sid), sid);
  const c = await s.connect();
  c.send({ type: 'subscribe', sessionId: sid });
  await s.followed(sid);
  fs.writeFileSync(s.file(sid), userLine(sid, '短'));
  await until(() => c.frames.some(f => f.type === 'session_append' && f.resync), 5000, 'resync');
  await s.followed(sid);
  const next = assistantLine(sid, [{ type: 'text', text: '新文件里的' }]);
  fs.appendFileSync(s.file(sid), next);
  await until(() => c.appended(sid).length === 1, 5000, 'line in the new file');
  assert.equal(c.appended(sid)[0].id, idOf(next));
});

test('session host state is shown to the page (personal mode only)', async t => {
  const s = await start(t);
  const sid = randomUUID();
  seed(s.file(sid), sid);
  const hostFile = path.join(s.hostDir, sid + '.json');
  const write = value => { fs.writeFileSync(hostFile + '.tmp', JSON.stringify(value)); fs.renameSync(hostFile + '.tmp', hostFile); };
  const base = { key: sid, session_id: sid, host_pid: process.pid, origin: 'vscode', busy: true, turn_open: true, background_tasks: 0,
    windows: [{ id: 1, origin: 'vscode', pid: 1 }], closing: null };
  write(base);
  const c = await s.connect();
  c.send({ type: 'subscribe', sessionId: sid });
  await until(() => c.hosts(sid).length === 1, 5000, 'host state');
  assert.deepEqual(c.hosts(sid)[0], { busy: true, turnOpen: true, backgroundTasks: 0, windows: ['vscode'] });

  // A page that opens the conversation later gets the current state at once.
  const d = await s.connect();
  d.send({ type: 'subscribe', sessionId: sid });
  await until(() => d.hosts(sid).length === 1, 5000, 'host state for the second page');

  await pause(20);
  write({ ...base, busy: false, turn_open: false, background_tasks: 2, windows: [] });
  await until(() => c.hosts(sid).length === 2, 5000, 'host change');
  assert.deepEqual(c.hosts(sid)[1], { busy: false, turnOpen: false, backgroundTasks: 2, windows: [] });

  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).stdout.toString();
  await pause(20);
  write({ ...base, host_pid: Number(dead) });
  await until(() => c.hosts(sid).length === 3, 5000, 'host gone');
  assert.equal(c.hosts(sid)[2], null, 'a host whose process is gone is not shown');

  assert.equal(settingsFromEnv({ HOME: '/h' }).sessionHostDir, null, 'employees have no session host');
  assert.equal(settingsFromEnv({ HOME: '/h', V2_MODE: 'personal' }).sessionHostDir, '/h/.local/state/claude-session-host');
});
