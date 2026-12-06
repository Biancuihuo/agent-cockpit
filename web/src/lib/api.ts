// Same-origin HTTP helpers for /api/v2. A 401 anywhere means the login ended.

import type { Bootstrap, DocNote, FileListing, MacStatus, MessagesPage, NoteOp, SavedFile, SessionSummary, Upload } from './types';

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn;
}

async function parseError(res: Response): Promise<ApiError> {
  let code = `HTTP_${res.status}`;
  let message = `请求失败（HTTP ${res.status}）`;
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string } };
    if (body?.error?.code) code = body.error.code;
    if (body?.error?.message) message = body.error.message;
  } catch {
    /* not JSON */
  }
  if (res.status === 502 || res.status === 503 || res.status === 504) {
    if (!/[一-龥]/.test(message)) message = '服务暂时不可用，请稍后再试';
  }
  return new ApiError(res.status, code, message);
}

export async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
      cache: 'no-store',
    });
  } catch (err) {
    if ((err as { name?: string })?.name === 'AbortError') throw err;
    throw new ApiError(0, 'NETWORK', '网络连接失败，请检查网络');
  }
  if (res.status === 401) {
    onUnauthorized();
    throw new ApiError(401, 'UNAUTHORIZED', '登录已过期');
  }
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as T;
}

export const api = {
  bootstrap: () => request<Bootstrap>('GET', '/api/v2/bootstrap'),
  status: () => request<MacStatus>('GET', '/api/v2/status'),
  sessions: (archived = false) =>
    request<{ sessions: SessionSummary[] }>('GET', `/api/v2/sessions${archived ? '?archived=1' : ''}`),
  patchSession: (id: string, patch: { title?: string; archived?: boolean }) =>
    request<{ session: SessionSummary | null }>('PATCH', `/api/v2/sessions/${encodeURIComponent(id)}`, patch),
  /** DSH: drop prompts waiting in DSH's own queue (all, or one by id) before they run. */
  clearQueue: (id: string, itemId?: string) =>
    request<{ removed: number }>('POST', `/api/v2/sessions/${encodeURIComponent(id)}/queue`, itemId ? { remove: itemId } : { action: 'clear' }),
  messages: (id: string, before?: string | null, limit = 60, signal?: AbortSignal) => {
    const q = new URLSearchParams({ limit: String(limit) });
    if (before) q.set('before', before);
    return request<MessagesPage>('GET', `/api/v2/sessions/${encodeURIComponent(id)}/messages?${q}`, undefined, signal);
  },
  files: (path: string) => request<FileListing>('GET', `/api/v2/files?path=${encodeURIComponent(path)}`),
  notes: (path: string) => request<{ path: string; notes: DocNote[] }>('GET', `/api/v2/notes?path=${encodeURIComponent(path)}`),
  saveNote: (op: NoteOp) => request<{ path: string; notes: DocNote[] }>('POST', '/api/v2/notes', op),
  /** Writes a Markdown file edited in the reader; 409 FILE_CHANGED when it no longer matches baseSha256. */
  saveFile: (path: string, text: string, baseSha256: string) =>
    request<SavedFile>('POST', '/api/v2/files/content', { path, text, baseSha256 }),
};

export function imageUrl(ref: string): string {
  return `/api/v2/images/${encodeURIComponent(ref)}`;
}

export function fileContentUrl(path: string, download = false): string {
  return `/api/v2/files/content?path=${encodeURIComponent(path)}${download ? '&download=1' : ''}`;
}

/** Probe used by the connection manager when a socket closed without opening. */
export async function probeAuth(): Promise<'ok' | 'expired' | 'error'> {
  try {
    const res = await fetch('/api/v2/status', { credentials: 'same-origin', cache: 'no-store' });
    if (res.status === 401) return 'expired';
    return res.ok ? 'ok' : 'error';
  } catch {
    return 'error';
  }
}

/** POST /api/v2/uploads with progress (XHR, because fetch has no upload progress). */
export function uploadFile(
  payload: { name: string; mediaType: string; dataBase64: string },
  onProgress: (fraction: number) => void,
): { promise: Promise<Upload>; abort: () => void } {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<Upload>((resolve, reject) => {
    xhr.open('POST', '/api/v2/uploads');
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.responseType = 'text';
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total);
    };
    xhr.onerror = () => reject(new ApiError(0, 'NETWORK', '网络连接失败，上传没有完成'));
    xhr.onabort = () => reject(new ApiError(0, 'ABORTED', '已取消'));
    xhr.onload = () => {
      if (xhr.status === 401) {
        onUnauthorized();
        reject(new ApiError(401, 'UNAUTHORIZED', '登录已过期'));
        return;
      }
      let body: { upload?: Upload; error?: { code?: string; message?: string } } = {};
      try {
        body = JSON.parse(xhr.responseText || '{}');
      } catch {
        /* ignore */
      }
      if (xhr.status >= 200 && xhr.status < 300 && body.upload) {
        resolve(body.upload);
      } else {
        const code = body.error?.code || `HTTP_${xhr.status}`;
        const message =
          body.error?.message || (xhr.status === 413 ? '文件太大' : `上传失败（HTTP ${xhr.status}）`);
        reject(new ApiError(xhr.status, code, message));
      }
    };
    xhr.send(JSON.stringify(payload));
  });
  return { promise, abort: () => xhr.abort() };
}
