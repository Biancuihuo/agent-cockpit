// @vitest-environment jsdom
// Folding / unfolding a foldable resizes the page in place (no reload): the
// layout must switch live and keep the sidebar's state.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { store } from '../src/lib/store';
import type { Bootstrap } from '../src/lib/types';

const BOOT: Bootstrap = {
  protocol: 1, workspaceId: 'test', portalUrl: 'https://portal.test/',
  models: [{ value: 'opus', displayName: 'Opus', description: '', efforts: ['high'] }],
  defaults: { model: 'opus', effort: 'high' }, limits: { maxUploadBytes: 1024, maxImageEdge: 1568 },
};

let root: Root;
let host: HTMLDivElement;
let wide = false;
const listeners = new Set<() => void>();

function setWide(value: boolean) {
  wide = value;
  for (const fn of [...listeners]) fn();
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  history.replaceState(null, '', '/s/existing');
  wide = false;
  listeners.clear();
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
    get matches() { return query.includes('min-width: 720px') ? wide : false; },
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
  })));
  vi.spyOn(store, 'getState').mockReturnValue({ ...store.getState(), bootstrap: BOOT, sessionsLoaded: true, conn: 'open' });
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

describe('fold / unfold', () => {
  it('turns the drawer into the permanent sidebar and back without remounting it', async () => {
    await act(async () => root.render(createElement(App)));
    const aside = host.querySelector('aside.sidebar')!;
    expect(aside.className).toBe('sidebar drawer');
    expect(aside.hasAttribute('inert')).toBe(true);

    await act(async () => Simulate.click(host.querySelector('button[aria-label="打开对话列表"]')!));
    expect(aside.className).toBe('sidebar drawer open');
    expect(aside.hasAttribute('inert')).toBe(false);
    const search = aside.querySelector<HTMLInputElement>('.sb-search input')!;
    await act(async () => Simulate.change(search, { target: { value: '周报' } } as never));

    // Unfold: same element, now the permanent sidebar; the search text is kept.
    await act(async () => setWide(true));
    expect(host.querySelector('aside.sidebar')).toBe(aside);
    expect(aside.className).toBe('sidebar');
    expect(aside.hasAttribute('inert')).toBe(false);
    expect(host.querySelector('.drawer-backdrop')).toBeNull();
    expect(host.querySelector('button[aria-label="打开对话列表"]')).toBeNull();
    expect(aside.querySelector<HTMLInputElement>('.sb-search input')!.value).toBe('周报');

    // Fold again: back to a closed drawer (not popping open over the chat).
    await act(async () => setWide(false));
    expect(host.querySelector('aside.sidebar')).toBe(aside);
    expect(aside.className).toBe('sidebar drawer');
    expect(aside.hasAttribute('inert')).toBe(true);
    expect(aside.querySelector<HTMLInputElement>('.sb-search input')!.value).toBe('周报');
    expect(location.pathname).toBe('/s/existing');
  });

  it('keeps the composer text when the layout switches', async () => {
    await act(async () => root.render(createElement(App)));
    const input = host.querySelector<HTMLTextAreaElement>('.composer-input')!;
    await act(async () => Simulate.change(input, { target: { value: '还没发出去的草稿' } } as never));
    await act(async () => setWide(true));
    await act(async () => setWide(false));
    expect(host.querySelector('.composer-input')).toBe(input);
    expect(input.value).toBe('还没发出去的草稿');
  });
});
