import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/main.mjs';
import { fakeEngine } from '../server/engines.mjs';
import { DocNotes, NOTES_DIR } from '../server/notes.mjs';
import { LocalFsBridge } from '../server/bridge.mjs';

async function start(mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-notes-'));
  const home = path.join(dir, 'home');
  const cwd = path.join(dir, 'Claude');
  fs.mkdirSync(path.join(cwd, '讲义'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '讲义', '1.1_信任.md'), '# 信任\n\n分母是除号。\n');
  const projectsDir = path.join(home, '.claude', 'projects', 'p');
  const settings = { mode, workspaceId: 'w', home, cwd, readRoots: [], projectsDir, stateDir: path.join(home, '.workspace-v2'),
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
  return { dir, cwd, call, close: () => new Promise(resolve => { app.server.closeAllConnections?.(); app.server.close(resolve); fs.rmSync(dir, { recursive: true, force: true }); }) };
}

test('owner reader notes: save, edit, delete, kept as one JSON file per document', async () => {
  const s = await start('personal');
  try {
    const boot = await s.call('GET', '/api/v2/bootstrap');
    assert.equal(boot.body.features.notes, true);
    const doc = path.join(s.cwd, '讲义', '1.1_信任.md');
    const empty = await s.call('GET', '/api/v2/notes?path=' + encodeURIComponent(doc));
    assert.deepEqual(empty.body, { path: doc, notes: [] });

    const first = await s.call('POST', '/api/v2/notes', { path: doc, title: '信任',
      upsert: { id: 'note-aaa1', start: 3, end: 6, text: '分母是', section: '信任', createdAt: Date.now() - 5000 } });
    assert.equal(first.status, 200);
    assert.equal(first.body.notes.length, 1);
    assert.equal(first.body.notes[0].style, 'marker');
    const created = first.body.notes[0].createdAt;

    // Relative paths name the same document; retrying an upsert edits instead of duplicating.
    const edited = await s.call('POST', '/api/v2/notes', { path: '讲义/1.1_信任.md', upsert: { id: 'note-aaa1', start: 3, end: 6, text: '分母是', note: '除法' } });
    assert.equal(edited.body.path, doc);
    assert.equal(edited.body.notes.length, 1);
    assert.equal(edited.body.notes[0].note, '除法');
    assert.equal(edited.body.notes[0].createdAt, created);
    await s.call('POST', '/api/v2/notes', { path: doc, upsert: { id: 'note-bbb2', start: 0, end: 2, text: '信任', note: '想法一', style: 'thought' } });

    const files = fs.readdirSync(path.join(s.cwd, NOTES_DIR));
    assert.equal(files.length, 1);
    const stored = JSON.parse(fs.readFileSync(path.join(s.cwd, NOTES_DIR, files[0]), 'utf8'));
    assert.equal(stored.path, doc);
    assert.equal(stored.title, '信任');
    assert.deepEqual(stored.notes.map(n => n.id), ['note-bbb2', 'note-aaa1'], 'sorted by position');

    const removed = await s.call('POST', '/api/v2/notes', { path: doc, remove: 'note-aaa1' });
    assert.deepEqual(removed.body.notes.map(n => n.id), ['note-bbb2']);
    const again = await s.call('POST', '/api/v2/notes', { path: doc, remove: 'note-aaa1' });
    assert.equal(again.status, 200, 'deleting twice is fine (retries)');

    // The notes folder doesn't show up in the file browser.
    const listing = await s.call('GET', '/api/v2/files?path=.');
    assert.ok(!listing.body.entries.some(e => e.name === NOTES_DIR));
  } finally { await s.close(); }
});

test('owner reader notes: refuses bad input and paths outside the work folder', async () => {
  const s = await start('personal');
  try {
    const doc = path.join(s.cwd, '讲义', '1.1_信任.md');
    assert.equal((await s.call('POST', '/api/v2/notes', { path: '/etc/passwd.md', upsert: { id: 'note-xxx1', start: 0, end: 1, text: 'x' } })).status, 403);
    assert.equal((await s.call('POST', '/api/v2/notes', { path: path.join(s.cwd, 'a.txt'), upsert: { id: 'note-xxx1', start: 0, end: 1, text: 'x' } })).body.error.code, 'NOT_MARKDOWN');
    assert.equal((await s.call('POST', '/api/v2/notes', { path: doc, upsert: { id: 'x', start: 0, end: 1, text: 'x' } })).body.error.code, 'INVALID_NOTE');
    assert.equal((await s.call('POST', '/api/v2/notes', { path: doc, upsert: { id: 'note-xxx1', start: 4, end: 4, text: 'x' } })).body.error.code, 'INVALID_NOTE');
    assert.equal((await s.call('POST', '/api/v2/notes', { path: doc, upsert: { id: 'note-xxx1', start: 0, end: 1, text: 'x', style: 'thought' } })).body.error.code, 'INVALID_NOTE');
    assert.equal((await s.call('POST', '/api/v2/notes', { path: doc })).status, 400);
  } finally { await s.close(); }
});

test('a notes file that cannot be parsed is never overwritten', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-notes-'));
  const doc = path.join(dir, 'a.md');
  fs.writeFileSync(doc, 'hello');
  const notes = new DocNotes({ root: dir, bridge: new LocalFsBridge({ root: dir }) });
  fs.mkdirSync(notes.dir);
  fs.writeFileSync(notes.fileFor(doc), '{not json');
  await assert.rejects(notes.apply({ path: doc, upsert: { id: 'note-aaa1', start: 0, end: 1, text: 'h' } }), { code: 'NOTES_CORRUPT' });
  assert.equal(fs.readFileSync(notes.fileFor(doc), 'utf8'), '{not json');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('employees get no notes API', async () => {
  const s = await start('employee');
  try {
    assert.equal((await s.call('GET', '/api/v2/bootstrap')).body.features.notes, false);
    assert.equal((await s.call('GET', '/api/v2/notes?path=a.md')).status, 404);
  } finally { await s.close(); }
});
