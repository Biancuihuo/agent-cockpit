// Markdown → sanitised HTML (marked + DOMPurify). Web links open in a new tab;
// links and images pointing at Mac files are served through /api/v2/files/content
// and carry data-file-path (opened in place by event delegation, see Transcript).
// Fenced code gets a header with a 复制 button (also event delegation).

import DOMPurify from 'dompurify';
import { Marked } from 'marked';
import { fileContentUrl } from './api';

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const marked = new Marked({ gfm: true, breaks: true, async: false });
marked.use({
  renderer: {
    code({ text, lang }) {
      const language = (lang || '').trim().split(/\s+/)[0] || '';
      const label = language ? `<span class="code-lang">${escapeHtml(language)}</span>` : '<span class="code-lang"></span>';
      return (
        `<div class="code-block"><div class="code-head">${label}` +
        `<button type="button" class="code-copy" data-copy="1">复制</button></div>` +
        `<pre><code>${escapeHtml(text.replace(/\n$/, ''))}</code></pre></div>`
      );
    },
  },
});

// The reader renders whole documents: plain code blocks (a 复制 button would
// become part of the text that highlights are counted in).
const readerMarked = new Marked({ gfm: true, breaks: true, async: false });

const MAC_ABSOLUTE = /^\/(Users|Volumes|private|tmp)\//;

/** dir + a relative path, with ./ and ../ folded (the server refuses '..'). */
export function joinPath(dir: string, rel: string): string {
  const out = dir.split('/');
  if (out.length > 1 && out[out.length - 1] === '') out.pop();
  for (const part of rel.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length > 1) out.pop();
    } else out.push(part);
  }
  return out.join('/') || '/';
}

// Set while the reader renders a document: its relative links point next to the file, not at the work folder root.
let currentBase: string | null = null;
function resolveFile(file: string): string {
  return currentBase && !file.startsWith('/') ? joinPath(currentBase, file) : file;
}

function safeDecodeUri(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    // Paths like `3-1%Male/中文.md` have a literal `%` next to marked's percent-encoded UTF-8.
    return s.replace(/(?:%[0-9a-f]{2})+/gi, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

/**
 * The Mac file a link points at, or null for web links and in-page anchors.
 * Claude writes Mac paths as absolute paths (often `<…>` links with spaces or
 * Chinese names, which marked percent-encodes) or as paths relative to the work
 * folder; Antigravity writes `file:///Users/…`; a trailing #L12 or :12:3 line
 * reference is dropped.
 */
export function localFilePath(href: string): string | null {
  let value = href.trim();
  if (!value || value.startsWith('#') || value.startsWith('//')) return null;
  if (/^file:\/\//i.test(value)) value = value.slice(7);
  else if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
  value = value.replace(/#.*$/, '');
  value = safeDecodeUri(value);
  value = value.replace(/:\d+(?::\d+)?$/, '');
  if (!value) return null;
  if (value.startsWith('/')) return MAC_ABSOLUTE.test(value) ? value : null;
  // Relative to the work folder: needs a file name with an extension.
  return /^[^?]+\.[a-z0-9]{1,8}$/i.test(value) ? value : null;
}

let hooked = false;
function ensureHooks(): void {
  if (hooked) return;
  hooked = true;
  // Rewrite Mac file links/images BEFORE DOMPurify strips non-http(s) schemes like `file:`.
  DOMPurify.addHook('beforeSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      node.removeAttribute('data-file-path');
      const href = node.getAttribute('href') || '';
      const found = localFilePath(href);
      const file = found && resolveFile(found);
      if (file) {
        node.setAttribute('href', fileContentUrl(file));
        node.setAttribute('data-file-path', file);
        node.removeAttribute('target');
      }
    }
    if (node.tagName === 'IMG') {
      node.removeAttribute('data-file-path');
      const found = localFilePath(node.getAttribute('src') || '');
      const file = found && resolveFile(found);
      if (file) {
        node.setAttribute('src', fileContentUrl(file));
        node.setAttribute('data-file-path', file);
      }
    }
  });
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      const href = node.getAttribute('href') || '';
      if (node.hasAttribute('data-file-path')) {
        node.removeAttribute('target');
      } else if (href && !href.startsWith('#')) {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer');
      }
    }
    if (node.tagName === 'IMG') {
      node.setAttribute('loading', 'lazy');
      node.setAttribute('referrerpolicy', 'no-referrer');
    }
  });
}

export function renderMarkdown(src: string): string {
  ensureHooks();
  let html: string;
  try {
    html = marked.parse(src) as string;
  } catch {
    html = `<p>${escapeHtml(src)}</p>`;
  }
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ['target', 'data-copy', 'data-file-path'],
    FORBID_TAGS: ['style', 'form', 'input', 'textarea', 'select', 'iframe'],
  });
}

/**
 * A whole Markdown file for the reader. baseDir is the file's folder (absolute
 * Mac path or relative to the work folder); front matter is dropped.
 */
