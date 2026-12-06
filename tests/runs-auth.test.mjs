import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { RunManager, mapFailure } from '../server/runs.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  const deadline = Date.now() + 1500;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for fake run');
    await pause(2);
  }
}

// A query can deliberately ignore close/abort and emit late events. This lets
// us test the SDK failure mode without starting Claude or contacting a model.
class ControlledQuery {
  constructor(prompt, options) {
    this.options = options;
    this.messages = [];
    this.waiters = [];
    this.inputs = [];
    this.closed = 0;
    this.ended = false;
    this.promptTask = (async () => { for await (const input of prompt) this.inputs.push(input); })();
  }
  push(message) {
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve({ value: message, done: false });
    else this.messages.push(message);
  }
  fail(error) {
    const waiter = this.waiters.shift();
    if (waiter) waiter.reject(error);
    else this.failure = error;
  }
  end() {
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter.resolve({ done: true });
  }
  next() {
    if (this.messages.length) return Promise.resolve({ value: this.messages.shift(), done: false });
    if (this.failure) { const error = this.failure; this.failure = null; return Promise.reject(error); }
    if (this.ended) return Promise.resolve({ done: true });
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }
  [Symbol.asyncIterator]() { return this; }
  close() { this.closed++; }
  interrupt() { return new Promise(() => {}); }
}

function setup(t, overrides = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runs-auth-'));
  const queries = [];
  const frames = [];
  let credential = 'initial';
  const manager = new RunManager({
    stateDir,
    engine: { createQuery: ({ prompt, options }) => {
      const query = new ControlledQuery(prompt, options);
      queries.push(query);
      return query;
    } },
    buildOptions: args => ({ ...args, credential }),
    meta: { update() {} }, uploads: { resolve: () => [] },
    cleanupMs: 20, stopGraceMs: 20,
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
  const send = (text, sessionId = null, clientSendId = randomUUID(), extra = {}) =>
    manager.send(client, { text, sessionId, clientSendId, uploads: [], ...extra });
  const finished = runId => frames.filter(frame => frame.runId === runId && frame.event?.kind === 'run_finished');
  return { manager, queries, frames, send, finished, setCredential(value) { credential = value; } };
}

const success = { type: 'result', subtype: 'success', is_error: false, result: 'done' };
const authMessage = {
  type: 'assistant', error: 'authentication_failed', isApiErrorMessage: true,
  message: { role: 'assistant', content: [{ type: 'text', text: 'Failed to authenticate. API Error: 401 OAuth access token has been revoked.' }] },
};
const inputText = input => input.message.content;

test('each queued user turn gets its own fresh query, resume context, and exact send id', async t => {
  const s = setup(t);
  const firstId = randomUUID();
  const first = await s.send('same text', null, firstId);
  const firstStarted = s.manager.activeRun(first.sessionId).events[0];
  const secondId = randomUUID();
  const second = await s.send('same text', first.sessionId, secondId, { model: 'sonnet' });
  const thirdId = randomUUID();
  const third = await s.send('third', first.sessionId, thirdId, { effort: 'high' });
  assert.equal(second.queued, true);
  assert.equal(second.runId, first.runId);
  assert.deepEqual(await s.send('same text', first.sessionId, secondId), second);
  assert.equal(s.queries.length, 1);
  await until(() => s.queries[0].inputs.length === 1);
  assert.deepEqual(s.queries[0].inputs.map(inputText), ['same text']);
  assert.equal(s.manager.activeRun(first.sessionId).followUps.length, 2);

  s.setCredential('refreshed');
  s.queries[0].push(success);
  s.queries[0].end();
  await until(() => s.queries.length === 2);
  assert.equal(s.queries[1].options.credential, 'refreshed');
  assert.equal(s.queries[1].options.sessionId, first.sessionId);
  assert.equal(s.queries[1].options.isNew, false);
  assert.equal(s.queries[1].options.model, 'sonnet');
  await until(() => s.queries[1].inputs.length === 1);
  assert.deepEqual(s.queries[1].inputs.map(inputText), ['same text']);
  s.queries[1].push(success);
  s.queries[1].end();
  await until(() => s.queries.length === 3);
  assert.equal(s.queries[2].options.effort, 'high');
  s.queries[2].push(success);
  s.queries[2].end();
  await until(() => !s.manager.activeRun(first.sessionId));
  assert.deepEqual([firstStarted, ...s.frames.filter(frame => frame.event?.kind === 'run_started')].map(frame => frame.event.clientSendId), [firstId, secondId, thirdId]);
  assert.equal(s.finished(first.runId).length, 1);
  assert.equal(third.runId, first.runId);
});

test('a result closes input and a hung iterator is bounded; late old events cannot mutate the resumed run', async t => {
  const s = setup(t);
  const first = await s.send('first');
  const old = s.manager.activeRun(first.sessionId);
  await s.send('next', first.sessionId);
  s.queries[0].push(success);
  await until(() => s.queries.length === 2);
  assert.equal(old.inputClosed, true);
  assert.equal(old.abort.signal.aborted, true);
  assert.equal(s.queries[0].closed, 1);
  assert.equal(old.cleanupTimer, null);
  const next = s.manager.activeRun(first.sessionId);
  const oldSeq = old.seq;
  s.queries[0].push({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'late' }] } });
  s.queries[0].push(success);
  s.queries[0].end();
  await pause(10);
  assert.equal(old.seq, oldSeq);
  assert.equal(s.finished(first.runId).length, 1);
  assert.equal(s.manager.activeRun(first.sessionId), next);
  assert.equal(next.resultReceived, false);
});

