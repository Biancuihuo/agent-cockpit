// Text selection and highlights for the Markdown reader, touch-friendly long-press selection without system callout conflicts
// (8-Tools/zt-reader/static/reader.js): long-press picks a word, two handles
// extend it, a finger that moves after the long press cancels it and scrolls
// as usual, a tap on a highlight opens its menu. The browser's own selection is
// switched off (CSS) so iOS never paints the whole page blue.
//
// Positions are character offsets into the rendered text (the text nodes of
// the content element, in order), plus the quoted text so a highlight can be
// found again after the file changed.

const LONG_PRESS_MS = 420;
const MOVE_SLOP = 10;
// Two taps this close in time and place are a double tap (edit the paragraph).
const DOUBLE_TAP_MS = 350;
const DOUBLE_TAP_SLOP = 32;
// Mouse events a touch screen sends after a tap (iOS, Android) are not a second, mouse tap.
const GHOST_MOUSE_MS = 800;

export type Box = { left: number; top: number; right: number; bottom: number };
export type Mark = { id: string; start: number; end: number; text: string; note?: string; style: 'marker' | 'thought' };
export type Selected = { start: number; end: number; text: string; box: Box };

type Index = { nodes: Text[]; starts: number[]; length: number; lookup: Map<Text, number> };
type Hit = { offset: number; node: Node; local: number };

export type EngineOptions = {
  onSelect: (sel: Selected | null) => void;
  onTapMark: (mark: Mark, box: Box) => void;
  onTapLink: (link: HTMLAnchorElement) => void;
  onTapImage: (img: HTMLImageElement) => void;
  onTapBlank: () => void;
  /**
   * Double tap (or double click) on the document. When set, a single tap waits
   * DOUBLE_TAP_MS before it toggles the bars or opens a highlight's menu, so a
   * double tap does neither; links and images still open on the first tap.
   * iOS never sends the second tap of a double tap as touch events: it sends a
   * dblclick, and only when the first tap's touchend wasn't cancelled. So with
   * this set, taps are not cancelled; the browser's own clicks are swallowed instead.
   */
  onDoubleTap?: (x: number, y: number, target: Element | null) => void;
  /** A menu, sheet or editor is open: a tap closes it instead of acting on the text. */
  isBlocked: () => boolean;
};

