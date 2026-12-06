// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applySplice,
  diffOps,
  editSplice,
  insideWorkFolder,
  mapPos,
  mapRange,
  rebase,
  remapNotes,
  sourceCaret,
  splitTrail,
  targetRange,
  textChange,
  toLf,
  withEol,
  type EditTarget,
} from '../src/lib/docEdit';
import { parseDocument, renderDocument } from '../src/lib/markdown';
import { ReaderEngine } from '../src/lib/reader';
import { withQueued } from '../src/lib/noteQueue';
import { elementAt, openReader, pickTarget, ReaderHost, tagListItems } from '../src/components/MdReader';
import type { DocNote } from '../src/lib/types';

const BOM = String.fromCharCode(0xfeff);
const SAMPLE = [
  '---',
  'title: x',
  '---',
  '',
  '# 信任为什么是一个除法',
  '',
  '分母是**除号**，不是减号。',
  '第二行接着写。',
  '',
  '- 第一条',
  '- 第二条，[链接](../你的理解.md)',
  '  - 嵌套的一条',
  '- 第三条',
  '',
  '> 引用一段',
  '> 第二行',
  '',
  '```py',
  'print(1)',
  '```',
  '',
  '| a | b |',
  '| - | - |',
  '| 1 | 2 |',
  '',
  '<div>原样 HTML</div>',
  '<p>第二个元素</p>',
  '',
  '1. 有序',
  '2. 第二',
  '',
  '最后一段。',
  '',
].join('\n');

function mount(html: string): HTMLDivElement {
  const div = document.createElement('div');
  div.innerHTML = html;
  return div;
}

describe('parseDocument', () => {
  it('renders the same text as before, so highlights keep their offsets', () => {
    const docs = [SAMPLE, `${BOM}# 标题\n\n正文`, '没有结尾换行', '', '---\na: 1\n---\n', '段落\n\n[x]: https://example.com\n\n[x] 引用式链接\n'];
    for (const src of docs) {
      const before = mount(renderDocument(src, '/Users/a/学习')).textContent;
      const after = mount(parseDocument(toLf(src).lf, '/Users/a/学习').html).textContent;
      expect(after).toBe(before);
    }
  });

  it('knows where every block came from', () => {
    const { html, blocks } = parseDocument(SAMPLE, '/Users/a/学习');
    // The blocks tile everything after the front matter.
    expect(blocks[0].start).toBe('---\ntitle: x\n---\n'.length);
    for (let i = 1; i < blocks.length; i++) expect(blocks[i].start).toBe(blocks[i - 1].end);
    expect(blocks[blocks.length - 1].end).toBe(SAMPLE.length);
    const div = mount(html);
    const tagged = Array.from(div.children).map((el) => [el.tagName, el.getAttribute('data-b')]);
    expect(tagged.map(([t]) => t)).toEqual(['H1', 'P', 'UL', 'BLOCKQUOTE', 'PRE', 'TABLE', 'DIV', 'P', 'OL', 'P']);
    // Each tagged element's block source holds its text.
    for (const el of Array.from(div.children)) {
      const b = blocks[Number(el.getAttribute('data-b'))];
      const text = (el.textContent || '').trim();
      expect(SAMPLE.slice(b.start, b.end)).toContain(text[0]);
      expect(SAMPLE.slice(b.start, b.end)).toContain(text[text.length - 1]);
    }
    // Both elements of the raw HTML block point at the same block.
    const [d, p] = [div.children[6], div.children[7]];
    expect(d.getAttribute('data-b')).toBe(p.getAttribute('data-b'));
    // Relative links still resolve next to the file.
    expect(div.querySelector('a')!.getAttribute('data-file-path')).toBe('/Users/a/你的理解.md');
  });

  it('maps the items of top-level lists', () => {
    const { html, blocks } = parseDocument(SAMPLE, '');
    const ul = blocks.find((b) => b.type === 'list')!;
    expect(ul.items!.map((it) => SAMPLE.slice(it.start, it.end))).toEqual(['- 第一条\n', '- 第二条，[链接](../你的理解.md)\n  - 嵌套的一条\n', '- 第三条']);
    const div = mount(html);
    tagListItems(div, blocks);
    expect(Array.from(div.querySelectorAll(':scope > ul > li')).map((li) => li.getAttribute('data-li'))).toEqual(['0', '1', '2']);
    expect(div.querySelector('ul ul li')!.hasAttribute('data-li')).toBe(false);
  });

  it('keeps offsets right with a BOM and CRLF line ends', () => {
    const crlf = `${BOM}# 标题\r\n\r\n正文一段。\r\n`;
    const { lf, eol } = toLf(crlf);
    expect(eol).toBe('\r\n');
    const { blocks } = parseDocument(lf, '');
    expect(blocks.map((b) => lf.slice(b.start, b.end))).toEqual(['# 标题', '\n\n', '正文一段。\n']);
    expect(withEol(lf, eol)).toBe(crlf);
  });
});

