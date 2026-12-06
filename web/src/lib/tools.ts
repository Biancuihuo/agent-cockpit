// Tool display: Chinese labels, icon kind and the key argument shown inline.

export type ToolIcon = 'file' | 'terminal' | 'folder' | 'image' | 'edit' | 'info' | 'trash' | 'search' | 'web' | 'task' | 'tool';

const MAC_TOOLS: Record<string, [string, ToolIcon]> = {
  read_file: ['读取文件', 'file'],
  run_command: ['运行命令', 'terminal'],
  write_file: ['写入文件', 'edit'],
  list_directory: ['查看目录', 'folder'],
  read_image: ['查看图片', 'image'],
  stat_file: ['查看文件信息', 'info'],
  make_directory: ['新建文件夹', 'folder'],
  rename_entry: ['重命名', 'edit'],
  delete_entry: ['删除', 'trash'],
  job_status: ['查看命令进度', 'terminal'],
  cancel: ['取消命令', 'terminal'],
  device_info: ['查看电脑信息', 'info'],
};

const BUILTIN_TOOLS: Record<string, [string, ToolIcon]> = {
  Bash: ['运行命令', 'terminal'],
  Read: ['读取文件', 'file'],
  Write: ['写入文件', 'edit'],
  Edit: ['编辑文件', 'edit'],
  MultiEdit: ['编辑文件', 'edit'],
  NotebookEdit: ['编辑笔记本', 'edit'],
  Glob: ['查找文件', 'search'],
  Grep: ['搜索内容', 'search'],
  LS: ['查看目录', 'folder'],
  WebSearch: ['网页搜索', 'web'],
  WebFetch: ['读取网页', 'web'],
  TodoWrite: ['更新待办', 'task'],
  Task: ['子任务', 'task'],
  Agent: ['子任务', 'task'],
  Skill: ['使用技能', 'task'],
};

// DSH (DeepSeek Harness) tools, lower-case names (2026-11-15).
const DSH_TOOLS: Record<string, [string, ToolIcon]> = {
  bash: ['运行命令', 'terminal'],
  read: ['读取文件', 'file'],
  write: ['写入文件', 'edit'],
  edit: ['编辑文件', 'edit'],
  multi_edit: ['编辑文件', 'edit'],
  str_replace_editor: ['编辑文件', 'edit'],
  glob: ['查找文件', 'search'],
  grep: ['搜索内容', 'search'],
  web_search: ['网页搜索', 'web'],
  web_fetch: ['读取网页', 'web'],
  deep_search: ['深度调研', 'web'],
  read_document: ['识别文档', 'file'],
  view_image: ['查看图片', 'image'],
  read_image: ['查看图片', 'image'],
  generate_image: ['生成图片', 'image'],
  todo_write: ['更新待办', 'task'],
  skill: ['使用技能', 'task'],
  subagent: ['子任务', 'task'],
  subagent_fork: ['子任务', 'task'],
  job_output: ['查看命令输出', 'terminal'],
  job_list: ['查看后台命令', 'terminal'],
  job_kill: ['停止命令', 'terminal'],
  ask_user_question: ['提问', 'info'],
  create_goal: ['设定目标', 'task'],
  update_goal: ['更新目标', 'task'],
  get_goal: ['查看目标', 'task'],
  exit_plan_mode: ['提交计划', 'task'],
  working_directory: ['切换目录', 'folder'],
};

// Antigravity (反重力) tools, as its transcript names them (2026-11-21).
const AGY_TOOLS: Record<string, [string, ToolIcon]> = {
  read_file: ['读取文件', 'file'],
  view_file: ['读取文件', 'file'],
  run_command: ['运行命令', 'terminal'],
  write_file: ['写入文件', 'edit'],
  write_to_file: ['写入文件', 'edit'],
  edit_file: ['编辑文件', 'edit'],
  replace_file_content: ['编辑文件', 'edit'],
  list_dir: ['查看目录', 'folder'],
  grep_search: ['搜索内容', 'search'],
  find_by_name: ['查找文件', 'search'],
  search_web: ['网页搜索', 'web'],
  read_url_content: ['读取网页', 'web'],
  browser_subagent: ['浏览器', 'web'],
  send_message: ['发消息', 'info'],
  manage_task: ['后台任务', 'terminal'],
  invoke_subagent: ['子任务', 'task'],
  manage_subagents: ['管理子任务', 'task'],
  define_subagent: ['定义子任务', 'task'],
  ask_question: ['提问', 'info'],
  generate_image: ['生成图片', 'image'],
  tool: ['工具', 'tool'],
};

export function toolShortName(name: string): string {
  if (name.startsWith('mcp__')) return name.split('__').slice(2).join('__') || name;
  return name;
}

export function toolLabel(name: string): { label: string; icon: ToolIcon } {
  if (name.startsWith('mcp__')) {
    const short = toolShortName(name);
    const hit = MAC_TOOLS[short];
    if (hit) return { label: hit[0], icon: hit[1] };
    return { label: short, icon: 'tool' };
  }
  const hit = BUILTIN_TOOLS[name] ?? DSH_TOOLS[name] ?? AGY_TOOLS[name];
  if (hit) return { label: hit[0], icon: hit[1] };
  return { label: name, icon: 'tool' };
}

const KEY_FIELDS = ['command', 'path', 'file_path', 'image_path', 'notebook_path', 'from', 'source', 'pattern', 'query', 'question', 'url', 'jobId', 'job_id', 'description', 'prompt', 'skill', 'objective', 'name'];

export function toolKeyArg(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return typeof input === 'string' ? input : '';
  const obj = input as Record<string, unknown>;
  const short = toolShortName(name);
  if (short === 'rename_entry') {
    const from = obj.from ?? obj.path ?? obj.source;
    const to = obj.to ?? obj.newPath ?? obj.destination ?? obj.new_name;
    if (typeof from === 'string' && typeof to === 'string') return `${from} → ${to}`;
  }
  // Questions to the user (DSH ask_user_question, Claude AskUserQuestion): show the first question.
  if (Array.isArray(obj.questions)) {
    const qs = obj.questions.map((q) => (q && typeof q === 'object' ? (q as Record<string, unknown>).question : q)).filter((q): q is string => typeof q === 'string' && !!q.trim());
    if (qs.length) return qs.length > 1 ? `${qs[0]}（共 ${qs.length} 个问题）` : qs[0];
  }
  if (Array.isArray(obj.queries)) {
    const qs = obj.queries.filter((q): q is string => typeof q === 'string' && !!q.trim());
    if (qs.length) return qs.join('  ');
  }
  for (const k of KEY_FIELDS) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.replace(/\s+/g, ' ').trim();
  }
  for (const v of Object.values(obj)) {
    if (typeof v === 'string' && v.trim()) return v.replace(/\s+/g, ' ').trim();
  }
  return '';
}

export function truncateMiddle(s: string, max: number): string {
  if (s.length <= max) return s;
  const head = Math.ceil((max - 1) * 0.6);
  const tail = max - 1 - head;
  return `${s.slice(0, head)}…${s.slice(s.length - tail)}`;
}
