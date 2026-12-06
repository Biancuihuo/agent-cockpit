// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { Composer } from '../src/components/Composer';
import { Store, store } from '../src/lib/store';
import type { Bootstrap } from '../src/lib/types';

const BOOT: Bootstrap = {
  protocol: 1, workspaceId: 'test', portalUrl: 'https://portal.test/',
  models: [{ value: 'opus', displayName: 'Opus', description: '', efforts: ['high'] }],
  defaults: { model: 'opus', effort: 'high' }, limits: { maxUploadBytes: 1024, maxImageEdge: 1568 },
};
const DRAFT = 'new:22222222-2222-4222-8222-222222222222';
const originalDraftKey = store.newSessionKey;
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  history.replaceState(null, '', '/');
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
  Object.defineProperty(store, 'newSessionKey', { value: DRAFT, configurable: true });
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
  Object.defineProperty(store, 'newSessionKey', { value: originalDraftKey, configurable: true });
  vi.unstubAllGlobals();
});

describe('new-chat navigation', () => {
  it('renders both new-chat controls as native links to independent tabs', async () => {
    history.replaceState(null, '', '/s/existing');
    await act(async () => root.render(createElement(App)));
    const links = host.querySelectorAll<HTMLAnchorElement>('a[href="/new"]');
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link.target).toBe('_blank');
      expect(link.rel).toBe('noopener');
    }
    expect(location.pathname).toBe('/s/existing');
    expect(store.getState().pending).toHaveLength(0);
  });

  it('navigates only the draft that sent the acknowledged message', async () => {
    let onAck: ((sid: string, sendId: string, sourceKey: string) => void) | undefined;
    vi.spyOn(store, 'onNavigate').mockImplementation((fn) => { onAck = fn; return () => undefined; });
    history.replaceState(null, '', '/new');
    await act(async () => root.render(createElement(App)));
    await act(async () => onAck?.('old-session', 'old-send', 'new:another-draft'));
    expect(location.pathname).toBe('/new');
    await act(async () => onAck?.('created-session', 'send', DRAFT));
    expect(location.pathname).toBe('/s/created-session');
    expect(location.search).toBe('');
    await act(async () => onAck?.('late-session', 'late-send', DRAFT));
    expect(location.pathname).toBe('/s/created-session');
  });

  it('persists the last typed characters before an immediate composer unmount', async () => {
    const key = `new:${crypto.randomUUID()}`;
    await act(async () => root.render(createElement(Composer, {
      key, sessionKey: key, boot: BOOT, draft: undefined, connected: true, running: false,
    })));
    const input = host.querySelector('textarea')!;
    await act(async () => Simulate.change(input, { target: { value: '最后几个字也要保存' } } as never));
    expect(store.getDraftText(key)).toBe('最后几个字也要保存');
    await act(async () => root.render(createElement('div')));
    const reloaded = new Store({ tabScope: crypto.randomUUID(), newSessionKey: key });
    expect(reloaded.getDraftText(key)).toBe('最后几个字也要保存');
  });
});
