// Connection banner. Problems show only after they lasted 2 s (no flicker);
// 「连接已恢复」 shows briefly after a visible problem cleared.

import { useEffect, useRef, useState } from 'react';
import type { ConnState } from '../lib/connection';
import { Spinner } from './icons';

const DELAY_MS = 2000;
const RECOVERED_MS = 2000;

type Shown = { kind: 'problem'; state: ConnState } | { kind: 'recovered' } | null;

export function ConnectionBanner({ conn, expired, expiredNoReload }: {
  conn: ConnState;
  expired: boolean;
  expiredNoReload: boolean;
  portalUrl?: string;
}) {
  const [shown, setShown] = useState<Shown>(null);
  const visibleProblem = useRef(false);

  useEffect(() => {
    if (expired) return;
    if (conn === 'open') {
      if (visibleProblem.current) {
        visibleProblem.current = false;
        setShown({ kind: 'recovered' });
        const t = setTimeout(() => setShown(null), RECOVERED_MS);
        return () => clearTimeout(t);
      }
      setShown(null);
      return;
    }
    const t = setTimeout(() => {
      visibleProblem.current = true;
      setShown({ kind: 'problem', state: conn });
    }, visibleProblem.current ? 0 : DELAY_MS);
    return () => clearTimeout(t);
  }, [conn, expired]);

  if (expired) {
    return (
      <div className="banner banner-error" role="alert">
        {expiredNoReload ? (
          <>
            <span>登录已过期，请重新登录。</span>
            <a className="banner-action" href="/_login">
              重新登录
            </a>
          </>
        ) : (
          <span>登录已过期，正在返回登录页…</span>
        )}
      </div>
    );
  }
  if (!shown) return null;
  if (shown.kind === 'recovered') {
    return (
      <div className="banner banner-ok" role="status">
        连接已恢复
      </div>
    );
  }
  const text =
    shown.state === 'restarting'
      ? '服务在更新，几秒后自动恢复…'
      : shown.state === 'connecting'
        ? '正在连接…'
        : '网络断开，正在重连…';
  return (
    <div className="banner banner-warn" role="status">
      <Spinner size={12} />
      <span>{text}</span>
    </div>
  );
}
