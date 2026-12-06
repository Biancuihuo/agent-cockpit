// Rendering of transcript items: user bubbles, assistant turns (markdown,
// thinking, tool rows), notices and optimistic (pending) bubbles.

import { memo, useMemo, useState, type ReactNode } from 'react';
import { imageUrl } from '../lib/api';
import { renderMarkdown } from '../lib/markdown';
import type { Attachment, PendingSend } from '../lib/store';
import { toolKeyArg, toolLabel, truncateMiddle, type ToolIcon } from '../lib/tools';
import { sameArray, type AssistantDisplay, type TItem } from '../lib/transcript';
import type { ImageBlock, ToolResultBlock, ToolResultContent, ToolUseBlock } from '../lib/types';
import {
  IconBrain,
  IconCheck,
  IconChevron,
  IconEdit,
  IconFile,
  IconFolder,
  IconGlobe,
  IconImage,
  IconInfo,
  IconSearch,
  IconTask,
  IconTerminal,
  IconTool,
  IconTrash,
  IconX,
  Spinner,
} from './icons';
import { openLightbox } from './Lightbox';

// ------------------------------------------------------------------ pieces

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  return <div className="md" dangerouslySetInnerHTML={{ __html: html }} />;
});

export function ImageThumb({ imageRef: imgRef, alt = '图片', src }: { imageRef?: string | null; alt?: string; src?: string }) {
  const url = src ?? (imgRef ? imageUrl(imgRef) : null);
  const [failed, setFailed] = useState(false);
  if (!url || failed) return <span className="thumb thumb-missing">图片</span>;
  return (
    <button type="button" className="thumb" onClick={() => openLightbox(url, alt)} aria-label="查看大图">
      <img src={url} alt={alt} loading="lazy" decoding="async" onError={() => setFailed(true)} />
    </button>
  );
}

function blockImage(b: ImageBlock, key: string) {
  return <ImageThumb key={key} imageRef={b.ref} />;
}

const TOOL_ICONS: Record<ToolIcon, (p: { size?: number }) => ReactNode> = {
  file: IconFile,
  terminal: IconTerminal,
  folder: IconFolder,
  image: IconImage,
  edit: IconEdit,
  info: IconInfo,
  trash: IconTrash,
  search: IconSearch,
  web: IconGlobe,
  task: IconTask,
  tool: IconTool,
};

const OUTPUT_PREVIEW = 4000;

function ToolOutput({ content }: { content: ToolResultContent[] }) {
  const [all, setAll] = useState(false);
  const texts = content.filter((c): c is Extract<ToolResultContent, { type: 'text' }> => c.type === 'text');
  const images = content.filter((c): c is Extract<ToolResultContent, { type: 'image' }> => c.type === 'image');
  const full = texts.map((t) => t.text).join('\n');
  const truncated = texts.some((t) => t.truncated);
  const long = full.length > OUTPUT_PREVIEW;
  const shown = long && !all ? `${full.slice(0, OUTPUT_PREVIEW)}…` : full;
  return (
    <>
      {full ? <pre className="mono tool-pre">{shown}</pre> : !images.length ? <div className="tool-empty">（没有输出）</div> : null}
      {long && (
        <button type="button" className="link-btn" onClick={() => setAll((v) => !v)}>
          {all ? '收起' : `展开全部（共 ${full.length.toLocaleString()} 字）`}
        </button>
      )}
      {truncated && <div className="tool-note">输出过长，服务器只保留了前面一部分。</div>}
      {images.length > 0 && (
        <div className="thumbs">
          {images.map((im, i) => (
            <ImageThumb key={i} imageRef={im.ref} />
          ))}
        </div>
      )}
    </>
  );
}

