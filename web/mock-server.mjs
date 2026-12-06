#!/usr/bin/env node
// Local mock of the workspace v2 server (PROTOCOL.md) for developing and
// testing the web UI. Serves ./dist and implements /api/v2/* and /ws?v=2.
//
//   node mock-server.mjs                 # http://127.0.0.1:5180
//   PORT=5181 MOCK_MAC_OFFLINE=1 MOCK_LATENCY=300 node mock-server.mjs
//
// Control endpoints (GET, for curl / tests):
//   /__mock/state                 current switches
//   /__mock/mac?online=0|1        Mac offline / online (send_ack DEVICE_OFFLINE)
//   /__mock/bye                   interrupt runs, send {type:'bye'}, close sockets, refuse /ws for 4 s
//   /__mock/drop                  terminate all sockets without a word
//   /__mock/silent?on=1|0         stop answering frames (client liveness timeout)
//   /__mock/expire?on=1|0         every API call and /ws upgrade answers 401
//
// Message text triggers for `send`:
//   contains 「失败重发」 → run fails before producing anything (run_finished.retryText)
//   contains 「中断」     → run ends with outcome interrupted / SERVER_RESTARTED
//   contains 「出错」     → run ends with outcome error / RUN_FAILED
//   contains 「慢」       → long run (≈40 s), handy for reconnect tests

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 5180);
const HOST = process.env.HOST || '127.0.0.1';
const DIST = path.resolve(process.env.MOCK_DIST || path.join(__dirname, 'dist'));
const MAX_UPLOAD = 20 * 1024 * 1024;

const flags = {
  macOnline: process.env.MOCK_MAC_OFFLINE !== '1',
  expired: false,
  silent: false,
  refuseWsUntil: 0,
  latency: Number(process.env.MOCK_LATENCY || 150),
};
const serverStartedAt = new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ data

const sessions = new Map(); // id -> { id, title, firstPrompt, createdAt, updatedAt, archived, model, effort, messages }
const uploads = new Map(); // id -> { upload, data }
const runs = new Map(); // sessionId -> active run
const finishedRuns = new Map(); // sessionId -> last finished run (replayable for 10 min)
const sends = new Map(); // clientSendId -> ack
const clients = new Set(); // { ws, subs:Set }

function iso(ms) {
  return new Date(ms).toISOString();
}

function addSession({ id, title, ago, archived = false, model = 'opus', effort = 'high' }) {
  const t = Date.now() - ago;
  const s = { id, title: title || null, firstPrompt: null, createdAt: iso(t), updatedAt: iso(t), archived, model, effort, messages: [] };
  sessions.set(id, s);
  return s;
}

function push(s, msg) {
  s.messages.push(msg);
  s.updatedAt = msg.ts;
  if (!s.firstPrompt && msg.role === 'user') {
    const text = msg.blocks.find((b) => b.type === 'text')?.text;
    if (text) s.firstPrompt = text.replace(/\s+/g, ' ').slice(0, 80);
  }
  return msg;
}

const MAC = 'mcp__employee_mac__';

