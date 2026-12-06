// Live follow of open conversations (2026-11-04).
//
// Since the session host (claude-vps-bridge/session_host.py) lets VS Code and
// this service share one Claude process, turns can start in another window, or
// with no window at all when background work comes back. Those turns are
// written to the same transcript (~/.claude/projects/<proj>/<sid>.jsonl) but
// never pass through our runs. So for every session a browser is subscribed
// to, follow its transcript file from where the history index ends, turn each
// new complete line into a Message with the same code the history page uses
// (history.lineMessage), and push it as `session_append`.
//
// Skipped: lines our own runs already pushed as `message` events (same uuid),
// our own prompts (the browser shows them from run_started / user_input), and
// everything the history page hides (sidechains, meta lines, …). While one of
// our runs is active a line is held for a short grace period first, because
// the transcript line can land before the run's own event for it.
//
// Only appended bytes are read (never the whole file); a line still being
// written waits until its newline. Sessions nobody is subscribed to are not
// watched. Personal mode also reports the session host's state for the session
// (busy / background tasks / which windows are attached) as `session_host`.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { MAX_LINE_BYTES, lineMessage } from './history.mjs';
import { isDshId } from './dsh.mjs';
import { isAgyId } from './agy.mjs';

const CHUNK = 1024 * 1024;
const POLL_MS = 1000;            // fallback check (fs.watch misses events on some mounts)
const GRACE_MS = 2000;           // hold while our own run is active (its event may still be on the way)
const BATCH = 40;                // messages per frame
const SESSIONS_CHANGED_MS = 5000;  // the list endpoint stats every transcript: refresh it at most this often

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

// The parts of the session host registry the browser shows; null = no live host.
export function hostSummary(raw) {
  if (!raw || typeof raw !== 'object' || raw.closing || !pidAlive(raw.host_pid)) return null;
  const windows = Array.isArray(raw.windows) ? raw.windows.map(item => item?.origin).filter(origin => typeof origin === 'string') : [];
  return { busy: raw.busy === true, turnOpen: raw.turn_open === true,
    backgroundTasks: Math.max(0, Math.floor(Number(raw.background_tasks) || 0)), windows };
}

export class LiveTranscripts {
  constructor({ history, runs, hostDir = null, pollMs = POLL_MS, graceMs = GRACE_MS, logger = console }) {
    this.history = history;
    this.runs = runs;
    this.hostDir = hostDir;
    this.pollMs = pollMs;
    this.graceMs = graceMs;
    this.logger = logger;
    this.watchers = new Map();   // sessionId -> watcher
    runs.watchSubscriptions((kind, client, sessionId) => {
      if (isDshId(sessionId) || isAgyId(sessionId)) return;   // followed by DshLive (dsh.mjs) / AgyLive (agy.mjs)
      if (kind === 'add') this.added(client, sessionId);
      else if (!runs.hasSubscriber(sessionId)) this.stop(sessionId);
    });
  }

  added(client, sessionId) {
    const watcher = this.watchers.get(sessionId);
    if (!watcher) { this.start(sessionId); return; }
    if (watcher.host) client.send({ type: 'session_host', sessionId, host: watcher.host });
  }

  start(sessionId) {
    const w = {
      sessionId, file: this.history.file(sessionId), ready: false, stopped: false,
      pos: 0, lineStart: 0, ino: null, pending: [], pendingBytes: 0, oversize: false,
      reading: false, again: false, fsWatcher: null, timer: null,
      held: [], flushTimer: null, changedAt: 0, changedTimer: null,
      host: null, hostSig: 'null', hostMtime: -1, hostRaw: null, hostChecking: false,
    };
    this.watchers.set(sessionId, w);
    w.timer = setInterval(() => this.tick(w), this.pollMs);
    w.timer.unref?.();
    this.init(w);
    return w;
  }

  // Begin where the history index ends: the browser gets everything before
  // that from GET …/messages (it fetches the newest page after subscribing).
  async init(w) {
    try {
      const index = await this.history.ensureIndex(w.sessionId);
      w.pos = w.lineStart = index.scannedTo;
      w.ino = index.ino;
    } catch (error) {
      if (error.code === 'NOT_FOUND') { w.pos = w.lineStart = 0; w.ino = null; }   // no transcript yet: follow it from its first line
      else {
        // Index unusable: start at the current end rather than re-sending the file.
        try { const info = await fsp.stat(w.file); w.pos = w.lineStart = info.size; w.ino = info.ino; } catch { w.pos = w.lineStart = 0; w.ino = null; }
        this.logger.error?.('live follow: history index failed', w.sessionId, error.message);
      }
    }
    if (w.stopped) return;
    w.pending = []; w.pendingBytes = 0; w.oversize = false;
    w.ready = true;
    this.attachWatch(w);
    this.pump(w);
    this.checkHost(w);
  }

  attachWatch(w) {
    if (w.fsWatcher || w.stopped) return;
    try {
      w.fsWatcher = fs.watch(w.file, { persistent: false }, eventType => {
        if (eventType === 'rename') this.detachWatch(w);   // replaced or removed: the poll re-attaches
        this.pump(w);
      });
      w.fsWatcher.on('error', () => this.detachWatch(w));
    } catch { w.fsWatcher = null; }                      // not there yet / unsupported: the poll covers it
  }

  detachWatch(w) {
    try { w.fsWatcher?.close(); } catch {}
    w.fsWatcher = null;
  }

  tick(w) {
    if (!w.ready || w.stopped) return;
    if (!w.fsWatcher) this.attachWatch(w);
    this.pump(w);
    this.checkHost(w);
  }

