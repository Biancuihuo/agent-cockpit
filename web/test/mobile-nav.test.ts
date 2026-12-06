// @vitest-environment jsdom
// Mobile Safari / Home Screen Web App navigation safeguards:
// 1. Standalone mode keeps "新对话" in-place instead of opening a target=_blank modal sheet.
// 2. Opening the sidebar drawer or file drawer intercepts Back instead of leaving the workspace.
// 3. Double-tapping the Markdown reader's top-left "<" button never calls history.back() twice.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { openReader, ReaderHost } from '../src/components/MdReader';
import { store } from '../src/lib/store';
import type { Bootstrap } from '../src/lib/types';

const BOOT: Bootstrap = {
  protocol: 1,
  workspaceId: 'test',
  portalUrl: 'https://portal.example.com/',
  models: [{ value: 'opus', displayName: 'Opus', description: '', efforts: ['high'] }],
  defaults: { model: 'opus', effort: 'high' },
  limits: { maxUploadBytes: 1024, maxImageEdge: 1568 },
};

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  history.replaceState(null, '', '/s/existing');
  vi.stubGlobal(
    'matchMedia',
    vi.fn((q: string) => ({
      matches: q.includes('display-mode: standalone'),
      addEventListener() {},
      removeEventListener() {},
    })),
  );
  vi.spyOn(store, 'getState').mockReturnValue({
    ...store.getState(),
    bootstrap: BOOT,
    sessionsLoaded: true,
    conn: 'open',
    sessions: [
      { id: 'existing', title: '现有对话', createdAt: '2026-11-28T00:00:00Z', updatedAt: '2026-11-28T00:00:00Z', sizeBytes: 100, archived: false, running: false },
      { id: 'other', title: '另一个对话', createdAt: '2026-11-28T00:01:00Z', updatedAt: '2026-11-28T00:01:00Z', sizeBytes: 100, archived: false, running: false },
    ],
  });
  vi.spyOn(store, 'openSession').mockImplementation(() => undefined);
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

describe('mobile standalone & top-left back safeguards', () => {
  it('navigates new-chat links in place when running in standalone web app mode', async () => {
    await act(async () => root.render(createElement(App)));
    const topNew = host.querySelector<HTMLAnchorElement>('header.topbar a[href="/new"]')!;
    const preventDefault = vi.fn();
    await act(async () => Simulate.click(topNew, { button: 0, preventDefault }));
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(location.pathname).toBe('/new');
    const portalLink = host.querySelector<HTMLAnchorElement>('a.sb-portal')!;
    expect(portalLink.getAttribute('href')).toBe('https://portal.example.com/?portal=1');
  });

  it('pushes history state for mobile drawer and closes it on popstate without leaving the session', async () => {
    const pushSpy = vi.spyOn(history, 'pushState');
    await act(async () => root.render(createElement(App)));
    const aside = host.querySelector('aside.sidebar')!;
    expect(aside.className).toBe('sidebar drawer');

    await act(async () => Simulate.click(host.querySelector('button[aria-label="打开对话列表"]')!));
    expect(aside.className).toBe('sidebar drawer open');
    expect(pushSpy).toHaveBeenCalledWith(expect.objectContaining({ ws2Drawer: true }), '');
    expect(history.state).toMatchObject({ ws2Drawer: true });

    // Simulate system Back popping the drawer state while staying on /s/existing.
    history.replaceState(null, '', '/s/existing');
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
    });
    expect(aside.className).toBe('sidebar drawer');
    expect(location.pathname).toBe('/s/existing');
  });

  it('replaces the drawer history entry when opening another session from the drawer', async () => {
    const replaceSpy = vi.spyOn(history, 'replaceState');
    await act(async () => root.render(createElement(App)));
    await act(async () => Simulate.click(host.querySelector('button[aria-label="打开对话列表"]')!));
    const otherBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button.sess-main')).find((b) =>
      b.textContent?.includes('另一个对话'),
    )!;
    await act(async () => Simulate.click(otherBtn));
    expect(replaceSpy).toHaveBeenCalledWith(null, '', '/s/other');
    expect(location.pathname).toBe('/s/other');
    expect(host.querySelector('aside.sidebar')!.className).toBe('sidebar drawer');
  });

  it('guards Markdown reader top-left back button against rapid double-tap overshoot', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(new TextEncoder().encode('# 标题\n\n正文'), { status: 200 }),
        ),
      ),
    );
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);
    await act(async () => root.render(createElement(ReaderHost, { notes: false })));
    await act(async () => openReader('test.md'));

    const backBtn = host.querySelector<HTMLButtonElement>('button.rdr-btn[aria-label="返回"]')!;
    expect(backBtn).toBeTruthy();

    // Tap twice before popstate settles: history.back() must only fire once.
    await act(async () => {
      Simulate.click(backBtn);
      Simulate.click(backBtn);
    });
    expect(backSpy).toHaveBeenCalledTimes(1);
  });

  it('windows large session lists to avoid iOS drawer DOM/GPU crashes while keeping full search', async () => {
    const many = Array.from({ length: 1200 }, (_, i) => ({
      id: `s-${i}`,
      title: i === 1150 ? '很早之前的特殊会话' : `对话 ${i}`,
      createdAt: '2026-11-28T00:00:00Z',
      updatedAt: '2026-11-28T00:00:00Z',
      sizeBytes: 100,
      archived: false,
      running: false,
    }));
    vi.spyOn(store, 'getState').mockReturnValue({
      ...store.getState(),
      bootstrap: BOOT,
      sessionsLoaded: true,
      conn: 'open',
      sessions: many,
    });
    await act(async () => root.render(createElement(App)));
    // Closed mobile drawer mounts 0 session rows.
    expect(host.querySelectorAll('.sess').length).toBe(0);

    // Opening drawer renders only the first 60 rows + load-more control.
    await act(async () => Simulate.click(host.querySelector('button[aria-label="打开对话列表"]')!));
    expect(host.querySelectorAll('.sess').length).toBe(60);
    expect(host.querySelector('.sb-more')?.textContent).toContain('1140');

    // Searching still finds session #1150 across all 1200 sessions in memory.
    const search = host.querySelector<HTMLInputElement>('.sb-search input')!;
    await act(async () => Simulate.change(search, { target: { value: '特殊会话' } } as never));
    expect(host.querySelectorAll('.sess').length).toBe(1);
    expect(host.querySelector('.sess-title')?.textContent).toContain('很早之前的特殊会话');
  });

  it('does not mutate window.history for mobile drawer on iOS standalone web apps', async () => {
    Object.defineProperty(navigator, 'standalone', { value: true, configurable: true });
    try {
      const pushSpy = vi.spyOn(history, 'pushState');
      const backSpy = vi.spyOn(history, 'back');
      await act(async () => root.render(createElement(App)));
      await act(async () => Simulate.click(host.querySelector('button[aria-label="打开对话列表"]')!));
      expect(host.querySelector('aside.sidebar')!.className).toBe('sidebar drawer open');
      expect(pushSpy).not.toHaveBeenCalled();

      await act(async () => Simulate.click(host.querySelector('.drawer-backdrop')!));
      expect(host.querySelector('aside.sidebar')!.className).toBe('sidebar drawer');
      expect(backSpy).not.toHaveBeenCalled();
    } finally {
      delete (navigator as Navigator & { standalone?: boolean }).standalone;
    }
  });
});
