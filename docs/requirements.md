# web-first-ask (wfa) 用户需求规格书

* **定位**：单机使用的 Node.js CLI（原生 CDP 驱动 Chrome，零运行时依赖，不再依赖 `ask-bridge`）+ 极简 Skill。

* **说明**：本文仅定义**目标、能力与边界约束**，不限定具体实现方式；缺陷跟踪与各分支实现细节见仓库 `docs/backlog.md`。

* **更新日期**：2026-11-27

## 一、核心目标与架构定位（原 #1、#2、#3、#5、#11、#15）

1. **脱离 `ask-bridge`**：核心能力完全由 `wfa` 自身完成，不再依赖上游 `ask-bridge`。

2. **重 CLI、轻 Skill**：大部分能力内置在 `wfa` CLI 中；Skill 保持极简，仅负责引导本地 Agent（Codex、Workbuddy 等）正确调用 `wfa`，尽量减少上下文与 token 消耗。

3. **外接大脑分工**：

   * 让本地 Agent 通过 `wfa` 调用 **Gemini（新会话默认 Task 模式）**、**ChatGPT 网页版（沿用网页端持久保存的高思考强度）**、**Claude 网页版** 完成规划、检查、排错与实现；

   * 凡是网页端 provider 能负责的工作全部委派，本地 Agent 仅在 provider 无法获知本地信息或无法直接操作本地环境时代劳；

   * **用户明确指定调用 `wfa` 时，本地 Agent 严禁自行思考或替代回答**（用户另有说明的除外）。

4. **默认开启 Debug 问题记录**：

   * 默认开启问题记录模式（允许手动关闭），使用 `wfa` 遇到失败或异常时自动落盘，并支持本地 Agent 手动补充复现信息；日志需有大小上限，避免长期无限膨胀；并发写入须经 store 锁串行化，不得丢失条目（第 55 轮 F11）；

   * Skill 需明确约束本地 Agent：遇到 `wfa` 问题**只记录如何复现，严禁自行修改或修复 `wfa` 自身代码**。

## 二、多模型协作与并发调度（原 #4、#6、#7、#10、#27）

1. **默认多 provider 并行提问**：支持同时向多个 provider 提问以获得更好结果；未指定 provider 时，默认同时向 **ChatGPT 网页版 + Gemini** 提问，各自产出互不干扰。

2. **高并发与锁可靠性**：至少支持 **4 个 Gemini + 4 个 ChatGPT** 同时运行、互不串台且各自稳定拿到结果；Windows 并发场景下的锁与状态写入必须严格排他、内容完整，不得因并发文件竞争偶发报错或损坏状态。启动时撞上实例锁冲突须如实报出 `BROKER_LOCKED`（提示过几秒重试），不得以 `BROKER_TIMEOUT` 掩盖（D16）。

   *第 61 轮修正（D17，2026-12-01）：上述"4+4 同时运行"对**在途生成**不再成立。2026-11-30 同一秒内起了 4 个 Gemini Task 会话，几天内第二次触发 Google 账号级风控；broker 调度器默认 4/8 与仓库 AGENTS.md 一期规则（每 provider 最多 1 个在途生成，全局最多 2 个）直接冲突。现行规则：在途生成每 provider 最多 1 个、全局最多 2 个（broker 调度器默认值与 fan-out 上限一致）；超限的 turn 排队等待，不失败。不同会话仍可并行排队，同会话严格串行。*

   *第 65 轮补充（2026-12-01）：这两个上限现在也出现在 `/status` 里（`scheduler.maxPerProvider` / `maxTotal`），限流不用再读源码常量确认。*

3. **同 provider 新会话错峰**：同一 provider 并发发起新会话时，必须强制随机间隔 **3–5 秒**，模拟真人操作节奏，避免同时触发风控。

