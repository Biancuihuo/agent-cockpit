// Recursive VS Code-style split-pane workspace with:
// - Pointer Events divider resizing (works smoothly with iPad touch, trackpad, mouse)
// - Pointer Events drag-and-drop docking (split left/right/top/bottom or merge tab)
// - Zero-remount maximize / mobile-fold isolation via CSS path visibility

import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import {
  computeDropZone,
  listLeaves,
  type DropZone,
  type LayoutNode,
  type SplitNode,
  type WorkspaceLayout,
} from '../lib/layout';
import type { AppState } from '../lib/store';
import type { Bootstrap, Engine } from '../lib/types';
import { ChatPane, type DragSource } from './ChatPane';

type DropTarget = { paneId: string; zone: DropZone };

type ActiveDrag = {
  source: DragSource;
  x: number;
  y: number;
  active: boolean; // turns true once moved past threshold
  target: DropTarget | null;
};

type Props = {
  layout: WorkspaceLayout;
  state: AppState;
  boot: Bootstrap;
  wide: boolean;
  onActivatePane: (paneId: string) => void;
  onSelectTab: (paneId: string, tabId: string) => void;
  onCloseTab: (paneId: string, tabId: string) => void;
  onNewTab: (paneId: string) => void;
  onToggleMaximize: (paneId: string) => void;
  onClosePane: (paneId: string) => void;
  onResizeSplit: (splitId: string, dividerIndex: number, deltaPercent: number) => void;
  onResetSplit: (splitId: string) => void;
  onDock: (source: DragSource, targetPaneId: string, zone: DropZone) => void;
  onNewEngineChange?: (engine: Engine) => void;
  /** Registers external drag starter (e.g. Sidebar dragging a session onto a pane). */
  registerDragStarter?: (fn: (source: DragSource, e: React.PointerEvent) => void) => void;
};

const DRAG_THRESHOLD_PX = 9;

function containsPane(node: LayoutNode, paneId: string): boolean {
  if (node.kind === 'leaf') return node.id === paneId;
  return node.children.some((c) => containsPane(c, paneId));
}

export function SplitWorkspace({
  layout,
  state,
  boot,
  wide,
  onActivatePane,
  onSelectTab,
  onCloseTab,
  onNewTab,
  onToggleMaximize,
  onClosePane,
  onResizeSplit,
  onResetSplit,
  onDock,
  onNewEngineChange,
  registerDragStarter,
}: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const leaves = listLeaves(layout.root);
  const multiPane = wide && leaves.length > 1;
  // Isolate a single pane via CSS without unmounting siblings (keeps Composer drafts & scroll state intact).
  const soloPaneId = !wide ? layout.activePaneId : layout.maximizedPaneId;

  const [drag, setDrag] = useState<ActiveDrag | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    source: DragSource;
    active: boolean;
    target: DropTarget | null;
  } | null>(null);

  const onDockRef = useRef(onDock);
  onDockRef.current = onDock;

  const findDropTarget = useCallback((x: number, y: number, source: DragSource): DropTarget | null => {
    const container = rootRef.current;
    if (!container) return null;
    const paneEls = container.querySelectorAll<HTMLElement>('[data-pane-id]');
    for (const el of Array.from(paneEls)) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
        const paneId = el.getAttribute('data-pane-id')!;
        const zone = computeDropZone(rect, x, y);
        // Dragging a single-tab pane onto its own center is a no-op; hide preview.
        if (source.kind === 'tab' && source.paneId === paneId && zone === 'center') return null;
        return { paneId, zone };
      }
    }
    return null;
  }, []);

  const startDrag = useCallback((source: DragSource, e: React.PointerEvent) => {
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      source,
      active: false,
      target: null,
    };
  }, []);

  useEffect(() => {
    registerDragStarter?.(startDrag);
  }, [registerDragStarter, startDrag]);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d || e.pointerId !== d.pointerId) return;
      if (!d.active) {
        const dist = Math.hypot(e.clientX - d.startX, e.clientY - d.startY);
        if (dist < DRAG_THRESHOLD_PX) return;
        d.active = true;
      }
      e.preventDefault();
      const target = findDropTarget(e.clientX, e.clientY, d.source);
      d.target = target;
      setDrag({ source: d.source, x: e.clientX, y: e.clientY, active: true, target });
    };

    const finish = (e: PointerEvent, commit: boolean) => {
      const d = dragRef.current;
      if (!d || e.pointerId !== d.pointerId) return;
      dragRef.current = null;
      if (d.active && commit && d.target) {
        onDockRef.current(d.source, d.target.paneId, d.target.zone);
      }
      setDrag(null);
    };

    const onUp = (e: PointerEvent) => finish(e, true);
    const onCancel = (e: PointerEvent) => finish(e, false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && dragRef.current) {
        dragRef.current = null;
        setDrag(null);
      }
    };

    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey);
    };
  }, [findDropTarget]);

  const renderNode = (node: LayoutNode, hidden: boolean): React.ReactNode => {
    if (node.kind === 'leaf') {
      const showHeader = wide && (multiPane || node.tabs.length > 1);
      const dropZone = drag?.active && drag.target?.paneId === node.id ? drag.target.zone : null;
      return (
        <div key={node.id} className={`ws-leaf-wrap${hidden ? ' ws-hidden' : ''}`}>
          <ChatPane
            leaf={node}
            state={state}
            boot={boot}
            isActive={node.id === layout.activePaneId}
            showHeader={showHeader}
            isMaximized={layout.maximizedPaneId === node.id}
            canSplitClose={multiPane}
            dropZone={dropZone}
            onActivate={onActivatePane}
            onSelectTab={onSelectTab}
            onCloseTab={onCloseTab}
            onNewTab={onNewTab}
            onToggleMaximize={onToggleMaximize}
            onClosePane={onClosePane}
            onStartDrag={startDrag}
            onNewEngineChange={onNewEngineChange}
          />
        </div>
      );
    }

    return (
      <SplitContainer
        key={node.id}
        node={node}
        hidden={hidden}
        soloPaneId={soloPaneId}
        renderChild={renderNode}
        onResizeSplit={onResizeSplit}
        onResetSplit={onResetSplit}
      />
    );
  };

  return (
    <div
      ref={rootRef}
      className={`ws-root${multiPane && !soloPaneId ? ' ws-multi' : ''}${drag?.active ? ' ws-dragging' : ''}`}
    >
      {renderNode(layout.root, false)}
      {drag?.active && (
        <div
          className="ws-drag-ghost"
          style={{ transform: `translate3d(${Math.round(drag.x + 12)}px, ${Math.round(drag.y - 16)}px, 0)` }}
          aria-hidden="true"
        >
          <span className={`pane-dot pane-dot-${drag.source.engine}`} />
          <span className="ws-drag-ghost-text">{drag.source.title}</span>
        </div>
      )}
    </div>
  );
}

