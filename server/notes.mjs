// Reading notes on Mac Markdown files (owner mode only): the highlights and
// thoughts made in the web reader. One JSON file per document under
// <work folder>/.cc-notes/; the Mac inbox collector (ip-inbox-collector, source
// "doc") sends them to the 收集箱. Positions are character offsets into the
// rendered text of the document plus the quoted text, so the reader can find a
// highlight again after the file was edited.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fail, withTimeout } from './bridge.mjs';

export const NOTES_DIR = '.cc-notes';
const MAX_NOTES = 2000;
const MAX_QUOTE = 5000;
const MAX_NOTE = 5000;
const MAX_OFFSET = 50_000_000;
const ID = /^[A-Za-z0-9_-]{6,64}$/;
const MARKDOWN = /\.(md|markdown)$/i;

const str = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
const int = value => (Number.isInteger(value) ? value : NaN);

export class DocNotes {
  constructor({ root, bridge, allowExtraPath = null }) {
    this.root = path.resolve(root);
    this.dir = path.join(this.root, NOTES_DIR);
    this.bridge = bridge;
    this.allowExtraPath = allowExtraPath;
    this.locks = new Map();
  }

  docPath(value) {
    if (typeof value !== 'string' || !value) throw fail(400, 'INVALID_PATH', '缺少文件路径');
    const abs = this.allowExtraPath?.(value) ? path.posix.normalize(value) : this.bridge.resolveRead(value).abs;
    if (!MARKDOWN.test(abs)) throw fail(400, 'NOT_MARKDOWN', '只有 Markdown 文件能做笔记');
    return abs;
  }

  fileFor(abs) { return path.join(this.dir, createHash('sha1').update(abs).digest('hex').slice(0, 20) + '.json'); }

  // A file that can't be read is an error, never an empty document: writing over it would lose notes.
  async load(abs) {
    let raw;
    try { raw = await withTimeout(fsp.readFile(this.fileFor(abs), 'utf8'), 15000); }
    catch (error) {
      if (error.code === 'ENOENT') return { version: 1, path: abs, title: '', notes: [] };
      if (error.status) throw error;
      throw fail(503, 'NOTES_UNAVAILABLE', '笔记暂时读不到，请稍后再试');
    }
    let doc;
    try { doc = JSON.parse(raw); } catch { throw fail(500, 'NOTES_CORRUPT', '这份笔记文件损坏了，没有改动它'); }
    if (!doc || !Array.isArray(doc.notes)) throw fail(500, 'NOTES_CORRUPT', '这份笔记文件损坏了，没有改动它');
    return { version: 1, ...doc, path: abs };
  }

  async save(doc) {
    const file = this.fileFor(doc.path);
    await withTimeout(fsp.mkdir(this.dir, { recursive: true }), 15000);
    const temporary = path.join(this.dir, `.${path.basename(file)}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
    await withTimeout(fsp.writeFile(temporary, JSON.stringify(doc, null, 1) + '\n'), 30000);
    await withTimeout(fsp.rename(temporary, file), 15000);
  }

  // One document at a time, so two quick edits (or two devices) never overwrite each other.
  async locked(abs, fn) {
    const previous = this.locks.get(abs) || Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    this.locks.set(abs, next);
    try { return await next; } finally { if (this.locks.get(abs) === next) this.locks.delete(abs); }
  }

  async get(value) {
    const abs = this.docPath(value);
    const doc = await this.load(abs);
    return { path: abs, notes: doc.notes };
  }

  /**
   * body: { path, title?, upsert?: note, upserts?: note[], remove?: id }. All idempotent, so the web can retry them.
   * upserts: several notes at once — after the reader edited the file, the highlights whose text moved or changed.
   */
  async apply(body) {
    if (!body || typeof body !== 'object') throw fail(400, 'INVALID_REQUEST', '请求格式不对');
    const abs = this.docPath(body.path);
    if (body.upserts !== undefined && (!Array.isArray(body.upserts) || body.upserts.length > MAX_NOTES)) throw fail(400, 'INVALID_NOTE', '笔记格式不对');
    const upserts = [...(body.upserts || []).map(clean), ...(body.upsert ? [clean(body.upsert)] : [])];
    const remove = typeof body.remove === 'string' ? body.remove : null;
    if (!upserts.length && !remove) throw fail(400, 'INVALID_REQUEST', '没有要保存的笔记');
    return this.locked(abs, async () => {
      const doc = await this.load(abs);
      const now = Date.now();
      let notes = doc.notes.filter(note => note && typeof note.id === 'string');
      if (remove) notes = notes.filter(note => note.id !== remove);
      for (const upsert of upserts) {
        const index = notes.findIndex(note => note.id === upsert.id);
        if (index >= 0) {
          notes[index] = { ...notes[index], ...upsert, createdAt: notes[index].createdAt || upsert.createdAt || now, updatedAt: now };
        } else {
          if (notes.length >= MAX_NOTES) throw fail(413, 'TOO_MANY_NOTES', '这个文件的笔记太多了');
          notes.push({ ...upsert, createdAt: upsert.createdAt || now, updatedAt: now });
        }
      }
      notes.sort((a, b) => a.start - b.start || a.createdAt - b.createdAt);
      const title = str(body.title, 200).trim();
      const next = { version: 1, path: abs, title: title || doc.title || path.basename(abs).replace(MARKDOWN, ''), updatedAt: now, notes };
      await this.save(next);
      return { path: abs, notes };
    });
  }
}

function clean(value) {
  if (!value || typeof value !== 'object') throw fail(400, 'INVALID_NOTE', '笔记格式不对');
  const id = typeof value.id === 'string' && ID.test(value.id) ? value.id : null;
  const start = int(value.start);
  const end = int(value.end);
  if (!id || !(start >= 0) || !(end > start) || end > MAX_OFFSET) throw fail(400, 'INVALID_NOTE', '笔记格式不对');
  const text = str(value.text, MAX_QUOTE);
  const note = str(value.note, MAX_NOTE).trim();
  if (!text.trim() && !note) throw fail(400, 'INVALID_NOTE', '笔记是空的');
  // marker: 划线 (may carry a thought); thought: 写想法 on text that wasn't highlighted.
  const style = value.style === 'thought' ? 'thought' : 'marker';
  if (style === 'thought' && !note) throw fail(400, 'INVALID_NOTE', '想法是空的');
  const out = { id, start, end, text, note, style, section: str(value.section, 200).trim() };
  // A note saved later from the offline queue keeps the time it was written.
  const created = Number(value.createdAt);
  if (Number.isFinite(created) && created > Date.now() - 400 * 86400000 && created < Date.now() + 60000) out.createdAt = Math.round(created);
  return out;
}
