import { uuid } from './format';
import { sessionGet, sessionSet } from './storage';

export type LaunchContext = { tabScope: string; newSessionKey: string };
type Resume = { navigationType?: string; historyDraft?: unknown; storedDraft?: string | null };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Keep the bookmark URL fixed; only refresh/history restoration can reuse a draft. */
export function resolveLaunch(url: URL, storedScope: string | null, newId = uuid, resume: Resume = {}): LaunchContext {
  if (!/^\/new\/?$/.test(url.pathname)) {
    const tabScope = storedScope && UUID.test(storedScope) ? storedScope : newId();
    return { tabScope, newSessionKey: 'new' };
  }
  const restoring = resume.navigationType === 'reload' || resume.navigationType === 'back_forward';
  const saved = [resume.historyDraft, resume.storedDraft].find((id) => typeof id === 'string' && UUID.test(id));
  const draft = restoring && typeof saved === 'string' ? saved : newId();
  url.searchParams.delete('draft');
  return { tabScope: draft, newSessionKey: `new:${draft}` };
}

let current: LaunchContext | undefined;

/** Session storage survives refreshes, while noopener tabs receive their own scope. */
export function getLaunchContext(): LaunchContext {
  if (current) return current;
  const url = new URL(location.href);
  let navigationType = 'navigate';
  try {
    const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    navigationType = navigation?.type ?? 'navigate';
  } catch {
    /* Browsers without navigation timing still get a fresh launch. */
  }
  current = resolveLaunch(url, sessionGet('tabScope'), uuid, {
    navigationType, historyDraft: history.state?.ws2DraftScope, storedDraft: sessionGet('newDraftScope'),
  });
  sessionSet('tabScope', current.tabScope);
  if (/^\/new\/?$/.test(url.pathname)) {
    const draft = current.newSessionKey.slice(4);
    sessionSet('newDraftScope', draft);
    history.replaceState({ ...history.state, ws2DraftScope: draft }, '', url);
  }
  return current;
}

export function isNewSessionKey(key: string): boolean {
  return key === 'new' || key.startsWith('new:');
}

/** True when launched as a Home Screen standalone web app (iOS / Android PWA). */
export function isStandalone(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean };
  return nav.standalone === true || (typeof matchMedia === 'function' && matchMedia('(display-mode: standalone)').matches);
}

/** True on iOS Home Screen standalone web apps (where drawer history pushes are unnecessary and risky). */
export function isIosStandalone(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) return true;
  if (!isStandalone()) return false;
  return /iP(hone|ad|od)/i.test(navigator.userAgent || '');
}