function seedSmall() {
  const s = addSession({ id: '7a1c0d2e-1111-4a5b-9c00-000000000001', ago: 25 * 60e3 });
  let t = Date.now() - 40 * 60e3;
  const at = () => iso((t += 7000));
  let n = 0;
  const id = () => `s1-${++n}`;
  push(s, { id: id(), role: 'user', ts: at(), blocks: [{ type: 'text', text: '帮我看一下工作文件夹里的销售数据，整理一份本周小结，附上截图。' }] });
  push(s, { id: id(), role: 'assistant', ts: at(), apiMessageId: 'msg_a1', blocks: [{ type: 'thinking', text: '用户要本周销售小结。先列出文件夹，找到 CSV，再读取并汇总；最后看一下截图确认数据口径。' }] });
  push(s, { id: id(), role: 'assistant', ts: at(), apiMessageId: 'msg_a1', blocks: [{ type: 'text', text: '好的，我先看看工作文件夹里有哪些文件。' }] });
  push(s, { id: id(), role: 'assistant', ts: at(), apiMessageId: 'msg_a1', blocks: [{ type: 'tool_use', id: 'toolu_s1_1', name: MAC + 'list_directory', input: { path: '.' } }] });
  push(s, { id: id(), role: 'user', ts: at(), blocks: [{ type: 'tool_result', toolUseId: 'toolu_s1_1', isError: false, content: [{ type: 'text', text: '文档/\n图片/\n销售数据.csv\n说明.md\nreport.pdf' }] }] });
  push(s, { id: id(), role: 'assistant', ts: at(), apiMessageId: 'msg_a2', blocks: [{ type: 'tool_use', id: 'toolu_s1_2', name: MAC + 'read_file', input: { path: '销售数据.csv' } }] });
  push(s, { id: id(), role: 'user', ts: at(), blocks: [{ type: 'tool_result', toolUseId: 'toolu_s1_2', isError: false, content: [{ type: 'text', text: csvText() }] }] });
  push(s, { id: id(), role: 'assistant', ts: at(), apiMessageId: 'msg_a3', blocks: [{ type: 'tool_use', id: 'toolu_s1_3', name: MAC + 'run_command', input: { command: "python3 -c \"import csv;rows=list(csv.DictReader(open('销售数据.csv')));print(sum(float(r['金额']) for r in rows))\"", cwd: '.' } }] });
  push(s, { id: id(), role: 'user', ts: at(), blocks: [{ type: 'tool_result', toolUseId: 'toolu_s1_3', isError: false, content: [{ type: 'text', text: '48230.5' }] }] });
  push(s, { id: id(), role: 'assistant', ts: at(), apiMessageId: 'msg_a4', blocks: [{ type: 'tool_use', id: 'toolu_s1_4', name: MAC + 'read_image', input: { path: '图片/截图.png' } }] });
  push(s, { id: id(), role: 'user', ts: at(), blocks: [{ type: 'tool_result', toolUseId: 'toolu_s1_4', isError: false, content: [{ type: 'image', ref: 'demo.chart', mediaType: 'image/png' }] }] });
  push(s, { id: id(), role: 'assistant', ts: at(), apiMessageId: 'msg_a5', blocks: [{ type: 'tool_use', id: 'toolu_s1_5', name: MAC + 'read_file', input: { path: '文档/不存在的文件.md' } }] });
  push(s, { id: id(), role: 'user', ts: at(), blocks: [{ type: 'tool_result', toolUseId: 'toolu_s1_5', isError: true, content: [{ type: 'text', text: 'ENOENT: 找不到文件 文档/不存在的文件.md' }] }] });
  push(s, {
    id: id(),
    role: 'assistant',
    ts: at(),
    apiMessageId: 'msg_a6',
    blocks: [{ type: 'text', text: summaryMarkdown() }],
  });
  push(s, { id: id(), role: 'user', ts: at(), blocks: [{ type: 'text', text: '这张图是上周的海报，顺便看看排版有没有问题' }, { type: 'image', ref: 'demo.poster', mediaType: 'image/jpeg' }] });
  push(s, { id: id(), role: 'assistant', ts: at(), apiMessageId: 'msg_a7', blocks: [{ type: 'text', text: '海报整体层次清楚。两点建议：\n\n1. 标题字号可以再大一档，手机上更醒目；\n2. 底部二维码离边缘太近，建议留出 **至少 24px** 的安全边距。' }] });
  s.updatedAt = iso(Date.now() - 25 * 60e3);
}

function csvText() {
  const rows = ['日期,渠道,订单数,金额'];
  const ch = ['小红书', '抖音', '微信', '官网'];
  for (let d = 13; d <= 19; d++) for (const c of ch) rows.push(`2026-10-${d},${c},${(d * 7 + c.length * 3) % 40},${((d * 131 + c.length * 977) % 3000) + 120.5}`);
  return rows.join('\n');
}

function summaryMarkdown() {
  return [
    '## 本周销售小结（10/13 – 10/19）',
    '',
    '总成交额 **¥48,230.5**，比上周增长约 12%。各渠道如下：',
    '',
    '| 渠道 | 订单数 | 金额 | 占比 |',
    '| --- | ---: | ---: | ---: |',
    '| 小红书 | 128 | ¥17,402 | 36% |',
    '| 抖音 | 96 | ¥13,880 | 29% |',
    '| 微信 | 71 | ¥10,226 | 21% |',
    '| 官网 | 39 | ¥6,722 | 14% |',
    '',
    '计算用的命令（可以直接在终端里重跑）：',
    '',
    '```bash',
    "python3 -c \"import csv;rows=list(csv.DictReader(open('销售数据.csv')));print(sum(float(r['金额']) for r in rows))\"",
    '```',
    '',
    '> 注意：`文档/不存在的文件.md` 没有找到，所以上周对比用的是 CSV 里的数据。',
    '',
    '详细说明见 [公司官网](https://example.com)。',
  ].join('\n');
}

