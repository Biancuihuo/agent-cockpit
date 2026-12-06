// A single independent conversation pane inside the tiling workspace.
// Renders its own VS Code-style tab header (when multi-pane or multi-tab),
// per-pane engine theme (Claude / Antigravity / DSH), transcript, and composer.

import { useMemo, useRef, useState } from 'react';
import { getActiveTab, type DropZone, type LeafNode, type PaneTab } from '../lib/layout';
import { engineOfId, loadSelection } from '../lib/selection';
import { store, type AppState } from '../lib/store';
import type { Bootstrap, Engine } from '../lib/types';
import { Composer } from './Composer';
import { IconClose, IconMaximize, IconPlus, IconRestore, Spinner } from './icons';
import { Transcript } from './Transcript';
import { HostBar, QueueBar, WorkingBar } from './WorkingBar';

export type DragSource =
  | { kind: 'tab'; paneId: string; tabId: string; title: string; engine: Engine }
  | { kind: 'session'; sessionId: string; title: string; engine: Engine };

type Props = {
  leaf: LeafNode;
  state: AppState;
  boot: Bootstrap;
  isActive: boolean;
  showHeader: boolean;
  isMaximized: boolean;
  canSplitClose: boolean;
  dropZone: DropZone | null;
  onActivate: (paneId: string) => void;
  onSelectTab: (paneId: string, tabId: string) => void;
  onCloseTab: (paneId: string, tabId: string) => void;
  onNewTab: (paneId: string) => void;
  onToggleMaximize: (paneId: string) => void;
  onClosePane: (paneId: string) => void;
  onStartDrag: (source: DragSource, e: React.PointerEvent) => void;
  /** Notify App when the active pane's new-chat model changes engine (for global topbar status pill). */
  onNewEngineChange?: (engine: Engine) => void;
};

const DROP_LABELS: Record<DropZone, string> = {
  left: '分到左侧',
  right: '分到右侧',
  top: '分到上方',
  bottom: '分到下方',
  center: '合并为标签',
};

