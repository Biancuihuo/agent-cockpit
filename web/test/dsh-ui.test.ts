// @vitest-environment jsdom
// 2026-11-15：DSH 对话和 Claude 对话共用一个列表、一个输入框；模型选择按引擎分开。
import { beforeEach, describe, expect, it } from 'vitest';
import { engineOf, isDshId, loadSelection, modelsFor, saveSelection } from '../src/lib/selection';
import { hostText } from '../src/components/WorkingBar';
import { toolKeyArg, toolLabel } from '../src/lib/tools';
import type { Bootstrap } from '../src/lib/types';

const BOOT: Bootstrap = {
  protocol: 1,
  workspaceId: 'w',
  portalUrl: 'https://portal/',
  models: [
    { value: 'opus', displayName: 'Opus', description: '', efforts: ['low', 'high', 'max'] },
    { value: 'dsh:deepseek-v4-pro', displayName: 'DeepSeek V4 Pro', description: 'DSH', efforts: ['off', 'low', 'high', 'max'], engine: 'dsh' },
    { value: 'dsh:deepseek-flash', displayName: 'DeepSeek Flash', description: 'DSH', efforts: ['off', 'low', 'high', 'max'], engine: 'dsh' },
  ],
  defaults: { model: 'opus', effort: 'high' },
  limits: { maxUploadBytes: 1, maxImageEdge: 1 },
  features: { dsh: true, steer: true },
};
const NEW = 'new:tab1';
const CLAUDE = '11111111-1111-4111-8111-111111111111';
const DSH = 'session-22222222-2222-4222-8222-222222222222';

beforeEach(() => localStorage.clear());

describe('engines in the composer', () => {
  it('tells the engines apart by id and model', () => {
    expect(isDshId(DSH)).toBe(true);
    expect(isDshId(CLAUDE)).toBe(false);
    expect(engineOf('dsh:deepseek-flash')).toBe('dsh');
    expect(engineOf(BOOT.models[0])).toBe('claude');
    expect(modelsFor(BOOT, 'dsh').map((m) => m.value)).toEqual(['dsh:deepseek-v4-pro', 'dsh:deepseek-flash']);
    expect(modelsFor(BOOT).length).toBe(3);
  });

  it('a DSH conversation only ever picks a DSH model; its default effort is max', () => {
    saveSelection(CLAUDE, { model: 'opus', effort: 'high' });
    const sel = loadSelection(BOOT, DSH, undefined, 'dsh');
    expect(sel.model).toBe('dsh:deepseek-v4-pro');
    expect(sel.effort).toBe('max');
    expect(loadSelection(BOOT, DSH, { model: 'dsh:deepseek-flash', effort: 'off' }, 'dsh')).toEqual({ model: 'dsh:deepseek-flash', effort: 'off' });
  });

  it('choosing DSH inside a DSH conversation does not turn new Claude chats into DSH chats; choosing it in a new chat does', () => {
    saveSelection(CLAUDE, { model: 'opus', effort: 'high' });
    saveSelection(DSH, { model: 'dsh:deepseek-flash', effort: 'low' });
    expect(loadSelection(BOOT, NEW).model).toBe('opus');
    expect(loadSelection(BOOT, CLAUDE + 'x', undefined, 'claude').model).toBe('opus');
    // Another DSH conversation picks up the last DSH choice.
    expect(loadSelection(BOOT, 'session-33333333-3333-4333-8333-333333333333', undefined, 'dsh')).toEqual({ model: 'dsh:deepseek-flash', effort: 'low' });
    saveSelection(NEW, { model: 'dsh:deepseek-v4-pro', effort: 'max' });
    expect(loadSelection(BOOT, 'new:tab2').model).toBe('dsh:deepseek-v4-pro');
    // A Claude conversation never inherits it.
    expect(loadSelection(BOOT, CLAUDE + 'y', undefined, 'claude').model).toBe('opus');
  });

  it('status lines and tool rows speak DSH', () => {
    expect(hostText({ busy: true, turnOpen: true, backgroundTasks: 0, windows: ['dsh'], engine: 'dsh' })).toBe('DSH 正在电脑上回复…');
    expect(hostText({ busy: false, turnOpen: false, backgroundTasks: 0, windows: ['dsh'], engine: 'dsh', queued: 3 })).toBe('');
    expect(toolLabel('bash').label).toBe('运行命令');
    expect(toolLabel('deep_search').label).toBe('深度调研');
    expect(toolLabel('Bash').label).toBe('运行命令');
    expect(toolKeyArg('web_search', { queries: ['a', 'b'] })).toBe('a  b');
    expect(toolKeyArg('deep_search', { question: '查 DSH 版本' })).toBe('查 DSH 版本');
    expect(toolLabel('ask_user_question').label).toBe('提问');
    expect(toolKeyArg('ask_user_question', { questions: [{ id: 'a', question: '要删掉这三个文件吗？', options: [{ label: '删' }] }] })).toBe('要删掉这三个文件吗？');
    expect(toolKeyArg('ask_user_question', { questions: [{ id: 'a', question: '先做哪个？' }, { id: 'b', question: '几点？' }] })).toBe('先做哪个？（共 2 个问题）');
  });
});
