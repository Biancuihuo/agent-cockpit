// Claude engines. "sdk" is the official Claude Agent SDK (production);
// "fake" imitates its message stream and transcript for tests and local work.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

export const ALLOWED_BUILTIN_TOOLS = [
  'Agent', 'Task', 'TaskOutput', 'TaskStop',
  'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet',
  'TodoWrite', 'SendMessage', 'ListAgents',
  'WebSearch', 'WebFetch', 'ToolSearch',
];
export const DISALLOWED_LOCAL_TOOLS = [
  'Bash', 'Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep',
  'NotebookEdit', 'Skill', 'Computer', 'PowerShell', 'LSP',
  'EnterWorktree', 'ExitWorktree',
  'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup',
  'Monitor', 'RemoteTrigger', 'KillShell', 'KillBash',
  'SendUserFile', 'REPL',
];
export const NATIVE_TOOLS = DISALLOWED_LOCAL_TOOLS;
const ALLOWED_BUILTIN_SET = new Set(ALLOWED_BUILTIN_TOOLS);
export const isAllowedEmployeeTool = toolName => typeof toolName === 'string'
  && (toolName.startsWith('mcp__employee_mac__') || ALLOWED_BUILTIN_SET.has(toolName));

export async function sdkEngine(sdkPath) {
  const sdk = await import(pathToFileURL(sdkPath).href);
  return { name: 'sdk', createQuery: ({ prompt, options }) => sdk.query({ prompt, options }) };
}

