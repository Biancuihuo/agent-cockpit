// Attachments: images are kept on the server and sent to Claude inline;
// other files are written to the employee's Mac work folder.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fail } from './bridge.mjs';

export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function safeName(name) {
  const base = String(name || '文件').replace(/[\/\\\0]/g, '_').replace(/^\.+/, '').trim().slice(0, 120);
  return base || '文件';
}

function sniffImage(data) {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 6 && ['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (data.length >= 12 && data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

export class Uploads {
  constructor({ stateDir, bridge, now = () => new Date() }) {
    this.dir = path.join(stateDir, 'uploads');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.bridge = bridge;
    this.now = now;
  }

  metaFile(id) { return path.join(this.dir, id + '.json'); }

  async create({ name, mediaType, dataBase64 }) {
    if (typeof dataBase64 !== 'string') throw fail(400, 'INVALID_REQUEST', '上传格式不对');
    const data = Buffer.from(dataBase64, 'base64');
    if (!data.length) throw fail(400, 'INVALID_REQUEST', '文件是空的');
    if (data.length > MAX_UPLOAD_BYTES) throw fail(413, 'UPLOAD_TOO_LARGE', `文件太大（上限 ${MAX_UPLOAD_BYTES / 1048576} MB）`);
    const id = randomUUID();
    const clean = safeName(name);
    const sniffed = sniffImage(data);
    let record;
    if (sniffed && IMAGE_TYPES.has(sniffed)) {
      fs.writeFileSync(path.join(this.dir, id + '.bin'), data, { mode: 0o600 });
      record = { id, kind: 'image', name: clean, size: data.length, mediaType: sniffed };
    } else {
      const day = this.now();
      const stamp = day.toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' });
      const folder = '附件/' + stamp.slice(0, 10);
      const target = folder + '/' + stamp.slice(11, 19).replace(/:/g, '') + '-' + clean;
      await this.bridge.write(target, data);
      record = { id, kind: 'file', name: clean, size: data.length, mediaType: typeof mediaType === 'string' ? mediaType.slice(0, 100) : 'application/octet-stream', macPath: target };
    }
    fs.writeFileSync(this.metaFile(id), JSON.stringify({ ...record, createdAt: Date.now() }), { mode: 0o600 });
    return record;
  }

  get(id) {
    if (!/^[0-9a-f-]{36}$/.test(id)) return null;
    try { return JSON.parse(fs.readFileSync(this.metaFile(id), 'utf8')); } catch { return null; }
  }

  resolve(ids) {
    return ids.map(id => {
      const record = this.get(id);
      if (!record) throw fail(400, 'UPLOAD_MISSING', '附件已失效，请重新上传');
      return record;
    });
  }

  read(id) { return fs.readFileSync(path.join(this.dir, id + '.bin')); }

  prune(maxAgeMs = 7 * 24 * 3600 * 1000) {
    const now = Date.now();
    try {
      for (const name of fs.readdirSync(this.dir)) {
        const file = path.join(this.dir, name);
        if (now - fs.statSync(file).mtimeMs > maxAgeMs) fs.rmSync(file, { force: true });
      }
    } catch {}
  }
}
