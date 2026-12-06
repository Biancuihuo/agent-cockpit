// Small per-employee metadata: titles, archive flags, last model/effort.
import fs from 'node:fs';
import path from 'node:path';

export class Meta {
  constructor(stateDir) {
    this.file = path.join(stateDir, 'meta.json');
    this.data = { version: 1, sessions: {}, imported: false };
    try {
      const value = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (value && typeof value.sessions === 'object') this.data = { ...this.data, ...value };
    } catch {}
    this.timer = null;
  }

  get(id) { return this.data.sessions[id] || {}; }

  update(id, patch) {
    const current = this.data.sessions[id] || {};
    const next = { ...current };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      if (value === null) delete next[key]; else next[key] = value;
    }
    this.data.sessions[id] = next;
    this.save();
    return next;
  }

  save() {
    if (this.timer) return;
    // A failed write (disk full, folder gone) must not take the service down from a timer.
    this.timer = setTimeout(() => { this.timer = null; try { this.flush(); } catch (error) { console.error('meta write failed', error.message); } }, 200);
    this.timer.unref?.();
  }

  flush() {
    const temporary = this.file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(this.data, null, 1), { mode: 0o600 });
    fs.renameSync(temporary, this.file);
  }

  // One-time import of names and archive flags from the old CloudCLI database.
  async importCloudcli(databasePath) {
    if (this.data.imported || !databasePath || !fs.existsSync(databasePath)) return 0;
    let count = 0;
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(databasePath, { readOnly: true });
      try {
        const rows = db.prepare('SELECT provider_session_id, custom_name, isArchived, model, effort, created_at FROM sessions WHERE provider_session_id IS NOT NULL').all();
        for (const row of rows) {
          const id = row.provider_session_id;
          if (typeof id !== 'string') continue;
          const current = this.data.sessions[id] || {};
          this.data.sessions[id] = {
            ...current,
            ...(row.custom_name && !current.title ? { title: String(row.custom_name).slice(0, 200) } : {}),
            ...(row.isArchived ? { archived: true } : {}),
            ...(row.model && !current.model ? { model: row.model } : {}),
            ...(row.effort && !current.effort ? { effort: row.effort } : {}),
            ...(row.created_at && !current.createdAt ? { createdAt: row.created_at } : {}),
          };
          count++;
        }
      } finally { db.close(); }
    } catch (error) {
      console.error('cloudcli import skipped:', error.message);
      return 0;
    }
    this.data.imported = true;
    this.flush();
    return count;
  }
}
