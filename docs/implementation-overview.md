# web-first-ask (wfa) 需求对照与功能实现说明

* **当前基线**：`v1.2.0`（`main` 分支，以 `neon` 为底座合并吸收 `gpt` / `muse` 精华，截至 P59）

* **运行要求**：Node.js `>= 22.15.0`，零运行时第三方依赖

* **参考需求**：`docs/requirements.md`、`docs/backlog.md`、`skills/web-first/SKILL.md`

本文逐项对照最初需求说明每一项能力的具体实现方式与对应模块，并汇总在原始需求之外新增的增强功能、已明确延后的待做项以及当前真机验证边界。

## 一、原始需求逐项实现对照

### 1. 核心目标与架构定位

| 需求项 | 状态 | 实现方式与关键模块 |
| ----- | ----- | ----- |
| **脱离 `ask-bridge`** | 已实现 | 默认路径已切换为原生 CDP 引擎（`wfa cdp` / `wfa broker`），核心控制由 `src/browser/cdp.js`、`src/browser/driver.js`、`src/engines/cdp-engine.js` 与 `src/broker/*` 独立完成。旧版 `ask-bridge`（`src/ask-bridge.js`）仅保留为 `wfa ask/code/compare` 的 legacy fallback，不再扩展新契约。 |
| **重 CLI、轻 Skill** | 已实现 | 调度、风控、重试保护、打包、下载、清理全部收敛在 CLI 内部；`skills/web-first/SKILL.md` 控制在 37 行以内（单测强制 `<= 120` 行），并通过 `wfa install-skill [--target <dir>]` 安装同步（P59 已补齐 Codex 所需的 YAML frontmatter）。 |
| **外接大脑分工** | 已实现 | 完整支持 ChatGPT（`src/browser/adapters/chatgpt.js`，沿用网页端持久思考强度）、Gemini（`src/browser/adapters/gemini.js`，新会话默认 `task` 模式，`--gemini-mode task|chat`）、Claude（`src/browser/adapters/claude.js`，自动剥离 `.sr-only` 前缀）。`SKILL.md` 明确约定用户点名 `wfa` 时本地 Agent 严禁自行替代回答。 |
| **默认开启 Debug 问题记录** | 已实现 | 默认开启（`--no-debug` 或 `WFA_DEBUG=0` 可关闭），由 `src/debug-log.js` 将失败命令自动落盘至 `<wfa-home>/debug-issues.md`，支持 `512 KB` 轮转（`.1` 备份），并提供 `wfa cdp log-issue --repro "<steps>"` 手动补充复现步骤；`SKILL.md` 硬约束本地 Agent 只记录复现步骤、禁止自行修改 `wfa` 源码。 |

### 2. 多模型协作与并发调度

| 需求项 | 状态 | 实现方式与关键模块 |
| ----- | ----- | ----- |
| **默认多 provider 并行提问** | 已实现 | `wfa cdp ask` 省略 `--provider` 时默认等价 `--providers chatgpt,gemini`（可通过 `--provider` 或 `--providers` 指定组合），各 provider 独立标签页、独立结果文件与独立 `requestId`，互不串台。 |
| **高并发与 Windows 排他锁** | 已实现 | Broker 调度器（`src/broker/queue.js`）默认并发为 **每 provider 3 路、全局 6 路**（支持按需上调至 `4+4`），同会话严格串行、跨会话并行。针对 Windows 并发 `fs.rename` `EPERM (-4048)` 问题，在 `src/broker/turn-lock.js`、`src/broker/lifecycle.js`、`src/store.js` 采用独立 `.choosing` 标记、原子临时文件写入、指数退避重试，以及 `heldStoreLocks` 识别并回收自身陈旧 PID 残留锁。 |
| **同 provider 错峰提交** | 已实现 | `src/browser/stagger.js` 的 `withSendSlot` 强制同 provider 并发提交间隔 **3–5 秒**随机错峰（`gpt` D20 统一错峰门控，含续聊会话）。 |
| **代码仓库读取与改代码规则** | 已实现 | `--code-task` 与 `--fallback-bundle`（`src/bundle.js`、`src/repository-archive.js`）将仓库打包为包含 `repo.bundle` 的 `.zip` 附件，并在指令中要求 provider 运行 `git apply --check` 与完整 `npm test`。`SKILL.md` 硬性规定：改代码任务（含同会话 `HEAD` 推进后的追问）必须显式传 `--code-task`（`--file` 仅作传输，不授权自动打包）；纯阅读任务优先由 provider 读 GitHub，遇到 `REPO_UNREADABLE` 时再回退打包。 |
| **交互问答边界** | 已实现 | 写入 `skills/web-first/SKILL.md` 硬规则：provider 询问本地上下文时由本地 Agent 先代答；涉及不确定的用户决策必须先问用户，禁止猜测。 |