function seedLong() {
  const s = addSession({ id: '7a1c0d2e-2222-4a5b-9c00-000000000002', title: '官网改版（长对话）', ago: 2 * 3600e3, model: 'sonnet', effort: 'medium' });
  const total = 3000;
  let t = Date.now() - 2 * 3600e3 - total * 20e3;
  const at = () => iso((t += 20e3));
  let n = 0;
  const tools = [
    ['run_command', (k) => ({ command: `npm run build -- --page ${k}` }), (k) => `> build page ${k}\n✓ built in ${(k % 9) + 1}.2s\n` + 'dist/index.html  0.8 kB\n'.repeat(1 + (k % 4))],
    ['read_file', (k) => ({ path: `site/pages/page-${k}.html` }), (k) => `<!doctype html>\n<title>页面 ${k}</title>\n<main>\n  <h1>第 ${k} 页</h1>\n</main>`],
    ['read_image', (k) => ({ path: `site/shots/page-${k}.png` }), null],
    ['list_directory', () => ({ path: 'site/pages' }), (k) => Array.from({ length: 6 }, (_, i) => `page-${k + i}.html`).join('\n')],
    ['write_file', (k) => ({ path: `site/pages/page-${k}.html`, content: '<!doctype html>…' }), () => '已写入 1.2 KB'],
  ];
  let cycle = 0;
  while (n < total) {
    cycle++;
    const k = cycle;
    if (cycle === 250) {
      s.messages.push({ id: `long-${++n}`, role: 'system', ts: at(), blocks: [{ type: 'notice', text: '上下文已压缩（之前的对话由 Claude 自动总结）' }] });
      continue;
    }
    const userBlocks = [{ type: 'text', text: `第 ${k} 步：把第 ${k} 页按新设计改一下，改完截图给我看。` }];
    if (k % 25 === 0) userBlocks.push({ type: 'image', ref: `long.user.${k}`, mediaType: 'image/png' });
    push(s, { id: `long-${++n}`, role: 'user', ts: at(), blocks: userBlocks });
    const api = `msg_long_${k}`;
    push(s, { id: `long-${++n}`, role: 'assistant', ts: at(), apiMessageId: api, blocks: [{ type: 'thinking', text: `第 ${k} 页需要更新标题层级和间距，先读文件，再构建确认。` }] });
    const [name, input, out] = tools[k % tools.length];
    const tid = `toolu_long_${k}`;
    push(s, { id: `long-${++n}`, role: 'assistant', ts: at(), apiMessageId: api, blocks: [{ type: 'tool_use', id: tid, name: MAC + name, input: input(k) }] });
    const isError = k % 17 === 0;
    const content = out ? [{ type: 'text', text: isError ? `命令失败：exit code 1\nError: page-${k} 模板缺少 <main>` : out(k) }] : [{ type: 'image', ref: `long.shot.${k}`, mediaType: 'image/png' }];
    push(s, { id: `long-${++n}`, role: 'user', ts: at(), blocks: [{ type: 'tool_result', toolUseId: tid, isError, content }] });
    push(s, {
      id: `long-${++n}`,
      role: 'assistant',
      ts: at(),
      apiMessageId: api + 'b',
      blocks: [{ type: 'text', text: isError ? `第 ${k} 页构建失败，我会先补上 \`<main>\` 再重试。` : `第 ${k} 页已经改好：标题改为两级，段落间距统一为 \`1.6\`。` }],
    });
  }
  s.messages.length = Math.min(s.messages.length, total);
}

function seedOthers() {
  const s3 = addSession({ id: '7a1c0d2e-3333-4a5b-9c00-000000000003', ago: 26 * 3600e3 });
  let t = Date.now() - 26 * 3600e3 - 60e3;
  push(s3, { id: 's3-1', role: 'user', ts: iso((t += 5e3)), blocks: [{ type: 'text', text: '帮我写一封邮件，通知客户下周三系统维护两小时。' }] });
  push(s3, {
    id: 's3-2',
    role: 'assistant',
    ts: iso((t += 5e3)),
    apiMessageId: 'msg_s3',
    blocks: [{ type: 'text', text: '**主题：系统维护通知（10 月 29 日 周三 22:00–24:00）**\n\n尊敬的客户：\n\n为提升服务稳定性，我们将于 **10 月 29 日（周三）22:00–24:00** 进行系统维护，期间网站和小程序将暂停访问。\n\n给您带来不便，敬请谅解。\n\n此致\n客服团队' }],
  });
  const s4 = addSession({ id: '7a1c0d2e-4444-4a5b-9c00-000000000004', ago: 4 * 86400e3 });
  t = Date.now() - 4 * 86400e3 - 60e3;
  push(s4, { id: 's4-1', role: 'user', ts: iso((t += 5e3)), blocks: [{ type: 'text', text: '把下载文件夹里的视频都压缩一下' }] });
  push(s4, { id: 's4-2', role: 'assistant', ts: iso((t += 5e3)), apiMessageId: 'msg_s4', blocks: [{ type: 'tool_use', id: 'toolu_s4', name: MAC + 'run_command', input: { command: 'for f in ~/Downloads/*.mov; do ffmpeg -i "$f" -vcodec libx264 -crf 28 "${f%.mov}.mp4"; done' } }] });
  push(s4, { id: 's4-3', role: 'system', ts: iso((t += 5e3)), blocks: [{ type: 'notice', text: '已中断' }] });
  const s5 = addSession({ id: '7a1c0d2e-5555-4a5b-9c00-000000000005', title: '旧项目（已归档）', ago: 20 * 86400e3, archived: true });
  push(s5, { id: 's5-1', role: 'user', ts: iso(Date.now() - 20 * 86400e3), blocks: [{ type: 'text', text: '旧的问题' }] });
}

seedSmall();
seedLong();
seedOthers();

function summary(s) {
  return {
    id: s.id,
    title: s.title || s.firstPrompt || '新对话',
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    sizeBytes: JSON.stringify(s.messages).length,
    archived: !!s.archived,
    running: runs.has(s.id),
    model: s.model,
    effort: s.effort,
  };
}

// ------------------------------------------------------------------ files

