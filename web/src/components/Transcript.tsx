// Scrollable transcript: opens at the bottom, loads older pages at the top
// (keeping the scroll position), sticks to the bottom only when the user is
// already there, and caps how many groups are in the DOM.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { fileContentUrl } from '../lib/api';
import { copyText } from '../lib/markdown';
import { store, type OutcomeInfo, type PendingSend, type RunInfo, type View } from '../lib/store';
import { buildDisplay } from '../lib/transcript';
import { IMAGE_EXT, previewFile } from './FileDrawer';
import { IconDown, Spinner } from './icons';
import { openLightbox } from './Lightbox';
import { MARKDOWN_EXT, openReader } from './MdReader';
import { AssistantTurn, NoticeRow, PendingBubble, StreamingTurn, UserBubble } from './Message';

const INITIAL_RENDER = 160;
const RENDER_STEP = 120;
const STICK_PX = 80;
const HUGE_HISTORY = 1500;

type Props = {
  sessionId: string | null;
  view: View | undefined;
  pending: PendingSend[];
  run: RunInfo | undefined;
  outcome: OutcomeInfo | undefined;
  empty: ReactNode;
  onContinue: () => void;
  onResend: () => void;
};

export function Transcript({ sessionId, view, pending, run, outcome, empty, onContinue, onResend }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const prevFirstKey = useRef<string | null>(null);
  const prevHeight = useRef(0);
  const [atBottom, setAtBottom] = useState(true);
  const items = view?.t.items;
  const display = useMemo(() => buildDisplay(items ?? []), [items]);
  const before = view?.t.before ?? null;
  const loaded = !!view?.t.loaded;
  const loadingOlder = !!view?.loadingOlder;
  const resetToken = view?.resetToken ?? 0;

  // Number of display groups kept out of the DOM at the top. Set when a page
  // is (re)loaded; appended items never push groups out (no scroll jumps);
  // older pages are only fetched once everything above is revealed.
  const [cap, setCap] = useState<number | null>(null);
  const lastReset = useRef(-1);
  if (lastReset.current !== resetToken) {
    // Opening / a wholesale reset → bottom, and re-derive the cap.
    lastReset.current = resetToken;
    stickRef.current = true;
    if (cap !== null) setCap(null);
  }
  if (cap === null && loaded) setCap(Math.max(0, display.length - INITIAL_RENDER));
  const start = Math.min(cap ?? Math.max(0, display.length - INITIAL_RENDER), display.length);
  const shown = start > 0 ? display.slice(start) : display;
  const hidden = start;
  const reveal = () => setCap((c) => Math.max(0, (c ?? 0) - RENDER_STEP));

  // Our own new message → follow it.
  const pendingCount = pending.length;
  const lastPending = useRef(pendingCount);
  if (pendingCount > lastPending.current) stickRef.current = true;
  lastPending.current = pendingCount;

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const firstKey = shown[0]?.key ?? null;
    if (stickRef.current) {
      el.scrollTop = el.scrollHeight;
    } else if (prevFirstKey.current && firstKey && firstKey !== prevFirstKey.current) {
      // Content was added above: keep what the user is reading in place.
      el.scrollTop += el.scrollHeight - prevHeight.current;
    }
    prevFirstKey.current = firstKey;
    prevHeight.current = el.scrollHeight;
  });

  // What the reader is looking at: the first block crossing the top edge and
  // how far its top sits above / below that edge. Used to keep the same text
  // in view when a fold / unfold / rotation rewraps everything.
  const anchorRef = useRef<{ node: Element; offset: number } | null>(null);
  const widthRef = useRef(-1);
  const recordAnchor = useCallback(() => {
    const el = scrollRef.current;
    const inner = innerRef.current;
    if (!el || !inner) return;
    // Top-level block crossing the top edge (binary search: groups are in order)…
    const kids = inner.children as HTMLCollectionOf<HTMLElement>;
    const top = el.scrollTop;
    let lo = 0;
    let hi = kids.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const k = kids[mid];
      if (k.offsetTop + k.offsetHeight > top) {
        found = mid;
        hi = mid - 1;
      } else lo = mid + 1;
    }
    if (found < 0) {
      anchorRef.current = null;
      return;
    }
    // …then down to the paragraph / tool row / table there (one assistant turn
    // can be several screens tall, so the turn alone is too coarse).
    const edge = el.getBoundingClientRect().top;
    let node: Element = kids[found];
    for (let depth = 0; depth < 4; depth++) {
      let next: Element | null = null;
      for (const c of Array.from(node.children)) {
        if (c.getBoundingClientRect().bottom > edge) {
          next = c;
          break;
        }
      }
      if (!next) break;
      node = next;
    }
    anchorRef.current = { node, offset: node.getBoundingClientRect().top - edge };
  }, []);

  // Images loading, tool rows expanding, the composer growing, the keyboard
  // opening: stay pinned if pinned. A width change (fold / unfold) rewraps the
  // text: if the reader was scrolled up, put the same block back where it was.
  useEffect(() => {
    const el = scrollRef.current;
    const inner = innerRef.current;
    if (!el || !inner || typeof ResizeObserver === 'undefined') return;
    widthRef.current = el.clientWidth;
    const ro = new ResizeObserver(() => {
      const width = el.clientWidth;
      const rewrapped = width !== widthRef.current;
      widthRef.current = width;
      if (stickRef.current) el.scrollTop = el.scrollHeight;
      else if (rewrapped && anchorRef.current?.node.isConnected) {
        const { node, offset } = anchorRef.current;
        el.scrollTop += node.getBoundingClientRect().top - el.getBoundingClientRect().top - offset;
      }
      prevHeight.current = el.scrollHeight;
    });
    ro.observe(inner);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const maybeLoadMore = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !sessionId) return;
    if (el.scrollTop > 400) return;
    if (hidden > 0) {
      reveal();
      return;
    }
    if (loaded && before != null && !loadingOlder) void store.loadOlder(sessionId);
  }, [sessionId, hidden, loaded, before, loadingOlder]);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Mid-resize the browser may clamp scrollTop; the resize handler above
    // restores the position, so do not take this as the reader moving.
    if (widthRef.current >= 0 && el.clientWidth !== widthRef.current) return;
    recordAnchor();
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const bottom = dist < STICK_PX;
    stickRef.current = bottom;
    setAtBottom((prev) => (prev === bottom ? prev : bottom));
    maybeLoadMore();
  }, [maybeLoadMore, recordAnchor]);

  // A short first page that does not fill the screen: fetch more right away.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !loaded) return;
    if (el.scrollHeight <= el.clientHeight + 40) maybeLoadMore();
  }, [loaded, display.length, maybeLoadMore]);

  const jumpToBottom = () => {
    stickRef.current = true;
    setAtBottom(true);
    if (sessionId && (items?.length ?? 0) > HUGE_HISTORY && !run) store.resetToNewest(sessionId);
    else setCap(Math.max(0, display.length - INITIAL_RENDER));
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  // Mac file links/images and copy buttons inside rendered markdown.
  const onClick = async (e: React.MouseEvent) => {
    const fileEl = (e.target as HTMLElement).closest('[data-file-path]') as HTMLElement | null;
    if (fileEl) {
      e.preventDefault();
      const file = fileEl.getAttribute('data-file-path') || '';
      const name = file.split('/').pop() || file;
      if (IMAGE_EXT.test(name)) openLightbox(fileContentUrl(file), name);
      else if (MARKDOWN_EXT.test(name)) openReader(file);
      else previewFile(file);
      return;
    }
    const btn = (e.target as HTMLElement).closest('button[data-copy]') as HTMLButtonElement | null;
    if (!btn) return;
    const code = btn.closest('.code-block')?.querySelector('pre');
    if (!code) return;
    const ok = await copyText(code.textContent || '');
    btn.textContent = ok ? '已复制' : '复制失败';
    setTimeout(() => {
      btn.textContent = '复制';
    }, 1500);
  };

  // Which assistant group is the live one (gets the stream + running spinners).
  let lastAssistantIdx = -1;
  if (shown.length && shown[shown.length - 1].kind === 'assistant') lastAssistantIdx = shown.length - 1;
  const streamText = run?.stream?.text?.trim() ? run.stream.text : undefined;
  const hasContent = display.length > 0 || pending.length > 0 || !!run || !!outcome;

  return (
    <div className="transcript-wrap">
      <div className="transcript" ref={scrollRef} onScroll={onScroll} onClick={onClick}>
        <div className="transcript-inner" ref={innerRef}>
          {sessionId && loaded && (
            <div className="history-top">
              {loadingOlder ? (
                <span className="muted">
                  <Spinner size={12} /> 正在加载更早的消息…
                </span>
              ) : hidden > 0 || before != null ? (
                <button type="button" className="link-btn" onClick={() => (hidden > 0 ? reveal() : void store.loadOlder(sessionId))}>
                  加载更早的消息
                </button>
              ) : display.length > 0 ? (
                <span className="muted">对话开始</span>
              ) : null}
            </div>
          )}
          {sessionId && !loaded && !view?.error && (
            <div className="history-loading">
              <Spinner size={16} /> 正在加载对话…
            </div>
          )}
          {view?.error && !loaded && (
            <div className="history-error">
              <span>{view.error}</span>
              <button type="button" className="btn btn-small" onClick={() => sessionId && void store.refetchNewest(sessionId)}>
                重新加载
              </button>
            </div>
          )}
          {!hasContent && (!sessionId || loaded) ? empty : null}
          {shown.map((d, i) => {
            if (d.kind === 'user') return <UserBubble key={d.key} item={d.item} />;
            if (d.kind === 'notice') return <NoticeRow key={d.key} text={d.text} />;
            const live = i === lastAssistantIdx;
            return <AssistantTurn key={d.key} group={d} running={live && !!run} stream={live ? streamText : undefined} />;
          })}
          {streamText && lastAssistantIdx < 0 && <StreamingTurn text={streamText} />}
          {pending.map((p) => (
            <PendingBubble
              key={p.clientSendId}
              p={p}
              onRetry={() => store.retry(p.clientSendId)}
              onEdit={() => store.editPending(p.clientSendId)}
              onDiscard={() => store.discardPending(p.clientSendId)}
            />
          ))}
          {outcome && !run && (
            <div className="outcome" role="status">
              <span>{outcome.text}</span>
              {outcome.retryText != null ? (
                <button type="button" className="btn btn-small btn-primary" onClick={onResend}>
                  重新发送
                </button>
              ) : (
                <button type="button" className="btn btn-small btn-primary" onClick={onContinue}>
                  继续
                </button>
              )}
            </div>
          )}
          <div className="transcript-end" />
        </div>
      </div>
      {!atBottom && hasContent && (
        <button type="button" className="jump-bottom" onClick={jumpToBottom}>
          <IconDown size={15} />
          回到底部
        </button>
      )}
    </div>
  );
}