export function ChatPane({
  leaf,
  state: s,
  boot,
  isActive,
  showHeader,
  isMaximized,
  canSplitClose,
  dropZone,
  onActivate,
  onSelectTab,
  onCloseTab,
  onNewTab,
  onToggleMaximize,
  onClosePane,
  onStartDrag,
  onNewEngineChange,
}: Props) {
  const activeTab = getActiveTab(leaf);
  const sid = activeTab.sessionId;
  const key = sid ?? activeTab.draftKey;
  const session = sid ? s.sessions.find((x) => x.id === sid) : undefined;
  const [newEngine, setNewEngine] = useState<Engine>('claude');
  const engine: Engine = sid ? (session?.engine ?? engineOfId(sid)) : newEngine;
  const sessionEngine: Engine | undefined = sid ? engine : undefined;

  const view = sid ? s.views[sid] : undefined;
  const run = sid ? s.runs[sid] : undefined;
  const outcome = sid ? s.outcomes[sid] : undefined;
  const hostAny = sid ? s.hosts[sid] : undefined;
  const host = sid && !run ? hostAny : undefined;
  const pending = useMemo(
    () => s.pending.filter((p) => (sid ? p.sessionId === sid || p.sessionKey === sid : p.sessionKey === key && !p.sessionId)),
    [s.pending, sid, key],
  );
  const connected = s.conn === 'open';

  const sendQuick = (text: string, attachments = outcome?.retryAttachments ?? []) => {
    if (!sid) return;
    const sel = loadSelection(boot, sid, session, engine);
    store.send(sid, text, attachments, sel.model, sel.effort);
  };

  const [draggingFiles, setDraggingFiles] = useState(false);
  const dragDepth = useRef(0);
  const onDropFiles = (e: React.DragEvent) => {
    e.preventDefault();
    dragDepth.current = 0;
    setDraggingFiles(false);
    const list = Array.from(e.dataTransfer?.files ?? []);
    if (list.length) store.addFiles(key, list);
  };

  const tabMeta = (t: PaneTab) => {
    const sess = t.sessionId ? s.sessions.find((x) => x.id === t.sessionId) : undefined;
    const eng: Engine = t.sessionId ? (sess?.engine ?? engineOfId(t.sessionId)) : t.id === activeTab.id ? newEngine : 'claude';
    const title = t.sessionId ? sess?.title || (s.sessionsLoaded ? '新对话' : '加载中…') : '新对话';
    const busy = !!(t.sessionId && (s.runs[t.sessionId] || s.hosts[t.sessionId]?.busy));
    return { eng, title, busy };
  };

  const engineClass = engine === 'dsh' ? 'engine-dsh' : engine === 'agy' ? 'engine-agy' : 'engine-claude';

  return (
    <section
      className={`ws-pane ${engineClass}${isActive ? ' ws-pane-active' : ''}${showHeader ? ' ws-pane-framed' : ''}`}
      data-pane-id={leaf.id}
      onPointerDownCapture={() => {
        if (!isActive) onActivate(leaf.id);
      }}
      onDragEnter={(e) => {
        if (!e.dataTransfer?.types?.includes('Files')) return;
        dragDepth.current++;
        setDraggingFiles(true);
      }}
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
      }}
      onDragLeave={() => {
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDraggingFiles(false);
      }}
      onDrop={onDropFiles}
    >
      {showHeader && (
        <div
          className="pane-header"
          onDoubleClick={(e) => {
            if ((e.target as HTMLElement).closest('button')) return;
            onToggleMaximize(leaf.id);
          }}
        >
          <div className="pane-tabs" role="tablist" aria-label="窗格标签">
            {leaf.tabs.map((t) => {
              const { eng, title, busy } = tabMeta(t);
              const selected = t.id === activeTab.id;
              return (
                <div
                  key={t.id}
                  role="tab"
                  aria-selected={selected}
                  className={`pane-tab${selected ? ' pane-tab-active' : ''}`}
                  title={`${title}（按住拖动可自由分屏或合并）`}
                  onClick={() => onSelectTab(leaf.id, t.id)}
                  onPointerDown={(e) => {
                    if (e.button !== 0 && e.pointerType === 'mouse') return;
                    if ((e.target as HTMLElement).closest('.pane-tab-close')) return;
                    onStartDrag({ kind: 'tab', paneId: leaf.id, tabId: t.id, title, engine: eng }, e);
                  }}
                >
                  <span className={`pane-dot pane-dot-${eng}`} aria-hidden="true" />
                  <span className="pane-tab-title">{title}</span>
                  {busy && <Spinner size={10} />}
                  {(leaf.tabs.length > 1 || canSplitClose) && (
                    <button
                      type="button"
                      className="pane-tab-close"
                      aria-label={`关闭 ${title}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onCloseTab(leaf.id, t.id);
                      }}
                    >
                      <IconClose size={12} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          <div className="pane-actions">
            <button
              type="button"
              className="pane-act"
              aria-label="在此窗格新建标签"
              title="新建标签"
              onClick={() => onNewTab(leaf.id)}
            >
              <IconPlus size={14} />
            </button>
            {canSplitClose && (
              <button
                type="button"
                className="pane-act"
                aria-label={isMaximized ? '还原分屏' : '最大化此窗格'}
                title={isMaximized ? '还原分屏' : '最大化窗格'}
                onClick={() => onToggleMaximize(leaf.id)}
              >
                {isMaximized ? <IconRestore size={14} /> : <IconMaximize size={14} />}
              </button>
            )}
            {canSplitClose && (
              <button
                type="button"
                className="pane-act pane-act-close"
                aria-label="关闭此窗格"
                title="关闭窗格"
                onClick={() => onClosePane(leaf.id)}
              >
                <IconClose size={14} />
              </button>
            )}
          </div>
        </div>
      )}

      <Transcript
        key={key}
        sessionId={sid}
        view={view}
        pending={pending}
        run={run}
        outcome={outcome}
        onContinue={() => sendQuick('继续', [])}
        onResend={() => {
          if (!outcome?.retryText) return;
          const text = outcome.retryText;
          if (store.getDraftText(key).trim() === text.trim()) store.resetComposer(key);
          sendQuick(text);
        }}
        empty={
          <div className="empty">
            <div className="empty-title">
              {!sid ? '有什么可以帮你？' : view?.missing ? '找不到这个对话' : '这个对话还没有消息'}
            </div>
            <div className="empty-sub">
              {engine === 'dsh'
                ? 'DSH（DeepSeek）会在你的 Mac 上读写文件、运行命令。'
                : engine === 'agy'
                  ? '反重力（Gemini）会在你的 Mac 上读写文件、运行命令，和 VS Code 里的反重力是同一批对话。'
                  : 'Claude 会在你的 Mac 上读写文件、运行命令。'}
            </div>
          </div>
        }
      />

      <div className="bottom">
        <div className="bottom-inner">
          {sid && hostAny && <QueueBar sessionId={sid} host={hostAny} />}
          {run && <WorkingBar run={run} engine={engine} canStop={connected} onStop={() => sid && store.stop(sid)} />}
          {host && <HostBar host={host} />}
          <Composer
            key={key}
            sessionKey={key}
            boot={boot}
            session={session}
            draft={s.drafts[key]}
            connected={connected}
            running={!!run}
            engine={sessionEngine}
            onEngine={(e) => {
              setNewEngine(e);
              if (isActive) onNewEngineChange?.(e);
            }}
            queued={hostAny?.engine === 'dsh' ? hostAny.queued : 0}
          />
        </div>
      </div>

      {draggingFiles && <div className="drop-overlay">松开即可添加附件</div>}

      {dropZone && (
        <div className={`ws-drop-preview ws-drop-${dropZone}`} aria-hidden="true">
          <span className="ws-drop-label">{DROP_LABELS[dropZone]}</span>
        </div>
      )}
    </section>
  );
}
