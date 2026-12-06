# Agent Cockpit

> **把 Claude Code、Google Antigravity（Gemini）和 DeepSeek Harness 装进同一个 Web 多窗口工作台**——与本机 Mac VS Code 双向实时同步，专为 iPad 触控与桌面端打造零依赖 VS Code 式自由分屏、按窗口数自动铺满。
>
> **A unified, self-hosted multi-engine AI web workbench** (Claude Code + Google Antigravity + DeepSeek Harness) featuring live bidirectional VS Code sync and a zero-dependency iPad touch-native split-pane tiling engine.

![Agent Cockpit Cover](docs/images/cover.png)

---

## 为什么做这套东西（而不是纯远控桌面）

在 iPad 上指挥本机 Mac 跑 AI Agent，常见路线是用 Jump Desktop / Moonlight / UU 远程连回桌面直接操作 VS Code。但高频实战很快会撞上四道墙：

1. **画质与小屏可读性**：视频流在 5G/咖啡厅弱网下容易糊字，把桌面 VS Code 窄分栏硬塞进 11"–13" iPad，按钮和下拉菜单挤成一团。
2. **触控与输入割裂**：VS Code 是为鼠标悬停和右键设计的；iPadOS 常抢占 `Cmd+Tab` 等快捷键，中文语音听写经远控中转也远不如原生浏览器顺滑。
3. **会弄乱 Mac 主桌面**：在 iPad 上改缩放、拆窗口，回到 Mac 坐下全乱了。
4. **多引擎切来切去**：Claude Code、Google Antigravity、DeepSeek Harness 各有入口、各管各的会话。

**Agent Cockpit 的解法**：把 90% 的高频动作（同时盯盘/指挥 2–4 个不同引擎的 Agent、运行中插话、审进度、读生成的 Markdown/图片/本地文件）全部搬进一个**原生 Retina 矢量渲染的多窗格 Web 工作台**，与本机 VS Code 共享同一批对话和状态，**零干扰主桌面**。

---

## 核心架构一览

![Architecture](docs/images/architecture.png)

### 1. 三引擎统一接入（同一列表、同一流式协议、分窗独立着色）

- **Claude Code（橙色主题）**：服务端（`server/engines.mjs`、`server/runs.mjs`）通过官方 `@anthropic-ai/claude-agent-sdk` 驱动，支持运行中插话（steer）、后台子任务保活与历史分页（300MB 对话秒开）。
- **Google Antigravity / Gemini（紫色主题）**：通过本机零依赖桥 [bridges/agy-bridge](bridges/agy-bridge/README.md)（893 行）调用 VS Code 正在运行的 `agy --hub` 后台 gRPC-web 接口，由 `server/agy.mjs` 翻译成统一事件流。
- **DeepSeek Harness（蓝色主题）**：通过 [bridges/dsh-bridge](bridges/dsh-bridge/README.md)（230 行）插件直连 DSH 的 `sessionController`，由 `server/dsh.mjs` 统一接入。
- **单条 WebSocket 50 路并发订阅**：无论同屏铺开 2 格还是 6 格（例如左上反重力、右上 Claude、左下 DeepSeek），全部复用同一条 WebSocket 多路复用流式推帧。

### 2. 与本机 VS Code 双向实时同步（单写者 + 增量追读 + 断线补帧）

![Bidirectional Sync](docs/images/sync-flow.png)

- **单写者防覆盖**：实测另起第二个 `agy` 进程会与 VS Code 互相覆盖导致丢回合，因此 `agy-bridge` 直接桥接 VS Code 自己的后台进程，确保全链路只有一个写者。
- **电脑侧改动秒推网页**：`server/live.mjs` 对当前打开的 Claude 会话目录做 `fs.watch` + 每秒兜底增量追读，复用与历史分页完全相同的 `lineMessage` 转换器推送 `session_append` 帧；Antigravity 与 DSH 通过各自的 `follow` 流实时同步。
- **事件落盘 + 断线按 `seq` 补帧**：每一轮流式事件边跑边写 `runs/<runId>.jsonl`，客户端携带 `clientSendId` 幂等发送；iPad 锁屏切后台或弱网重连时，按最后渲染的 `seq` 精准补发缺失事件，零丢字、零重复执行。
- **内置文件预览与沉浸式 Markdown 阅读器**：对话里指向本机文件的路径可直接弹大图、在右侧文件抽屉预览，`.md` 文档直接进全屏阅读器（支持划线、批注与双击原地编辑保存）。

### 3. 零第三方库 iPad 触控原生分屏引擎

![Tiling Engine](docs/images/tiling-engine.png)

核心布局引擎完全手写、零外部依赖、与业务状态解耦（[web/src/lib/layout.ts](web/src/lib/layout.ts) + [web/src/components/SplitWorkspace.tsx](web/src/components/SplitWorkspace.tsx) + [web/src/components/ChatPane.tsx](web/src/components/ChatPane.tsx)）：