4. **代码仓库读取与改代码规则**：

   * **需要修改代码的任务（默认）**：必须直接向 provider 提供代码包，并要求其执行 `git apply --check` 与完整 `npm test` 后再交付；

   * **代码包新鲜度（D14）**：附给 provider 的代码包必须处于本地仓库当前 HEAD；包的 HEAD 落后时 `wfa` 应在发问前拒绝并同时报出包与本地的 HEAD（`--code-task-allow-stale-baseline` 可显式放行有意的旧基线）；未传 `--code-task` 的追问不得擅自重新打包上传，是否附包由调用方决定。

   * **提示词过大时转附件（第 71 轮）**：`wfa cdp ask --max-prompt-bytes <n>`（默认 120000 字节 UTF-8，环境变量 `WFA_MAX_PROMPT_BYTES`，0 关闭）——最终提示词（`--code-task` 改写后）超过上限时，完整提示词写到 `home/tmp-prompts/` 下的临时文件并作为附件发出，提示词本身替换为一句"读附件里的完整提示词并直接回答"；临时文件在 turn 到达终态后删除，超过 24 小时的残留文件下次转换时清理。结果里报告 `promptConvertedToFile`（文件名、字节数、上限）。注意与 `wfa code` 的 `PROMPT_OVERSIZE` 拦截不同：那条路径是直接拒绝超限提示词，这条 CLI 路径是转换后继续发——粘贴的超长提示词会被上游悄悄截断，附件则会被完整读取。

   * **用量限制页快失败（D15）**：provider 打开用量限制页而非编辑器时，`wfa` 应在页面沉淀后快失败（原因 `provider_limits_page`），不得等满整个 `--timeout`；限制页是持续的账号状态，不可重试。

   * **登录墙快失败（第 75 轮）**：provider 未登录而非编辑器时，`wfa` 应在等编辑器的轮询里快失败（原因 `login_required`，状态 `needs_human`），不得等满整个 `--timeout`；与编辑器就绪后的登录检查同义（登录后重试），不属于 F14 限制类，不触发 fail-closed。

   * **任何风控/限制信号都须第一时间停手并报告用户（F14，第 59 轮）**：任一 provider 出现任一风控或限制信号（用量限制页、账号限制跳转、速率限制、人工验证挑战等）时，当轮须在提交前快失败，不得提交、不得重试、不得重发，fan-out 中其余 provider 仅在未受影响时继续；限制须在 CLI 输出中显著报出（provider、信号、证据标题与 URL），同时进 `--json` 结果与默认开启的 debug 日志，不得只埋在日志里，也不得被 broker/fan-out 路径吞掉；fan-out 总结果顶部须标出受限的 provider。限制类原因（`provider_limits_page`、`provider_restricted`、`provider_rate_limited`、`human_verification_required`）一律不可重试；`login_required` 不属于此类（可登录后重试）。

   *第 71 轮补充（F14 信号源）：除 DOM 检测（限制页标题、账号限制跳转）外，turn 还被动监听工作标签页上第一方 Document/XHR/Fetch 响应的 HTTP 429——429 从不渲染可见页面时 DOM 看不见它。信号只影响当轮：编辑器就绪后与提交前各检查一次，命中即以 `provider_rate_limited`（信号 `network_http_429`）快失败；不设全局锁、不停其他 provider、不新增恢复命令。*

   * **纯阅读/查证类代码任务**：优先让 provider 自行读取 GitHub 代码；因缓存等原因读不到时，由本地 Agent 打包代码再发给 provider；请求状态不明时不得盲目重发。

5. **交互问答边界**：provider 遇到不了解本地情况的问题时，先由本地 Agent 代答；涉及无法确定的用户决策必须询问用户，得到答复后再继续，不得擅自猜测。

## 三、浏览器控制、反风控与拟人化（原 #13、#14、#19、#21、#23、#24、#25）

1. **原生 CDP 驱动与低特征暴露**：使用 CDP 接口控制真实 Chrome（不用 Playwright 以规避 ChatGPT 风控）；保持贴近普通用户浏览器的最小化启动参数与协议调用，减少自动化暴露面。

   *第 61 轮修正（D17，2026-12-01）：`--disable-blink-features=AutomationControlled` 已移除——固定调试端口下原生 `navigator.webdriver` 本来就是 `false`（RESONEO 2026-10 BotGuard 2×2：结果跟随原生 webdriver 值，flag 本身不构成区分；2026-12-01 Windows 真机验证：固定端口 23498、无 flag → webdriver false）。调试端口固定（默认 9222 起向上找空闲端口，冲突时换下一个固定端口，永不回落到端口 0——端口 0 本身就会让原生 webdriver 为 true）；端口 0 或非法端口启动即报错。不得以 stealth 插件、JS webdriver 补丁或改过驱动来补偿 flag 的移除。*

   *第 63 轮修正（D18，2026-12-01）：Chrome 158 对显式非零调试端口不写 `DevToolsActivePort` 文件（第 62 轮真机验证：端口在监听，文件始终不出现，第 61 轮启动因此超时失败），启动不再只等这个文件——改为轮询 `http://127.0.0.1:<port>/json/version` 拿 `webSocketDebuggerUrl`（文件仍作为备用信号），探针成功后自行把该文件写一份（端口 + ws 路径），使 recovery、broker client、`findDevToolsPort` 等读文件方继续工作。固定端口设计不变，永不回落到端口 0。*

