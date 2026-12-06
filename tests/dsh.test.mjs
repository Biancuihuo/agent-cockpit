// 2026-11-15：cc 里接入电脑上的 DSH（DeepSeek Harness）。用一个讲同样协议的假 dsh-cc-bridge 跑完整链路：
// 列表、历史、新建、发送、运行中插话（steer）、停止退回、别的窗口（VS Code 面板）的回合、排队清理、DSH 连不上。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { createApp } from '../server/main.mjs';
import { fakeEngine } from '../server/engines.mjs';
import { DshClient, dshMessage, isDshId } from '../server/dsh.mjs';
import { startFakeDsh } from './fake-dsh-bridge.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, ms = 6000, what = 'condition') {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + what);
    await pause(5);
  }
}

class FakeBridge {
  constructor() { this.written = []; }
  async status() { return { online: true }; }
  async write(file, data) { this.written.push({ file, size: data.length }); return { path: file }; }
  async list() { return { path: '.', parent: null, entries: [] }; }
  async read() { return { path: 'a.txt', data: Buffer.from('abc') }; }
}

async function start(t, { fakeOptions = {}, dshUrl } = {}) {
  const fake = await startFakeDsh({ stepMs: 25, ...fakeOptions });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-dsh-'));
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, 'workspace'), { recursive: true });
  const projectsDir = path.join(home, '.claude', 'projects', 'p');
  fs.mkdirSync(projectsDir, { recursive: true });
  const tokenFile = path.join(dir, 'dsh.token');
  fs.writeFileSync(tokenFile, fake.token + '\n', { mode: 0o600 });
  const settings = { mode: 'personal', workspaceId: 'w', home, cwd: path.join(home, 'workspace'), projectsDir, stateDir: path.join(home, '.workspace-v2'),
    staticDir: path.join(dir, 'dist'), bridgeConfig: null, cliPath: '/bin/false', engine: 'fake', portalUrl: 'https://portal/',
    cloudcliDb: path.join(dir, 'none.db'), modelsFile: path.join(dir, 'none.json'), sessionHostDir: null, readRoots: [],
    dshUrl: dshUrl || fake.url, dshTokenFile: tokenFile };
  fs.mkdirSync(settings.staticDir);
  fs.writeFileSync(path.join(settings.staticDir, 'index.html'), '<!doctype html><title>v2</title>');
  const bridge = new FakeBridge();
  const app = await createApp(settings, { bridge, engine: fakeEngine({ projectsDir, delayMs: 5, steer: true }) });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const sockets = [];
  t.after(async () => {
    for (const ws of sockets) ws.terminate();
    await app.runs.shutdown();
    app.live.close();
    app.dshLive?.close();
    app.dshEngine?.close();
    clearTimeout(app.runs.pruneTimer);
    await new Promise(resolve => { app.server.closeAllConnections?.(); app.server.close(resolve); });
    await fake.close();
    await pause(30);
    clearTimeout(app.meta.timer);
    app.meta.timer = null;
    clearTimeout(app.dshSessions?.changedTimer);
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
  const get = async p => { const res = await fetch(base + p); return { status: res.status, body: await res.json() }; };
  const post = async (p, body) => { const res = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: res.status, body: await res.json() }; };
  return { app, fake, base, bridge, connect, get, post };
}

async function sendAndAck(c, frame) {
  const clientSendId = frame.clientSendId || randomUUID();
  c.send({ type: 'send', uploads: [], ...frame, clientSendId });
  await until(() => c.ack(clientSendId), 6000, 'ack');
  return c.ack(clientSendId);
}

