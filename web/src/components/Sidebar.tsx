// Session list: 新对话, search, sessions newest first with running badges,
// per-session ⋯ menu (重命名 inline / 归档 / 分屏打开), split-open button + drag handle on wide screens,
// footer link to the portal.

import { useEffect, useMemo, useRef, useState } from 'react';
import { relativeTime } from '../lib/format';
import { engineOfId } from '../lib/selection';
import { store, type RunInfo } from '../lib/store';
import type { SessionSummary } from '../lib/types';
import type { DragSource } from './ChatPane';
import { IconHome, IconMore, IconPlus, IconSearch, IconSplitAdd, Spinner } from './icons';

const PAGE_SIZE = 60;

type Props = {
  sessions: SessionSummary[];
  loaded: boolean;
  error: string | null;
  runs: Record<string, RunInfo>;
  current: string | null;
  /** Session ids currently open across all split panes. */
  openIds?: string[];
  wide?: boolean;
  portalUrl: string | undefined;
  showArchived: boolean;
  visible?: boolean;
  onOpen: (id: string | null, opts?: { split?: boolean }) => void;
  onNewChat?: (e: React.MouseEvent<HTMLAnchorElement>) => void;
  onArchived: (id: string) => void;
  onStartDragSession?: (source: DragSource, e: React.PointerEvent) => void;
};

