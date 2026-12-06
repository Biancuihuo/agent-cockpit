import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createApp } from '../server/main.mjs';
import { fakeEngine } from '../server/engines.mjs';
import { NOTES_DIR } from '../server/notes.mjs';
import { KEEP_VERSIONS, VERSIONS_DIR, docId } from '../server/edits.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');

async function start(mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-edits-'));
  const home = path.join(dir, 'home');
  const cwd = path.join(dir, 'Claude');
  const cache = path.join(dir, 'Cache');
  fs.mkdirSync(path.join(cwd, '讲义'), { recursive: true });
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cwd, '讲义', '1.1_信任.md'), '# 信任\n\n分母是除号。\n\n第二段。\n');
  fs.chmodSync(path.join(cwd, '讲义', '1.1_信任.md'), 0o644);
  fs.writeFileSync(path.join(cache, '报告.md'), '# 报告\n');
  const projectsDir = path.join(home, '.claude', 'projects', 'p');
  const settings = { mode, workspaceId: 'w', home, cwd, readRoots: [cache], projectsDir, stateDir: path.join(home, '.workspace-v2'),
    staticDir: path.join(dir, 'dist'), bridgeConfig: null, cliPath: '/bin/false', engine: 'fake', portalUrl: 'https://portal/',
    cloudcliDb: path.join(dir, 'none.db'), modelsFile: path.join(dir, 'none.json') };
  fs.mkdirSync(settings.staticDir);
  fs.writeFileSync(path.join(settings.staticDir, 'index.html'), '<!doctype html><title>v2</title>');
  const app = await createApp(settings, { engine: fakeEngine({ projectsDir, delayMs: 5 }) });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const call = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const raw = async file => {
    const res = await fetch(base + '/api/v2/files/content?path=' + encodeURIComponent(file));
    return Buffer.from(await res.arrayBuffer());
  };
  // Permissions and old-copy trimming finish just after the answer; wait for them before looking.
  const idle = file => app.editor.idle(file);
  return { dir, cwd, cache, call, raw, idle, close: () => new Promise(resolve => { app.server.closeAllConnections?.(); app.server.close(resolve); fs.rmSync(dir, { recursive: true, force: true }); }) };
}

const versionsOf = (cwd, abs) => {
  const dir = path.join(cwd, NOTES_DIR, VERSIONS_DIR);
  return { dir, files: fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => n.startsWith(docId(abs) + '__')).sort() : [] };
};

test('owner reader edits: saves the new text over the version it started from and keeps the old one', async () => {
  const s = await start('personal');
  try {
    const boot = await s.call('GET', '/api/v2/bootstrap');
    assert.equal(boot.body.features.edit, true);
    assert.equal(boot.body.workFolder, s.cwd);
    const abs = path.join(s.cwd, '讲义', '1.1_信任.md');
    const before = await s.raw(abs);
    const text = '# 信任\n\n分母是**除号**，改过了。\n\n第二段。\n';
    const saved = await s.call('POST', '/api/v2/files/content', { path: abs, text, baseSha256: sha(before) });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body, { path: '讲义/1.1_信任.md', sha256: sha(Buffer.from(text)), size: Buffer.byteLength(text) });
    assert.equal(fs.readFileSync(abs, 'utf8'), text);
    await s.idle(abs);
    assert.equal(fs.statSync(abs).mode & 0o777, 0o644, 'keeps the permissions of the file it replaced');
    assert.deepEqual(fs.readdirSync(path.dirname(abs)), ['1.1_信任.md'], 'no temporary file left next to it');
    const kept = versionsOf(s.cwd, abs);
    assert.equal(kept.files.length, 1);
    assert.equal(fs.readFileSync(path.join(kept.dir, kept.files[0]), 'utf8'), before.toString('utf8'));
    assert.match(kept.files[0], /__\d{8}T\d{6}\.\d{3}Z__1\.1_信任\.md$/, 'named after the file it was');

    // A relative path (the file panel's) is the same file; saving the same text again changes nothing.
    const again = await s.call('POST', '/api/v2/files/content', { path: '讲义/1.1_信任.md', text, baseSha256: sha(Buffer.from(text)) });
    assert.equal(again.status, 200);
    assert.equal(again.body.unchanged, true);
    assert.equal(versionsOf(s.cwd, abs).files.length, 1);

    // Someone deletes the versions folder while the service runs: the next save makes it again.
    fs.rmSync(path.join(s.cwd, NOTES_DIR, VERSIONS_DIR), { recursive: true, force: true });
    const text3 = '# 信任\n\n第三版。\n';
    const third = await s.call('POST', '/api/v2/files/content', { path: abs, text: text3, baseSha256: sha(Buffer.from(text)) });
    assert.equal(third.status, 200);
    assert.equal(fs.readFileSync(abs, 'utf8'), text3);
    assert.equal(versionsOf(s.cwd, abs).files.length, 1);

    // The file panel never lists the versions folder.
    const listing = await s.call('GET', '/api/v2/files?path=.');
    assert.ok(!listing.body.entries.some(e => e.name === NOTES_DIR));
  } finally { await s.close(); }
});

