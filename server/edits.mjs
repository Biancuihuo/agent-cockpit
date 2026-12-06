// Saving Markdown files edited in the web reader (owner mode only): double-tap
// a paragraph, change it, 完成. The page sends the whole new text plus the
// SHA-256 of the version it started from; when the file was changed somewhere
// else in the meantime (Claude, Typora, another phone) the save is refused with
// 409 and nothing is overwritten. The version being replaced is kept under
// <work folder>/.cc-notes/versions/ (the newest 30 per file), and the new text
// replaces the file in one rename, so nobody ever reads half a file.
//
// The work folder is the Mac's, mounted across the Pacific: every file operation
// costs 0.5–1.4 s. So only what the answer depends on is on the way to it, side
// by side where possible (read ∥ stat ∥ versions folder, then old copy ∥ new
// temp file, then rename, ≈ 3 s); putting back the file's permissions and
// trimming old copies happen after the page has its answer, still before the
// next save of the same file.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fail, withTimeout, MAX_FILE_BYTES } from './bridge.mjs';
import { NOTES_DIR } from './notes.mjs';

export const VERSIONS_DIR = 'versions';
export const KEEP_VERSIONS = 30;
const MARKDOWN = /\.(md|markdown)$/i;
const SHA = /^[0-9a-f]{64}$/;

export const sha256 = data => createHash('sha256').update(data).digest('hex');
export const docId = abs => createHash('sha1').update(abs).digest('hex').slice(0, 20);

/** A kept copy is named <doc id>__<time>__<file name>, so the folder says what each one was. */
export function versionName(abs, when = new Date()) {
  const stamp = when.toISOString().replace(/[-:]/g, ''); // 20261114T032245.123Z: sorts in time order
  return `${docId(abs)}__${stamp}__${[...path.basename(abs)].slice(-80).join('')}`;
}

// The mounted Mac folder now and then fails a first mkdir/write with ENOENT or EIO; once more usually works.
const TRANSIENT = new Set(['ENOENT', 'EIO', 'ENOTCONN', 'EAGAIN', 'ETIMEDOUT']);
async function once(fn) {
  try { return await fn(); }
  catch (error) {
    if (!TRANSIENT.has(error.code)) throw error;
    await new Promise(resolve => setTimeout(resolve, 250));
    return fn();
  }
}

const unreachable = error => (error.status ? error : fail(503, 'DEVICE_OFFLINE', '你的 Mac 暂时连不上'));
const notSaved = error => (error.status ? error : fail(503, 'SAVE_FAILED', '没有保存上，请再试一次'));
const notKept = error => (error.status ? error : fail(503, 'BACKUP_FAILED', '没能先留一份旧版本，这次没有保存，请再试一次'));

export class DocEditor {
  constructor({ root, bridge }) {
    this.root = path.resolve(root);
    this.versionsRoot = path.join(this.root, NOTES_DIR, VERSIONS_DIR);
    this.bridge = bridge;
    this.locks = new Map();
    this.versionsReady = null;
  }

  // One save per file at a time: the second of two quick saves sees the first one's text and permissions.
  locked(abs, fn) {
    const previous = this.locks.get(abs) || Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    this.locks.set(abs, next);
    next.catch(() => {}).finally(() => { if (this.locks.get(abs) === next) this.locks.delete(abs); });
    return next;
  }

  /** Resolves when nothing is being saved for that file (tests; the next save waits on its own). */
  async idle(value) {
    const { abs } = this.bridge.resolve(value);
    await (this.locks.get(abs) || Promise.resolve()).catch(() => {});
  }

  /** Only Markdown files inside the work folder; the extra read-only folders stay read-only. */
  target(value) {
    if (typeof value !== 'string' || !value) throw fail(400, 'INVALID_PATH', '缺少文件路径');
    let resolved;
    try { resolved = this.bridge.resolve(value); }
    catch (error) {
      if (error.code === 'PATH_OUTSIDE_WORKSPACE') throw fail(403, 'READ_ONLY', '这个文件不在工作文件夹里，只能看，不能改');
      throw error;
    }
    if (!MARKDOWN.test(resolved.abs)) throw fail(400, 'NOT_MARKDOWN', '只有 Markdown 文件能在这里改');
    if (resolved.rel.split('/').includes(NOTES_DIR)) throw fail(403, 'READ_ONLY', '笔记和旧版本只能看，不能改');
    return resolved;
  }

  versionsDir() {
    if (!this.versionsReady) {
      this.versionsReady = once(() => withTimeout(fsp.mkdir(this.versionsRoot, { recursive: true }), 15000));
      this.versionsReady.catch(() => { this.versionsReady = null; });
    }
    return this.versionsReady;
  }

