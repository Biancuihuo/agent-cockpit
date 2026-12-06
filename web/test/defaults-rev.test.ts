// @vitest-environment jsdom
// 2026-11-20 本人：之后所有 Claude 对话默认 Opus 5.5 + xhigh. The owner's bootstrap names its default
// (defaults.rev); a browser that remembered another pick (e.g. max) drops it once, then remembers again.
import { beforeEach, describe, expect, it } from 'vitest';
import { applyDefaultsRevision, loadSelection, saveSelection } from '../src/lib/selection';
import type { Bootstrap } from '../src/lib/types';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const boot = (defaults: Bootstrap['defaults']): Bootstrap => ({
  protocol: 1,
  workspaceId: 'w',
  portalUrl: 'https://portal/',
  models: [
    { value: 'default', displayName: 'Default (recommended)', description: '', efforts: EFFORTS },
    { value: 'opus', displayName: 'Opus', description: '', efforts: EFFORTS },
    { value: 'sonnet', displayName: 'Sonnet', description: '', efforts: EFFORTS },
    { value: 'dsh:deepseek-flash', displayName: 'DeepSeek Flash', description: 'DSH', efforts: ['off', 'low', 'high', 'max'], engine: 'dsh' },
  ],
  defaults,
  limits: { maxUploadBytes: 1024, maxImageEdge: 1568 },
});
const OWNER = boot({ model: 'opus', effort: 'xhigh', rev: 'opus/xhigh' });
const SID = '11111111-1111-4111-8111-111111111111';
const get = (k: string) => JSON.parse(localStorage.getItem(`ws2:${k}`) ?? 'null');

describe('owner default revision', () => {
  beforeEach(() => localStorage.clear());

  it('drops a remembered max once: new chats (plain and /new drafts) start at Opus + xhigh, conversations keep theirs', () => {
    saveSelection('new', { model: 'opus', effort: 'max' }); // also the global default
    saveSelection('new:22222222-2222-4222-8222-222222222222', { model: 'opus', effort: 'max' });
    saveSelection(SID, { model: 'opus', effort: 'max' });
    saveSelection('session-33333333-3333-4333-8333-333333333333', { model: 'dsh:deepseek-flash', effort: 'low' });
    expect(loadSelection(OWNER, 'new')).toEqual({ model: 'opus', effort: 'max' });

    applyDefaultsRevision(OWNER);

    expect(loadSelection(OWNER, 'new')).toEqual({ model: 'opus', effort: 'xhigh' });
    expect(loadSelection(OWNER, 'new:22222222-2222-4222-8222-222222222222')).toEqual({ model: 'opus', effort: 'xhigh' });
    expect(loadSelection(OWNER, SID)).toEqual({ model: 'opus', effort: 'max' });
    expect(get('sel:default:dsh')).toEqual({ model: 'dsh:deepseek-flash', effort: 'low' });
    expect(get('sel:defaultsRev')).toBe('opus/xhigh');
  });

  it('runs once per rev: a later pick is remembered again until the owner changes the default', () => {
    applyDefaultsRevision(OWNER);
    saveSelection(SID, { model: 'opus', effort: 'max' });
    applyDefaultsRevision(OWNER); // next page load, same default
    expect(loadSelection(OWNER, 'new')).toEqual({ model: 'opus', effort: 'max' });

    const changed = boot({ model: 'opus', effort: 'high', rev: 'opus/high' });
    applyDefaultsRevision(changed);
    expect(loadSelection(changed, 'new')).toEqual({ model: 'opus', effort: 'high' });
  });

  it('no rev (employees, or a server without the defaults file): nothing is dropped', () => {
    const employee = boot({ model: 'default', effort: 'high' });
    saveSelection('new', { model: 'sonnet', effort: 'low' });
    applyDefaultsRevision(employee);
    expect(loadSelection(employee, 'new')).toEqual({ model: 'sonnet', effort: 'low' });
    expect(get('sel:defaultsRev')).toBeNull();
  });

  it('leaves unrelated keys alone', () => {
    localStorage.setItem('ws2:sel:newer', '"x"');
    localStorage.setItem('ws2:draft:new', '"草稿"');
    localStorage.setItem('other:sel:new', '"y"');
    applyDefaultsRevision(OWNER);
    expect(localStorage.getItem('ws2:sel:newer')).toBe('"x"');
    expect(localStorage.getItem('ws2:draft:new')).toBe('"草稿"');
    expect(localStorage.getItem('other:sel:new')).toBe('"y"');
  });
});