const FILES = {
  '.': [
    { name: '文档', kind: 'directory', size: 0 },
    { name: '图片', kind: 'directory', size: 0 },
    { name: '销售数据.csv', kind: 'file', size: 1180 },
    { name: '说明.md', kind: 'file', size: 420 },
    { name: 'report.pdf', kind: 'file', size: 284000 },
  ],
  文档: [
    { name: '周报.md', kind: 'file', size: 640 },
    { name: '会议纪要.txt', kind: 'file', size: 300 },
  ],
  图片: [
    { name: '截图.png', kind: 'file', size: 52000 },
    { name: '海报.jpg', kind: 'file', size: 98000 },
  ],
};

function fileContent(p) {
  const name = path.posix.basename(p);
  if (name.endsWith('.csv')) return { type: 'text/csv; charset=utf-8', data: Buffer.from(csvText()) };
  if (name.endsWith('.md')) return { type: 'text/markdown; charset=utf-8', data: Buffer.from(`# ${name}\n\n这是 mock 文件内容。\n\n- 第一条\n- 第二条\n`) };
  if (name.endsWith('.txt')) return { type: 'text/plain; charset=utf-8', data: Buffer.from('会议纪要\n1. 官网改版周五上线\n2. 投放预算下周再定\n') };
  if (/\.(png|jpe?g)$/.test(name)) return { type: 'image/svg+xml', data: Buffer.from(svgImage(name, 800, 600)) };
  if (name.endsWith('.pdf')) return { type: 'application/pdf', data: Buffer.from('%PDF-1.4\n% mock\n') };
  return null;
}

// ------------------------------------------------------------------ images

function svgImage(label, w = 640, h = 420) {
  const hue = parseInt(createHash('md5').update(label).digest('hex').slice(0, 2), 16) * 1.4;
  const esc = String(label).replace(/[<&>]/g, '');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue},55%,62%)"/><stop offset="1" stop-color="hsl(${(hue + 40) % 360},55%,42%)"/></linearGradient></defs>