describe('editing a block', () => {
  const doc = 'A 段\n\n## 标题\n\n- 一\n- 二\n- 三\n\nC 段\n';
  const { blocks } = parseDocument(doc, '');
  const edit = (target: EditTarget, text: string) => applySplice(doc, editSplice(doc, blocks, target, text));
  const at = (prefix: string) => blocks.findIndex((b) => doc.slice(b.start, b.end).startsWith(prefix));

  it('replaces just that block and keeps its line breaks', () => {
    expect(edit({ block: at('A 段') }, 'A 段改了\n\n多了一段')).toBe('A 段改了\n\n多了一段\n\n## 标题\n\n- 一\n- 二\n- 三\n\nC 段\n');
    expect(edit({ block: at('C 段') }, 'C 段改了')).toBe('A 段\n\n## 标题\n\n- 一\n- 二\n- 三\n\nC 段改了\n');
    expect(edit({ block: at('## 标题') }, '## 新标题\n\n\n')).toBe('A 段\n\n## 新标题\n\n- 一\n- 二\n- 三\n\nC 段\n');
  });

  it('deleting a block takes its blank lines with it', () => {
    expect(edit({ block: at('A 段') }, '')).toBe('## 标题\n\n- 一\n- 二\n- 三\n\nC 段\n');
    expect(edit({ block: at('- 一') }, '')).toBe('A 段\n\n## 标题\n\nC 段\n');
    expect(edit({ block: at('C 段') }, '')).toBe('A 段\n\n## 标题\n\n- 一\n- 二\n- 三\n');
  });

  it('edits and deletes one list item', () => {
    const list = at('- 一');
    expect(edit({ block: list, item: 1 }, '- 二改了\n- 新加的')).toBe('A 段\n\n## 标题\n\n- 一\n- 二改了\n- 新加的\n- 三\n\nC 段\n');
    expect(edit({ block: list, item: 0 }, '')).toBe('A 段\n\n## 标题\n\n- 二\n- 三\n\nC 段\n');
    expect(edit({ block: list, item: 2 }, '')).toBe('A 段\n\n## 标题\n\n- 一\n- 二\n\nC 段\n');
    expect(splitTrail(doc.slice(targetRange(blocks, { block: list, item: 0 }, doc).start, targetRange(blocks, { block: list, item: 0 }, doc).end))).toEqual({ shown: '- 一', trail: '\n' });
  });

  it('writes into an empty file', () => {
    expect(applySplice('', editSplice('', [], { append: true }, '第一句'))).toBe('第一句\n');
    const fm = '---\na: 1\n---\n';
    expect(applySplice(fm, editSplice(fm, parseDocument(fm, '').blocks, { append: true }, '正文'))).toBe('---\na: 1\n---\n\n正文\n');
  });

  it('puts the change on a file that changed elsewhere, when the old block is still there once', () => {
    expect(rebase('新开头\n\nA 段\n\nC 段\n', 'A 段', 'A 段改了')).toEqual({ text: '新开头\n\nA 段改了\n\nC 段\n', at: 5 });
    expect(rebase('A 段\n\nA 段\n', 'A 段', 'x')).toBeNull();
    expect(rebase('完全不同\n', 'A 段', 'x')).toBeNull();
  });
});

