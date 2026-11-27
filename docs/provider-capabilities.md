# Provider 能力（真机核实，2026-11-26）

wfa 默认设置：需要修改的代码，必须以代码包（git bundle 或带 `.git` 的 zip）传给 provider，并指定 provider 跑 `git apply --check` 和完整 `npm test`。

## ChatGPT

- 能用 GitHub API 读指定 commit 的文件与目录树，但**不能 clone**（执行容器解析不了 github.com，强制指定 IP 也失败）。
- 给 git bundle 或带 `.git` 的 zip 后能自建 clone、跑 `git apply --check` / `--stat` 和完整 `npm test`。
- 已核实环境：Git 2.47.3、Node 22.16.0、npm 10.9.2（满足本仓库 `package.json` 的 Node ≥22.15.0）。

## Gemini Chat 模式

- 不能读 GitHub；沙箱只有 Python 3.10，没有 node/npm/git/patch。
- 能解压源码 zip、改代码、用 `diff -u` 出补丁，但**跑不了 `npm test`**。

## Gemini Task 模式

- Pro 可以 clone 仓库，免费版账户不可以。
- 有 Node 18.20.4 + npm 9.2.0，不能联网装依赖。
- 注意：本仓库要求 Node ≥22.15.0，Task 模式的 Node 18.20.4 不满足，完整 `npm test` 在此环境下跑不起来；需要以 ChatGPT 的环境为准，或先升级 Task 环境的 Node。

## Gemini 网页端解压

- Gemini 网页端**能解压 `.zip`**（用户 2026-11-26 纠正；早前 "T2 只看到文件名列表" 的说法是错的）。D3 的 zip 测试设计（传 zip、让 Gemini 读里面仓库）成立；`REPO_UNREADABLE` 说明上传本身失败，不是 Gemini 解不开 zip。

## 验证兜底（round 12，2026-11-27）

默认规则“改代码必须让 provider 跑 `git apply --check` 和完整 `npm test`”只对能跑它的 provider 生效；跑不了的 provider 改走补丁交接：

- **ChatGPT**：沙箱有 Git 2.47.3 + Node 22.16.0，可跑 `git apply --check` / `--stat` 与完整 `npm test`。`--code-task` 的提示词要求它在沙箱内验证并汇报确切结果（包括 Node/npm 版本与失败）。
- **Gemini Chat 模式**：沙箱只有 Python 3.10，无 git/node/npm/patch，跑不了 `npm test`。提示词要求它交付完整的 `diff -u` 补丁，**不得声称跑过任何检查或测试**；本地 Agent 收到补丁后应用、跑 `git apply --check` 与完整 `npm test`。
- **Gemini Task 模式**：有 git 与 Node 18.20.4 + npm 9.2.0，可跑 `git apply --check` 并尝试测试，但 Node 18 低于本仓库要求的 >=22.15.0，完整 `npm test` 的结果不一定作数。提示词要求它汇报 Node 版本与每步的确切结果，并始终交付完整的 `diff -u` 补丁，由本地 Agent 应用并做完整验证。
- **Claude 网页版**：本工作流没有核实过的沙箱验证能力记录，不做任何假设。提示词要求它交付完整的 `diff -u` 补丁，**不得声称跑过 `git apply --check` 或 `npm test`**；本地 Agent 应用、检查并测试。

- **Round 15（2026-11-27）**：`--code-task` 默认改发真 git bundle（`git bundle create --all`，含完整提交历史；工作树有未提交改动时警告，改动本身不在 bundle 里）。ChatGPT 与 Gemini Task 默认 bundle（前者已核实能据此建 clone 并跑 `git apply --check` 与完整 `npm test`；后者有 git，本地 clone 失败时指令要求如实汇报并停下）；Gemini Chat（无 git）与 Claude（无核实记录）默认仍用 tracked-sources zip。`--code-task-format bundle|zip` 可显式切换；bundle 生成失败（无 git、无提交、超 50 MiB）时降级为 zip 并明确报告，绝不静默。

- **Round 16 item 2（2026-11-28）**：ChatGPT 网页上传口拒绝 `.bundle` 扩展名——真机验证 2/2 `ATTACH_UPLOAD_FAILED`（setter 找到 input，但无 composer-attachment chip；同一 input 贴 `.txt` 正常，Gemini 侧同一 bundle 可 clone）。与 input 的 `accept` 属性（文档 input 无此属性，且 `DOM.setFileInputFiles` 绕过 picker）和大小（1.2 MB）无关，是 ChatGPT 自身的文件类型检查。故 ChatGPT 的 `--code-task` 默认改发 zip，同样以 `warnings`/`fallback` 报告降级原因；显式 `--code-task-format bundle` 仍保留。Gemini Task 的 bundle 默认不变（已真机验证可 clone）。注意：`.zip` 在 ChatGPT 网页能否贴上，本轮没有真机证据（公开资料说法不一），需第 16 轮真机验证确认。

本地 Agent 的应用 + 检查 + 测试是**执行**，不是替 wfa 思考，因此不违反“用户明确指定调用 `wfa` 时本地 Agent 严禁自行思考或替代回答”（需求 §一.3）。实现：`buildCodeTaskInstructions`（`src/engines/cdp-engine.js`，按 provider / Gemini 模式分流）+ `--code-task`（`wfa cdp ask` / `wfa broker ask`）。
