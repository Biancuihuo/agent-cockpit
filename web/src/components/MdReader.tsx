// Full-screen reader for Mac Markdown files, laid out with clean e-reader typography:
// 19px text, 1.75 line height, 28px margins, four backgrounds. Long-press to
// highlight or write a thought; in the owner workspace the notes are saved next
// to the work folder (/api/v2/notes) and the Mac's inbox collector brings them
// into the 收集箱. Also owner-only: double-tap a paragraph to edit its Markdown
// in place; 完成 writes the file back to the Mac (POST /api/v2/files/content).

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { api, ApiError, fileContentUrl } from '../lib/api';
import {
  applySplice,
  editSplice,
  hex,
  insideWorkFolder,
  rebase,
  remapNotes,
  sourceCaret,
  splitTrail,
  targetRange,
  toLf,
  withEol,
  type DocSource,
  type EditTarget,
  type Placed,
} from '../lib/docEdit';
import { copyText, parseDocument, type DocBlock } from '../lib/markdown';
import { enqueue, flushQueue, pendingFor, retryable, withQueued } from '../lib/noteQueue';
import { ReaderEngine, type Box, type Selected } from '../lib/reader';
import { loadJSON, saveJSON } from '../lib/storage';
import { store } from '../lib/store';
import type { DocNote, NoteOp, SavedFile } from '../lib/types';
import { IconBack, IconClose, IconEdit, IconTrash, Spinner } from './icons';
import { openLightbox } from './Lightbox';

export const MARKDOWN_EXT = /\.(md|markdown)$/i;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|heic)$/i;

const THEMES = [
  { key: 'white', label: '白' },
  { key: 'yellow', label: '黄' },
  { key: 'green', label: '绿' },
  { key: 'dark', label: '黑' },
] as const;
type Theme = (typeof THEMES)[number]['key'];
type Settings = { size: number; theme: Theme };
const SIZES = [15, 16, 17, 18, 19, 20, 21, 22, 24, 26];
const TOP_GAP = 72; // reading place = the line just under the top bar

function loadSettings(): Settings {
  const dark = typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
  const s = loadJSON<Partial<Settings>>('reader-settings', {});
  return {
    size: SIZES.includes(s.size as number) ? (s.size as number) : 19,
    theme: THEMES.some((t) => t.key === s.theme) ? (s.theme as Theme) : dark ? 'dark' : 'white',
  };
}

function newId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  }
}

function stamp(ms?: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function dirOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i > 0 ? path.slice(0, i) : '';
}