function indexText(root: HTMLElement): Index {
  const nodes: Text[] = [];
  const starts: number[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let pos = 0;
  let n: Node | null;
  while ((n = walker.nextNode())) {
    nodes.push(n as Text);
    starts.push(pos);
    pos += (n as Text).data.length;
  }
  const lookup = new Map<Text, number>();
  nodes.forEach((node, i) => lookup.set(node, i));
  return { nodes, starts, length: pos, lookup };
}

function nodeAt(index: Index, offset: number): number {
  let lo = 0;
  let hi = index.nodes.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (index.starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function locate(index: Index, offset: number): [Text, number] | null {
  if (!index.nodes.length) return null;
  if (offset >= index.length) {
    const last = index.nodes[index.nodes.length - 1];
    return [last, last.data.length];
  }
  const i = nodeAt(index, offset);
  return [index.nodes[i], offset - index.starts[i]];
}

function offsetOf(index: Index, node: Node, local: number): number | null {
  if (node.nodeType === Node.TEXT_NODE) {
    const i = index.lookup.get(node as Text);
    if (i === undefined) return null;
    return index.starts[i] + Math.min(local, (node as Text).data.length);
  }
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  const target = node.childNodes[local];
  let t: Node | null;
  while ((t = walker.nextNode())) {
    if (!target || target === t || target.contains(t) || target.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING) {
      const i = index.lookup.get(t as Text);
      if (i !== undefined) return index.starts[i];
    }
  }
  return index.length;
}

/** Client rects of a span of text: text nodes only, never the whole paragraph box. */
function textRects(index: Index, start: number, end: number): DOMRect[] {
  const out: DOMRect[] = [];
  if (end <= start || !index.nodes.length) return out;
  const r = document.createRange();
  for (let i = nodeAt(index, start); i < index.nodes.length && index.starts[i] < end; i++) {
    const node = index.nodes[i];
    const a = Math.max(0, start - index.starts[i]);
    const b = Math.min(node.data.length, end - index.starts[i]);
    if (b <= a) continue;
    r.setStart(node, a);
    r.setEnd(node, b);
    for (const rect of r.getClientRects()) out.push(rect);
  }
  return out;
}

function charRect(index: Index, offset: number): DOMRect | null {
  // Whitespace may have no box: look a few characters further.
  for (let o = offset; o < Math.min(index.length, offset + 40); o++) {
    const loc = locate(index, o);
    if (!loc) return null;
    const [node, local] = loc;
    if (local >= node.data.length) continue;
    const r = document.createRange();
    r.setStart(node, local);
    r.setEnd(node, local + 1);
    const rects = r.getClientRects();
    if (rects.length && (rects[0].width || rects[0].height)) return rects[0];
  }
  return null;
}

function caretAt(x: number, y: number): [Node, number] | null {
  const d = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  if (d.caretRangeFromPoint) {
    const r = d.caretRangeFromPoint(x, y);
    return r ? [r.startContainer, r.startOffset] : null;
  }
  if (d.caretPositionFromPoint) {
    const p = d.caretPositionFromPoint(x, y);
    return p ? [p.offsetNode, p.offset] : null;
  }
  return null;
}

/** Neighbouring rects on one line become one, so a highlight doesn't break up. */
export function mergeRects(list: ArrayLike<Box>): Box[] {
  const rects = Array.from(list)
    .filter((r) => r.right - r.left > 0.5 && r.bottom - r.top > 0.5)
    .map((r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }));
  rects.sort((a, b) => (Math.abs(a.top - b.top) < 3 ? a.left - b.left : a.top - b.top));
  const out: Box[] = [];
  for (const r of rects) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.top - r.top) < 4 && Math.abs(last.bottom - r.bottom) < 4 && r.left - last.right < 6) {
      last.right = Math.max(last.right, r.right);
      last.top = Math.min(last.top, r.top);
      last.bottom = Math.max(last.bottom, r.bottom);
    } else if (!last || !(r.left >= last.left && r.right <= last.right && r.top >= last.top - 1 && r.bottom <= last.bottom + 1)) {
      out.push(r);
    }
  }
  return out;
}

let segmenter: Intl.Segmenter | null = null;
function wordAround(text: string, i: number): [number, number] {
  try {
    segmenter = segmenter || new Intl.Segmenter('zh-CN', { granularity: 'word' });
    for (const seg of segmenter.segment(text)) {
      if (i >= seg.index && i < seg.index + seg.segment.length) {
        if (seg.isWordLike === false && seg.segment.trim()) return [i, i + 1];
        return [seg.index, seg.index + seg.segment.length];
      }
    }
  } catch {
    /* old browser */
  }
  return [i, Math.min(text.length, i + 1)];
}

/** A highlight whose text moved (file edited): the occurrence nearest to where it was. */
export function relocate(full: string, mark: { start: number; end: number; text: string }): { start: number; end: number } | null {
  if (!mark.text) return null;
  if (full.slice(mark.start, mark.end) === mark.text) return { start: mark.start, end: mark.end };
  let best = -1;
  let bestDist = Infinity;
  let i = full.indexOf(mark.text);
  while (i !== -1) {
    const d = Math.abs(i - mark.start);
    if (d < bestDist) {
      best = i;
      bestDist = d;
    }
    i = full.indexOf(mark.text, i + 1);
  }
  return best >= 0 ? { start: best, end: best + mark.text.length } : null;
}

function isHeadingLike(el: Element): boolean {
  if (/^H[1-6]$/.test(el.tagName)) return true;
  // Lectures use a bold-only paragraph as a sub-heading.
  if (el.tagName !== 'P' || el.children.length !== 1) return false;
  const only = el.firstElementChild!;
  return (only.tagName === 'STRONG' || only.tagName === 'B') && (el.textContent || '').trim() === (only.textContent || '').trim();
}

type Touch1 = { id: number; x: number; y: number; t: number; mode: null | 'select' | 'scroll' };

/** Menus drawn inside the document (data-reader-ui) handle their own taps. */
const onReaderUi = (e: Event) => !!(e.target as Element | null)?.closest?.('[data-reader-ui]');

