// @vitest-environment jsdom
// 2026-11-21：反重力（Antigravity）对话和 Claude、DSH 对话共用一个列表、一个输入框；模型选择按引擎分开。
import { beforeEach, describe, expect, it } from 'vitest';
import { engineOf, engineOfId, isAgyId, loadSelection, modelsFor, saveSelection } from '../src/lib/selection';
import { hostText } from '../src/components/WorkingBar';
import { toolKeyArg, toolLabel } from '../src/lib/tools';
import type { Bootstrap } from '../src/lib/types';

const BOOT: Bootstrap = {
  protocol: 1,
  workspaceId: 'w',
  portalUrl: 'https://portal/',
  models: [
    { value: 'opus', displayName: 'Opus', description: '', efforts: ['low', 'high', 'max'] },
    { value: 'dsh:deepseek-flash', displayName: 'DeepSeek Flash', description: 'DSH', efforts: ['off', 'low', 'high', 'max'], engine: 'dsh' },
    { value: 'agy:gemini-4-neon', displayName: 'Gemini 4 Neon', description: '反重力', efforts: ['low', 'medium', 'high', 'xhigh'], engine: 'agy' },
    { value: 'agy:gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', description: '反重力', efforts: ['low', 'medium', 'high'], engine: 'agy' },
  ],
  defaults: { model: 'opus', effort: 'high' },
  limits: { maxUploadBytes: 1, maxImageEdge: 1 },
  features: { dsh: true, agy: true, steer: true },
};
const CLAUDE = '11111111-1111-4111-8111-111111111111';
const AGY = 'agy-22222222-2222-4222-8222-222222222222';
const DSH = 'session-33333333-3333-4333-8333-333333333333';

beforeEach(() => localStorage.clear());

describe('Antigravity in the composer', () => {
  it('tells the engines apart by id and model', () => {
    expect(isAgyId(AGY)).toBe(true);
    expect(isAgyId(CLAUDE)).toBe(false);
    expect([engineOfId(AGY), engineOfId(DSH), engineOfId(CLAUDE)]).toEqual(['agy', 'dsh', 'claude']);
    expect(engineOf('agy:gemini-4-neon')).toBe('agy');
    expect(engineOf(BOOT.models[2])).toBe('agy');
    expect(modelsFor(BOOT, 'agy').map((m) => m.value)).toEqual(['agy:gemini-4-neon', 'agy:gemini-3.8-flash']);
  });

  it('an Antigravity conversation only ever picks an Antigravity model; its default thinking level is high', () => {
    saveSelection(CLAUDE, { model: 'opus', effort: 'max' });
    expect(loadSelection(BOOT, AGY, undefined, 'agy')).toEqual({ model: 'agy:gemini-4-neon', effort: 'high' });
    expect(loadSelection(BOOT, AGY, { model: 'agy:gemini-3.8-flash', effort: 'low' }, 'agy')).toEqual({ model: 'agy:gemini-3.8-flash', effort: 'low' });
  });

  it('a choice inside an Antigravity conversation stays with Antigravity ones; new Claude chats keep Claude', () => {
    saveSelection(CLAUDE, { model: 'opus', effort: 'high' });
    saveSelection(AGY, { model: 'agy:gemini-4-neon', effort: 'xhigh' });
    expect(loadSelection(BOOT, 'new:tab1').model).toBe('opus');
    expect(loadSelection(BOOT, 'agy-44444444-4444-4444-8444-444444444444', undefined, 'agy')).toEqual({ model: 'agy:gemini-4-neon', effort: 'xhigh' });
    expect(loadSelection(BOOT, DSH, undefined, 'dsh').model).toBe('dsh:deepseek-flash');
  });

  it('status lines and tool rows speak Antigravity', () => {
    expect(hostText({ busy: true, turnOpen: true, backgroundTasks: 0, windows: ['agy'], engine: 'agy' })).toBe('反重力正在电脑上回复…');
    expect(hostText({ busy: false, turnOpen: false, backgroundTasks: 0, windows: ['agy'], engine: 'agy' })).toBe('');
    expect(toolLabel('run_command').label).toBe('运行命令');
    expect(toolLabel('edit_file').label).toBe('编辑文件');
    expect(toolLabel('invoke_subagent').label).toBe('子任务');
    expect(toolKeyArg('run_command', { command: 'ls -la', summary: 'list' })).toBe('ls -la');
    expect(toolKeyArg('read_file', { path: '/Users/x/a.md' })).toBe('/Users/x/a.md');
  });
});