describe('caret placement', () => {
  it('lands after the same words in the Markdown', () => {
    // Between 号 and ，: the longer match (the words after) wins, so after the closing **.
    expect(sourceCaret('分母是**除号**，不是减号。', '分母是除号', '，不是减号。')).toBe('分母是**除号**'.length);
    expect(sourceCaret('分母是**除号**，不是减号。', '分母是除', '号，不是减号。')).toBe('分母是**除'.length);
    expect(sourceCaret('## 信任为什么', '', '信任为什么')).toBe(3);
    expect(sourceCaret('- 第一条', '第一条', '')).toBe('- 第一条'.length);
    expect(sourceCaret('一句[链接](x.md)结尾', '一句链', '接结尾')).toBe('一句[链'.length);
  });
  it('picks the copy at the same relative place when words repeat', () => {
    const src = '好的。好的。好的。';
    expect(sourceCaret(src, '好的。好的。好', '的。')).toBe(7);
  });
});

describe('highlights after an edit', () => {
  const note = (id: string, start: number, end: number, text: string): DocNote => ({ id, start, end, text, style: 'marker', note: '' });

  it('maps ranges through one change', () => {
    const c = textChange('0123456789', '01234XX56789'); // inserted at 5
    expect(mapRange(c, 0, 3)).toEqual({ start: 0, end: 3 });
    expect(mapRange(c, 6, 8)).toEqual({ start: 8, end: 10 });
    expect(mapRange(c, 3, 7)).toEqual({ start: 3, end: 9 }); // the insertion sits inside it
  });

  it('moves, stretches or trims highlights and leaves the rest alone', () => {
    const oldFull = '开头一句。分母是除号。结尾一句。';
    const newFull = '新加的开头一句。分母是除号，不是减号。结尾一句。';
    const placed = [
      { note: note('a', 0, 4, '开头一句'), start: 0, end: 4 },
      { note: note('b', 5, 11, '分母是除号。'), start: 5, end: 11 },
      { note: note('c', 11, 16, '结尾一句。'), start: 11, end: 16 },
    ];
    const moved = remapNotes(oldFull, newFull, placed);
    const byId = Object.fromEntries(moved.map((n) => [n.id, n]));
    expect(newFull.slice(byId.a.start, byId.a.end)).toBe('开头一句');
    expect(byId.b.text).toBe('分母是除号，不是减号。');
    expect(newFull.slice(byId.c.start, byId.c.end)).toBe('结尾一句。');
    expect(remapNotes(oldFull, oldFull, placed)).toEqual([]);
  });

  it('two fixes in one paragraph leave the highlight between them exactly as it was', () => {
    const oldFull = '错字一。中间这句划了线。错字二。';
    const newFull = '对字一。中间这句划了线。对的字二。';
    const ops = diffOps(oldFull, newFull)!;
    expect(ops.filter((o) => o.op !== 'eq').length).toBeGreaterThanOrEqual(2);
    const start = oldFull.indexOf('中间');
    const end = start + '中间这句划了线。'.length;
    expect(newFull.slice(mapPos(ops, start, 'start'), mapPos(ops, end, 'end'))).toBe('中间这句划了线。');
    expect(remapNotes(oldFull, newFull, [{ note: note('m', start, end, '中间这句划了线。'), start, end }])).toEqual([]);
    // Words typed right at a highlight's edges don't join it; words typed inside do.
    const ops2 = diffOps('甲乙丙', '甲X乙Y丙Z')!;
    expect([mapPos(ops2, 1, 'start'), mapPos(ops2, 2, 'end')]).toEqual([2, 3]);
    expect([mapPos(ops2, 1, 'start'), mapPos(ops2, 3, 'end')]).toEqual([2, 5]);
  });

  it('a highlight whose words were rewritten is left for the notes list to show as lost', () => {
    const moved = remapNotes('甲乙丙丁戊', '甲XYZ戊', [{ note: note('a', 1, 4, '乙丙丁'), start: 1, end: 4 }]);
    expect(moved).toEqual([]);
  });

  it('queued batch updates apply over the server copy', () => {
    localStorage.clear();
    localStorage.setItem('ws2:reader-queue', JSON.stringify([{ path: '/a.md', upserts: [note('a', 4, 6, '分母')] }]));
    const out = withQueued('/a.md', [note('a', 0, 2, '分母'), note('b', 8, 9, 'x')]);
    expect(out.find((n) => n.id === 'a')!.start).toBe(4);
  });
});