export class ReaderEngine {
  private index: Index = { nodes: [], starts: [], length: 0, lookup: new Map() };
  private full = '';
  private marks: Mark[] = [];
  private placed = new Map<string, { start: number; end: number }>();
  private sel: { start: number; end: number; anchor: number } | null = null;
  private touch: Touch1 | null = null;
  private pressTimer: ReturnType<typeof setTimeout> | undefined;
  private dragHandle: 'start' | 'end' | null = null;
  private mouse: { x: number; y: number; selecting: boolean; blocked: boolean } | null = null;
  private handles: HTMLElement[];
  private lastTap: { x: number; y: number; t: number } | null = null;
  private tapTimer: ReturnType<typeof setTimeout> | undefined;
  private lastTouchEnd = 0;
  private lastDouble = 0;
  private lastBlockedTap = 0;
  private raf = 0;
  private cleanup: Array<() => void> = [];

  constructor(
    private wrap: HTMLElement,
    private content: HTMLElement,
    private markLayer: HTMLElement,
    private uiLayer: HTMLElement,
    private opts: EngineOptions,
  ) {
    this.handles = ['start', 'end'].map((k) => {
      const h = document.createElement('div');
      h.className = `rdr-handle rdr-handle-${k}`;
      uiLayer.append(h);
      return h;
    });
    this.bind();
  }

  destroy(): void {
    clearTimeout(this.pressTimer);
    clearTimeout(this.tapTimer);
    cancelAnimationFrame(this.raf);
    this.cleanup.forEach((fn) => fn());
    this.handles.forEach((h) => h.remove());
  }

  /** Call after the content's HTML changed. */
  reindex(): void {
    this.index = indexText(this.content);
    this.full = this.index.nodes.map((n) => n.data).join('');
    this.sel = null;
    this.placed.clear();
    this.render();
  }

  get text(): string {
    return this.full;
  }

  setMarks(list: Mark[]): void {
    this.marks = list;
    this.placed.clear();
    this.render();
  }

  /** Where a mark sits in the current text, or null when its text is gone. */
  placeOf(mark: Mark): { start: number; end: number } | null {
    const cached = this.placed.get(mark.id);
    if (cached && this.full.slice(cached.start, cached.end) === mark.text) return cached;
    const where = relocate(this.full, mark);
    if (where) this.placed.set(mark.id, where);
    return where;
  }

  renderSoon(): void {
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(() => this.render());
  }

  private relBoxes(start: number, end: number): Box[] {
    const base = this.wrap.getBoundingClientRect();
    return mergeRects(textRects(this.index, start, end)).map((r) => ({
      left: r.left - base.left,
      top: r.top - base.top,
      right: r.right - base.left,
      bottom: r.bottom - base.top,
    }));
  }

  /** Bounding box of a span, relative to the document wrapper (for menus). */
  boxOf(start: number, end: number): Box | null {
    const rects = this.relBoxes(start, end);
    if (!rects.length) return null;
    return {
      left: Math.min(...rects.map((r) => r.left)),
      right: Math.max(...rects.map((r) => r.right)),
      top: rects[0].top,
      bottom: rects[rects.length - 1].bottom,
    };
  }

  render(): void {
    const frag = document.createDocumentFragment();
    const add = (cls: string, r: Box) => {
      const d = document.createElement('div');
      d.className = cls;
      d.style.left = `${r.left}px`;
      d.style.top = `${r.top}px`;
      d.style.width = `${r.right - r.left}px`;
      d.style.height = `${r.bottom - r.top}px`;
      frag.append(d);
    };
    for (const m of this.marks) {
      const at = this.placeOf(m);
      if (!at) continue;
      const rects = this.relBoxes(at.start, at.end);
      rects.forEach((r) => add(`mk mk-${m.style}`, r));
      if (m.note && m.style === 'marker' && rects.length) {
        const last = rects[rects.length - 1];
        add('mk-note-badge', { left: last.right, right: last.right + 14, top: last.top - 2, bottom: last.top + 10 });
      }
    }
    if (this.sel) this.relBoxes(this.sel.start, this.sel.end).forEach((r) => add('mk-sel', r));
    this.markLayer.replaceChildren(frag);
    if (this.sel && !this.dragHandle) this.placeHandles();
  }