export function Sidebar({
  sessions,
  loaded,
  error,
  runs,
  current,
  openIds,
  wide = false,
  portalUrl,
  showArchived,
  visible = true,
  onOpen,
  onNewChat,
  onArchived,
  onStartDragSession,
}: Props) {
  const [q, setQ] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [, setTick] = useState(0);

  const openSet = useMemo(() => new Set(openIds ?? []), [openIds]);

  // Relative times refresh once a minute while the sidebar is visible.
  useEffect(() => {
    if (!visible) return;
    const t = setInterval(() => setTick((x) => x + 1), 60000);
    return () => clearInterval(t);
  }, [visible]);

  useEffect(() => {
    setLimit(PAGE_SIZE);
  }, [q, showArchived, visible]);

  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return sessions;
    return sessions.filter((s) => (s.title || '新对话').toLowerCase().includes(needle));
  }, [sessions, q]);

  // Keep DOM tiny on mobile (1000+ unwindowed rows trigger iOS WebKit GPU/Jetsam crashes on drawer open).
  const shown = useMemo(() => (visible ? list.slice(0, limit) : []), [visible, list, limit]);
  const remaining = visible ? Math.max(0, list.length - shown.length) : 0;

  useEffect(() => {
    if (!menuFor) return;
    const close = (e: Event) => {
      const t = e.target as HTMLElement;
      if (!t.closest('.sess-menu') && !t.closest('.sess-more')) setMenuFor(null);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setMenuFor(null);
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuFor]);

  return (
    <div className="sidebar-inner">
      <div className="sb-top">
        <a className="btn new-chat" href="/new" target="_blank" rel="noopener" onClick={onNewChat}>
          <IconPlus size={17} />
          新对话
        </a>
      </div>
      <div className="sb-search">
        <IconSearch size={15} />
        <input
          type="search"
          value={q}
          placeholder="搜索对话"
          aria-label="搜索对话"
          onChange={(e) => setQ(e.target.value)}
        />
      </div>
      <nav
        className="sb-list"
        aria-label="对话列表"
        onScroll={(e) => {
          if (!remaining) return;
          const el = e.currentTarget;
          if (el.scrollHeight - el.scrollTop - el.clientHeight < 240) {
            setLimit((n) => Math.min(list.length, n + PAGE_SIZE));
          }
        }}
      >
        {!loaded && !error && (
          <div className="sb-empty">
            <Spinner size={13} /> 正在加载…
          </div>
        )}
        {error && !loaded && (
          <div className="sb-empty">
            {error}
            <button type="button" className="link-btn" onClick={() => void store.fetchSessions()}>
              重试
            </button>
          </div>
        )}
        {loaded && visible && list.length === 0 && <div className="sb-empty">{q ? '没有匹配的对话' : '还没有对话'}</div>}
        {shown.map((s) => {
          const running = !!runs[s.id] || s.running;
          const active = s.id === current;
          const inPane = openSet.has(s.id);
          const eng = s.engine ?? engineOfId(s.id);
          return (
            <div
              key={s.id}
              className={`sess${active ? ' sess-active' : ''}${inPane && !active ? ' sess-open' : ''}${s.archived ? ' sess-archived' : ''}`}
            >
              {editing === s.id ? (
                <RenameInput
                  initial={s.title}
                  onDone={(title) => {
                    setEditing(null);
                    if (title != null) void store.renameSession(s.id, title);
                  }}
                />
              ) : (
                <button
                  type="button"
                  className="sess-main"
                  aria-current={active ? 'page' : undefined}
                  onClick={(e) => onOpen(s.id, { split: wide && (e.metaKey || e.ctrlKey || e.altKey) })}
                >
                  <span className="sess-title">
                    {inPane && wide && <span className={`sess-open-dot pane-dot-${eng}`} title="已在分屏中打开" aria-hidden="true" />}
                    {s.engine === 'dsh' && (
                      <span className="sess-badge" title="电脑上的 DSH（DeepSeek）">
                        DSH
                      </span>
                    )}
                    {s.engine === 'agy' && (
                      <span className="sess-badge sess-badge-agy" title="电脑上的反重力（Gemini），和 VS Code 里的是同一批对话">
                        反重力
                      </span>
                    )}
                    {s.title || '新对话'}
                  </span>
                  <span className="sess-time">
                    {running ? (
                      <span className="sess-running">
                        <Spinner size={11} /> 运行中
                      </span>
                    ) : (
                      relativeTime(s.updatedAt)
                    )}
                    {s.archived && <span className="sess-tag">已归档</span>}
                  </span>
                </button>
              )}
              {editing !== s.id && wide && (
                <button
                  type="button"
                  className="icon-btn sess-split"
                  aria-label="在分屏中打开"
                  title="点击在分屏中打开（按住可拖到任意窗格边缘）"
                  onClick={() => onOpen(s.id, { split: true })}
                  onPointerDown={(e) => {
                    if (e.button !== 0 && e.pointerType === 'mouse') return;
                    onStartDragSession?.({ kind: 'session', sessionId: s.id, title: s.title || '新对话', engine: eng }, e);
                  }}
                >
                  <IconSplitAdd size={15} />
                </button>
              )}
              {editing !== s.id && (
                <button
                  type="button"
                  className="icon-btn sess-more"
                  aria-label="更多操作"
                  aria-expanded={menuFor === s.id}
                  onClick={() => setMenuFor((m) => (m === s.id ? null : s.id))}
                >
                  <IconMore size={17} />
                </button>
              )}
              {menuFor === s.id && (
                <div className="sess-menu" role="menu">
                  {wide && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuFor(null);
                        onOpen(s.id, { split: true });
                      }}
                    >
                      在分屏中打开
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuFor(null);
                      setEditing(s.id);
                    }}
                  >
                    重命名
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={async () => {
                      setMenuFor(null);
                      const ok = await store.archiveSession(s.id, !s.archived);
                      if (ok && !s.archived) onArchived(s.id);
                    }}
                  >
                    {s.archived ? '取消归档' : '归档'}
                  </button>
                </div>
              )}
            </div>
          );
        })}
        {remaining > 0 && (
          <button type="button" className="sb-more" onClick={() => setLimit((n) => Math.min(list.length, n + PAGE_SIZE))}>
            显示更多（还有 {remaining} 条）
          </button>
        )}
      </nav>
      <div className="sb-foot">
        <label className="sb-check">
          <input type="checkbox" checked={showArchived} onChange={(e) => store.setShowArchived(e.target.checked)} />
          显示已归档
        </label>
        {portalUrl && (
          <a className="sb-portal" href={portalUrl.includes('?') ? `${portalUrl}&portal=1` : `${portalUrl}?portal=1`}>
            <IconHome size={16} />
            返回主页
          </a>
        )}
      </div>
    </div>
  );
}

function RenameInput({ initial, onDone }: { initial: string; onDone: (title: string | null) => void }) {
  const [v, setV] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (title: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(title);
  };
  return (
    <input
      ref={ref}
      className="sess-rename"
      value={v}
      maxLength={200}
      aria-label="新名称"
      onChange={(e) => setV(e.target.value)}
      onKeyDown={(e) => {
        const native = e.nativeEvent as KeyboardEvent;
        if (native.isComposing || native.keyCode === 229) return;
        if (e.key === 'Enter') finish(v.trim() ? v : null);
        if (e.key === 'Escape') finish(null);
      }}
      onBlur={() => finish(v.trim() ? v : null)}
    />
  );
}