  async pump(w) {
    if (!w.ready || w.stopped) return;
    if (w.reading) { w.again = true; return; }
    w.reading = true;
    try {
      do { w.again = false; await this.read(w); } while (w.again && w.ready && !w.stopped);
    } catch (error) {
      if (error.code !== 'ENOENT') this.logger.error?.('live follow: read failed', w.sessionId, error.message);
    } finally { w.reading = false; }
  }

  async read(w) {
    let handle;
    try { handle = await fsp.open(w.file, 'r'); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    const found = [];
    try {
      const info = await handle.stat();
      if ((w.ino !== null && info.ino !== w.ino) || info.size < w.pos) { this.resync(w); return; }
      w.ino = info.ino;
      if (info.size <= w.pos) return;
      const buffer = Buffer.allocUnsafe(Math.min(CHUNK, info.size - w.pos));
      while (w.pos < info.size && !w.stopped) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, info.size - w.pos), w.pos);
        if (!bytesRead) break;
        const view = buffer.subarray(0, bytesRead);
        let cursor = 0;
        while (cursor < bytesRead) {
          const newline = view.indexOf(10, cursor);
          const end = newline === -1 ? bytesRead : newline;
          if (!w.oversize) {
            if (w.pendingBytes + (end - cursor) > MAX_LINE_BYTES) { w.oversize = true; w.pending = []; w.pendingBytes = 0; }
            else if (end > cursor) { w.pending.push(Buffer.from(view.subarray(cursor, end))); w.pendingBytes += end - cursor; }
          }
          if (newline === -1) break;     // the rest of this line is not written yet
          const offset = w.lineStart;
          const length = w.pos + newline - offset;
          const bytes = w.oversize ? null : Buffer.concat(w.pending, w.pendingBytes);
          w.pending = []; w.pendingBytes = 0; w.oversize = false;
          cursor = newline + 1;
          w.lineStart = w.pos + cursor;
          if (bytes !== null && !bytes.length) continue;
          const message = lineMessage(w.sessionId, offset, length, bytes);
          if (message) found.push(message);
        }
        w.pos += bytesRead;
      }
    } finally { await handle.close(); }
    if (found.length && !w.stopped) this.deliver(w, found);
  }

  // The file was replaced or truncated: follow the new one from its end and
  // let the browsers reload the newest page.
  resync(w) {
    this.detachWatch(w);
    w.ready = false;
    w.held = [];
    this.runs.sendToSubscribers(w.sessionId, { type: 'session_append', sessionId: w.sessionId, messages: [], resync: true });
    this.init(w);
  }

  deliver(w, messages) {
    const run = this.runs.runs.get(w.sessionId);
    const due = Date.now() + (run && run.state !== 'finished' ? this.graceMs : 0);
    for (const message of messages) {
      if (this.runs.wasDelivered(w.sessionId, message.id)) continue;
      if (this.runs.takePrompt(w.sessionId, message)) continue;
      w.held.push({ message, due });
    }
    this.flush(w);
  }

  flush(w) {
    clearTimeout(w.flushTimer);
    w.flushTimer = null;
    if (w.stopped) return;
    const now = Date.now();
    const out = [];
    while (w.held.length && w.held[0].due <= now) {
      const { message } = w.held.shift();
      if (!this.runs.wasDelivered(w.sessionId, message.id)) out.push(message);
    }
    for (let i = 0; i < out.length; i += BATCH) {
      this.runs.sendToSubscribers(w.sessionId, { type: 'session_append', sessionId: w.sessionId, messages: out.slice(i, i + BATCH) });
    }
    if (out.length) this.sessionsChanged(w);
    if (w.held.length) {
      w.flushTimer = setTimeout(() => this.flush(w), Math.max(10, w.held[0].due - now));
      w.flushTimer.unref?.();
    }
  }

  // The session list shows the update time: refresh it, at most every few seconds.
  sessionsChanged(w) {
    if (w.changedTimer) return;
    const wait = w.changedAt + SESSIONS_CHANGED_MS - Date.now();
    const send = () => { w.changedTimer = null; w.changedAt = Date.now(); this.runs.broadcast({ type: 'sessions_changed' }); };
    if (wait <= 0) { send(); return; }
    w.changedTimer = setTimeout(send, wait);
    w.changedTimer.unref?.();
  }

  async checkHost(w) {
    if (!this.hostDir || w.hostChecking || w.stopped) return;
    w.hostChecking = true;
    let host = null;
    try {
      const file = path.join(this.hostDir, w.sessionId + '.json');
      try {
        const info = await fsp.stat(file);
        if (info.mtimeMs !== w.hostMtime || !w.hostRaw) {
          w.hostRaw = JSON.parse(await fsp.readFile(file, 'utf8'));
          w.hostMtime = info.mtimeMs;
        }
        host = hostSummary(w.hostRaw);
      } catch { w.hostRaw = null; w.hostMtime = -1; }
      const sig = JSON.stringify(host);
      if (sig !== w.hostSig && !w.stopped) {
        w.hostSig = sig;
        w.host = host;
        this.runs.sendToSubscribers(w.sessionId, { type: 'session_host', sessionId: w.sessionId, host });
      }
    } finally { w.hostChecking = false; }
  }

  stop(sessionId) {
    const w = this.watchers.get(sessionId);
    if (!w) return;
    w.stopped = true;
    clearInterval(w.timer);
    clearTimeout(w.flushTimer);
    clearTimeout(w.changedTimer);
    this.detachWatch(w);
    w.held = [];
    this.watchers.delete(sessionId);
  }

  close() { for (const sessionId of [...this.watchers.keys()]) this.stop(sessionId); }
}