  flash(start: number, end: number): void {
    for (const r of this.relBoxes(start, end)) {
      const d = document.createElement('div');
      d.className = 'mk-flash';
      Object.assign(d.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.right - r.left}px`, height: `${r.bottom - r.top}px` });
      this.uiLayer.append(d);
      setTimeout(() => d.remove(), 1600);
    }
  }

  /** Viewport y of a character (for scrolling to a note or restoring the reading place). */
  clientTopOf(offset: number): number | null {
    return charRect(this.index, offset)?.top ?? null;
  }

  /** The first character at a viewport point; used to remember the reading place. */
  offsetNear(x: number, y: number): number | null {
    return this.offsetAtPoint(x, y)?.offset ?? null;
  }

  /** The heading (or bold-only paragraph) a position sits under, for the inbox card. */
  sectionAt(offset: number): string {
    const loc = locate(this.index, offset);
    if (!loc) return '';
    const node = loc[0];
    let found = '';
    for (const el of this.content.querySelectorAll('h1, h2, h3, h4, h5, h6, p')) {
      if (!isHeadingLike(el)) continue;
      if (el.contains(node) || el.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) found = el.textContent || '';
      else break;
    }
    return found.trim().replace(/\s+/g, ' ').slice(0, 80);
  }

  /** The text offset at a viewport point (the caret position there), or null off the text. */
  offsetAt(x: number, y: number): number | null {
    return this.offsetAtPoint(x, y)?.offset ?? null;
  }

  /** The stretch of the document text inside an element, or null when it has none. */
  spanOf(el: Element): { start: number; end: number } | null {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let first = -1;
    let last = -1;
    let n: Node | null;
    while ((n = walker.nextNode())) {
      const i = this.index.lookup.get(n as Text);
      if (i === undefined) continue;
      if (first < 0) first = i;
      last = i;
    }
    if (first < 0) return null;
    return { start: this.index.starts[first], end: this.index.starts[last] + this.index.nodes[last].data.length };
  }

  markAt(offset: number): Mark | null {
    // The most recent one wins when highlights overlap.
    for (let i = this.marks.length - 1; i >= 0; i--) {
      const at = this.placeOf(this.marks[i]);
      if (at && offset >= at.start && offset < at.end) return this.marks[i];
    }
    return null;
  }

  // ---------------------------------------------------------------- selection

  private offsetAtPoint(x: number, y: number): Hit | null {
    const caret = caretAt(x, y);
    if (caret && this.content.contains(caret[0]) && caret[0].nodeType === Node.TEXT_NODE) {
      const off = offsetOf(this.index, caret[0], caret[1]);
      const r = off == null ? null : charRect(this.index, off);
      // Safari can return a caret far away for unselectable text; measure instead when it does.
      if (off != null && r && Math.abs((r.top + r.bottom) / 2 - y) < r.height * 1.5 + 4) {
        return { offset: off, node: caret[0], local: caret[1] };
      }
    }
    return this.measureHit(x, y);
  }

  private measureHit(x: number, y: number): Hit | null {
    let target = document.elementFromPoint(x, y);
    if (!target || !this.content.contains(target)) return null;
    while (target !== this.content && target.parentElement && !(target.textContent || '').trim()) target = target.parentElement;
    const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
    const r = document.createRange();
    let best: Hit | null = null;
    let bestD = Infinity;
    let n: Node | null;
    let budget = 6000;
    while ((n = walker.nextNode()) && budget > 0) {
      const t = n as Text;
      budget -= t.data.length;
      const i = this.index.lookup.get(t);
      if (i === undefined) continue;
      for (let k = 0; k < t.data.length; k++) {
        r.setStart(t, k);
        r.setEnd(t, k + 1);
        const rect = r.getBoundingClientRect();
        if (!rect.width && !rect.height) continue;
        const dy = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0;
        const dx = x < rect.left ? rect.left - x : x > rect.right ? x - rect.right : 0;
        const d = dy * 4 + dx;
        if (d < bestD) {
          bestD = d;
          best = { offset: this.index.starts[i] + k, node: t, local: k };
          if (d === 0) return best;
        }
      }
    }
    return best;
  }

  /**
   * The character under the finger. A caret sits between two characters, so a
   * press on the right half of one reports the next: try both.
   */
  private charUnder(hit: Hit, x: number, y: number, slop: number): Hit | null {
    for (const o of [hit.offset, hit.offset - 1]) {
      if (o < 0) continue;
      const r = charRect(this.index, o);
      if (r && x >= r.left - slop && x <= r.right + slop && y >= r.top - slop && y <= r.bottom + slop) {
        return o === hit.offset ? hit : { offset: o, node: hit.node, local: hit.local - 1 };
      }
    }
    return null;
  }

  private startSelection(x: number, y: number): boolean {
    const found = this.offsetAtPoint(x, y);
    // A press in the margin beside the text is not a long press on a word.
    const hit = found && this.charUnder(found, x, y, 8);
    if (!hit) return false;
    let start = hit.offset;
    let end = hit.offset + 1;
    if (hit.node.nodeType === Node.TEXT_NODE && hit.local >= 0) {
      const data = (hit.node as Text).data;
      if (!data.trim()) return false;
      const [a, b] = wordAround(data, Math.min(hit.local, data.length - 1));
      const base = hit.offset - hit.local;
      start = base + a;
      end = base + b;
    }
    if (end > this.index.length) return false;
    this.sel = { start, end, anchor: start };
    this.render();
    navigator.vibrate?.(8);
    return true;
  }

  private extendSelection(x: number, y: number, which: 'start' | 'end' | null): void {
    if (!this.sel) return;
    const hit = this.offsetAtPoint(x, y);
    if (!hit) return;
    const o = hit.offset;
    if (which === 'start') this.sel.start = Math.min(o, this.sel.end - 1);
    else if (which === 'end') this.sel.end = Math.max(o + 1, this.sel.start + 1);
    else {
      const a = this.sel.anchor;
      if (o >= a) {
        this.sel.start = a;
        this.sel.end = Math.max(o + 1, a + 1);
      } else {
        this.sel.start = o;
        this.sel.end = a + 1;
      }
    }
    this.sel.end = Math.min(this.sel.end, this.index.length);
    this.render();
    this.placeHandles();
    this.opts.onSelect(null);
  }

  private placeHandles(): void {
    const rects = this.sel ? this.relBoxes(this.sel.start, this.sel.end) : [];
    const [hs, he] = this.handles;
    if (!rects.length) {
      hs.style.display = he.style.display = 'none';
      return;
    }
    const first = rects[0];
    const last = rects[rects.length - 1];
    hs.style.display = he.style.display = 'block';
    hs.style.transform = `translate(${first.left}px, ${first.top}px)`;
    hs.style.height = `${first.bottom - first.top}px`;
    he.style.transform = `translate(${last.right}px, ${last.top}px)`;
    he.style.height = `${last.bottom - last.top}px`;
  }

  private announce(): void {
    if (!this.sel) return;
    const box = this.boxOf(this.sel.start, this.sel.end);
    if (!box) return;
    const text = this.full.slice(this.sel.start, this.sel.end);
    if (!text.trim()) {
      this.clearSelection();
      return;
    }
    this.placeHandles();
    this.opts.onSelect({ start: this.sel.start, end: this.sel.end, text, box });
  }

  clearSelection(): void {
    if (!this.sel) return;
    this.sel = null;
    this.handles.forEach((h) => (h.style.display = 'none'));
    this.render();
    this.opts.onSelect(null);
  }

  // ---------------------------------------------------------------- gestures

  private listen<K extends keyof HTMLElementEventMap>(
    target: HTMLElement | Window,
    type: K,
    fn: (e: HTMLElementEventMap[K]) => void,
    options?: AddEventListenerOptions,
  ): void {
    target.addEventListener(type, fn as EventListener, options);
    this.cleanup.push(() => target.removeEventListener(type, fn as EventListener, options));
  }

  private bind(): void {
    const w = this.wrap;
    this.listen(w, 'touchstart', (e) => this.touchStart(e), { passive: false });
    this.listen(w, 'touchmove', (e) => this.touchMove(e), { passive: false });
    this.listen(w, 'touchend', (e) => this.touchEnd(e), { passive: false });
    this.listen(w, 'touchcancel', () => {
      clearTimeout(this.pressTimer);
      this.touch = null;
      this.dragHandle = null;
    });
    this.handles.forEach((h, i) => {
      const grab = (e: Event) => {
        e.preventDefault();
        e.stopPropagation();
        this.dragHandle = i === 0 ? 'start' : 'end';
      };
      this.listen(h, 'touchstart', grab, { passive: false });
      this.listen(h, 'mousedown', grab);
    });
    this.listen(w, 'mousedown', (e) => this.mouseDown(e));
    this.listen(window, 'mousemove', (e) => this.mouseMove(e as MouseEvent));
    this.listen(window, 'mouseup', (e) => this.mouseUp(e as MouseEvent));
    // Taps and clicks are handled above; the browser's click must not also follow a link.
    this.listen(w, 'click', (e) => {
      if (!onReaderUi(e)) e.preventDefault();
    }, { capture: true });
    this.listen(w, 'dblclick', (e) => this.doubleClick(e));
    this.listen(w, 'contextmenu', (e) => e.preventDefault());
    this.listen(window, 'resize', () => this.renderSoon());
    if (window.ResizeObserver) {
      const ro = new ResizeObserver(() => this.renderSoon());
      ro.observe(this.content);
      this.cleanup.push(() => ro.disconnect());
    }
    // Images arriving later move the text under existing highlights.
    this.listen(this.content, 'load', () => this.renderSoon(), { capture: true });
  }

  private touchStart(e: TouchEvent): void {
    if (this.dragHandle || onReaderUi(e)) return;
    const t = e.changedTouches[0];
    if (e.touches.length > 1) {
      clearTimeout(this.pressTimer);
      this.touch = null;
      return;
    }
    this.touch = { id: t.identifier, x: t.clientX, y: t.clientY, t: Date.now(), mode: null };
    clearTimeout(this.pressTimer);
    if (this.opts.isBlocked()) return;
    this.pressTimer = setTimeout(() => {
      if (!this.touch || this.touch.mode) return;
      if (this.sel) this.clearSelection();
      if (this.startSelection(this.touch.x, this.touch.y)) {
        this.touch.mode = 'select';
        this.placeHandles();
      }
    }, LONG_PRESS_MS);
  }

  private touchMove(e: TouchEvent): void {
    if (this.dragHandle) {
      e.preventDefault();
      const t = e.touches[0];
      if (t) this.extendSelection(t.clientX, t.clientY - 18, this.dragHandle);
      return;
    }
    if (!this.touch) return;
    const t = Array.from(e.touches).find((x) => x.identifier === this.touch!.id);
    if (!t) return;
    const moved = Math.hypot(t.clientX - this.touch.x, t.clientY - this.touch.y);
    if (moved <= MOVE_SLOP) return;
    // Like 微信读书: a finger that moves after the long press scrolls; the new selection goes away.
    if (this.touch.mode === 'select') this.clearSelection();
    if (this.touch.mode !== 'scroll') {
      clearTimeout(this.pressTimer);
      this.touch.mode = 'scroll';
    }
  }

  private touchEnd(e: TouchEvent): void {
    this.lastTouchEnd = Date.now();
    if (this.dragHandle) {
      this.dragHandle = null;
      this.announce();
      return;
    }
    clearTimeout(this.pressTimer);
    const touch = this.touch;
    this.touch = null;
    if (!touch || !Array.from(e.changedTouches).some((x) => x.identifier === touch.id) || onReaderUi(e)) return;
    if (touch.mode === 'select') {
      e.preventDefault();
      this.announce();
      return;
    }
    if (touch.mode === 'scroll') return;
    // A tap. Handled here so links, highlights and the menus behave the same on every phone. Without editing the
    // browser's late click is cancelled right here; with editing it must not be (see onDoubleTap) and is swallowed later.
    if (!this.opts.onDoubleTap) e.preventDefault();
    if (Date.now() - touch.t < LONG_PRESS_MS) this.tap(touch.x, touch.y, e.target as Element | null);
  }

  /** iOS turns the second tap of a double tap into a dblclick; a mouse double click sends one too. */
  private doubleClick(e: MouseEvent): void {
    const double = this.opts.onDoubleTap;
    if (!double || onReaderUi(e)) return;
    const now = Date.now();
    // Already counted from the two taps (mouse, Android), or the first tap only closed a menu / the editor.
    if (now - this.lastDouble < 700 || now - this.lastBlockedTap < 700 || this.sel || this.opts.isBlocked()) return;
    e.preventDefault();
    this.cancelTap();
    this.lastDouble = now;
    double(e.clientX, e.clientY, e.target as Element | null);
  }

  private mouseDown(e: MouseEvent): void {
    if (e.button !== 0 || onReaderUi(e)) return;
    if ((e as MouseEvent & { sourceCapabilities?: { firesTouchEvents?: boolean } }).sourceCapabilities?.firesTouchEvents) return;
    if (Date.now() - this.lastTouchEnd < GHOST_MOUSE_MS) return;
    this.mouse = { x: e.clientX, y: e.clientY, selecting: false, blocked: !!this.sel || this.opts.isBlocked() };
  }

  private mouseMove(e: MouseEvent): void {
    if (this.dragHandle && e.buttons === 1) {
      this.extendSelection(e.clientX, e.clientY, this.dragHandle);
      return;
    }
    if (!this.mouse || e.buttons !== 1 || this.mouse.blocked) return;
    if (!this.mouse.selecting && Math.hypot(e.clientX - this.mouse.x, e.clientY - this.mouse.y) > 6) {
      this.clearSelection();
      const hit = this.offsetAtPoint(this.mouse.x, this.mouse.y);
      if (hit) {
        this.sel = { start: hit.offset, end: hit.offset + 1, anchor: hit.offset };
        this.mouse.selecting = true;
      }
    }
    if (this.mouse.selecting) this.extendSelection(e.clientX, e.clientY, null);
  }

  private mouseUp(e: MouseEvent): void {
    if (this.dragHandle) {
      this.dragHandle = null;
      this.announce();
      return;
    }
    const m = this.mouse;
    this.mouse = null;
    if (!m) return;
    if (m.selecting) {
      this.announce();
      return;
    }
    if (Math.hypot(e.clientX - m.x, e.clientY - m.y) > 6) return;
    this.tap(e.clientX, e.clientY, e.target as Element | null);
  }

  private tap(x: number, y: number, target: Element | null): void {
    if (this.sel) {
      this.lastTap = null;
      this.clearSelection();
      return;
    }
    if (this.opts.isBlocked()) {
      this.lastTap = null;
      this.lastBlockedTap = Date.now();
      this.opts.onTapBlank();
      return;
    }
    const double = this.opts.onDoubleTap;
    const last = this.lastTap;
    if (double && last && Date.now() - last.t <= DOUBLE_TAP_MS && Math.hypot(x - last.x, y - last.y) <= DOUBLE_TAP_SLOP) {
      clearTimeout(this.tapTimer);
      this.lastTap = null;
      this.lastDouble = Date.now();
      double(x, y, target);
      return;
    }
    const link = target?.closest?.('a') as HTMLAnchorElement | null;
    if (link && this.content.contains(link)) {
      this.cancelTap();
      this.opts.onTapLink(link);
      return;
    }
    const img = target?.closest?.('img') as HTMLImageElement | null;
    if (img && this.content.contains(img)) {
      this.cancelTap();
      this.opts.onTapImage(img);
      return;
    }
    const act = this.tapAction(x, y);
    if (!double) {
      act();
      return;
    }
    // Wait for a possible second tap before toggling the bars / opening a menu.
    clearTimeout(this.tapTimer);
    this.lastTap = { x, y, t: Date.now() };
    this.tapTimer = setTimeout(() => {
      this.lastTap = null;
      if (!this.opts.isBlocked()) act();
    }, DOUBLE_TAP_MS);
  }

  private cancelTap(): void {
    clearTimeout(this.tapTimer);
    this.lastTap = null;
  }

  /** What a single tap on the text does: open the highlight under it, or toggle the bars. */
  private tapAction(x: number, y: number): () => void {
    const found = this.offsetAtPoint(x, y);
    const hit = found && this.charUnder(found, x, y, 4);
    if (hit) {
      const mark = this.markAt(hit.offset);
      if (mark) {
        const place = this.placeOf(mark)!;
        const box = this.boxOf(place.start, place.end);
        if (box) return () => this.opts.onTapMark(mark, box);
      }
    }
    return () => this.opts.onTapBlank();
  }
}
