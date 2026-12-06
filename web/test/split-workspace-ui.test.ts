// @vitest-environment jsdom
// Integration tests for VS Code-style multi-pane tiling workspace on wide (iPad / desktop) viewports.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { Store, store } from '../src/lib/store';
import type { Bootstrap } from '../src/lib/types';

const CLAUDE_ID = '11111111-1111-4111-8111-111111111111';
const AGY_ID = 'agy-22222222-2222-4222-8222-222222222222';
const DSH_ID = 'session-33333333-3333-4333-8333-333333333333';
const CLAUDE_2 = '44444444-4444-4444-8444-444444444444';

const BOOT: Bootstrap = {
  protocol: 1,
  workspaceId: 'owner',
  portalUrl: 'https://portal.example.com/',
  models: [
    { value: 'opus', displayName: 'Opus 5.5', description: '', efforts: ['high', 'xhigh'] },
    { value: 'agy:gemini-4-neon', displayName: 'Gemini 4 Neon', description: '反重力', efforts: ['high', 'xhigh'], engine: 'agy' },
    { value: 'dsh:deepseek-v4', displayName: 'DeepSeek V4', description: 'DSH', efforts: ['high', 'max'], engine: 'dsh' },
  ],
  defaults: { model: 'opus', effort: 'xhigh' },
  limits: { maxUploadBytes: 1024, maxImageEdge: 1568 },
  features: { dsh: true, agy: true, steer: true },
};

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  history.replaceState(null, '', `/s/${AGY_ID}`);
  Object.defineProperty(window, 'innerWidth', { value: 1194, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 834, configurable: true });
  vi.stubGlobal(
    'matchMedia',
    vi.fn((q: string) => ({
      matches: q.includes('min-width: 720px'),
      addEventListener() {},
      removeEventListener() {},
    })),
  );
  vi.spyOn(store, 'getState').mockReturnValue({
    ...store.getState(),
    bootstrap: BOOT,
    sessionsLoaded: true,
    conn: 'open',
    mac: { online: true, label: 'Mac mini' },
    agy: { online: true },
    dsh: { online: true },
    sessions: [
      { id: AGY_ID, title: '反重力主任务', engine: 'agy', createdAt: '2026-12-07T00:00:00Z', updatedAt: '2026-12-07T00:00:00Z', sizeBytes: 100, archived: false, running: false },
      { id: CLAUDE_ID, title: 'Claude 写代码', engine: 'claude', createdAt: '2026-12-07T00:01:00Z', updatedAt: '2026-12-07T00:01:00Z', sizeBytes: 100, archived: false, running: false },
      { id: DSH_ID, title: 'DSH 调研', engine: 'dsh', createdAt: '2026-12-07T00:02:00Z', updatedAt: '2026-12-07T00:02:00Z', sizeBytes: 100, archived: false, running: false },
      { id: CLAUDE_2, title: '第四个任务', engine: 'claude', createdAt: '2026-12-07T00:03:00Z', updatedAt: '2026-12-07T00:03:00Z', sizeBytes: 100, archived: false, running: false },
    ],
  });
  vi.spyOn(store, 'openSession').mockImplementation(() => undefined);
  vi.spyOn(store, 'syncOpenSessions').mockImplementation(() => undefined);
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