2. **双模式与前台无干扰**：支持后台/无干扰模式（不得抢占前台焦点、不得干扰桌面工作或全屏游戏）与前台可见模式（便于调试或人工审阅/接管）。ChatGPT 永远是 headful-hidden（后台 = 有界面、屏内固定位置、沉底、绝不抢占前台），不提供 ChatGPT headless——标准 headless 会被 Cloudflare 拦截；`--mode headless` 对 ChatGPT 自动降级为后台模式，并在结果里如实报告（`browser.modeRequested` / `modeDowngradeReason`）。Headless 只用于 Gemini。

   *第 61 轮修正（D17，2026-12-01）：后台模式不再把窗口移到屏幕外。旧的 `--window-position=-2000,-2000` 本身就是一个指纹（`screenX/screenY === -2000`）；现在后台/headful 窗口以合法屏内坐标启动（x 60–140、y 40–100），启动成功后仅在后台模式下一次性把窗口沉到底部（Windows `SetWindowPos` HWND_BOTTOM，并把焦点还给启动前的前台窗口；`Target.activateTarget` 不会把沉底窗口重新抬起，2026-12-01 Windows 真机已验证）。沉底失败只记日志、窗口保持可见继续跑，永不悄悄回落到 -2000。注意：沉底窗口的 `visibilityState` 仍为 `"hidden"`，这是预期现象，不是失败；本次修正只解决坐标指纹，不解决"隐藏标签页交互"本身。*

   *第 63 轮修正（2026-12-01，用户决定 2026-12-01 02:44 JST）：窗口坐标一次定好、之后固定——由 profile 路径的 SHA-256 哈希确定（同一 profile、同一机器每次启动同一个坐标；不同 profile/机器坐标不同）。第 61 轮的每次启动重抖是反常的：真实用户的窗口坐标是稳定的，Chrome 会恢复上次位置，只有用户移动窗口时才变。沉底行为不变。*

   *第 65 轮补充（D19，2026-12-01）：后台模式不再最小化窗口。第 37 轮的最小化（SAFE_START + 后台，anchor 存在后立即最小化，防新建窗口抢前台）与第 61/63 轮的屏内目标冲突——第 64 轮真机验证：turn 进行中 screenX/screenY = -25600，provider 页面看到的仍是屏外坐标，正是 D17 ① 要消除的指纹。前台保护现由第 61 轮的沉底（HWND_BOTTOM + 焦点恢复）单独负责；沉底失败时窗口保持在屏内固定位置继续跑（第 61 轮已接受的设计）。ADOPT 从不最小化，仍不触碰。*

   *第 71 轮补充（D5/D6，Gemini 忙信号）：Gemini 还在思考（模型思考块打开、或工具调用进行中）时不显示停止按钮，只看停止按钮会把"思考中"误判为"已完成"。读状态时除停止按钮外还检查 `model-thoughts[aria-busy="true"]`、`.thinking-indicator`、工具调用卡片/状态——须真正处于忙状态（`aria-busy="true"`、思考类名、或含 spinner 子节点）且可见（非零矩形）才算忙；命中的种类记进 `busySignals` 证据。忙不是停滞：忙的 turn 继续等，不走 420 s 停滞分类。*

3. **单 Chrome、单 Profile、多标签复用**：不同 provider 共用同一个 Chrome 窗口与同一套 Profile，不同会话使用独立标签页；避免频繁开关 Chrome，确认拿到结果前不随意关闭，需要人工干预时保留窗口；人工登录与二次验证过程不得被自动跳转打断。

   *第 67 轮修正（D20，2026-12-01）：浏览器是常驻的受管资源，不随任何单个命令的进程结束而关闭——`wfa cdp login` 成功后不再发 `Browser.close`（旧代码只在有 broker 运行时才跳过关闭，broker 本身并不维持浏览器存活；桌面脚本因此不再需要 `broker start --detach`，`wfa broker stop` 也从不触碰浏览器）。锁过期/缺失、或 `DevToolsActivePort` 文件过期时，recovery 不再直接要求人工处置——改为从 profile 占用者发现浏览器：取占用进程命令行里的 `--remote-debugging-port`，探针验证（`cdpProbe` + 监听 pid 须与占用者一致）后 ADOPT 并修复/对齐锁。Fail-closed 边界不变：占用者不唯一、命令行无端口或端口为 0、探针不通、监听 pid 不符、锁损坏时，仍要求人工处置，不猜测。*