<rect width="100%" height="100%" fill="url(#g)"/>
<g fill="rgba(255,255,255,.85)"><rect x="40" y="${h - 150}" width="60" height="110" rx="6"/><rect x="120" y="${h - 220}" width="60" height="180" rx="6"/><rect x="200" y="${h - 120}" width="60" height="80" rx="6"/><rect x="280" y="${h - 260}" width="60" height="220" rx="6"/></g>
<text x="40" y="70" font-family="-apple-system,PingFang SC,sans-serif" font-size="34" fill="#fff">${esc}</text></svg>`;
}

// ------------------------------------------------------------------ websocket plumbing

function sendTo(client, frame) {
  if (flags.silent) return;
  if (client.ws.readyState === client.ws.OPEN) client.ws.send(JSON.stringify(frame));
}

function broadcast(frame) {
  for (const c of clients) sendTo(c, frame);
}

function runStates() {
  return [...runs.values()].map((r) => ({ sessionId: r.sessionId, runId: r.runId, state: r.state, startedAt: r.startedAt, lastSeq: r.seq }));
}

function broadcastRuns() {
  broadcast({ type: 'runs', runs: runStates() });
}

function emit(run, event, persist = true) {
  const seq = persist ? ++run.seq : null;
  if (persist) run.events.push({ seq, event });
  for (const c of clients) if (c.subs.has(run.sessionId)) sendTo(c, { type: 'run_event', sessionId: run.sessionId, runId: run.runId, seq, event });
}

function replay(client, sub) {
  const sid = sub.sessionId;
  let run = runs.get(sid);
  if (!run) {
    const f = finishedRuns.get(sid);
    if (f && Date.now() - f.finishedAt < 10 * 60e3) run = f;
  }
  if (!run) return;
  const after = sub.runId === run.runId && typeof sub.afterSeq === 'number' ? sub.afterSeq : 0;
  for (const e of run.events) if (e.seq > after) sendTo(client, { type: 'run_event', sessionId: sid, runId: run.runId, seq: e.seq, event: e.event });
}

// ------------------------------------------------------------------ run simulation

function newRun(s) {
  return {
    sessionId: s.id,
    runId: randomUUID(),
    state: 'starting',
    startedAt: new Date().toISOString(),
    seq: 0,
    events: [],
    stopRequested: false,
    produced: false,
    followUps: [],
  };
}

function uploadBlocks(ids) {
  const blocks = [];
  const info = [];
  for (const id of ids || []) {
    const u = uploads.get(id);
    if (!u) continue;
    info.push({ name: u.upload.name, kind: u.upload.kind });
    if (u.upload.kind === 'image') blocks.push({ type: 'image', ref: `u.${id}`, mediaType: u.upload.mediaType });
  }
  return { blocks, info };
}

function userTextBlocks(text, ids) {
  const { blocks } = uploadBlocks(ids);
  const files = (ids || []).map((id) => uploads.get(id)).filter((u) => u && u.upload.kind === 'file');
  let body = text;
  if (files.length) body += (body ? '\n\n' : '') + '（附件已保存到我的 Mac 工作文件夹，可以用工具读取）\n' + files.map((f) => '- ' + f.upload.macPath).join('\n');
  return [...blocks, ...(body ? [{ type: 'text', text: body }] : [{ type: 'text', text: '请看图片。' }])];
}

function persistMsg(s, run, msg, emitIt = true) {
  push(s, msg);
  if (emitIt) {
    run.produced = true;
    if (run.state === 'starting') {
      run.state = 'running';
      broadcastRuns();
    }
    emit(run, { kind: 'message', message: msg });
  }
  return msg;
}

let idSeq = 0;
const mid = () => `m-${Date.now().toString(36)}-${++idSeq}`;

async function streamText(s, run, apiId, text, stepMs = 45) {
  const chunks = text.match(/[\s\S]{1,6}/g) || [];
  for (const c of chunks) {
    if (run.stopRequested) return false;
    emit(run, { kind: 'delta', apiMessageId: apiId, text: c }, false);
    await sleep(stepMs);
  }
  persistMsg(s, run, { id: mid(), role: 'assistant', ts: new Date().toISOString(), apiMessageId: apiId, blocks: [{ type: 'text', text }] });
  return true;
}

function finish(s, run, outcome, error) {
  if (run.state === 'finished') return;
  run.state = 'finished';
  run.finishedAt = Date.now();
  const event = { kind: 'run_finished', ts: new Date().toISOString(), outcome };
  if (error) {
    event.error = error;
    if (!run.produced && run.firstText) event.retryText = run.firstText;
  }
  if (outcome === 'stopped') push(s, { id: mid(), role: 'system', ts: new Date().toISOString(), blocks: [{ type: 'notice', text: '已中断' }] });
  emit(run, event);
  runs.delete(s.id);
  finishedRuns.set(s.id, run);
  s.updatedAt = new Date().toISOString();
  broadcastRuns();
  broadcast({ type: 'sessions_changed' });
  // Follow-ups that arrived after input closed start a new run (like the real server).
  const next = run.followUps.shift();
  if (next) setTimeout(() => startRun(s, next), 200);
}

async function pause(run, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (run.stopRequested) return false;
    await sleep(Math.min(100, end - Date.now()));
  }
  return !run.stopRequested;
}

function startRun(s, input) {
  const run = newRun(s);
  run.firstText = input.text;
  runs.set(s.id, run);
  const { info } = uploadBlocks(input.uploads);
  emit(run, { kind: 'run_started', ts: run.startedAt, text: input.text, uploads: info });
  broadcastRuns();
  broadcast({ type: 'sessions_changed' });
  simulate(s, run, input).catch((err) => {
    console.error('simulate failed', err);
    finish(s, run, 'error', { code: 'RUN_FAILED', message: String(err?.message || err) });
  });
  return run;
}

async function simulate(s, run, input) {
  const text = input.text || '';
  const slow = text.includes('慢');
  const k = slow ? 4 : 1;
  if (text.includes('失败重发')) {
    if (!(await pause(run, 250))) return finish(s, run, 'stopped');
    emit(run, { kind: 'status', text: '正在连接你的 Mac' });
    await pause(run, 600);
    return finish(s, run, 'error', { code: 'RUNTIME_BUSY', message: '同时运行的任务已满' });
  }
  // The CLI writes the prompt line shortly after start; it is not emitted (the server filters SDK replays).
  const promptTs = new Date().toISOString();
  await pause(run, 300);
  push(s, { id: mid(), role: 'user', ts: promptTs, blocks: userTextBlocks(text, input.uploads) });
  if (run.stopRequested) return finish(s, run, 'stopped');
  emit(run, { kind: 'status', text: '正在连接你的 Mac' });
  if (!(await pause(run, 500 * k))) return finish(s, run, 'stopped');
  const apiA = 'msg_' + randomUUID().slice(0, 8);
  persistMsg(s, run, { id: mid(), role: 'assistant', ts: new Date().toISOString(), apiMessageId: apiA, blocks: [{ type: 'thinking', text: `用户说：「${text.slice(0, 60)}」。先看一下工作文件夹，再决定怎么做。` }] });
  if (!(await streamText(s, run, apiA, '好的，我先看看你的工作文件夹里有什么。'))) return finish(s, run, 'stopped');
  const t1 = 'toolu_' + randomUUID().slice(0, 8);
  persistMsg(s, run, { id: mid(), role: 'assistant', ts: new Date().toISOString(), apiMessageId: apiA, blocks: [{ type: 'tool_use', id: t1, name: MAC + 'list_directory', input: { path: '.' } }] });
  if (!(await pause(run, 1200 * k))) return finish(s, run, 'stopped');
  persistMsg(s, run, { id: mid(), role: 'user', ts: new Date().toISOString(), blocks: [{ type: 'tool_result', toolUseId: t1, isError: false, content: [{ type: 'text', text: FILES['.'].map((e) => e.name + (e.kind === 'directory' ? '/' : '')).join('\n') }] }] });

  const apiB = 'msg_' + randomUUID().slice(0, 8);
  const t2 = 'toolu_' + randomUUID().slice(0, 8);
  persistMsg(s, run, { id: mid(), role: 'assistant', ts: new Date().toISOString(), apiMessageId: apiB, blocks: [{ type: 'tool_use', id: t2, name: MAC + 'run_command', input: { command: 'wc -l 销售数据.csv && head -3 销售数据.csv' } }] });
  if (!(await pause(run, 1500 * k))) return finish(s, run, 'stopped');
  persistMsg(s, run, { id: mid(), role: 'user', ts: new Date().toISOString(), blocks: [{ type: 'tool_result', toolUseId: t2, isError: false, content: [{ type: 'text', text: '29 销售数据.csv\n' + csvText().split('\n').slice(0, 3).join('\n') }] }] });

  if (text.includes('中断')) return finish(s, run, 'interrupted', { code: 'SERVER_RESTARTED', message: '服务重启' });
  if (text.includes('出错')) return finish(s, run, 'error', { code: 'RUN_FAILED', message: '模型返回了错误（mock）' });

  if (slow) {
    for (let i = 0; i < 6; i++) {
      const ti = 'toolu_' + randomUUID().slice(0, 8);
      persistMsg(s, run, { id: mid(), role: 'assistant', ts: new Date().toISOString(), apiMessageId: apiB, blocks: [{ type: 'tool_use', id: ti, name: MAC + 'run_command', input: { command: `sleep 5 && echo 第 ${i + 1} 批完成` } }] });
      if (!(await pause(run, 5000))) return finish(s, run, 'stopped');
      persistMsg(s, run, { id: mid(), role: 'user', ts: new Date().toISOString(), blocks: [{ type: 'tool_result', toolUseId: ti, isError: false, content: [{ type: 'text', text: `第 ${i + 1} 批完成` }] }] });
    }
  }

  // Queued follow-ups that entered while we worked get an answer too.
  const answered = run.answered || 0;
  const extra = (run.inputs || []).slice(answered);
  run.answered = (run.inputs || []).length;
  const apiC = 'msg_' + randomUUID().slice(0, 8);
  const followNote = extra.length ? `\n\n另外你补充的「${extra.map((x) => x.slice(0, 20)).join('」「')}」我也看到了，已经一并考虑。` : '';
  const final = `看完了，文件夹里有 **${FILES['.'].length}** 个条目。\n\n| 文件 | 类型 |\n| --- | --- |\n${FILES['.'].map((e) => `| ${e.name} | ${e.kind === 'directory' ? '文件夹' : '文件'} |`).join('\n')}\n\n要我接着把 \`销售数据.csv\` 汇总成周报吗？${followNote}`;
  if (!(await streamText(s, run, apiC, final, 30))) return finish(s, run, 'stopped');
  finish(s, run, 'completed');
}

