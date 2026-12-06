// Read-only browser for the Mac work folder (GET /api/v2/files).

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, fileContentUrl } from '../lib/api';
import { formatBytes } from '../lib/format';
import { store } from '../lib/store';
import type { FileEntry, FileListing } from '../lib/types';
import { IconBack, IconClose, IconDownload, IconFile, IconFolder, Spinner } from './icons';
import { openLightbox } from './Lightbox';
import { MARKDOWN_EXT, openReader } from './MdReader';

const TEXT_EXT =
  /\.(txt|md|markdown|json|jsonl|csv|tsv|log|ya?ml|toml|ini|cfg|conf|xml|html?|css|scss|js|jsx|ts|tsx|mjs|cjs|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|sh|zsh|bash|sql|env|gitignore|srt|vtt)$/i;
export const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|heic)$/i;
const MAX_TEXT_PREVIEW = 1024 * 1024;

function join(dir: string, name: string): string {
  if (!dir || dir === '.') return name;
  return `${dir.replace(/\/+$/, '')}/${name}`;
}

type Preview =
  | { kind: 'text'; path: string; name: string; text: string; loading: boolean; error?: string }
  | { kind: 'image'; path: string; name: string }
  | { kind: 'other'; path: string; name: string; size?: number };

let previewListener: ((path: string) => void) | null = null;

/** Open the drawer straight on one file (a Mac file link clicked in a reply). */
export function previewFile(path: string): void {
  previewListener?.(path);
}

export function FileDrawer({ open, onClose, onShow }: { open: boolean; onClose: () => void; onShow: () => void }) {
  const [path, setPath] = useState('.');
  const [listing, setListing] = useState<FileListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);

  const load = useCallback(async (p: string) => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.files(p);
      setListing(res);
      setPath(res.path || p);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open && !listing && !loading) void load(path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (preview) setPreview(null);
      else onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, preview, onClose]);

  const openEntry = async (e: FileEntry) => {
    const p = join(listing?.path ?? path, e.name);
    if (e.kind === 'directory') {
      setPreview(null);
      void load(p);
      return;
    }
    await openFile(p, e.name, e.size);
  };

  // size is unknown for links from replies; the server refuses files over 8 MB.
  const openFile = async (p: string, name: string, size?: number) => {
    if (IMAGE_EXT.test(name)) {
      setPreview({ kind: 'image', path: p, name });
      return;
    }
    // Markdown opens in the full-screen reader; the drawer stays where it was underneath.
    if (MARKDOWN_EXT.test(name)) {
      openReader(p);
      return;
    }
    if (TEXT_EXT.test(name) && (size === undefined || size <= MAX_TEXT_PREVIEW)) {
      setPreview({ kind: 'text', path: p, name, text: '', loading: true });
      try {
        const res = await fetch(fileContentUrl(p), { credentials: 'same-origin', cache: 'no-store' });
        if (res.status === 401) {
          store.handleExpired();
          return;
        }
        if (!res.ok) {
          const body = await res.json().catch(() => null);
          throw new Error(body?.error?.message || `读取失败（HTTP ${res.status}）`);
        }
        const text = await res.text();
        setPreview((cur) => (cur && cur.path === p ? { kind: 'text', path: p, name, text, loading: false } : cur));
      } catch (err) {
        setPreview((cur) =>
          cur && cur.path === p ? { kind: 'text', path: p, name, text: '', loading: false, error: (err as Error).message } : cur,
        );
      }
      return;
    }
    setPreview({ kind: 'other', path: p, name, size });
  };

  const openFileRef = useRef(openFile);
  openFileRef.current = openFile;
  useEffect(() => {
    previewListener = (p) => {
      onShow();
      void openFileRef.current(p, p.split('/').pop() || p);
    };
    return () => {
      previewListener = null;
    };
  }, [onShow]);

  if (!open) return null;
  const entries = [...(listing?.entries ?? [])].sort((a, b) =>
    a.kind === b.kind ? a.name.localeCompare(b.name, 'zh-CN') : a.kind === 'directory' ? -1 : 1,
  );

  return (
    <div className="drawer-backdrop drawer-right-backdrop" onClick={onClose}>
      <aside className="files" role="dialog" aria-label="Mac 文件" onClick={(e) => e.stopPropagation()}>
        <div className="files-head">
          {preview ? (
            <button type="button" className="icon-btn" aria-label="返回列表" onClick={() => setPreview(null)}>
              <IconBack size={18} />
            </button>
          ) : listing?.parent != null ? (
            <button type="button" className="icon-btn" aria-label="上一级" onClick={() => void load(listing.parent!)}>
              <IconBack size={18} />
            </button>
          ) : (
            <span className="icon-btn-spacer" />
          )}
          <div className="files-title">
            <div className="files-name">{preview ? preview.name : 'Mac 文件'}</div>
            <div className="files-path" title={preview ? preview.path : path}>
              {preview ? preview.path : path === '.' ? '工作文件夹' : path}
            </div>
          </div>
          {preview && (
            <a className="icon-btn" href={fileContentUrl(preview.path, true)} aria-label="下载" title="下载">
              <IconDownload size={18} />
            </a>
          )}
          <button type="button" className="icon-btn" aria-label="关闭" onClick={onClose}>
            <IconClose size={18} />
          </button>
        </div>
        <div className="files-body">
          {preview ? (
            preview.kind === 'image' ? (
              <div className="files-preview-img">
                <img
                  src={fileContentUrl(preview.path)}
                  alt={preview.name}
                  onClick={() => openLightbox(fileContentUrl(preview.path), preview.name)}
                />
              </div>
            ) : preview.kind === 'text' ? (
              preview.loading ? (
                <div className="files-empty">
                  <Spinner size={14} /> 正在读取…
                </div>
              ) : preview.error ? (
                <div className="files-empty">{preview.error}</div>
              ) : (
                <pre className="mono files-text">{preview.text}</pre>
              )
            ) : (
              <div className="files-empty">
                <p>这个文件不能直接预览{preview.size !== undefined ? `（${formatBytes(preview.size)}）` : ''}。</p>
                <a className="btn btn-primary" href={fileContentUrl(preview.path, true)}>
                  下载
                </a>
              </div>
            )
          ) : loading && !listing ? (
            <div className="files-empty">
              <Spinner size={14} /> 正在读取…
            </div>
          ) : error ? (
            <div className="files-empty">
              {error}
              <button type="button" className="link-btn" onClick={() => void load(path)}>
                重试
              </button>
            </div>
          ) : entries.length === 0 ? (
            <div className="files-empty">文件夹是空的</div>
          ) : (
            <ul className="files-list">
              {entries.map((e) => (
                <li key={e.name}>
                  <button type="button" className="file-row" onClick={() => void openEntry(e)}>
                    <span className={`file-icon${e.kind === 'directory' ? ' file-dir' : ''}`}>
                      {e.kind === 'directory' ? <IconFolder size={18} /> : <IconFile size={18} />}
                    </span>
                    <span className="file-name">{e.name}</span>
                    {e.kind === 'file' && <span className="file-size">{formatBytes(e.size)}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {loading && listing && (
            <div className="files-loading">
              <Spinner size={12} />
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
