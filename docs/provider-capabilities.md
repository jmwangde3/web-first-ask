# Provider 能力（真机核实，2026-11-26）

wfa 默认设置：需要修改的代码，必须以代码包（git bundle 或带 `.git` 的 zip）传给 provider，并指定 provider 跑 `git apply --check` 和完整 `npm test`。

## ChatGPT

- 能用 GitHub API 读指定 commit 的文件与目录树，但**不能 clone**（执行容器解析不了 github.com，强制指定 IP 也失败）。
- 给 git bundle 或带 `.git` 的 zip 后能自建 clone、跑 `git apply --check` / `--stat` 和完整 `npm test`。
- 已核实环境：Git 2.47.3、Node 22.16.0、npm 10.9.2（满足本仓库 `package.json` 的 Node ≥22.15.0）。
- **Round 20 item 1（2026-11-28）**：第 19 轮真机验证里附件 chip 已出现、prompt 已提交，但工具报 `SUBMITTED_WITH_UNVERIFIED_ATTACHMENT`——假阴性。根因：提交后确认在渲染后的 user turn 里用裸 `text.includes(完整文件名)` 匹配，而渲染后的 user turn 把长归档文件名（`wt-m-3be9809993d360a.txt`，24 字符）做了中间省略；第 13 轮的省略容忍匹配只用在提交前 chip 校验，从未用到提交后确认。修复：提交后确认改用与提交前同一份共享匹配（全名 → stem+扩展名标签 → 中间省略前后缀同时命中），并把最新 user turn 前 300 字符（`turnTextPreview`）记进证据。另注意：第 19 轮该会话的 ChatGPT 页面最终显示「分析出错」（2.5 MB 拼接文本文件）——这是 ChatGPT 侧的分析失败，不是 wfa 的 bug；下轮验证用 33 字节小文件做 code-task 对照来区分体积/内容与 transient/格式。
- **Round 20 item 2（2026-11-28）**：第 19 轮真机验证证伪了合成事件——全序列 pointer/mouse 合成事件也打不开 ChatGPT 的 Radix 会话菜单（`delete_menu_not_opened`）。修复：删除流拆成两阶段，driver 在中间用可信 CDP 鼠标点击（`dispatchTrustedClick`，与提交路径同款）点菜单按钮；Gemini/Claude 沿用现有单次 evaluate 路径。真机验证待第 20 轮确认。

## Gemini Chat 模式

- 不能读 GitHub；沙箱只有 Python 3.10，没有 node/npm/git/patch。
- 能解压源码 zip、改代码、用 `diff -u` 出补丁，但**跑不了 `npm test`**。

## Gemini Task 模式

- Pro 可以 clone 仓库，免费版账户不可以。
- 有 Node 18.20.4 + npm 9.2.0，不能联网装依赖。
- 注意：本仓库要求 Node ≥22.15.0，Task 模式的 Node 18.20.4 不满足，完整 `npm test` 在此环境下跑不起来；需要以 ChatGPT 的环境为准，或先升级 Task 环境的 Node。
- **Round 19 item 3（2026-11-28，调查未修复）**：第 18 轮真机验证里 Gemini 在三次 fan-out 中全部 `gemini_mode_failed`（6080 ms），但 6080 ms 是整 turn 耗时，指向一段 5 秒轮询超时（头号嫌疑 `task_mode_control_not_found`，次选 `task_mode_not_confirmed`）；且失败不是 fan-out 专属（第 15 轮单 provider 也失败过一次，第 15 轮 fan-out 反而通过），toggle 代码自第 15 轮零改动，同一份代码第 15/16 轮通过、第 18 轮 3/3 失败，指向会话/页面侧因素。内层 reason 在 fan-out 输出里被逐层丢掉（`makeBrokerRunTurn` 与 `fanoutEnvelope` 不保留 `evidence`），但 broker 落盘记录（`turns\results\<turnId>.json` 的 `evidence.message`）里有；下轮验证需把内层 reason 全文、`evidence.geminiMode`、起止时间贴回，并做一次单 provider Gemini Task 对照。
- **Round 20 item 3（2026-11-28，修复）**：第 19 轮取回内层 reason 是 `task_mode_placeholder_not_confirmed`——toggle 已把 `aria-pressed` 翻到 Task（`data-value="40"` 的 `aria-pressed=true`），但 placeholder 在 5 秒内始终没变成 "Describe a task" / "描述任务"（探针时 composer 的 `data-placeholder` 为 null，页面根本没渲染 placeholder，至少在后台/隐藏标签页里没有）。修复：`aria-pressed` 翻转是 Task 模式的主要证据，placeholder 降为次要证据——`aria-pressed` 已正确时即使 placeholder 未确认也接受该模式（`placeholderVerified:false`，`success:true`）；`aria-pressed` 未翻转时仍失败。`success:true + placeholderVerified:false` = “模式已切、placeholder 未见”，与“模式未切”严格区分。真机验证待第 20 轮确认。