test('owner reader edits: a file changed elsewhere since the page read it is never overwritten', async () => {
  const s = await start('personal');
  try {
    const abs = path.join(s.cwd, '讲义', '1.1_信任.md');
    const base = sha(await s.raw(abs));
    fs.writeFileSync(abs, '# 信任\n\nClaude 刚改的。\n');
    const res = await s.call('POST', '/api/v2/files/content', { path: abs, text: '手机上改的\n', baseSha256: base });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'FILE_CHANGED');
    assert.equal(fs.readFileSync(abs, 'utf8'), '# 信任\n\nClaude 刚改的。\n');
    assert.equal(versionsOf(s.cwd, abs).files.length, 0);

    // Two saves from the same starting point: the first wins, the second is told the file changed.
    const start2 = sha(await s.raw(abs));
    const [a, b] = await Promise.all([
      s.call('POST', '/api/v2/files/content', { path: abs, text: '甲\n', baseSha256: start2 }),
      s.call('POST', '/api/v2/files/content', { path: abs, text: '乙\n', baseSha256: start2 }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    assert.equal(fs.readFileSync(abs, 'utf8'), a.status === 200 ? '甲\n' : '乙\n');
  } finally { await s.close(); }
});

test('owner reader edits: only Markdown inside the work folder can be written', async () => {
  const s = await start('personal');
  try {
    const abs = path.join(s.cwd, '讲义', '1.1_信任.md');
    const base = sha(await s.raw(abs));
    const post = body => s.call('POST', '/api/v2/files/content', body);
    // The extra read-only folder (Claude's cache) is readable but not writable.
    const cached = path.join(s.cache, '报告.md');
    assert.equal((await s.raw(cached)).toString(), '# 报告\n');
    const outside = await post({ path: cached, text: 'x', baseSha256: sha('# 报告\n') });
    assert.equal(outside.status, 403);
    assert.equal(outside.body.error.code, 'READ_ONLY');
    assert.equal(fs.readFileSync(cached, 'utf8'), '# 报告\n');
    assert.equal((await post({ path: '/etc/passwd.md', text: 'x', baseSha256: base })).status, 403);
    assert.equal((await post({ path: '../x.md', text: 'x', baseSha256: base })).status, 403);
    fs.writeFileSync(path.join(s.cwd, 'a.txt'), 'x');
    assert.equal((await post({ path: 'a.txt', text: 'y', baseSha256: sha('x') })).body.error.code, 'NOT_MARKDOWN');
    fs.mkdirSync(path.join(s.cwd, NOTES_DIR, VERSIONS_DIR), { recursive: true });
    fs.writeFileSync(path.join(s.cwd, NOTES_DIR, VERSIONS_DIR, 'v.md'), 'x');
    assert.equal((await post({ path: `${NOTES_DIR}/${VERSIONS_DIR}/v.md`, text: 'y', baseSha256: sha('x') })).body.error.code, 'READ_ONLY');
    const gone = await post({ path: '讲义/不存在.md', text: 'x', baseSha256: base });
    assert.equal(gone.status, 404);
    assert.equal(gone.body.error.code, 'FILE_GONE');
    assert.equal(fs.existsSync(path.join(s.cwd, '讲义', '不存在.md')), false);
    assert.equal((await post({ path: abs, text: 'x' })).status, 400);
    assert.equal((await post({ path: abs, text: 5, baseSha256: base })).status, 400);
    assert.equal(fs.readFileSync(abs, 'utf8'), '# 信任\n\n分母是除号。\n\n第二段。\n');
  } finally { await s.close(); }
});

test('owner reader edits: a symlinked file is written through the link; old versions are capped', async () => {
  const s = await start('personal');
  try {
    const real = path.join(s.cwd, '讲义', '1.1_信任.md');
    const link = path.join(s.cwd, '捷径.md');
    fs.symlinkSync(real, link);
    let base = sha(await s.raw(link));
    const res = await s.call('POST', '/api/v2/files/content', { path: link, text: '经过链接改的\n', baseSha256: base });
    assert.equal(res.status, 200);
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.equal(fs.readFileSync(real, 'utf8'), '经过链接改的\n');

    base = sha(fs.readFileSync(real));
    for (let i = 0; i < KEEP_VERSIONS + 3; i++) {
      const text = `第 ${i} 版\n`;
      const r = await s.call('POST', '/api/v2/files/content', { path: real, text, baseSha256: base });
      assert.equal(r.status, 200);
      base = r.body.sha256;
    }
    await s.idle(real);
    assert.equal(versionsOf(s.cwd, real).files.length, KEEP_VERSIONS);
  } finally { await s.close(); }
});

// 2026-11-15 起员工也能双击编辑（本人：架构升级同步给员工），经他们 Mac 的连接器写；划线笔记仍只给本人（进本人收件箱）。
test('employee readers edit through their Mac connector; highlights stay owner-only', async () => {
  const s = await start('employee');
  try {
    const boot = await s.call('GET', '/api/v2/bootstrap');
    assert.equal(boot.body.features.edit, true);
    assert.equal(boot.body.features.notes, false);
    assert.equal(boot.body.workFolder, '/Users/employee/工作');
    const gone = await s.call('POST', '/api/v2/files/content', { path: '讲义/1.1_信任.md', text: 'x', baseSha256: sha('x') });
    assert.equal(gone.status, 404);
    assert.equal(gone.body.error.code, 'FILE_GONE');
    const saved = await s.call('POST', '/api/v2/files/content', { path: '示例.md', text: '# 示例文档\n\n改过了。\n', baseSha256: sha('# 示例文档\n\n第一段，双击可以改。\n\n第二段。\n') });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.path, '示例.md');
    assert.equal((await s.call('GET', '/api/v2/notes?path=' + encodeURIComponent('示例.md'))).status, 404);
  } finally { await s.close(); }
});

test('reader notes: several highlights updated in one request (after an edit moved them)', async () => {
  const s = await start('personal');
  try {
    const doc = path.join(s.cwd, '讲义', '1.1_信任.md');
    const a = { id: 'note-aaaa', start: 3, end: 5, text: '分母', note: '', style: 'marker', section: '信任', createdAt: Date.now() - 1000 };
    const b = { id: 'note-bbbb', start: 9, end: 11, text: '第二', note: '想法', style: 'marker', section: '信任', createdAt: Date.now() - 900 };
    assert.equal((await s.call('POST', '/api/v2/notes', { path: doc, upsert: a })).status, 200);
    assert.equal((await s.call('POST', '/api/v2/notes', { path: doc, upsert: b })).status, 200);
    const moved = await s.call('POST', '/api/v2/notes', { path: doc, upserts: [{ ...a, start: 4, end: 6 }, { ...b, start: 12, end: 15, text: '第二段' }] });
    assert.equal(moved.status, 200);
    assert.deepEqual(moved.body.notes.map(n => [n.id, n.start, n.end, n.text, n.createdAt]), [
      ['note-aaaa', 4, 6, '分母', a.createdAt],
      ['note-bbbb', 12, 15, '第二段', b.createdAt],
    ]);
    // One bad note refuses the whole batch, nothing half-applied.
    const bad = await s.call('POST', '/api/v2/notes', { path: doc, upserts: [{ ...a, start: 0, end: 2 }, { ...b, end: 1 }] });
    assert.equal(bad.status, 400);
    assert.equal((await s.call('GET', '/api/v2/notes?path=' + encodeURIComponent(doc))).body.notes[0].start, 4);
    assert.equal((await s.call('POST', '/api/v2/notes', { path: doc, upserts: 'x' })).status, 400);
  } finally { await s.close(); }
});