  /** body: { path, text, baseSha256 } → { path, sha256, size, unchanged? } */
  async save(body) {
    if (!body || typeof body !== 'object') throw fail(400, 'INVALID_REQUEST', '请求格式不对');
    if (typeof body.text !== 'string') throw fail(400, 'INVALID_REQUEST', '缺少文件内容');
    if (typeof body.baseSha256 !== 'string' || !SHA.test(body.baseSha256)) throw fail(400, 'INVALID_REQUEST', '缺少原文件的校验值，请刷新页面再试');
    const { rel, abs } = this.target(body.path);
    const data = Buffer.from(body.text, 'utf8');
    if (data.length > MAX_FILE_BYTES) throw fail(413, 'FILE_TOO_LARGE', '文件超过 8 MB，不能在网页里改');
    const next = sha256(data);
    let answer;
    const answered = new Promise(resolve => { answer = resolve; });
    this.locked(abs, async () => {
      const ready = this.versionsDir();
      ready.catch(() => {});
      let info;
      let current;
      try { [info, current] = await Promise.all([withTimeout(fsp.lstat(abs), 15000), withTimeout(fsp.readFile(abs), 30000)]); }
      catch (error) {
        if (error.code === 'ENOENT') throw fail(404, 'FILE_GONE', '文件已经不在原来的位置了（被移走或删掉了），没有保存');
        if (error.code === 'EISDIR') throw fail(400, 'NOT_A_FILE', '这不是文件');
        throw unreachable(error);
      }
      const link = info.isSymbolicLink();
      if (!link && !info.isFile()) throw fail(400, 'NOT_A_FILE', '这不是文件');
      if (sha256(current) !== body.baseSha256) throw fail(409, 'FILE_CHANGED', '文件刚在别处改过');
      if (current.equals(data)) return answer({ ok: { path: rel, sha256: next, size: data.length, unchanged: true } });
      // The text being replaced is kept first; when that fails nothing is written.
      const keep = this.keepVersion(ready, abs, current).catch(error => { throw notKept(error); });
      if (link) {
        // Written through the link, which keeps pointing where it pointed.
        await keep;
        try { await withTimeout(fsp.writeFile(abs, data), 30000); } catch (error) { throw notSaved(error); }
        answer({ ok: { path: rel, sha256: next, size: data.length } });
      } else {
        const temporary = path.join(path.dirname(abs), `.${path.basename(abs)}.cc-${randomUUID().slice(0, 8)}.tmp`);
        const staged = once(() => withTimeout(fsp.writeFile(temporary, data, { mode: 0o600 }), 30000));
        const [kept, wrote] = await Promise.allSettled([keep, staged]);
        if (kept.status === 'rejected' || wrote.status === 'rejected') {
          await fsp.rm(temporary, { force: true }).catch(() => {});
          throw kept.status === 'rejected' ? kept.reason : notSaved(wrote.reason);
        }
        try { await withTimeout(fsp.rename(temporary, abs), 15000); }
        catch (error) {
          await fsp.rm(temporary, { force: true }).catch(() => {});
          throw notSaved(error);
        }
        answer({ ok: { path: rel, sha256: next, size: data.length } });
        // The service's umask left the new file 0600: give it back the permissions it had.
        const mode = info.mode & 0o7777;
        if (mode !== 0o600) await withTimeout(fsp.chmod(abs, mode), 15000).catch(error => console.error('reader save: chmod failed', abs, error.message));
      }
      await this.prune(abs).catch(() => {});
    }).catch(error => answer({ error }));
    const result = await answered;
    if (result.error) throw result.error;
    return result.ok;
  }

  async keepVersion(ready, abs, current) {
    const file = path.join(this.versionsRoot, versionName(abs));
    await ready;
    try { await withTimeout(fsp.writeFile(file, current), 30000); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // The versions folder went away while the service ran (cleaned up by hand): make it again.
      this.versionsReady = null;
      await this.versionsDir();
      await withTimeout(fsp.writeFile(file, current), 30000);
    }
  }

  async prune(abs) {
    const prefix = docId(abs) + '__';
    const mine = (await withTimeout(fsp.readdir(this.versionsRoot), 15000)).filter(name => name.startsWith(prefix)).sort();
    for (const old of mine.slice(0, Math.max(0, mine.length - KEEP_VERSIONS))) await fsp.rm(path.join(this.versionsRoot, old), { force: true });
  }
}

// ---------------------------------------------------------------- employees (2026-11-15)
// The same double-tap editing for employees (本人: architecture upgrades reach
// employees too). Their files live on their own Mac, reached through Beijing's
// workspace bridge and the paired connector (paired host connector),
// not through a mount. The connector's write_file already replaces a file
// atomically (temporary file + rename, permissions kept) and, given
// expected_sha256, only when the file still has that hash: the compare-and-swap
// the owner's editor does by hand. Its errors come back as text; they are mapped
// to the codes the reader page already handles.
const REMOTE_ERRORS = [
  [/file changed; provide the matching expected_sha256/i, () => fail(409, 'FILE_CHANGED', '文件刚在别处改过')],
  [/expected file no longer exists|no such file or directory|does not exist/i, () => fail(404, 'FILE_GONE', '文件已经不在原来的位置了（被移走或删掉了），没有保存')],
  [/symbolic link/i, () => fail(403, 'READ_ONLY', '这是个链接文件，只能看，不能在网页里改')],
  [/only regular files/i, () => fail(400, 'NOT_A_FILE', '这不是文件')],
  [/exceeds the 8 MiB/i, () => fail(413, 'FILE_TOO_LARGE', '文件超过 8 MB，不能在网页里改')],
];