## Gemini 网页端解压

- Gemini 网页端**能解压 `.zip`**（用户 2026-11-26 纠正；早前 "T2 只看到文件名列表" 的说法是错的）。D3 的 zip 测试设计（传 zip、让 Gemini 读里面仓库）成立；`REPO_UNREADABLE` 说明上传本身失败，不是 Gemini 解不开 zip。

## 验证兜底（round 12，2026-11-27）

默认规则“改代码必须让 provider 跑 `git apply --check` 和完整 `npm test`”只对能跑它的 provider 生效；跑不了的 provider 改走补丁交接：

- **ChatGPT**：沙箱有 Git 2.47.3 + Node 22.16.0，可跑 `git apply --check` / `--stat` 与完整 `npm test`。`--code-task` 的提示词要求它在沙箱内验证并汇报确切结果（包括 Node/npm 版本与失败）。
- **Gemini Chat 模式**：沙箱只有 Python 3.10，无 git/node/npm/patch，跑不了 `npm test`。提示词要求它交付完整的 `diff -u` 补丁，**不得声称跑过任何检查或测试**；本地 Agent 收到补丁后应用、跑 `git apply --check` 与完整 `npm test`。
- **Gemini Task 模式**：有 git 与 Node 18.20.4 + npm 9.2.0，可跑 `git apply --check` 并尝试测试，但 Node 18 低于本仓库要求的 >=22.15.0，完整 `npm test` 的结果不一定作数。提示词要求它汇报 Node 版本与每步的确切结果，并始终交付完整的 `diff -u` 补丁，由本地 Agent 应用并做完整验证。
- **Claude 网页版**：本工作流没有核实过的沙箱验证能力记录，不做任何假设。提示词要求它交付完整的 `diff -u` 补丁，**不得声称跑过 `git apply --check` 或 `npm test`**；本地 Agent 应用、检查并测试。

- **Round 15（2026-11-27）**：`--code-task` 默认改发真 git bundle（`git bundle create --all`，含完整提交历史；工作树有未提交改动时警告，改动本身不在 bundle 里）。ChatGPT 与 Gemini Task 默认 bundle（前者已核实能据此建 clone 并跑 `git apply --check` 与完整 `npm test`；后者有 git，本地 clone 失败时指令要求如实汇报并停下）；Gemini Chat（无 git）与 Claude（无核实记录）默认仍用 tracked-sources zip。`--code-task-format bundle|zip` 可显式切换；bundle 生成失败（无 git、无提交、超 50 MiB）时降级为 zip 并明确报告，绝不静默。

- **Round 16 item 2（2026-11-28）**：ChatGPT 网页上传口拒绝 `.bundle` 扩展名——真机验证 2/2 `ATTACH_UPLOAD_FAILED`（setter 找到 input，但无 composer-attachment chip；Gemini 侧同一 bundle 可 clone）。与 input 的 `accept` 属性（文档 input 无此属性，且 `DOM.setFileInputFiles` 绕过 picker）和大小（1.2 MB）无关，是 ChatGPT 自身的文件类型检查。故 ChatGPT 的 `--code-task` 默认改发 zip，同样以 `warnings`/`fallback` 报告降级原因；显式 `--code-task-format bundle` 仍保留。Gemini Task 的 bundle 默认不变（已真机验证可 clone）。注意：`.zip` 在 ChatGPT 网页能否贴上，本轮没有真机证据（公开资料说法不一），需第 16 轮真机验证确认。**纠错（Round 18，2026-11-28）：本条原写“同一 input 贴 `.txt` 正常”——误归因。D3 的 `.txt` 3/3 成功是在 Gemini 上，不是 ChatGPT；ChatGPT 网页上至今无任何文件贴上的真机证据。**

