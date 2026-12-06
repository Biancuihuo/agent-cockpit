// Model / effort choice: per session and a global default, in localStorage.
// Two engines share the list (2026-11-15): Claude models, and DSH models
// (DeepSeek Harness on the owner's Mac, values "dsh:<model>"). A conversation
// keeps its engine; a new chat becomes a DSH chat when a DSH model is chosen.

import { isNewSessionKey } from './launch';
import { loadJSON, removeKey, removeKeyFamily, saveJSON } from './storage';
import type { Bootstrap, Engine, Model } from './types';

export type Selection = { model: string; effort?: string };

const DSH_ID = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isDshId = (id: string | null | undefined): boolean => !!id && DSH_ID.test(id);
// Antigravity (反重力 on the owner's Mac, 2026-11-21): ids "agy-<uuid>", model values "agy:<family>".
const AGY_ID = /^agy-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isAgyId = (id: string | null | undefined): boolean => !!id && AGY_ID.test(id);

/** The engine a session id belongs to (before the list has loaded). */
export function engineOfId(id: string): Engine {
  return isDshId(id) ? 'dsh' : isAgyId(id) ? 'agy' : 'claude';
}

export function engineOf(model: Model | string | undefined): Engine {
  if (!model) return 'claude';
  const value = typeof model === 'string' ? model : model.value;
  if (typeof model !== 'string' && model.engine) return model.engine;
  return value.startsWith('dsh:') ? 'dsh' : value.startsWith('agy:') ? 'agy' : 'claude';
}

/** Models a composer may offer: all of them for a new chat, else the conversation's engine only. */
export function modelsFor(boot: Bootstrap, engine?: Engine): Model[] {
  return engine ? boot.models.filter((m) => engineOf(m) === engine) : boot.models;
}

export function findModel(boot: Bootstrap, value: string | undefined): Model | undefined {
  return value ? boot.models.find((m) => m.value === value) : undefined;
}

export function pickEffort(model: Model | undefined, wanted: string | undefined, boot: Bootstrap): string | undefined {
  if (!model || model.efforts.length === 0) return undefined;
  if (wanted && model.efforts.includes(wanted)) return wanted;
  if (engineOf(model) === 'dsh') return model.efforts.includes('max') ? 'max' : model.efforts.at(-1);
  if (engineOf(model) === 'agy') return model.efforts.includes('high') ? 'high' : model.efforts.at(-1);
  if (boot.defaults.effort && model.efforts.includes(boot.defaults.effort)) return boot.defaults.effort;
  if (model.efforts.includes('high')) return 'high';
  return model.efforts[0];
}

export function normalizeSelection(boot: Bootstrap, sel: Partial<Selection> | null | undefined, engine?: Engine): Selection {
  const allowed = (m: Model | undefined) => !!m && (!engine || engineOf(m) === engine);
  const wanted = findModel(boot, sel?.model);
  const fallback = engine === 'dsh' || engine === 'agy' ? modelsFor(boot, engine)[0] : findModel(boot, boot.defaults.model) ?? modelsFor(boot, 'claude')[0];
  const model = allowed(wanted) ? wanted : allowed(fallback) ? fallback : modelsFor(boot, engine)[0] ?? boot.models[0];
  const value = model?.value ?? sel?.model ?? boot.defaults.model;
  return { model: value, effort: pickEffort(model, sel?.effort, boot) };
}

/** Stored per-session choice → session's last used (server) → global default → bootstrap default. */
export function loadSelection(
  boot: Bootstrap,
  key: string,
  sessionLast?: { model?: string; effort?: string },
  engine?: Engine,
): Selection {
  const allowed = (value: string | undefined) => {
    const m = findModel(boot, value);
    return !!m && (!engine || engineOf(m) === engine);
  };
  const own = loadJSON<Selection | null>(`sel:${key}`, null);
  if (own && allowed(own.model)) return normalizeSelection(boot, own, engine);
  if (sessionLast?.model && allowed(sessionLast.model)) return normalizeSelection(boot, sessionLast, engine);
  const global = loadJSON<Selection | null>('sel:default', null);
  if (global && allowed(global.model)) return normalizeSelection(boot, global, engine);
  if (engine === 'dsh') return normalizeSelection(boot, loadJSON<Selection | null>('sel:default:dsh', null), 'dsh');
  if (engine === 'agy') return normalizeSelection(boot, loadJSON<Selection | null>('sel:default:agy', null), 'agy');
  return normalizeSelection(boot, null, engine);
}

/**
 * The global default follows Claude conversations and new chats (as before);
 * a choice inside a DSH conversation only becomes the default for DSH ones.
 */
export function saveSelection(key: string, sel: Selection): void {
  saveJSON(`sel:${key}`, sel);
  const engine = engineOf(sel.model);
  if (engine === 'dsh' || engine === 'agy') {
    saveJSON(`sel:default:${engine}`, sel);
    if (isNewSessionKey(key)) saveJSON('sel:default', sel);
  } else saveJSON('sel:default', sel);
}

/**
 * The owner changed the configured default (bootstrap defaults.rev, 本人 2026-11-20: Opus 5.5 + xhigh):
 * forget the remembered pick for new chats once — the global default and the new-chat composers — so
 * the next new chat starts from it. Conversations keep their own choice; DSH's default is untouched.
 * After that, picking a model or effort is remembered as before.
 */
export function applyDefaultsRevision(boot: Bootstrap): void {
  const rev = boot.defaults.rev;
  if (!rev || loadJSON<string | null>('sel:defaultsRev', null) === rev) return;
  removeKey('sel:default');
  removeKeyFamily('sel:new');
  saveJSON('sel:defaultsRev', rev);
}

export function copySelection(fromKey: string, toKey: string): void {
  const sel = loadJSON<Selection | null>(`sel:${fromKey}`, null);
  if (sel) saveJSON(`sel:${toKey}`, sel);
}