### 3. 浏览器控制、反风控与拟人化

| 需求项 | 状态 | 实现方式与关键模块 |
| ----- | ----- | ----- |
| **原生 CDP 与低特征暴露** | 已实现 | 零依赖 WebSocket CDP 客户端（`src/browser/cdp.js`），严禁启用 `Runtime.enable`（单测强制守门）；`src/browser/launch.js` 仅传最小化启动参数，不带 `AutomationControlled` 特征，使用 `pickFreePort` 显式分配非零调试端口并自动物化 `DevToolsActivePort` 供后续 `ADOPT`。 |
| **双模式与前台无干扰** | 已实现 | 支持后台无干扰模式与 `--mode visible` 前台模式。冷启动保留正屏幕坐标窗口（不加 `--no-startup-window`，确保 Windows 拥有 live HWND），启动后立即通过 `sinkWindowToBottom`（`src/browser/proc.js`）将窗口沉底；后台标签操作采用 `Emulation.setFocusEmulationEnabled`，仅在必要时（如文件选择器）激活目标并及时让出。 |
| **单 Chrome、单 Profile、多标签复用** | 已实现 | `src/browser/recovery.js` 通过 `browser.lock` 实现 `ADOPT / SAFE_START / RECOVERY_REQUIRED` 状态机，跨 provider 复用同一个受管 Chrome 与单套 Profile；维护 `about:blank` anchor 标签防止窗口意外退出；`wfa cdp login` 默认禁用 45 秒自动跳回（`--recover-off-origin` 可选），避免打断人工登录与二次验证。 |
| **隐私与环境一致性** | 已实现 | `launch.js` 默认启用 `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` 防止 WebRTC 泄漏真实/局域网 IP；时区保持 `Asia/Tokyo`（本机已是 `Asia/Tokyo` 时不额外覆写）。 |
| **拟人化与防短时高密度操作** | 已实现 | 由三个模块协同：`src/browser/pacer.js` 提供 `1–2 s` 日常间隔（`casual`）、`4–6 s` 批量间隔（`batch`）与 `60–180 s` 批间长休眠（`batch_pause`）；`src/browser/density-guard.js` 维护单 provider 5 分钟滑动窗口密度上限（默认 `12 次 / 5 分钟`，持久化于 `density-window.json`）；`src/browser/humanize.js` 实现贝塞尔/菲茨曲线鼠标轨迹（`humanClickAt`）以及短文本（`<= 120` 字符单行）逐字拟人输入（长文本保持整段粘贴）。 |
| **风控与限流全局熔断** | 已实现 | 同 provider 开标签页通过 `withStartSlot` 强制 **5–8 秒**随机错峰；一旦任一 provider 触发风控/服务限制（如 `myaccount.google.com/restrictions/*`、「Review service restriction」/「查看服务使用限制」）、人机验证（Cloudflare / `/sorry` / CAPTCHA）或限流，立即在 `src/browser/risk-halt.js` 落盘 `risk-control-halt.json`（损坏文件按 fail-closed 处理），Broker 中止所有排队与在途任务、拒绝新 `/turns`（HTTP `423 RISK_CONTROL_HALTED`），并阻塞 `cleanup`/`login`/`read`；仅用户明确确认恢复后才可通过 `wfa cdp reset-risk-halt` 解除。 |
| **中英文界面兼容** | 已实现 | ChatGPT 与 Gemini 适配器（`chatgpt.js`、`gemini.js`）全面覆盖中英文发送按钮（如 `发送` / `Send`）、附件上传、模式切换、登录墙识别（`waitForEditor` 改用适配器 DOM `loggedOut` 信号，不再靠标题正则误判）、下载按钮（`下载文件`/`下载原图`/`Download file`/`Download full size` 等）与删除会话菜单。 |