- **Round 17 item 1（2026-11-28）**：第 16 轮真机验证（REPORT-4f8f8db5.md §3）确认 `.zip` 也被 ChatGPT 网页拒绝——2/2 `ATTACH_UPLOAD_FAILED`（zip 生成正常，185 个文件），与 `.bundle` 相同。**纠错（Round 18，2026-11-28）：本条原写“ChatGPT 网页不接受档案类附件，只接受单个文本文件（`.txt` 在 D3 验证里 3/3 成功）”——误归因且已被第 17 轮真机证伪。D3 的 `.txt` 3/3 成功是在 Gemini 上；第 17 轮验证里 `.txt` 拼接文件在 ChatGPT 上同样贴不上（`ATTACH_UPLOAD_FAILED`，与 bundle/zip 完全一致的 diagnostics）。ChatGPT 网页上至今无任何文件贴上的真机证据。**故 ChatGPT 的 `--code-task` 默认改发**拼接文本文件**（`--code-task-format text`）：全部 tracked sources 按路径排序拼进一个 `.txt`，每文件前加 `===== <path> =====` 路径头，开头一行总说明（文件数、HEAD/分支）；provider 按路径头拆分、写出文件后再跑 `git apply --check` + 完整 `npm test`（ChatGPT 沙箱仍有 Git 2.47.3 + Node 22.16.0，验证能力不变，只是没有可 clone 的仓库）。第 16 轮的 ChatGPT bundle→zip 前置降级随之删除（zip 同样贴不上，降级无意义）；降级链保留一般形状：bundle 生成失败降 zip、text 生成失败降 zip，原因一律进 `warnings[0]` 与 `fallback: {from, reason}`，绝不静默。显式 `--code-task-format bundle|zip` 用于 ChatGPT 时仍按原样走、失败如实报错。Gemini Task 默认 bundle、Gemini Chat 与 Claude 默认 zip 均不变（已验证通过）。另修一处结果缺口：第 16 轮 attach 失败时结果 JSON 里的 `warnings`/`fallback` 为 null——`wfa broker ask --wait --json` 打印的是原始 turn 记录，`codeTask` 只挂在返回对象上；现失败路径（及完成路径同一打印点）把 `codeTask`（`format`/`warnings`/`fallback`）并进打印的 JSON。

- **Round 19 item 1（2026-11-28）**：第 18 轮真机验证的决定性诊断——ChatGPT 的目标 input 在 setter 时是 `disabled:true`、`visible:false`（rect 0×0），`inputDescAfter` 才变 `disabled:false`；33 字节 `.txt` 也贴不上，证实是机制问题不是体积。根因：ChatGPT 的 file input 在用户点击附件触发器激活上传 UI 之前是禁用态，React 不监听它；wfa 之前直接对静态 input 做 `DOM.setFileInputFiles`，从未执行前置动作（Gemini 早就有：点 trigger → 菜单 → 等 input 新挂载）。修复：ChatGPT 的 `buildUploadJs()` 现在点触发器 `button[aria-label="添加文件等内容"]`（中文 UI 已确认；英文候选 `button[aria-label="Add files"]` 未在真机核实）、等 input 变可用（约 2 秒），仍禁用则点菜单里的「附加文件」/「上传文件」/"Upload" 项兜底（再约 4 秒），始终不启用则 fail-closed 报 `file_input_still_disabled` 附 diagnostics；触发器找不到时回退到静态 input。真机验证待第 19 轮确认 chip 是否出现。

本地 Agent 的应用 + 检查 + 测试是**执行**，不是替 wfa 思考，因此不违反“用户明确指定调用 `wfa` 时本地 Agent 严禁自行思考或替代回答”（需求 §一.3）。实现：`buildCodeTaskInstructions`（`src/engines/cdp-engine.js`，按 provider / Gemini 模式分流）+ `--code-task`（`wfa cdp ask` / `wfa broker ask`）。
