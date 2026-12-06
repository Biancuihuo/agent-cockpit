// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveLaunch } from '../src/lib/launch';
import manifestSource from '../public/manifest.json?raw';
import indexSource from '../index.html?raw';

const TAB = '11111111-1111-4111-8111-111111111111';
const DRAFT = '22222222-2222-4222-8222-222222222222';

beforeEach(() => {
  sessionStorage.clear();
  history.replaceState(null, '', '/');
});
afterEach(() => vi.unstubAllGlobals());

describe('new-chat launch', () => {
  it('creates a distinct draft and queue scope for each /new navigation, keeping the bookmark URL fixed', () => {
    const first = new URL('https://workspace.test/new');
    const second = new URL('https://workspace.test/new');
    const launchA = resolveLaunch(first, TAB, () => DRAFT);
    const otherDraft = '33333333-3333-4333-8333-333333333333';
    const launchB = resolveLaunch(second, TAB, () => otherDraft);
    expect(launchA).toEqual({ tabScope: DRAFT, newSessionKey: `new:${DRAFT}` });
    expect(first.pathname + first.search).toBe('/new');
    expect(launchB.newSessionKey).not.toBe(launchA.newSessionKey);
    expect(launchB.tabScope).not.toBe(launchA.tabScope);
  });

  it('restores a draft on refresh/history navigation while leaving the visible URL fixed', () => {
    const url = new URL('https://workspace.test/new');
    const makeId = vi.fn(() => TAB);
    expect(resolveLaunch(url, DRAFT, makeId, { navigationType: 'reload', historyDraft: DRAFT }).newSessionKey).toBe(`new:${DRAFT}`);
    expect(resolveLaunch(url, TAB, makeId, { navigationType: 'back_forward', historyDraft: DRAFT, storedDraft: TAB }).tabScope).toBe(DRAFT);
    expect(resolveLaunch(url, TAB, makeId, { navigationType: 'reload', storedDraft: DRAFT }).tabScope).toBe(DRAFT);
    expect(makeId).not.toHaveBeenCalled();
    expect(url.pathname + url.search).toBe('/new');
    expect(resolveLaunch(url, TAB, makeId, { navigationType: 'reload', historyDraft: '../old-session' }).newSessionKey).toBe(`new:${TAB}`);
  });

  it('ignores and removes URL draft identifiers so bookmarks never pin a draft', () => {
    const url = new URL(`https://workspace.test/new?draft=${DRAFT}`);
    expect(resolveLaunch(url, DRAFT, () => TAB, { navigationType: 'navigate', storedDraft: DRAFT }).newSessionKey).toBe(`new:${TAB}`);
    expect(url.pathname + url.search).toBe('/new');
  });

  it('preserves root drafts and leaves existing-session URLs intact', () => {
    for (const path of ['/', '/s/existing']) {
      const url = new URL(path, 'https://workspace.test');
      expect(resolveLaunch(url, TAB)).toEqual({ tabScope: TAB, newSessionKey: 'new' });
      expect(url.pathname + url.search).toBe(path);
    }
  });

  it('persists the scope across reloads and creates another scope for a new browser tab', async () => {
    history.replaceState(null, '', '/new');
    vi.resetModules();
    const first = (await import('../src/lib/launch')).getLaunchContext();
    const canonical = location.href;
    expect(sessionStorage.getItem('ws2:tabScope')).toBe(first.tabScope);
    expect(new URL(canonical).pathname + new URL(canonical).search).toBe('/new');
    expect(history.state.ws2DraftScope).toBe(first.newSessionKey.slice(4));
    vi.stubGlobal('performance', { getEntriesByType: () => [{ type: 'reload' }] });
    vi.resetModules();
    expect((await import('../src/lib/launch')).getLaunchContext()).toEqual(first);
    sessionStorage.clear(); // a new noopener tab has no copied session storage
    history.replaceState(null, '', '/new');
    vi.stubGlobal('performance', { getEntriesByType: () => [{ type: 'navigate' }] });
    vi.resetModules();
    const next = (await import('../src/lib/launch')).getLaunchContext();
    expect(next.tabScope).not.toBe(first.tabScope);
    expect(next.newSessionKey).not.toBe(first.newSessionKey);
  });

  it('keeps the same tab scope after navigating to a real session and refreshing', async () => {
    sessionStorage.setItem('ws2:tabScope', TAB);
    history.replaceState(null, '', '/s/existing');
    vi.resetModules();
    expect((await import('../src/lib/launch')).getLaunchContext().tabScope).toBe(TAB);
    expect(location.pathname).toBe('/s/existing');
  });

  it('configures standalone home screen web app with a fixed /new launch URL', () => {
    const manifest = JSON.parse(manifestSource);
    expect(manifest).toMatchObject({
      start_url: '/new', display: 'standalone', scope: '/', launch_handler: { client_mode: 'navigate-new' },
    });
    expect(manifest.icons).toEqual(expect.arrayContaining([
      expect.objectContaining({ src: '/icon-192.png', sizes: '192x192' }),
      expect.objectContaining({ src: '/icon-512.png', sizes: '512x512' }),
    ]));
    expect(indexSource).toContain('href="/manifest.json"');
    expect(indexSource).toContain('href="/apple-touch-icon.png"');
    expect(indexSource).toContain('name="apple-mobile-web-app-capable" content="yes"');
    expect(indexSource).toContain('name="apple-mobile-web-app-title" content="Claude"');
  });
});
