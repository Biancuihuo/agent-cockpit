// Standalone VS Code-style binary-tree tiling + auto-fill layout engine.
// Zero app/store dependencies — pure immutable tree transforms suitable for
// touch (iPad), trackpad, and desktop split-pane workspaces.

export type SplitDir = 'row' | 'col';
export type DropZone = 'left' | 'right' | 'top' | 'bottom' | 'center';
export type ViewportAspect = 'wide-landscape' | 'landscape' | 'portrait';
export type LayoutPreset = 'auto' | 'single' | 'columns' | 'rows' | 'grid' | 'main-side';

export type PaneTab = {
  id: string;
  /** Real conversation id, or null for an unsent new-chat draft. */
  sessionId: string | null;
  /** Stable composer draft key ('new' or 'new:<uuid>') before first send. */
  draftKey: string;
};

export type LeafNode = {
  kind: 'leaf';
  id: string;
  tabs: PaneTab[];
  activeTabId: string;
};

export type SplitNode = {
  kind: 'split';
  id: string;
  dir: SplitDir;
  children: LayoutNode[];
  /** Relative flex weights matching `children`, normalized to sum to 100. */
  weights: number[];
};

export type LayoutNode = LeafNode | SplitNode;

export type WorkspaceLayout = {
  root: LayoutNode;
  activePaneId: string;
  maximizedPaneId: string | null;
  /** Automatically re-pack panes to fill the screen whenever pane count changes. */
  autoTile: boolean;
  /** Wide-screen sidebar collapse state (reclaims 100% width on iPad). */
  sidebarCollapsed: boolean;
};

export const MAX_PANES = 8;
export const MIN_WEIGHT = 14;
export const LAYOUT_STORAGE_KEY = 'ws2:layout:v1';

let seq = 0;
export function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function makeNewDraftKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `new:${crypto.randomUUID()}`;
  }
  return `new:${nextId('draft')}`;
}

export function getViewportAspect(width: number, height: number): ViewportAspect {
  if (height > width) return 'portrait';
  if (width >= 1360) return 'wide-landscape';
  return 'landscape';
}

export function createTab(sessionId: string | null, draftKey?: string): PaneTab {
  return {
    id: nextId('tab'),
    sessionId,
    draftKey: draftKey ?? (sessionId ? `new:${sessionId}` : makeNewDraftKey()),
  };
}

export function createLeaf(tabs: PaneTab[], activeTabId?: string, id?: string): LeafNode {
  const safeTabs = tabs.length ? tabs : [createTab(null)];
  const active = activeTabId && safeTabs.some((t) => t.id === activeTabId) ? activeTabId : safeTabs[0].id;
  return { kind: 'leaf', id: id ?? nextId('pane'), tabs: safeTabs, activeTabId: active };
}

export function createInitialLayout(
  sessionId: string | null,
  initialDraftKey: string,
): WorkspaceLayout {
  const tab = createTab(sessionId, initialDraftKey);
  const leaf = createLeaf([tab], tab.id, 'pane-main');
  return {
    root: leaf,
    activePaneId: leaf.id,
    maximizedPaneId: null,
    autoTile: true,
    sidebarCollapsed: false,
  };
}

// ------------------------------------------------------------------ inspection

export function listLeaves(node: LayoutNode): LeafNode[] {
  if (node.kind === 'leaf') return [node];
  const out: LeafNode[] = [];
  for (const child of node.children) out.push(...listLeaves(child));
  return out;
}

export function findLeaf(node: LayoutNode, paneId: string): LeafNode | null {
  if (node.kind === 'leaf') return node.id === paneId ? node : null;
  for (const child of node.children) {
    const found = findLeaf(child, paneId);
    if (found) return found;
  }
  return null;
}

export function getActiveTab(leaf: LeafNode): PaneTab {
  return leaf.tabs.find((t) => t.id === leaf.activeTabId) ?? leaf.tabs[0];
}

export function getActiveLeaf(layout: WorkspaceLayout): LeafNode {
  return findLeaf(layout.root, layout.activePaneId) ?? listLeaves(layout.root)[0];
}

export function findSessionInLayout(
  node: LayoutNode,
  sessionId: string,
): { paneId: string; tabId: string } | null {
  for (const leaf of listLeaves(node)) {
    const tab = leaf.tabs.find((t) => t.sessionId === sessionId);
    if (tab) return { paneId: leaf.id, tabId: tab.id };
  }
  return null;
}