### 4. 多形态输入、附件与下载

| 需求项 | 状态 | 实现方式与关键模块 |
| ----- | ----- | ----- |
| **多形态输入** | 已实现 | 支持 `--prompt` 行内文本、标准输入/文件上下文、`--file`（可重复）、目录递归、glob 过滤、代码仓库打包与 `--conversation-id` 续聊。 |
| **全格式附件上传与发送前校验** | 已实现 | `src/attachments.js` 与 `src/engines/cdp-engine.js` 同时支持文档、压缩包（`.zip` 等）与图片附件，Broker `POST /turns` 完整透传 `files`（不静默丢弃图片）。ChatGPT 混合上传时自动分流：图片走 `Page.fileChooserOpened`（带 `Target.activateTarget` / `Page.bringToFront` 重试），文档走 DOM `DOM.setFileInputFiles`；提交前通过 `buildAttachmentVerifyJs` 校验缩略图/文件名芯片（兼容 `(n)` 去重后缀、图片 `aria-label` 与 `img[alt]`），未确认生效则 fail-closed 报错 `ATTACH_UPLOAD_FAILED`。 |
| **代码包与附件自动下载** | 已实现 | `wfa cdp ask --download-dir <dir>` 自动触发当前轮次附件下载并采集落盘文件、字节数与 SHA-256；通过 `src/browser/adapters/download-scope.js` 的 LCA 作用域算法严格限定在最新一轮，避免误点历史轮次按钮；支持 `mtimeMs` 覆写检测以正确捕获同名重复下载。 |

### 5. 会话复用与清理

| 需求项 | 状态 | 实现方式与关键模块 |
| ----- | ----- | ----- |
| **同会话续聊** | 已实现 | `src/browser/conversation-store.js` 持久化任务与远端会话 URL 映射，支持 `--conversation-id` 复用同一远端对话；接近平台轮次上限（约 40 轮）时提示换新。 |
| **自动清理** | 已实现 | 一次性新会话默认 `--cleanup` 开启，仅在确认拿到完整结果后自动删除远端会话（`--no-cleanup` 可保留）；命名会话、续聊会话与未完成/空结果会话均保留不删，防止误删。 |
| **手动批量清理** | 已实现 | `wfa cdp cleanup` 支持 `--task-id`、`--url`、`--all`、`--keep-unfinished`、`--keep-named`、`--limit`、`--dry-run`。默认严格校验 `createdByWfa === true` 绝不误删用户原有对话；全程复用单一标签页（`Page.navigate` + `waitForNavigationReady`）并结合 `batch` / `batch_pause` 节流；已删除 URL 持久化记入 `cleanup-deleted.json`（`src/browser/cleanup-ledger.js`）避免重复处理；支持如实统计已确认删除、失败与跳过数量。 |

### 6. 工程边界与浏览器可接管性

| 需求项 | 状态 | 实现方式与关键模块 |
| ----- | ----- | ----- |
| **单机信任模型与零依赖** | 已实现 | `package.json` 零 `dependencies`，纯 Node.js ESM 实现；不做不合理的本地内容审查拦截。 |
| **手工查看与 `ADOPT` 接管** | 已实现 | 支持 `wfa cdp open --mode visible` 与 `wfa cdp login --keep-open` 脱离常驻 Broker 保持受管 Chrome 打开；后续命令在锁缺失/陈旧但 Profile 属主进程与 CDP 端口校验通过时自动 `ADOPT` 复用，无有效 CDP 端口时严格 fail-closed。 |

## 二、原始需求之外的新增与增强功能

在满足上述原始需求的基础上，合并与加固周期（特别是 P35–P59）额外补齐了以下高价值能力：

1. **独立的 Gemini 账号隔离机制（`gemini-quarantine`）**

   * **模块**：`src/broker/gemini-quarantine-store.js`、`src/broker/server.js`、`src/engines/cdp-cli.js`

   * **能力**：当 Gemini 触发账号限制、服务配额限制或人机验证时，除全局 `risk-halt` 外还会写入独立的 `gemini-quarantine.json`。解除全局 `risk-halt` 后，ChatGPT 与 Claude 可正常恢复，但 Gemini 仍保持独立隔离，直到用户显式执行 `wfa cdp reset-gemini-quarantine`。所有入口（`ask`、`read`、`login`、`cleanup`、`download`）均强制检查。