// Employee workspaces execute all file/command operations on the paired Mac via
// mcp__employee_mac__*, while allowing Claude's orchestration/subagent and web
// tools (2026-11-21 parity upgrade). VPS-local filesystem/shell/cron/skill tools
// remain disabled; the supervisor enforces the same boundary independently.
export function employeeOptions({ cwd, cliPath, sessionId, isNew, model, effort, abortController, stderr }) {
  return {
    cwd,
    pathToClaudeCodeExecutable: cliPath,
    env: { ...process.env },
    settingSources: [],
    tools: ALLOWED_BUILTIN_TOOLS,
    disallowedTools: DISALLOWED_LOCAL_TOOLS,
    allowedTools: ['mcp__employee_mac__*', ...ALLOWED_BUILTIN_TOOLS],
    mcpServers: {},
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    includePartialMessages: true,
    abortController,
    stderr,
    canUseTool: async (toolName, input) => isAllowedEmployeeTool(toolName)
      ? { behavior: 'allow', updatedInput: input }
      : { behavior: 'deny', message: 'Use the paired workspace tools (mcp__employee_mac__*) or allowed orchestration/web tools.' },
    ...(isNew ? { sessionId } : { resume: sessionId }),
    ...(model && model !== 'default' ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

// The owner's personal environment: same launcher, settings, skills, MCP and
// permission behaviour as the owner's VS Code / personal web sessions.
export function personalOptions({ cwd, cliPath, sessionId, isNew, model, effort, abortController, stderr }) {
  return {
    cwd,
    pathToClaudeCodeExecutable: cliPath,
    env: { ...process.env },
    tools: { type: 'preset', preset: 'claude_code' },
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    settingSources: ['user', 'project', 'local'],
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    includePartialMessages: true,
    abortController,
    stderr,
    ...(isNew ? { sessionId } : { resume: sessionId }),
    ...(model && model !== 'default' ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
});

// Fake engine: writes Claude-Code-shaped transcript lines and yields SDK-shaped
// messages. Prompt keywords: "fail" → DEVICE_OFFLINE before output,
// "slow" → long run, "image" → a tool result with an image.
// Prompts that carry a uuid (send while running) get the CLI 2.1.325 behaviour
// instead: command_lifecycle frames, prompts arriving mid-turn are folded in at
// the next tool boundary (a queued_command attachment line), prompts arriving
// as the turn finishes run as the next turn, interrupt({cancelQueued}) cancels
// what is still queued.
export function fakeEngine({ projectsDir, delayMs = 40, steer = false }) {
  return {
    name: 'fake',
    createQuery({ prompt, options }) {
      return steer ? steerFakeQuery({ prompt, options, projectsDir, delayMs }) : classicFakeQuery({ prompt, options, projectsDir, delayMs });
    },
  };
}

function steerFakeQuery({ prompt, options, projectsDir, delayMs }) {
  const sessionId = options.sessionId || options.resume;
  const file = path.join(projectsDir, sessionId + '.jsonl');
  fs.mkdirSync(projectsDir, { recursive: true });
  const signal = options.abortController?.signal;
  let parent = null;
  const write = obj => {
    const line = { parentUuid: parent, isSidechain: false, sessionId, timestamp: new Date().toISOString(), ...obj };
    parent = line.uuid || parent;
    fs.appendFileSync(file, JSON.stringify(line) + '\n');
  };
  // Output channel: the input reader and the turn loop both produce messages.
  const out = [];
  let wake = null;
  let ended = false;
  const emit = message => { out.push(message); const w = wake; wake = null; w?.(); };
  const queue = [];               // prompts received, not taken yet
  let inputDone = false;
  let interrupted = false;
  let notify = null;              // the turn loop waits for input here
  const textOf = input => { const c = input.message.content; return typeof c === 'string' ? c : (c.find(p => p.type === 'text')?.text || ''); };
  const lifecycle = (input, state) => input.uuid && emit({ type: 'command_lifecycle', command_uuid: input.uuid, state, uuid: randomUUID(), session_id: sessionId });
  (async () => {
    for await (const input of prompt) {
      queue.push(input);
      lifecycle(input, 'queued');
      const n = notify; notify = null; n?.();
    }
    inputDone = true;
    const n = notify; notify = null; n?.();
  })();
  const nextInput = () => new Promise(resolve => {
    const take = () => { if (queue.length) resolve(queue.shift()); else if (inputDone) resolve(null); else notify = take; };
    take();
  });
  const say = (apiId, text) => {
    const uuid = randomUUID();
    const message = { id: apiId, role: 'assistant', content: [{ type: 'text', text }] };
    write({ type: 'assistant', uuid, message });
    emit({ type: 'assistant', uuid, message, parent_tool_use_id: null, session_id: sessionId });
  };
  (async () => {
    let first = true;
    try {
      for (;;) {
        const input = await nextInput();
        if (!input) break;
        const text = textOf(input);
        if (/fail/.test(text)) {
          options.stderr?.('DEVICE_OFFLINE: The workspace execution device is offline\n');
          throw new Error('Claude Code process exited with code 75');
        }
        lifecycle(input, 'started');
        if (first) { emit({ type: 'system', subtype: 'init', session_id: sessionId, model: options.model || 'default' }); first = false; }
        write({ type: 'user', uuid: input.uuid || randomUUID(), message: { role: 'user', content: input.message.content } });
        const taken = [input];
        const apiId = 'msg_' + randomUUID().slice(0, 8);
        emit({ type: 'stream_event', event: { type: 'message_start', message: { id: apiId } }, session_id: sessionId });
        const reply = '好的，我来处理：' + text.slice(0, 40);
        for (const piece of reply.match(/.{1,6}/gs) || []) {
          if (interrupted) break;
          await sleep(delayMs, signal);
          emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: piece } }, session_id: sessionId });
        }
        say(apiId, reply);
        const toolId = 'toolu_' + randomUUID().slice(0, 8);
        const toolUuid = randomUUID();
        const toolMessage = { id: apiId, role: 'assistant', content: [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'sleep 1 && ls' } }] };
        write({ type: 'assistant', uuid: toolUuid, message: toolMessage });
        emit({ type: 'assistant', uuid: toolUuid, message: toolMessage, parent_tool_use_id: null, session_id: sessionId });
        const steps = /slow/.test(text) ? 60 : 8;
        for (let i = 0; i < steps && !interrupted; i++) await sleep(delayMs * 3, signal);
        const resultUuid = randomUUID();
        const resultMessage = { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: [{ type: 'text', text: 'total 0' }], is_error: false }] };
        write({ type: 'user', uuid: resultUuid, message: resultMessage });
        emit({ type: 'user', uuid: resultUuid, message: resultMessage, parent_tool_use_id: null, session_id: sessionId });
        if (interrupted) {
          interrupted = false;
          emit({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sessionId });
          for (const item of taken) lifecycle(item, 'cancelled');
          continue;
        }
        // Tool boundary: fold in what arrived meanwhile, like the CLI.
        const folded = queue.splice(0);
        for (const item of folded) {
          lifecycle(item, 'started');
          write({ type: 'attachment', uuid: randomUUID(), attachment: { type: 'queued_command', prompt: item.message.content, source_uuid: item.uuid, commandMode: 'prompt', origin: item.origin } });
          taken.push(item);
        }
        const doneId = 'msg_' + randomUUID().slice(0, 8);
        say(doneId, folded.length ? '完成。也看到了你的补充：' + folded.map(textOf).join('；').slice(0, 60) : '完成。');
        for (const item of taken) if (item !== input) lifecycle(item, 'completed');
        emit({ type: 'result', subtype: 'success', is_error: false, result: '完成。', session_id: sessionId });
        lifecycle(input, 'completed');
      }
    } catch (error) {
      if (error?.name !== 'AbortError') emit({ type: '__error', error });
    } finally {
      ended = true;
      const w = wake; wake = null; w?.();
    }
  })();
  async function* run() {
    for (;;) {
      if (out.length) {
        const message = out.shift();
        if (message.type === '__error') throw message.error;
        yield message;
        continue;
      }
      if (ended) return;
      await new Promise(resolve => { wake = resolve; });
    }
  }
  const iterator = run();
  return {
    [Symbol.asyncIterator]() { return iterator; },
    next: () => iterator.next(),
    async interrupt(opts) {
      interrupted = true;
      const cancelled = [];
      if (opts?.cancelQueued) for (const item of queue.splice(0)) { lifecycle(item, 'cancelled'); if (item.uuid) cancelled.push(item.uuid); }
      return { still_queued: [], ...(opts?.cancelQueued ? { cancelled } : {}) };
    },
    close() { inputDone = true; ended = true; const w = wake; wake = null; w?.(); },
  };
}

