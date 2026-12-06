// Editing a Markdown file block by block in the reader (owner workspace):
// double-tap a paragraph → its Markdown in a text box → 完成 writes the whole
// file back. Everything here is pure so it can be tested without a browser.

import type { DocBlock } from './markdown';
import { relocate } from './reader';
import type { DocNote } from './types';

/** What a double-tap opened: a top-level block, one item of a top-level list, or (empty file) the end. */
export type EditTarget = { block: number; item?: number } | { append: true };

/** The file as the reader keeps it: LF line ends, BOM kept, plus how to write it back. */
export type DocSource = {
  lf: string;
  eol: '\n' | '\r\n';
  /** SHA-256 (hex) of the bytes as read; the server refuses a save when the file no longer matches. */
  sha: string;
  /** Why this file can't be edited here ('' = it can). */
  readOnly: string;
};

export function toLf(text: string): { lf: string; eol: '\n' | '\r\n' } {
  return { lf: text.replace(/\r\n?/g, '\n'), eol: text.includes('\r\n') ? '\r\n' : '\n' };
}

export function withEol(lf: string, eol: '\n' | '\r\n'): string {
  return eol === '\r\n' ? lf.replace(/\n/g, '\r\n') : lf;
}

export function hex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Source range a target covers. */
export function targetRange(blocks: DocBlock[], target: EditTarget, lf: string): { start: number; end: number } {
  if ('append' in target) return { start: lf.length, end: lf.length };
  const b = blocks[target.block];
  return target.item != null && b.items?.[target.item] ? b.items[target.item] : b;
}

/** The text box shows a block without its trailing line breaks; they go back on save. */
export function splitTrail(raw: string): { shown: string; trail: string } {
  const shown = raw.replace(/\n+$/, '');
  return { shown, trail: raw.slice(shown.length) };
}

export type Splice = { start: number; end: number; insert: string };

/**
 * How the file changes when the target's text becomes `text` ('' deletes it).
 * Deleting a block also takes the blank lines after it (or, for the last block,
 * the ones before it but one), so the file doesn't collect empty lines.
 */
export function editSplice(lf: string, blocks: DocBlock[], target: EditTarget, text: string): Splice {
  const value = text.replace(/\n+$/, '');
  if ('append' in target) {
    if (!value) return { start: lf.length, end: lf.length, insert: '' };
    const lead = lf && !lf.endsWith('\n') ? '\n' : '';
    const gap = (lf.charCodeAt(0) === 0xfeff ? lf.slice(1) : lf).trim() ? '\n' : '';
    return { start: lf.length, end: lf.length, insert: `${lead}${gap}${value}\n` };
  }
  const b = blocks[target.block];
  const items = b.items;
  if (target.item != null && items && items.length > 1 && items[target.item]) {
    const it = items[target.item];
    const { trail } = splitTrail(lf.slice(it.start, it.end));
    if (value) return { start: it.start, end: it.end, insert: value + trail };
    // The last item ends without a line break of its own: take the one before it.
    const start = target.item === items.length - 1 && lf[it.start - 1] === '\n' ? it.start - 1 : it.start;
    return { start, end: it.end, insert: '' };
  }
  const { trail } = splitTrail(lf.slice(b.start, b.end));
  if (value) return { start: b.start, end: b.end, insert: value + trail };
  const next = blocks[target.block + 1];
  const prev = blocks[target.block - 1];
  if (next?.type === 'space') return { start: b.start, end: next.end, insert: '' };
  if (!next && prev?.type === 'space') return { start: prev.start + 1, end: b.end, insert: '' };
  return { start: b.start, end: b.end, insert: '' };
}

export function applySplice(lf: string, s: Splice): string {
  return lf.slice(0, s.start) + s.insert + lf.slice(s.end);
}

/**
 * The file changed elsewhere while the block was being edited: put the same
 * change on the new text when the old block is still there, exactly once.
 */
export function rebase(latest: string, oldRaw: string, insert: string): { text: string; at: number } | null {
  if (!oldRaw) return null;
  const at = latest.indexOf(oldRaw);
  if (at < 0 || latest.indexOf(oldRaw, at + 1) >= 0) return null;
  return { text: latest.slice(0, at) + insert + latest.slice(at + oldRaw.length), at };
}