function handleSend(client, f) {
  const reply = (ack) => sendTo(client, { type: 'send_ack', clientSendId: f.clientSendId, ...ack });
  if (typeof f.clientSendId !== 'string' || !f.clientSendId) return reply({ ok: false, code: 'INVALID_REQUEST', message: '请求格式不对' });
  const prev = sends.get(f.clientSendId);
  if (prev) return reply(prev);
  const text = typeof f.text === 'string' ? f.text : '';
  const ids = Array.isArray(f.uploads) ? f.uploads.filter((x) => typeof x === 'string') : [];
  if (!text.trim() && !ids.length) return reply({ ok: false, code: 'INVALID_REQUEST', message: '消息是空的' });
  if (!flags.macOnline) {
    return reply({ ok: false, code: 'DEVICE_OFFLINE', message: '你的 Mac 离线了' });
  }
  let s;
  if (f.sessionId == null) {
    s = addSession({ id: randomUUID(), ago: 0 });
    s.firstPrompt = text.trim().replace(/\s+/g, ' ').slice(0, 80) || null;
  } else {
    s = sessions.get(f.sessionId);
    if (!s) return reply({ ok: false, code: 'INVALID_REQUEST', message: '对话不存在。' });
  }
  if (typeof f.model === 'string') s.model = f.model;
  if (typeof f.effort === 'string') s.effort = f.effort;
  s.updatedAt = new Date().toISOString();
  client.subs.add(s.id);
  const cur = runs.get(s.id);
  let ack;
  if (cur && cur.state !== 'finished') {
    if (cur.state !== 'stopping') {
      // Enters the running process: user_input now (like the real server), answered at the end.
      const { info } = uploadBlocks(ids);
      emit(cur, { kind: 'user_input', ts: new Date().toISOString(), text, uploads: info });
      push(s, { id: mid(), role: 'user', ts: new Date().toISOString(), blocks: userTextBlocks(text, ids) });
      cur.inputs = [...(cur.inputs || []), text];
    } else cur.followUps.push({ text, uploads: ids });
    ack = { ok: true, sessionId: s.id, runId: cur.runId, queued: true };
  } else {
    const run = startRun(s, { text, uploads: ids });
    ack = { ok: true, sessionId: s.id, runId: run.runId, queued: false };
  }
  sends.set(f.clientSendId, ack);
  reply(ack);
}

// ------------------------------------------------------------------ http

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
};

function json(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
  res.end(data);
}