type SplitContainerProps = {
  node: SplitNode;
  hidden: boolean;
  soloPaneId: string | null;
  renderChild: (child: LayoutNode, hidden: boolean) => React.ReactNode;
  onResizeSplit: (splitId: string, dividerIndex: number, deltaPercent: number) => void;
  onResetSplit: (splitId: string) => void;
};

function SplitContainer({
  node,
  hidden,
  soloPaneId,
  renderChild,
  onResizeSplit,
  onResetSplit,
}: SplitContainerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [resizingIdx, setResizingIdx] = useState<number | null>(null);

  const onHandlePointerDown = (dividerIndex: number, e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    const target = e.currentTarget;
    target.setPointerCapture?.(e.pointerId);
    setResizingIdx(dividerIndex);
    let lastPos = node.dir === 'row' ? e.clientX : e.clientY;

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      const el = containerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const size = node.dir === 'row' ? rect.width : rect.height;
      if (size <= 0) return;
      const cur = node.dir === 'row' ? ev.clientX : ev.clientY;
      const deltaPx = cur - lastPos;
      if (deltaPx === 0) return;
      lastPos = cur;
      onResizeSplit(node.id, dividerIndex, (deltaPx / size) * 100);
    };

    const onEnd = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      setResizingIdx(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  };

  return (
    <div
      ref={containerRef}
      className={`ws-split ws-split-${node.dir}${hidden ? ' ws-hidden' : ''}`}
      data-split-id={node.id}
    >
      {node.children.map((child, idx) => {
        const childHidden = hidden || (!!soloPaneId && !containsPane(child, soloPaneId));
        const soloActiveBranch = !hidden && !!soloPaneId && containsPane(child, soloPaneId);
        const weight = soloActiveBranch ? 100 : (node.weights[idx] ?? 100 / node.children.length);
        const showDivider = !soloPaneId && idx < node.children.length - 1;
        return (
          <Fragment key={child.id}>
            <div
              className={`ws-branch${childHidden ? ' ws-hidden' : ''}`}
              style={childHidden ? undefined : { flex: `${weight} 1 0px` }}
            >
              {renderChild(child, childHidden)}
            </div>
            {showDivider && (
              <div
                role="separator"
                aria-orientation={node.dir === 'row' ? 'vertical' : 'horizontal'}
                aria-label="调整窗格大小（双击重置均分）"
                className={`ws-handle ws-handle-${node.dir}${resizingIdx === idx ? ' ws-handle-active' : ''}`}
                onPointerDown={(e) => onHandlePointerDown(idx, e)}
                onDoubleClick={() => onResetSplit(node.id)}
              />
            )}
          </Fragment>
        );
      })}
    </div>
  );
}