2. **D17-Lite 串行安全状态机与持久化边界加固（P54–P58）**

   * **模块**：`src/broker/server.js`、`src/browser/risk-halt.js`、`src/broker/gemini-quarantine-store.js`、`src/engines/cdp-cli.js`

   * **能力**：

     * Broker 内置 `runSafetyMutation` 串行队列，将全局 `risk-halt` 与独立 `gemini-quarantine` 的全部写盘/删盘串行化；

     * `POST /turns` 入口与最终调度前具备零 `await` 同步 admission gate，阻断请求在异步查重/落盘间隙滑入 `runner.run()`；

     * 并发 Trip 共享在途写盘结果，写盘失败统一返回 HTTP `507` 且内存保持 fail-closed；

     * 两个安全存储均持久化 UUID `eventId`，CLI/Broker/离线 Reset 均核对 `expectedEventId`，不匹配返回 `409` 不碰磁盘；

     * 若 Gemini quarantine 写盘失败，禁止单独清除全局 halt（`409 GEMINI_QUARANTINE_NOT_PERSISTED`）防止重启误放行；

     * Broker 存活时由 Broker 独占清理权，当 `broker.json` 记录的 PID 仍存活但 HTTP 端口无响应时，CLI 拒绝离线删文件（`BROKER_ALIVE_UNREACHABLE`）；

     * Broker 优雅关闭时通过 `pendingSafetyWrites` 有界等待 15 秒，确保安全写入先落盘再释放 `broker.json` 与锁。

3. **独立附件下载子命令 `wfa cdp download` 与 `download-scope` 引擎（P47–P58）**

   * **模块**：`src/browser/adapters/download-scope.js`、`src/browser/driver.js`、`src/engines/cdp-cli.js`

   * **能力**：支持事后从任意已有会话补下附件（`--url` 或 `--task-id`，默认下载至 `<home>/downloads`），支持 `--match <substr>` 按文件名/按钮过滤与 `--last-turn` 仅下载最后一轮（独立命令默认全页 + `--last-turn` 可选，由用户拍板保持）。内置 controls-first 页面 hydration 轮询、3 秒晚渲染按钮宽限窗口、CDP `Browser.downloadWillBegin` / `downloadProgress` 取消事件快速失败（`download_canceled_by_browser`），以及 `current_turn` 缺少用户消息标记时的 fail-closed（`download_scope_unavailable`，0 点击）。

4. **发送后 HTTP 429 实时网络监控（P43）**

   * **模块**：`src/browser/provider-network-monitor.js`

   * **能力**：在提示词提交后持续监听 provider 关键接口响应，一旦捕获 HTTP 429 立即中止 `waitForCompletion` 等待并保留 `sendCommittedAt` 证据，避免苦等超时。

5. **非阻塞收发协议、幂等重放与只读断点续读**

   * **模块**：`src/engines/cdp-read.js`、`src/broker/journal.js`、`src/broker/request-store.js`、`src/broker/result-store.js`

   * **能力**：提供顶层别名 `wfa send`（等价 `cdp ask --no-wait`，确认 `sendCommittedAt` 后返回任务句柄）与 `wfa read`（严格只读轮询，支持 `--task-id`/`--url`/`--wait`/`--no-reopen`/`--out`）。通过 `requestId` 指纹实现幂等重放与冲突拦截（`409 REQUEST_ID_CONFLICT`）；Broker 异常中断后通过提交日志防止盲目重发（`409 previously_submitted_uncertain`），并支持只读续读 `stalled` 会话。

6. **代码提取完整性校验（`wfa cdp extract`）**

   * **模块**：`src/engines/cdp-stage.js`

   * **能力**：从回答或任务结果中提取 `FILE:` 代码块，自动拦截未闭合围栏与损坏的 diff hunk，降低半截回答污染工作区的风险。

7. **ChatGPT 虚拟滚动侧边栏精准删会话（P43–P46）**

   * **模块**：`src/browser/adapters/chatgpt.js`、`src/browser/driver.js`

   * **能力**：针对 ChatGPT 侧边栏虚拟列表导致旧会话找不到删除按钮的问题，实现自动展开折叠侧边栏、固定可视数量下的分步滚动不跳行、悬停触发菜单，以及后台标签激活 + 可信 CDP 点击回退。

