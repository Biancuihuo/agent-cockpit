// Shapes from PROTOCOL.md (server ⇄ web, protocol 1).

export type Engine = 'claude' | 'dsh' | 'agy';

export type Model = {
  value: string;
  displayName: string;
  description: string;
  efforts: string[];
  /** 'dsh' = DeepSeek Harness on the owner's Mac (value starts with "dsh:"); 'agy' = Antigravity ("agy:"); absent = Claude. */
  engine?: Engine;
};

export type Bootstrap = {
  protocol: number;
  workspaceId: string;
  portalUrl: string;
  models: Model[];
  /**
   * rev (owner workspace) names the owner's configured default; when it changes, the browser's
   * remembered pick for new chats is dropped once so the new default shows up.
   */
  defaults: { model: string; effort?: string; rev?: string };
  limits: { maxUploadBytes: number; maxImageEdge: number };
  /**
   * notes: the reader can keep highlights and thoughts; edit: a double-tap edits
   * the Markdown and saves it to the Mac (both owner workspace only).
   * steer: a message sent while Claude is working goes straight into the running
   * process (shown at once, tagged until Claude has seen it) instead of waiting.
   */
  features?: { notes?: boolean; edit?: boolean; steer?: boolean; dsh?: boolean; agy?: boolean };
  /** Absolute path of the Mac work folder (owner workspace): only files inside it can be edited. */
  workFolder?: string;
};

/** A highlight (marker) or a thought on a Markdown file, as stored by /api/v2/notes. */
export type DocNote = {
  id: string;
  start: number;
  end: number;
  text: string;
  note?: string;
  style: 'marker' | 'thought';
  section?: string;
  createdAt?: number;
  updatedAt?: number;
};

export type NoteOp = { path: string; title?: string; upsert?: DocNote; upserts?: DocNote[]; remove?: string };

export type SavedFile = { path: string; sha256: string; size: number; unchanged?: boolean };

export type DshStatus = { online: boolean; reason?: 'offline' | 'auth' };
/** Antigravity on the Mac: reason 'hub' = the bridge answers but no Antigravity (VS Code / desktop app) is running. */
export type AgyStatus = { online: boolean; reason?: 'offline' | 'auth' | 'hub' };
export type MacStatus = { mac: { online: boolean; label?: string }; dsh?: DshStatus; agy?: AgyStatus; checkedAt: string };

export type SessionSummary = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  sizeBytes: number;
  archived: boolean;
  running: boolean;
  model?: string;
  effort?: string;
  /** 'dsh' = a DeepSeek Harness conversation (id "session-<uuid>"); absent = Claude. */
  engine?: Engine;
  /** DSH: the conversation's working folder on the Mac. */
  cwd?: string;
};

export type ImageRef = string;

export type TextBlock = { type: 'text'; text: string };
export type ThinkingBlock = { type: 'thinking'; text: string };
export type ToolUseBlock = { type: 'tool_use'; id: string; name: string; input: unknown; inputTruncated?: boolean };
export type ImageBlock = { type: 'image'; ref: ImageRef | null; mediaType: string };
export type ToolResultContent =
  | { type: 'text'; text: string; truncated?: boolean }
  | { type: 'image'; ref: ImageRef | null; mediaType: string };
export type ToolResultBlock = {
  type: 'tool_result';
  toolUseId: string;
  isError: boolean;
  content: ToolResultContent[];
};
export type NoticeBlock = { type: 'notice'; text: string };

export type Block = TextBlock | ThinkingBlock | ToolUseBlock | ToolResultBlock | ImageBlock | NoticeBlock;

export type Message = {
  id: string;
  role: 'user' | 'assistant' | 'system';
  ts: string;
  apiMessageId?: string;
  blocks: Block[];
};

export type MessagesPage = { items: Message[]; before: string | null };

export type Upload = {
  id: string;
  kind: 'image' | 'file';
  name: string;
  size: number;
  mediaType: string;
  macPath?: string;
};

export type FileEntry = { name: string; kind: 'file' | 'directory'; size: number };
export type FileListing = { path: string; parent: string | null; entries: FileEntry[] };

export type RunState = {
  sessionId: string;
  runId: string;
  state: 'starting' | 'running' | 'stopping';
  startedAt: string;
  lastSeq: number;
};

export type RunUploadInfo = { name: string; kind: string };

/** The session host's state for a conversation (owner workspace): another window may be replying. */
export type HostState = {
  busy: boolean;
  turnOpen: boolean;
  backgroundTasks: number;
  /** Origins of the windows attached right now, e.g. ['vscode', 'web']; ['dsh'] for DSH conversations. */
  windows: string[];
  engine?: Engine;
  /** DSH: prompts waiting in DSH's own queue (they run one by one at its next wake-up). */
  queued?: number;
  queuedItems?: { id: string; text: string }[];
};

export type RunOutcome = 'completed' | 'stopped' | 'error' | 'interrupted';

export type RunEvent =
  | { kind: 'run_started'; ts: string; text: string; uploads: RunUploadInfo[]; clientSendId?: string }
  | {
      kind: 'user_input';
      ts: string;
      text: string;
      uploads: RunUploadInfo[];
      /** Set by servers with send-while-running: which send this is, and that Claude has not seen it yet. */
      clientSendId?: string;
      uuid?: string;
      pending?: boolean;
    }
  /**
   * What became of a prompt sent while running: delivered = Claude took it into
   * the turn; cancelled / lost = it never reached Claude (stop, failure) and its
   * text comes back to the composer. first = the run's own opening prompt.
   */
  | {
      kind: 'input_state';
      uuid: string;
      clientSendId?: string;
      first?: boolean;
      state: 'delivered' | 'cancelled' | 'lost';
      text?: string;
      uploads?: RunUploadInfo[];
    }
  | { kind: 'message'; message: Message }
  | { kind: 'delta'; apiMessageId: string | null; text: string }
  | { kind: 'status'; text: string }
  | {
      kind: 'run_finished';
      ts: string;
      outcome: RunOutcome;
      error?: { code: string; message: string };
      retryText?: string;
    };

export type Subscription = { sessionId: string; runId?: string; afterSeq?: number };

export type ClientFrame =
  | { type: 'hello'; protocol: 1; subscriptions: Subscription[] }
  | { type: 'subscribe'; sessionId: string; runId?: string; afterSeq?: number }
  | { type: 'unsubscribe'; sessionId: string }
  | {
      type: 'send';
      clientSendId: string;
      sessionId: string | null;
      text: string;
      uploads: string[];
      model: string;
      effort?: string;
    }
  | { type: 'stop'; sessionId: string }
  | { type: 'ping'; t: number };

export type ServerFrame =
  | { type: 'welcome'; protocol: number; serverStartedAt: string; runs: RunState[] }
  | { type: 'pong'; t: number }
  | { type: 'send_ack'; clientSendId: string; ok: true; sessionId: string; runId: string; queued: boolean; steered?: boolean }
  | { type: 'send_ack'; clientSendId: string; ok: false; code: string; message: string }
  | { type: 'run_event'; sessionId: string; runId: string; seq: number | null; event: RunEvent }
  | { type: 'runs'; runs: RunState[] }
  | { type: 'sessions_changed' }
  /** Lines another window (VS Code, a background turn) wrote to a subscribed session; resync = reload the newest page. */
  | { type: 'session_append'; sessionId: string; messages: Message[]; resync?: boolean }
  | { type: 'session_host'; sessionId: string; host: HostState | null }
  | { type: 'bye'; reason: string }
  | { type: 'error'; code: string; message: string };
