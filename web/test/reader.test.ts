// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { joinPath, renderDocument, renderMarkdown } from '../src/lib/markdown';
import { mergeRects, relocate } from '../src/lib/reader';
import { enqueue, pendingFor, queued, retryable, withQueued } from '../src/lib/noteQueue';
import { ApiError } from '../src/lib/api';
import type { DocNote } from '../src/lib/types';

describe('reader markdown', () => {
  it('joins paths and folds ./ and ../', () => {
    expect(joinPath('/Users/a/学习/讲义', 'img/1.png')).toBe('/Users/a/学习/讲义/img/1.png');
    expect(joinPath('/Users/a/学习/讲义', '../你的理解.md')).toBe('/Users/a/学习/你的理解.md');
    expect(joinPath('/Users/a/学习/讲义/', './x.md')).toBe('/Users/a/学习/讲义/x.md');
    expect(joinPath('0-原石/学习', '../a.md')).toBe('0-原石/a.md');
  });

  it('resolves relative links and images next to the document, not at the work folder root', () => {
    const html = renderDocument('![图](img/a.png)\n\n[上一层](../你的理解.md) [网页](https://example.com)', '/Users/bpj/Desktop/Claude/学习/讲义');
    const div = document.createElement('div');
    div.innerHTML = html;
    expect(div.querySelector('img')!.getAttribute('data-file-path')).toBe('/Users/bpj/Desktop/Claude/学习/讲义/img/a.png');
    const [mac, web] = Array.from(div.querySelectorAll('a'));
    expect(mac.getAttribute('data-file-path')).toBe('/Users/bpj/Desktop/Claude/学习/你的理解.md');
    expect(web.getAttribute('target')).toBe('_blank');
  });

  it('drops front matter and renders code without the chat copy button', () => {
    const html = renderDocument('---\nname: x\n---\n\n# 标题\n\n```py\nprint(1)\n```\n', '');
    expect(html).not.toContain('name: x');
    expect(html).toContain('<h1>标题</h1>');
    expect(html).not.toContain('复制');
    expect(html).toContain('print(1)');
  });

  it('chat rendering is unchanged: relative paths stay relative to the work folder', () => {
    renderDocument('[a](x.md)', '/Users/bpj/Desktop/Claude/学习');
    const div = document.createElement('div');
    div.innerHTML = renderMarkdown('[a](讲义/x.md)');
    expect(div.querySelector('a')!.getAttribute('data-file-path')).toBe('讲义/x.md');
  });
});

describe('highlight anchoring', () => {
  it('keeps a highlight whose text is still in place', () => {
    expect(relocate('信任是一个除法', { start: 3, end: 5, text: '一个' })).toEqual({ start: 3, end: 5 });
  });
  it('moves a highlight to the nearest copy of its text after the file was edited', () => {
    const full = '一个开头。新加了一段话。分母是除号，分母是除号。';
    expect(relocate(full, { start: 2, end: 5, text: '分母是' })).toEqual({ start: 12, end: 15 });
    expect(relocate(full, { start: 30, end: 33, text: '分母是' })).toEqual({ start: 18, end: 21 });
  });
  it('gives up when the text is gone', () => {
    expect(relocate('完全不同的内容', { start: 0, end: 2, text: '信任' })).toBeNull();
  });
  it('merges rects on one line', () => {
    const merged = mergeRects([
      { left: 0, top: 10, right: 50, bottom: 30 },
      { left: 52, top: 10, right: 90, bottom: 30 },
      { left: 0, top: 40, right: 40, bottom: 60 },
    ]);
    expect(merged).toEqual([
      { left: 0, top: 10, right: 90, bottom: 30 },
      { left: 0, top: 40, right: 40, bottom: 60 },
    ]);
  });
});

describe('unsent notes queue', () => {
  beforeEach(() => localStorage.clear());
  const note = (id: string, extra: Partial<DocNote> = {}): DocNote => ({ id, start: 0, end: 2, text: '信任', style: 'marker', ...extra });

  it('applies queued changes on top of what the server returned', () => {
    enqueue({ path: '/a.md', upsert: note('n-new') });
    enqueue({ path: '/a.md', remove: 'n-old' });
    enqueue({ path: '/b.md', upsert: note('n-other') });
    const out = withQueued('/a.md', [note('n-old'), note('n-keep')]);
    expect(out.map((n) => n.id)).toEqual(['n-keep', 'n-new']);
    expect(pendingFor('/a.md')).toBe(2);
    expect(queued()).toHaveLength(3);
  });

  it('retries network and server errors, not refused notes', () => {
    expect(retryable(new ApiError(0, 'NETWORK', 'x'))).toBe(true);
    expect(retryable(new ApiError(503, 'DEVICE_OFFLINE', 'x'))).toBe(true);
    expect(retryable(new ApiError(400, 'INVALID_NOTE', 'x'))).toBe(false);
    expect(retryable(new Error('boom'))).toBe(true);
  });
});
