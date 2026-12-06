// 2026-11-15：运行中发的消息直接进正在跑的 Claude 进程（和电脑版一样），不在网页服务里排队。
// 行为对照 CLI 2.1.325 实测：command_lifecycle queued → started → completed／cancelled；
// 回合快结束时发的，CLI 在同一进程里接着跑下一轮；停止用 cancelQueued，没送到的退回输入框。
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
    this.interrupts = [];
    this.receipt = { still_queued: [] };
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
  interrupt(opts) { this.interrupts.push(opts); return Promise.resolve(this.receipt); }
}

function setup(t, overrides = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runs-steer-'));
  const queries = [];
  const frames = [];
  const manager = new RunManager({
    stateDir,
    engine: { createQuery: ({ prompt, options }) => { const query = new ControlledQuery(prompt, options); queries.push(query); return query; } },
    buildOptions: args => args,
    meta: { update() {} }, uploads: { resolve: () => [] },
    logger: { log() {}, error() {} },
    cleanupMs: 30, stopGraceMs: 30, bgGraceMs: 60, bgMaxSilentMs: 5000, nextTurnMs: 5000,
    steer: true,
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
  const send = (text, sessionId = null, clientSendId = randomUUID()) => manager.send(client, { text, sessionId, clientSendId, uploads: [] });
  const events = (runId, kind) => frames.filter(frame => frame.runId === runId && frame.event?.kind === kind);
  return { manager, queries, frames, send, events };
}

const success = { type: 'result', subtype: 'success', is_error: false, result: 'done' };
const say = text => ({ type: 'assistant', uuid: randomUUID(), message: { role: 'assistant', content: [{ type: 'text', text }] } });
const life = (uuid, state) => ({ type: 'command_lifecycle', command_uuid: uuid, state, uuid: randomUUID(), session_id: 's' });
const inputText = input => input.message.content;

test('a message sent while Claude works goes straight into the running process, stamped like VS Code does', async t => {
  const s = setup(t);
  const ack = await s.send('first');
  const clientSendId = randomUUID();
  const second = await s.send('also check the logs', ack.sessionId, clientSendId);
  assert.equal(second.ok, true);
  assert.equal(second.queued, false);
  assert.equal(second.steered, true);
  assert.equal(second.runId, ack.runId);
  assert.equal(s.queries.length, 1);                       // no second process
  await until(() => s.queries[0].inputs.length === 2);
  const [a, b] = s.queries[0].inputs;
  assert.deepEqual([inputText(a), inputText(b)], ['first', 'also check the logs']);
  assert.ok(a.uuid && b.uuid && a.uuid !== b.uuid);
  assert.deepEqual(b.origin, { kind: 'human' });           // otherwise the model may read it as tool output
  const input = s.events(ack.runId, 'user_input')[0].event;
  assert.equal(input.clientSendId, clientSendId);
  assert.equal(input.uuid, b.uuid);
  assert.equal(input.pending, true);
  assert.equal(s.manager.activeRun(ack.sessionId).followUps.length, 0);
});

test('lifecycle started marks the message delivered; a single result then ends the run', async t => {
  const s = setup(t);
  const ack = await s.send('first');
  const second = await s.send('one more thing', ack.sessionId);
  await until(() => s.queries[0].inputs.length === 2);
  const [a, b] = s.queries[0].inputs;
  s.queries[0].push(life(a.uuid, 'queued'));
  s.queries[0].push(life(a.uuid, 'started'));
  s.queries[0].push(life(b.uuid, 'queued'));
  s.queries[0].push(say('working'));
  s.queries[0].push(life(b.uuid, 'started'));               // folded in at the tool boundary
  s.queries[0].push(say('done, and saw your note'));
  s.queries[0].push(life(b.uuid, 'completed'));
  s.queries[0].push(success);
  s.queries[0].push(life(a.uuid, 'completed'));
  await until(() => s.events(ack.runId, 'run_finished').length === 1);
  const states = s.events(ack.runId, 'input_state').map(f => [f.event.uuid, f.event.state]);
  assert.deepEqual(states, [[a.uuid, 'delivered'], [b.uuid, 'delivered']]);
  assert.equal(s.events(ack.runId, 'input_state')[0].event.first, true);
  assert.equal(s.events(ack.runId, 'input_state')[1].event.clientSendId, s.events(ack.runId, 'user_input')[0].event.clientSendId);
  assert.equal(s.events(ack.runId, 'run_finished')[0].event.outcome, 'completed');
  assert.equal(second.runId, ack.runId);
  assert.equal(s.queries.length, 1);
});

test('sent as the turn was finishing: the run stays open and the CLI runs it as the next turn in the same process', async t => {
  const s = setup(t);
  const ack = await s.send('write a paragraph');
  await s.send('now one word', ack.sessionId);
  await until(() => s.queries[0].inputs.length === 2);
  const [a, b] = s.queries[0].inputs;
  s.queries[0].push(life(a.uuid, 'started'));
  s.queries[0].push(say('a paragraph'));
  s.queries[0].push(success);                                // b is still queued in the CLI
  s.queries[0].push(life(a.uuid, 'completed'));
  await pause(80);                                           // well past the cleanup wait
  assert.equal(s.events(ack.runId, 'run_finished').length, 0);
  assert.equal(s.queries[0].closed, 0);
  assert.equal(s.queries[0].inputEnded, undefined);
  s.queries[0].push(life(b.uuid, 'started'));
  s.queries[0].push({ type: 'system', subtype: 'init', session_id: 's' });
  s.queries[0].push(say('PINEAPPLE'));
  s.queries[0].push(success);
  s.queries[0].push(life(b.uuid, 'completed'));
  await until(() => s.events(ack.runId, 'run_finished').length === 1);
  assert.deepEqual(s.events(ack.runId, 'message').map(f => f.event.message.blocks[0].text), ['a paragraph', 'PINEAPPLE']);
  assert.equal(s.queries.length, 1);
});

test('if the CLI never runs a queued message, it comes back to the browser instead of hanging', async t => {
  const s = setup(t, { nextTurnMs: 60 });
  const ack = await s.send('first');
  await s.send('lost in the queue', ack.sessionId);
  await until(() => s.queries[0].inputs.length === 2);
  const [a, b] = s.queries[0].inputs;
  s.queries[0].push(life(a.uuid, 'started'));
  s.queries[0].push(say('ok'));
  s.queries[0].push(success);
  await until(() => s.events(ack.runId, 'run_finished').length === 1);
  const lost = s.events(ack.runId, 'input_state').find(f => f.event.uuid === b.uuid);
  assert.equal(lost.event.state, 'lost');
  assert.equal(lost.event.text, 'lost in the queue');
  const order = s.frames.filter(f => f.runId === ack.runId && f.event).map(f => f.event.kind);
  assert.ok(order.indexOf('input_state', order.indexOf('input_state') + 1) < order.indexOf('run_finished'));
});

test('stop interrupts with cancelQueued; messages Claude never saw come back with their text', async t => {
  const s = setup(t);
  const ack = await s.send('long job');
  await s.send('never mind, do X', ack.sessionId);
  await until(() => s.queries[0].inputs.length === 2);
  const [a, b] = s.queries[0].inputs;
  s.queries[0].push(life(a.uuid, 'started'));
  s.queries[0].push(say('working'));
  await until(() => s.events(ack.runId, 'message').length === 1);
  s.queries[0].receipt = { still_queued: [], cancelled: [b.uuid] };
  await s.manager.stop(ack.sessionId);
  assert.deepEqual(s.queries[0].interrupts, [{ cancelQueued: true }]);
  await until(() => s.events(ack.runId, 'input_state').some(f => f.event.state === 'cancelled'));
  s.queries[0].push(life(b.uuid, 'cancelled'));             // the CLI's own frame as well: reported once
  s.queries[0].push({ type: 'result', subtype: 'error_during_execution', is_error: true });
  await until(() => s.events(ack.runId, 'run_finished').length === 1);
  const cancelled = s.events(ack.runId, 'input_state').filter(f => f.event.state === 'cancelled');
  assert.equal(cancelled.length, 1);
  assert.equal(cancelled[0].event.uuid, b.uuid);
  assert.equal(cancelled[0].event.text, 'never mind, do X');
  assert.equal(s.events(ack.runId, 'run_finished')[0].event.outcome, 'stopped');
});

test('a message typed during the short wait after the reply goes into the same process (no restart)', async t => {
  const s = setup(t, { cleanupMs: 200 });
  const ack = await s.send('quick question');
  await until(() => s.queries[0].inputs.length === 1);
  s.queries[0].push(life(s.queries[0].inputs[0].uuid, 'started'));
  s.queries[0].push(say('answer'));
  s.queries[0].push(success);
  await until(() => s.manager.activeRun(ack.sessionId)?.closing);
  const follow = await s.send('thanks, and one more', ack.sessionId);
  assert.equal(follow.steered, true);
  assert.equal(follow.runId, ack.runId);
  assert.equal(s.manager.activeRun(ack.sessionId).closing, false);
  await until(() => s.queries[0].inputs.length === 2);
  await pause(250);                                          // the old cleanup would have fired by now
  assert.equal(s.events(ack.runId, 'run_finished').length, 0);
  const b = s.queries[0].inputs[1];
  s.queries[0].push(life(b.uuid, 'started'));
  s.queries[0].push(say('sure'));
  s.queries[0].push(success);
  await until(() => s.events(ack.runId, 'run_finished').length === 1, 2000);
  assert.equal(s.queries.length, 1);
});

test('while stopping, a new message waits and starts a fresh run afterwards', async t => {
  const s = setup(t, { stopGraceMs: 60 });
  const ack = await s.send('first');
  s.queries[0].push(say('working'));
  await until(() => s.events(ack.runId, 'message').length === 1);
  await s.manager.stop(ack.sessionId);
  const next = await s.send('start over', ack.sessionId);
  assert.equal(next.queued, true);
  assert.equal(next.steered, undefined);
  await until(() => s.queries.length === 2, 2000);
  await until(() => s.queries[1].inputs.length === 1);
  assert.equal(inputText(s.queries[1].inputs[0]), 'start over');
});

test('a first prompt cancelled before Claude took it (queued behind another window) comes back too', async t => {
  const s = setup(t);
  const ack = await s.send('from the phone');
  await until(() => s.queries[0].inputs.length === 1);
  const a = s.queries[0].inputs[0];
  s.queries[0].push(life(a.uuid, 'queued'));
  s.queries[0].push(say('VS Code turn still going'));
  s.queries[0].push(life(a.uuid, 'cancelled'));
  await until(() => s.events(ack.runId, 'input_state').length === 1);
  const ev = s.events(ack.runId, 'input_state')[0].event;
  assert.equal(ev.state, 'cancelled');
  assert.equal(ev.first, true);
  assert.equal(ev.text, 'from the phone');
});

test('employee mode (steer off) keeps queueing in the service, prompts carry no uuid', async t => {
  const s = setup(t, { steer: false });
  const ack = await s.send('first');
  const second = await s.send('typed while running', ack.sessionId);
  assert.equal(second.queued, true);
  assert.equal(second.steered, undefined);
  await until(() => s.queries[0].inputs.length === 1);
  assert.equal(s.queries[0].inputs[0].uuid, undefined);
  assert.equal(s.queries[0].inputs[0].origin, undefined);
});

test('a CLI that does not report prompt lifecycles: no waiting after the reply, nothing handed back by mistake', async t => {
  const s = setup(t, { nextTurnMs: 5000 });
  const ack = await s.send('first');
  await s.send('second', ack.sessionId);
  await until(() => s.queries[0].inputs.length === 2);
  s.queries[0].push({ type: 'system', subtype: 'init', capabilities: ['interrupt_receipt_v1'] });   // no msg_lifecycle_v1
  s.queries[0].push(say('done'));
  s.queries[0].push(success);
  await until(() => s.events(ack.runId, 'run_finished').length === 1, 1000);   // not the 5 s wait
  const states = s.events(ack.runId, 'input_state').map(f => f.event.state);
  assert.deepEqual(states, ['delivered']);                                      // the second one, assumed seen
  assert.equal(s.events(ack.runId, 'run_finished')[0].event.outcome, 'completed');
});
