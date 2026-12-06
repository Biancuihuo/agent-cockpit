// A fake agy-cc-bridge (8-Tools/agy-cc-bridge) for tests: same HTTP surface (/agy/ping, /agy/rpc,
// /agy/follow NDJSON, /agy/media), with conversations that behave like the Antigravity hub:
// a prompt runs a turn (partial reply, a run_command call, its result, the final reply), a prompt
// sent while running is folded into that turn (NEXT_INVOCATION), cancel stops it.
import http from 'node:http';
import { randomBytes } from 'node:crypto';

export async function startFakeAgy({ stepMs = 20, slowSteps = 0 } = {}) {
  const token = randomBytes(32).toString('hex');
  const sessions = new Map();
  const files = new Map();
  const calls = [];
  const now = () => new Date().toISOString();

  function session(id, { title = '' } = {}) {
    let s = sessions.get(id);
    if (!s) {
      s = { id, title, steps: [], status: 'idle', followers: new Set(), timers: [], inbox: [], running: false, createdAt: now(), updatedAt: now(), turns: 0 };
      sessions.set(id, s);
    }
    return s;
  }
  const emit = (s, obj) => { for (const f of s.followers) f(obj); };
  const addStep = (s, step) => { step.step_index = s.steps.length; step.created_at = now(); s.steps.push(step); s.updatedAt = now(); emit(s, { type: 'step', step }); return step; };
  const setStatus = (s, status, reason = null) => { s.status = status; s.running = status === 'running'; emit(s, { type: 'status', status, reason }); };
  const later = (s, ms, fn) => { const t = setTimeout(fn, ms); s.timers.push(t); };

  function takeInbox(s) {
    for (const item of s.inbox.splice(0)) {
      const index = s.steps.length;
      emit(s, { type: 'input', step: index, clientMessageId: item.clientMessageId });
      addStep(s, { source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: `<USER_REQUEST>\n${item.text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: x.\n</ADDITIONAL_METADATA>`, ...(item.media ? { media: item.media } : {}) });
      s.seen.push(item.text);
    }
  }

  function runTurn(s) {
    s.turns++;
    s.seen = [];
    setStatus(s, 'running');
    takeInbox(s);
    const call = { id: `agy-${s.steps.length}-0`, name: 'run_command', args: { CommandLine: 'ls', WaitMsBeforeAsync: 5000, toolSummary: 'list files' } };
    later(s, stepMs, () => {
      const planner = addStep(s, { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-3.8-flash-low', thinking: '先看看目录', content: '', tool_calls: [call] });
      call.id = `agy-${planner.step_index}-0`;
      later(s, stepMs + slowSteps, () => {
        if (!s.running) return;
        addStep(s, { source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created At: a\nCompleted At: b\nCreated At: a\nCompleted At: b\nCommand exited with code 0.\n\nCommand output:\na.txt\nb.txt', tool: { id: call.id, name: 'run_command' } });
        later(s, stepMs, () => {
          if (!s.running) return;
          takeInbox(s);                                   // steered prompts land at the next invocation
          const index = s.steps.length;
          const extra = s.seen.slice(1).map(t => '也看到了补充：' + t).join(' ');
          const final = `完成：${s.seen[0] || ''}${extra ? ' ' + extra : ''}`;
          const half = Math.ceil(final.length / 2);
          emit(s, { type: 'partial', step: index, text: final.slice(0, half), offset: 0 });
          emit(s, { type: 'partial', step: index, text: final.slice(half), offset: half });
          later(s, stepMs, () => {
            if (!s.running) return;
            addStep(s, { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-3.8-flash-low', content: final });
            if (!s.title) s.title = s.seen[0] || '';
            // Like the hub: idle, and a prompt that came in at the very end starts the next turn.
            setStatus(s, 'idle', 'no_tool_call');
            if (s.inbox.length) later(s, 5, () => runTurn(s));
          });
        });
      });
    });
  }

  const methods = {
    list: () => ({ items: [...sessions.values()].filter(s => s.steps.length || s.created).map(s => ({ id: s.id, title: s.title, stepCount: s.steps.length, running: s.running, createdAt: s.createdAt, updatedAt: s.updatedAt, cwd: '/Users/x/Claude' })), hub: { kind: 'vscode', port: 1 } }),
    models: () => ({ families: [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }], single: null },
      { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }], single: null },
    ], defaultModel: 'M532' }),
    page: ({ id, before = null, limit = 60 }) => {
      const s = sessions.get(id);
      if (!s) return { steps: [], hasMore: false, cursor: -1, exists: false };
      const stop = before === null || before === undefined ? s.steps.length : s.steps.findIndex(st => st.step_index >= Number(before));
      const end = stop < 0 ? s.steps.length : stop;
      const start = Math.max(0, end - limit);
      return { steps: s.steps.slice(start, end), hasMore: start > 0, cursor: s.steps.length - 1, exists: true };
    },
    create: ({ id, text }) => { const s = session(id); s.created = true; s.summary = text; return { id, model: 'M320' }; },
    prompt: ({ id, clientMessageId, text, images = [] }) => {
      const s = session(id);
      const media = images.length ? images.map((img, n) => ({ mime_type: img.mimeType, uri: `file:///fake/${id}/m${n}.png`, data: img.data })) : null;
      s.inbox.push({ clientMessageId, text, media });
      if (!s.running) runTurn(s);
      return { ok: true, model: 'M320' };
    },
    cancel: ({ id }) => {
      const s = sessions.get(id);
      if (!s) return { ok: true };
      for (const t of s.timers.splice(0)) clearTimeout(t);
      if (s.running) { setStatus(s, 'canceling'); setTimeout(() => setStatus(s, 'idle', 'user_canceled'), 10); }
      s.inbox = [];
      return { ok: true };
    },
  };

  // A turn typed in the VS Code panel (not through cc).
  function promptFromElsewhere(id, text) { const s = session(id); s.inbox.push({ clientMessageId: 'vscode-' + Math.random(), text }); if (!s.running) runTurn(s); }

  const server = http.createServer(async (req, res) => {
    if (req.headers['x-cc-bridge-token'] !== token || req.headers.origin) { res.writeHead(403); res.end('{}'); return; }
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/agy/ping') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, version: 'fake', hub: fake.hubDown ? null : { kind: 'vscode', port: 1 }, summaryVersion: fake.summaryVersion })); return; }
    if (url.pathname === '/agy/rpc') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { method, params } = JSON.parse(body || '{}');
      calls.push({ method, params });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (fake.hubDown && method !== 'page') { res.end(JSON.stringify({ error: { code: 'AGY_HUB_DOWN', message: 'down' } })); return; }
      try { res.end(JSON.stringify({ result: methods[method](params || {}) })); }
      catch (error) { res.end(JSON.stringify({ error: { code: 'FAILED', message: error.message } })); }
      return;
    }
    if (url.pathname === '/agy/media') {
      const s = sessions.get(url.searchParams.get('id'));
      const step = s?.steps.find(st => st.step_index === Number(url.searchParams.get('step')));
      const item = step?.media?.[Number(url.searchParams.get('n'))];
      if (!item) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":{"code":"NOT_FOUND"}}'); return; }
      const data = Buffer.from(item.data || '', 'base64');
      res.writeHead(200, { 'content-type': item.mime_type, 'content-length': data.length }); res.end(data); return;
    }
    if (url.pathname === '/agy/file') {
      const p = url.searchParams.get('path') || '';
      const data = files.get(p);
      if (!data) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":{"code":"NOT_FOUND","message":"文件不存在"}}'); return; }
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': buf.length }); res.end(buf); return;
    }
    if (url.pathname === '/agy/follow') {
      const id = url.searchParams.get('id');
      const s = session(id);
      const afterRaw = url.searchParams.get('after');
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      const send = obj => res.write(JSON.stringify(obj) + '\n');
      send({ type: 'snapshot', cursor: s.steps.length - 1 });
      if (afterRaw !== null) for (const step of s.steps) if (step.step_index > Number(afterRaw)) send({ type: 'step', step });
      send({ type: 'hub', ok: true, kind: 'vscode' });
      send({ type: 'status', status: s.status, reason: null });
      s.followers.add(send);
      const ping = setInterval(() => send({ type: 'ping' }), 1000);
      req.on('close', () => { clearInterval(ping); s.followers.delete(send); });
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const fake = {
    token, url: 'http://127.0.0.1:' + server.address().port, sessions, files, calls, methods, session, promptFromElsewhere, hubDown: false, summaryVersion: 1,
    close: () => new Promise(resolve => { for (const s of sessions.values()) for (const t of s.timers) clearTimeout(t); server.closeAllConnections?.(); server.close(resolve); }),
  };
  return fake;
}