export function renderDocument(src: string, baseDir: string): string {
  ensureHooks();
  const body = src.replace(/^\uFEFF/, '').replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/, '');
  currentBase = baseDir || null;
  try {
    let html: string;
    try {
      html = readerMarked.parse(body) as string;
    } catch {
      html = `<p>${escapeHtml(body)}</p>`;
    }
    return DOMPurify.sanitize(html, {
      ADD_ATTR: ['target', 'data-file-path'],
      FORBID_TAGS: ['style', 'form', 'input', 'textarea', 'select', 'iframe', 'button'],
    });
  } finally {
    currentBase = null;
  }
}

/** Where a top-level block (paragraph, heading, list, quote, code, table…) sits in the source. */
export type DocBlock = {
  type: string;
  /** Offsets into the LF text passed to parseDocument (front matter included). */
  start: number;
  end: number;
  /** A top-level list: where each of its items sits (they tile the list). */
  items?: Array<{ start: number; end: number }>;
};

const FRONT_MATTER = /^---\n[\s\S]*?\n---[ \t]*(\n|$)/;

/**
 * The reader's rendering, plus where every block came from so a double-tap can
 * edit that block's Markdown. `lf` is the file with LF line ends (BOM kept).
 * Each top-level element carries data-b="<block index>"; the text is exactly
 * what renderDocument produces, so highlights keep their offsets.
 */
export function parseDocument(lf: string, baseDir: string): { html: string; blocks: DocBlock[] } {
  ensureHooks();
  const bom = lf.charCodeAt(0) === 0xfeff ? 1 : 0;
  const front = FRONT_MATTER.exec(lf.slice(bom));
  const bodyStart = bom + (front ? front[0].length : 0);
  const body = lf.slice(bodyStart);
  currentBase = baseDir || null;
  try {
    let tokens: ReturnType<typeof readerMarked.lexer>;
    try {
      tokens = readerMarked.lexer(body);
    } catch {
      const html = DOMPurify.sanitize(`<p data-b="0">${escapeHtml(body)}</p>`, { ADD_ATTR: ['data-b'] });
      return { html, blocks: [{ type: 'paragraph', start: bodyStart, end: lf.length }] };
    }
    // Token raws tile the body (checked on 4,000 real files); if one ever doesn't
    // match, it gets whatever lies between its neighbours.
    const found: Array<number | null> = [];
    let cursor = 0;
    for (const t of tokens) {
      const at = body.startsWith(t.raw, cursor) ? cursor : t.raw ? body.indexOf(t.raw, cursor) : -1;
      if (at < 0) found.push(null);
      else {
        found.push(at);
        cursor = at + t.raw.length;
      }
    }
    const blocks: DocBlock[] = tokens.map((t, i) => {
      const at = found[i];
      let start: number;
      let end: number;
      if (at == null) {
        let prevEnd = 0;
        for (let j = i - 1; j >= 0; j--) {
          if (found[j] != null) {
            prevEnd = found[j]! + tokens[j].raw.length;
            break;
          }
        }
        let nextStart = body.length;
        for (let j = i + 1; j < tokens.length; j++) {
          if (found[j] != null) {
            nextStart = found[j]!;
            break;
          }
        }
        start = prevEnd;
        end = Math.max(prevEnd, nextStart);
      } else {
        start = at;
        end = at + t.raw.length;
      }
      const block: DocBlock = { type: t.type, start: bodyStart + start, end: bodyStart + end };
      if (t.type === 'list' && at != null) {
        const items: Array<{ start: number; end: number }> = [];
        let c = at;
        for (const item of (t as { items: Array<{ raw: string }> }).items) {
          if (!body.startsWith(item.raw, c)) {
            items.length = 0;
            break;
          }
          items.push({ start: bodyStart + c, end: bodyStart + c + item.raw.length });
          c += item.raw.length;
        }
        if (items.length) block.items = items;
      }
      return block;
    });
    let html = '';
    tokens.forEach((t, i) => {
      const part = readerMarked.parser([t]) as string;
      if (!part || t.type === 'space' || t.type === 'def') html += part;
      else if (t.type === 'html') html += tagTopLevel(part, i);
      else html += part.replace(/^(\s*<[a-zA-Z][\w-]*)/, `$1 data-b="${i}"`);
    });
    html = DOMPurify.sanitize(html, {
      ADD_ATTR: ['target', 'data-file-path', 'data-b'],
      FORBID_TAGS: ['style', 'form', 'input', 'textarea', 'select', 'iframe', 'button'],
    });
    return { html, blocks };
  } finally {
    currentBase = null;
  }
}

/** Raw HTML blocks may hold several elements: tag every top-level one. */
function tagTopLevel(part: string, index: number): string {
  if (typeof document === 'undefined') return part;
  const t = document.createElement('template');
  t.innerHTML = part;
  for (const el of Array.from(t.content.children)) el.setAttribute('data-b', String(index));
  return t.innerHTML;
}

/** Copy text to the clipboard; falls back to execCommand on insecure origins. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