4. **隐私与环境一致性**：

   * 开启 WebRTC 防泄漏，避免暴露真实/局域网 IP；

   * 浏览器时区需保持为 `Asia/Tokyo`（若本机系统时区已是 `Asia/Tokyo`，则无需额外强制覆写）。

5. **拟人化防风控核心原则——防短时间高密度操作**：

   * **允许并发跑多个大任务**（真人同时进行数个长任务很正常，无需人为要求大任务间隔几十分钟），但**严禁短时间内高密度密集操作**（人类无法完成的瞬时操作脉冲）；

   * 日常操作随机间隔 **1–2 秒**，批量操作随机间隔 **4–6 秒**，大批量连续操作需有批间长休眠，并对单 provider 的短时间窗口操作密度做平滑上限保护；

   * 关键交互尽量模拟真实用户操作而非明显脚本痕迹（逐字拟人打字可选开启、默认关闭；完整鼠标移动曲线默认开启）。

   *第 61 轮修正（D17，2026-12-01）：关键点击优先用真实输入事件（`Input.dispatchMouseEvent`，`isTrusted: true`）——Gemini 模式切换与上传/附件触发按钮；`.click()` 保留为最后兜底，并记录实际走的路径（`modeClickMechanism` / `uploadClickMechanism`）。provider 界面本身失败（`gemini_mode_failed` / `attach_upload_failed`）后整批停手：不再启动同一 provider 的下一 turn（fan-out 的仓库回退不启动；broker 排队的同 provider turn 以 `provider_fail_closed` 失败；之后提交的同 provider turn 在提交时即失败），其他 provider 不受影响。*

   *第 65 轮补充（F10，2026-12-01）：输入事件可取证——`WFA_INPUT_TRACE=1` 时 turn 在工作标签页上装一个输入事件监听（逐字符 keydown、鼠标移动/按下/抬起，`Page.addScriptToEvaluateOnNewDocument` + 当前文档注入），提交后把样本读回终态证据（`evidence.inputTrace`，含 counts 与事件数组，鼠标轨迹采样 1/5、上限 500）。默认关闭，仅供诊断（例如 send 未确认时确认按键与点击是否真的到达了页面）。*

6. **中英文界面兼容**：ChatGPT 与 Gemini 的核心功能（收发、停止、读回答、上传附件、模式切换、登录识别、删除会话）需同时支持中文和英文网页界面。

## 四、多形态输入、附件与下载（原 #8、#12、#20）

1. **多形态输入**：支持多样化的提问与上下文输入形式，满足不同使用场景。

2. **全格式附件上传**：支持上传与读取 ChatGPT、Gemini 网页端支持的各类附件（包括但不限于压缩包、图片、文档等，Gemini 支持解压 `.zip`），并在提交前确认附件已真正生效。

3. **代码包下载**：当 provider 回复生成可下载的代码包或附件时，`wfa` 需能自动下载到本地并保证文件完整。*第 77 轮补充（F4，2026-12-02）：下载点击钩子只作用于当前轮次（共享外层轮容器：最后一条用户消息与最后可见下载控件的最低公共祖先——第 79 轮修正，第 77 轮的“标记 + 后继兄弟”在真机 DOM 上是错的，标记的 nextElementSibling 为 null；第 81 轮修正守卫：第 79 轮的“轮容器内除最后一条外还有其他标记即历史轮”在真机 DOM 上也是错的，每条用户消息是两层嵌套标记（外层包装 + 内层内容，带附件的轮次还在同一包装内多一个附件块标记），守卫改为包含折叠判定——只有不在最后一条消息的最外层标记祖先内的标记才算另一轮；无用户标记时回退整页并以 `scoped:false` 标明），历史消息卡片永不被点击；浏览器取消下载时经 `Browser.downloadProgress` 事件以 `DOWNLOAD_CANCELED` 快速失败（而非烧完轮询超时），已落地的部分文件保留、turn 仍按完成计；`--json` 与人类可读输出均打印 `downloads[]`（文件 + 大小 + 路径，仅在实际捕获到时）；`wfa cdp download --url <conversation-url>` 可在不发起新 turn 的情况下抓取已有会话的下载（provider 由 URL 推断，默认目录 `<home>/downloads`）。第 83 轮补充：`wfa cdp download` 打开已有会话后先等页面水合——轮询直到至少一条用户消息标记或一个可见下载控件出现（250 ms 间隔，以剩余 `--timeout` 为上限；第 82 轮真机证据：打开 3 秒时标记 0、控件 0、body 56，6 秒时标记 4、控件 2、body 482；直接在编辑器出现后立即查找会把“还没渲染”误报成 `DOWNLOAD_CONTROL_NOT_FOUND`），页面始终不渲染则以 `DOWNLOAD_HYDRATION_TIMEOUT` 快速失败并附最后一次探测状态（标记/控件/body 长度/等待毫秒），点击钩子不在未渲染的页面上运行；ask 路径不需要这一步——turn 本身约 27–35 秒，捕获时页面早已水合。第 82 轮真机已验证 ask 路径：scoped hook 只抓最新轮文件、人类 `Downloads:` 输出带文件落盘。下载控件选择器仍是 best-effort：`button[aria-label*="下载"]` 分支已在真机 DOM 上核实（第 78 轮取证：2 个按钮均为 aria "下载文件"，其余三分支 0 命中），其余三分支仍待核实。*

