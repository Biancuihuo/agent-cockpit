import { describe, expect, it } from 'vitest';
import {
  addSplitPane,
  applyPreset,
  balanceLayout,
  closePane,
  closeTab,
  computeDropZone,
  createInitialLayout,
  dockSession,
  dockTab,
  getActiveLeaf,
  getActiveTab,
  listLeaves,
  listVisibleSessionIds,
  loadSavedLayout,
  openSessionInLayout,
  promoteDraftToSession,
  removeSessionFromLayout,
  resizeSplit,
  swapPanes,
  toggleMaximizePane,
  type SplitNode,
} from '../src/lib/layout';

describe('tiling layout engine', () => {
  it('auto-tiles 1 -> 2 -> 3 -> 4 panes to fill the viewport cleanly', () => {
    let l = createInitialLayout('s1', 'new:1');
    expect(listLeaves(l.root)).toHaveLength(1);

    // 2 panes in iPad landscape -> 50/50 side-by-side columns
    l = addSplitPane(l, 's2', 'landscape');
    expect(listLeaves(l.root)).toHaveLength(2);
    expect(l.root.kind).toBe('split');
    expect((l.root as SplitNode).dir).toBe('row');
    expect((l.root as SplitNode).weights).toEqual([50, 50]);

    // 3 panes in iPad landscape -> left main + right 2 stacked
    l = addSplitPane(l, 's3', 'landscape');
    expect(listLeaves(l.root)).toHaveLength(3);
    expect((l.root as SplitNode).dir).toBe('row');
    expect((l.root as SplitNode).children[1].kind).toBe('split');
    expect(((l.root as SplitNode).children[1] as SplitNode).dir).toBe('col');

    // 4 panes -> 2x2 grid
    l = addSplitPane(l, 's4', 'landscape');
    expect(listLeaves(l.root)).toHaveLength(4);
    expect((l.root as SplitNode).dir).toBe('col');
    expect(((l.root as SplitNode).children[0] as SplitNode).dir).toBe('row');
    expect(((l.root as SplitNode).children[1] as SplitNode).dir).toBe('row');
    expect(listVisibleSessionIds(l)).toEqual(['s1', 's2', 's3', 's4']);
  });

  it('adapts 2 panes to vertical stack in portrait mode and 3 panes to 3 columns on wide desktop', () => {
    let portrait = createInitialLayout('s1', 'new:1');
    portrait = addSplitPane(portrait, 's2', 'portrait');
    expect((portrait.root as SplitNode).dir).toBe('col');

    let wide = createInitialLayout('s1', 'new:1');
    wide = addSplitPane(wide, 's2', 'wide-landscape');
    wide = addSplitPane(wide, 's3', 'wide-landscape');
    expect((wide.root as SplitNode).dir).toBe('row');
    expect((wide.root as SplitNode).children).toHaveLength(3);
  });

  it('resizes split dividers smoothly with min-weight clamping and balances back cleanly', () => {
    let l = createInitialLayout('s1', 'new:1');
    l = addSplitPane(l, 's2', 'landscape');
    const splitId = (l.root as SplitNode).id;

    l = resizeSplit(l, splitId, 0, 20);
    expect((l.root as SplitNode).weights[0]).toBeCloseTo(70, 5);
    expect((l.root as SplitNode).weights[1]).toBeCloseTo(30, 5);

    // Over-dragging clamps at MIN_WEIGHT (14) instead of collapsing pane to 0
    l = resizeSplit(l, splitId, 0, 90);
    expect((l.root as SplitNode).weights[1]).toBeCloseTo(14, 5);
    expect((l.root as SplitNode).weights[0]).toBeCloseTo(86, 5);

    // Balance equalizes back to 50/50 while keeping topology
    l = balanceLayout(l);
    expect((l.root as SplitNode).weights).toEqual([50, 50]);
  });

  it('supports VS Code drag-docking onto edges (split) and center (merge tab), plus detaching tabs', () => {
    let l = createInitialLayout('s1', 'new:1');
    l = addSplitPane(l, 's2', 'landscape');
    const [p1, p2] = listLeaves(l.root);

    // Drag p2 onto center of p1 -> merges into single pane with 2 tabs
    l = dockTab(l, p2.id, p2.tabs[0].id, p1.id, 'center');
    expect(listLeaves(l.root)).toHaveLength(1);
    const merged = getActiveLeaf(l);
    expect(merged.tabs.map((t) => t.sessionId)).toEqual(['s1', 's2']);
    expect(getActiveTab(merged).sessionId).toBe('s2');

    // Drag tab s2 to bottom edge of same pane -> detaches into vertical split
    l = dockTab(l, merged.id, merged.tabs[1].id, merged.id, 'bottom');
    expect(listLeaves(l.root)).toHaveLength(2);
    expect((l.root as SplitNode).dir).toBe('col');
    expect(listLeaves(l.root).map((x) => getActiveTab(x).sessionId)).toEqual(['s1', 's2']);
  });

  it('docks sidebar sessions directly onto edges without duplicating already-open sessions', () => {
    let l = createInitialLayout('s1', 'new:1');
    const p1 = getActiveLeaf(l);
    l = dockSession(l, 's2', p1.id, 'left');
    expect(listLeaves(l.root).map((x) => getActiveTab(x).sessionId)).toEqual(['s2', 's1']);

    // Docking s2 onto right of s1 moves it rather than duplicating
    const leaves = listLeaves(l.root);
    l = dockSession(l, 's2', leaves[1].id, 'right');
    expect(listLeaves(l.root).map((x) => getActiveTab(x).sessionId)).toEqual(['s1', 's2']);
  });

  it('promotes only the matching new-chat draft pane on send_ack', () => {
    let l = createInitialLayout(null, 'new:draft-a');
    l = addSplitPane(l, null, 'landscape', 'new:draft-b');
    l = promoteDraftToSession(l, 'new:draft-b', 'agy-1234');
    const [left, right] = listLeaves(l.root);
    expect(getActiveTab(left).sessionId).toBeNull();
    expect(getActiveTab(left).draftKey).toBe('new:draft-a');
    expect(getActiveTab(right).sessionId).toBe('agy-1234');
  });

  it('handles maximize/restore, presets, swap, close, archive removal, and persistence round-trip', () => {
    let l = createInitialLayout('s1', 'new:1');
    l = addSplitPane(l, 's2', 'landscape');
    l = addSplitPane(l, 's3', 'landscape');
    const [p1, p2] = listLeaves(l.root);

    // Swap p1 and p2
    l = swapPanes(l, p1.id, p2.id);
    expect(listLeaves(l.root).map((x) => getActiveTab(x).sessionId)).toEqual(['s2', 's1', 's3']);

    // Maximize p2 then close it -> clears maximize and re-tiles to 2 panes
    l = toggleMaximizePane(l, p2.id);
    expect(l.maximizedPaneId).toBe(p2.id);
    l = closePane(l, p2.id, 'landscape');
    expect(l.maximizedPaneId).toBeNull();
    expect(listLeaves(l.root)).toHaveLength(2);

    // Preset single merges tabs without losing sessions
    l = applyPreset(l, 'single', 'landscape');
    expect(listLeaves(l.root)).toHaveLength(1);
    expect(getActiveLeaf(l).tabs.map((t) => t.sessionId)).toEqual(['s3', 's2']);

    // Close one tab -> stays on other tab
    const only = getActiveLeaf(l);
    l = closeTab(l, only.id, only.tabs[0].id, 'landscape');
    expect(getActiveLeaf(l).tabs.map((t) => t.sessionId)).toEqual(['s2']);

    // Archive remaining session -> resets cleanly to blank new chat
    l = removeSessionFromLayout(l, 's2', 'landscape', 'new:fallback');
    expect(getActiveTab(getActiveLeaf(l)).sessionId).toBeNull();

    // Persistence round-trip with explicit URL route
    let multi = createInitialLayout('s1', 'new:1');
    multi = openSessionInLayout(multi, 's2', 'split', 'landscape');
    const json = JSON.parse(JSON.stringify(multi));
    const restored = loadSavedLayout(json, 's1', 'new:fresh', 'landscape');
    expect(listLeaves(restored.root)).toHaveLength(2);
    expect(getActiveTab(getActiveLeaf(restored)).sessionId).toBe('s1');
  });

  it('computes accurate edge vs center drop zones', () => {
    const rect = { left: 100, top: 100, width: 400, height: 300 };
    expect(computeDropZone(rect, 300, 250)).toBe('center');
    expect(computeDropZone(rect, 120, 250)).toBe('left');
    expect(computeDropZone(rect, 480, 250)).toBe('right');
    expect(computeDropZone(rect, 300, 110)).toBe('top');
    expect(computeDropZone(rect, 300, 390)).toBe('bottom');
  });
});
