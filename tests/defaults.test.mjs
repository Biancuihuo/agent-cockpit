// 2026-11-20 本人：之后所有 Claude 对话默认 Opus 5.5 + xhigh。2026-11-21：员工工作区也对齐主账号默认。
// The owner workspace reads claude-vps-bridge's runtime-defaults.json; employee workspaces read the shared
// ~/.config/agent-cockpit/runtime-defaults.json (falling back to first model + high when absent).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp, loadDefaults, loadModels, settingsFromEnv } from '../server/main.mjs';
import { employeeOptions, fakeEngine } from '../server/engines.mjs';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// Shape of ~/.cloudcli/claude-native-models.json as written by the native initialize probe (2026-11-20).
const NATIVE = { source: 'native-initialize', models: [
  { value: 'default', displayName: 'Default (recommended)', description: 'Opus 5.5', resolvedModel: 'claude-opus-5-5', supportsEffort: true, supportedEffortLevels: EFFORTS },
  { value: 'opus', displayName: 'Opus', description: 'Opus 5.5', resolvedModel: 'claude-opus-5-5', supportsEffort: true, supportedEffortLevels: EFFORTS },
  { value: 'claude-fable-5-2[1m]', displayName: 'Fable', description: 'Fable 5.2', resolvedModel: 'claude-fable-5-2', supportsEffort: true, supportedEffortLevels: EFFORTS },
  { value: 'sonnet', displayName: 'Sonnet', description: 'Sonnet 5.5', resolvedModel: 'claude-sonnet-5-5', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
  { value: 'haiku', displayName: 'Haiku', description: 'Haiku 5.5', resolvedModel: 'claude-haiku-5-5', supportsEffort: true, supportedEffortLevels: EFFORTS },
], unavailable_models: [] };

function files(defaults) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-defaults-'));
  const modelsFile = path.join(dir, 'models.json');
  fs.writeFileSync(modelsFile, JSON.stringify(NATIVE));
  const defaultsFile = path.join(dir, 'runtime-defaults.json');
  if (defaults !== undefined) fs.writeFileSync(defaultsFile, typeof defaults === 'string' ? defaults : JSON.stringify(defaults));
  return { dir, modelsFile, defaultsFile, models: loadModels(modelsFile) };
}

test('owner defaults: claude-opus-5-5 + xhigh is offered as Opus (not "default"), with a rev naming it', () => {
  const f = files({ model: 'claude-opus-5-5', effort: 'xhigh', permission_mode: 'bypassPermissions', vscode: { model: 'claude-opus-5-5', effort: 'max' } });
  assert.deepEqual(loadDefaults(f.models, f.modelsFile, f.defaultsFile), { model: 'opus', effort: 'xhigh', rev: 'opus/xhigh' });
});

test('owner defaults: the rev changes with the configured effort or model', () => {
  const max = files({ model: 'claude-opus-5-5', effort: 'max' });
  assert.equal(loadDefaults(max.models, max.modelsFile, max.defaultsFile).rev, 'opus/max');
  const fable = files({ model: 'claude-fable-5-2', effort: 'xhigh' });
  assert.deepEqual(loadDefaults(fable.models, fable.modelsFile, fable.defaultsFile), { model: 'claude-fable-5-2[1m]', effort: 'xhigh', rev: 'claude-fable-5-2[1m]/xhigh' });
  const byValue = files({ model: 'sonnet', effort: 'xhigh' }); // effort the model does not offer → high
  assert.deepEqual(loadDefaults(byValue.models, byValue.modelsFile, byValue.defaultsFile), { model: 'sonnet', effort: 'high', rev: 'sonnet/high' });
});

test('no usable defaults file: first model + high and no rev (browsers keep their remembered pick)', () => {
  const missing = files(undefined);
  const plain = { model: 'default', effort: 'high' };
  assert.deepEqual(loadDefaults(missing.models, missing.modelsFile, null), plain);
  assert.deepEqual(loadDefaults(missing.models, missing.modelsFile, missing.defaultsFile), plain);
  const broken = files('{not json');
  assert.deepEqual(loadDefaults(broken.models, broken.modelsFile, broken.defaultsFile), plain);
  const unknown = files({ model: 'claude-opus-9', effort: 'xhigh' });
  assert.deepEqual(loadDefaults(unknown.models, unknown.modelsFile, unknown.defaultsFile), plain);
});