- **按窗口数量 + 横竖屏自动铺满**：1 格满屏 → 2 格横屏左右 / 竖屏上下 → 3 格 iPad 主次分栏（超宽桌面三列）→ 4 格 2×2 四宫格 → 最多 8 窗格；内置 6 种一键预设与「一键摊平」比例重置。
- **全链路 Pointer Events 绕过 iPadOS 拖拽坑**：Safari 触控环境下原生 HTML5 Drag-and-Drop 长期不可用，我们用统一 Pointer Events 实现五区落位预览（拖到目标窗格左/右/上/下 27% 边缘即拆分，拖到中央合并为多标签），支持直接从侧栏分屏按钮拖出落位。
- **13px 触控分割线 + 无卸载最大化**：分割线在 1px 视觉线外包裹 13px 触控热区、双击自动复位 50/50；单格最大化与折叠屏横竖切换均走 CSS 路径隐藏而非卸载 DOM，输入框草稿和滚动条位置 100% 保留。
- **容器查询自适应**：每个窗格独立启用 `@container pane`，窄分栏自动收紧字号与工具栏宽度，不裁切模型选择器；支持一键收起侧栏腾满全屏，手机窄屏（`< 720px`）自动退回原生单窗抽屉模式。
- **外接键盘快捷键**：`⌥\` 新建分屏、`⌥=` 一键摊平、`⌥B` 收起/展开侧栏、`⌥M` 最大化/还原当前窗格、`⌥1–8` 快速切换窗格。

---

## 10 秒本地跑通 Demo（无需配置任何 API Key）

项目内置确定性 `fake` 模拟引擎，克隆后几秒就能在本机或局域网 iPad 浏览器里体验完整的多窗格自由分屏、拖拽落位、并发流式输出和布局持久化：

```bash
git clone https://github.com/Biancuihuo/agent-cockpit.git
cd agent-cockpit

# 1. 安装依赖并构建前端
npm run install:all
npm run build

# 2. 用内置 fake 引擎启动本地 Demo（默认 http://127.0.0.1:5190）
npm run demo
```

浏览器打开 `http://127.0.0.1:5190`（局域网 iPad 可配 `V2_HOST=0.0.0.0` 或经 Tailscale 访问），点击顶栏 **「分屏」** 和 **「布局」** 即可直接拖拽体验。

---

## 接入真实三引擎（Claude Code / Antigravity / DeepSeek）

参考 [.env.example](.env.example) 配置环境变量（服务端与本机桥接既可跑在同一台 Mac 上，也可通过 **Tailscale** 或标准 **SSH 反向隧道** 打通）：

```bash
# 1. 在 Mac 上启动 Antigravity 桥（可选，确保 VS Code 反重力已打开）
AGY_WORK_DIR=/path/to/your/workspace node bridges/agy-bridge/bridge.mjs

# 2. 启动工作台服务端（真实 Claude Agent SDK + 可选反重力 / DSH 桥）
V2_MODE=personal \
V2_ENGINE=sdk \
V2_PORT=5190 \
EMPLOYEE_LOCAL_CWD=/path/to/your/workspace \
V2_AGY_URL=http://127.0.0.1:3091 \
V2_AGY_TOKEN_FILE=~/.config/agy-cc-bridge/token \
npm start
```

> 详细通信帧定义见 [PROTOCOL.md](PROTOCOL.md)。远程部署建议前置 Nginx / Caddy + HTTPS + 身份认证，或直接放进 Tailscale 私有内网，切勿将无鉴权端口直接暴露到公网。

---

## 目录结构

```text
agent-cockpit/
├── server/                 # Node 24 统一多引擎工作台服务端（12 个模块，零重型框架）
│   ├── main.mjs            # HTTP + WebSocket 入口、静态资源与本机文件预览
│   ├── runs.mjs            # 单 WS 50 路并发订阅、事件落盘与断线按 seq 补帧
│   ├── engines.mjs         # Claude Agent SDK / fake 模拟引擎适配
│   ├── agy.mjs             # Google Antigravity（Gemini）流式适配与实时跟随
│   ├── dsh.mjs             # DeepSeek Harness 流式适配与队列管理
│   ├── live.mjs            # fs.watch 增量追读 JSONL，同步电脑侧 VS Code 新回合
│   ├── history.mjs         # 大对话索引分页读取
│   ├── edits.mjs / notes.mjs # Markdown 在线编辑与划线批注
├── web/                    # React 18 + TypeScript + Vite 前端（仅 4 个运行期依赖）
│   └── src/
│       ├── lib/layout.ts   # 零依赖二叉树平铺 + 自动铺满引擎（可独立复用）
│       ├── lib/store.ts    # 多窗格并发视图与订阅状态管理
│       └── components/
│           ├── SplitWorkspace.tsx  # Pointer Events 拖拽落位 + 分割线缩放
│           ├── ChatPane.tsx        # 单窗格多标签 + 独立引擎主题色
│           └── MdReader.tsx        # 全屏沉浸式 Markdown 阅读与划线编辑
├── bridges/
│   ├── agy-bridge/         # 本机 Antigravity gRPC-web 桥（直连 VS Code agy --hub）
│   └── dsh-bridge/         # 本机 DeepSeek Harness 插件桥
├── tests/                  # 后端自动化测试套件（node --test）
├── PROTOCOL.md             # 前后端 HTTP + WebSocket 完整协议规范
└── .env.example            # 环境变量配置模板
```

---

## 运行全部自动化测试

```bash
npm test
```

包含前端 16 套 Vitest 测试（布局引擎、多窗格交互、折叠屏、移动端导航、文档编辑等）与后端全套协议/引擎/同步测试。

---

## 诚实边界与适用说明

1. **纯自托管本地/通用架构**：不包含任何特定云商账号、跨境中转或代理脚本；跨网访问请自行使用 Tailscale / WireGuard / 标准 SSH 隧道。
2. **定位是 AI 多会话驾驶舱，不是全能远控桌面**：覆盖 90% 的多 Agent 并发指挥、插话和文档阅读；若需操作本机浏览器或其他桌面 GUI App，仍建议搭配 Jump Desktop 等远控工具兜底。
3. **Antigravity 依赖 VS Code 后台在线**：`agy-bridge` 采用单写者设计，需本机 VS Code（或 Antigravity 桌面端）保持运行以提供 `agy --hub`。
4. **手机窄屏不做强行四分屏**：宽度 `< 720px` 自动保持原单窗抽屉模式，多窗格平铺专注服务 iPad、展开折叠屏与桌面宽屏。

## License

[MIT](LICENSE)