function ToolRow({ block, result, running }: { block: ToolUseBlock; result?: ToolResultBlock; running: boolean }) {
  const [open, setOpen] = useState(false);
  const { label, icon } = toolLabel(block.name);
  const Icon = TOOL_ICONS[icon];
  const arg = toolKeyArg(block.name, block.input);
  const status = result ? (result.isError ? 'error' : 'ok') : running ? 'running' : 'none';
  const inputJson = useMemo(() => {
    if (!open) return '';
    try {
      return typeof block.input === 'string' ? block.input : JSON.stringify(block.input, null, 2);
    } catch {
      return String(block.input);
    }
  }, [open, block.input]);
  return (
    <div className={`tool tool-${status}${open ? ' tool-open' : ''}`}>
      <button type="button" className="tool-head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="tool-icon">
          <Icon size={16} />
        </span>
        <span className="tool-label">{label}</span>
        {arg && (
          <span className="tool-arg" title={arg}>
            {truncateMiddle(arg, 120)}
          </span>
        )}
        <span className="tool-status">
          {status === 'running' && (
            <>
              <Spinner size={12} />
              <span>运行中</span>
            </>
          )}
          {status === 'ok' && <IconCheck size={15} />}
          {status === 'error' && (
            <>
              <IconX size={15} />
              <span>出错</span>
            </>
          )}
        </span>
        <span className="tool-chevron">
          <IconChevron size={14} />
        </span>
      </button>
      {open && (
        <div className="tool-body">
          <div className="tool-sec">参数</div>
          <pre className="mono tool-pre">{inputJson}</pre>
          {block.inputTruncated && <div className="tool-note">参数过长，只显示了前面一部分。</div>}
          <div className="tool-sec">{result?.isError ? '错误信息' : '结果'}</div>
          {result ? (
            <ToolOutput content={result.content} />
          ) : (
            <div className="tool-empty">{running ? '还在运行…' : '没有结果（可能被中断）'}</div>
          )}
        </div>
      )}
    </div>
  );
}

function ThinkingRow({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`thinking${open ? ' thinking-open' : ''}`}>
      <button type="button" className="thinking-head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <IconBrain size={15} />
        <span>思考过程</span>
        <span className="tool-chevron">
          <IconChevron size={13} />
        </span>
      </button>
      {open && <div className="thinking-body">{text.trim() ? text : '（思考内容不可见）'}</div>}
    </div>
  );
}

// ------------------------------------------------------------------ turns

type AssistantProps = { group: AssistantDisplay; running: boolean; stream?: string };

function AssistantTurnImpl({ group, running, stream }: AssistantProps) {
  const parts: ReactNode[] = [];
  let toolIdx = 0;
  for (const m of group.messages) {
    m.blocks.forEach((b, i) => {
      const key = `${m.id}:${i}`;
      switch (b.type) {
        case 'text':
          if (b.text.trim()) parts.push(<Markdown key={key} text={b.text} />);
          break;
        case 'thinking':
          parts.push(<ThinkingRow key={key} text={b.text} />);
          break;
        case 'tool_use':
          parts.push(<ToolRow key={key} block={b} result={group.results[toolIdx++]} running={running} />);
          break;
        case 'image':
          parts.push(
            <div key={key} className="thumbs">
              {blockImage(b, key)}
            </div>,
          );
          break;
        default:
          break;
      }
    });
  }
  if (stream) parts.push(<Markdown key="__stream" text={stream} />);
  if (!parts.length) return null;
  return <div className="turn turn-assistant">{parts}</div>;
}

export const AssistantTurn = memo(
  AssistantTurnImpl,
  (a, b) =>
    a.running === b.running &&
    a.stream === b.stream &&
    a.group.key === b.group.key &&
    sameArray(a.group.messages, b.group.messages) &&
    sameArray(a.group.results, b.group.results),
);

export function StreamingTurn({ text }: { text: string }) {
  return (
    <div className="turn turn-assistant">
      <Markdown text={text} />
    </div>
  );
}

const LONG_USER = 1500;

