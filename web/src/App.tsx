import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ConnectionBanner } from './components/Banner';
import type { DragSource } from './components/ChatPane';
import { FileDrawer } from './components/FileDrawer';
import {
  IconAutoTile,
  IconBalance,
  IconFolder,
  IconGrid,
  IconMainSide,
  IconMenu,
  IconPlus,
  IconSidebar,
  IconSinglePane,
  IconSplitAdd,
  IconSplitCols,
  IconSplitRows,
  Spinner,
} from './components/icons';
import { LightboxHost } from './components/Lightbox';
import { ReaderHost } from './components/MdReader';
import { Sidebar } from './components/Sidebar';
import { SplitWorkspace } from './components/SplitWorkspace';
import { isIosStandalone, isStandalone } from './lib/launch';
import {
  addSplitPane,
  addTabToPane,
  applyPreset,
  balanceLayout,
  closePane,
  closeTab,
  createInitialLayout,
  dockSession,
  dockTab,
  getActiveLeaf,
  getActiveTab,
  getViewportAspect,
  LAYOUT_STORAGE_KEY,
  listAllOpenSessionIds,
  listLeaves,
  listVisibleSessionIds,
  loadSavedLayout,
  makeNewDraftKey,
  openSessionInLayout,
  promoteDraftToSession,
  removeSessionFromLayout,
  resetSplit,
  resizeSplit,
  selectTab,
  setActivePane,
  toggleMaximizePane,
  type DropZone,
  type LayoutPreset,
  type ViewportAspect,
  type WorkspaceLayout,
} from './lib/layout';
import { engineOfId } from './lib/selection';
import { loadJSON, saveJSON } from './lib/storage';
import { store } from './lib/store';
import type { Engine } from './lib/types';

function parseRoute(): string | null {
  const m = /^\/s\/([^/]+)\/?$/.exec(location.pathname);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null;
  }
}

function useAppState() {
  return useSyncExternalStore(store.subscribe, store.getState);
}

// Permanent sidebar from 720 CSS px: unfolded foldables (≈840–950), tablets and
// desktop windows. Phones and split-screen halves (≤ 719) keep the drawer.
// Keep in sync with the 719/720 breakpoints in styles.css.
const WIDE_QUERY = '(min-width: 720px)';