## 五、会话复用与清理（原 #9、#22、#29）

1. **同会话续聊**：同一任务会话尽量交给 provider 里的同一个远端对话以保留上下文、便于管理，避免不断开新对话；接近平台轮次上限（约 40 轮）时再提示或换新。

2. **自动清理**：仅对“一次性新会话”在确认拿到结果后自动清理（允许用户选择保留）；命名/续聊会话默认保留，未完成会话不得自动误删。

   *第 71 轮补充（临时对话）：`wfa cdp ask --temp-chat`（默认关闭，不可与 `--conversation-id` 联用）用 provider 原生临时对话跑一次性 turn，不留会话：ChatGPT 直接进临时对话 URL，Gemini 在工具栏点临时对话按钮（可信点击优先）。实际进入临时对话的 turn（证据 `tempChatApplied`）不走一次性清理——临时会话本身不留痕，没有可删的东西，结果里记 `cleanup: {status: "skipped", reason: "temporary_chat_ephemeral"}`；没进临时对话的 turn 照常清理。*

3. **手动批量清理**：

   * 提供清理 `wfa` 打开的会话的能力，支持**全清**或**保留未完成**等模式，且**只能清理 `wfa` 创建的会话，绝不得误删用户原有对话**；

   * 批量清理不得每删一条就新开一个标签页，需控制节奏（含批间停顿）并如实区分已确认删除与失败/跳过数量。

## 六、工程与安全边界（原 #16、#17、#18、#26、#28）

1. **单机信任模型**：单机单操作者使用、不涉及远程暴露，不做不合理的安全性拦截或敏感材料发送限制；保持代码简洁、可读性好、零运行时依赖。

2. **实测为准与测试防风控**：开发过程不过分堆砌测试，以真实环境实测为准；验收与测试重点是避免短时间高密度操作脉冲（而非人为拉长到几十分钟）；参考历史 `ask-bridge` 测试结果时不可盲信。

3. **冲突透明**：如需求之间在技术实现上存在冲突，必须先告知用户来取舍，不得私自违背需求自行设计。

## 七、已核实的 Provider 沙箱能力（客观事实参考，2026-11-26）

| Provider / 模式 | 读取 GitHub | 沙箱运行环境 | 代码修改与验证能力 |
| ----- | ----- | ----- | ----- |
| **ChatGPT 网页版** | 可用 GitHub API 读指定 commit 的文件与目录树；**不能 `git clone`**（容器无法解析 `github.com`，强指 IP 也失败） | Git `2.47.3`、Node `22.16.0`、npm `10.9.2` | 传入 `git bundle` 或带 `.git` 的 zip 后，可自建 clone、跑 `git apply --check` / `--stat` 与**完整 `npm test`** |
| **Gemini Chat 模式** | **不能读 GitHub** | 仅 Python `3.10`（无 `node` / `npm` / `git` / `patch`） | 可解压源码 zip、改代码并用 `diff -u` 生成补丁；**跑不了 `npm test`** |
| **Gemini Task 模式** | **Pro 账户可 `git clone` 仓库**；免费版账户不可以 | Node `18.20.4`、npm `9.2.0`（不可联网装依赖） | 可在沙箱内操作源码与运行离线测试（注意 Node 版本为 `18.20.4`，不满足 `>=22.15` 的项目需留意兼容性） |