test('structured OAuth failure terminates immediately even if SDK hangs, without replaying failed or queued turns', async t => {
  const s = setup(t);
  const first = await s.send('failed request');
  const old = s.manager.activeRun(first.sessionId);
  await s.send('waiting one', first.sessionId);
  await s.send('waiting two', first.sessionId);
  s.queries[0].push(authMessage);
  await until(() => s.finished(first.runId).length === 1);
  const event = s.finished(first.runId)[0].event;
  assert.equal(event.outcome, 'error');
  assert.equal(event.error.code, 'AUTH_EXPIRED');
  assert.equal(event.retryText, 'failed request');
  assert.equal(old.abort.signal.aborted, true);
  assert.equal(old.inputClosed, true);
  assert.equal(old.followUps.length, 0);
  assert.equal(s.queries.length, 1);
  assert.equal(old.cleanupTimer, null);
  assert.equal(old.killTimer, null);
  s.queries[0].push(success);
  s.queries[0].end();
  await pause(10);
  assert.equal(s.finished(first.runId)[0].event.outcome, 'error');
  assert.equal(s.finished(first.runId).length, 1);
  // Only an explicit later user action may create a retry with fresh auth.
  s.setCredential('latest');
  const retry = await s.send('try again', first.sessionId);
  assert.notEqual(retry.runId, first.runId);
  assert.equal(s.queries[1].options.credential, 'latest');
  assert.equal(s.queries[1].options.isNew, false);
});

test('OAuth failure is recognized from trusted API diagnostic, result, throw, and stderr paths', async t => {
  const cases = [
    query => query.push({ ...authMessage, error: undefined }),
    query => query.push({ type: 'result', is_error: true, errors: ['API Error: 403 OAuth access token has expired.'] }),
    query => query.fail(Object.assign(new Error('unauthorized'), { status: 401 })),
    query => query.options.stderr('API Error: 401 OAuth access token has been revoked.'),
    query => query.push({ type: 'system', subtype: 'api_error', error: { status: 401, message: 'OAuth access token has been revoked.' } }),
  ];
  for (const fail of cases) {
    const s = setup(t);
    const ack = await s.send('first');
    fail(s.queries[0]);
    await until(() => s.finished(ack.runId).length === 1);
    assert.equal(s.finished(ack.runId)[0].event.error.code, 'AUTH_EXPIRED');
    assert.equal(s.manager.activeRun(ack.sessionId), null);
  }
});

