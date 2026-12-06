# Workspace v2 protocol (server ⇄ web)

The browser loads everything from the employee workspace origin
`https://w-<workspaceId>.cockpit.example.com/`. The auth gateway authenticates the
workspace cookie and proxies every path (except blocked prefixes) to the
per-employee workspace server in the remote server. The server itself trusts its Unix
socket; it never sees cookies. All API paths are under `/api/v2/`.
Static files: `/` and any non-`/api/`, non-`/ws` path serves the SPA
(`index.html` with `Cache-Control: no-store`, hashed `/assets/*` immutable).

When The auth gateway decides the login has ended, any API request returns HTTP 401
JSON and a page reload is answered with a 303 to the company portal. The web
client therefore treats **401 on any API call** as "login expired": show a
short notice and `location.reload()` once.

All JSON errors: `{ "error": { "code": "SOME_CODE", "message": "中文说明" } }`.

## Data shapes

```ts
type Model = { value: string; displayName: string; description: string;
               efforts: string[] /* e.g. ["low","medium","high","xhigh","max"], may be [] */ };

type SessionSummary = {
  id: string;            // Claude session UUID
  title: string;         // custom name, else first user prompt (≤80 chars), else "新对话"
  createdAt: string;     // ISO
  updatedAt: string;     // ISO (file mtime or last run)
  sizeBytes: number;
  archived: boolean;     // set by hand, else true when the first user prompt starts with "[自动]"
                         // (conversations the owner's automations start); PATCH archived:false keeps one listed
  running: boolean;      // a run is active right now
  model?: string; effort?: string;   // last used
};

type ImageRef = string;  // opaque; fetch with GET /api/v2/images/<ref>

type Block =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown; inputTruncated?: boolean }
  | { type: 'tool_result'; toolUseId: string; isError: boolean;
      content: Array<{ type: 'text'; text: string; truncated?: boolean }
                   | { type: 'image'; ref: ImageRef | null; mediaType: string }> }
  | { type: 'image'; ref: ImageRef | null; mediaType: string }
  | { type: 'notice'; text: string };   // e.g. "上下文已压缩", "已中断"

type Message = {
  id: string;            // transcript uuid (stable; same id for history and live)
  role: 'user' | 'assistant' | 'system';
  ts: string;            // ISO
  apiMessageId?: string; // assistant lines that belong to one API message share this
  blocks: Block[];
};
```

Notes for rendering:
- Claude Code writes one transcript line per content block, so several
  consecutive assistant `Message`s may share `apiMessageId`. Render
  consecutive assistant messages as one assistant turn.
- A `tool_result` block (inside a `role:'user'` message) belongs to the
  `tool_use` block with the same id; render it attached to that tool row,
  not as a user bubble. A user message whose blocks are only tool_results is
  not a user bubble.
- Tool names look like `mcp__employee_mac__read_file`; display the suffix
  (`read_file`, `run_command`, `write_file`, `list_directory`, `read_image`,
  `stat_file`, `make_directory`, `rename_entry`, `delete_entry`, `job_status`,
  `cancel`, `device_info`) with Chinese labels: 读取文件, 运行命令, 写入文件,
  查看目录, 查看图片, 查看文件信息, 新建文件夹, 重命名, 删除, 查看命令进度,
  取消命令, 查看电脑信息. Show the key argument (path / command) inline.

## HTTP