/** Visible session ids across all currently open panes (active tab of each leaf). */
export function listVisibleSessionIds(layout: WorkspaceLayout): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const leaf of listLeaves(layout.root)) {
    const sid = getActiveTab(leaf)?.sessionId;
    if (sid && !seen.has(sid)) {
      seen.add(sid);
      out.push(sid);
    }
  }
  return out;
}

/** All session ids referenced in any open tab across the workspace. */
export function listAllOpenSessionIds(layout: WorkspaceLayout): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const leaf of listLeaves(layout.root)) {
    for (const t of leaf.tabs) {
      if (t.sessionId && !seen.has(t.sessionId)) {
        seen.add(t.sessionId);
        out.push(t.sessionId);
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------ normalization

export function normalizeWeights(weights: number[], count: number): number[] {
  if (count <= 0) return [];
  if (count === 1) return [100];
  const raw = Array.from({ length: count }, (_, i) => {
    const v = weights[i];
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 100 / count;
  });
  const total = raw.reduce((a, b) => a + b, 0) || 100;
  return raw.map((v) => (v / total) * 100);
}

/**
 * Normalize a layout tree:
 * - prune empty leaves
 * - unwrap single-child splits
 * - flatten nested splits that share the same direction (preserving weights)
 * - normalize sibling weights to sum to 100
 */
export function normalizeTree(node: LayoutNode): LayoutNode | null {
  if (node.kind === 'leaf') {
    if (node.tabs.length === 0) return null;
    const activeTabId = node.tabs.some((t) => t.id === node.activeTabId) ? node.activeTabId : node.tabs[0].id;
    return activeTabId === node.activeTabId ? node : { ...node, activeTabId };
  }

  const flatChildren: LayoutNode[] = [];
  const flatWeights: number[] = [];
  const inWeights = normalizeWeights(node.weights, node.children.length);

  for (let i = 0; i < node.children.length; i++) {
    const child = normalizeTree(node.children[i]);
    if (!child) continue;
    const w = inWeights[i];
    if (child.kind === 'split' && child.dir === node.dir) {
      const cw = normalizeWeights(child.weights, child.children.length);
      for (let j = 0; j < child.children.length; j++) {
        flatChildren.push(child.children[j]);
        flatWeights.push((w * cw[j]) / 100);
      }
    } else {
      flatChildren.push(child);
      flatWeights.push(w);
    }
  }

  if (flatChildren.length === 0) return null;
  if (flatChildren.length === 1) return flatChildren[0];
  return {
    kind: 'split',
    id: node.id,
    dir: node.dir,
    children: flatChildren,
    weights: normalizeWeights(flatWeights, flatChildren.length),
  };
}

function finalize(
  layout: WorkspaceLayout,
  root: LayoutNode | null,
  preferredActiveId?: string,
  fallbackDraftKey?: string,
): WorkspaceLayout {
  const safeRoot = root ?? createLeaf([createTab(null, fallbackDraftKey)], undefined, 'pane-main');
  const leaves = listLeaves(safeRoot);
  const activePaneId =
    preferredActiveId && leaves.some((l) => l.id === preferredActiveId)
      ? preferredActiveId
      : leaves.some((l) => l.id === layout.activePaneId)
        ? layout.activePaneId
        : leaves[0].id;
  const maximizedPaneId =
    leaves.length > 1 && layout.maximizedPaneId && leaves.some((l) => l.id === layout.maximizedPaneId)
      ? layout.maximizedPaneId
      : null;
  return { ...layout, root: safeRoot, activePaneId, maximizedPaneId };
}

function mapLeaves(node: LayoutNode, fn: (leaf: LeafNode) => LeafNode): LayoutNode {
  if (node.kind === 'leaf') return fn(node);
  return { ...node, children: node.children.map((c) => mapLeaves(c, fn)) };
}

function removeLeafNode(node: LayoutNode, paneId: string): LayoutNode | null {
  if (node.kind === 'leaf') return node.id === paneId ? null : node;
  const nextChildren: LayoutNode[] = [];
  const nextWeights: number[] = [];
  const w = normalizeWeights(node.weights, node.children.length);
  for (let i = 0; i < node.children.length; i++) {
    const c = removeLeafNode(node.children[i], paneId);
    if (c) {
      nextChildren.push(c);
      nextWeights.push(w[i]);
    }
  }
  if (nextChildren.length === 0) return null;
  if (nextChildren.length === 1) return nextChildren[0];
  return {
    ...node,
    children: nextChildren,
    weights: normalizeWeights(nextWeights, nextChildren.length),
  };
}

function replaceLeafNode(node: LayoutNode, paneId: string, replacement: LayoutNode): LayoutNode {
  if (node.kind === 'leaf') return node.id === paneId ? replacement : node;
  return { ...node, children: node.children.map((c) => replaceLeafNode(c, paneId, replacement)) };
}

// ------------------------------------------------------------------ auto-tile & presets

function makeSplit(dir: SplitDir, children: LayoutNode[], weights?: number[]): LayoutNode {
  if (children.length === 1) return children[0];
  return {
    kind: 'split',
    id: nextId('split'),
    dir,
    children,
    weights: normalizeWeights(weights ?? children.map(() => 100 / children.length), children.length),
  };
}

function packGrid(leaves: LeafNode[], aspect: ViewportAspect): LayoutNode {
  const n = leaves.length;
  if (n === 1) return leaves[0];
  if (n === 2) return makeSplit(aspect === 'portrait' ? 'col' : 'row', leaves);
  if (aspect === 'portrait') {
    if (n === 3) return makeSplit('col', [leaves[0], makeSplit('row', [leaves[1], leaves[2]])], [50, 50]);
    const cols = 2;
    const rows = Math.ceil(n / cols);
    const rowNodes: LayoutNode[] = [];
    for (let r = 0; r < rows; r++) {
      const slice = leaves.slice(r * cols, (r + 1) * cols);
      if (slice.length) rowNodes.push(makeSplit('row', slice));
    }
    return makeSplit('col', rowNodes);
  }
  // Landscape / wide-landscape
  if (n === 3) {
    if (aspect === 'wide-landscape') return makeSplit('row', leaves);
    return makeSplit('row', [leaves[0], makeSplit('col', [leaves[1], leaves[2]])], [54, 46]);
  }
  if (n === 4) {
    return makeSplit('col', [makeSplit('row', [leaves[0], leaves[1]]), makeSplit('row', [leaves[2], leaves[3]])]);
  }
  const cols = n <= 6 ? 3 : 4;
  const rows = Math.ceil(n / cols);
  const rowNodes: LayoutNode[] = [];
  for (let r = 0; r < rows; r++) {
    const slice = leaves.slice(r * cols, (r + 1) * cols);
    if (slice.length) rowNodes.push(makeSplit('row', slice));
  }
  return makeSplit('col', rowNodes);
}

/** Build an auto-filled layout tree from a flat list of panes. */
export function autoTileLeaves(
  leaves: LeafNode[],
  aspect: ViewportAspect,
  preset: LayoutPreset = 'auto',
  activePaneId?: string,
): LayoutNode {
  if (leaves.length === 0) return createLeaf([createTab(null)], undefined, 'pane-main');
  if (leaves.length === 1) return leaves[0];

  switch (preset) {
    case 'single': {
      const primary = leaves.find((l) => l.id === activePaneId) ?? leaves[0];
      const mergedTabs: PaneTab[] = [...primary.tabs];
      for (const l of leaves) {
        if (l.id === primary.id) continue;
        for (const t of l.tabs) {
          if (t.sessionId && mergedTabs.some((x) => x.sessionId === t.sessionId)) continue;
          mergedTabs.push(t);
        }
      }
      return { ...primary, tabs: mergedTabs, activeTabId: primary.activeTabId };
    }
    case 'columns':
      return makeSplit('row', leaves);
    case 'rows':
      return makeSplit('col', leaves);
    case 'main-side': {
      const idx = Math.max(0, leaves.findIndex((l) => l.id === activePaneId));
      const main = leaves[idx];
      const rest = leaves.filter((_, i) => i !== idx);
      return makeSplit(
        aspect === 'portrait' ? 'col' : 'row',
        [main, makeSplit(aspect === 'portrait' ? 'row' : 'col', rest)],
        [56, 44],
      );
    }
    case 'grid': {
      if (leaves.length === 3) {
        return makeSplit('row', [leaves[0], makeSplit('col', [leaves[1], leaves[2]])], [54, 46]);
      }
      return packGrid(leaves, aspect);
    }
    case 'auto':
    default:
      return packGrid(leaves, aspect);
  }
}

export function applyPreset(
  layout: WorkspaceLayout,
  preset: LayoutPreset,
  aspect: ViewportAspect,
): WorkspaceLayout {
  const leaves = listLeaves(layout.root);
  const nextRoot = normalizeTree(autoTileLeaves(leaves, aspect, preset, layout.activePaneId));
  return finalize(
    { ...layout, maximizedPaneId: null, autoTile: preset === 'auto' ? true : layout.autoTile },
    nextRoot,
    layout.activePaneId,
  );
}

/** Equalize all sibling split ratios while preserving the user's exact topology (vscode-group-balance style). */
export function balanceTree(node: LayoutNode): LayoutNode {
  if (node.kind === 'leaf') return node;
  const children = node.children.map(balanceTree);
  return {
    ...node,
    children,
    weights: children.map(() => 100 / children.length),
  };
}

export function balanceLayout(layout: WorkspaceLayout): WorkspaceLayout {
  return { ...layout, root: balanceTree(layout.root), maximizedPaneId: null };
}

// ------------------------------------------------------------------ resizing

export function resizeSplit(
  layout: WorkspaceLayout,
  splitId: string,
  dividerIndex: number,
  deltaPercent: number,
): WorkspaceLayout {
  const update = (node: LayoutNode): LayoutNode => {
    if (node.kind === 'leaf') return node;
    if (node.id === splitId && dividerIndex >= 0 && dividerIndex < node.children.length - 1) {
      const weights = normalizeWeights(node.weights, node.children.length);
      const a = weights[dividerIndex];
      const b = weights[dividerIndex + 1];
      const pairSum = a + b;
      const minW = Math.min(MIN_WEIGHT, pairSum * 0.35);
      const nextA = Math.min(pairSum - minW, Math.max(minW, a + deltaPercent));
      const nextB = pairSum - nextA;
      const nextWeights = [...weights];
      nextWeights[dividerIndex] = nextA;
      nextWeights[dividerIndex + 1] = nextB;
      return { ...node, weights: nextWeights };
    }
    return { ...node, children: node.children.map(update) };
  };
  return { ...layout, root: update(layout.root) };
}

export function resetSplit(layout: WorkspaceLayout, splitId: string): WorkspaceLayout {
  const update = (node: LayoutNode): LayoutNode => {
    if (node.kind === 'leaf') return node;
    if (node.id === splitId) {
      return { ...node, weights: node.children.map(() => 100 / node.children.length) };
    }
    return { ...node, children: node.children.map(update) };
  };
  return { ...layout, root: update(layout.root) };
}

// ------------------------------------------------------------------ pane & tab mutations

export function setActivePane(layout: WorkspaceLayout, paneId: string): WorkspaceLayout {
  if (layout.activePaneId === paneId) return layout;
  if (!findLeaf(layout.root, paneId)) return layout;
  return { ...layout, activePaneId: paneId };
}

export function selectTab(layout: WorkspaceLayout, paneId: string, tabId: string): WorkspaceLayout {
  const root = mapLeaves(layout.root, (leaf) => {
    if (leaf.id !== paneId) return leaf;
    if (!leaf.tabs.some((t) => t.id === tabId)) return leaf;
    return { ...leaf, activeTabId: tabId };
  });
  return { ...layout, root, activePaneId: paneId };
}

export function toggleMaximizePane(layout: WorkspaceLayout, paneId: string): WorkspaceLayout {
  if (listLeaves(layout.root).length <= 1) return { ...layout, maximizedPaneId: null };
  if (!findLeaf(layout.root, paneId)) return layout;
  return {
    ...layout,
    activePaneId: paneId,
    maximizedPaneId: layout.maximizedPaneId === paneId ? null : paneId,
  };
}

export function addSplitPane(
  layout: WorkspaceLayout,
  sessionId: string | null,
  aspect: ViewportAspect,
  draftKey?: string,
): WorkspaceLayout {
  const leaves = listLeaves(layout.root);
  if (leaves.length >= MAX_PANES) {
    // At pane cap: add as a tab in the active pane so nothing fails silently.
    return addTabToPane(layout, layout.activePaneId, sessionId, draftKey);
  }
  const tab = createTab(sessionId, draftKey);
  const newLeaf = createLeaf([tab], tab.id);
  let nextRoot: LayoutNode | null;
  if (layout.autoTile) {
    nextRoot = normalizeTree(autoTileLeaves([...leaves, newLeaf], aspect));
  } else {
    const dir: SplitDir = aspect === 'portrait' ? 'col' : 'row';
    const target = getActiveLeaf(layout);
    const split: SplitNode = {
      kind: 'split',
      id: nextId('split'),
      dir,
      children: [target, newLeaf],
      weights: [50, 50],
    };
    nextRoot = normalizeTree(replaceLeafNode(layout.root, target.id, split));
  }
  return finalize({ ...layout, maximizedPaneId: null }, nextRoot, newLeaf.id);
}

export function addTabToPane(
  layout: WorkspaceLayout,
  paneId: string,
  sessionId: string | null,
  draftKey?: string,
): WorkspaceLayout {
  if (sessionId) {
    const existing = findSessionInLayout(layout.root, sessionId);
    if (existing) return selectTab(layout, existing.paneId, existing.tabId);
  }
  const tab = createTab(sessionId, draftKey);
  const root = mapLeaves(layout.root, (leaf) =>
    leaf.id === paneId ? { ...leaf, tabs: [...leaf.tabs, tab], activeTabId: tab.id } : leaf,
  );
  return { ...layout, root, activePaneId: paneId };
}

/**
 * Open a conversation in the workspace:
 * - If already open in any pane, focus that pane & tab (unless `forceActiveReplace` is false).
 * - 'active': show in the active pane's current tab.
 * - 'split': open in a new split pane (auto-tiled if autoTile is ON).
 * - 'tab': open as a new tab in the active pane.
 */
export function openSessionInLayout(
  layout: WorkspaceLayout,
  sessionId: string | null,
  mode: 'active' | 'split' | 'tab',
  aspect: ViewportAspect,
  draftKey?: string,
): WorkspaceLayout {
  if (sessionId) {
    const existing = findSessionInLayout(layout.root, sessionId);
    if (existing) {
      const focused = selectTab(layout, existing.paneId, existing.tabId);
      if (focused.maximizedPaneId && focused.maximizedPaneId !== existing.paneId) {
        return { ...focused, maximizedPaneId: existing.paneId };
      }
      return focused;
    }
  }

  if (mode === 'split') return addSplitPane(layout, sessionId, aspect, draftKey);
  if (mode === 'tab') return addTabToPane(layout, layout.activePaneId, sessionId, draftKey);

  // 'active': replace the active tab inside the active pane.
  const activeLeaf = getActiveLeaf(layout);
  const nextTab = createTab(sessionId, draftKey);
  const root = mapLeaves(layout.root, (leaf) => {
    if (leaf.id !== activeLeaf.id) return leaf;
    const tabs = leaf.tabs.map((t) => (t.id === leaf.activeTabId ? nextTab : t));
    return { ...leaf, tabs, activeTabId: nextTab.id };
  });
  return { ...layout, root, activePaneId: activeLeaf.id };
}

export function closeTab(
  layout: WorkspaceLayout,
  paneId: string,
  tabId: string,
  aspect: ViewportAspect,
  fallbackDraftKey?: string,
): WorkspaceLayout {
  const target = findLeaf(layout.root, paneId);
  if (!target) return layout;

  if (target.tabs.length > 1) {
    const idx = target.tabs.findIndex((t) => t.id === tabId);
    const remaining = target.tabs.filter((t) => t.id !== tabId);
    const nextActiveTab =
      target.activeTabId === tabId
        ? remaining[Math.min(Math.max(0, idx - 1), remaining.length - 1)].id
        : target.activeTabId;
    const root = mapLeaves(layout.root, (leaf) =>
      leaf.id === paneId ? { ...leaf, tabs: remaining, activeTabId: nextActiveTab } : leaf,
    );
    return finalize(layout, root, layout.activePaneId, fallbackDraftKey);
  }

  // Last tab in this pane: close the pane (or reset to a blank new chat if it's the only pane).
  return closePane(layout, paneId, aspect, fallbackDraftKey);
}

export function closePane(
  layout: WorkspaceLayout,
  paneId: string,
  aspect: ViewportAspect,
  fallbackDraftKey?: string,
): WorkspaceLayout {
  const leaves = listLeaves(layout.root);
  if (leaves.length <= 1) {
    const fresh = createTab(null, fallbackDraftKey);
    const only = leaves[0];
    const resetLeaf: LeafNode = { ...only, tabs: [fresh], activeTabId: fresh.id };
    return { ...layout, root: resetLeaf, activePaneId: resetLeaf.id, maximizedPaneId: null };
  }

  const remaining = leaves.filter((l) => l.id !== paneId);
  const closedIdx = leaves.findIndex((l) => l.id === paneId);
  const nextActive =
    layout.activePaneId === paneId
      ? remaining[Math.min(closedIdx, remaining.length - 1)].id
      : layout.activePaneId;

  const nextRoot = layout.autoTile
    ? normalizeTree(autoTileLeaves(remaining, aspect))
    : normalizeTree(removeLeafNode(layout.root, paneId)!);

  return finalize(layout, nextRoot, nextActive, fallbackDraftKey);
}

/** VS Code-style drag-and-drop docking of a tab onto another (or same) pane's edge or center. */
export function dockTab(
  layout: WorkspaceLayout,
  sourcePaneId: string,
  sourceTabId: string,
  targetPaneId: string,
  zone: DropZone,
): WorkspaceLayout {
  const srcLeaf = findLeaf(layout.root, sourcePaneId);
  const dstLeaf = findLeaf(layout.root, targetPaneId);
  if (!srcLeaf || !dstLeaf) return layout;
  const tab = srcLeaf.tabs.find((t) => t.id === sourceTabId);
  if (!tab) return layout;

  if (sourcePaneId === targetPaneId) {
    if (zone === 'center' || srcLeaf.tabs.length <= 1) return layout;
    // Detach this tab from a multi-tab pane into an adjacent split pane.
    const remainingTabs = srcLeaf.tabs.filter((t) => t.id !== sourceTabId);
    const keptLeaf: LeafNode = {
      ...srcLeaf,
      tabs: remainingTabs,
      activeTabId: srcLeaf.activeTabId === sourceTabId ? remainingTabs[0].id : srcLeaf.activeTabId,
    };
    const newLeaf = createLeaf([tab], tab.id);
    const dir: SplitDir = zone === 'left' || zone === 'right' ? 'row' : 'col';
    const before = zone === 'left' || zone === 'top';
    const split: SplitNode = {
      kind: 'split',
      id: nextId('split'),
      dir,
      children: before ? [newLeaf, keptLeaf] : [keptLeaf, newLeaf],
      weights: [50, 50],
    };
    const root = normalizeTree(replaceLeafNode(layout.root, sourcePaneId, split));
    return finalize({ ...layout, maximizedPaneId: null }, root, newLeaf.id);
  }

  // Remove tab from source pane (pruning source pane if it becomes empty).
  let withoutSrc: LayoutNode | null;
  if (srcLeaf.tabs.length > 1) {
    const remaining = srcLeaf.tabs.filter((t) => t.id !== sourceTabId);
    const nextSrcActive = srcLeaf.activeTabId === sourceTabId ? remaining[0].id : srcLeaf.activeTabId;
    withoutSrc = mapLeaves(layout.root, (leaf) =>
      leaf.id === sourcePaneId ? { ...leaf, tabs: remaining, activeTabId: nextSrcActive } : leaf,
    );
  } else {
    withoutSrc = removeLeafNode(layout.root, sourcePaneId);
  }
  if (!withoutSrc) return layout;

  if (zone === 'center') {
    const merged = mapLeaves(withoutSrc, (leaf) => {
      if (leaf.id !== targetPaneId) return leaf;
      return { ...leaf, tabs: [...leaf.tabs, tab], activeTabId: tab.id };
    });
    return finalize({ ...layout, maximizedPaneId: null }, normalizeTree(merged), targetPaneId);
  }

  const targetAfterRemove = findLeaf(withoutSrc, targetPaneId);
  if (!targetAfterRemove) return layout;
  const newLeaf = createLeaf([tab], tab.id);
  const dir: SplitDir = zone === 'left' || zone === 'right' ? 'row' : 'col';
  const before = zone === 'left' || zone === 'top';
  const split: SplitNode = {
    kind: 'split',
    id: nextId('split'),
    dir,
    children: before ? [newLeaf, targetAfterRemove] : [targetAfterRemove, newLeaf],
    weights: [50, 50],
  };
  const root = normalizeTree(replaceLeafNode(withoutSrc, targetPaneId, split));
  return finalize({ ...layout, maximizedPaneId: null }, root, newLeaf.id);
}

/** Drag a session directly from the sidebar onto any pane edge or center. */
export function dockSession(
  layout: WorkspaceLayout,
  sessionId: string,
  targetPaneId: string,
  zone: DropZone,
): WorkspaceLayout {
  const existing = findSessionInLayout(layout.root, sessionId);
  if (existing) {
    if (existing.paneId === targetPaneId && zone === 'center') {
      return selectTab(layout, existing.paneId, existing.tabId);
    }
    return dockTab(layout, existing.paneId, existing.tabId, targetPaneId, zone);
  }
  const dstLeaf = findLeaf(layout.root, targetPaneId);
  if (!dstLeaf) return layout;
  const tab = createTab(sessionId);
  if (zone === 'center') {
    const merged = mapLeaves(layout.root, (leaf) =>
      leaf.id === targetPaneId ? { ...leaf, tabs: [...leaf.tabs, tab], activeTabId: tab.id } : leaf,
    );
    return finalize({ ...layout, maximizedPaneId: null }, merged, targetPaneId);
  }
  if (listLeaves(layout.root).length >= MAX_PANES) {
    return addTabToPane(layout, targetPaneId, sessionId);
  }
  const newLeaf = createLeaf([tab], tab.id);
  const dir: SplitDir = zone === 'left' || zone === 'right' ? 'row' : 'col';
  const before = zone === 'left' || zone === 'top';
  const split: SplitNode = {
    kind: 'split',
    id: nextId('split'),
    dir,
    children: before ? [newLeaf, dstLeaf] : [dstLeaf, newLeaf],
    weights: [50, 50],
  };
  const root = normalizeTree(replaceLeafNode(layout.root, targetPaneId, split));
  return finalize({ ...layout, maximizedPaneId: null }, root, newLeaf.id);
}

/** Swap the tab sets of two panes in place without altering tree geometry. */
export function swapPanes(layout: WorkspaceLayout, paneIdA: string, paneIdB: string): WorkspaceLayout {
  if (paneIdA === paneIdB) return layout;
  const a = findLeaf(layout.root, paneIdA);
  const b = findLeaf(layout.root, paneIdB);
  if (!a || !b) return layout;
  const root = mapLeaves(layout.root, (leaf) => {
    if (leaf.id === paneIdA) return { ...leaf, tabs: b.tabs, activeTabId: b.activeTabId };
    if (leaf.id === paneIdB) return { ...leaf, tabs: a.tabs, activeTabId: a.activeTabId };
    return leaf;
  });
  return { ...layout, root };
}

/** Promote a specific unsent new-chat draft tab to its server-assigned sessionId. */
export function promoteDraftToSession(
  layout: WorkspaceLayout,
  sourceDraftKey: string,
  realSessionId: string,
): WorkspaceLayout {
  let changed = false;
  const root = mapLeaves(layout.root, (leaf) => {
    const idx = leaf.tabs.findIndex((t) => t.sessionId === null && t.draftKey === sourceDraftKey);
    if (idx < 0) return leaf;
    changed = true;
    const tabs = leaf.tabs.map((t, i) => (i === idx ? { ...t, sessionId: realSessionId } : t));
    return { ...leaf, tabs };
  });
  return changed ? { ...layout, root } : layout;
}

/** Close any tabs pointing to an archived session (or replace if it was the last tab). */
export function removeSessionFromLayout(
  layout: WorkspaceLayout,
  sessionId: string,
  aspect: ViewportAspect,
  fallbackDraftKey?: string,
): WorkspaceLayout {
  let cur = layout;
  while (true) {
    const found = findSessionInLayout(cur.root, sessionId);
    if (!found) return cur;
    const next = closeTab(cur, found.paneId, found.tabId, aspect, fallbackDraftKey);
    if (next === cur) return cur;
    cur = next;
  }
}

/** Determine which DropZone a point falls in inside a pane rectangle. */
export function computeDropZone(rect: { left: number; top: number; width: number; height: number }, x: number, y: number): DropZone {
  if (rect.width <= 0 || rect.height <= 0) return 'center';
  const rx = (x - rect.left) / rect.width;
  const ry = (y - rect.top) / rect.height;
  const edge = 0.27;
  const dLeft = rx;
  const dRight = 1 - rx;
  const dTop = ry;
  const dBottom = 1 - ry;
  const min = Math.min(dLeft, dRight, dTop, dBottom);
  if (min > edge) return 'center';
  if (min === dLeft) return 'left';
  if (min === dRight) return 'right';
  if (min === dTop) return 'top';
  return 'bottom';
}

// ------------------------------------------------------------------ persistence

function validateNode(raw: unknown, depth = 0): LayoutNode | null {
  if (!raw || typeof raw !== 'object' || depth > 16) return null;
  const r = raw as Record<string, unknown>;
  if (r.kind === 'leaf') {
    if (typeof r.id !== 'string' || !Array.isArray(r.tabs) || r.tabs.length === 0) return null;
    const tabs: PaneTab[] = [];
    for (const item of r.tabs) {
      if (!item || typeof item !== 'object') continue;
      const t = item as Record<string, unknown>;
      const id = typeof t.id === 'string' && t.id ? t.id : nextId('tab');
      const sessionId = typeof t.sessionId === 'string' && t.sessionId ? t.sessionId : null;
      const draftKey = typeof t.draftKey === 'string' && t.draftKey ? t.draftKey : makeNewDraftKey();
      tabs.push({ id, sessionId, draftKey });
    }
    if (!tabs.length) return null;
    const activeTabId = typeof r.activeTabId === 'string' && tabs.some((t) => t.id === r.activeTabId) ? r.activeTabId : tabs[0].id;
    return { kind: 'leaf', id: r.id, tabs, activeTabId };
  }
  if (r.kind === 'split') {
    if (typeof r.id !== 'string' || (r.dir !== 'row' && r.dir !== 'col') || !Array.isArray(r.children)) return null;
    const children: LayoutNode[] = [];
    const weights: number[] = [];
    const rawWeights = Array.isArray(r.weights) ? r.weights : [];
    for (let i = 0; i < r.children.length; i++) {
      const c = validateNode(r.children[i], depth + 1);
      if (c) {
        children.push(c);
        const w = rawWeights[i];
        weights.push(typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : 100 / r.children.length);
      }
    }
    if (children.length === 0) return null;
    if (children.length === 1) return children[0];
    return { kind: 'split', id: r.id, dir: r.dir, children, weights: normalizeWeights(weights, children.length) };
  }
  return null;
}

export function loadSavedLayout(
  raw: unknown,
  routeSessionId: string | null,
  initialDraftKey: string,
  aspect: ViewportAspect,
): WorkspaceLayout {
  if (!raw || typeof raw !== 'object') return createInitialLayout(routeSessionId, initialDraftKey);
  const r = raw as Record<string, unknown>;
  const validRoot = validateNode(r.root);
  const normalized = validRoot ? normalizeTree(validRoot) : null;
  if (!normalized) return createInitialLayout(routeSessionId, initialDraftKey);

  let layout: WorkspaceLayout = finalize(
    {
      root: normalized,
      activePaneId: typeof r.activePaneId === 'string' ? r.activePaneId : '',
      maximizedPaneId: typeof r.maximizedPaneId === 'string' ? r.maximizedPaneId : null,
      autoTile: typeof r.autoTile === 'boolean' ? r.autoTile : true,
      sidebarCollapsed: typeof r.sidebarCollapsed === 'boolean' ? r.sidebarCollapsed : false,
    },
    normalized,
    typeof r.activePaneId === 'string' ? r.activePaneId : undefined,
    initialDraftKey,
  );

  // Respect explicit URL navigation (/s/<id>) while preserving any extra split panes.
  if (routeSessionId) {
    layout = openSessionInLayout(layout, routeSessionId, 'active', aspect, initialDraftKey);
  }
  return layout;
}