function UserText({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  const long = text.length > LONG_USER;
  return (
    <>
      <div className="bubble-text">{long && !all ? `${text.slice(0, LONG_USER)}…` : text}</div>
      {long && (
        <button type="button" className="link-btn bubble-more" onClick={() => setAll((v) => !v)}>
          {all ? '收起' : '展开全部'}
        </button>
      )}
    </>
  );
}

function Chips({ items }: { items: { name: string; kind: string }[] }) {
  if (!items.length) return null;
  return (
    <div className="bubble-chips">
      {items.map((u, i) => (
        <span key={i} className="chip chip-static">
          {u.kind === 'image' ? <IconImage size={14} /> : <IconFile size={14} />}
          <span className="chip-name">{u.name}</span>
        </span>
      ))}
    </div>
  );
}

export const UserBubble = memo(
  function UserBubble({ item }: { item: TItem }) {
    const m = item.msg;
    const text = m.blocks
      .filter((b) => b.type === 'text')
      .map((b) => (b as { text: string }).text)
      .join('\n')
      .trim();
    const images = m.blocks.filter((b): b is ImageBlock => b.type === 'image');
    const localImgs = (item.local ?? []).filter((l) => l.kind === 'image' && l.thumbUrl);
    const localFiles = (item.local ?? []).filter((l) => !(l.kind === 'image' && l.thumbUrl));
    const chips = item.local ? localFiles : (item.uploads ?? []);
    return (
      <div className="turn turn-user">
        <div className="bubble-wrap">
          {(images.length > 0 || localImgs.length > 0) && (
            <div className="thumbs thumbs-right">
              {images.map((b, i) => (
                <ImageThumb key={`r${i}`} imageRef={b.ref} />
              ))}
              {localImgs.map((l, i) => (
                <ImageThumb key={`l${i}`} src={l.thumbUrl} alt={l.name} />
              ))}
            </div>
          )}
          <Chips items={chips} />
          {text && (
            <div className="bubble">
              <UserText text={text} />
            </div>
          )}
          {item.queued && <span className="bubble-queued">已发出，下一步就会看到</span>}
        </div>
      </div>
    );
  },
  (a, b) =>
    a.item.msg === b.item.msg && a.item.local === b.item.local && a.item.uploads === b.item.uploads && a.item.queued === b.item.queued,
);

export function NoticeRow({ text }: { text: string }) {
  return <div className="notice">{text}</div>;
}

function attachmentChips(atts: Attachment[]) {
  return atts.map((a) => ({ name: a.name, kind: a.kind, thumbUrl: a.thumbUrl }));
}

export function PendingBubble({
  p,
  onRetry,
  onEdit,
  onDiscard,
}: {
  p: PendingSend;
  onRetry: () => void;
  onEdit: () => void;
  onDiscard: () => void;
}) {
  const chips = attachmentChips(p.attachments);
  const imgs = chips.filter((c) => c.kind === 'image' && c.thumbUrl);
  const files = chips.filter((c) => !(c.kind === 'image' && c.thumbUrl));
  let status: ReactNode = null;
  switch (p.state) {
    case 'queued':
      status = <span className="pending-status">等待连接…</span>;
      break;
    case 'sending':
      status = (
        <span className="pending-status">
          <Spinner size={11} /> 发送中…
        </span>
      );
      break;
    case 'waiting':
      status = <span className="pending-status">已排队，Claude 处理完当前内容后会接着看</span>;
      break;
    case 'unconfirmed':
      status = (
        <span className="pending-status pending-warn">
          未确认是否送达
          <button type="button" className="link-btn" onClick={onRetry}>
            重试
          </button>
        </span>
      );
      break;
    case 'failed':
      status = (
        <span className="pending-status pending-error">
          <span>{p.error || '发送失败'}</span>
          <span className="pending-actions">
            <button type="button" className="link-btn" onClick={onRetry}>
              重试
            </button>
            <button type="button" className="link-btn" onClick={onEdit}>
              编辑
            </button>
            <button type="button" className="link-btn link-muted" onClick={onDiscard}>
              删除
            </button>
          </span>
        </span>
      );
      break;
  }
  return (
    <div className={`turn turn-user pending pending-${p.state}`}>
      <div className="bubble-wrap">
        {imgs.length > 0 && (
          <div className="thumbs thumbs-right">
            {imgs.map((c, i) => (
              <ImageThumb key={i} src={c.thumbUrl} alt={c.name} />
            ))}
          </div>
        )}
        <Chips items={files} />
        {p.text.trim() && (
          <div className="bubble">
            <UserText text={p.text} />
          </div>
        )}
        {status}
      </div>
    </div>
  );
}