8. **零依赖环境自检（`wfa cdp doctor`）与 Codex Skill 规范兼容（P59）**

   * **模块**：`src/engines/cdp-cli.js`、`skills/web-first/SKILL.md`

   * **能力**：`doctor` 可脱离 `ask-bridge` 独立检查 Chrome、Profile、CDP 端口、Broker 状态与风控/隔离锁；`SKILL.md` 补齐标准 YAML frontmatter 以便 Codex 与 skills-manager 直接挂载。

## 三、已登记但延后的待做项与当前验证边界

以下事项已在 `docs/backlog.md`（`Post-Merge Closeout & Deferred Backlog (Post-P58)`）明确归档为后续增强，不属于当前阻塞项：

| 类别 | 项目 | 说明 |
| ----- | ----- | ----- |
| **功能增强（延后）** | Turn 级 `provider_fail_closed` | 在单次 provider UI 故障（如 `ATTACH_UPLOAD_FAILED`）后自动中止同 provider 排队/扇出兄弟任务（保持当前全局 `risk-halt` + 独立 Gemini 隔离不变）。 |
| **功能增强（延后）** | Restriction 显式横幅与原因归并 | 在受限轮次输出醒目的 `RESTRICTION:` 文本块并统一原因枚举。 |
| **功能增强（延后）** | 发后附件二次确认 | 提交消息后在已发出用户消息 DOM 中二次确认附件存在（`confirmAttachmentsPostSubmit`）。 |
| **功能增强（延后）** | Ask 路径人类可读下载摘要 | 在非 `--json` 的 `ask` 文本输出中增加 `[cdp] downloads:` / `[broker] downloads:` 摘要块。 |
| **功能增强（延后）** | N1 任务协议 / D19 焦点探针脚本 | 引入独立 `task-protocol.js`；将 `gpt` 分支的独立 Windows 焦点采样脚本迁入 `scripts/`。 |
| **结构维护（延后）** | CLI 拆解与元信息对齐 | 将 `handleDownload` 从 `cdp-cli.js` 抽离为独立模块；统一两个 JSON latch store 读写工具；同步 `package.json` 的 `description`/`keywords` 为原生 CDP 定位。 |
| **验证边界（`UNVERIFIED`）** | 冷缓存下载、非 ChatGPT 下载作用域与超 15 秒关闭压测 | ChatGPT 多轮/单轮下载作用域与同名覆写已在 Windows 11 + Chrome 实测通过（P50–P53）；冷缓存 `--last-turn` 下载、Claude/Gemini 的 `download-scope` 真实 DOM、Windows 杀软 >15 秒慢写关闭压测与焦点采样仍标注 `UNVERIFIED`（Gemini 当前严格保持隔离，不做真机探测）。 |

## 四、常用命令速查

| 场景 | 命令 |
| ----- | ----- |
| 阻塞提问（默认 ChatGPT + Gemini） | `wfa cdp ask --prompt "<问题>"` |
| 指定单 provider 改代码（强制打包） | `wfa cdp ask --provider chatgpt --code-task --prompt "<要求>"` |
| 非阻塞发送 + 只读轮询 | `wfa send --provider chatgpt --prompt "<问题>" --json` → `wfa read --task-id <id> --wait 120 --json` |
| 从已有会话下载附件（可选仅最后一轮） | `wfa cdp download --url "<会话URL>" [--match "<关键字>"] [--last-turn]` |
| 手动打开/登录受管 Chrome | `wfa cdp open --mode visible` / `wfa cdp login --provider chatgpt --keep-open` |
| 清理 `wfa` 创建的会话 | `wfa cdp cleanup --keep-unfinished` 或 `wfa cdp cleanup --all` |
| 解除全局风控 / Gemini 隔离（需用户确认） | `wfa cdp reset-risk-halt` / `wfa cdp reset-gemini-quarantine` |
| 安装/同步 Codex Skill | `wfa install-skill [--target <skills目录>]` |
| 记录 `wfa` 异常复现步骤 | `wfa cdp log-issue --repro "<复现步骤>"` |
