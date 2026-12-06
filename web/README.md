# Workspace v2 — 员工网页

员工 Claude 工作台的新网页（替换 CloudCLI 分支）。React 18 + TypeScript + Vite，依赖只有
`react`、`react-dom`、`marked`、`dompurify`。按 `../PROTOCOL.md`（protocol 1）对接 `../server`。

## 命令

Node 24（本机：`PATH=/usr/local/bin:$PATH`）。

```sh
npm install
npm run build        # tsc 类型检查 + vite build → dist/（index.html + /assets/*，绝对路径 /）
npm test             # vitest：连接管理、对话合并、store 发送流程、markdown
node mock-server.mjs # http://127.0.0.1:5180：提供 dist/ + 按 PROTOCOL.md 实现的假服务
npm run dev          # Vite 开发服务器 :5173，/api 与 /ws 代理到 5180 的 mock
```

Mock 开关（GET，curl 即可）：

| 路径 | 作用 |
| --- | --- |
| `/__mock/state` | 查看当前开关 |
| `/__mock/mac?online=0\|1` | Mac 离线（`send_ack` 返回 DEVICE_OFFLINE，状态灯变红） |
| `/__mock/bye` | 中断运行中的任务、发 `bye`、关闭连接，4 秒内拒绝 /ws（模拟服务更新） |
| `/__mock/drop` | 直接断开所有 WebSocket |
| `/__mock/silent?on=1\|0` | 服务不再回任何帧（测试 25 秒心跳超时和 10 秒 welcome 超时） |
| `/__mock/expire?on=1\|0` | 所有 API 和 /ws 返回 401（登录过期） |

环境变量：`PORT`、`MOCK_MAC_OFFLINE=1`、`MOCK_LATENCY=毫秒`。消息文字触发：含「失败重发」→ 任务在产出前失败
（`run_finished.retryText`）；含「中断」→ interrupted / SERVER_RESTARTED；含「出错」→ RUN_FAILED；含「慢」→ 约 40 秒的长任务。
种子数据：带全套工具（list_directory / read_file / run_command / read_image / 出错的 read_file）的会话、3000 条消息的长会话
（中间有「上下文已压缩」提示）、纯文字会话、被中断的会话、已归档会话。

端到端脚本（无头 Chromium，不开窗口）在 `e2e/`，需要临时装 `playwright-core`（不进 package.json）：

```sh
npm i --no-save playwright-core@1.64.1
node mock-server.mjs &            # 每次跑前最好重启，保证种子数据干净
node e2e/e2e.mjs                  # 发送 / 排队追加 / 停止 / retryText / 继续 / Mac 离线重试 / bye / 返回键 / 分页 / 附件 / 草稿 / 重命名归档 / 401
node e2e/e2e-reconnect.mjs        # 运行中断线、运行中刷新、服务静默、3000 条深翻页
OUT=/some/dir node e2e/shots.mjs  # 390×844 与 1280×800 截图（浅色 + 深色）
```

## 结构

```
src/
  main.tsx                 启动：注销旧 service worker（不刷新）、store.start()
  App.tsx                  路由（/ 新对话，/s/<id>）、布局、顶栏 Mac 状态、抽屉、拖放
  styles.css               全部样式；CSS 变量做浅色/深色
  lib/
    types.ts               PROTOCOL.md 的数据结构
    connection.ts          ConnectionManager（无框架）：心跳、退避、hello、bye、401 探测
    transcript.ts          纯函数：历史分页 + 实时事件合并（按 Message.id 去重）、显示分组、流式缓冲
    store.ts               应用状态（useSyncExternalStore 读取）：会话、对话、运行、乐观发送、草稿、上传
    api.ts                 /api/v2 请求；任何 401 → 登录过期处理；上传用 XHR 以显示进度
    image.ts               上传前在浏览器里缩图
    markdown.ts            marked + DOMPurify，链接新窗口打开，代码块「复制」
    selection.ts           模型 / 强度：每个对话一份 + 全局默认（localStorage）
    errors.ts tools.ts format.ts storage.ts
  components/
    Sidebar Transcript Message Composer Banner WorkingBar FileDrawer Lightbox icons
test/                      vitest（48 项）
e2e/                       无头浏览器流程与截图脚本
mock-server.mjs            本地假服务
```

## 对协议的理解和取舍

1. **WebSocket 地址** 用 `wss://<host>/ws?v=2`；启动时注销残留 service worker，不刷新页面。
2. **用户提问气泡**：服务端不会把提问本身作为 `message` 事件发出（SDK 的回放被过滤），所以网页用
   `run_started.text` / `user_input.text` 生成「合成」的用户气泡（键 `start:<runId>` / `input:<runId>:<seq>`，幂等）。
   如果之后真的来了同一运行的用户 `message`，就原地替换；`run_finished` 后重新拉最新一页时，合成气泡和该运行的实时条目
   一起被历史记录取代。
3. **乐观气泡的认领**：服务端在回 `send_ack` 之前就发出 `run_started` / `user_input`，所以按「同一对话 + 文字相同（去首尾空白）」
   认领本标签页的乐观气泡；`send_ack` 先到时按 runId 生成合成气泡。新对话收到 ack 后显式 `subscribe`（带 runId）补回 ack 前错过的事件。
