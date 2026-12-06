// Calls Beijing's workspace bridge for the paired Mac (status, files, uploads).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const EXCLUDED = new Set(['node_modules', '.git', '.svn', '.hg', '.cache', '__pycache__', '.venv', 'venv', '.vps-workspace']);
export const MAX_FILE_BYTES = 8 * 1024 * 1024;

export function fail(status, code, message) { return Object.assign(new Error(message), { status, code }); }

export function relativePath(value, nativeRoot, localRoot) {
  if (typeof value !== 'string' || value.includes('\0') || value.includes('\\')) throw fail(400, 'INVALID_PATH', '路径无效');
  let candidate = value || '.';
  if (path.posix.isAbsolute(candidate)) {
    let matched = null;
    for (const base of [nativeRoot, localRoot].filter(Boolean)) {
      if (candidate === base) { matched = '.'; break; }
      if (candidate.startsWith(base + '/')) { matched = candidate.slice(base.length + 1); break; }
    }
    if (matched === null) throw fail(403, 'PATH_OUTSIDE_WORKSPACE', '只能访问 Mac 上的工作文件夹');
    candidate = matched;
  }
  if (candidate.split('/').includes('..')) throw fail(403, 'PATH_OUTSIDE_WORKSPACE', '只能访问 Mac 上的工作文件夹');
  return path.posix.normalize(candidate);
}

export class Bridge {
  constructor({ configPath, localRoot, fetchImpl = fetch }) {
    this.config = configPath ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : null;
    this.localRoot = localRoot;
    this.fetch = fetchImpl;
    this.cached = null;
  }