function classicFakeQuery({ prompt, options, projectsDir, delayMs }) {
  {
    {
      const sessionId = options.sessionId || options.resume;
      const file = path.join(projectsDir, sessionId + '.jsonl');
      fs.mkdirSync(projectsDir, { recursive: true });
      let interrupted = false;
      const signal = options.abortController?.signal;
      let parent = null;
      const write = obj => {
        const line = { parentUuid: parent, isSidechain: false, sessionId, timestamp: new Date().toISOString(), ...obj };
        parent = line.uuid || parent;
        fs.appendFileSync(file, JSON.stringify(line) + '\n');
      };
      async function* run() {
        let first = true;
        for await (const input of prompt) {
          const content = input.message.content;
          const text = typeof content === 'string' ? content : (content.find(p => p.type === 'text')?.text || '');
          if (/fail/.test(text)) {
            options.stderr?.('DEVICE_OFFLINE: The workspace execution device is offline\n');
            throw new Error('Claude Code process exited with code 75');
          }
          if (first) { yield { type: 'system', subtype: 'init', session_id: sessionId, model: options.model || 'default' }; first = false; }
          write({ type: 'user', uuid: randomUUID(), message: { role: 'user', content } });
          const apiId = 'msg_' + randomUUID().slice(0, 8);
          yield { type: 'stream_event', event: { type: 'message_start', message: { id: apiId } }, session_id: sessionId };
          const reply = '好的，我来处理：' + text.slice(0, 40);
          for (const piece of reply.match(/.{1,6}/gs) || []) {
            if (interrupted) break;
            await sleep(delayMs, signal);
            yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: piece } }, session_id: sessionId };
          }
          const textUuid = randomUUID();
          const textMessage = { id: apiId, role: 'assistant', content: [{ type: 'text', text: reply }] };
          write({ type: 'assistant', uuid: textUuid, message: textMessage });
          yield { type: 'assistant', uuid: textUuid, message: textMessage, parent_tool_use_id: null, session_id: sessionId };
          const toolId = 'toolu_' + randomUUID().slice(0, 8);
          const toolUuid = randomUUID();
          const toolMessage = { id: apiId, role: 'assistant', content: [{ type: 'tool_use', id: toolId, name: 'mcp__employee_mac__run_command', input: { command: 'ls -la' } }] };
          write({ type: 'assistant', uuid: toolUuid, message: toolMessage });
          yield { type: 'assistant', uuid: toolUuid, message: toolMessage, parent_tool_use_id: null, session_id: sessionId };
          const steps = /slow/.test(text) ? 50 : 3;
          for (let i = 0; i < steps && !interrupted; i++) await sleep(delayMs * 3, signal);
          const resultUuid = randomUUID();
          const resultContent = [{ type: 'text', text: 'total 0\ndrwx------ 2 user staff 64 .' }];
          if (/image/.test(text)) resultContent.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' } });
          const resultMessage = { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: resultContent, is_error: false }] };
          write({ type: 'user', uuid: resultUuid, message: resultMessage });
          yield { type: 'user', uuid: resultUuid, message: resultMessage, parent_tool_use_id: null, session_id: sessionId };
          if (interrupted) {
            yield { type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sessionId };
            interrupted = false;
            continue;
          }
          const doneUuid = randomUUID();
          const doneMessage = { id: 'msg_' + randomUUID().slice(0, 8), role: 'assistant', content: [{ type: 'text', text: '完成。' }] };
          write({ type: 'assistant', uuid: doneUuid, message: doneMessage });
          yield { type: 'assistant', uuid: doneUuid, message: doneMessage, parent_tool_use_id: null, session_id: sessionId };
          yield { type: 'result', subtype: 'success', is_error: false, result: '完成。', session_id: sessionId };
        }
      }
      const iterator = run();
      return {
        [Symbol.asyncIterator]() { return iterator; },
        async interrupt() { interrupted = true; },
      };
    }
  }
}