function useWide() {
  const [wide, setWide] = useState(() => window.matchMedia(WIDE_QUERY).matches);
  useEffect(() => {
    // Folding / unfolding resizes the page in place (no reload): follow it live.
    const mq = window.matchMedia(WIDE_QUERY);
    const on = () => setWide(mq.matches);
    on();
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, []);
  return wide;
}

function useViewportAspect(): ViewportAspect {
  const [aspect, setAspect] = useState<ViewportAspect>(() =>
    getViewportAspect(window.innerWidth || 1024, window.innerHeight || 768),
  );
  useEffect(() => {
    const on = () => setAspect(getViewportAspect(window.innerWidth || 1024, window.innerHeight || 768));
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return aspect;
}

export function App() {
  const s = useAppState();
  const wide = useWide();
  const aspect = useViewportAspect();
  const aspectRef = useRef(aspect);
  aspectRef.current = aspect;

  const [layout, setLayout] = useState<WorkspaceLayout>(() => {
    const initialRoute = parseRoute();
    const saved = loadJSON<unknown>(LAYOUT_STORAGE_KEY, null);
    if (saved) return loadSavedLayout(saved, initialRoute, store.newSessionKey, getViewportAspect(window.innerWidth || 1024, window.innerHeight || 768));
    return createInitialLayout(initialRoute, store.newSessionKey);
  });
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const activeLeaf = getActiveLeaf(layout);
  const activeTab = getActiveTab(activeLeaf);
  const route = activeTab.sessionId;
  const routeRef = useRef(route);
  routeRef.current = route;

  const [drawer, setDrawer] = useState(false);
  const drawerRef = useRef(drawer);
  drawerRef.current = drawer;
  const drawerClosing = useRef(false);
  const [files, setFiles] = useState(false);
  const filesRef = useRef(files);
  filesRef.current = files;
  const filesClosing = useRef(false);
  const [layoutMenuOpen, setLayoutMenuOpen] = useState(false);
  const [newEngine, setNewEngine] = useState<Engine>('claude');
  const dragStarterRef = useRef<((source: DragSource, e: React.PointerEvent) => void) | null>(null);

  const registerDragStarter = useCallback((fn: (source: DragSource, e: React.PointerEvent) => void) => {
    dragStarterRef.current = fn;
  }, []);

  const syncUrl = useCallback((sid: string | null, replace = false) => {
    const url = sid ? `/s/${encodeURIComponent(sid)}` : '/new';
    const inDrawerHistory = !!(history.state as { ws2Drawer?: boolean } | null)?.ws2Drawer;
    if (location.pathname !== url) {
      // Keep standalone home-screen web apps flat so stray back gestures never traverse old chats.
      if (replace || inDrawerHistory || isStandalone()) history.replaceState(null, '', url);
      else history.pushState(null, '', url);
    } else if (inDrawerHistory && !drawerClosing.current) {
      drawerClosing.current = true;
      history.back();
    }
  }, []);

  const openDrawer = useCallback(() => {
    drawerClosing.current = false;
    if (!drawerRef.current && !wide && !isIosStandalone()) {
      history.pushState({ ...(history.state ?? {}), ws2Drawer: true }, '');
    }
    setDrawer(true);
  }, [wide]);

  const closeDrawer = useCallback(() => {
    if (!drawerRef.current || drawerClosing.current) return;
    setDrawer(false);
    if (!isIosStandalone() && (history.state as { ws2Drawer?: boolean } | null)?.ws2Drawer) {
      drawerClosing.current = true;
      history.back();
    }
  }, []);

  const openFiles = useCallback(() => {
    filesClosing.current = false;
    if (!filesRef.current && !isIosStandalone()) {
      history.pushState({ ...(history.state ?? {}), ws2Files: true }, '');
    }
    setFiles(true);
  }, []);

  const closeFiles = useCallback(() => {
    if (!filesRef.current || filesClosing.current) return;
    setFiles(false);
    if (!isIosStandalone() && (history.state as { ws2Files?: boolean } | null)?.ws2Files) {
      filesClosing.current = true;
      history.back();
    }
  }, []);

  const navigate = useCallback(
    (sid: string | null, opts?: { replace?: boolean; split?: boolean }) => {
      const mode = opts?.split && wide ? 'split' : 'active';
      const draftKey = sid ? undefined : mode === 'split' ? makeNewDraftKey() : store.newSessionKey;
      setLayout((prev) => openSessionInLayout(prev, sid, mode, aspectRef.current, draftKey));
      syncUrl(sid, !!opts?.replace || mode === 'split');
      setDrawer(false);
    },
    [syncUrl, wide],
  );

  const onNewChat = useCallback(
    (e: React.MouseEvent<HTMLAnchorElement>) => {
      if (!isStandalone()) return;
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      navigate(null);
    },
    [navigate],
  );

  // Persist multi-pane workspace layout to localStorage (only once user has split/customized or had saved state).
  const persistInitialized = useRef(false);
  useEffect(() => {
    if (!persistInitialized.current) {
      persistInitialized.current = true;
      return;
    }
    const leaves = listLeaves(layout.root);
    const isDefault = leaves.length === 1 && leaves[0].tabs.length === 1 && !layout.sidebarCollapsed && layout.autoTile;
    if (isDefault && !loadJSON(LAYOUT_STORAGE_KEY, null)) return;
    saveJSON(LAYOUT_STORAGE_KEY, layout);
  }, [layout]);

  // Unfolding turns the drawer into the permanent sidebar; folding back starts
  // with the drawer closed instead of popping it open over the chat.
  useEffect(() => {
    if (wide) closeDrawer();
  }, [wide, closeDrawer]);

  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && closeDrawer();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawer, closeDrawer]);

  useEffect(() => {
    if (!layoutMenuOpen) return;
    const close = (e: Event) => {
      const t = e.target as HTMLElement;
      if (!t.closest('.layout-menu') && !t.closest('.layout-menu-btn')) setLayoutMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setLayoutMenuOpen(false);
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [layoutMenuOpen]);

  useEffect(() => {
    const onPop = () => {
      drawerClosing.current = false;
      filesClosing.current = false;
      const st = history.state as { ws2Drawer?: boolean; ws2Files?: boolean; ws2Reader?: boolean } | null;
      if (drawerRef.current && !st?.ws2Drawer) setDrawer(false);
      if (filesRef.current && !st?.ws2Files && !st?.ws2Reader) setFiles(false);
      const nextSid = parseRoute();
      setLayout((prev) => openSessionInLayout(prev, nextSid, 'active', aspectRef.current, store.newSessionKey));
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Keyboard shortcuts for iPad Magic Keyboard & desktop:
  // Alt+\ split new pane, Alt+= balance splits, Alt+B toggle sidebar, Alt+M maximize pane, Alt+1..8 focus pane.
  useEffect(() => {
    if (!wide) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.metaKey || e.ctrlKey) return;
      if (e.code === 'Backslash') {
        e.preventDefault();
        setLayout((prev) => addSplitPane(prev, null, aspectRef.current, makeNewDraftKey()));
      } else if (e.code === 'Equal') {
        e.preventDefault();
        setLayout((prev) => balanceLayout(prev));
        store.toast('已重置窗格比例');
      } else if (e.code === 'KeyB') {
        e.preventDefault();
        setLayout((prev) => ({ ...prev, sidebarCollapsed: !prev.sidebarCollapsed }));
      } else if (e.code === 'KeyM') {
        e.preventDefault();
        setLayout((prev) => toggleMaximizePane(prev, prev.activePaneId));
      } else if (/^Digit[1-8]$/.test(e.code)) {
        const idx = Number(e.code.slice(5)) - 1;
        const leaves = listLeaves(layoutRef.current.root);
        if (leaves[idx]) {
          e.preventDefault();
          const leaf = leaves[idx];
          setLayout((prev) => setActivePane(prev, leaf.id));
          syncUrl(getActiveTab(leaf).sessionId, true);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [wide, syncUrl]);

  // In iOS standalone web apps, touches starting within the left screen bezel (< 20 px)
  // trigger WebKit's native swipe-back gesture. Swallow non-interactive bezel touches so
  // reaching for the top-left menu never triggers an accidental system Back.
  useEffect(() => {
    if (!isStandalone()) return;
    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      if (e.touches[0].clientX > 20) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('button, a, input, textarea, select, [role="button"]')) return;
      e.preventDefault();
    };
    document.addEventListener('touchstart', onTouchStart, { passive: false });
    return () => document.removeEventListener('touchstart', onTouchStart);
  }, []);

  // A new chat got its session id: promote ONLY the tab whose draftKey sent it.
  useEffect(
    () =>
      store.onNavigate((sid, _clientSendId, sourceKey) => {
        const cur = layoutRef.current;
        const promoted = promoteDraftToSession(cur, sourceKey, sid);
        if (promoted === cur) return;
        setLayout(promoted);
        const curActive = getActiveTab(getActiveLeaf(promoted));
        if (curActive.sessionId === sid) syncUrl(sid, true);
      }),
    [syncUrl],
  );

  // Sync every visible pane's session with the store so all open panes stream concurrently.
  const leaves = useMemo(() => listLeaves(layout.root), [layout.root]);
  const paneCount = leaves.length;
  const visibleSessionIds = useMemo(
    () => (wide && paneCount > 1 ? listVisibleSessionIds(layout) : route ? [route] : []),
    [wide, paneCount, layout, route],
  );
  const visibleIdsKey = visibleSessionIds.join('|');
  useEffect(() => {
    if (wide && visibleSessionIds.length > 1) {
      store.syncOpenSessions(route, visibleSessionIds);
    } else {
      store.openSession(route);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route, visibleIdsKey, wide]);

  const allOpenIds = useMemo(() => listAllOpenSessionIds(layout), [layout]);

  const boot = s.bootstrap;
  const session = route ? s.sessions.find((x) => x.id === route) : undefined;
  const title = route ? session?.title || (s.sessionsLoaded ? '新对话' : '') : '新对话';
  useEffect(() => {
    const suffix = wide && paneCount > 1 ? `（${paneCount} 窗格） · Claude 工作台` : ' · Claude 工作台';
    document.title = title ? `${title}${suffix}` : 'Claude 工作台';
  }, [title, wide, paneCount]);

  const run = route ? s.runs[route] : undefined;
  const hostAny = route ? s.hosts[route] : undefined;
  const host = route && !run ? hostAny : undefined;
  const engine: Engine = route ? (session?.engine ?? engineOfId(route)) : newEngine;

  // Workspace callbacks
  const handleActivatePane = useCallback(
    (paneId: string) => {
      setLayout((prev) => {
        const next = setActivePane(prev, paneId);
        const leaf = getActiveLeaf(next);
        const sid = getActiveTab(leaf).sessionId;
        if (sid !== routeRef.current) syncUrl(sid, true);
        return next;
      });
    },
    [syncUrl],
  );

  const handleSelectTab = useCallback(
    (paneId: string, tabId: string) => {
      setLayout((prev) => {
        const next = selectTab(prev, paneId, tabId);
        const sid = getActiveTab(getActiveLeaf(next)).sessionId;
        if (sid !== routeRef.current) syncUrl(sid, true);
        return next;
      });
    },
    [syncUrl],
  );

  const handleCloseTab = useCallback(
    (paneId: string, tabId: string) => {
      setLayout((prev) => {
        const next = closeTab(prev, paneId, tabId, aspectRef.current, makeNewDraftKey());
        const sid = getActiveTab(getActiveLeaf(next)).sessionId;
        if (sid !== routeRef.current) syncUrl(sid, true);
        return next;
      });
    },
    [syncUrl],
  );

  const handleClosePane = useCallback(
    (paneId: string) => {
      setLayout((prev) => {
        const next = closePane(prev, paneId, aspectRef.current, makeNewDraftKey());
        const sid = getActiveTab(getActiveLeaf(next)).sessionId;
        if (sid !== routeRef.current) syncUrl(sid, true);
        return next;
      });
    },
    [syncUrl],
  );

  const handleNewTabInPane = useCallback((paneId: string) => {
    setLayout((prev) => addTabToPane(prev, paneId, null, makeNewDraftKey()));
    syncUrl(null, true);
  }, [syncUrl]);

  const handleAddSplitPane = useCallback(() => {
    setLayout((prev) => addSplitPane(prev, null, aspectRef.current, makeNewDraftKey()));
    syncUrl(null, true);
  }, [syncUrl]);

  const handleToggleMaximize = useCallback((paneId: string) => {
    setLayout((prev) => toggleMaximizePane(prev, paneId));
  }, []);

  const handleResizeSplit = useCallback((splitId: string, dividerIndex: number, deltaPercent: number) => {
    setLayout((prev) => resizeSplit(prev, splitId, dividerIndex, deltaPercent));
  }, []);

  const handleResetSplit = useCallback((splitId: string) => {
    setLayout((prev) => resetSplit(prev, splitId));
  }, []);

  const handleDock = useCallback(
    (source: DragSource, targetPaneId: string, zone: DropZone) => {
      setLayout((prev) => {
        const next =
          source.kind === 'tab'
            ? dockTab(prev, source.paneId, source.tabId, targetPaneId, zone)
            : dockSession(prev, source.sessionId, targetPaneId, zone);
        const sid = getActiveTab(getActiveLeaf(next)).sessionId;
        if (sid !== routeRef.current) syncUrl(sid, true);
        return next;
      });
    },
    [syncUrl],
  );

  const handleApplyPreset = useCallback((preset: LayoutPreset) => {
    setLayout((prev) => applyPreset(prev, preset, aspectRef.current));
    setLayoutMenuOpen(false);
  }, []);

  const handleBalance = useCallback(() => {
    setLayout((prev) => balanceLayout(prev));
    setLayoutMenuOpen(false);
    store.toast('已一键摊平窗格');
  }, []);

  const handleStartDragSession = useCallback((source: DragSource, e: React.PointerEvent) => {
    dragStarterRef.current?.(source, e);
  }, []);

  if (!boot) {
    return (
      <div className="boot">
        {s.expired ? (
          <ConnectionBanner conn={s.conn} expired expiredNoReload={s.expiredNoReload} />
        ) : s.bootError ? (
          <div className="boot-box">
            <p>{s.bootError}</p>
            <p className="muted">正在重试…</p>
          </div>
        ) : (
          <div className="boot-box">
            <Spinner size={18} />
          </div>
        )}
      </div>
    );
  }

  const dshPill =
    s.dsh == null ? (
      <span className="pill pill-unknown" title="正在检查电脑上的 DSH">
        <span className="dot" />
        <span className="pill-text">检查中</span>
      </span>
    ) : s.dsh.online ? (
      <span className="pill pill-on" title="电脑上的 DSH 连得上">
        <span className="dot" />
        <span className="pill-text">DSH 在线</span>
      </span>
    ) : (
      <span
        className="pill pill-off"
        title={s.dsh.reason === 'auth' ? 'DSH 拒绝了连接（令牌不对）' : '连不上电脑上的 DSH：Mac 离线、DSH 没在运行，或隧道断了'}
      >
        <span className="dot" />
        <span className="pill-text">{s.dsh.reason === 'auth' ? 'DSH 令牌失效' : 'DSH 离线'}</span>
      </span>
    );
  const agyPill =
    s.agy == null ? (
      <span className="pill pill-unknown" title="正在检查电脑上的反重力">
        <span className="dot" />
        <span className="pill-text">检查中</span>
      </span>
    ) : s.agy.online ? (
      <span className="pill pill-on" title="电脑上的反重力（VS Code 里那个）连得上">
        <span className="dot" />
        <span className="pill-text">反重力在线</span>
      </span>
    ) : (
      <span
        className="pill pill-off"
        title={
          s.agy.reason === 'auth'
            ? '反重力的桥拒绝了连接（令牌不对）'
            : s.agy.reason === 'hub'
              ? 'Mac 连得上，但反重力没在运行：打开 VS Code（或反重力桌面版）'
              : '连不上电脑上的反重力：Mac 离线、桥没在运行，或隧道断了'
        }
      >
        <span className="dot" />
        <span className="pill-text">{s.agy.reason === 'auth' ? '反重力令牌失效' : s.agy.reason === 'hub' ? '反重力没开' : '反重力离线'}</span>
      </span>
    );
  const macPill =
    engine === 'dsh' && boot.features?.dsh ? dshPill : engine === 'agy' && boot.features?.agy ? agyPill : s.mac == null ? (
      <span className="pill pill-unknown" title="正在检查 Mac 状态">
        <span className="dot" />
        <span className="pill-text">检查中</span>
      </span>
    ) : s.mac.online ? (
      <span className="pill pill-on" title={s.mac.label || 'Mac 在线'}>
        <span className="dot" />
        <span className="pill-text">Mac 在线</span>
      </span>
    ) : (
      <span className="pill pill-off" title="你的 Mac 没有连上，Claude 暂时无法操作它">
        <span className="dot" />
        <span className="pill-text">Mac 离线</span>
      </span>
    );

  const sidebarVisible = wide ? !layout.sidebarCollapsed : drawer;
  const sidebarClass = wide
    ? layout.sidebarCollapsed
      ? 'sidebar sidebar-collapsed'
      : 'sidebar'
    : `sidebar drawer${drawer ? ' open' : ''}`;

  const sidebar = (
    <Sidebar
      sessions={s.sessions}
      loaded={s.sessionsLoaded}
      error={s.sessionsError}
      runs={s.runs}
      current={route}
      openIds={allOpenIds}
      wide={wide}
      portalUrl={boot.portalUrl}
      showArchived={s.showArchived}
      visible={sidebarVisible}
      onOpen={(id, opts) => navigate(id, { split: opts?.split })}
      onNewChat={onNewChat}
      onArchived={(id) => {
        setLayout((prev) => removeSessionFromLayout(prev, id, aspectRef.current, makeNewDraftKey()));
        if (routeRef.current === id) syncUrl(null, true);
      }}
      onStartDragSession={wide ? handleStartDragSession : undefined}
    />
  );

  return (
    <div className={`app${wide ? ' app-wide' : ''}${engine === 'dsh' ? ' engine-dsh' : engine === 'agy' ? ' engine-agy' : ''}`}>
      {/* One element in both layouts, so the list (search text, open menu,
          rename in progress, scroll) survives folding and unfolding. */}
      <aside className={sidebarClass} {...(sidebarVisible ? {} : { inert: '', 'aria-hidden': true })}>
        {sidebar}
      </aside>
      {!wide && <div className={`drawer-backdrop${drawer ? ' open' : ''}`} onClick={closeDrawer} aria-hidden="true" />}
      <main className="main">
        <header className="topbar">
          {!wide && (
            <button type="button" className="icon-btn" aria-label="打开对话列表" onClick={openDrawer}>
              <IconMenu size={20} />
            </button>
          )}
          {wide && (
            <button
              type="button"
              className={`icon-btn${layout.sidebarCollapsed ? ' icon-btn-active' : ''}`}
              aria-label={layout.sidebarCollapsed ? '展开侧栏' : '收起侧栏'}
              title={layout.sidebarCollapsed ? '展开侧栏 (⌥B)' : '收起侧栏腾满全屏 (⌥B)'}
              onClick={() => setLayout((prev) => ({ ...prev, sidebarCollapsed: !prev.sidebarCollapsed }))}
            >
              <IconSidebar size={18} />
            </button>
          )}
          <div className="topbar-title" title={title}>
            <span className="topbar-title-text">{title}</span>
            {(run || host?.busy) && <Spinner size={12} />}
            {wide && paneCount > 1 && <span className="topbar-pane-count">{paneCount} 窗格</span>}
          </div>
          {wide && (
            <div className="topbar-split-tools">
              <button
                type="button"
                className="icon-btn topbar-split-btn"
                aria-label="新建分屏窗口"
                title="新建分屏窗口并自动排满 (⌥\)"
                onClick={handleAddSplitPane}
              >
                <IconSplitAdd size={18} />
                <span className="icon-btn-label">分屏</span>
              </button>
              <div className="layout-menu-wrap">
                <button
                  type="button"
                  className={`icon-btn layout-menu-btn${layoutMenuOpen ? ' icon-btn-active' : ''}`}
                  aria-label="窗口排布与分屏布局"
                  aria-expanded={layoutMenuOpen}
                  title="窗口排布与一键摊平"
                  onClick={() => setLayoutMenuOpen((v) => !v)}
                >
                  <IconGrid size={17} />
                  <span className="icon-btn-label">布局</span>
                </button>
                {layoutMenuOpen && (
                  <div className="layout-menu" role="menu" aria-label="窗口排布菜单">
                    <div className="layout-menu-section">按当前窗口自动排布</div>
                    <div className="layout-preset-grid">
                      <button type="button" className="layout-preset-btn" onClick={() => handleApplyPreset('auto')}>
                        <IconAutoTile size={16} />
                        <span>自动铺满</span>
                      </button>
                      <button type="button" className="layout-preset-btn" onClick={() => handleApplyPreset('columns')}>
                        <IconSplitCols size={16} />
                        <span>左右并列</span>
                      </button>
                      <button type="button" className="layout-preset-btn" onClick={() => handleApplyPreset('rows')}>
                        <IconSplitRows size={16} />
                        <span>上下叠放</span>
                      </button>
                      <button type="button" className="layout-preset-btn" onClick={() => handleApplyPreset('main-side')}>
                        <IconMainSide size={16} />
                        <span>主次分栏</span>
                      </button>
                      <button type="button" className="layout-preset-btn" onClick={() => handleApplyPreset('grid')}>
                        <IconGrid size={16} />
                        <span>网格铺满</span>
                      </button>
                      <button type="button" className="layout-preset-btn" onClick={() => handleApplyPreset('single')}>
                        <IconSinglePane size={16} />
                        <span>合并单窗</span>
                      </button>
                    </div>
                    <div className="layout-menu-sep" />
                    <button type="button" className="layout-menu-row" onClick={handleBalance} disabled={paneCount <= 1}>
                      <IconBalance size={15} />
                      <span>一键摊平窗格大小</span>
                      <kbd>⌥=</kbd>
                    </button>
                    <label className="layout-menu-check">
                      <input
                        type="checkbox"
                        checked={layout.autoTile}
                        onChange={(e) => setLayout((prev) => ({ ...prev, autoTile: e.target.checked }))}
                      />
                      <span>增删窗口时自动铺满</span>
                    </label>
                    <div className="layout-menu-tip">拖动标签到边缘可自由分屏，拖分割线调大小，双击分割线均分</div>
                  </div>
                )}
              </div>
            </div>
          )}
          {macPill}
          <button type="button" className="icon-btn" aria-label="Mac 文件" title="Mac 文件" onClick={openFiles}>
            <IconFolder size={19} />
            {wide && <span className="icon-btn-label">文件</span>}
          </button>
          {!wide && route && (
            <a className="icon-btn" aria-label="新对话" href="/new" target="_blank" rel="noopener" onClick={onNewChat}>
              <IconPlus size={20} />
            </a>
          )}
        </header>
        <ConnectionBanner conn={s.conn} expired={s.expired} expiredNoReload={s.expiredNoReload} portalUrl={boot.portalUrl} />
        <SplitWorkspace
          layout={layout}
          state={s}
          boot={boot}
          wide={wide}
          onActivatePane={handleActivatePane}
          onSelectTab={handleSelectTab}
          onCloseTab={handleCloseTab}
          onNewTab={handleNewTabInPane}
          onToggleMaximize={handleToggleMaximize}
          onClosePane={handleClosePane}
          onResizeSplit={handleResizeSplit}
          onResetSplit={handleResetSplit}
          onDock={handleDock}
          onNewEngineChange={setNewEngine}
          registerDragStarter={registerDragStarter}
        />
        {s.toast && (
          <div className="toast" role="status" key={s.toast.id}>
            {s.toast.text}
          </div>
        )}
      </main>
      <FileDrawer open={files} onClose={closeFiles} onShow={openFiles} />
      <ReaderHost notes={!!boot.features?.notes} edit={!!boot.features?.edit} workFolder={boot.workFolder} />
      <LightboxHost />
    </div>
  );
}