4. **去重**：每个对话视图记录当前 runId 的最后 seq，`seq <= 已渲染` 的回放直接丢弃；消息再按 `Message.id` 去重。
5. **hello 的订阅**：正在看的对话 + 已经打开过、且有运行中任务的对话（带 runId 和 afterSeq）。没打开过的运行中对话不订阅（避免重连时回放整段
   长任务），侧栏的运行标记来自 `runs` / `welcome` 和 `SessionSummary.running`。离开一个没有运行任务的对话时发 `unsubscribe`。
6. **最新一页 404**：新对话在 Claude 写下第一行前没有记录文件，服务端回 404。网页把它当空页处理，照常显示实时内容；
   真的什么都没有时显示「找不到这个对话」。
7. **重连后**：等 `welcome` 后，正在看的对话若没有运行中任务就重新拉最新一页；之前已知但不在 `welcome.runs` 里的运行视为已结束并重拉。
   `runs` 帧里消失、2 秒内又没收到 `run_finished` 的运行，同样视为结束。
8. **welcome 超时（协议之外的保护）**：连接已打开但 10 秒内没收到 `welcome`，按断线处理并重连（对付接了连接却不处理 hello 的代理/服务）。
9. **订阅后回放出的旧运行**（结束不到 10 分钟）：如果它的内容已经在加载的历史里（历史中有不早于其 `run_started.ts` 的条目），只保留其错误结果提示，
   不再重复生成气泡。
10. **发送**：未连接时排队「等待连接…」，连上后自动发；已发出但断线的消息重连后用同一个 clientSendId 自动重发（服务端去重）。
    15 秒没有 ack 显示「未确认是否送达」+ 重试（同一 id）。ack 失败显示中文错误 +「重试」（同一 id，按要求）+「编辑」（放回输入框）+「删除」。
    没发出的消息存在 localStorage，刷新后自动发；可能已经发出的消息刷新后显示「未确认是否送达」等用户点重试，避免服务端去重缓存过期后重复开任务。
11. **排队追加**：`queued:true` 的消息显示「已排队」，收到相同文字的 `user_input`（或新的 `run_started`）后变成正式气泡。
    若该运行结束 8 秒后仍没被处理，标为失败，「重试」时换新的 clientSendId（旧 id 在服务端已算处理过）。
12. **run_finished**：`interrupted` / `error` 显示中文说明 +「继续」（在该对话发「继续」）；带 `retryText` 时改为「重新发送」，
    输入框为空才把文字（和原附件）放回去，并去掉这次运行的用户气泡。`stopped` 不显示提示条（记录里有「已中断」）。之后都会重拉最新一页。
13. **新对话地址**：拿到 sessionId 后用 `history.replaceState` 换成 `/s/<id>`（返回键回到点「新对话」之前的页面）；侧栏和深链接都用 pushState。
14. **登录过期**：任何 401 →「登录已过期，正在返回登录页…」，1.5 秒后刷新一次；60 秒内再次 401（sessionStorage 记录）就不再刷新，
    改为显示「重新登录」链接到 `portalUrl`，防止刷新循环。连接从未打开就关闭时先 `GET /api/v2/status`，401 同样处理。
15. **上传**：长边超过 `maxImageEdge` 的图片缩小；≤300 KB 且尺寸合格的 PNG 原样上传，≤300 KB 但过大的 PNG 缩小后仍为 PNG，其余转 JPEG 0.85
    （透明底填白）。GIF / SVG / 解码失败的图片原样上传。编码后超过 `maxUploadBytes` 在本地直接报「文件太大（上限 N MB）。」。
16. **长对话**：只渲染已加载的页；首次最多放 160 组到 DOM，往上滚先展开已加载的，再拉更早的页（保持阅读位置）。新消息只追加，不会把顶部挤掉。
    加载超过 1500 条后点「回到底部」会丢掉旧页、回到最新一页。
17. **归档**：侧栏底部「显示已归档」+ 菜单里的「取消归档」，方便误归档后找回（需求之外的小补充）。
18. **iOS**：viewport 设 `maximum-scale=1`，避免点输入框、下拉框时自动放大。
19. **折叠屏 / 平板**（2026-10-25）：720px 起侧栏常驻（720–1099 宽 264px），以下仍是抽屉；600–1099 宽时对话区一栏约 40 个汉字
    （正文 640px），输入框和它对齐；600px 以上的触屏，按钮、行、下拉框都不小于 44px。手机宽度（< 600）的样子不变。
    折叠 / 展开 / 旋转不刷新页面：侧栏始终是同一个元素（搜索词、菜单、重命名不丢），变宽时抽屉关掉；输入框随宽度和键盘重新量高度；
    读到一半时按顶端那一段把阅读位置放回原处，贴底时继续贴底。断点改动要同时改 `App.tsx` 的 `WIDE_QUERY` 和 `styles.css`。

## 已验证 / 未验证

- 已验证（对着 mock，无头 Chromium）：48 项单元测试；`e2e/e2e.mjs` 45 项、`e2e/e2e-reconnect.mjs` 11 项流程检查全部通过（e2e 依赖种子数据，重跑前重启 mock）；截图见交付说明。
- 未验证：和真实 `../server` 联调（服务端同时在写）；真机 iOS Safari / 安卓（只做了 Chromium 的手机尺寸和触屏模拟）；
  真实中文输入法的回车（代码按 `isComposing` / `keyCode 229` / composition 事件处理，但没有用真输入法测）；
  粘贴和拖放只用合成事件测过；HEIC 图片；iOS 键盘弹出时没有用 visualViewport 调整高度，依赖 Safari 自己滚动。