export function remoteError(error, fallback = () => fail(503, 'SAVE_FAILED', '没有保存上，请再试一次')) {
  const text = String(error?.message || '');
  for (const [pattern, make] of REMOTE_ERRORS) if (pattern.test(text)) return make();
  if (error?.status === 404 || error?.code === 'NOT_FOUND') return REMOTE_ERRORS[1][1]();
  if (['DEVICE_OFFLINE', 'WORKER_UNAVAILABLE', 'RPC_TIMEOUT', 'BINDING_STALE'].includes(error?.code)) return fail(503, 'DEVICE_OFFLINE', '你的 Mac 暂时连不上');
  if (error?.status && error.status < 500 && error.code !== 'OPERATION_FAILED') return error;
  return fallback();
}

export class RemoteDocEditor {
  constructor({ bridge }) {
    this.bridge = bridge;
    this.locks = new Map();
  }

  locked(key, fn) { return DocEditor.prototype.locked.call(this, key, fn); }

  /** The employee's work folder on their Mac (absolute), for the page; null when the binding is not known in time. */
  async workFolder() {
    return Promise.race([this.bridge.workFolder(), new Promise(resolve => setTimeout(() => resolve(null), 2000).unref?.())]);
  }

  async target(value) {
    if (typeof value !== 'string' || !value) throw fail(400, 'INVALID_PATH', '缺少文件路径');
    let located;
    try { located = await this.bridge.locate(value); }
    catch (error) {
      if (error.code === 'PATH_OUTSIDE_WORKSPACE') throw fail(403, 'READ_ONLY', '这个文件不在工作文件夹里，只能看，不能改');
      throw remoteError(error, () => fail(503, 'DEVICE_OFFLINE', '你的 Mac 暂时连不上'));
    }
    if (!MARKDOWN.test(located.rel)) throw fail(400, 'NOT_MARKDOWN', '只有 Markdown 文件能在这里改');
    if (located.rel.split('/').includes(NOTES_DIR)) throw fail(403, 'READ_ONLY', '笔记和旧版本只能看，不能改');
    return located;
  }

  /** body: { path, text, baseSha256 } → { path, sha256, size, unchanged? } — same contract as DocEditor. */
  async save(body) {
    if (!body || typeof body !== 'object') throw fail(400, 'INVALID_REQUEST', '请求格式不对');
    if (typeof body.text !== 'string') throw fail(400, 'INVALID_REQUEST', '缺少文件内容');
    if (typeof body.baseSha256 !== 'string' || !SHA.test(body.baseSha256)) throw fail(400, 'INVALID_REQUEST', '缺少原文件的校验值，请刷新页面再试');
    const { rel, abs } = await this.target(body.path);
    const data = Buffer.from(body.text, 'utf8');
    if (data.length > MAX_FILE_BYTES) throw fail(413, 'FILE_TOO_LARGE', '文件超过 8 MB，不能在网页里改');
    const next = sha256(data);
    let answer;
    const answered = new Promise(resolve => { answer = resolve; });
    this.locked(abs, async () => {
      let current;
      try { current = (await this.bridge.read(rel)).data; }
      catch (error) { throw remoteError(error, () => fail(503, 'DEVICE_OFFLINE', '你的 Mac 暂时连不上')); }
      if (sha256(current) !== body.baseSha256) throw fail(409, 'FILE_CHANGED', '文件刚在别处改过');
      if (current.equals(data)) return answer({ ok: { path: rel, sha256: next, size: data.length, unchanged: true } });
      // The text being replaced is kept first; when that fails nothing is written.
      const kept = path.posix.join(NOTES_DIR, VERSIONS_DIR, versionName(abs));
      try { await this.bridge.writeChecked(kept, current, { createParent: true }); }
      catch (error) { throw remoteError(error, () => fail(503, 'BACKUP_FAILED', '没能先留一份旧版本，这次没有保存，请再试一次')); }
      // Only if the file is still what the page started from (someone may have written it since we read it).
      try { await this.bridge.writeChecked(rel, data, { expected: body.baseSha256 }); }
      catch (error) { throw remoteError(error); }
      answer({ ok: { path: rel, sha256: next, size: data.length } });
      await this.prune(abs).catch(() => {});
    }).catch(error => answer({ error }));
    const result = await answered;
    if (result.error) throw result.error;
    return result.ok;
  }

  async prune(abs) {
    const dir = path.posix.join(NOTES_DIR, VERSIONS_DIR);
    const prefix = docId(abs) + '__';
    const mine = (await this.bridge.listNames(dir)).filter(name => name.startsWith(prefix)).sort();
    for (const old of mine.slice(0, Math.max(0, mine.length - KEEP_VERSIONS))) await this.bridge.remove(path.posix.join(dir, old)).catch(() => {});
  }
}
