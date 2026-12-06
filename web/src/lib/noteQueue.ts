// Reader notes that didn't reach the server (phone offline, Mac folder briefly
// unreachable). Kept in localStorage and sent again in order; the server's
// upsert/remove are idempotent, so sending one twice is harmless.

import { api, ApiError } from './api';
import { loadJSON, saveJSON } from './storage';
import type { DocNote, NoteOp } from './types';

const KEY = 'reader-queue';

export function queued(): NoteOp[] {
  const list = loadJSON<NoteOp[]>(KEY, []);
  return Array.isArray(list) ? list : [];
}

export function enqueue(op: NoteOp): void {
  saveJSON(KEY, [...queued(), op].slice(-500));
}

/** Errors worth retrying later; a 4xx means the note itself was refused. */
export function retryable(err: unknown): boolean {
  return !(err instanceof ApiError) || err.status === 0 || err.status >= 500 || err.status === 408 || err.status === 429;
}

let flushing: Promise<number> | null = null;

/** Sends what's queued; resolves to how many are still waiting. */
export function flushQueue(): Promise<number> {
  if (flushing) return flushing;
  flushing = (async () => {
    let list = queued();
    while (list.length) {
      try {
        await api.saveNote(list[0]);
      } catch (err) {
        if (retryable(err)) break;
      }
      list = queued().slice(1);
      saveJSON(KEY, list.length ? list : null);
    }
    return list.length;
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}

/** Server notes with this document's queued changes applied on top. */
export function withQueued(path: string, notes: DocNote[]): DocNote[] {
  let out = notes;
  for (const op of queued()) {
    if (op.path !== path) continue;
    if (op.remove) out = out.filter((n) => n.id !== op.remove);
    for (const note of [...(op.upserts || []), ...(op.upsert ? [op.upsert] : [])]) {
      out = [...out.filter((n) => n.id !== note.id), note];
    }
  }
  return out;
}

export function pendingFor(path: string): number {
  return queued().filter((op) => op.path === path).length;
}