  async request(endpoint, body, timeoutMs = 35000) {
    if (!this.config) throw fail(503, 'WORKER_UNAVAILABLE', '没有配置 Mac 连接');
    const url = this.config.rpc_origin + '/internal/workspaces/' + this.config.workspace_id + endpoint;
    let response;
    try {
      response = await this.fetch(url, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: 'Bearer ' + this.config.rpc_token, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw fail(503, 'WORKER_UNAVAILABLE', '暂时连不上公司服务器，稍后再试');
    }
    let data = {};
    try { data = await response.json(); } catch {}
    if (!response.ok) {
      const code = data.error?.code || 'WORKER_ERROR';
      throw fail(code === 'DEVICE_OFFLINE' ? 503 : response.status >= 500 ? 503 : 400, code, data.error?.message || 'Mac 拒绝了请求');
    }
    return data;
  }

  async binding({ fresh = false } = {}) {
    const now = Date.now();
    if (!fresh && this.cached && now - this.cached.at < 5000) return this.cached.value;
    const value = await this.request('/binding', undefined, 6000);
    this.cached = { at: now, value };
    return value;
  }

  async status() {
    try {
      const value = await this.binding();
      return { online: value.online === true && value.workspace_id === this.config.workspace_id };
    } catch (error) {
      return { online: false, error: error.code || 'WORKER_UNAVAILABLE' };
    }
  }

  async online() {
    const value = await this.binding({ fresh: true });
    if (value.workspace_id !== this.config.workspace_id || !value.online) throw fail(503, 'DEVICE_OFFLINE', '你的 Mac 离线了');
    return value;
  }

  async rpc(operation, payload, timeout = 30) {
    const identity = await this.online();
    const body = {
      owner_id: identity.owner_id, workspace_id: identity.workspace_id, device_id: identity.device_id,
      binding_revision: identity.binding_revision, request_id: randomUUID(), operation, payload, timeout_seconds: timeout,
    };
    const result = await this.request('/rpc', body, (timeout + 5) * 1000);
    return { result: result.result, identity };
  }

  async list(dir) {
    const identity = await this.online();
    const relative = relativePath(dir || '.', identity.native_root, this.localRoot);
    const entries = [];
    let offset = 0;
    do {
      const { result } = await this.rpc('list_directory', { path: relative, offset, limit: 1000 });
      for (const entry of result.entries || []) {
        if (typeof entry.name !== 'string' || !entry.name || entry.name.includes('/') || ['.', '..'].includes(entry.name)) continue;
        if (entry.kind === 'directory' && EXCLUDED.has(entry.name)) continue;
        entries.push({ name: entry.name, kind: entry.kind === 'directory' ? 'directory' : 'file', size: entry.size || 0 });
        if (entries.length >= 5000) break;
      }
      offset = entries.length >= 5000 ? 0 : (result.next_offset || 0);
    } while (offset);
    entries.sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name, 'zh') : a.kind === 'directory' ? -1 : 1);
    return { path: relative, parent: relative === '.' ? null : (path.posix.dirname(relative) || '.'), entries };
  }

  async read(file) {
    const identity = await this.online();
    const relative = relativePath(file, identity.native_root, this.localRoot);
    const chunks = [];
    let offset = 0;
    for (;;) {
      const { result } = await this.rpc('read_file', { path: relative, offset, limit: 262144 });
      const chunk = Buffer.from(result.data_base64 || '', 'base64');
      if (offset + chunk.length > MAX_FILE_BYTES) throw fail(413, 'FILE_TOO_LARGE', '文件超过 8 MB，不能在网页里预览');
      chunks.push(chunk); offset += chunk.length;
      if (result.eof || !chunk.length || offset >= result.size) return { path: relative, data: Buffer.concat(chunks) };
    }
  }

  async write(file, data) {
    if (data.length > MAX_FILE_BYTES) throw fail(413, 'UPLOAD_TOO_LARGE', '文件太大（上限 8 MB）');
    const identity = await this.online();
    const relative = relativePath(file, identity.native_root, this.localRoot);
    const { result } = await this.rpc('write_file', { path: relative, data_base64: data.toString('base64'), create_parent: true }, 60);
    return result;
  }

  // --- for the reader's double-tap editing on employees' Macs (edits.mjs RemoteDocEditor) ---

  /** The paired Mac's work folder (absolute), or null when unknown. */
  async workFolder() {
    try { return (await this.binding()).native_root || null; } catch { return null; }
  }

  /** Relative path inside the paired folder, plus the absolute one on the Mac. */
  async locate(file) {
    const identity = await this.online();
    const rel = relativePath(file, identity.native_root, this.localRoot);
    return { rel, abs: identity.native_root ? path.posix.join(identity.native_root, rel) : rel };
  }

  /**
   * The connector replaces the file atomically (temporary file + rename, permissions kept) and,
   * with `expected`, only when the file still has that SHA-256: a compare-and-swap.
   */
  async writeChecked(rel, data, { expected, createParent = false } = {}) {
    if (data.length > MAX_FILE_BYTES) throw fail(413, 'FILE_TOO_LARGE', '文件超过 8 MB，不能在网页里改');
    const payload = { path: rel, data_base64: data.toString('base64'), create_parent: createParent, ...(expected ? { expected_sha256: expected } : {}) };
    return (await this.rpc('write_file', payload, 60)).result;
  }

  async listNames(rel) {
    const names = [];
    let offset = 0;
    do {
      const { result } = await this.rpc('list_directory', { path: rel, offset, limit: 1000 });
      for (const entry of result.entries || []) if (typeof entry.name === 'string') names.push(entry.name);
      offset = names.length >= 20000 ? 0 : (result.next_offset || 0);
    } while (offset);
    return names;
  }

  async remove(rel) { return (await this.rpc('delete_entry', { path: rel, recursive: false })).result; }
}

// In-memory Mac for local development with the fake engine (never used in production).
export class LocalBridge {
  constructor() {
    this.files = new Map([['说明.txt', Buffer.from('本地开发用的假 Mac 文件。')],
      ['示例.md', Buffer.from('# 示例文档\n\n第一段，双击可以改。\n\n第二段。\n')]]);
    this.root = '/Users/employee/工作';
  }
  async status() { return { online: true }; }
  async write(file, data) { this.files.set(file, data); return { path: file, size: data.length }; }
  // The connector operations the employee reader editor uses (same rules as mac/workspace.go).
  async workFolder() { return this.root; }
  async locate(file) { const rel = relativePath(file, this.root, '/nonexistent'); return { rel, abs: path.posix.join(this.root, rel) }; }
  async writeChecked(rel, data, { expected } = {}) {
    const old = this.files.get(rel);
    const digest = buffer => createHash('sha256').update(buffer).digest('hex');
    if (old && expected && digest(old) !== expected) throw fail(503, 'OPERATION_FAILED', 'file changed; provide the matching expected_sha256');
    if (!old && expected) throw fail(503, 'OPERATION_FAILED', 'expected file no longer exists');
    this.files.set(rel, Buffer.from(data));
    return { path: rel, size: data.length };
  }
  async listNames(rel) {
    const prefix = rel.replace(/\/$/, '') + '/';
    return [...this.files.keys()].filter(name => name.startsWith(prefix) && !name.slice(prefix.length).includes('/')).map(name => name.slice(prefix.length));
  }
  async remove(rel) { this.files.delete(rel); return { path: rel }; }
  async list(dir) {
    const prefix = !dir || dir === '.' ? '' : dir.replace(/\/$/, '') + '/';
    const seen = new Map();
    for (const [name, data] of this.files) {
      if (!name.startsWith(prefix)) continue;
      const rest = name.slice(prefix.length);
      const [head, ...tail] = rest.split('/');
      seen.set(head, tail.length ? { name: head, kind: 'directory', size: 0 } : { name: head, kind: 'file', size: data.length });
    }
    return { path: dir || '.', parent: prefix ? (path.posix.dirname(prefix.slice(0, -1)) || '.') : null, entries: [...seen.values()] };
  }
  async read(file) { const data = this.files.get(file); if (!data) throw fail(404, 'NOT_FOUND', '文件不存在'); return { path: file, data }; }
}