test('quoted OAuth text, child/replay errors, and generic 403 errors do not trigger an auth reset', async t => {
  const s = setup(t);
  const ack = await s.send('explain errors');
  const query = s.queries[0];
  query.push({ ...authMessage, error: undefined, isApiErrorMessage: undefined });
  query.push({ ...authMessage, parent_tool_use_id: 'child' });
  query.push({ ...authMessage, isReplay: true });
  query.push({ ...authMessage, error: undefined, message: { role: 'assistant', content: [{ type: 'text', text: 'API Error: 403 quota denied' }] } });
  await pause(10);
  assert.ok(s.manager.activeRun(ack.sessionId));
  assert.equal(query.options.abortController.signal.aborted, false);
  query.push(success);
  query.end();
  await until(() => s.finished(ack.runId).length === 1);
  assert.equal(s.finished(ack.runId)[0].event.outcome, 'completed');
  assert.equal(mapFailure(new Error('API Error: 403 quota exceeded')).code, 'RUN_FAILED');
});

test('stop is bounded even when interrupt hangs; messages sent during stop resume on a fresh query', async t => {
  const s = setup(t);
  const first = await s.send('first');
  const old = s.manager.activeRun(first.sessionId);
  await s.send('cancel this queued item', first.sessionId);
  assert.equal(await s.manager.stop(first.sessionId), true);
  assert.equal(old.followUps.length, 0);
  const afterStopId = randomUUID();
  await s.send('continue after stop', first.sessionId, afterStopId);
  await until(() => s.queries.length === 2);
  assert.equal(s.finished(first.runId)[0].event.outcome, 'stopped');
  assert.equal(old.killTimer, null);
  assert.equal(old.abort.signal.aborted, true);
  assert.equal(s.queries[1].options.sessionId, first.sessionId);
  assert.equal(s.queries[1].options.isNew, false);
  await until(() => s.queries[1].inputs.length === 1);
  assert.deepEqual(s.queries[1].inputs.map(inputText), ['continue after stop']);
  assert.equal(s.frames.filter(frame => frame.event?.kind === 'run_started').at(-1).event.clientSendId, afterStopId);
  const newer = s.manager.activeRun(first.sessionId);
  s.queries[0].push(success);
  s.queries[0].end();
  await pause(5);
  assert.equal(s.manager.activeRun(first.sessionId), newer);
  assert.equal(s.finished(first.runId).length, 1);
});

test('non-auth result errors finish once and preserve explicit follow-ups without replaying the failed input', async t => {
  const s = setup(t);
  const first = await s.send('first');
  await s.send('explicit follow-up', first.sessionId);
  s.queries[0].push({ type: 'result', is_error: true, errors: ['API Error: 403 quota exceeded'] });
  s.queries[0].end();
  await until(() => s.queries.length === 2);
  assert.equal(s.finished(first.runId)[0].event.error.code, 'RUN_FAILED');
  await until(() => s.queries[1].inputs.length === 1);
  assert.deepEqual(s.queries[1].inputs.map(inputText), ['explicit follow-up']);
});

test('a synchronous auth spawn failure cannot start a follow-up queued before its deferred finish', async t => {
  let calls = 0;
  const s = setup(t, { engine: { createQuery() { calls++; throw new Error('API Error: 401 invalid OAuth access token'); } } });
  // send() returns a Promise, but its synchronous body installs the run first.
  const firstPromise = s.send('first');
  const sessionId = [...s.manager.runs.keys()][0];
  const followUpPromise = s.send('queued', sessionId);
  const first = await firstPromise;
  await followUpPromise;
  await until(() => s.finished(first.runId).length === 1);
  assert.equal(calls, 1);
  assert.equal(s.finished(first.runId)[0].event.error.code, 'AUTH_EXPIRED');
  assert.equal(s.manager.activeRun(sessionId), null);
});

test('auth diagnostics before prompt consumption discard unread input before closing the SDK', async t => {
  let query;
  const s = setup(t, { engine: { createQuery({ prompt, options }) {
    options.stderr('API Error: 401 OAuth access token has been revoked.');
    query = new ControlledQuery(prompt, options);
    return query;
  } } });
  t.after(() => query?.end());
  const ack = await s.send('must not be read after auth failure');
  await query.promptTask;
  assert.deepEqual(query.inputs, []);
  const run = s.manager.runs.get(ack.sessionId);
  assert.equal(run.input.items.length, 0);
  assert.equal(run.inputClosed, true);
  assert.equal(query.closed, 1);
  const finished = run.events.filter(line => line.event.kind === 'run_finished');
  assert.equal(finished.length, 1);
  assert.equal(finished[0].event.error.code, 'AUTH_EXPIRED');
});