test('event converter: prompts, replies, reasoning, tool calls and results, failed turns; hidden injections stay hidden', () => {
  const ev = (seq, type, data) => ({ seq, type, time: 1794700000000 + seq, data });
  const user = dshMessage(ev(8, 'user/message', { content: [{ type: 'text', text: '列文件' }], source: { kind: 'user', rpcId: 'r1' }, role: 'user', id: 'i1' }));
  assert.deepEqual([user.id, user.role, user.blocks[0].text], ['dsh-8', 'user', '列文件']);
  assert.equal(dshMessage(ev(9, 'user/message', { content: [{ type: 'text', text: '<system-reminder>x' }], source: { kind: 'runtime-context' } })), null);
  const reply = dshMessage(ev(10, 'user/message', { content: [{ type: 'text', text: JSON.stringify({ answers: [{ selected: ['A'], custom: '再快点' }] }) }], source: { kind: 'user-question-reply', callId: 'c' } }));
  assert.equal(reply.blocks[0].text, '回答：A、再快点');
  const assistant = dshMessage(ev(20, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [
    { type: 'reasoning', text: '想' }, { type: 'text', text: '好' }, { type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{"command":"ls"}' }] } }));
  assert.equal(assistant.role, 'assistant');
  assert.equal(assistant.apiMessageId, 'dsh-1-1');
  assert.deepEqual(assistant.blocks.map(b => b.type), ['thinking', 'text', 'tool_use']);
  assert.deepEqual(assistant.blocks[2].input, { command: 'ls' });
  const result = dshMessage(ev(24, 'tool/result', { message: { toolCallId: 'call_1', content: [{ type: 'text', text: 'a\nb' }], isError: false } }));
  assert.deepEqual(result.blocks[0], { type: 'tool_result', toolUseId: 'call_1', isError: false, content: [{ type: 'text', text: 'a\nb' }] });
  assert.equal(dshMessage(ev(30, 'turn/end', { reason: { kind: 'completed' } })), null);
  assert.match(dshMessage(ev(31, 'turn/end', { reason: { kind: 'error', error: { message: '额度不够' } } })).blocks[0].text, /出错了：额度不够/);
  assert.equal(dshMessage(ev(32, 'turn/end', { reason: { kind: 'aborted' } })).blocks[0].text, '已中断');
  assert.equal(dshMessage(ev(33, 'request/header', { header: {} })), null);
});

test('client: wrong token is DSH_AUTH, nothing listening is DSH_OFFLINE (fast), Host is a loopback name and no Origin is sent', async t => {
  const fake = await startFakeDsh();
  t.after(() => fake.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-dsh-client-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const good = path.join(dir, 'good'); fs.writeFileSync(good, fake.token);
  const bad = path.join(dir, 'bad'); fs.writeFileSync(bad, 'b'.repeat(64));
  assert.deepEqual(await new DshClient({ url: fake.url, tokenFile: good }).ping(), { ok: true, version: 'fake' });
  await assert.rejects(new DshClient({ url: fake.url, tokenFile: bad }).rpc('list'), error => error.code === 'DSH_AUTH');
  const startedAt = Date.now();
  await assert.rejects(new DshClient({ url: 'http://127.0.0.1:1', tokenFile: good }).rpc('list'), error => error.code === 'DSH_OFFLINE');
  assert.ok(Date.now() - startedAt < 3000);
});

test('session list: DSH conversations sit beside Claude ones, subagents and blank ones are left out, missing titles are filled in', async t => {
  const s = await start(t);
  const done = s.fake.session('session-' + randomUUID());
  s.fake.methods.prompt({ sessionId: done.id, requestId: 'r1', content: [{ type: 'text', text: '整理一下目录' }] });
  await until(() => !done.running && done.events.some(e => e.type === 'turn/end'), 6000, 'seed turn');
  const untitled = s.fake.session('session-' + randomUUID());
  s.fake.methods.prompt({ sessionId: untitled.id, requestId: 'r2', content: [{ type: 'text', text: '第二个对话' }] });
  await until(() => untitled.events.some(e => e.type === 'turn/end'), 6000, 'seed turn 2');
  untitled.listTitle = false;                                  // like most real sessions: no title in the list
  s.fake.session('session-' + randomUUID());                   // blank
  const child = s.fake.session('session-' + randomUUID());
  s.fake.methods.list = (orig => () => { const r = orig(); for (const item of r.items) if (item.sessionId === child.id) item.parentSessionId = done.id; return r; })(s.fake.methods.list);
  s.app.dshSessions.listAt = 0;
  let list = (await s.get('/api/v2/sessions')).body.sessions;
  assert.deepEqual(list.map(item => item.id).sort(), [done.id, untitled.id].sort());
  const first = list.find(item => item.id === done.id);
  assert.equal(first.engine, 'dsh');
  assert.equal(first.title, '整理一下目录');
  assert.equal(first.model, 'dsh:deepseek-v4-pro');
  await until(() => s.app.meta.get(untitled.id).dshTitle, 6000, 'title fill');
  s.app.dshSessions.listAt = 0;
  list = (await s.get('/api/v2/sessions')).body.sessions;
  assert.equal(list.find(item => item.id === untitled.id).title, '第二个对话');
  const boot = (await s.get('/api/v2/bootstrap')).body;
  assert.equal(boot.features.dsh, true);
  assert.deepEqual(boot.models.filter(m => m.engine === 'dsh').map(m => m.value), ['dsh:deepseek-v4-pro', 'dsh:deepseek-flash']);
  const status = (await s.get('/api/v2/status')).body;
  assert.equal(status.dsh.online, true);
});

test('history page: slimmed to what the page shows, pages back with a seq cursor', async t => {
  const s = await start(t);
  const sess = s.fake.session('session-' + randomUUID());
  for (let i = 0; i < 3; i++) {
    s.fake.methods.prompt({ sessionId: sess.id, requestId: 'h' + i, content: [{ type: 'text', text: '问题 ' + i }] });
    await until(() => sess.events.filter(e => e.type === 'turn/end').length === i + 1, 6000, 'turn ' + i);
  }
  const page = (await s.get(`/api/v2/sessions/${sess.id}/messages?limit=4`)).body;
  assert.ok(page.items.length >= 3);
  assert.ok(page.before);
  const raw = JSON.stringify(page);
  assert.ok(!raw.includes('padding') && !raw.includes('system-reminder') && !raw.includes('You are DSH'));
  const older = (await s.get(`/api/v2/sessions/${sess.id}/messages?limit=200&before=${page.before}`)).body;
  const texts = [...older.items, ...page.items].filter(m => m.role === 'user' && m.blocks[0]?.type === 'text').map(m => m.blocks[0].text);
  assert.deepEqual(texts, ['问题 0', '问题 1', '问题 2']);
  assert.equal((await s.get('/api/v2/sessions/session-00000000-0000-4000-8000-000000000000/messages')).status, 404);
});

test('a new DSH chat: created with our id and the chosen model, streams like a Claude run, ends completed', async t => {
  const s = await start(t);
  const c = await s.connect();
  const ack = await sendAndAck(c, { sessionId: null, text: '列出当前目录前 3 个文件', model: 'dsh:deepseek-flash', effort: 'off' });
  assert.equal(ack.ok, true);
  assert.ok(isDshId(ack.sessionId));
  await until(() => c.runEvents(ack.runId, 'run_finished').length === 1, 8000, 'run finished');
  assert.equal(c.runEvents(ack.runId, 'run_finished')[0].event.outcome, 'completed');
  const created = s.fake.calls.find(call => call.method === 'create');
  assert.equal(created.params.sessionId, ack.sessionId);
  assert.ok(s.fake.calls.some(call => call.method === 'selectModel' && call.params.model === 'deepseek-flash' && call.params.reasoningEffort === 'off'));
  const prompt = s.fake.calls.find(call => call.method === 'prompt');
  assert.equal(prompt.params.mode, 'queue');
  assert.equal(prompt.params.content[0].text, '列出当前目录前 3 个文件');
  assert.ok(c.runEvents(ack.runId, 'delta').length > 0, 'streamed text');
  const messages = c.runEvents(ack.runId, 'message').map(f => f.event.message);
  assert.ok(messages.some(m => m.role === 'assistant' && m.blocks.some(b => b.type === 'tool_use' && b.name === 'bash')));
  assert.ok(messages.some(m => m.role === 'user' && m.blocks[0].type === 'tool_result'));
  assert.ok(!messages.some(m => m.role === 'user' && m.blocks[0].type === 'text'), 'our own prompt is not echoed back');
  assert.equal(c.runEvents(ack.runId, 'input_state')[0].event.state, 'delivered');
  // History afterwards has the same message ids the run streamed.
  const page = (await s.get(`/api/v2/sessions/${ack.sessionId}/messages`)).body;
  for (const m of messages) assert.ok(page.items.some(item => item.id === m.id), 'history has ' + m.id);
  assert.equal(page.items.find(item => item.role === 'user' && item.blocks[0].type === 'text').blocks[0].text, '列出当前目录前 3 个文件');
});

test('sent while DSH is working: steered into the running turn, shown at once, delivered at the next step, one run', async t => {
  const s = await start(t);
  const sess = s.fake.session('session-' + randomUUID());
  const c = await s.connect();
  const ack = await sendAndAck(c, { sessionId: sess.id, text: 'slow job', model: 'dsh:deepseek-v4-pro', effort: 'max' });
  await until(() => sess.running && sess.events.some(e => e.type === 'tool/call'), 6000, 'tool running');
  const second = await sendAndAck(c, { sessionId: sess.id, text: '顺便看看日志', model: 'dsh:deepseek-v4-pro', effort: 'max' });
  assert.equal(second.steered, true);
  assert.equal(second.runId, ack.runId);
  const steerCall = s.fake.calls.filter(call => call.method === 'prompt').at(-1);
  assert.equal(steerCall.params.mode, 'steer');
  const input = c.runEvents(ack.runId, 'user_input')[0].event;
  assert.equal(input.pending, true);
  await until(() => c.runEvents(ack.runId, 'run_finished').length === 1, 8000, 'finished');
  const states = c.runEvents(ack.runId, 'input_state').map(f => [f.event.clientSendId, f.event.state]);
  assert.ok(states.some(([id, state]) => id === second.clientSendId && state === 'delivered'));
  const texts = c.runEvents(ack.runId, 'message').flatMap(f => f.event.message.blocks).filter(b => b.type === 'text').map(b => b.text).join(' ');
  assert.match(texts, /也看到了补充：顺便看看日志/);
  assert.equal(sess.turn, 1, 'one DSH turn, not a second one');
});

test('stop: cancels the DSH turn and takes the not-yet-seen message back out of DSH\'s queue (it returns to the composer)', async t => {
  const s = await start(t, { fakeOptions: { slowSteps: 400 } });
  const sess = s.fake.session('session-' + randomUUID());
  const c = await s.connect();
  const ack = await sendAndAck(c, { sessionId: sess.id, text: 'slow job', model: 'dsh:deepseek-v4-pro' });
  await until(() => sess.events.some(e => e.type === 'tool/call'), 6000, 'tool running');
  const second = await sendAndAck(c, { sessionId: sess.id, text: '算了换个做法', model: 'dsh:deepseek-v4-pro' });
  await until(() => sess.inbox['next-step'].length === 1, 6000, 'steer queued');
  c.send({ type: 'stop', sessionId: sess.id });
  await until(() => c.runEvents(ack.runId, 'run_finished').length === 1, 8000, 'finished');
  assert.equal(c.runEvents(ack.runId, 'run_finished')[0].event.outcome, 'stopped');
  assert.ok(s.fake.calls.some(call => call.method === 'cancel'));
  assert.ok(s.fake.calls.some(call => call.method === 'updateQueue' && call.params.action.kind === 'remove'));
  assert.equal(sess.inbox['next-step'].length, 0, 'nothing left to run at the next wake-up');
  const cancelled = c.runEvents(ack.runId, 'input_state').find(f => f.event.state === 'cancelled');
  assert.equal(cancelled.event.clientSendId, second.clientSendId);
  assert.equal(cancelled.event.text, '算了换个做法');
});

test('turns from another window (the VS Code DSH panel) reach the open page live, with a replying indicator', async t => {
  const s = await start(t);
  const sess = s.fake.session('session-' + randomUUID());
  const c = await s.connect();
  c.send({ type: 'subscribe', sessionId: sess.id });
  await until(() => s.app.dshLive.watchers.get(sess.id)?.hub.up, 6000, 'following');
  s.fake.promptFromElsewhere(sess.id, '面板里发的问题');
  await until(() => c.appended(sess.id).some(m => m.role === 'assistant' && m.blocks.some(b => b.type === 'text' && /完成/.test(b.text))), 8000, 'panel turn appended');
  const appended = c.appended(sess.id);
  assert.ok(appended.some(m => m.role === 'user' && m.blocks[0].text === '面板里发的问题'));
  const hosts = c.hosts(sess.id);
  assert.ok(hosts.some(h => h?.busy === true && h.engine === 'dsh'));
  await until(() => c.hosts(sess.id).at(-1)?.busy === false, 6000, 'idle again');
});

test('prompts stuck in DSH\'s own queue are shown and can be cleared before they run', async t => {
  const s = await start(t);
  const sess = s.fake.session('session-' + randomUUID());
  // Two prompts waiting from an older run (like the real "账号保活风险应对" session).
  for (const text of ['旧消息一', '旧消息二']) sess.inbox['next-turn'].push({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: 'old-' + text }, role: 'user', id: randomUUID() });
  const c = await s.connect();
  c.send({ type: 'subscribe', sessionId: sess.id });
  await until(() => c.hosts(sess.id).some(h => h?.queued === 2), 6000, 'queue shown');
  assert.deepEqual(c.hosts(sess.id).find(h => h?.queued === 2).queuedItems.map(item => item.text), ['旧消息一', '旧消息二']);
  const res = await s.post(`/api/v2/sessions/${sess.id}/queue`, { action: 'clear' });
  assert.deepEqual(res.body, { removed: 2 });
  await until(() => c.hosts(sess.id).at(-1)?.queued === 0, 6000, 'queue cleared');
  assert.equal(sess.running, false, 'nothing was run');
});

test('DSH unreachable: the send fails with the Chinese reason and the text comes back for 重新发送', async t => {
  const s = await start(t, { dshUrl: 'http://127.0.0.1:1' });
  const c = await s.connect();
  const ack = await sendAndAck(c, { sessionId: 'session-' + randomUUID(), text: '你好', model: 'dsh:deepseek-v4-pro' });
  await until(() => c.runEvents(ack.runId, 'run_finished').length === 1, 20000, 'finished');
  const finished = c.runEvents(ack.runId, 'run_finished')[0].event;
  assert.equal(finished.outcome, 'error');
  assert.equal(finished.error.code, 'DSH_OFFLINE');
  assert.equal(finished.retryText, '你好');
  assert.equal((await s.get('/api/v2/status')).body.dsh.online, false);
});

test('the follow survives a dropped stream: events written meanwhile are not lost', async t => {
  const s = await start(t);
  const sess = s.fake.session('session-' + randomUUID());
  const c = await s.connect();
  c.send({ type: 'subscribe', sessionId: sess.id });
  await until(() => s.app.dshLive.watchers.get(sess.id)?.hub.up, 6000, 'following');
  s.fake.dropFollowers();
  s.fake.promptFromElsewhere(sess.id, '断线时发的');
  await until(() => c.appended(sess.id).some(m => m.role === 'user' && m.blocks[0].text === '断线时发的'), 10000, 'caught up after reconnect');
});

test('old-format conversations: titled from their first turn, history readable, never followed (following would upgrade them)', async t => {
  const s = await start(t);
  const old = s.fake.session('session-' + randomUUID());
  s.fake.methods.prompt({ sessionId: old.id, requestId: 'o1', content: [{ type: 'text', text: '很久以前的问题' }] });
  await until(() => old.events.some(e => e.type === 'turn/end'), 6000, 'seed');
  old.legacy = true;
  s.app.dshSessions.listAt = 0;
  await s.get('/api/v2/sessions');
  await until(() => s.app.meta.get(old.id).dshTitle, 6000, 'title from the first turn');
  s.app.dshSessions.listAt = 0;
  const item = (await s.get('/api/v2/sessions')).body.sessions.find(x => x.id === old.id);
  assert.equal(item.title, '很久以前的问题');
  const page = (await s.get(`/api/v2/sessions/${old.id}/messages`)).body;
  assert.ok(page.items.some(m => m.role === 'user' && m.blocks[0].text === '很久以前的问题'));
  const c = await s.connect();
  c.send({ type: 'subscribe', sessionId: old.id });
  await pause(500);
  assert.equal(old.migratedByFollow, undefined, 'not followed');
  assert.equal(s.app.dshLive.watchers.get(old.id)?.hub ?? null, null);
});