/** The first H1 (front matter skipped), else the file name. */
function titleOf(lf: string, name: string): string {
  const text = (lf.charCodeAt(0) === 0xfeff ? lf.slice(1) : lf).replace(/^---\n[\s\S]*?\n---[ \t]*\n/, '');
  const h1 = /^#\s+(.+?)\s*#*\s*$/m.exec(text);
  return (h1?.[1] || name.replace(MARKDOWN_EXT, '')).replace(/[*_`]/g, '').trim();
}

/** The file as bytes → text the reader keeps, with its SHA-256 for a later save. */
async function readSource(path: string): Promise<DocSource> {
  const res = await fetch(fileContentUrl(path), { credentials: 'same-origin', cache: 'no-store' });
  if (res.status === 401) {
    store.handleExpired();
    throw new ApiError(401, 'UNAUTHORIZED', '登录已过期');
  }
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new ApiError(res.status, body?.error?.code || `HTTP_${res.status}`, body?.error?.message || `读取失败（HTTP ${res.status}）`);
  }
  const buf = await res.arrayBuffer();
  let text: string;
  let readOnly = '';
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    text = new TextDecoder('utf-8').decode(buf);
    readOnly = '这个文件不是 UTF-8 编码，只能看，不能改';
  }
  let sha = '';
  if (!readOnly) {
    try {
      sha = hex(await crypto.subtle.digest('SHA-256', buf));
    } catch {
      readOnly = '这个页面没法校验文件，不能在这里改';
    }
  }
  return { ...toLf(text), sha, readOnly };
}

/** Items of top-level lists get data-li, so a double-tap can edit one item. */
export function tagListItems(content: HTMLElement, blocks: DocBlock[]): void {
  for (const el of Array.from(content.children)) {
    if (el.tagName !== 'UL' && el.tagName !== 'OL') continue;
    const items = blocks[Number(el.getAttribute('data-b'))]?.items;
    if (!items) continue;
    const lis = Array.from(el.children).filter((c) => c.tagName === 'LI');
    if (lis.length === items.length) lis.forEach((li, j) => li.setAttribute('data-li', String(j)));
  }
}

function nearestByHeight<T extends Element>(list: T[], y: number): T | null {
  let best: T | null = null;
  let bestD = Infinity;
  for (const el of list) {
    const r = el.getBoundingClientRect();
    const d = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
    if (d < bestD) {
      bestD = d;
      best = el;
    }
  }
  return best;
}

/** The block (or list item) a double-tap is about: the one under the finger, else the nearest by height. */
export function pickTarget(content: HTMLElement, blocks: DocBlock[], tapped: Element | null, y: number): { target: EditTarget; els: HTMLElement[] } | null {
  const tops = Array.from(content.children).filter((el): el is HTMLElement => el instanceof HTMLElement && el.hasAttribute('data-b'));
  if (!tops.length) return null;
  let node: Element | null = tapped && content.contains(tapped) && tapped !== content ? tapped : null;
  while (node && node.parentElement !== content) node = node.parentElement;
  let top = node as HTMLElement | null;
  // An untagged element (a second element of a raw HTML block) belongs to the tagged one before it.
  while (top && !top.hasAttribute('data-b')) top = top.previousElementSibling as HTMLElement | null;
  if (!top) top = nearestByHeight(tops, y);
  if (!top) return null;
  const b = Number(top.getAttribute('data-b'));
  if (!blocks[b]) return null;
  if (blocks[b].items) {
    const lis = Array.from(top.children).filter((c): c is HTMLElement => c instanceof HTMLElement && c.hasAttribute('data-li'));
    let li: Element | null = tapped && top.contains(tapped) ? tapped : null;
    while (li && li.parentElement !== top) li = li.parentElement;
    const item = li instanceof HTMLElement && li.hasAttribute('data-li') ? li : nearestByHeight(lis, y);
    if (item) return { target: { block: b, item: Number(item.getAttribute('data-li')) }, els: [item] };
  }
  const els = Array.from(content.children).filter((el): el is HTMLElement => el instanceof HTMLElement && el.getAttribute('data-b') === String(b));
  return { target: { block: b }, els };
}

/** The element showing the block (or list item) that starts at a source offset. */
export function elementAt(content: HTMLElement, blocks: DocBlock[], start: number): HTMLElement | null {
  const b = blocks.findIndex((x) => x.start <= start && start < Math.max(x.end, x.start + 1) && x.type !== 'space');
  if (b < 0) return null;
  const el = content.querySelector<HTMLElement>(`:scope > [data-b="${b}"]`);
  const j = blocks[b].items?.findIndex((it) => it.start === start) ?? -1;
  return (j >= 0 && el?.querySelector<HTMLElement>(`:scope > [data-li="${j}"]`)) || el;
}

/**
 * Buttons on the bar while editing act on the touch itself: when a tap on them
 * also closes the iOS keyboard, the bar moves with it and iOS drops the click
 * (seen in the iOS simulator). The touchend is cancelled, so no click follows.
 */
const pressStarts = new WeakMap<EventTarget, { x: number; y: number }>();
function pressable(action: () => void) {
  return {
    onClick: action,
    onTouchStart: (e: React.TouchEvent) => {
      const t = e.touches[0];
      if (t) pressStarts.set(e.currentTarget, { x: t.clientX, y: t.clientY });
    },
    onTouchEnd: (e: React.TouchEvent) => {
      const t = e.changedTouches[0];
      const from = pressStarts.get(e.currentTarget);
      pressStarts.delete(e.currentTarget);
      if (!from || !t || Math.hypot(t.clientX - from.x, t.clientY - from.y) > 30) return;
      e.preventDefault();
      action();
    },
  };
}

// ------------------------------------------------------------------ host

let openListener: ((path: string) => void) | null = null;
/** Set by the open reader while a paragraph is being edited: the back gesture finishes the edit instead of closing. */
let popInterceptor: (() => boolean) | null = null;

/** Open a Markdown file (absolute Mac path or relative to the work folder) in the reader. */
export function openReader(path: string): void {
  openListener?.(path);
}

export function ReaderHost({ notes, edit = false, workFolder }: { notes: boolean; edit?: boolean; workFolder?: string }) {
  const [stack, setStack] = useState<string[]>([]);
  const closing = useRef(false);
  useEffect(() => {
    // Each document is one history entry, so the phone's back gesture closes it.
    openListener = (path) => {
      closing.current = false;
      history.pushState({ ws2Reader: true }, '');
      setStack((s) => [...s, path]);
    };
    const onPop = () => {
      closing.current = false;
      if (popInterceptor?.()) return;
      // Forward onto the entry of an edit that has ended: nothing to close.
      if ((history.state as { ws2Edit?: boolean } | null)?.ws2Edit) return;
      setStack((s) => s.slice(0, -1));
    };
    window.addEventListener('popstate', onPop);
    return () => {
      openListener = null;
      window.removeEventListener('popstate', onPop);
    };
  }, []);
  const close = useCallback(() => {
    if (closing.current) return;
    if ((history.state as { ws2Reader?: boolean } | null)?.ws2Reader) {
      closing.current = true;
      history.back();
    } else {
      setStack((s) => s.slice(0, -1));
    }
  }, []);
  const path = stack[stack.length - 1];
  if (!path) return null;
  return (
    <MdReader
      key={`${stack.length}:${path}`}
      path={path}
      notesEnabled={notes}
      editEnabled={edit}
      workFolder={workFolder}
      onClose={close}
    />
  );
}

// ------------------------------------------------------------------ reader

type Menu = { kind: 'sel'; sel: Selected } | { kind: 'mark'; note: DocNote; box: Box };
type Editing = { note?: DocNote; sel?: Selected };
type Loaded = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; html: string; title: string; blocks: DocBlock[] };
/** A paragraph being edited in place. */
type BlockEdit = {
  target: EditTarget;
  /** The block's Markdown as it is in the file (without trailing line breaks): unchanged = nothing to save. */
  shown: string;
  /** What the box opens with: the same, or the text of a save that didn't reach the Mac. */
  initial: string;
  caret: number;
  /** The box's container, put where the block was; the block's own elements are hidden meanwhile. */
  host: HTMLElement;
  hidden: HTMLElement[];
};
type EditorApi = { focus: (caret: number) => void };
/** An edit on its way to the Mac: what is needed to finish it, or to undo the page if it fails. */
type SaveJob = {
  src: DocSource;
  nextLf: string;
  oldRaw: string;
  insert: string;
  target: EditTarget;
  value: string;
  oldFull: string;
  placed: Placed[];
};

/** The elements showing a target (a top-level block, or one item of a top-level list). */
function elementsOf(content: HTMLElement, target: EditTarget): HTMLElement[] {
  if ('append' in target) return [];
  const block = Array.from(content.children).filter((el): el is HTMLElement => el instanceof HTMLElement && el.getAttribute('data-b') === String(target.block));
  if (target.item == null) return block;
  const li = block[0]?.querySelector<HTMLElement>(`:scope > [data-li="${target.item}"]`);
  return li ? [li] : [];
}

function MdReader({
  path,
  notesEnabled,
  editEnabled,
  workFolder,
  onClose,
}: {
  path: string;
  notesEnabled: boolean;
  editEnabled: boolean;
  workFolder?: string;
  onClose: () => void;
}) {
  const name = path.split('/').pop() || path;
  const [doc, setDoc] = useState<Loaded>({ status: 'loading' });
  const [notes, setNotes] = useState<DocNote[]>([]);
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [edit, setEdit] = useState<BlockEdit | null>(null);
  const [saving, setSaving] = useState(false);
  const [sheet, setSheet] = useState<'notes' | 'settings' | null>(null);
  const [chrome, setChrome] = useState(true);
  const [toast, setToast] = useState<{ id: number; text: string } | null>(null);
  const [pending, setPending] = useState(() => pendingFor(path));

  const scrollRef = useRef<HTMLDivElement>(null);
  const topRef = useRef<HTMLElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const markRef = useRef<HTMLDivElement>(null);
  const uiRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<ReaderEngine | null>(null);
  const blockedRef = useRef(false);
  blockedRef.current = !!menu || !!editing || !!sheet || !!edit;
  const menuRef = useRef(menu);
  menuRef.current = menu;
  const sheetRef = useRef(sheet);
  sheetRef.current = sheet;
  const notesRef = useRef(notes);
  notesRef.current = notes;
  const editRef = useRef(edit);
  editRef.current = edit;
  const restored = useRef(false);
  const lastTop = useRef(0);
  // Editing: the file as read (text, SHA-256), the box's current text, and what to do after a save.
  const srcRef = useRef<DocSource | null>(null);
  const editValue = useRef('');
  const editorApi = useRef<EditorApi | null>(null);
  const editHistory = useRef(false);
  const ignorePop = useRef(false);
  const conflict = useRef(false);
  const remapRef = useRef<{ oldFull: string; placed: Placed[] } | null>(null);
  const anchorRef = useRef<{ start: number; top: number } | null>(null);
  // A save on its way to the Mac; leaving waits for it; a failed one reopens its box.
  const pendingSave = useRef<Promise<void> | null>(null);
  const closeAfterSave = useRef(false);
  const reopenRef = useRef<{ target: EditTarget; initial: string } | null>(null);

  const title = doc.status === 'ready' ? doc.title : name.replace(MARKDOWN_EXT, '');

  const say = useCallback((text: string) => setToast({ id: Date.now(), text }), []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.text.length > 30 ? 4200 : 2200);
    return () => clearTimeout(t);
  }, [toast]);

  const render = useCallback(
    (lf: string): Loaded => ({ status: 'ready', ...parseDocument(lf, dirOf(path)), title: titleOf(lf, name) }),
    [path, name],
  );

  // ---------------------------------------------------------------- load
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const src = await readSource(path);
        if (!alive) return;
        srcRef.current = src;
        setDoc(render(src.lf));
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return;
        if (alive) setDoc({ status: 'error', message: (err as Error).message || '读取失败' });
      }
    })();
    if (notesEnabled) {
      void flushQueue()
        .then(() => api.notes(path))
        .then((res) => {
          if (!alive) return;
          setNotes(withQueued(path, res.notes));
          setPending(pendingFor(path));
        })
        .catch((err) => {
          if (!alive) return;
          setNotes(withQueued(path, []));
          if (!(err instanceof ApiError && err.status === 401)) say('笔记暂时读不到，划线照常能写');
        });
    }
    return () => {
      alive = false;
    };
  }, [path, notesEnabled, say, render]);

  // ---------------------------------------------------------------- engine
  // Handlers the engine calls; refs so a document's engine always reaches the latest ones.
  const startEditRef = useRef<(x: number, y: number, target: Element | null) => void>(() => {});
  const finishEditRef = useRef<(save: boolean) => Promise<void>>(async () => {});
  const openEditorRef = useRef<(target: EditTarget, initial: string | null, caret: number | null, gesture: boolean) => void>(() => {});
  const remapNow = useRef<(oldFull: string, newFull: string, placed: Placed[]) => void>(() => {});

  useLayoutEffect(() => {
    if (doc.status !== 'ready') return;
    const content = contentRef.current!;
    content.innerHTML = doc.html;
    tagListItems(content, doc.blocks);
    const engine = new ReaderEngine(wrapRef.current!, content, markRef.current!, uiRef.current!, {
      onSelect: (sel) => {
        if (sel) setMenu({ kind: 'sel', sel });
        else setMenu((m) => (m?.kind === 'sel' ? null : m));
      },
      onTapMark: (note, box) => {
        const full = notesRef.current.find((n) => n.id === note.id);
        if (full) setMenu({ kind: 'mark', note: full, box });
      },
      onTapLink: (a) => openLink(a),
      onTapImage: (img) => openLightbox(img.currentSrc || img.src, img.alt || '图片'),
      onTapBlank: () => {
        if (editRef.current) void finishEditRef.current(true); // a tap outside the box = 完成
        else if (menuRef.current) setMenu(null);
        else if (sheetRef.current) setSheet(null);
        else setChrome((c) => !c);
      },
      onDoubleTap: editEnabled ? (x, y, target) => startEditRef.current(x, y, target) : undefined,
      isBlocked: () => blockedRef.current,
    });
    engineRef.current = engine;
    engine.reindex();
    // After an edit: highlights follow their text, and the edited paragraph stays where it was on screen.
    const remap = remapRef.current;
    remapRef.current = null;
    if (remap) remapNow.current(remap.oldFull, engine.text, remap.placed);
    const anchor = anchorRef.current;
    anchorRef.current = null;
    const anchorEl = anchor && elementAt(content, doc.blocks, anchor.start);
    if (anchor && anchorEl && scrollRef.current) scrollRef.current.scrollTop += anchorEl.getBoundingClientRect().top - anchor.top;
    engine.setMarks(notesRef.current);
    // A save that didn't reach the Mac: its box comes back with the text.
    const reopen = reopenRef.current;
    reopenRef.current = null;
    if (reopen) openEditorRef.current(reopen.target, reopen.initial, null, false);
    return () => {
      engine.destroy();
      engineRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc]);

  useEffect(() => {
    engineRef.current?.setMarks(notes);
  }, [notes]);

  // Font size changes reflow the text: keep the same line at the top.
  const topOffset = () => {
    const sc = scrollRef.current;
    const content = contentRef.current;
    if (!sc || !content || !engineRef.current) return null;
    const r = content.getBoundingClientRect();
    return engineRef.current.offsetNear(r.left + 24, sc.getBoundingClientRect().top + TOP_GAP);
  };
  const scrollToOffset = (offset: number, gap = TOP_GAP) => {
    const sc = scrollRef.current;
    const top = engineRef.current?.clientTopOf(offset);
    if (!sc || top == null) return false;
    sc.scrollTop += top - sc.getBoundingClientRect().top - gap;
    return true;
  };

  useLayoutEffect(() => {
    if (doc.status !== 'ready' || restored.current) return;
    restored.current = true;
    const saved = loadJSON<{ offset?: number; top?: number } | null>(`reader-pos:${path}`, null);
    if (saved?.offset != null && !scrollToOffset(saved.offset) && saved.top) scrollRef.current!.scrollTop = saved.top;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc]);

  const changeSize = (dir: 1 | -1) => {
    const keep = topOffset();
    const i = SIZES.indexOf(settings.size);
    const size = SIZES[Math.max(0, Math.min(SIZES.length - 1, i + dir))];
    const next = { ...settings, size };
    setSettings(next);
    saveJSON('reader-settings', next);
    requestAnimationFrame(() => {
      if (keep != null) scrollToOffset(keep);
      engineRef.current?.render();
    });
  };
  const changeTheme = (theme: Theme) => {
    const next = { ...settings, theme };
    setSettings(next);
    saveJSON('reader-settings', next);
  };

  // ---------------------------------------------------------------- scrolling
  const saveTimer = useRef<ReturnType<typeof setTimeout>>();
  const onScroll = () => {
    const sc = scrollRef.current;
    if (!sc) return;
    const y = sc.scrollTop;
    if (y > lastTop.current + 8 && y > 80 && !sheet && !editing && !edit) setChrome(false);
    else if (y < 40) setChrome(true);
    lastTop.current = y;
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveJSON(`reader-pos:${path}`, { offset: topOffset(), top: sc.scrollTop });
    }, 400);
  };

  // ---------------------------------------------------------------- links
  const openLink = (a: HTMLAnchorElement) => {
    const file = a.getAttribute('data-file-path');
    if (file) {
      const fileName = file.split('/').pop() || file;
      if (MARKDOWN_EXT.test(fileName)) openReader(file);
      else if (IMAGE_EXT.test(fileName)) openLightbox(fileContentUrl(file), fileName);
      else window.open(fileContentUrl(file), '_blank', 'noopener');
      return;
    }
    const href = a.getAttribute('href') || '';
    if (/^https?:/i.test(href)) window.open(href, '_blank', 'noopener');
  };

  // ---------------------------------------------------------------- notes
  const persist = async (op: Omit<NoteOp, 'path' | 'title'>) => {
    const full: NoteOp = { path, title, ...op };
    try {
      if (pendingFor(path)) throw new ApiError(0, 'QUEUED', 'queued'); // keep the order behind earlier unsent changes
      const res = await api.saveNote(full);
      if (!pendingFor(path)) setNotes(res.notes);
    } catch (err) {
      if (retryable(err)) {
        enqueue(full);
        setPending(pendingFor(path));
        if (!(err instanceof ApiError && err.code === 'QUEUED')) say('暂时没存上，联网后会自动补存');
      } else {
        say((err as Error).message || '没有保存');
      }
    }
  };

  // Retry unsent notes while the reader is open.
  useEffect(() => {
    if (!notesEnabled) return;
    const run = () =>
      void flushQueue().then((left) => {
        setPending(pendingFor(path));
        if (!left) api.notes(path).then((res) => setNotes(res.notes)).catch(() => {});
      });
    const timer = pending ? setInterval(run, 20000) : undefined;
    window.addEventListener('online', run);
    return () => {
      clearInterval(timer);
      window.removeEventListener('online', run);
    };
  }, [notesEnabled, pending, path]);

  const upsertLocal = (note: DocNote) => setNotes((list) => [...list.filter((n) => n.id !== note.id), note]);

  const addMarker = (sel: Selected): DocNote => {
    const engine = engineRef.current!;
    const note: DocNote = {
      id: newId(),
      start: sel.start,
      end: sel.end,
      text: sel.text,
      note: '',
      style: 'marker',
      section: engine.sectionAt(sel.start),
      createdAt: Date.now(),
    };
    upsertLocal(note);
    void persist({ upsert: note });
    return note;
  };

  const removeNote = (note: DocNote) => {
    setNotes((list) => list.filter((n) => n.id !== note.id));
    void persist({ remove: note.id });
  };

  const saveThought = (target: Editing, text: string) => {
    const value = text.trim();
    if (target.note) {
      const note = target.note;
      if (!value && note.style === 'thought') {
        removeNote(note);
        return;
      }
      const next = { ...note, note: value };
      upsertLocal(next);
      void persist({ upsert: next });
    } else if (target.sel && value) {
      const sel = target.sel;
      const note: DocNote = {
        id: newId(),
        start: sel.start,
        end: sel.end,
        text: sel.text,
        note: value,
        style: 'thought',
        section: engineRef.current?.sectionAt(sel.start) || '',
        createdAt: Date.now(),
      };
      upsertLocal(note);
      void persist({ upsert: note });
    }
    if (value) say('想法已保存');
  };

  const copy = async (text: string) => say((await copyText(text)) ? '已复制' : '复制失败');

  const onMenuAction = async (act: string) => {
    const m = menu;
    if (!m) return;
    const engine = engineRef.current;
    if (m.kind === 'sel') {
      engine?.clearSelection();
      setMenu(null);
      if (act === 'copy') void copy(m.sel.text);
      if (act === 'mark') {
        const note = addMarker(m.sel);
        requestAnimationFrame(() => {
          const place = engineRef.current?.placeOf(note);
          const box = place && engineRef.current?.boxOf(place.start, place.end);
          if (box) setMenu({ kind: 'mark', note, box });
        });
      }
      if (act === 'thought') setEditing({ sel: m.sel });
      return;
    }
    setMenu(null);
    if (act === 'copy') void copy(m.note.text);
    if (act === 'delete') removeNote(m.note);
    if (act === 'thought') setEditing({ note: m.note });
  };

  const jumpTo = (note: DocNote) => {
    setSheet(null);
    const place = engineRef.current?.placeOf(note);
    if (!place) return;
    requestAnimationFrame(() => {
      scrollToOffset(place.start, Math.round((scrollRef.current?.clientHeight || 600) / 3));
      engineRef.current?.flash(place.start, place.end);
    });
  };

  // ---------------------------------------------------------------- editing
  const editable = () => {
    const src = srcRef.current;
    if (!insideWorkFolder(path, workFolder)) return '这个文件不在工作文件夹里，只能看，不能改';
    return src ? src.readOnly : '文件还没打开';
  };

  // Highlights after an edit (only those still there: one deleted meanwhile stays deleted).
  const applyRemap = (oldFull: string, newFull: string, placed: Placed[]) => {
    if (!notesEnabled) return;
    const engine = engineRef.current;
    const present = new Set(notesRef.current.map((n) => n.id));
    const moved = remapNotes(oldFull, newFull, placed.filter((p) => present.has(p.note.id))).map((n) => ({
      ...n,
      section: engine ? engine.sectionAt(n.start) : n.section,
    }));
    if (!moved.length) return;
    const byId = new Map(moved.map((n) => [n.id, n]));
    notesRef.current = notesRef.current.map((n) => byId.get(n.id) || n);
    setNotes(notesRef.current);
    void persist({ upserts: moved });
  };

  /** Puts the box where the target is shown. gesture: inside the double tap, so focus brings up the keyboard. */
  const openEditor = (target: EditTarget, initial: string | null, caret: number | null, gesture: boolean) => {
    const src = srcRef.current;
    const content = contentRef.current;
    if (doc.status !== 'ready' || !src || !content || editRef.current) return;
    const range = targetRange(doc.blocks, target, src.lf);
    const { shown } = splitTrail(src.lf.slice(range.start, range.end));
    const text = initial ?? shown;
    const els = elementsOf(content, target);
    const first = els[0];
    const isItem = first?.tagName === 'LI';
    const host = document.createElement(isItem ? 'li' : 'div');
    host.className = isItem ? 'rdr-edit rdr-edit-li' : 'rdr-edit';
    host.setAttribute('data-reader-ui', '');
    if (first) first.before(host);
    else content.append(host);
    els.forEach((el) => el.classList.add('rdr-edit-src'));
    editValue.current = text;
    engineRef.current?.clearSelection();
    const next: BlockEdit = { target, shown, initial: text, caret: Math.min(caret ?? text.length, text.length), host, hidden: els };
    editRef.current = next;
    if (gesture) {
      flushSync(() => {
        setMenu(null);
        setChrome(true);
        setEdit(next);
      });
      editorApi.current?.focus(next.caret);
    } else {
      setMenu(null);
      setChrome(true);
      setEdit(next);
    }
    // The back gesture now ends the edit (saving it) instead of closing the document.
    history.pushState({ ws2Reader: true, ws2Edit: true }, '');
    editHistory.current = true;
  };

  // Called from the engine's touchend / mouseup / dblclick: the box is created and focused
  // synchronously, inside the gesture, or iOS won't bring up the keyboard.
  const startEdit = (x: number, y: number, tapped: Element | null) => {
    const src = srcRef.current;
    const content = contentRef.current;
    const engine = engineRef.current;
    if (doc.status !== 'ready' || !src || !content || !engine || editRef.current || blockedRef.current) return;
    const why = editable();
    if (why) {
      say(why);
      return;
    }
    if (pendingSave.current) {
      say('上一处还在保存，稍等一下');
      return;
    }
    conflict.current = false;
    const picked = pickTarget(content, doc.blocks, tapped, y);
    const target: EditTarget = picked ? picked.target : { append: true };
    const range = targetRange(doc.blocks, target, src.lf);
    const { shown } = splitTrail(src.lf.slice(range.start, range.end));
    // The caret goes where the finger was.
    let caret = shown.length;
    const at = engine.offsetAt(x, y);
    const spans = (picked?.els || []).map((el) => engine.spanOf(el)).filter((s): s is { start: number; end: number } => !!s);
    if (at != null && spans.length) {
      const from = Math.min(...spans.map((s) => s.start));
      const to = Math.max(...spans.map((s) => s.end));
      if (at >= from && at <= to) caret = Math.min(shown.length, sourceCaret(shown, engine.text.slice(from, at), engine.text.slice(at, to)));
    }
    openEditor(target, null, caret, true);
  };

  const dropEditHistory = () => {
    if (!editHistory.current) return;
    editHistory.current = false;
    ignorePop.current = true;
    history.back();
  };

  const showLatest = () =>
    readSource(path)
      .then((src) => {
        srcRef.current = src;
        setDoc(render(src.lf));
      })
      .catch(() => {});

  const closeEdit = (e: BlockEdit) => {
    e.hidden.forEach((el) => el.classList.remove('rdr-edit-src'));
    e.host.remove();
    editRef.current = null;
    setEdit(null);
    dropEditHistory();
    engineRef.current?.renderSoon();
    if (conflict.current) {
      // The file changed on the Mac while this was being edited: show the latest version.
      conflict.current = false;
      void showLatest();
    }
  };

  // The edit is written to the Mac in the background; the page already shows it.
  const writeToMac = async (job: SaveJob) => {
    let base = job.src;
    let text = job.nextLf;
    let merged = false;
    try {
      let saved: SavedFile;
      try {
        saved = await api.saveFile(path, withEol(text, base.eol), base.sha);
      } catch (err) {
        if (!(err instanceof ApiError && err.code === 'FILE_CHANGED')) throw err;
        // Changed on the Mac since it was opened: put this paragraph's change on the latest text.
        const latest = await readSource(path);
        if (latest.lf === text) {
          saved = { path, sha256: latest.sha, size: 0, unchanged: true }; // an earlier try did get through
        } else {
          const again = rebase(latest.lf, job.oldRaw, job.insert);
          if (!again) {
            conflict.current = true;
            throw new ApiError(409, 'FILE_CHANGED', '这个文件刚在电脑上改过，这一段对不上了，没有保存。框里的字还在，可以先复制，再点「取消」看最新的');
          }
          base = latest;
          text = again.text;
          merged = true;
          saved = await api.saveFile(path, withEol(text, base.eol), base.sha);
        }
      }
      srcRef.current = { ...base, lf: text, sha: saved.sha256 };
      if (merged) {
        // The Mac's own changes show up too; highlights move in that re-render.
        remapRef.current = { oldFull: job.oldFull, placed: job.placed };
        setDoc(render(text));
      } else {
        const engine = engineRef.current;
        if (engine) applyRemap(job.oldFull, engine.text, job.placed);
      }
      say('已保存到 Mac');
      if (closeAfterSave.current) {
        closeAfterSave.current = false;
        onClose();
      }
    } catch (err) {
      // Not on the Mac: the page goes back to what is there and the box comes back with the text.
      closeAfterSave.current = false;
      srcRef.current = job.src;
      reopenRef.current = { target: job.target, initial: job.value };
      setDoc(render(job.src.lf));
      if (!(err instanceof ApiError && err.status === 401)) say((err as Error).message || '没保存上，请再试一次');
    } finally {
      pendingSave.current = null;
      setSaving(false);
    }
  };

  const finishEdit = async (save: boolean) => {
    const e = editRef.current;
    const src = srcRef.current;
    if (!e || !src || doc.status !== 'ready') return;
    const value = editValue.current;
    const changed = value.replace(/\n+$/, '') !== e.shown;
    if (!changed) {
      closeEdit(e);
      return;
    }
    if (!save) {
      if (!window.confirm('放弃这一段的修改？')) {
        if (!editHistory.current) {
          history.pushState({ ws2Reader: true, ws2Edit: true }, '');
          editHistory.current = true;
        }
        return;
      }
      closeEdit(e);
      return;
    }
    const splice = editSplice(src.lf, doc.blocks, e.target, value);
    const nextLf = applySplice(src.lf, splice);
    // What the highlights were on, for moving them once the Mac has the text.
    const engine = engineRef.current;
    const placed: Placed[] = [];
    for (const note of notesRef.current) {
      const at = engine?.placeOf(note);
      if (at) placed.push({ note, ...at });
    }
    const job: SaveJob = {
      src,
      nextLf,
      oldRaw: src.lf.slice(splice.start, splice.end),
      insert: splice.insert,
      target: e.target,
      value,
      oldFull: engine?.text ?? '',
      placed,
    };
    // The new text shows at once (the edited paragraph stays where it was on screen); "正在保存…" until the Mac has it.
    anchorRef.current = { start: splice.start, top: e.host.getBoundingClientRect().top };
    srcRef.current = { ...src, lf: nextLf };
    editRef.current = null;
    setEdit(null);
    setDoc(render(nextLf));
    dropEditHistory();
    setSaving(true);
    const pending = writeToMac(job);
    pendingSave.current = pending;
    await pending;
  };

  startEditRef.current = startEdit;
  finishEditRef.current = finishEdit;
  openEditorRef.current = openEditor;
  remapNow.current = applyRemap;

  useEffect(() => {
    popInterceptor = () => {
      if (ignorePop.current) {
        ignorePop.current = false;
        return true;
      }
      if (editHistory.current) {
        editHistory.current = false;
        void finishEditRef.current(true);
        return true;
      }
      if (pendingSave.current) {
        // Still writing to the Mac: stay until it is there (or the box comes back if it fails).
        history.pushState({ ws2Reader: true }, '');
        closeAfterSave.current = true;
        say('正在保存到 Mac，存好就关');
        return true;
      }
      return false;
    };
    return () => {
      popInterceptor = null;
    };
  }, []);

  // While editing: keep the top bar on screen above the iOS keyboard, and warn before leaving with changes.
  useEffect(() => {
    if (!edit) return;
    const bar = topRef.current;
    const vv = window.visualViewport;
    const place = () => {
      if (bar && vv) bar.style.transform = vv.offsetTop > 0 ? `translateY(${vv.offsetTop}px)` : '';
    };
    place();
    vv?.addEventListener('resize', place);
    vv?.addEventListener('scroll', place);
    const onUnload = (ev: BeforeUnloadEvent) => {
      if (editValue.current.replace(/\n+$/, '') === edit.shown) return;
      ev.preventDefault();
      ev.returnValue = '';
    };
    window.addEventListener('beforeunload', onUnload);
    return () => {
      vv?.removeEventListener('resize', place);
      vv?.removeEventListener('scroll', place);
      window.removeEventListener('beforeunload', onUnload);
      if (bar) bar.style.transform = '';
    };
  }, [edit]);

  useEffect(() => {
    if (!saving) return;
    const onUnload = (ev: BeforeUnloadEvent) => {
      ev.preventDefault();
      ev.returnValue = '';
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [saving]);

  // ---------------------------------------------------------------- keys
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (editRef.current) {
        if (e.key === 'Escape') void finishEditRef.current(false);
        else if ((e.metaKey || e.ctrlKey) && (e.key === 's' || e.key === 'Enter')) {
          e.preventDefault();
          void finishEditRef.current(true);
        }
        return;
      }
      if (e.key !== 'Escape') return;
      if (editing) setEditing(null);
      else if (menu) {
        engineRef.current?.clearSelection();
        setMenu(null);
      } else if (sheet) setSheet(null);
      else onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editing, menu, sheet, onClose]);

  const sorted = [...notes].sort((a, b) => a.start - b.start);
  const sizeIndex = SIZES.indexOf(settings.size);

  return (
    <div className="rdr" data-theme={settings.theme} role="dialog" aria-label={title} style={{ ['--rd-size' as string]: `${settings.size}px` }}>
      <header className={`rdr-top${chrome || sheet || edit ? '' : ' hide'}`} ref={topRef}>
        {edit ? (
          <>
            <button type="button" className="rdr-btn rdr-word" {...pressable(() => void finishEdit(false))}>
              取消
            </button>
            <div className="rdr-title">编辑</div>
            <button type="button" className="rdr-btn rdr-word rdr-done" {...pressable(() => void finishEdit(true))}>
              完成
            </button>
          </>
        ) : (
          <>
            <button type="button" className="rdr-btn" aria-label="返回" onClick={onClose}>
              <IconBack size={22} />
            </button>
            <div className="rdr-title" title={path}>
              {saving ? (
                <span className="rdr-saving">
                  <Spinner size={13} /> 正在保存…
                </span>
              ) : (
                title
              )}
            </div>
            {notesEnabled && (
              <button type="button" className="rdr-btn rdr-btn-text" aria-label="本文笔记" onClick={() => setSheet(sheet === 'notes' ? null : 'notes')}>
                <IconEdit size={19} />
                {notes.length > 0 && <span className="rdr-count">{notes.length}</span>}
              </button>
            )}
            <button type="button" className="rdr-btn rdr-aa" aria-label="字号和背景" onClick={() => setSheet(sheet === 'settings' ? null : 'settings')}>
              Aa
            </button>
          </>
        )}
      </header>

      <div className="rdr-scroll" ref={scrollRef} onScroll={onScroll}>
        {doc.status === 'loading' && (
          <div className="rdr-state">
            <Spinner size={16} /> 正在打开…
          </div>
        )}
        {doc.status === 'error' && <div className="rdr-state">{doc.message}</div>}
        <div className={`rdr-doc${editEnabled ? ' editable' : ''}`} ref={wrapRef} hidden={doc.status !== 'ready'}>
          <div className="rdr-marks" ref={markRef} />
          <div className="rdr-content" ref={contentRef} />
          <div className="rdr-ui" ref={uiRef} />
          {editEnabled && !edit && doc.status === 'ready' && !doc.blocks.some((b) => b.type !== 'space') && (
            <div className="rdr-empty">空文件，双击开始写</div>
          )}
          {menu && <Pop menu={menu} wrap={wrapRef.current} scroller={scrollRef.current} notesEnabled={notesEnabled} onAction={onMenuAction} />}
        </div>
        {doc.status === 'ready' && <div className="rdr-end">{pending > 0 ? `${pending} 条笔记还没存上，联网后自动补存` : ''}</div>}
      </div>

      {edit &&
        createPortal(
          <BlockEditor
            initial={edit.initial}
            valueRef={editValue}
            apiRef={editorApi}
            onDone={() => void finishEdit(true)}
            onCancel={() => void finishEdit(false)}
          />,
          edit.host,
        )}

      {sheet === 'settings' && (
        <Sheet onClose={() => setSheet(null)}>
          <div className="rdr-set-row">
            <button type="button" className="rdr-size-btn" disabled={sizeIndex <= 0} onClick={() => changeSize(-1)} aria-label="字小一点">
              A
            </button>
            <div className="rdr-size-val">{settings.size}</div>
            <button type="button" className="rdr-size-btn big" disabled={sizeIndex >= SIZES.length - 1} onClick={() => changeSize(1)} aria-label="字大一点">
              A
            </button>
          </div>
          <div className="rdr-set-row rdr-themes">
            {THEMES.map((t) => (
              <button
                type="button"
                key={t.key}
                className={`rdr-swatch sw-${t.key}${settings.theme === t.key ? ' on' : ''}`}
                aria-label={`${t.label}色背景`}
                onClick={() => changeTheme(t.key)}
              />
            ))}
          </div>
        </Sheet>
      )}

      {sheet === 'notes' && (
        <Sheet onClose={() => setSheet(null)} tall>
          <div className="rdr-sheet-title">本文笔记 · {notes.length}</div>
          {sorted.length === 0 ? (
            <div className="rdr-sheet-empty">{editEnabled ? '长按文字可以划线、写想法，双击可以直接改' : '长按文字，可以划线或写想法'}</div>
          ) : (
            <ul className="rdr-notes">
              {sorted.map((n) => {
                const lost = !engineRef.current?.placeOf(n);
                return (
                  <li key={n.id}>
                    <button type="button" className="rdr-note" onClick={() => !lost && jumpTo(n)}>
                      {n.note ? <div className="rdr-note-thought">{n.note}</div> : null}
                      <div className={`rdr-note-quote${n.style === 'thought' ? ' is-thought' : ''}`}>{n.text}</div>
                      <div className="rdr-note-meta">
                        {lost ? '原文改过了，找不到这段' : n.section || ''}
                        <span>{stamp(n.createdAt)}</span>
                      </div>
                    </button>
                    {lost && (
                      <button type="button" className="rdr-note-del" aria-label="删除这条笔记" onClick={() => removeNote(n)}>
                        <IconTrash size={16} />
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </Sheet>
      )}

      {editing && (
        <ThoughtDock
          target={editing}
          onClose={() => setEditing(null)}
          onSave={(text) => {
            saveThought(editing, text);
            setEditing(null);
          }}
          onDelete={() => {
            const note = editing.note!;
            if (note.style === 'thought') removeNote(note);
            else {
              const next = { ...note, note: '' };
              upsertLocal(next);
              void persist({ upsert: next });
            }
            setEditing(null);
          }}
        />
      )}

      {toast && (
        <div className="rdr-toast" key={toast.id} role="status">
          {toast.text}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ pieces

/** The text box that takes a paragraph's place while it is edited; grows with its text. */
function BlockEditor({
  initial,
  valueRef,
  apiRef,
  onDone,
  onCancel,
}: {
  initial: string;
  valueRef: React.MutableRefObject<string>;
  apiRef: React.MutableRefObject<EditorApi | null>;
  onDone: () => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLTextAreaElement>(null);
  valueRef.current = value;

  useLayoutEffect(() => {
    apiRef.current = {
      focus: (caret) => {
        const box = ref.current;
        if (!box) return;
        try {
          box.focus({ preventScroll: true });
        } catch {
          box.focus();
        }
        box.setSelectionRange(caret, caret);
      },
    };
    return () => {
      apiRef.current = null;
    };
  }, [apiRef]);

  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    box.style.height = 'auto';
    box.style.height = `${box.scrollHeight + 2}px`;
  }, [value]);

  return (
    <textarea
      ref={ref}
      className="rdr-edit-box"
      value={value}
      spellCheck={false}
      aria-label="这一段的 Markdown"
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onCancel();
        } else if ((e.metaKey || e.ctrlKey) && (e.key === 'Enter' || e.key === 's')) {
          e.preventDefault();
          e.stopPropagation();
          onDone();
        }
      }}
    />
  );
}

function Pop({
  menu,
  wrap,
  scroller,
  notesEnabled,
  onAction,
}: {
  menu: Menu;
  wrap: HTMLElement | null;
  scroller: HTMLElement | null;
  notesEnabled: boolean;
  onAction: (act: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; arrow: number; below: boolean } | null>(null);
  const box = menu.kind === 'sel' ? menu.sel.box : menu.box;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !wrap || !scroller) return;
    const w = wrap.clientWidth;
    const bw = el.offsetWidth;
    const bh = el.offsetHeight;
    const mid = (box.left + box.right) / 2;
    const left = Math.max(10, Math.min(w - bw - 10, mid - bw / 2));
    // Above the text unless that would hide it under the top bar.
    const wrapTop = wrap.getBoundingClientRect().top;
    const visibleTop = scroller.getBoundingClientRect().top + 56;
    const below = wrapTop + box.top - bh - 14 < visibleTop;
    setPos({ left, top: below ? box.bottom + 14 : box.top - bh - 14, arrow: Math.max(14, Math.min(bw - 14, mid - left)), below });
  }, [box, wrap, scroller, menu]);

  const note = menu.kind === 'mark' ? menu.note : null;
  return (
    <div
      className={`rdr-pop${pos?.below ? ' below' : ''}`}
      ref={ref}
      data-reader-ui=""
      style={pos ? { left: pos.left, top: pos.top } : { visibility: 'hidden', left: 0, top: 0 }}
    >
      {note?.note && <div className="rdr-pop-thought">{note.note}</div>}
      <div className="rdr-pop-menu">
        <button type="button" onClick={() => onAction('copy')}>
          复制
        </button>
        {notesEnabled && menu.kind === 'sel' && (
          <button type="button" onClick={() => onAction('mark')}>
            划线
          </button>
        )}
        {notesEnabled && note && note.style === 'marker' && (
          <button type="button" onClick={() => onAction('delete')}>
            删除划线
          </button>
        )}
        {notesEnabled && (
          <button type="button" onClick={() => onAction('thought')}>
            {note?.note ? '改想法' : '写想法'}
          </button>
        )}
        {notesEnabled && note && note.style === 'thought' && (
          <button type="button" onClick={() => onAction('delete')}>
            删除
          </button>
        )}
      </div>
      <i className="rdr-pop-arrow" style={pos ? { left: pos.arrow } : undefined} />
    </div>
  );
}

function Sheet({ children, onClose, tall }: { children: React.ReactNode; onClose: () => void; tall?: boolean }) {
  return (
    <div className="rdr-mask" onClick={onClose}>
      <div className={`rdr-sheet${tall ? ' tall' : ''}`} onClick={(e) => e.stopPropagation()}>
        <button type="button" className="rdr-sheet-close" aria-label="关闭" onClick={onClose}>
          <IconClose size={18} />
        </button>
        {children}
      </div>
    </div>
  );
}

function ThoughtDock({
  target,
  onClose,
  onSave,
  onDelete,
}: {
  target: Editing;
  onClose: () => void;
  onSave: (text: string) => void;
  onDelete: () => void;
}) {
  const [text, setText] = useState(target.note?.note || '');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const quote = target.note?.text || target.sel?.text || '';
  const editing = !!target.note?.note;

  useEffect(() => {
    const input = inputRef.current;
    if (input) {
      // Editing an existing thought continues at its end.
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
    // Sit right above the keyboard (iOS reports it through visualViewport).
    const vv = window.visualViewport;
    const place = () => {
      if (!vv || !boxRef.current) return;
      const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      boxRef.current.style.transform = `translateY(${-kb}px)`;
    };
    place();
    vv?.addEventListener('resize', place);
    vv?.addEventListener('scroll', place);
    return () => {
      vv?.removeEventListener('resize', place);
      vv?.removeEventListener('scroll', place);
    };
  }, []);

  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, window.innerHeight * 0.35)}px`;
  }, [text]);

  return (
    <div className="rdr-mask dock" onClick={onClose}>
      <div className="rdr-dock" ref={boxRef} onClick={(e) => e.stopPropagation()}>
        <div className="rdr-dock-row">
          <textarea
            ref={inputRef}
            rows={1}
            value={text}
            placeholder="写下这一刻的想法…"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) onSave(text);
            }}
          />
          <button type="button" className="rdr-dock-ok" disabled={!text.trim() && !editing} onClick={() => onSave(text)}>
            {editing ? '保存' : '发表'}
          </button>
        </div>
        <div className="rdr-dock-quote">
          <span>引用：{quote}</span>
          {editing && (
            <button type="button" onClick={onDelete}>
              删除想法
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