function occurrences(hay: string, needle: string): number[] {
  const out: number[] = [];
  for (let i = hay.indexOf(needle); i !== -1 && out.length < 200; i = hay.indexOf(needle, i + 1)) out.push(i);
  return out;
}

/**
 * Where the caret goes in a block's Markdown, given the rendered text before and
 * after the tapped point: after the longest tail of `before` found in the source
 * (or before the longest head of `after`), the copy nearest the same relative place.
 */
export function sourceCaret(source: string, before: string, after: string): number {
  const total = before.length + after.length;
  const expected = total ? Math.round((source.length * before.length) / total) : source.length;
  const nearest = (list: number[], shift: number) =>
    list.reduce((best, i) => (Math.abs(i + shift - expected) < Math.abs(best + shift - expected) ? i : best), list[0]) + shift;
  let tail = { len: 0, at: -1 };
  for (let n = Math.min(before.length, 24); n >= 1; n--) {
    const piece = before.slice(-n);
    if (!piece.trim()) continue;
    const hits = occurrences(source, piece);
    if (hits.length) {
      tail = { len: n, at: nearest(hits, n) };
      break;
    }
  }
  let head = { len: 0, at: -1 };
  for (let n = Math.min(after.length, 24); n >= 1; n--) {
    const piece = after.slice(0, n);
    if (!piece.trim()) continue;
    const hits = occurrences(source, piece);
    if (hits.length) {
      head = { len: n, at: nearest(hits, 0) };
      break;
    }
  }
  if (tail.len && tail.len >= head.len) return tail.at;
  if (head.len) return head.at;
  return before ? source.length : 0;
}

/** The one stretch of text that differs (common head and tail stripped). */
export type TextChange = { at: number; oldEnd: number; newEnd: number };

export function textChange(a: string, b: string): TextChange {
  const max = Math.min(a.length, b.length);
  let p = 0;
  while (p < max && a.charCodeAt(p) === b.charCodeAt(p)) p++;
  let s = 0;
  while (s < max - p && a.charCodeAt(a.length - 1 - s) === b.charCodeAt(b.length - 1 - s)) s++;
  return { at: p, oldEnd: a.length - s, newEnd: b.length - s };
}

/** A highlight's range after the change, or null when the text under it was rewritten. */
export function mapRange(c: TextChange, start: number, end: number): { start: number; end: number } | null {
  const d = c.newEnd - c.oldEnd;
  if (end <= c.at) return { start, end };
  if (start >= c.oldEnd) return { start: start + d, end: end + d };
  if (start <= c.at && end >= c.oldEnd) return { start, end: end + d }; // the change sits inside it
  if (start < c.at) return { start, end: c.at }; // its end was rewritten: keep the head
  if (end > c.oldEnd) return { start: c.newEnd, end: end + d }; // its start was rewritten: keep the tail
  return null;
}

function shift(c: TextChange, p: number): number {
  return p <= c.at ? p : p >= c.oldEnd ? p + c.newEnd - c.oldEnd : c.at;
}

/** Equal / deleted / inserted runs turning one text into another. */
export type DiffOp = { op: 'eq' | 'del' | 'ins'; len: number };

/**
 * Character diff (Myers) of the stretch that changed; null when the change is
 * too big to diff cheaply. Several small fixes in one paragraph stay separate,
 * so a highlight between them keeps exactly its words.
 */