describe('multi-pane split workspace UI', () => {
  it('opens multiple engines side-by-side, syncs concurrent subscriptions, and toggles maximize without losing drafts', async () => {
    const syncSpy = vi.spyOn(store, 'syncOpenSessions');
    await act(async () => root.render(createElement(App)));
    expect(host.querySelectorAll('.ws-pane')).toHaveLength(1);
    expect(host.querySelector('.ws-pane')!.className).toContain('engine-agy');

    // Open Claude & DSH in split panes from sidebar split buttons
    const splitBtns = host.querySelectorAll<HTMLButtonElement>('button.sess-split');
    expect(splitBtns.length).toBe(4);
    await act(async () => Simulate.click(splitBtns[1])); // Claude
    expect(host.querySelectorAll('.ws-pane')).toHaveLength(2);
    expect(syncSpy).toHaveBeenLastCalledWith(CLAUDE_ID, [AGY_ID, CLAUDE_ID]);

    await act(async () => Simulate.click(splitBtns[2])); // DSH
    expect(host.querySelectorAll('.ws-pane')).toHaveLength(3);
    expect(syncSpy).toHaveBeenLastCalledWith(DSH_ID, [AGY_ID, CLAUDE_ID, DSH_ID]);

    // Verify all 3 engine themes coexist simultaneously on separate panes
    const panes = Array.from(host.querySelectorAll('.ws-pane'));
    expect(panes.some((p) => p.className.includes('engine-agy'))).toBe(true);
    expect(panes.some((p) => p.className.includes('engine-claude'))).toBe(true);
    expect(panes.some((p) => p.className.includes('engine-dsh'))).toBe(true);

    // Type a draft in pane 1, then maximize and restore pane 1 -> exact textarea DOM node & value preserved!
    const firstInput = panes[0].querySelector<HTMLTextAreaElement>('.composer-input')!;
    await act(async () => Simulate.change(firstInput, { target: { value: '反重力草稿不丢' } } as never));
    const maxBtn = panes[0].querySelector<HTMLButtonElement>('button[aria-label="最大化此窗格"]')!;
    await act(async () => Simulate.click(maxBtn));
    expect(host.querySelectorAll('.ws-hidden').length).toBeGreaterThan(0);
    expect(panes[0].querySelector('.composer-input')).toBe(firstInput);
    expect(firstInput.value).toBe('反重力草稿不丢');

    const restoreBtn = panes[0].querySelector<HTMLButtonElement>('button[aria-label="还原分屏"]')!;
    await act(async () => Simulate.click(restoreBtn));
    expect(host.querySelectorAll('.ws-hidden')).toHaveLength(0);
    expect(firstInput.value).toBe('反重力草稿不丢');
  });

  it('supports sidebar collapse, 4-pane 2x2 grid auto-fill, layout menu presets, and closing panes', async () => {
    await act(async () => root.render(createElement(App)));

    // Collapse & expand sidebar on wide screen
    const collapseBtn = host.querySelector<HTMLButtonElement>('button[aria-label="收起侧栏"]')!;
    await act(async () => Simulate.click(collapseBtn));
    expect(host.querySelector('aside.sidebar')!.className).toContain('sidebar-collapsed');
    const expandBtn = host.querySelector<HTMLButtonElement>('button[aria-label="展开侧栏"]')!;
    await act(async () => Simulate.click(expandBtn));
    expect(host.querySelector('aside.sidebar')!.className).toBe('sidebar');

    // Click topbar "+ 分屏" 3 times -> 4 panes in 2x2 grid
    const addSplitBtn = host.querySelector<HTMLButtonElement>('button[aria-label="新建分屏窗口"]')!;
    await act(async () => Simulate.click(addSplitBtn));
    await act(async () => Simulate.click(addSplitBtn));
    await act(async () => Simulate.click(addSplitBtn));
    expect(host.querySelectorAll('.ws-pane')).toHaveLength(4);
    expect(host.querySelector('.topbar-pane-count')?.textContent).toBe('4 窗格');

    // Open layout menu and switch to "合并单窗" -> merges all tabs into 1 pane
    const menuBtn = host.querySelector<HTMLButtonElement>('button[aria-label="窗口排布与分屏布局"]')!;
    await act(async () => Simulate.click(menuBtn));
    const singleBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('.layout-preset-btn')).find((b) =>
      b.textContent?.includes('合并单窗'),
    )!;
    await act(async () => Simulate.click(singleBtn));
    expect(host.querySelectorAll('.ws-pane')).toHaveLength(1);
    expect(host.querySelectorAll('.pane-tab')).toHaveLength(4);
  });

  it('Store.syncOpenSessions subscribes all visible panes simultaneously and only unsubscribes closed ones', () => {
    const s = new Store({ tabScope: 'test-scope', newSessionKey: 'new:test' });
    const sent: unknown[] = [];
    s.conn = {
      isOpen: true,
      send: (f: unknown) => {
        sent.push(f);
        return true;
      },
    } as never;
    // Prevent real fetch in refetchNewest
    vi.spyOn(s, 'refetchNewest').mockResolvedValue(undefined);

    s.syncOpenSessions(AGY_ID, [AGY_ID, CLAUDE_ID, DSH_ID]);
    expect(s.getState().openSessions).toEqual([AGY_ID, CLAUDE_ID, DSH_ID]);
    expect(sent).toEqual([
      { type: 'subscribe', sessionId: AGY_ID },
      { type: 'subscribe', sessionId: CLAUDE_ID },
      { type: 'subscribe', sessionId: DSH_ID },
    ]);

    sent.length = 0;
    // Closing DSH unsubscribes only DSH while keeping AGY and CLAUDE live
    s.syncOpenSessions(AGY_ID, [AGY_ID, CLAUDE_ID]);
    expect(sent).toEqual([{ type: 'unsubscribe', sessionId: DSH_ID }]);
    expect(s.getState().openSessions).toEqual([AGY_ID, CLAUDE_ID]);
  });
});
