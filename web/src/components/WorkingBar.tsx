import { useEffect, useState } from 'react';
import { elapsed } from '../lib/format';
import type { RunInfo } from '../lib/store';
import { store } from '../lib/store';
import type { Engine, HostState } from '../lib/types';
import { IconStop, Spinner } from './icons';

export function WorkingBar({ run, onStop, canStop, engine }: { run: RunInfo; onStop: () => void; canStop: boolean; engine?: Engine }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const started = Date.parse(run.startedAt);
  const base = Number.isFinite(started) && started <= now + 5000 && now - started < 7 * 86400000 ? started : run.seenAt;
  const stopping = run.state === 'stopping' || run.stopRequested;
  return (
    <div className="working" role="status">
      <Spinner size={13} />
      <span className="working-text">
        {stopping ? '正在停止…' : engine === 'dsh' ? 'DSH 正在工作…' : engine === 'agy' ? '反重力正在工作…' : 'Claude 正在工作…'}{' '}
        <span className="working-time">{elapsed(now - base)}</span>
      </span>
      {run.status && !stopping && <span className="working-status">{run.status}</span>}
      <span className="composer-spacer" />
      <button type="button" className="btn btn-small stop-btn" onClick={onStop} disabled={!!stopping || !canStop}>
        <IconStop size={13} />
        停止
      </button>
    </div>
  );
}

/** What the session host says when the reply comes from another window (no run of ours). */
export function hostText(host: HostState | undefined): string {
  if (!host) return '';
  if (host.engine === 'dsh') return host.busy ? 'DSH 正在电脑上回复…' : '';
  if (host.engine === 'agy') return host.busy ? '反重力正在电脑上回复…' : '';
  if (host.busy) return host.windows.includes('vscode') ? '电脑上正在回复…' : 'Claude 正在后台接着回复…';
  if (host.backgroundTasks > 0) return `后台还有 ${host.backgroundTasks} 个任务在跑，跑完会接着回复`;
  return '';
}

/**
 * DSH keeps unsent prompts in its own queue and runs them one by one the next
 * time it wakes up (a new message wakes it). Show them so nothing runs by surprise.
 */
export function QueueBar({ sessionId, host }: { sessionId: string; host: HostState }) {
  const n = host.queued ?? 0;
  if (host.engine !== 'dsh' || n <= 0) return null;
  const preview = (host.queuedItems ?? []).map((item) => item.text).filter(Boolean);
  return (
    <div className="working working-queue" role="status">
      <span className="working-text" title={preview.join('\n')}>
        DSH 里还有 {n} 条排队的消息，下次开始干活会逐条执行
        {preview[0] ? `：「${preview[0].slice(0, 24)}${preview[0].length > 24 ? '…' : ''}」` : ''}
      </span>
      <span className="composer-spacer" />
      <button type="button" className="btn btn-small" onClick={() => void store.clearQueue(sessionId)}>
        清空
      </button>
    </div>
  );
}

export function HostBar({ host }: { host: HostState }) {
  const text = hostText(host);
  if (!text) return null;
  return (
    <div className="working working-host" role="status">
      {host.busy && <Spinner size={13} />}
      <span className="working-text">{text}</span>
    </div>
  );
}