export function diffOps(a: string, b: string, maxD = 400): DiffOp[] | null {
  const c = textChange(a, b);
  const x0 = a.slice(c.at, c.oldEnd);
  const y0 = b.slice(c.at, c.newEnd);
  const n = x0.length;
  const m = y0.length;
  const mid: DiffOp[] = [];
  if (!n || !m) {
    if (n) mid.push({ op: 'del', len: n });
    if (m) mid.push({ op: 'ins', len: m });
  } else {
    if (n + m > 40000) return null;
    const size = 2 * maxD + 3;
    const off = maxD + 1;
    const v = new Int32Array(size);
    const trace: Int32Array[] = [];
    let found = -1;
    for (let d = 0; d <= maxD && found < 0; d++) {
      trace.push(v.slice());
      for (let k = -d; k <= d; k += 2) {
        let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
        let y = x - k;
        while (x < n && y < m && x0.charCodeAt(x) === y0.charCodeAt(y)) {
          x++;
          y++;
        }
        v[off + k] = x;
        if (x >= n && y >= m) {
          found = d;
          break;
        }
      }
    }
    if (found < 0) return null;
    // Walk back from the end, collecting runs in reverse.
    const rev: DiffOp['op'][] = [];
    let x = n;
    let y = m;
    for (let d = found; d > 0; d--) {
      const pv = trace[d];
      const k = x - y;
      const prevK = k === -d || (k !== d && pv[off + k - 1] < pv[off + k + 1]) ? k + 1 : k - 1;
      const prevX = pv[off + prevK];
      const prevY = prevX - prevK;
      while (x > prevX && y > prevY) {
        rev.push('eq');
        x--;
        y--;
      }
      if (x === prevX) {
        rev.push('ins');
        y--;
      } else {
        rev.push('del');
        x--;
      }
    }
    while (x > 0 && y > 0) {
      rev.push('eq');
      x--;
      y--;
    }
    for (let i = rev.length - 1; i >= 0; i--) {
      const last = mid[mid.length - 1];
      if (last && last.op === rev[i]) last.len++;
      else mid.push({ op: rev[i], len: 1 });
    }
  }
  const out: DiffOp[] = [];
  if (c.at) out.push({ op: 'eq', len: c.at });
  out.push(...mid);
  if (a.length - c.oldEnd) out.push({ op: 'eq', len: a.length - c.oldEnd });
  return out;
}

/**
 * Where a position of the old text lands in the new one. A highlight's start
 * goes after text inserted right at it, its end before, so neighbours' new
 * words don't join it; inside a deleted run both land where it was.
 */
export function mapPos(ops: DiffOp[], p: number, side: 'start' | 'end'): number {
  let o = 0;
  let nn = 0;
  for (const { op, len } of ops) {
    if (op === 'eq') {
      if (p < o + len || (p === o + len && side === 'end')) return nn + (p - o);
      o += len;
      nn += len;
    } else if (op === 'del') {
      if (p < o + len) return nn;
      o += len;
    } else {
      if (p === o && side === 'end') return nn;
      nn += len;
    }
  }
  return nn + (p - o);
}

export type Placed = { note: DocNote; start: number; end: number };

/**
 * Highlights after an edit: moved with the text around them, stretched when
 * words were added inside, cut when part of them was deleted. Returns only the
 * notes that changed; a highlight whose words are all gone stays as it was
 * (the notes list shows it as lost).
 */
export function remapNotes(oldFull: string, newFull: string, placed: Placed[]): DocNote[] {
  if (oldFull === newFull) return [];
  const c = textChange(oldFull, newFull);
  const ops = diffOps(oldFull, newFull);
  const out: DocNote[] = [];
  for (const { note, start, end } of placed) {
    let range = ops ? { start: mapPos(ops, start, 'start'), end: mapPos(ops, end, 'end') } : mapRange(c, start, end);
    let text = range && range.end > range.start ? newFull.slice(range.start, range.end) : '';
    if (!range || !text.trim()) {
      // Its words went away here; maybe they now sit somewhere else.
      const guess = shift(c, start);
      const again = relocate(newFull, { start: guess, end: guess + note.text.length, text: note.text });
      if (!again) continue;
      range = again;
      text = note.text;
    }
    if (range.start === note.start && range.end === note.end && text === note.text) continue;
    out.push({ ...note, start: range.start, end: range.end, text });
  }
  return out;
}

/** Whether a reader path can be written: inside the work folder (relative paths are). */
export function insideWorkFolder(path: string, workFolder: string | undefined): boolean {
  if (!path.startsWith('/')) return !path.split('/').includes('..');
  return !!workFolder && path.startsWith(workFolder.replace(/\/$/, '') + '/') && !path.split('/').includes('..');
}
