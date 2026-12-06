// Message composer: auto-growing textarea, attachments (button / paste / drop),
// model + effort selectors, per-session drafts.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { effortLabel, formatBytes } from '../lib/format';
import { engineOf, findModel, loadSelection, modelsFor, pickEffort, saveSelection, type Selection } from '../lib/selection';
import { store, type Attachment, type Draft } from '../lib/store';
import type { Bootstrap, Engine, Model, SessionSummary } from '../lib/types';
import { IconAttach, IconClose, IconFile, IconSend, Spinner } from './icons';

const isTouch = () =>
  typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia('(hover: none) and (pointer: coarse)').matches;

type Props = {
  sessionKey: string;
  boot: Bootstrap;
  session?: SessionSummary;
  draft: Draft | undefined;
  connected: boolean;
  running: boolean;
  /** The conversation's engine; undefined for a new chat (the chosen model decides). */
  engine?: Engine;
  /** A new chat tells the page which engine its model belongs to (DSH pages are blue, Antigravity violet). */
  onEngine?: (engine: Engine) => void;
  /** DSH: prompts already waiting in DSH's queue; they run before a new message. */
  queued?: number;
};

export function Composer({ sessionKey, boot, session, draft, connected, running, engine, onEngine, queued = 0 }: Props) {
  const d = draft ?? store.getDraft(sessionKey);
  const [text, setText] = useState(() => store.getDraftText(sessionKey));
  const [sel, setSel] = useState<Selection>(() => loadSelection(boot, sessionKey, session, engine));
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const rev = d.rev;

  // The store put text back (retryText / 编辑): take it.
  const lastRev = useRef(rev);
  useEffect(() => {
    if (rev !== lastRev.current) {
      lastRev.current = rev;
      const next = store.getDraftText(sessionKey);
      setText(next);
      if (next && !isTouch()) taRef.current?.focus();
    }
  }, [rev, sessionKey]);

  // Server-side "last used" model shows up after the list loads.
  const sessionModel = session?.model;
  useEffect(() => {
    setSel(loadSelection(boot, sessionKey, session, engine));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boot, sessionKey, sessionModel, engine]);
  const chosenEngine = engine ?? engineOf(sel.model);
  useEffect(() => {
    if (!engine) onEngine?.(chosenEngine);
  }, [engine, chosenEngine, onEngine]);

  const autosize = useCallback(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    const max = Math.max(120, Math.floor(window.innerHeight * 0.4));
    ta.style.height = `${Math.min(ta.scrollHeight, max)}px`;
    ta.style.overflowY = ta.scrollHeight > max ? 'auto' : 'hidden';
  }, []);
  useLayoutEffect(autosize, [text, autosize]);
  // Folding / unfolding rewraps the text and the keyboard changes the height:
  // re-measure, otherwise a draft can end up clipped with no scrollbar.
  useEffect(() => {
    const vv = window.visualViewport;
    window.addEventListener('resize', autosize);
    vv?.addEventListener('resize', autosize);
    return () => {
      window.removeEventListener('resize', autosize);
      vv?.removeEventListener('resize', autosize);
    };
  }, [autosize]);

  const onChange = (v: string) => {
    setText(v);
    // Persist before a fast route change, new-tab click, or mobile page suspension.
    store.saveDraftText(sessionKey, v);
  };

  const model = findModel(boot, sel.model);
  const efforts = model?.efforts ?? [];
  const atts = d.attachments;
  const busy = atts.some((a) => a.status === 'processing' || a.status === 'uploading');
  const ready = atts.filter((a) => a.status === 'done' && a.upload);
  const canSend = (text.trim().length > 0 || ready.length > 0) && !busy;

  const submit = () => {
    if (!canSend) return;
    if (chosenEngine === 'dsh' && queued > 0 && !running &&
        !window.confirm(`DSH 里还有 ${queued} 条排队的消息，发出去以后会先逐条执行它们。\n\n照样发送？（不想执行的话，先点上面的「清空」）`)) return;
    store.send(sessionKey, text.trim(), ready, sel.model, sel.effort);
    store.clearDraft(sessionKey);
    setText('');
    if (!isTouch()) taRef.current?.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter') return;
    const native = e.nativeEvent as KeyboardEvent;
    if (composing.current || native.isComposing || native.keyCode === 229) return;
    if (e.shiftKey || e.altKey || isTouch()) return;
    e.preventDefault();
    submit();
  };

  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files: File[] = [];
    for (const item of Array.from(e.clipboardData?.items ?? [])) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length) {
      e.preventDefault();
      store.addFiles(sessionKey, files);
    }
  };

  const pickFiles = (list: FileList | null) => {
    if (list && list.length) store.addFiles(sessionKey, Array.from(list));
    if (fileRef.current) fileRef.current.value = '';
  };

  const changeModel = (value: string) => {
    const m = findModel(boot, value);
    const next = { model: value, effort: pickEffort(m, sel.effort, boot) };
    setSel(next);
    saveSelection(sessionKey, next);
  };
  const changeEffort = (value: string) => {
    const next = { ...sel, effort: value };
    setSel(next);
    saveSelection(sessionKey, next);
  };

  const steer = !!boot.features?.steer;
  const who = chosenEngine === 'dsh' ? 'DSH' : chosenEngine === 'agy' ? '反重力' : 'Claude';
  const placeholder = useMemo(
    () => (running ? (steer ? `接着说，${who} 下一步就会看到…` : `补充说明，会排队发给 ${who}…`) : `给 ${who} 发消息`),
    [running, steer, who],
  );
  const offered = modelsFor(boot, engine);
  const groups = useMemo(() => {
    if (engine) return null;
    const claude = offered.filter((m) => engineOf(m) === 'claude');
    const dsh = offered.filter((m) => engineOf(m) === 'dsh');
    const agy = offered.filter((m) => engineOf(m) === 'agy');
    if (!dsh.length && !agy.length) return null;
    return [
      { label: 'Claude', models: claude },
      ...(dsh.length ? [{ label: 'DSH · 电脑上的 DeepSeek', models: dsh }] : []),
      ...(agy.length ? [{ label: '反重力 · 电脑上的 Gemini', models: agy }] : []),
    ];
  }, [engine, offered]);
  const option = (m: Model) => (
    <option key={m.value} value={m.value} title={m.description}>
      {m.displayName}
    </option>
  );

  return (
    <div className="composer">
      {atts.length > 0 && (
        <div className="att-row">
          {atts.map((a) => (
            <AttachmentChip key={a.localId} a={a} onRemove={() => store.removeAttachment(sessionKey, a.localId)} />
          ))}
        </div>
      )}
      <textarea
        ref={taRef}
        className="composer-input"
        rows={1}
        value={text}
        placeholder={placeholder}
        aria-label="消息"
        enterKeyHint={isTouch() ? 'enter' : 'send'}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={() => {
          composing.current = false;
        }}
      />
      <div className="composer-bar">
        <button
          type="button"
          className="icon-btn"
          aria-label="添加附件"
          title="添加图片或文件"
          onClick={() => fileRef.current?.click()}
        >
          <IconAttach size={19} />
        </button>
        <input ref={fileRef} type="file" multiple hidden onChange={(e) => pickFiles(e.target.files)} />
        <label className="select">
          <span className="sr-only">模型</span>
          <select value={sel.model} onChange={(e) => changeModel(e.target.value)} aria-label="模型">
            {groups
              ? groups.map((g) => (
                  <optgroup key={g.label} label={g.label}>
                    {g.models.map(option)}
                  </optgroup>
                ))
              : offered.map(option)}
          </select>
        </label>
        {efforts.length > 0 && (
          <label className="select">
            <span className="sr-only">思考强度</span>
            <select value={sel.effort ?? ''} onChange={(e) => changeEffort(e.target.value)} aria-label="思考强度">
              {efforts.map((e) => (
                <option key={e} value={e}>
                  {effortLabel(e)}
                </option>
              ))}
            </select>
          </label>
        )}
        <span className="composer-spacer" />
        {!connected && <span className="composer-hint">连接恢复后自动发送</span>}
        <button
          type="button"
          className="send-btn"
          aria-label="发送"
          title={busy ? '等待上传完成' : '发送'}
          disabled={!canSend}
          onClick={submit}
        >
          {busy ? <Spinner size={16} /> : <IconSend size={18} />}
        </button>
      </div>
    </div>
  );
}

function AttachmentChip({ a, onRemove }: { a: Attachment; onRemove: () => void }) {
  return (
    <div className={`att att-${a.status}`} title={a.error || a.name}>
      {a.thumbUrl ? (
        <img className="att-thumb" src={a.thumbUrl} alt="" />
      ) : (
        <span className="att-icon">
          <IconFile size={18} />
        </span>
      )}
      <span className="att-meta">
        <span className="att-name">{a.name}</span>
        <span className="att-sub">
          {a.status === 'processing' && '处理中…'}
          {a.status === 'uploading' && `上传中 ${Math.round(a.progress * 100)}%`}
          {a.status === 'done' && formatBytes(a.size)}
          {a.status === 'error' && <span className="att-err">{a.error || '上传失败'}</span>}
        </span>
      </span>
      {a.status === 'uploading' && (
        <span className="att-progress" style={{ width: `${Math.round(a.progress * 100)}%` }} />
      )}
      <button type="button" className="att-remove" aria-label={`移除 ${a.name}`} onClick={onRemove}>
        <IconClose size={13} />
      </button>
    </div>
  );
}
