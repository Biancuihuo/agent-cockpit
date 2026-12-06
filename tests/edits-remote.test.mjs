// 2026-11-15：阅读页双击编辑同步给员工。员工的文件在他们自己的 Mac 上，经北京的连接器读写；
// 连接器的 write_file 自带原子替换和按 SHA-256 比对（expected_sha256）。这里的假桥照连接器的行为和报错原文
// （经远端桥接返回 503 OPERATION_FAILED）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { RemoteDocEditor, docId, KEEP_VERSIONS } from '../server/edits.mjs';
import { fail, relativePath } from '../server/bridge.mjs';
import { createApp } from '../server/main.mjs';
import { fakeEngine } from '../server/engines.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');
const ROOT = '/Users/xuxiang/工作';
const opFailed = message => fail(503, 'OPERATION_FAILED', message);

class ConnectorBridge {
  constructor() { this.files = new Map(); this.links = new Set(); this.online = true; this.calls = []; this.beforeWrite = null; this.failVersions = false; }
  async workFolder() { return ROOT; }
  async locate(file) {
    if (!this.online) throw fail(503, 'DEVICE_OFFLINE', '你的 Mac 离线了');
    const rel = relativePath(file, ROOT, '/nonexistent');
    return { rel, abs: path.posix.join(ROOT, rel) };
  }
  async status() { return { online: this.online }; }
  async read(rel) {
    this.calls.push(['read', rel]);
    if (!this.online) throw fail(503, 'DEVICE_OFFLINE', '你的 Mac 离线了');
    const data = this.files.get(rel);
    if (!data) throw opFailed(`open ${rel}: no such file or directory`);
    return { path: rel, data };
  }
  async writeChecked(rel, data, { expected, createParent } = {}) {
    this.calls.push(['write', rel, expected || null, !!createParent]);
    if (this.beforeWrite) { const hook = this.beforeWrite; this.beforeWrite = null; hook(rel); }
    if (this.failVersions && rel.startsWith('.cc-notes/')) throw opFailed('mkdir .cc-notes: permission denied');
    if (this.links.has(rel)) throw opFailed('writing through a symbolic link is not supported');
    const old = this.files.get(rel);
    if (old && expected && sha(old) !== expected) throw opFailed('file changed; provide the matching expected_sha256');
    if (!old && expected) throw opFailed('expected file no longer exists');
    this.files.set(rel, Buffer.from(data));
    return { path: rel, size: data.length, sha256: sha(data) };
  }
  async listNames(rel) {
    const prefix = rel.replace(/\/$/, '') + '/';
    return [...this.files.keys()].filter(name => name.startsWith(prefix)).map(name => name.slice(prefix.length)).filter(name => !name.includes('/'));
  }
  async remove(rel) { this.calls.push(['remove', rel]); this.files.delete(rel); return { path: rel }; }
}

const versions = bridge => [...bridge.files.keys()].filter(name => name.startsWith('.cc-notes/versions/'));

test('saves through the connector: old version kept first, then a checked atomic replace; same answer as the owner editor', async () => {
  const bridge = new ConnectorBridge();
  bridge.files.set('笔记/a.md', Buffer.from('# 标题\n\n旧的一段\n'));
  const editor = new RemoteDocEditor({ bridge });
  const result = await editor.save({ path: '笔记/a.md', text: '# 标题\n\n新的一段\n', baseSha256: sha(Buffer.from('# 标题\n\n旧的一段\n')) });
  assert.deepEqual(result, { path: '笔记/a.md', sha256: sha(Buffer.from('# 标题\n\n新的一段\n')), size: Buffer.byteLength('# 标题\n\n新的一段\n') });
  assert.equal(bridge.files.get('笔记/a.md').toString(), '# 标题\n\n新的一段\n');
  const kept = versions(bridge);
  assert.equal(kept.length, 1);
  assert.ok(kept[0].startsWith('.cc-notes/versions/' + docId(path.posix.join(ROOT, '笔记/a.md')) + '__'));
  assert.equal(bridge.files.get(kept[0]).toString(), '# 标题\n\n旧的一段\n');
  const writes = bridge.calls.filter(c => c[0] === 'write');
  assert.deepEqual(writes.map(c => [c[1].split('/')[0], c[2] ? 'checked' : 'plain', c[3]]), [['.cc-notes', 'plain', true], ['笔记', 'checked', false]]);
  // An absolute path inside the employee's work folder works the same.
  const again = await editor.save({ path: ROOT + '/笔记/a.md', text: '# 标题\n', baseSha256: result.sha256 });
  assert.equal(again.path, '笔记/a.md');
  assert.equal(bridge.files.get('笔记/a.md').toString(), '# 标题\n');
});

test('changed elsewhere: refused with 409 before or even right after the read, and nothing is overwritten', async () => {
  const bridge = new ConnectorBridge();
  bridge.files.set('a.md', Buffer.from('电脑上的新版\n'));
  const editor = new RemoteDocEditor({ bridge });
  await assert.rejects(editor.save({ path: 'a.md', text: '手机上的改动\n', baseSha256: sha(Buffer.from('打开时的旧版\n')) }), e => e.status === 409 && e.code === 'FILE_CHANGED');
  assert.equal(bridge.files.get('a.md').toString(), '电脑上的新版\n');
  // Race: someone writes between our read and our write; the connector's hash check stops it.
  let armed = false;
  const write = bridge.writeChecked.bind(bridge);
  bridge.writeChecked = async (rel, data, opts) => { if (rel === 'a.md' && !armed) { armed = true; bridge.files.set('a.md', Buffer.from('Claude 刚写进去的\n')); } return write(rel, data, opts); };
  await assert.rejects(editor.save({ path: 'a.md', text: '手机上的改动\n', baseSha256: sha(Buffer.from('电脑上的新版\n')) }), e => e.status === 409 && e.code === 'FILE_CHANGED');
  assert.equal(bridge.files.get('a.md').toString(), 'Claude 刚写进去的\n');
});

