// A stand-in for DSH's dsh-cc-bridge (8-Tools/dsh-suite/dsh-cc-bridge) that
// speaks the same HTTP + NDJSON protocol, with a tiny agent loop shaped like
// DSH 0.2.1's: prompts land in the inbox (queue → next-turn, steer →
// next-step), a turn drains next-turn one item at a time, next-step items are
// taken at the next step boundary, cancel aborts the turn but keeps the inbox.
// Event shapes follow a real captured turn (Cache dsh-cc/frames.ndjson).
// Prompt keywords: "slow" → a long bash step; "fail" → the turn ends in error.
//
// Standalone (local end-to-end runs): node tests/fake-dsh-bridge.mjs <port> <tokenFile>
import http from 'node:http';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export async function startFakeDsh({ token = 'a'.repeat(64), port = 0, stepMs = 30, slowSteps = 25 } = {}) {
  const sessions = new Map();   // sessionId → session
  const calls = [];             // every rpc { method, params }
  const followers = new Set();

  function session(sessionId, cwd = '/Users/demo/workspace') {
    let s = sessions.get(sessionId);
    if (!s) {
      s = { id: sessionId, cwd, createdAt: Date.now(), events: [], inbox: { 'next-turn': [], 'next-step': [] }, title: null, running: false, turn: 0,
        selection: { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'max' }, abort: null, attempt: 0, listeners: new Set(), updatedAt: Date.now() };
      sessions.set(sessionId, s);
      push(s, 'permission/preset', { preset: 'danger-full-access' });
    }
    return s;
  }

  function push(s, type, data, extra = {}) {
    const event = { type, seq: s.events.length, time: Date.now(), data, ...extra };
    s.events.push(event);
    for (const listener of s.listeners) listener({ type: 'event', event });
    return event;
  }
  const stream = (s, frame) => { for (const listener of s.listeners) listener({ type: 'assistant-stream', frame }); };
  const splice = (s, target, start, removedCount, inserted) => {
    s.inbox[target].splice(start, removedCount, ...inserted);
    push(s, 'agent/inbox/spliced', { target, start, ...(removedCount ? { removedCount } : {}), inserted });
  };
  const sleep = (ms, signal) => new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
  });
  const textOf = content => (content || []).filter(p => p.type === 'text').map(p => p.text).join('\n');

  async function assistantStep(s, turn, step, text, signal, tool) {
    const attemptId = `${s.id}:${++s.attempt}`;
    stream(s, { type: 'start', attemptId, revision: 1, turn, step, startedAfterSeq: s.events.length - 1 });
    let index = 0;
    for (const piece of text.match(/.{1,5}/gs) || []) {
      await sleep(stepMs / 3, signal);
      stream(s, { type: 'chunk', attemptId, revision: index + 2, index: index++, time: Date.now(), chunk: { type: 'text-delta', index: 0, text: piece } });
    }
    const content = [{ type: 'reasoning', text: '想一想：' + text.slice(0, 10) }, { type: 'text', text }];
    if (tool) content.push({ type: 'tool-call', id: tool.id, name: 'bash', arguments: JSON.stringify({ command: tool.command, description: '列一下文件' }) });
    const message = push(s, 'assistant/message', { turn, step, message: { role: 'assistant', content }, usage: { outputTokens: 5 }, stream: { padding: 'x'.repeat(200) } }, { surfaceOp: 'append' });
    stream(s, { type: 'end', attemptId, outcome: { kind: 'committed', eventType: 'assistant/message', seq: message.seq } });
  }

  async function runAgent(s) {
    if (s.running) return;
    s.running = true;
    try {
      while (s.inbox['next-turn'].length || s.inbox['next-step'].length) {
        const turn = ++s.turn;
        const controller = new AbortController();
        s.abort = controller;
        const signal = controller.signal;
        push(s, 'turn/start', { turn });
        const first = s.inbox['next-step'].length ? s.inbox['next-step'][0] : s.inbox['next-turn'][0];
        splice(s, s.inbox['next-step'].length ? 'next-step' : 'next-turn', 0, 1, []);
        let step = 1;
        try {
          push(s, 'step/start', { turn, step });
          push(s, 'system/message', { turn, step, message: { role: 'system', content: [{ type: 'text', text: 'You are DSH.' }] } }, { surfaceOp: 'append' });
          push(s, 'user/message', { ...first }, { surfaceOp: 'append' });
          push(s, 'user/message', { content: [{ type: 'text', text: '<system-reminder>hidden</system-reminder>' }], source: { kind: 'runtime-context' }, role: 'user', id: randomUUID() }, { surfaceOp: 'append' });
          push(s, 'request/header', { header: { config: { ...s.selection }, tools: [{ name: 'bash', description: 'x'.repeat(100) }] } });
          const prompt = textOf(first.content);
          if (!s.title) { s.title = prompt.slice(0, 12) || 'DSH'; push(s, 'session/title', { title: s.title, source: { kind: 'fallback' } }); }
          if (/fail/.test(prompt)) throw Object.assign(new Error('model exploded'), { fatal: true });
          const callId = 'call_' + randomUUID().slice(0, 8);
          await assistantStep(s, turn, step, '好的，我来处理：' + prompt.slice(0, 20), signal, { id: callId, command: 'ls | head -n 3' });
          push(s, 'tool/call', { turn, step, callId, name: 'bash', arguments: '{}' });
          const steps = /slow/.test(prompt) ? slowSteps : 3;
          for (let i = 0; i < steps; i++) await sleep(stepMs, signal);
          push(s, 'tool/result', { turn, step, message: { role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: [{ type: 'text', text: '0-GTD\n0-原石\n02-item-jobs\n' }], isError: false }, meta: {} }, { surfaceOp: 'append' });
          push(s, 'step/end', { turn, step });
          // Step boundary: steered prompts join the turn here.
          const steered = s.inbox['next-step'].splice(0);
          if (steered.length) push(s, 'agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: steered.length, inserted: [] });
          step++;
          push(s, 'step/start', { turn, step });
          for (const item of steered) push(s, 'user/message', { ...item }, { surfaceOp: 'append' });
          const extra = steered.length ? ' 也看到了补充：' + steered.map(item => textOf(item.content)).join('；') : '';
          await assistantStep(s, turn, step, '完成。' + extra, signal);
          push(s, 'step/end', { turn, step });
          push(s, 'turn/end', { turn, reason: { kind: 'completed' } });
        } catch (error) {
          if (signal.aborted) { push(s, 'turn/end', { turn, reason: { kind: 'aborted', reason: { kind: 'user' } } }); break; }
          push(s, 'turn/end', { turn, reason: { kind: 'error', error: { message: error.message, code: 'MODEL_ERROR' } } });
          break;
        } finally { s.abort = null; }
      }
    } finally {
      s.running = false;
      s.updatedAt = Date.now();
    }
  }

  function projections(s) {
    return { kind: 'sequenced', asOfSeq: s.events.length - 1, values: {
      title: s.title, inbox: { 'next-turn': [...s.inbox['next-turn']], 'next-step': [...s.inbox['next-step']] },
      modelSelection: { lastUsed: s.selection, next: s.selection },
      turnOutline: s.title ? [{ turn: 1, seq: 4, prompt: s.title, response: 'ok' }] : [],
    } };
  }

  const methods = {
    list: () => ({ items: [...sessions.values()].map(s => ({ sessionId: s.id, updatedAt: s.updatedAt, running: s.running, agentAvailable: true, blank: s.events.length <= 1 && !s.inbox['next-turn'].length && !s.running,
      cwd: s.cwd, formatStatus: s.legacy ? 'migration-required' : 'current', ...(s.listTitle !== false && !s.legacy ? { projections: projections(s) } : {}) })) }),
    create: ({ sessionId, cwd }) => {
      if (sessions.has(sessionId)) throw Object.assign(new Error('session exists'), { code: 'session/exists' });
      session(sessionId, cwd);
      return { sessionId };
    },
    projections: ({ sessionId }) => { const s = sessions.get(sessionId); if (!s) throw Object.assign(new Error('not found'), { code: 'session/not-found' }); return s.legacy ? { kind: 'migration-required', values: {} } : projections(s); },
    page: ({ address, throughSeq, beforeSeq, maxMessages = 50 }) => {
      const s = sessions.get(address.sessionId);
      if (!s) throw Object.assign(new Error('not found'), { code: 'session/not-found' });
      if (throughSeq > s.events.length - 1) throw Object.assign(new Error(`session page through seq ${throughSeq} is past cursor ${s.events.length - 1}`), { code: 'gateway/bad-request' });
      const end = Math.min(throughSeq + 1, beforeSeq ?? throughSeq + 1);
      let count = 0;
      let cut = 0;
      for (let i = end - 1; i >= 0; i--) {
        const e = s.events[i];
        if ((e.type === 'user/message' || e.type === 'assistant/message') && e.surfaceOp === 'append') { count++; if (count >= maxMessages) { cut = i; break; } }
      }
      return { records: s.events.slice(cut, end).map(event => ({ type: 'event', event })), hasMore: cut > 0 };
    },
    prompt: ({ sessionId, requestId, content, mode }) => {
      const s = sessions.get(sessionId);
      if (!s) throw Object.assign(new Error('not found'), { code: 'session/not-found' });
      if ([...s.inbox['next-turn'], ...s.inbox['next-step']].some(item => item.source.rpcId === requestId) || s.events.some(e => e.type === 'user/message' && e.data.source?.rpcId === requestId)) return { accepted: true };
      const item = { content, source: { kind: 'user', rpcId: requestId }, role: 'user', id: randomUUID() };
      const target = mode === 'steer' ? 'next-step' : 'next-turn';
      splice(s, target, s.inbox[target].length, 0, [item]);
      s.updatedAt = Date.now();
      runAgent(s);
      return { accepted: true };
    },
    cancel: ({ sessionId }) => { const s = sessions.get(sessionId); if (!s || !s.abort) throw Object.assign(new Error('not attached'), { code: 'session/not-found' }); s.abort.abort(); return { accepted: true }; },
    updateQueue: ({ sessionId, itemId, action }) => {
      const s = sessions.get(sessionId);
      for (const target of ['next-step', 'next-turn']) {
        const index = s.inbox[target].findIndex(item => item.id === itemId);
        if (index >= 0) { if (action.kind === 'remove') splice(s, target, index, 1, []); return { accepted: true }; }
      }
      throw Object.assign(new Error('queued item is no longer pending'), { code: 'session/queue-item-not-found' });
    },
    selectModel: ({ sessionId, provider, model, reasoningEffort }) => { const s = sessions.get(sessionId); s.selection = { provider, model, reasoningEffort }; return { selected: s.selection }; },
    rename: ({ sessionId, title }) => { const s = sessions.get(sessionId); s.title = title; push(s, 'session/title', { title, source: { kind: 'user' } }); return { title, seq: s.events.length - 1 }; },
    modelCatalog: () => ({ default: { provider: 'deepseek-official', model: 'deepseek-v4-pro' }, groups: [{ id: 'deepseek-official', name: 'DeepSeek', models: [
      { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', reasoning: { efforts: ['off', 'low', 'high', 'max'].map(id => ({ id })), defaultEffort: 'max' } },
      { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', description: 'Stronger', reasoning: { efforts: ['off', 'low', 'high', 'max'].map(id => ({ id })), defaultEffort: 'max' } },
    ] }] }),
  };

  const authorized = req => req.headers.origin === undefined && ['127.0.0.1', 'localhost'].includes(String(req.headers.host || '').replace(/:\d+$/, '')) && req.headers['x-cc-bridge-token'] === token;

  const server = http.createServer(async (req, res) => {
    if (!authorized(req)) { res.writeHead(403, { 'content-type': 'application/json' }); res.end('{"error":{"code":"forbidden"}}'); return; }
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/cc-bridge/ping') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true,"version":"fake"}'); return; }
    if (url.pathname === '/cc-bridge/rpc') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { method, params } = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      calls.push({ method, params });
      let reply;
      try { reply = { result: await methods[method](params || {}) ?? null }; } catch (error) { reply = { error: { code: error.code || 'error', message: error.message } }; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
      return;
    }
    if (url.pathname === '/cc-bridge/follow') {
      const s = sessions.get(url.searchParams.get('sessionId'));
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      if (!s) { res.end(JSON.stringify({ type: 'error', error: { code: 'session/not-found', message: 'not found' } }) + '\n'); return; }
      if (s.legacy) { s.legacy = false; s.migratedByFollow = true; }   // DSH upgrades an old-format log when it is followed
      const max = Number(url.searchParams.get('maxMessages') || 50);
      const page = methods.page({ address: { sessionId: s.id }, throughSeq: s.events.length - 1, maxMessages: max });
      res.write(JSON.stringify({ type: 'snapshot', header: { id: s.id, cwd: s.cwd }, cursor: s.events.length - 1, records: page.records, hasMore: page.hasMore, projections: projections(s), assistantStream: { revision: 0 } }) + '\n');
      const listener = frame => res.write(JSON.stringify(frame) + '\n');
      s.listeners.add(listener);
      const follower = { res, s, listener };
      followers.add(follower);
      const beat = setInterval(() => res.write('{"type":"ping"}\n'), 15000);
      res.on('close', () => { clearInterval(beat); s.listeners.delete(listener); followers.delete(follower); });
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`, port: address.port, token, sessions, calls, followers,
    session, push, methods,
    // Another window (the VS Code DSH panel) sends a prompt.
    promptFromElsewhere: (sessionId, text, mode = 'queue') => methods.prompt({ sessionId, requestId: 'panel-' + randomUUID(), content: [{ type: 'text', text }], mode }),
    dropFollowers: () => { for (const f of [...followers]) f.res.destroy(); },
    close: () => new Promise(resolve => { for (const f of followers) f.res.destroy(); server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] || 18680);
  const tokenFile = process.argv[3];
  const token = tokenFile ? fs.readFileSync(tokenFile, 'utf8').trim() : 'a'.repeat(64);
  const fake = await startFakeDsh({ token, port, stepMs: Number(process.env.FAKE_DSH_STEP_MS || 400), slowSteps: 30 });
  // A finished conversation and one with prompts stuck in the queue, like the real list has.
  const done = fake.session('session-11111111-1111-4111-8111-111111111111');
  fake.methods.prompt({ sessionId: done.id, requestId: 'old-1', content: [{ type: 'text', text: '列出当前目录前 3 个文件' }] });
  const stuck = fake.session('session-44444444-4444-4444-8444-444444444444');
  stuck.title = '账号保活（有排队）';
  fake.push(stuck, 'session/title', { title: stuck.title, source: { kind: 'fallback' } });
  for (const text of ['旧消息一：检查账号', '旧消息二：再查一遍']) stuck.inbox['next-turn'].push({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: 'old-' + text }, role: 'user', id: randomUUID() });
  console.log('fake dsh bridge on', fake.url);
}