export const withTimeout = (promise, ms, code = 'DEVICE_OFFLINE', message = '你的 Mac 暂时连不上') =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(fail(503, code, message)), ms).unref?.())]);

// Owner mode: the Mac project folder is mounted on Canada at the same path.
export class LocalFsBridge {
  // readRoots: extra absolute folders that may be read (never written), e.g. the
  // Mac cache folder where Claude saves generated images.
  constructor({ root, readRoots = [] }) {
    this.root = path.resolve(root);
    this.readRoots = readRoots.filter(Boolean).map(r => path.resolve(r));
  }
  resolveRead(value) {
    if (typeof value === 'string' && path.posix.isAbsolute(value) && !value.includes('\0') && !value.split('/').includes('..')) {
      const abs = path.resolve(value);
      if (this.readRoots.some(r => abs.startsWith(r + '/'))) return { rel: abs, abs };
    }
    return this.resolve(value);
  }
  resolve(value) {
    const rel = relativePath(value || '.', this.root, this.root);
    const abs = path.resolve(this.root, rel);
    if (abs !== this.root && !abs.startsWith(this.root + '/')) throw fail(403, 'PATH_OUTSIDE_WORKSPACE', '只能访问工作文件夹');
    return { rel, abs };
  }
  async status() {
    try { await withTimeout(fsp.stat(this.root), 3000); return { online: true }; } catch { return { online: false }; }
  }
  async list(dir) {
    const { rel, abs } = this.resolve(dir);
    const dirents = await withTimeout(fsp.readdir(abs, { withFileTypes: true }), 15000);
    const entries = [];
    const files = [];
    for (const item of dirents.slice(0, 5000)) {
      if (item.name.startsWith('.') && ['.git', '.DS_Store', '.vps-workspace', '.cc-notes'].includes(item.name)) continue;
      if (item.isDirectory()) { if (!EXCLUDED.has(item.name)) entries.push({ name: item.name, kind: 'directory', size: 0 }); }
      else { const entry = { name: item.name, kind: 'file', size: 0 }; entries.push(entry); files.push(entry); }
    }
    for (let i = 0; i < files.length && i < 400; i += 16) {
      await Promise.all(files.slice(i, i + 16).map(async entry => {
        try { entry.size = (await withTimeout(fsp.stat(path.join(abs, entry.name)), 5000)).size; } catch {}
      }));
    }
    entries.sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name, 'zh') : a.kind === 'directory' ? -1 : 1);
    return { path: rel, parent: rel === '.' ? null : (path.posix.dirname(rel) || '.'), entries };
  }
  async read(file) {
    const { rel, abs } = this.resolveRead(file);
    const info = await withTimeout(fsp.stat(abs), 10000);
    if (!info.isFile()) throw fail(400, 'NOT_A_FILE', '这不是文件');
    if (info.size > MAX_FILE_BYTES) throw fail(413, 'FILE_TOO_LARGE', '文件超过 8 MB，不能在网页里预览');
    return { path: rel, data: await withTimeout(fsp.readFile(abs), 30000) };
  }
  async write(file, data) {
    if (data.length > MAX_FILE_BYTES) throw fail(413, 'UPLOAD_TOO_LARGE', '文件太大（上限 8 MB）');
    const { rel, abs } = this.resolve(file);
    await withTimeout(fsp.mkdir(path.dirname(abs), { recursive: true }), 15000);
    await withTimeout(fsp.writeFile(abs, data), 30000);
    return { path: rel, size: data.length };
  }
}