function fail(res, status, code, message) {
  json(res, status, { error: { code, message } });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(Object.assign(new Error('bad json'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  let file = path.join(DIST, decodeURIComponent(pathname));
  if (!file.startsWith(DIST)) return fail(res, 403, 'FORBIDDEN', '禁止访问');
  let isIndex = false;
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    if (pathname.startsWith('/assets/')) return fail(res, 404, 'NOT_FOUND', '文件不存在');
    file = path.join(DIST, 'index.html');
    isIndex = true;
  }
  if (!fs.existsSync(file)) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('dist/ 不存在：先运行 npm run build');
  }
  const ext = path.extname(file);
  const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
  headers['Cache-Control'] = isIndex || ext === '.html' ? 'no-store' : pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

async function api(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean).slice(2);
  const m = req.method;
  if (flags.expired) return fail(res, 401, 'UNAUTHENTICATED', '登录已过期');
  if (m === 'GET' && parts[0] === 'bootstrap') {
    return json(res, 200, {
      protocol: 1,
      workspaceId: 'mock',
      portalUrl: 'https://portal.example.com/',
      models: [
        { value: 'opus', displayName: 'Opus', description: '能力最强，适合复杂任务', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
        { value: 'sonnet', displayName: 'Sonnet', description: '速度和能力均衡', efforts: ['low', 'medium', 'high'] },
        { value: 'haiku', displayName: 'Haiku', description: '最快', efforts: [] },
      ],
      defaults: { model: 'opus', effort: 'high' },
      limits: { maxUploadBytes: MAX_UPLOAD, maxImageEdge: 1568 },
    });
  }
  if (m === 'GET' && parts[0] === 'status') {
    return json(res, 200, { mac: flags.macOnline ? { online: true, label: 'MacBook Pro' } : { online: false }, checkedAt: new Date().toISOString() });
  }
  if (parts[0] === 'sessions' && parts.length === 1 && m === 'GET') {
    const all = url.searchParams.get('archived') === '1';
    const list = [...sessions.values()].filter((s) => all || !s.archived).map(summary).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return json(res, 200, { sessions: list });
  }
  if (parts[0] === 'sessions' && parts.length === 2 && m === 'PATCH') {
    const s = sessions.get(parts[1]);
    if (!s) return fail(res, 404, 'NOT_FOUND', '对话不存在');
    const body = await readBody(req, 64 * 1024);
    if (typeof body.title === 'string') s.title = body.title.trim().slice(0, 200) || null;
    if (typeof body.archived === 'boolean') s.archived = body.archived;
    broadcast({ type: 'sessions_changed' });
    return json(res, 200, { session: summary(s) });
  }
  if (parts[0] === 'sessions' && parts.length === 3 && parts[2] === 'messages' && m === 'GET') {
    const s = sessions.get(parts[1]);
    await sleep(flags.latency);
    // Like the real server: no transcript file yet (brand-new chat) or unknown id → 404.
    if (!s || s.messages.length === 0) return fail(res, 404, 'NOT_FOUND', '对话不存在');
    const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 60));
    const beforeRaw = url.searchParams.get('before');
    const end = beforeRaw != null && beforeRaw !== '' ? Math.max(0, Math.min(s.messages.length, Number(beforeRaw) || 0)) : s.messages.length;
    const start = Math.max(0, end - limit);
    let items = s.messages.slice(start, end);
    const run = runs.get(s.id);
    if (run && (beforeRaw == null || beforeRaw === '')) items = items.filter((x) => x.ts < run.startedAt);
    return json(res, 200, { items, before: start > 0 ? String(start) : null });
  }
  if (parts[0] === 'images' && parts.length === 2 && m === 'GET') {
    const ref = decodeURIComponent(parts[1]);
    if (ref.startsWith('u.')) {
      const u = uploads.get(ref.slice(2));
      if (u) {
        res.writeHead(200, { 'Content-Type': u.upload.mediaType, 'Content-Length': u.data.length, 'Cache-Control': 'private, max-age=604800, immutable' });
        return res.end(u.data);
      }
      return fail(res, 404, 'NOT_FOUND', '图片不存在');
    }
    const data = Buffer.from(svgImage(ref));
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Content-Length': data.length, 'Cache-Control': 'private, max-age=604800, immutable' });
    return res.end(data);
  }
  if (parts[0] === 'uploads' && parts.length === 1 && m === 'POST') {
    const body = await readBody(req, Math.ceil(MAX_UPLOAD * 1.4) + 4096);
    if (typeof body.dataBase64 !== 'string' || typeof body.name !== 'string') return fail(res, 400, 'INVALID_REQUEST', '请求格式不对');
    const data = Buffer.from(body.dataBase64, 'base64');
    if (data.length > MAX_UPLOAD) return fail(res, 413, 'UPLOAD_TOO_LARGE', '文件太大');
    await sleep(flags.latency * 2);
    const id = randomUUID();
    const kind = String(body.mediaType || '').startsWith('image/') ? 'image' : 'file';
    const upload = { id, kind, name: body.name, size: data.length, mediaType: body.mediaType || 'application/octet-stream' };
    if (kind === 'file') upload.macPath = `~/工作文件夹/上传/${body.name}`;
    uploads.set(id, { upload, data });
    return json(res, 200, { upload });
  }
  if (parts[0] === 'files' && parts.length === 1 && m === 'GET') {
    if (!flags.macOnline) return fail(res, 503, 'DEVICE_OFFLINE', '你的 Mac 离线了。请确认 Mac 开机联网、连接器在运行，再发一次。');
    const p = (url.searchParams.get('path') || '.').replace(/^\.\/?/, '') || '.';
    const entries = FILES[p];
    if (!entries) return fail(res, 404, 'NOT_FOUND', '文件夹不存在');
    return json(res, 200, { path: p, parent: p === '.' ? null : '.', entries });
  }
  if (parts[0] === 'files' && parts[1] === 'content' && m === 'GET') {
    const p = url.searchParams.get('path') || '';
    const c = fileContent(p);
    if (!c) return fail(res, 404, 'NOT_FOUND', '文件不存在');
    const headers = { 'Content-Type': c.type, 'Content-Length': c.data.length, 'Cache-Control': 'no-store' };
    if (url.searchParams.get('download') === '1') headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(path.posix.basename(p))}`;
    res.writeHead(200, headers);
    return res.end(c.data);
  }
  return fail(res, 404, 'NOT_FOUND', '接口不存在');
}

function control(res, url) {
  const on = url.searchParams.get('on') === '1';
  switch (url.pathname) {
    case '/__mock/mac':
      flags.macOnline = url.searchParams.get('online') !== '0';
      break;
    case '/__mock/expire':
      flags.expired = on;
      if (on) for (const c of clients) c.ws.close(4401, 'expired');
      break;
    case '/__mock/silent':
      flags.silent = on;
      break;
    case '/__mock/drop':
      for (const c of clients) c.ws.terminate();
      break;
    case '/__mock/bye': {
      for (const [sid, run] of runs) {
        const s = sessions.get(sid);
        if (s) finish(s, run, 'interrupted', { code: 'SERVER_RESTARTED', message: '服务重启' });
      }
      broadcast({ type: 'bye', reason: 'restarting' });
      flags.refuseWsUntil = Date.now() + 4000;
      setTimeout(() => {
        for (const c of clients) c.ws.close(1012, 'restarting');
      }, 50);
      break;
    }
    case '/__mock/state':
      break;
    default:
      return fail(res, 404, 'NOT_FOUND', 'unknown control');
  }
  json(res, 200, { ...flags, clients: clients.size, runs: runStates() });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://mock');
  try {
    if (url.pathname.startsWith('/__mock/')) return control(res, url);
    if (url.pathname.startsWith('/api/v2/')) return await api(req, res, url);
    if (url.pathname.startsWith('/api/')) return fail(res, 401, 'UPGRADED', '工作台已升级，请刷新页面');
    if (!['GET', 'HEAD'].includes(req.method)) return fail(res, 405, 'METHOD_NOT_ALLOWED', '不支持的请求');
    return serveStatic(req, res, url.pathname);
  } catch (err) {
    if (!res.headersSent) fail(res, err.status || 500, err.status === 413 ? 'UPLOAD_TOO_LARGE' : 'SERVER_ERROR', err.message || '出错了');
    else res.destroy();
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://mock');
  if (url.pathname !== '/ws' || url.searchParams.get('v') !== '2') {
    socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n');
    return;
  }
  if (flags.expired) {
    socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    return;
  }
  if (Date.now() < flags.refuseWsUntil) {
    socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    const client = { ws, subs: new Set() };
    clients.add(client);
    ws.on('message', (raw) => {
      if (flags.silent) return;
      let f;
      try {
        f = JSON.parse(raw.toString());
      } catch {
        return sendTo(client, { type: 'error', code: 'INVALID_REQUEST', message: '消息格式不对' });
      }
      switch (f.type) {
        case 'ping':
          return sendTo(client, { type: 'pong', t: f.t });
        case 'hello': {
          const subs = Array.isArray(f.subscriptions) ? f.subscriptions : [];
          client.subs = new Set(subs.map((x) => x.sessionId));
          sendTo(client, { type: 'welcome', protocol: 1, serverStartedAt, runs: runStates() });
          for (const sub of subs) replay(client, sub);
          return;
        }
        case 'subscribe':
          client.subs.add(f.sessionId);
          return replay(client, f);
        case 'unsubscribe':
          client.subs.delete(f.sessionId);
          return;
        case 'send':
          return handleSend(client, f);
        case 'stop': {
          const run = runs.get(f.sessionId);
          if (run) {
            run.stopRequested = true;
            run.state = 'stopping';
            broadcastRuns();
          }
          return;
        }
        default:
          return;
      }
    });
    ws.on('close', () => clients.delete(client));
    ws.on('error', () => {});
  });
});

server.listen(PORT, HOST, () => {
  console.log(`workspace v2 mock on http://${HOST}:${PORT}  (dist: ${DIST}${fs.existsSync(DIST) ? '' : ' — missing, run npm run build'})`);
  console.log(`Mac ${flags.macOnline ? 'online' : 'OFFLINE'}; controls: /__mock/state | mac?online=0 | bye | drop | silent?on=1 | expire?on=1`);
});