test('what cannot be edited: gone, links, other files, notes, outside the folder, Mac offline, backup failing', async () => {
  const bridge = new ConnectorBridge();
  const editor = new RemoteDocEditor({ bridge });
  const any = sha(Buffer.from('x'));
  await assert.rejects(editor.save({ path: '不在了.md', text: 'x', baseSha256: any }), e => e.status === 404 && e.code === 'FILE_GONE');
  bridge.files.set('link.md', Buffer.from('x'));
  bridge.links.add('link.md');
  await assert.rejects(editor.save({ path: 'link.md', text: 'y', baseSha256: any }), e => e.status === 403 && e.code === 'READ_ONLY');
  assert.equal(bridge.files.get('link.md').toString(), 'x');
  await assert.rejects(editor.save({ path: 'a.txt', text: 'y', baseSha256: any }), e => e.code === 'NOT_MARKDOWN');
  await assert.rejects(editor.save({ path: '.cc-notes/versions/x.md', text: 'y', baseSha256: any }), e => e.code === 'READ_ONLY');
  await assert.rejects(editor.save({ path: '/Users/someone/else.md', text: 'y', baseSha256: any }), e => e.code === 'READ_ONLY');
  await assert.rejects(editor.save({ path: 'a.md', text: 'y', baseSha256: 'nope' }), e => e.code === 'INVALID_REQUEST');
  bridge.files.set('b.md', Buffer.from('原文\n'));
  bridge.failVersions = true;
  await assert.rejects(editor.save({ path: 'b.md', text: '改了\n', baseSha256: sha(Buffer.from('原文\n')) }), e => e.code === 'BACKUP_FAILED');
  assert.equal(bridge.files.get('b.md').toString(), '原文\n', 'nothing written without the old copy');
  bridge.failVersions = false;
  bridge.online = false;
  await assert.rejects(editor.save({ path: 'b.md', text: '改了\n', baseSha256: sha(Buffer.from('原文\n')) }), e => e.status === 503 && e.code === 'DEVICE_OFFLINE');
});

test('keeps the newest 30 old versions per file', async () => {
  const bridge = new ConnectorBridge();
  let text = 'v0\n';
  bridge.files.set('n.md', Buffer.from(text));
  const editor = new RemoteDocEditor({ bridge });
  for (let i = 1; i <= KEEP_VERSIONS + 3; i++) {
    const next = `v${i}\n`;
    await editor.save({ path: 'n.md', text: next, baseSha256: sha(Buffer.from(text)) });
    text = next;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  await new Promise(resolve => setTimeout(resolve, 20));
  const kept = versions(bridge).sort();
  assert.equal(kept.length, KEEP_VERSIONS);
  assert.equal(bridge.files.get(kept.at(-1)).toString(), `v${KEEP_VERSIONS + 2}\n`);
});

test('employee workspace: bootstrap turns editing on with the Mac work folder, notes stay off; the save route works', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-edit-remote-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, 'workspace'), { recursive: true });
  const projectsDir = path.join(home, '.claude', 'projects', 'p');
  const settings = { workspaceId: 'w', home, cwd: path.join(home, 'workspace'), projectsDir, stateDir: path.join(home, '.workspace-v2'),
    staticDir: path.join(dir, 'dist'), bridgeConfig: null, cliPath: '/bin/false', engine: 'fake', portalUrl: 'https://portal/',
    cloudcliDb: path.join(dir, 'none.db'), modelsFile: path.join(dir, 'none.json') };
  fs.mkdirSync(settings.staticDir);
  fs.writeFileSync(path.join(settings.staticDir, 'index.html'), '<!doctype html>');
  const bridge = new ConnectorBridge();
  bridge.files.set('周报.md', Buffer.from('# 周报\n'));
  const app = await createApp(settings, { bridge, engine: fakeEngine({ projectsDir }) });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await app.runs.shutdown(); app.live.close(); clearTimeout(app.runs.pruneTimer); await new Promise(resolve => { app.server.closeAllConnections?.(); app.server.close(resolve); }); });
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const boot = await (await fetch(base + '/api/v2/bootstrap')).json();
  assert.equal(boot.features.edit, true);
  assert.equal(boot.features.notes, false);
  assert.equal(boot.workFolder, ROOT);
  const res = await fetch(base + '/api/v2/files/content', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: ROOT + '/周报.md', text: '# 周报\n\n本周做了三件事\n', baseSha256: sha(Buffer.from('# 周报\n')) }) });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).path, '周报.md');
  assert.equal(bridge.files.get('周报.md').toString(), '# 周报\n\n本周做了三件事\n');
  const stale = await fetch(base + '/api/v2/files/content', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: '周报.md', text: 'x', baseSha256: sha(Buffer.from('# 周报\n')) }) });
  assert.equal(stale.status, 409);
});