describe('which files can be edited', () => {
  it('only inside the work folder', () => {
    expect(insideWorkFolder('讲义/1.md', '/Users/a/Claude')).toBe(true);
    expect(insideWorkFolder('/Users/a/Claude/讲义/1.md', '/Users/a/Claude')).toBe(true);
    expect(insideWorkFolder('/Users/a/Library/Caches/ClaudeVPSBridge/x.md', '/Users/a/Claude')).toBe(false);
    expect(insideWorkFolder('/Users/a/Claude2/x.md', '/Users/a/Claude')).toBe(false);
    expect(insideWorkFolder('/Users/a/Claude/x.md', undefined)).toBe(false);
  });
});

describe('double tap in the engine', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(document, { elementFromPoint: () => null });
  });
  afterEach(() => vi.useRealTimers());

  function setup(withDouble: boolean) {
    const wrap = document.createElement('div');
    const content = document.createElement('div');
    content.innerHTML = '<p>一段字</p>';
    const marks = document.createElement('div');
    const ui = document.createElement('div');
    wrap.append(marks, content, ui);
    document.body.append(wrap);
    const calls: string[] = [];
    const engine = new ReaderEngine(wrap, content, marks, ui, {
      onSelect: () => {},
      onTapMark: () => calls.push('mark'),
      onTapLink: () => calls.push('link'),
      onTapImage: () => calls.push('image'),
      onTapBlank: () => calls.push('blank'),
      onDoubleTap: withDouble ? () => calls.push('double') : undefined,
      isBlocked: () => false,
    });
    engine.reindex();
    const click = () => {
      const p = content.querySelector('p')!;
      p.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 20, clientY: 20 }));
      p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: 20, clientY: 20 }));
    };
    return { calls, click, done: () => (engine.destroy(), wrap.remove()) };
  }

  it('a double click edits and does not also toggle the bars', () => {
    const t = setup(true);
    t.click();
    vi.advanceTimersByTime(150);
    t.click();
    vi.advanceTimersByTime(1000);
    expect(t.calls).toEqual(['double']);
    t.done();
  });

  it('a single tap still toggles the bars, a moment later', () => {
    const t = setup(true);
    t.click();
    expect(t.calls).toEqual([]);
    vi.advanceTimersByTime(400);
    expect(t.calls).toEqual(['blank']);
    t.click();
    vi.advanceTimersByTime(400);
    expect(t.calls).toEqual(['blank', 'blank']);
    t.done();
  });

  it('without editing (employees) a tap acts at once, as before', () => {
    const t = setup(false);
    t.click();
    expect(t.calls).toEqual(['blank']);
    t.click();
    expect(t.calls).toEqual(['blank', 'blank']);
    t.done();
  });

  const touchOn = (el: Element, type: string, x = 20, y = 20) => {
    const t = { identifier: 1, target: el, clientX: x, clientY: y };
    const ev = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'touches', { value: type === 'touchend' ? [] : [t] });
    Object.defineProperty(ev, 'changedTouches', { value: [t] });
    el.dispatchEvent(ev);
    return ev;
  };

  it('iOS: one tap as touches, the second only as a dblclick — that is the double tap', () => {
    const t = setup(true);
    const p = document.querySelector('p')!;
    touchOn(p, 'touchstart');
    const end = touchOn(p, 'touchend');
    // The tap must not be cancelled, or iOS sends no dblclick at all.
    expect(end.defaultPrevented).toBe(false);
    // What iOS sends next: mouse events and clicks (ignored), then the dblclick.
    p.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 20, clientY: 20 }));
    p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: 20, clientY: 20 }));
    const click = new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 });
    p.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    vi.advanceTimersByTime(60);
    p.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    vi.advanceTimersByTime(1000);
    expect(t.calls).toEqual(['double']);
    t.done();
  });

  it('a single touch tap is still one tap (its mouse echo is not a second one)', () => {
    const t = setup(true);
    const p = document.querySelector('p')!;
    touchOn(p, 'touchstart');
    touchOn(p, 'touchend');
    p.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 20, clientY: 20 }));
    p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: 20, clientY: 20 }));
    vi.advanceTimersByTime(1000);
    expect(t.calls).toEqual(['blank']);
    t.done();
  });

  it('a mouse double click counts once, not twice', () => {
    const t = setup(true);
    const p = document.querySelector('p')!;
    t.click();
    vi.advanceTimersByTime(100);
    t.click();
    p.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    vi.advanceTimersByTime(1000);
    expect(t.calls).toEqual(['double']);
    t.done();
  });

  it('employees: taps are still cancelled and dblclick does nothing', () => {
    const t = setup(false);
    const p = document.querySelector('p')!;
    touchOn(p, 'touchstart');
    expect(touchOn(p, 'touchend').defaultPrevented).toBe(true);
    p.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    expect(t.calls).toEqual(['blank']);
    t.done();
  });
});