| Method & path | Body / query | Response |
| --- | --- | --- |
| GET `/api/v2/bootstrap` | | `{ protocol: 1, workspaceId, portalUrl, models: Model[], defaults: { model, effort, rev? }, limits: { maxUploadBytes, maxImageEdge }, features: { notes, edit, steer, dsh, agy }, workFolder? }` (`workFolder`: absolute Mac work folder — owner mode, and employees with editing (2026-11-15, the paired Mac's folder); `notes` owner only; `steer`: send while running goes straight into the running process; `dsh`: DSH models and conversations are available, see "DSH"; `agy`: Antigravity models and conversations are available, see "Antigravity"; `defaults.rev` (owner mode, 2026-11-20): names the owner's configured default from claude-vps-bridge's `runtime-defaults.json`, e.g. `opus/xhigh` — when it differs from the one the browser saw last, the browser drops its remembered pick for new chats once) |
| GET `/api/v2/status` | | `{ mac: { online: boolean, label?: string }, dsh?: { online: boolean, reason?: 'offline' \| 'auth' }, agy?: { online: boolean, reason?: 'offline' \| 'auth' \| 'hub' }, checkedAt }` (poll every 20 s while visible; `dsh` / `agy` only when configured; `agy.reason: 'hub'` = the Mac answers but no Antigravity is running) |
| POST `/api/v2/sessions/:id/queue` | `{ action: 'clear' }` or `{ remove: itemId }` (DSH sessions only) | `{ removed }` — drops prompts waiting in DSH's own queue |
| GET `/api/v2/sessions` | `?archived=1` to include archived | `{ sessions: SessionSummary[] }` newest first |
| PATCH `/api/v2/sessions/:id` | `{ title?: string, archived?: boolean }` | `{ session: SessionSummary }` |
| GET `/api/v2/sessions/:id/messages` | `?limit=60&before=<cursor>` (omit `before` for the newest page) | `{ items: Message[] /* oldest→newest */, before: string \| null /* cursor for the previous (older) page, null = start reached */ }` |
| GET `/api/v2/images/:ref` | | image bytes, correct Content-Type, cacheable |
| POST `/api/v2/uploads` | JSON `{ name, mediaType, dataBase64 }` (≤ limits.maxUploadBytes after decoding) | `{ upload: { id, kind: 'image' \| 'file', name, size, mediaType, macPath?: string } }` |
| GET `/api/v2/files` | `?path=.` (relative to the Mac work folder) | `{ path, parent: string \| null, entries: [{ name, kind: 'file' \| 'directory', size }] }` |
| GET `/api/v2/files/content` | `?path=…` (relative, or an absolute path inside the work folder; personal mode also reads absolute paths under `V2_EXTRA_READ_ROOTS`) | raw bytes (≤ 8 MB) with Content-Type; `&download=1` adds Content-Disposition |
| GET `/api/v2/notes` | `?path=…` of a `.md` file (personal mode only, otherwise 404) | `{ path (absolute), notes: [{ id, start, end, text, note, style: 'marker' \| 'thought', section, createdAt, updatedAt }] }` |
| POST `/api/v2/notes` | `{ path, title?, upsert?: note, upserts?: note[], remove?: id }` (personal mode only); all idempotent, so the web retries them; one invalid note refuses the whole request | same as GET; stored as `<work folder>/.cc-notes/<sha1(path)[:20]>.json` |
| POST `/api/v2/files/content` | `{ path, text, baseSha256 }` (`features.edit`: owner, and since 2026-11-15 employees through their Mac connector): a `.md` inside the work folder, `baseSha256` = SHA-256 of the bytes the page started from | `{ path, sha256, size, unchanged? }`; 409 `FILE_CHANGED` when the file no longer matches (nothing written); 403 `READ_ONLY` outside the work folder or under `.cc-notes/`; 404 `FILE_GONE`. The replaced version is kept first as `.cc-notes/versions/<sha1(path)[:20]>__<time>__<file name>` (newest 30 per file) and the file is replaced by rename; its permissions are restored right after the answer |

Uploads: the client downsizes images before upload (canvas; long edge ≤
`limits.maxImageEdge`, JPEG quality 0.85 unless the source is a small PNG ≤ 300 KB).
Non-image files are saved on the employee's Mac by the server; `macPath` is
where. Uploads are referenced from a `send` by id.

POST requests must be same-origin `fetch` with `Content-Type: application/json`
(The auth gateway checks Origin on unsafe methods).

## WebSocket `/ws` (JSON text frames)

URL: `wss://<same host>/ws?v=2` (the server refuses `/ws` without `v=2`; that
is how old CloudCLI tabs are told apart and pushed to reload). On start the
client unregisters any leftover service worker (no reload).

### Client → server

```ts
{ type: 'hello', protocol: 1, subscriptions: Array<{ sessionId: string; runId?: string; afterSeq?: number }> }
{ type: 'subscribe', sessionId: string, runId?: string, afterSeq?: number }
{ type: 'unsubscribe', sessionId: string }
{ type: 'send', clientSendId: string /* uuid, reused on retry */, sessionId: string | null /* null = new chat */,
  text: string, uploads: string[] /* upload ids */, model: string, effort?: string }
{ type: 'stop', sessionId: string }
{ type: 'ping', t: number }
```

Send `hello` immediately after every (re)connect, listing the session the
user is looking at plus any session with a run it knows about, each with the
last `seq` it has rendered for that `runId`.

### Server → client

```ts
{ type: 'welcome', protocol: 1, serverStartedAt: string, runs: RunState[] }
{ type: 'pong', t: number }
{ type: 'send_ack', clientSendId, ok: true, sessionId: string, runId: string, queued: boolean }
{ type: 'send_ack', clientSendId, ok: false, code: string, message: string }
{ type: 'run_event', sessionId, runId, seq: number | null, event: RunEvent }   // seq null = live-only (delta)
{ type: 'runs', runs: RunState[] }          // whenever any run starts/ends
{ type: 'sessions_changed' }                // refetch the session list
{ type: 'session_append', sessionId, messages: Message[], resync?: true }   // see "Other windows" below
{ type: 'session_host', sessionId, host: HostState | null }                // owner workspace only
{ type: 'bye', reason: 'restarting' }       // server is shutting down; reconnect with backoff
{ type: 'error', code, message }

type RunState = { sessionId: string; runId: string; state: 'starting' | 'running' | 'stopping';
                  startedAt: string; lastSeq: number };

type RunEvent =
  | { kind: 'run_started'; ts: string; text: string; uploads: Array<{ name: string; kind: string }>; clientSendId?: string }
  | { kind: 'user_input'; ts: string; text: string; uploads: Array<{ name: string; kind: string }>;
      clientSendId?: string; uuid?: string; pending?: true } // a follow-up entered the running process; render as a user bubble (pending = not seen yet)
  | { kind: 'input_state'; uuid: string; clientSendId?: string; first?: true;
      state: 'delivered' | 'cancelled' | 'lost'; text?: string; uploads?: Array<{ name: string; kind: string }> } // first = the run's opening prompt
  | { kind: 'message'; message: Message }          // complete message (also in transcript)
  | { kind: 'delta'; apiMessageId: string | null; text: string }   // streaming text, not persisted
  | { kind: 'status'; text: string }               // e.g. "正在连接你的 Mac"
  | { kind: 'run_finished'; ts: string; outcome: 'completed' | 'stopped' | 'error' | 'interrupted';
      error?: { code: string; message: string };
      retryText?: string };   // present when the run failed before Claude produced anything:
                              // the prompt never reached Claude — put this text back into the
                              // composer and offer 「重新发送」 instead of 「继续」.
```

While a run is active, `GET …/messages` (newest page, no `before`) omits
transcript lines written at/after the run's start; the run's own events
(run_started text, user_input, message) supply them. So: history page +
replayed run events never overlap; after `run_finished` refetch the newest
page and drop the live items.

`send_ack` with `ok:true` is sent once the server accepted the request and
assigned (or confirmed) the session id. Re-sending the same `clientSendId`
returns the same ack without starting a second run. If a run is already
active in that session, the message is queued in the workspace service and
starts when the current run ends (`queued: true`) — unless the server has
`features.steer` (owner and employees, 2026-11-15; off with `V2_STEER=0`): then it goes straight into the running
process, acknowledged `queued: false, steered: true` and shown by a `user_input`
event with `clientSendId` and `pending: true` (render it at once, tagged "not seen
yet"). An `input_state` event follows: `delivered` (the model took it into the
turn: drop the tag), or `cancelled` / `lost` (it never reached the model — stop,
failure: remove the bubble and put `text` back into the composer). Stop cancels
every prompt the model has not seen yet. A prompt sent during the short wait
after a reply joins the same process too. Each user turn gets a fresh
Claude process that resumes the same conversation and reads the current
credential. The queued acknowledgement names the current run; the later
`run_started.clientSendId` identifies the queued message that actually starts.
Background work: when a turn ends while the Claude process still has background
tasks, the run stays open (a `status` event says how many are left); the turns
those tasks trigger stream into the same run, and a message sent meanwhile is
fed into the same process, acknowledged with `queued: false` and shown via a
`user_input` event. The run finishes once a turn ends with no background task
left (or the CLI reports idle / the grace and safety timers expire).
OAuth authentication failures terminate the failed run and do not automatically
submit queued messages. Clients keep those messages and attachments available
for an explicit retry.

Replay: on `hello`/`subscribe` for a session with an active (or just
finished, < 10 min) run, the server sends every persisted `run_event` with
`seq > afterSeq` for that run (all of them if `runId` differs or is
missing), then live events. Live and replayed `message` events carry the
same `Message.id` as the transcript; the client de-duplicates by id. After
`run_finished`, the client should refetch the newest history page and
replace its live items (the transcript is the source of truth).

Other windows (2026-11-04): a conversation can also be driven from VS Code
(the session host shares one Claude process between windows) or continue on
its own when background work returns. Those turns never pass through this
server's runs. For every session a client is subscribed to, the server follows
the transcript file from the end of what the history API has indexed and sends
each new complete line as `session_append` — the same `Message` shape, ids and
image refs as `GET …/messages` (sidechain / meta lines filtered the same way).
Lines this server's own runs already sent as `message` events (same id) and
this server's own prompts (shown from `run_started` / `user_input`) are left
out; while a run of ours is active a line waits ~2 s before it is sent. The
client merges by id, in time order, under the same stick-to-bottom rule as
live messages, and keeps appended items newer than a refetched newest page.
`resync: true` (the file was replaced or truncated) means "refetch the newest
page". Unsubscribed sessions are not followed.

```ts
type HostState = { busy: boolean; turnOpen: boolean; backgroundTasks: number;
                   windows: string[] /* origins attached now: 'vscode' | 'web' | 'other' */ };
```
`session_host` (owner workspace only) reports the session host's registry
for a subscribed session whenever it changes, and once on subscribe if a host
is live; `null` = no live host. The client shows 「电脑上正在回复…」 (busy, a
`vscode` window attached), 「Claude 正在后台接着回复…」 (busy, no VS Code) or
「后台还有 N 个任务在跑」 while it has no run of its own in that session.

Liveness: the client sends `ping` every 15 s; if no frame at all arrives
for 25 s, it closes and reconnects. Reconnect backoff 1 s → 2 → 4 → 8 → 16 →
30 s (±20 % jitter); reset after a connection that stayed up 30 s;
reconnect immediately on `visibilitychange` → visible and on `online`.
When the socket closes without ever opening, `GET /api/v2/status`; a 401
means the login ended (reload once).

## Error codes (send_ack / run_finished.error / HTTP)

| code | 中文提示 |
| --- | --- |
| DEVICE_OFFLINE | 你的 Mac 离线了。请确认 Mac 开机联网、连接器在运行，再发一次。 |
| RUNTIME_BUSY | 同时运行的任务已满，稍等一会儿再发。 |
| CAPACITY_UNAVAILABLE | 服务器内存暂时不够，稍等一会儿再发。 |
| AUTH_UNAVAILABLE | 公司的 Claude 登录暂时不可用，请联系管理员。 |
| AUTH_EXPIRED | 本轮登录凭据已失效，任务已停止。请在当前对话继续；若仍失败，请联系管理员。 |
| SERVER_RESTARTED | 服务重启，这次任务中断了。可以点「继续」接着做。 |
| UPLOAD_TOO_LARGE | 文件太大（上限 N MB）。 |
| INVALID_REQUEST | 请求格式不对，请刷新页面再试。 |
| RUN_FAILED | 任务出错了：<message> |

## DSH (owner mode, 2026-11-15)

DSH (DeepSeek Harness) runs on the host machine; the server reaches its
dsh-cc-bridge through a reverse tunnel (`V2_DSH_URL`, default
`http://127.0.0.1:18680`) with the token in `V2_DSH_TOKEN_FILE` (default
`~/.config/workspace-v2/dsh-bridge.token`; DSH is off when the file is missing).

- Models: `bootstrap.models` also lists DSH models, value `dsh:<model>`,
  `engine: 'dsh'`, efforts `off | low | high | max`. A new chat sent with a DSH
  model becomes a DSH conversation; its id is DSH's `session-<uuid>` (Claude
  conversations keep plain UUIDs). Existing conversations keep their engine.
- Sessions: `SessionSummary.engine: 'dsh'` (+ `cwd`). Titles are DSH's own;
  `PATCH title` renames in DSH. Archive is cc-only. Subagent, blank and empty
  conversations are left out.
- Messages: same `Message`/`Block` shapes; ids `dsh-<seq>`; `before` is a DSH seq.
  Images DSH stored are shown as placeholders (`ref: null`).
- Sending, send-while-running (DSH "steer"), stop, replay and errors work exactly
  like Claude runs (same frames). Pictures are saved to the Mac work folder
  (`附件/<date>/`) and the prompt names the file. Errors: `DSH_OFFLINE`,
  `DSH_AUTH`, `DSH_MIGRATE`.
- `session_host` for a DSH conversation: `{ busy, turnOpen, backgroundTasks: 0,
  windows: ['dsh'], engine: 'dsh', queued, queuedItems }` — `busy` when DSH is
  replying to another window (the VS Code panel); `queued` = prompts waiting in
  DSH's own queue, which run one by one the next time DSH wakes up.
- Old-format DSH conversations (`formatStatus: migration-required`) are read but
  never followed (following one makes DSH upgrade it in place).

## Antigravity (owner mode, 2026-11-21)

Antigravity (反重力, Google's agent with the Gemini models) runs on the owner's
Mac. The server reaches `8-Tools/agy-cc-bridge` through its own reverse tunnel
(`V2_AGY_URL`, default `http://127.0.0.1:18681`) with the token in
`V2_AGY_TOKEN_FILE` (default `~/.config/workspace-v2/agy-bridge.token`;
Antigravity is off when the file is missing). The bridge drives the hub the VS
Code Antigravity panel uses, so conversations are the same ones the panel shows.

- Models: `bootstrap.models` also lists Antigravity model families, value
  `agy:<family>` (e.g. `agy:gemini-4-neon`), `engine: 'agy'`, efforts = the
  family's thinking levels (`low | medium | high | xhigh`). A new chat sent with
  one becomes an Antigravity conversation with id `agy-<uuid>` (the uuid is the
  hub's own conversation id, chosen by cc).
- Sessions: `SessionSummary.engine: 'agy'` (+ `cwd`). Titles are the hub's;
  `PATCH title` and archive are cc-only. Subagent conversations and the agy
  command-line runs (another data folder) are left out.
- Messages: same `Message`/`Block` shapes, built from the hub's transcript; ids
  `agy-<step>`; `before` is a step index. Pictures show through `/api/v2/images/a.<uuid>.<step>.<n>`
  (read from the Mac on demand).
- Sending, send-while-running (the hub's NEXT_INVOCATION delivery), stop, replay
  and errors work like Claude runs (same frames). Pictures go to Antigravity
  with the prompt. Errors: `AGY_OFFLINE`, `AGY_AUTH`, `AGY_HUB_DOWN` (no
  Antigravity running on the Mac), `AGY_STALLED`.
- `session_host` for an Antigravity conversation: `{ busy, turnOpen,
  backgroundTasks: 0, windows: ['agy'], engine: 'agy' }` — `busy` while the
  hub runs it for another window (the VS Code panel) or background work.