test('settings: personal reads mac-bridge defaults, employees read shared platform defaults', () => {
  assert.equal(settingsFromEnv({ HOME: '/home/o', V2_MODE: 'personal' }).runtimeDefaultsFile, '/home/o/.config/claude-mac-bridge/runtime-defaults.json');
  assert.equal(settingsFromEnv({ HOME: '/home/e' }).runtimeDefaultsFile, '/home/e/.config/agent-cockpit/runtime-defaults.json');
  assert.equal(settingsFromEnv({ HOME: '/home/e', V2_RUNTIME_DEFAULTS_FILE: '/x.json' }).runtimeDefaultsFile, '/x.json');
});

test('employeeOptions: enables subagent orchestration and web tools while blocking VPS-local tools', async () => {
  const opts = employeeOptions({ cwd: '/tmp/w', cliPath: '/bin/false', sessionId: 's', isNew: true });
  for (const name of ['Agent', 'Task', 'WebSearch', 'WebFetch', 'ToolSearch', 'SendMessage', 'TodoWrite']) {
    assert.ok(opts.tools.includes(name), `${name} should be in tools`);
    assert.ok(opts.allowedTools.includes(name), `${name} should be in allowedTools`);
    assert.ok(!opts.disallowedTools.includes(name), `${name} must not be disallowed`);
    assert.equal((await opts.canUseTool(name, { ok: 1 })).behavior, 'allow');
  }
  assert.equal((await opts.canUseTool('mcp__employee_mac__run_command', { command: 'ls' })).behavior, 'allow');
  for (const blocked of ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Skill', 'CronCreate', 'Monitor', 'LSP']) {
    assert.ok(!opts.tools.includes(blocked), `${blocked} must not be in tools`);
    assert.ok(!opts.allowedTools.includes(blocked), `${blocked} must not be in allowedTools`);
    assert.ok(opts.disallowedTools.includes(blocked), `${blocked} should be disallowed`);
    assert.equal((await opts.canUseTool(blocked, {})).behavior, 'deny');
  }
});

test('bootstrap carries the owner defaults and follows edits to the file without a restart', async () => {
  const f = files({ model: 'claude-opus-5-5', effort: 'xhigh' });
  const home = path.join(f.dir, 'home');
  fs.mkdirSync(path.join(home, 'workspace'), { recursive: true });
  const projectsDir = path.join(home, '.claude', 'projects', 'p');
  const settings = { workspaceId: 'w', home, cwd: path.join(home, 'workspace'), projectsDir, stateDir: path.join(home, '.workspace-v2'),
    staticDir: path.join(f.dir, 'dist'), bridgeConfig: null, cliPath: '/bin/false', engine: 'fake', portalUrl: 'https://portal/',
    cloudcliDb: path.join(f.dir, 'none.db'), modelsFile: f.modelsFile, runtimeDefaultsFile: f.defaultsFile };
  const app = await createApp(settings, { bridge: { status: async () => ({ online: true }) }, engine: fakeEngine({ projectsDir }) });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  try {
    const boot = await (await fetch(base + '/api/v2/bootstrap')).json();
    assert.deepEqual(boot.defaults, { model: 'opus', effort: 'xhigh', rev: 'opus/xhigh' });
    assert.ok(boot.models.some(m => m.value === 'opus' && m.efforts.includes('xhigh')));
    fs.writeFileSync(f.defaultsFile, JSON.stringify({ model: 'claude-opus-5-5', effort: 'high' }));
    assert.deepEqual((await (await fetch(base + '/api/v2/bootstrap')).json()).defaults, { model: 'opus', effort: 'high', rev: 'opus/high' });
  } finally {
    await new Promise(resolve => { app.server.closeAllConnections?.(); app.server.close(resolve); });
  }
});
