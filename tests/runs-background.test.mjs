// 2026-10-30：回合结束时还有后台任务就不关进程（以前是结果出来 2 秒后一律关掉，后台助手会被杀）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { RunManager } from '../server/runs.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, ms = 1500) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for fake run');
    await pause(2);
  }
}

class ControlledQuery {
  constructor(prompt, options) {
    this.options = options;
    this.messages = [];
    this.waiters = [];
    this.inputs = [];
    this.closed = 0;
    this.ended = false;
    this.promptTask = (async () => { for await (const input of prompt) this.inputs.push(input); this.inputEnded = true; })();
  }
  push(message) {
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve({ value: message, done: false });
    else this.messages.push(message);
  }
  end() {
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter.resolve({ done: true });
  }
  next() {
    if (this.messages.length) return Promise.resolve({ value: this.messages.shift(), done: false });
    if (this.ended) return Promise.resolve({ done: true });
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }
  [Symbol.asyncIterator]() { return this; }
  close() { this.closed++; this.end(); }
  interrupt() { return Promise.resolve(); }
}

function setup(t, overrides = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runs-bg-'));
  const queries = [];
  const frames = [];
  const manager = new RunManager({
    stateDir,
    engine: { createQuery: ({ prompt, options }) => { const query = new ControlledQuery(prompt, options); queries.push(query); return query; } },
    buildOptions: args => args,
    meta: { update() {} }, uploads: { resolve: () => [] },
    logger: { log() {}, error() {} },
    cleanupMs: 20, stopGraceMs: 20, bgGraceMs: 60, bgMaxSilentMs: 5000,
    ...overrides,
  });
  const client = { send: frame => frames.push(frame) };
  manager.addClient(client);
  t.after(async () => {
    await manager.shutdown();
    clearTimeout(manager.pruneTimer);
    for (const query of queries) query.end();
    await pause(0);
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  const send = (text, sessionId = null) => manager.send(client, { text, sessionId, clientSendId: randomUUID(), uploads: [] });
  const events = (runId, kind) => frames.filter(frame => frame.runId === runId && frame.event?.kind === kind);
  return { manager, queries, frames, send, events };
}

const success = { type: 'result', subtype: 'success', is_error: false, result: 'done' };
const say = text => ({ type: 'assistant', uuid: randomUUID(), message: { role: 'assistant', content: [{ type: 'text', text }] } });
const bgChanged = ids => ({ type: 'system', subtype: 'background_tasks_changed', tasks: ids.map(id => ({ task_id: id, task_type: 'local_agent', description: id })) });
const inputText = input => input.message.content;

test('no background work: the turn still closes its process right after the result (unchanged)', async t => {
  const s = setup(t);
  const ack = await s.send('hi');
  s.queries[0].push(say('hello'));
  s.queries[0].push(success);
  await until(() => s.events(ack.runId, 'run_finished').length === 1);
  assert.equal(s.queries[0].closed, 1);
  assert.equal(s.events(ack.runId, 'run_finished')[0].event.outcome, 'completed');
  const next = await s.send('again', ack.sessionId);
  assert.equal(next.queued, false);
  assert.equal(s.queries.length, 2);              // a fresh process for the next turn
});

test('background tasks keep the process alive; their follow-up turn streams into the same run, then it closes', async t => {
  const s = setup(t);
  const ack = await s.send('start two background agents');
  const run = s.manager.activeRun(ack.sessionId);
  s.queries[0].push(bgChanged(['a1', 'a2']));
  s.queries[0].push(say('started them'));
  s.queries[0].push(success);
  await until(() => run.keepAlive);
  await pause(60);                                  // longer than the old cleanup delay
  assert.equal(s.queries[0].closed, 0);
  assert.equal(run.inputClosed, false);
  assert.equal(s.events(ack.runId, 'run_finished').length, 0);
  assert.match(s.events(ack.runId, 'status').at(-1).event.text, /后台还有 2 个任务/);
  // tasks finish; the CLI reports them in a new turn
  s.queries[0].push(bgChanged(['a2']));
  s.queries[0].push(bgChanged([]));
  s.queries[0].push(say('both agents finished'));
  s.queries[0].push(success);
  await until(() => s.events(ack.runId, 'run_finished').length === 1);
  const texts = s.events(ack.runId, 'message').map(frame => frame.event.message.blocks?.[0]?.text);
  assert.deepEqual(texts, ['started them', 'both agents finished']);
  assert.equal(s.queries[0].closed, 1);
  assert.equal(s.queries.length, 1);
});

test('a message sent while kept alive goes into the same process as user_input, not a second process', async t => {
  const s = setup(t);
  const ack = await s.send('kick off background shell');
  s.queries[0].push(bgChanged(['b1']));
  s.queries[0].push(success);
  await until(() => s.manager.activeRun(ack.sessionId)?.keepAlive);
  const second = await s.send('how is it going', ack.sessionId);
  assert.equal(second.queued, false);
  assert.equal(second.runId, ack.runId);
  assert.equal(s.queries.length, 1);
  await until(() => s.queries[0].inputs.length === 2);
  assert.deepEqual(s.queries[0].inputs.map(inputText), ['kick off background shell', 'how is it going']);
  assert.equal(s.events(ack.runId, 'user_input')[0].event.text, 'how is it going');
  s.queries[0].push(say('still running'));
  s.queries[0].push(success);                       // task b1 still live: stays open
  await pause(40);
  assert.equal(s.events(ack.runId, 'run_finished').length, 0);
  s.queries[0].push(bgChanged([]));
  s.queries[0].push(say('done'));
  s.queries[0].push(success);
  await until(() => s.events(ack.runId, 'run_finished').length === 1);
});

test('messages queued during the turn are fed into the kept-alive process when the turn ends', async t => {
  const s = setup(t);
  const ack = await s.send('first');
  const queued = await s.send('typed while running', ack.sessionId);
  assert.equal(queued.queued, true);
  s.queries[0].push(bgChanged(['c1']));
  s.queries[0].push(success);
  await until(() => s.queries[0].inputs.length === 2);
  assert.equal(s.queries.length, 1);
  assert.equal(s.manager.activeRun(ack.sessionId).followUps.length, 0);
});

test('without background_tasks_changed, task_started minus task_notification counts as live work', async t => {
  const s = setup(t);
  const ack = await s.send('older cli');
  const run = s.manager.activeRun(ack.sessionId);
  s.queries[0].push({ type: 'system', subtype: 'task_started', task_id: 'fg', description: 'foreground' });
  s.queries[0].push({ type: 'system', subtype: 'task_notification', task_id: 'fg', status: 'completed', output_file: '', summary: '' });
  s.queries[0].push({ type: 'system', subtype: 'task_started', task_id: 'bg', description: 'background' });
  s.queries[0].push(success);
  await until(() => run.keepAlive);
  s.queries[0].push({ type: 'system', subtype: 'task_notification', task_id: 'bg', status: 'completed', output_file: '', summary: '' });
  s.queries[0].push(say('bg finished'));
  s.queries[0].push(success);
  await until(() => s.events(ack.runId, 'run_finished').length === 1);
});

test('background emptied but no new turn: closes after the grace period', async t => {
  const s = setup(t);
  const ack = await s.send('grace');
  s.queries[0].push(bgChanged(['d1']));
  s.queries[0].push(success);
  await until(() => s.manager.activeRun(ack.sessionId)?.keepAlive);
  s.queries[0].push(bgChanged([]));
  await pause(30);
  assert.equal(s.events(ack.runId, 'run_finished').length, 0);
  await until(() => s.events(ack.runId, 'run_finished').length === 1);
  assert.equal(s.queries[0].closed, 1);
});

test('the CLI idle signal closes a kept-alive process with nothing left', async t => {
  const s = setup(t, { bgGraceMs: 5000 });
  const ack = await s.send('idle');
  s.queries[0].push(bgChanged(['e1']));
  s.queries[0].push(success);
  await until(() => s.manager.activeRun(ack.sessionId)?.keepAlive);
  s.queries[0].push(bgChanged([]));
  s.queries[0].push({ type: 'system', subtype: 'session_state_changed', state: 'idle' });
  await until(() => s.events(ack.runId, 'run_finished').length === 1);
});

test('stop still ends a kept-alive run (and its background work)', async t => {
  const s = setup(t);
  const ack = await s.send('stop me');
  s.queries[0].push(bgChanged(['f1']));
  s.queries[0].push(success);
  await until(() => s.manager.activeRun(ack.sessionId)?.keepAlive);
  await s.manager.stop(ack.sessionId);
  await until(() => s.events(ack.runId, 'run_finished').length === 1);
  assert.equal(s.events(ack.runId, 'run_finished')[0].event.outcome, 'stopped');
  assert.ok(s.queries[0].closed >= 1);
});

test('safety: a kept-alive process that goes completely silent is closed', async t => {
  const s = setup(t, { bgMaxSilentMs: 50, bgGraceMs: 5000 });
  const ack = await s.send('silent');
  s.queries[0].push(bgChanged(['g1']));
  s.queries[0].push(success);
  await until(() => s.events(ack.runId, 'run_finished').length === 1);
});
