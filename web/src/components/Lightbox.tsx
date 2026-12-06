import { useEffect, useState } from 'react';
import { IconClose, Spinner } from './icons';

type Item = { src: string; alt: string };
let listener: ((item: Item | null) => void) | null = null;

export function openLightbox(src: string, alt = '图片'): void {
  listener?.({ src, alt });
}

export function LightboxHost() {
  const [item, setItem] = useState<Item | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  useEffect(() => {
    listener = (next) => {
      setState('loading');
      setItem(next);
    };
    return () => {
      listener = null;
    };
  }, []);
  useEffect(() => {
    if (!item) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setItem(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [item]);
  if (!item) return null;
  return (
    <div className="lightbox" role="dialog" aria-modal="true" aria-label="查看图片" onClick={() => setItem(null)}>
      <button className="lightbox-close icon-btn" aria-label="关闭" onClick={() => setItem(null)}>
        <IconClose size={22} />
      </button>
      {state === 'loading' && (
        <div className="lightbox-note">
          <Spinner size={16} /> 正在加载…
        </div>
      )}
      {state === 'failed' ? (
        <div className="lightbox-note">这张图打不开：可能不在工作文件夹或 Claude 缓存文件夹里，或者超过 8 MB。</div>
      ) : (
        <img
          key={item.src}
          src={item.src}
          alt={item.alt}
          hidden={state !== 'ready'}
          onLoad={() => setState('ready')}
          onError={() => setState('failed')}
          onClick={(e) => e.stopPropagation()}
        />
      )}
    </div>
  );
}
