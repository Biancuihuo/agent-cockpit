import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { History, normalizeEntry } from '../server/history.mjs';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'v2-history-')); }

function line(obj) { return JSON.stringify({ isSidechain: false, timestamp: new Date().toISOString(), uuid: randomUUID(), ...obj }) + '\n'; }

function writeTranscript(file, { turns = 20, imageBytes = 0, sessionId }) {
  const fd = fs.openSync(file, 'w');
  const bigImage = imageBytes ? Buffer.alloc(imageBytes, 7).toString('base64') : null;
  fs.writeSync(fd, line({ type: 'queue-operation', operation: 'enqueue', sessionId }));
  for (let i = 0; i < turns; i++) {
    fs.writeSync(fd, line({ type: 'user', sessionId, message: { role: 'user', content: i === 0 ? '第一个问题：帮我整理视频' : `问题 ${i}` } }));
    fs.writeSync(fd, line({ type: 'assistant', sessionId, message: { id: 'msg' + i, role: 'assistant', content: [{ type: 'thinking', thinking: '想一想' }] } }));
    fs.writeSync(fd, line({ type: 'assistant', sessionId, message: { id: 'msg' + i, role: 'assistant', content: [{ type: 'tool_use', id: 'tool' + i, name: 'mcp__employee_mac__read_image', input: { path: 'a.png' } }] } }));
    const result = [{ type: 'text', text: 'ok' }];
    if (bigImage) result.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: bigImage } });
    fs.writeSync(fd, line({ type: 'user', sessionId, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool' + i, content: result }] } }));
    fs.writeSync(fd, line({ type: 'assistant', sessionId, message: { id: 'msg' + i, role: 'assistant', content: [{ type: 'text', text: `回答 ${i}` }] } }));
    fs.writeSync(fd, line({ type: 'mode', mode: 'default', sessionId }));
  }
  fs.closeSync(fd);
}

test('pages newest first, cursor walks back to the start, no base64 in output', async () => {
  const dir = tmp();
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(projects);
  const id = randomUUID();
  writeTranscript(path.join(projects, id + '.jsonl'), { turns: 30, imageBytes: 4096, sessionId: id });
  const history = new History({ projectsDir: projects, stateDir: path.join(dir, 'state') });
  const newest = await history.page(id, { limit: 10 });
  assert.equal(newest.items.length, 10);
  assert.equal(newest.items.at(-1).blocks[0].text, '回答 29');
  assert.ok(!JSON.stringify(newest).includes(Buffer.alloc(100, 7).toString('base64').slice(0, 40)));
  let cursor = newest.before;
  let count = newest.items.length;
  while (cursor) {
    const page = await history.page(id, { limit: 50, before: cursor });
    count += page.items.length;
    cursor = page.before;
  }
  assert.equal(count, 30 * 5);
  assert.equal(await history.firstPrompt(id), '第一个问题：帮我整理视频');
  const result = newest.items.find(item => item.blocks.some(b => b.type === 'tool_result'));
  const imageRef = result.blocks[0].content.find(c => c.type === 'image').ref;
  const [, sid, offset, blockPath] = imageRef.match(/^t\.([0-9a-f-]{36})\.(\d+)\.(.+)$/);
  const image = await history.image(sid, Number(offset), blockPath);
  assert.equal(image.data.length, 4096);
  assert.equal(image.mediaType, 'image/png');
});

test('appended lines are indexed incrementally; persisted index is reused', async () => {
  const dir = tmp();
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(projects);
  const id = randomUUID();
  const file = path.join(projects, id + '.jsonl');
  writeTranscript(file, { turns: 2, sessionId: id });
  const history = new History({ projectsDir: projects, stateDir: path.join(dir, 'state') });
  assert.equal((await history.page(id, {})).items.length, 10);
  fs.appendFileSync(file, line({ type: 'user', sessionId: id, message: { role: 'user', content: '新的' } }));
  fs.appendFileSync(file, '{"type":"assistant","partial');   // half-written line is ignored
  const page = await history.page(id, {});
  assert.equal(page.items.at(-1).blocks[0].text, '新的');
  const again = new History({ projectsDir: projects, stateDir: path.join(dir, 'state') });
  assert.equal((await again.page(id, {})).items.length, 11);
});

test('oversized lines become a notice instead of being loaded', async () => {
  const dir = tmp();
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(projects);
  const id = randomUUID();
  const file = path.join(projects, id + '.jsonl');
  fs.writeFileSync(file, line({ type: 'user', sessionId: id, message: { role: 'user', content: '前' } }));
  fs.appendFileSync(file, line({ type: 'user', sessionId: id, message: { role: 'user', content: [{ type: 'text', text: 'x'.repeat(25 * 1024 * 1024) }] } }));
  fs.appendFileSync(file, line({ type: 'user', sessionId: id, message: { role: 'user', content: '后' } }));
  const history = new History({ projectsDir: projects, stateDir: path.join(dir, 'state') });
  const page = await history.page(id, {});
  assert.deepEqual(page.items.map(item => item.blocks[0].text), ['前', page.items[1].blocks[0].text, '后']);
  assert.match(page.items[1].blocks[0].text, /太大/);
});

test('a 300 MB transcript pages within a 160 MB heap', { timeout: 120000 }, () => {
  const dir = tmp();
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(projects);
  const id = randomUUID();
  writeTranscript(path.join(projects, id + '.jsonl'), { turns: 270, imageBytes: 820 * 1024, sessionId: id });
  const size = fs.statSync(path.join(projects, id + '.jsonl')).size;
  assert.ok(size > 280 * 1024 * 1024, 'fixture is large: ' + size);
  const script = `
    import { History } from ${JSON.stringify(new URL('../server/history.mjs', import.meta.url).href)};
    const h = new History({ projectsDir: ${JSON.stringify(projects)}, stateDir: ${JSON.stringify(path.join(dir, 'state'))} });
    const t0 = Date.now();
    const first = await h.page(${JSON.stringify(id)}, { limit: 60 });
    const t1 = Date.now();
    const second = await h.page(${JSON.stringify(id)}, { limit: 60 });
    const t2 = Date.now();
    console.log(JSON.stringify({ firstMs: t1 - t0, secondMs: t2 - t1, items: first.items.length, rss: process.memoryUsage().rss, heap: process.memoryUsage().heapUsed, bytes: JSON.stringify(second).length }));`;
  const out = execFileSync(process.execPath, ['--max-old-space-size=160', '--input-type=module', '-e', script], { encoding: 'utf8' });
  const result = JSON.parse(out.trim().split('\n').pop());
  console.log('300MB transcript:', result);
  assert.equal(result.items, 60);
  assert.ok(result.secondMs < 2000, 'cached page is fast');
  assert.ok(result.bytes < 200000, 'page payload is small');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('normalize hides meta, reminders and maps interrupts to notices', () => {
  const ref = () => 'r';
  assert.equal(normalizeEntry({ type: 'user', message: { content: '<system-reminder>x</system-reminder>' } }, ref), null);
  assert.deepEqual(normalizeEntry({ type: 'user', uuid: 'u', message: { content: '[Request interrupted by user]' } }, ref).blocks, [{ type: 'notice', text: '已中断' }]);
  const assistant = normalizeEntry({ type: 'assistant', uuid: 'a', message: { id: 'm', content: [{ type: 'tool_use', id: 't', name: 'n', input: { content: 'y'.repeat(30000) } }] } }, ref);
  assert.equal(assistant.blocks[0].inputTruncated, true);
  assert.equal(assistant.apiMessageId, 'm');
});

// 2026-11-15：Claude 干活时发的消息，CLI 不写 user 行，而是写 attachment/queued_command 行；以前历史里看不到。
test('messages typed while Claude was working (queued_command attachments) show as user bubbles; task notifications do not', async () => {
  const dir = tmp();
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(projects);
  const id = randomUUID();
  const file = path.join(projects, id + '.jsonl');
  const queued = randomUUID();
  const withImage = randomUUID();
  fs.writeFileSync(file, [
    line({ type: 'user', sessionId: id, message: { role: 'user', content: '跑一下测试' } }),
    line({ type: 'assistant', sessionId: id, message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }] } }),
    line({ type: 'queue-operation', operation: 'enqueue', sessionId: id }),
    line({ type: 'user', sessionId: id, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }),
    line({ type: 'attachment', uuid: queued, sessionId: id, attachment: { type: 'queued_command', prompt: [{ type: 'text', text: '顺便看看日志' }], commandMode: 'prompt', origin: { kind: 'human' } } }),
    line({ type: 'attachment', sessionId: id, attachment: { type: 'queued_command', prompt: '<task-notification>\n<task-id>a1</task-id>\n</task-notification>' } }),
    line({ type: 'attachment', sessionId: id, attachment: { type: 'queued_command', prompt: '老版本没有 origin 字段', commandMode: 'prompt' } }),
    line({ type: 'attachment', uuid: withImage, sessionId: id, attachment: { type: 'queued_command', prompt: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }, { type: 'text', text: '看这张图' }], origin: { kind: 'human' } } }),
    line({ type: 'attachment', sessionId: id, attachment: { type: 'nested_memory', path: 'x' } }),
    line({ type: 'assistant', sessionId: id, message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: '测试通过，日志也看了' }] } }),
  ].join(''));
  const history = new History({ projectsDir: projects, stateDir: path.join(dir, 'state') });
  const page = await history.page(id, { limit: 50 });
  const users = page.items.filter(item => item.role === 'user' && item.blocks.some(b => b.type === 'text' || b.type === 'image'));
  assert.deepEqual(users.map(u => u.blocks.filter(b => b.type === 'text').map(b => b.text).join('')), ['跑一下测试', '顺便看看日志', '老版本没有 origin 字段', '看这张图']);
  assert.equal(users[1].id, queued);
  const img = users[3].blocks.find(b => b.type === 'image');
  assert.ok(img.ref);
  const [, , offset, blockPath] = img.ref.split('.');
  const image = await history.image(id, Number(offset), blockPath);
  assert.equal(image.mediaType, 'image/png');
  assert.ok(!JSON.stringify(page).includes('task-notification'));
});

test('an index written before queued_command lines were shown is rebuilt', async () => {
  const dir = tmp();
  const projects = path.join(dir, 'projects');
  const state = path.join(dir, 'state');
  fs.mkdirSync(projects);
  const id = randomUUID();
  const file = path.join(projects, id + '.jsonl');
  fs.writeFileSync(file, line({ type: 'user', sessionId: id, message: { role: 'user', content: '你好' } })
    + line({ type: 'attachment', sessionId: id, attachment: { type: 'queued_command', prompt: '补一句', origin: { kind: 'human' } } }));
  const info = fs.statSync(file);
  fs.mkdirSync(path.join(state, 'index'), { recursive: true });
  // What version 2 stored: only the user line.
  fs.writeFileSync(path.join(state, 'index', id + '.json'), JSON.stringify({ version: 2, ino: info.ino, scannedTo: info.size, entries: [[0, fs.readFileSync(file, 'utf8').indexOf('\n'), 0]], firstPrompt: '你好' }));
  const history = new History({ projectsDir: projects, stateDir: state });
  const page = await history.page(id, { limit: 50 });
  assert.deepEqual(page.items.map(item => item.blocks[0].text), ['你好', '补一句']);
});