describe('picking the block under the finger', () => {
  it('finds the paragraph, the list item, or the element of a raw HTML block', () => {
    const { html, blocks } = parseDocument(SAMPLE, '');
    const div = mount(html);
    tagListItems(div, blocks);
    const p = div.querySelector(':scope > p')!;
    expect(pickTarget(div, blocks, p.querySelector('strong'), 0)!.target).toEqual({ block: Number(p.getAttribute('data-b')) });
    const nested = div.querySelector('ul ul li')!;
    const ulBlock = Number(div.querySelector(':scope > ul')!.getAttribute('data-b'));
    expect(pickTarget(div, blocks, nested, 0)!.target).toEqual({ block: ulBlock, item: 1 });
    const second = div.children[7];
    const picked = pickTarget(div, blocks, second, 0)!;
    expect(picked.target).toEqual({ block: Number(div.children[6].getAttribute('data-b')) });
    expect(picked.els).toHaveLength(2);
    const li = div.querySelector(':scope > ul > li[data-li="2"]')!;
    expect(elementAt(div, blocks, blocks[ulBlock].items![2].start)).toBe(li);
  });
});

// The whole reader: double-click a paragraph, change it, 完成 → the file is written, the page shows it.
describe('reader editing end to end', () => {
  let root: Root;
  let host: HTMLDivElement;
  const FILE = '/W/讲义/一.md';
  let disk = '# 一\n\n第一段原文。\n\n第二段。\n';
  let posts: Array<{ url: string; body: { path?: string; text?: string; baseSha256?: string; upserts?: DocNote[] } }> = [];
  const shaOf = async (text: string) =>
    Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), (b) => b.toString(16).padStart(2, '0')).join('');

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    Object.assign(document, { elementFromPoint: () => null });
    localStorage.clear();
    posts = [];
    disk = '# 一\n\n第一段原文。\n\n第二段。\n';
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          const body = JSON.parse(String(init.body));
          posts.push({ url, body });
          if (url === '/api/v2/files/content') {
            if (body.baseSha256 !== (await shaOf(disk))) return new Response(JSON.stringify({ error: { code: 'FILE_CHANGED', message: '文件刚在别处改过' } }), { status: 409 });
            disk = body.text;
            return new Response(JSON.stringify({ path: '讲义/一.md', sha256: await shaOf(disk), size: disk.length }), { status: 200 });
          }
          return new Response(JSON.stringify({ path: FILE, notes: body.upserts || [] }), { status: 200 });
        }
        if (url.startsWith('/api/v2/files/content')) return new Response(new TextEncoder().encode(disk), { status: 200 });
        if (url.startsWith('/api/v2/notes')) return new Response(JSON.stringify({ path: FILE, notes: [] }), { status: 200 });
        return new Response('{}', { status: 404 });
      }),
    );
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const flush = async () => {
    for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
  };
  const doubleClick = async (el: Element) => {
    await act(async () => {
      for (let i = 0; i < 2; i++) {
        el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 30, clientY: 30 }));
        el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: 30, clientY: 30 }));
      }
    });
  };
  const type = async (box: HTMLTextAreaElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, value);
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const open = async () => {
    await act(async () => root.render(createElement(ReaderHost, { notes: true, edit: true, workFolder: '/W' })));
    await act(async () => openReader(FILE));
    await flush();
  };
  const button = (text: string) => Array.from(host.querySelectorAll('button')).find((b) => b.textContent === text)!;

  it('double-click → the paragraph’s Markdown in a box → 完成 writes the file and shows it', async () => {
    await open();
    const p = Array.from(host.querySelectorAll('.rdr-content p')).find((x) => x.textContent === '第一段原文。')!;
    await doubleClick(p);
    const box = host.querySelector<HTMLTextAreaElement>('.rdr-edit-box')!;
    expect(box).not.toBeNull();
    expect(box.value).toBe('第一段原文。');
    expect(document.activeElement).toBe(box);
    expect((p as HTMLElement).classList.contains('rdr-edit-src')).toBe(true);
    expect(host.querySelector('.rdr-top')!.textContent).toContain('完成');
    await type(box, '第一段**改过了**。\n\n新加的一段。');
    await act(async () => button('完成').click());
    await flush();
    expect(posts[0].url).toBe('/api/v2/files/content');
    expect(posts[0].body.text).toBe('# 一\n\n第一段**改过了**。\n\n新加的一段。\n\n第二段。\n');
    expect(posts[0].body.baseSha256).toBe(await shaOf('# 一\n\n第一段原文。\n\n第二段。\n'));
    expect(host.querySelector('.rdr-edit-box')).toBeNull();
    expect(Array.from(host.querySelectorAll('.rdr-content p')).map((x) => x.textContent)).toEqual(['第一段改过了。', '新加的一段。', '第二段。']);
    expect(host.querySelector('.rdr-content strong')!.textContent).toBe('改过了');

    // A second edit starts from the saved version (its SHA-256), not the original.
    const second = Array.from(host.querySelectorAll('.rdr-content p')).find((x) => x.textContent === '第二段。')!;
    await doubleClick(second);
    await type(host.querySelector<HTMLTextAreaElement>('.rdr-edit-box')!, '第二段也改了。');
    await act(async () => button('完成').click());
    await flush();
    expect(posts[1].body.baseSha256).toBe(await shaOf('# 一\n\n第一段**改过了**。\n\n新加的一段。\n\n第二段。\n'));
    expect(disk).toBe('# 一\n\n第一段**改过了**。\n\n新加的一段。\n\n第二段也改了。\n');
  });

  it('取消 leaves the file alone; unchanged text saves nothing', async () => {
    await open();
    const p = Array.from(host.querySelectorAll('.rdr-content p')).find((x) => x.textContent === '第二段。')!;
    await doubleClick(p);
    await type(host.querySelector<HTMLTextAreaElement>('.rdr-edit-box')!, '不要了');
    await act(async () => button('取消').click());
    await flush();
    expect(host.querySelector('.rdr-edit-box')).toBeNull();
    expect((p as HTMLElement).classList.contains('rdr-edit-src')).toBe(false);
    await doubleClick(p);
    await act(async () => button('完成').click());
    await flush();
    expect(posts).toEqual([]);
    expect(disk).toBe('# 一\n\n第一段原文。\n\n第二段。\n');
  });

  it('a file changed on the Mac meanwhile: the change goes onto the new text', async () => {
    await open();
    const p = Array.from(host.querySelectorAll('.rdr-content p')).find((x) => x.textContent === '第二段。')!;
    await doubleClick(p);
    disk = '# 一\n\n电脑上刚加的一段。\n\n第一段原文。\n\n第二段。\n';
    await type(host.querySelector<HTMLTextAreaElement>('.rdr-edit-box')!, '第二段，手机上改的。');
    await act(async () => button('完成').click());
    await flush();
    expect(disk).toBe('# 一\n\n电脑上刚加的一段。\n\n第一段原文。\n\n第二段，手机上改的。\n');
    expect(Array.from(host.querySelectorAll('.rdr-content p')).map((x) => x.textContent)).toEqual(['电脑上刚加的一段。', '第一段原文。', '第二段，手机上改的。']);
  });

  it('完成 shows the text at once; a save that fails brings the box back with it, nothing lost', async () => {
    await open();
    const realFetch = globalThis.fetch as unknown as (url: string, init?: RequestInit) => Promise<Response>;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/v2/files/content' && init?.method === 'POST') {
        await gate; // the Mac answers late, and says no
        return new Response(JSON.stringify({ error: { code: 'SAVE_FAILED', message: '没有保存上，请再试一次' } }), { status: 503 });
      }
      return realFetch(url, init);
    });
    const p = Array.from(host.querySelectorAll('.rdr-content p')).find((x) => x.textContent === '第二段。')!;
    await doubleClick(p);
    await type(host.querySelector<HTMLTextAreaElement>('.rdr-edit-box')!, '第二段，手机上改的。');
    await act(async () => button('完成').click());
    // At once: the box is gone, the page shows the new text, the title says it is saving.
    expect(host.querySelector('.rdr-edit-box')).toBeNull();
    expect(Array.from(host.querySelectorAll('.rdr-content p')).map((x) => x.textContent)).toContain('第二段，手机上改的。');
    expect(host.querySelector('.rdr-top')!.textContent).toContain('正在保存');
    // Another double tap waits for it.
    await doubleClick(host.querySelector('.rdr-content p')!);
    expect(host.querySelector('.rdr-edit-box')).toBeNull();
    release();
    await flush();
    const box = host.querySelector<HTMLTextAreaElement>('.rdr-edit-box')!;
    expect(box).not.toBeNull();
    expect(box.value).toBe('第二段，手机上改的。');
    expect(host.querySelector('.rdr-toast')!.textContent).toContain('没有保存上');
    expect(disk).toBe('# 一\n\n第一段原文。\n\n第二段。\n');
    expect(host.querySelector('.rdr-top')!.textContent).toContain('完成');
  });

  it('cannot edit files outside the work folder', async () => {
    await act(async () => root.render(createElement(ReaderHost, { notes: true, edit: true, workFolder: '/Elsewhere' })));
    await act(async () => openReader(FILE));
    await flush();
    const p = host.querySelector('.rdr-content p')!;
    await doubleClick(p);
    expect(host.querySelector('.rdr-edit-box')).toBeNull();
    expect(host.querySelector('.rdr-toast')!.textContent).toContain('只能看');
  });
});
