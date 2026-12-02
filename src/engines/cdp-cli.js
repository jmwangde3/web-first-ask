import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { getHomeDir } from "../paths.js";
import { WfaError } from "../errors.js";
import { recoverBrowser } from "../browser/recovery.js";
import { connectCdp } from "../browser/cdp.js";
import * as defaultDriver from "../browser/driver.js";
import * as chatgptAdapter from "../browser/adapters/chatgpt.js";
import * as geminiAdapter from "../browser/adapters/gemini.js";
import * as claudeAdapter from "../browser/adapters/claude.js";
import { sleep as defaultSleep } from "../util.js";
import { readBrokerRecord, isInstanceAlive } from "../broker/lifecycle.js";
import { ensureBroker, createTurn, waitForTurn, waitForSubmission, diagnoseBrokerUnreachable } from "../broker/client.js";
import { spawnDetachedBroker } from "../broker/cli.js";
import { stageCdpResponse as defaultStageCdpResponse } from "./cdp-stage.js";
import { expandAttachmentInputs } from "../attachments.js";
import { readConversation as defaultReadConversation } from "./cdp-read.js";
import { runCdpFanout as defaultRunCdpFanout, retryFanoutProvider as defaultRetryFanoutProvider, normalizeGeminiMode, buildCodeTaskInstructions as defaultBuildCodeTaskInstructions, prepareCodeTask as defaultPrepareCodeTask, codeTaskVerification as defaultCodeTaskVerification, resolveCodeTaskFormat, restrictionSummary, formatRestrictionLines, fanoutRestrictions, runCdpDownload as defaultRunCdpDownload } from "./cdp-engine.js";
import { runCdpCleanup as defaultRunCdpCleanup, deleteOneOffConversation as defaultDeleteOneOffConversation } from "./cdp-cleanup.js";
import { checkCodeTaskPackageFreshness as defaultCheckCodeTaskPackageFreshness } from "../repository-archive.js";
import { maybeRepoFallback as defaultMaybeRepoFallback } from "./cdp-repo-fallback.js";
import { prepareTaskSubmission as defaultPrepareTaskSubmission, completeTaskSubmission as defaultCompleteTaskSubmission, bindTaskTarget as defaultBindTaskTarget, readTaskRecord as defaultReadTaskRecord } from "../task-protocol.js";
import { buildTrioComparison as defaultBuildTrioComparison, writeTrioComparison as defaultWriteTrioComparison } from "../trio.js";
import { extractFileBlocksToDisk as defaultExtractFileBlocks } from "../stage.js";

const DEFAULT_ADAPTERS = {
  chatgpt: chatgptAdapter,
  gemini: geminiAdapter,
  // F5: Claude adapter registered here (login + ask validation). The
  // broker turn validation and conversation store still only accept
  // chatgpt/gemini — see the F5 note in cdp-engine.js.
  claude: claudeAdapter,
};

const VALUE_FLAGS = new Set([
  "provider",
  "providers",
  "retry-provider",
  "run-dir",
  "out-dir",
  "download-dir",
  "input",
  "prompt",
  "prompt-file",
  "mode",
  "gemini-mode",
  "code-task-format",
  "timeout",
  "settle",
  "chrome-path",
  "min-interval",
  "conversation-id",
  "request-id",
  "run-id",
  "max-prompt-bytes",
  "workspace",
  "file",
  "url",
  "task-id",
  "wait",
  "out",
]);

function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const equalAt = token.indexOf("=");
    const name = token.slice(2, equalAt === -1 ? undefined : equalAt);
    if (!name) throw new WfaError("ARGUMENT_ERROR", `Invalid option: ${token}`);
    let value;
    if (equalAt !== -1) {
      value = token.slice(equalAt + 1);
    } else if (VALUE_FLAGS.has(name)) {
      value = argv[++i];
      if (value === undefined || value.startsWith("--")) {
        throw new WfaError("ARGUMENT_ERROR", `Option --${name} requires a value.`);
      }
    } else {
      value = true;
    }
    // --file 可重复：累积为数组，不覆盖
    if (name === "file") {
      if (!options.file) options.file = [value];
      else if (Array.isArray(options.file)) options.file.push(value);
      else options.file = [options.file, value];
    } else {
      options[name] = value;
    }
  }
  return { positional, options };
}

// Round 16, item 5 — --json output must be exactly one JSON document on
// stdout. Round 15 (REPORT-e586357d) corrupted a captured ask2 JSON: a
// `[cdp] cleanup:` line landed in the same capture as the JSON, so the
// file was not valid JSON while the broker record was intact. Two causes:
//   (a) process.stdout is asynchronous when redirected to a file/pipe
//       while process.stderr is synchronous, so a fire-and-forget
//       stdout.write of a large JSON flushes in chunks and a later
//       stderr.write can land in the middle of it (reproduced: a
//       post-JSON stderr line at byte 131153 of a 200 KB JSON through a
//       merged pipe). Build the complete string first, write it in one
//       call, and wait for the flush before returning, so no later log
//       line can overtake it. Injected test streams append
//       synchronously, so they resolve immediately; only the real
//       process.stdout awaits the write callback.
//   (b) the `[cdp] cleanup:` line itself (see the two cleanup sites
//       below) is not emitted in --json mode: the cleanup outcome is
//       already in the JSON payload (result.cleanup), and the line is
//       otherwise emitted on every completed one-off --json ask, so any
//       capture that merges stdout and stderr is corrupted by it.
// Residual hazard (out of this item's scope): other stderr diagnostics
// emitted during a --json run (code-task, cooldown, repo-fallback,
// stage-skipped, 40-turn warnings) would still land in a merged
// capture. Keep stdout and stderr separate when parsing --json output.
// Round 36, item 4a: closed for the ask path — every diagnostic above
// is now either already in the JSON payload (repoFallback, codeTask,
// cleanup, evidence.conversationWarning, sendCommittedAt) or recorded
// into it (stageError), so the stderr line is suppressed in --json
// mode and a merged capture stays one valid JSON document. The `wfa:`
// error lines stay: they are the failure contract, emitted only when
// no JSON document is printed on that path.
async function writeJson(stdout, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (stdout !== process.stdout) {
    stdout.write(text);
    return;
  }
  await new Promise((resolve, reject) => {
    stdout.write(text, (error) => (error ? reject(error) : resolve()));
  });
}

// Round 77, item 3: human-readable download lines. The --json path
// already prints downloads[] (round 45); only the human output was
// missing. One line per file, only when downloads were actually
// captured; nothing when null/empty.
function printDownloads(stdout, downloads, tag = "[cdp]") {
  if (!Array.isArray(downloads) || !downloads.length) return;
  stdout.write(`${tag} downloads:\n`);
  for (const d of downloads) {
    const size = Number.isSafeInteger(d?.sizeBytes) ? ` (${d.sizeBytes} bytes)` : "";
    const filePath = typeof d?.path === "string" && d.path ? ` — ${d.path}` : "";
    stdout.write(`  - ${d?.fileName || "(unnamed)"}${size}${filePath}\n`);
  }
}

function readStdin(firstByteTimeoutMs = 400) {
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { process.stdin.pause(); } catch {}
      resolve(Buffer.concat(chunks).toString("utf8").trim());
    };
    const timer = setTimeout(() => { if (!chunks.length) finish(); }, firstByteTimeoutMs);
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
    try { process.stdin.resume(); } catch {}
  });
}

function printCdpHelp(stdout = process.stdout) {
  stdout.write(`web-first-ask (wfa) — CDP Browser Kernel Engine

Commands:
  wfa cdp ask    --provider <chatgpt|gemini|claude> (--prompt <text> | --prompt-file <path> | stdin)
                 [--mode background|visible|headless] [--gemini-mode chat|task] [--conversation-id <id>] [--request-id <id>] [--json]
                 [--timeout <s>] [--settle <ms>] [--min-interval <ms>]
                 [--file <path|glob|dir>] [--download-dir <dir>] [--no-stage] [--no-wait] [--no-cleanup] [--workspace <dir>]
  wfa cdp ask    --providers <chatgpt,gemini> (--prompt <text> | --prompt-file <path> | stdin)
                 [--mode background|visible|headless] [--serial] [--out-dir <dir>] [--json]
                 [--timeout <s>] [--settle <ms>] [--min-interval <ms>]
                 [--file <path|glob|dir>] [--no-stage] [--no-wait] [--no-cleanup] [--workspace <dir>]
                 Fan-out (F2): same brief to each provider in parallel (one
                 in-flight turn per provider, at most two across providers),
                 each answer to <runDir>/<provider>/response.md, run record
                 <runDir>/fanout.json. --serial forces global serial execution.
  wfa cdp ask    --retry-provider <chatgpt|gemini> --run-dir <dir>
                 (--prompt <text> | --prompt-file <path> | stdin) [--json] [--no-cleanup]
                 Retry exactly one failed provider of a recorded fan-out run.
                 The prompt must hash to the recorded brief, and only a
                 definite pre-submit failure may be retried.
  wfa cdp trio   (--prompt <text> | --prompt-file <path> | stdin)
                 [--mode background|visible|headless] [--serial] [--out-dir <dir>] [--json]
                 [--timeout <s>] [--settle <ms>] [--min-interval <ms>]
                 [--file <path|glob|dir>] [--no-stage] [--no-cleanup] [--workspace <dir>]
                 Trio (N4): same brief to ChatGPT + Gemini in parallel
                 (fan-out machinery), one parent task ID + two child task
                 IDs, and a side-by-side comparison file
                 <runDir>/comparison.md noting who returned first and the
                 content-difference points. Also available as wfa trio.
  wfa cdp read   (--url <conversation-url> | --task-id <id>)
                 [--provider <chatgpt|gemini|claude>] [--mode background|visible|headless]
                 [--timeout <s>] [--wait <s>] [--no-reopen] [--json] [--out <path>]
  wfa cdp download --url <conversation-url>
                 [--provider <chatgpt|gemini|claude>] [--mode background|visible|headless]
                 [--timeout <s>] [--download-dir <dir>] [--json]
                 Capture an existing conversation's downloads without
                 running a new turn (F4, round 77); the provider is
                 inferred from the URL host when --provider is omitted.
                 Downloads land in --download-dir (default
                 <home>/downloads). No broker-side download command:
                 this is a direct CDP operation like wfa cdp read.
  wfa cdp status [--json]
  wfa cdp login  [--provider <chatgpt|gemini|claude>] [--mode visible|background]
                 [--timeout <seconds>] [--json] [--recover-off-origin]
  wfa cdp extract --input <answer.md> --out-dir <dir> [--json]
                 Extract FILE: blocks from a provider answer to disk (F3),
                 with an integrity self-check; a truncated answer is
                 refused, nothing is written. Never writes into a repo.
  wfa cdp cleanup [--provider <chatgpt|gemini|claude>] [--conversation-id <id>]
                 [--run-id <id>] [--all] [--url <url>] [--force] [--keep-unfinished] [--keep-named] [--dry-run] [--json]
                 Delete only the conversations this tool created (F7);
                 pre-existing conversations are never touched, and a
                 second run deletes nothing. --dry-run lists what would
                 be deleted without opening a browser. --url (R31) deletes
                 exactly one conversation by URL — the one-off sessions
                 the store never sees — and rejects any other URL.
                 Bulk mode (D11) uses ONE provider tab for the whole sweep,
                 navigates it to each conversation in turn, waits a
                 randomized 4–6 s between deletes and 10–20 s between
                 batches. No automatic cleanup exists: this explicit
                 command is the only trigger.

Options:
  --provider <name>          chatgpt, gemini, or claude
  --download-dir <dir>       F4: after a completed turn, capture provider-produced
                             downloads into this directory (size + SHA-256 verified);
                             recorded on the turn as downloads[]. For
                             wfa cdp download it is the capture target
                             (default <home>/downloads).
  --providers <a,b>          Fan-out (F2): comma-separated providers for one brief
  --serial                   Fan-out (F2): run providers one after another
  --out-dir <dir>            Fan-out (F2): run directory for per-provider files (default: <home>/runs/<runId>)
  --retry-provider <name>    Fan-out retry (F2): retry one provider of a recorded run; requires --run-dir
  --run-dir <dir>            Fan-out retry (F2): run directory holding fanout.json
  --prompt <text>            Prompt string
  --prompt-file <path>       Path to prompt file
  --file <path|glob|dir>     Repeatable attachment; native CDP uploads via DOM.setFileInputFiles
  --code-task                Item 9 (§二.4): package the working tree (round
                             17: a single concatenated text file by default
                             for ChatGPT — the web uploader rejects .bundle
                             and .zip at attach, live-verified 2026-11-28;
                             a real git bundle for Gemini Task, which
                             clones it; Gemini Chat and Claude keep
                             the tracked-sources zip, see --code-task-format),
                             attach it, and instruct the provider to verify
                             per its sandbox ability (item 11): ChatGPT runs
                             git apply --check + full npm test itself;
                             Gemini/Claude deliver a diff -u patch for the
                             local agent to apply, check and test. Not for
                             fan-out runs; requires a Git working tree.
  --code-task-format <bundle|zip|text>
                             Round 17: which package --code-task ships.
                             Default text for ChatGPT, bundle for Gemini
                             Task, zip for Gemini Chat and Claude; an
                             explicit value wins. If bundle/text creation
                             fails (no git, no commits, oversize) the zip
                             is used instead and the fallback is reported,
                             never silent.
  --code-task-allow-stale-baseline
                             Round 49 (D14): attach the --code-task
                             package even when it predates the local
                             HEAD. By default a stale package is refused
                             (CODE_TASK_STALE_BASELINE) before any turn
                             is spent; pass this only when the old
                             baseline is intentional. Without --code-task
                             nothing is bundled or uploaded.
  --mode <mode>              background (default for ask, visible for login), visible, or headless
                             Round 61 (D17) + round 63 (D18): background starts Chrome
                             on-screen (x 60-140, y 40-100, fixed per profile — the same
                             profile keeps the same position on every launch) and sinks
                             it once to the bottom of the window stack instead of parking
                             it off-screen; the AutomationControlled flag is removed and
                             the debug port is fixed (9222 upward, never 0); launch waits
                             on the live debugger endpoint, not on the DevToolsActivePort
                             file (Chrome 158 does not write it for a fixed port).
  --gemini-mode <chat|task>   F1, Gemini only: Task (default) or Chat mode (sandboxed code runs).
                             --mode stays the window mode; --gemini-mode task is rejected for
                             non-Gemini providers and for fan-out runs.
  --max-prompt-bytes <n>     Round 71 (neon): prompt-size guard — when the final prompt
                             (after --code-task rewrites it) exceeds <n> bytes (UTF-8,
                             default 120000, env WFA_MAX_PROMPT_BYTES), the prompt is
                             written to home/tmp-prompts/prompt-<ts>-<rand>.txt, attached
                             as a file, and replaced with an instruction to read it;
                             the temp file is deleted when the turn reaches a terminal
                             state. 0 disables the guard. --allow-oversize (wfa code)
                             does not affect this CLI path.
  --temp-chat                Round 71 (neon): one-shot turn in the provider's native
                             Temporary Chat — leaves no conversation behind (ChatGPT:
                             temporary-chat URL; Gemini: toolbar button). Cannot
                             combine with --conversation-id. Default off.
  --conversation-id <id>     Optional conversation ID to serialize same-session turns
  --run-id <id>            F7: with wfa cdp cleanup, delete only conversations
                             created by this run (createdRunId); omit to clean
                             up every conversation this tool created
  --all                    D11: delete every wfa-created conversation in scope
                             (the default when no --conversation-id / --run-id
                             narrows it; makes the bulk intent explicit).
                             Rejects --conversation-id / --run-id.
  --keep-unfinished        D11: keep a session that still has a non-terminal
                             turn (queued / running / needs_human / takeover);
                             finished sessions are deleted as usual
  --keep-named             D11: keep named continue-chat sessions (on this
                             branch every stored session is named, so with
                             this flag the store-based delete set is empty)
  --dry-run                  F7: with wfa cdp cleanup, list what would be deleted
                             without opening a browser or deleting anything
  --force                    R45: with wfa cdp cleanup --url only, delete even
                             when the conversation store already records the
                             URL as deleted/gone (otherwise the recorded
                             entry is reported gone without opening a
                             browser); rejected without --url
  --request-id <id>          Optional idempotency key (auto-generated UUID if omitted)
  --json                     Output machine-readable JSON
  --timeout <seconds>        Overall / stall timeout in seconds
  --settle <ms>              Answer stabilization window in milliseconds (default: 4000)
  --min-interval <ms>        Minimum interval between provider turns in milliseconds
  --no-stage                 Disable automatic file staging for code responses
  --no-wait                  Return the turn handle immediately after submission is confirmed; poll with wfa read
  --no-cleanup               Item 6 (§五.2): keep the one-off conversation instead of
                             auto-deleting it after a completed turn. Without this
                             flag a one-off session (no --conversation-id) is
                             deleted from the provider once the turn completed
                             and the result is in hand; named sessions are
                             always kept, as are non-completed turns. --no-wait
                             runs never auto-delete (the result is not in hand yet).
                             Item 7 (r13): the same rule applies per provider to
                             fan-out runs and to --retry-provider runs.
  --recover-off-origin       D12: opt-in only — if the tab stays off the provider
                             origin for 45 s, navigate it back (max 2 attempts),
                             and never while a sign-in/2FA form is present.
                             Without this flag the tab is never redirected; a
                             manual login is never interrupted.
  --url <url>                Conversation URL for wfa cdp read; with
                             wfa cdp cleanup, delete exactly this
                             conversation by URL (R31). Rejects
                             --conversation-id / --run-id / --all.
  --task-id <id>             Broker turn ID for wfa cdp read
  --wait <seconds>           Read-only observation window (default: 0)
  --no-reopen                Do not open a missing conversation tab
  --out <path>               Write captured answer text to a file
  --workspace <dir>          Target workspace root for staging (default: current directory)
  --help, -h                 Show this help message

Errors:
  provider_limits_page       Round 53 (D15): the provider opened a usage-limits
                             page instead of a composer; the turn fails fast
                             instead of waiting out --timeout. A limits page
                             is persistent account state, not a retryable
                             failure.
  provider_restricted        Round 59 (F14): the provider showed an
                             account-restriction signal (e.g. an account-
                             restriction redirect); the turn fails fast
                             before submit. Never retry or resend —
                             persistent account state.
  provider_rate_limited      Round 59 (F14): the provider reported a rate
                             limit; the turn fails fast instead of waiting.
                             Do not resend immediately.
  human_verification_required Round 59 (F14): the provider showed a human-
                             verification / CAPTCHA challenge; a person must
                             act. Not a retryable failure.
  BROKER_LOCKED              Round 53 (D16): another broker still owns the
                             instance lock (e.g. right after wfa broker
                             stop); wait a few seconds and retry. It is not
                             BROKER_TIMEOUT.
  CODE_TASK_STALE_BASELINE   Round 49 (D14): the attached --code-task package
                             predates the local HEAD; see
                             --code-task-allow-stale-baseline.
  Debug log                  Failures are recorded to the default-ON debug
                             log under WFA_HOME (see wfa --help; opt out
                             with --no-debug-log or WFA_DEBUG_LOG=0).
`);
}

async function handleStatus(options, deps) {
  const stdout = deps.stdout || process.stdout;
  const home = deps.home || getHomeDir();

  let record = null;
  if (typeof deps.readBrokerRecord === "function") {
    try {
      record = await deps.readBrokerRecord(home);
    } catch {}
  } else {
    try {
      const brokerPath = path.join(home, "broker.json");
      const content = await readFile(brokerPath, "utf8");
      record = JSON.parse(content);
    } catch {}
  }

  // Side finding (2026-11-26 branch acceptance): this used to print the
  // broker.json record verbatim, so a dead broker's pid/port looked live
  // while `wfa broker status` (which verifies via discoverBroker) said
  // not running. Verify liveness first — same isInstanceAlive check the
  // login path already uses — and report a stale record as not running
  // instead of presenting it as the current state. Status stays
  // read-only: the stale file itself is cleared on the next broker start
  // (ensureBroker / spawnDetachedBroker), not by this command.
  if (record && typeof record === "object") {
    const checkInstanceAlive = deps.isInstanceAlive || isInstanceAlive;
    let alive = false;
    try {
      alive = await checkInstanceAlive(record);
    } catch {
      alive = false;
    }
    if (!alive) {
      if (options.json) {
        await writeJson(stdout, { running: false, alive: false, message: "broker: not running" });
      } else {
        stdout.write("broker: not running\n");
      }
      return { code: 0 };
    }
    if (options.json) {
      await writeJson(stdout, record);
    } else {
      stdout.write(`instanceId: ${record.instanceId ?? ""}\npid: ${record.pid ?? ""}\nport: ${record.port ?? ""}\nmode: ${record.mode ?? ""}\nstartedAt: ${record.startedAt ?? ""}\n`);
    }
  } else {
    if (options.json) {
      await writeJson(stdout, { running: false, message: "broker: not running" });
    } else {
      stdout.write("broker: not running\n");
    }
  }

  return { code: 0 };
}

// D12 — in-page sign-in / 2FA form check, evaluated only when an opt-in
// off-origin recovery is about to redirect. The marker comment lets tests
// tell this probe apart from the login probe. A missing or failing probe
// is treated as "form present" by the caller (fail-closed: no redirect).
const OFF_ORIGIN_SIGNIN_FORM_EXPR = `/* wfa-signin-form-check */(() => {
  const selectors = [
    'input[type="password"]',
    'input[autocomplete="one-time-code"]',
    'input[autocomplete="current-password"]',
    'input[name*="otp" i]',
    'input[name*="verification" i]',
    'input[id*="otp" i]'
  ];
  const matched = selectors.filter((s) => {
    try { return Boolean(document.querySelector(s)); } catch { return false; }
  });
  const text = (document.body?.innerText || "").slice(0, 4000);
  const twoFa = /two[- ]factor|2-step verification|two-step verification|验证码|两步验证|二次验证|人机验证/i.test(text);
  return { hasForm: matched.length > 0 || twoFa, matched, twoFa };
})()`;

// R34/W5 — background 模式 + 已登出快速失败的探针判定。注意登录探针
// （各 adapter 的 buildLoginProbeJs）本身不返回 `loggedOut` 字段，那是
// read-state 探针（ask/read 路径）的字段；这里按 provider 从登录探针
// 实际返回的字段推导"肯定已登出"，宁可漏判（退回原来的轮询至超时）
// 也不误判：
// - gemini/claude：signedOut 为真且 signedIn 为假（登出链接出现，同时
//   无任何已登录标记）。两者同时出现时页面状态不明，不快速失败。
// - chatgpt：/api/auth/session 正常返回且无用户（apiError 为空），同时
//   DOM 里没有编辑器。接口报错时无法区分登出与网络/验证页，不快速失败。
// offOrigin（正在跳转登录页）与已登录一律不触发。
function isLoginProbeLoggedOut(provider, val) {
  if (!val || val.loggedIn || val.offOrigin) return false;
  if (provider === "gemini" || provider === "claude") {
    return val.signedOut === true && val.signedIn === false;
  }
  if (provider === "chatgpt") {
    return val.user == null && !val.apiError && val.editor === false;
  }
  return false;
}

async function handleLogin(argv, deps) {
  const stdout = deps.stdout || process.stdout;
  const { options } = parseArgs(argv);

  if (options.help) {
    printCdpHelp(stdout);
    return { code: 0 };
  }

  const provider = options.provider ? String(options.provider).toLowerCase() : "chatgpt";
  if (provider !== "chatgpt" && provider !== "gemini" && provider !== "claude") {
    throw new WfaError("INVALID_ARGUMENT", `Invalid provider "${options.provider}". Must be chatgpt, gemini, or claude.`);
  }

  let mode = "visible";
  if (options.mode) {
    mode = String(options.mode).toLowerCase();
    if (!["visible", "background", "headless"].includes(mode)) {
      throw new WfaError("INVALID_ARGUMENT", `Invalid mode: ${options.mode}. Must be visible or background.`);
    }
  }

  let timeoutSec = 900;
  if (options.timeout !== undefined) {
    const t = Number(options.timeout);
    if (!Number.isFinite(t) || t <= 0) {
      throw new WfaError("INVALID_ARGUMENT", `Invalid --timeout: ${options.timeout}`);
    }
    timeoutSec = t;
  }

  const recover = deps.recoverBrowser || recoverBrowser;
  const connect = deps.connectCdp || connectCdp;
  const driver = deps.driver || defaultDriver;
  const sleepFn = deps.sleep || defaultSleep;
  const nowFn = deps.now || (() => Date.now());
  const home = deps.home || getHomeDir();

  const recovery = await recover({
    home,
    mode,
    chromePath: options["chrome-path"],
    probes: deps.probes,
  });

  if (!recovery.chrome?.port) {
    if (recovery.action === "RECOVERY_REQUIRED") {
      throw new WfaError(
        "RECOVERY_REQUIRED",
        `browser.lock needs a human decision: ${recovery.reason} (run \`wfa cdp status\` for evidence)`,
        { details: recovery.evidence }
      );
    }
    throw new WfaError(
      "CHROME_START_FAILED",
      `Chrome port is missing from recovery: ${recovery.reason || "unknown"}`,
      { details: recovery.evidence }
    );
  }

  let cdp = null;
  let targetId = null;
  let sessionId = null;

  try {
    cdp = await connect(recovery.chrome.port);
    const adapters = deps.adapters || DEFAULT_ADAPTERS;
    const adapter = adapters[provider] || (provider === "gemini" ? geminiAdapter : chatgptAdapter);
    const targetUrl = adapter.url || (provider === "gemini" ? "https://gemini.google.com/app" : "https://chatgpt.com/");

    const tab = await driver.openTab(cdp, targetUrl, { timeoutMs: timeoutSec * 1000 });
    targetId = tab.targetId;
    sessionId = tab.sessionId;

    if (mode !== "headless") {
      try {
        const info = await cdp.send("Browser.getWindowForTarget", { targetId }).catch(() => null);
        if (info && typeof info.windowId !== "undefined") {
          await cdp.send("Browser.setWindowBounds", {
            windowId: info.windowId,
            bounds: { left: 100, top: 100, windowState: "normal" },
          }).catch(() => {});
        }
      } catch {}
      if (!options.json) {
        stdout.write("[cdp] window moved to 100,100\n");
      }
    }

    if (!options.json) {
      stdout.write("[cdp] a visible Chrome window is open. Log in, then leave it running; this command polls until the logged-in composer appears.\n");
    }

    const pollIntervalMs = deps.pollIntervalMs || 2000;
    const offOriginThresholdMs = deps.offOriginThresholdMs ?? deps.stallMs ?? 45000;
    // D12: the off-origin redirect is opt-in. The default leaves the tab
    // alone, so a manual login (password manager, 2FA, phone approval)
    // is never interrupted.
    const recoverOffOrigin = Boolean(options["recover-off-origin"]);
    const startTime = nowFn();
    const deadline = startTime + timeoutSec * 1000;

    let loggedIn = false;
    let loggedOutFastFail = false; // R34/W5: background 模式 + 肯定已登出
    let finalTitle = "";
    let finalUser = null;
    let offOriginSince = null;
    let redirectAttempts = 0;
    let offOriginWarned = false;

    const checkExpr = typeof adapter.buildLoginProbeJs === "function"
      ? adapter.buildLoginProbeJs()
      : provider === "chatgpt"
        ? `(() => (async () => {
  const host = location.hostname;
  const onProduct = host === "chatgpt.com" || host === "www.chatgpt.com";
  if (!onProduct) {
    return { loggedIn: false, user: null, title: document.title || "", origin: location.origin, offOrigin: true };
  }
  const title = document.title || "";
  let user = null, apiError = null;
  try {
    const res = await fetch("/api/auth/session", { credentials: "include" });
    const body = await res.json();
    user = body && body.user ? (body.user.email || body.user.id || "user") : null;
  } catch (error) { apiError = String(error); }
  const editor = Boolean(document.querySelector('div.ProseMirror[contenteditable="true"]'))
    && !document.querySelector('textarea#mobile-composer-prompt');
  return { loggedIn: Boolean(user), user, title, origin: location.origin, editor, apiError };
})())()`
        : `(() => {
  const host = location.hostname;
  const onProduct = host === "gemini.google.com";
  if (!onProduct) {
    return { loggedIn: false, user: null, title: document.title || "", origin: location.origin, offOrigin: true };
  }
  const title = document.title || "";
  const signedInSelectors = [
    'button[aria-label*="Google 账号"]',
    'button[aria-label*="Google Account"]',
    'img[aria-label*="个人资料"]',
    'img[aria-label*="Profile"]',
    'a[href*="accounts.google.com/SignOutOptions"]'
  ];
  const signedOutSelectors = [
    'a[href*="accounts.google.com/ServiceLogin"]',
    'a[href*="accounts.google.com/AccountChooser"]'
  ];
  const matchedSignedIn = signedInSelectors.filter(s => Boolean(document.querySelector(s)));
  const matchedSignedOut = signedOutSelectors.filter(s => Boolean(document.querySelector(s)));
  const signedIn = matchedSignedIn.length > 0;
  const signedOut = matchedSignedOut.length > 0;
  const loggedIn = signedIn && !signedOut;
  return {
    loggedIn,
    user: null,
    title,
    origin: location.origin,
    signedIn,
    signedOut,
    matchedSignedIn,
    matchedSignedOut
  };
})()`;

    const challengePattern = adapter.challengeTitlePattern || /请稍候|just a moment|verifying|security check|cloudflare|人机验证/i;

    while (nowFn() < deadline) {
      try {
        const evalRes = await cdp.send("Runtime.evaluate", {
          expression: checkExpr,
          awaitPromise: true,
          returnByValue: true,
        }, sessionId);

        const val = evalRes?.result?.value;
        if (val) {
          finalTitle = val.title || "";
          const isChallenged = challengePattern.test(finalTitle);

          if (val.offOrigin) {
            if (!offOriginWarned) {
              offOriginWarned = true;
              if (!options.json) {
                let offOriginHost = "identity provider";
                try {
                  offOriginHost = val.origin ? new URL(val.origin).host : "identity provider";
                } catch {}
                stdout.write(`[cdp] waiting for the redirect to finish (on ${offOriginHost})\n`);
              }
            }

            if (offOriginSince === null) {
              offOriginSince = nowFn();
            } else if (
              recoverOffOrigin &&
              nowFn() - offOriginSince >= offOriginThresholdMs &&
              redirectAttempts < 2
            ) {
              // D12: opt-in recovery only, and never while a sign-in /
              // 2FA form is present. A probe that errors or returns no
              // value is treated as "form present" (fail-closed: the
              // human login proceeds untouched and the window restarts).
              let formPresent = true;
              try {
                const formRes = await cdp.send("Runtime.evaluate", {
                  expression: OFF_ORIGIN_SIGNIN_FORM_EXPR,
                  returnByValue: true,
                }, sessionId);
                formPresent = formRes?.result?.value?.hasForm !== false;
              } catch {
                formPresent = true;
              }
              if (formPresent) {
                offOriginSince = nowFn();
              } else {
                redirectAttempts++;
                offOriginSince = nowFn();
                try {
                  await cdp.send("Page.navigate", { url: targetUrl }, sessionId);
                } catch {}
              }
            }
          } else {
            offOriginSince = null;
            if (val.loggedIn && !isChallenged) {
              loggedIn = true;
              finalUser = val.user ?? null;
              break;
            }
            // R34/W5: background 模式下窗口被隐藏，人无法手动登录；探针已
            // 肯定登出时继续轮询只会烧满 900 秒超时，立即失败并指明改用
            // --mode visible。visible/headless 模式不受影响。
            if (mode === "background" && !isChallenged && isLoginProbeLoggedOut(provider, val)) {
              loggedOutFastFail = true;
              break;
            }
          }
        }
      } catch (err) {
        if (err?.code === "CDP_CLOSED") throw err;
      }

      await sleepFn(pollIntervalMs);
    }

    // R34/W5: background 模式 + 肯定已登出：不烧满超时，直接返回 code 1
    // 并明说改用 --mode visible 人工登录。与 timeout 路径一致，不发
    // Browser.close（只关 CDP 连接，见 finally）。
    if (loggedOutFastFail) {
      const message = "登录已登出：登录需要可见窗口，请用 --mode visible 人工登录（background 模式无法恢复登录态）";
      if (options.json) {
        await writeJson(stdout, { status: "logged_out", provider, title: finalTitle, message });
      } else {
        stdout.write(`[cdp] ${message}\n`);
      }
      return { code: 1, result: { status: "logged_out", provider, title: finalTitle, message } };
    }

    if (loggedIn) {
      await sleepFn(1500);

      // Round 67 (D20): login NEVER closes the browser. The browser is
      // a long-lived managed resource (requirements §三.3: never close
      // it casually — later commands ADOPT it from the lock), and the
      // login process exiting does not kill it (Chrome is spawned
      // detached + unref'd). The old code sent Browser.close here unless
      // a broker was running — the broker did nothing but suppress this
      // close, which is exactly why the desktop script needed a resident
      // broker to keep the browser open after login. No broker is needed
      // for that anymore; `wfa broker stop` never touches the browser.
      if (!options.json) {
        stdout.write("[cdp] browser left running; later runs reuse it (no broker needed)\n");
      }

      if (options.json) {
        await writeJson(stdout, { status: "completed", provider, title: finalTitle, user: finalUser ?? null });
      } else {
        if (finalUser) {
          stdout.write(`[cdp] logged in as ${finalUser}\n`);
        } else {
          stdout.write(`[cdp] logged in (${provider})\n`);
        }
        stdout.write("[cdp] session persisted in the profile; later runs reuse the same profile\n");
      }
      return { code: 0, result: { status: "completed", provider, title: finalTitle, user: finalUser ?? null } };
    }

    if (options.json) {
      await writeJson(stdout, { status: "timeout", provider, timeout: timeoutSec });
    } else {
      stdout.write(`[cdp] login not detected within ${timeoutSec}s; the profile is unchanged\n`);
    }
    return { code: 1, result: { status: "timeout", provider, timeout: timeoutSec } };
  } finally {
    if (cdp) {
      try {
        cdp.close();
      } catch {}
    }
  }
}

async function handleRead(argv, deps) {
  const stdout = deps.stdout || process.stdout;
  const { positional, options } = parseArgs(argv);

  if (options.help) {
    printCdpHelp(stdout);
    return { code: 0 };
  }
  if (positional.length) {
    throw new WfaError("INVALID_ARGUMENT", "wfa cdp read does not accept positional arguments.");
  }
  const hasUrl = options.url !== undefined;
  const hasTaskId = options["task-id"] !== undefined;
  if (hasUrl === hasTaskId) {
    throw new WfaError("INVALID_ARGUMENT", "Specify exactly one of --url or --task-id.");
  }

  const provider = options.provider === undefined ? undefined : String(options.provider).toLowerCase();
  if (provider !== undefined && !["chatgpt", "gemini", "claude"].includes(provider)) {
    throw new WfaError("INVALID_ARGUMENT", `Invalid provider "${options.provider}". Must be chatgpt, gemini, or claude.`);
  }

  const mode = options.mode === undefined ? "background" : String(options.mode).toLowerCase();
  if (!["background", "visible", "headless"].includes(mode)) {
    throw new WfaError("INVALID_ARGUMENT", `Invalid mode: ${options.mode}. Must be background, visible, or headless.`);
  }

  const timeoutSeconds = options.timeout === undefined ? 15 : Number(options.timeout);
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > 300) {
    throw new WfaError("INVALID_ARGUMENT", "--timeout must be greater than 0 and at most 300 seconds.");
  }

  const waitSeconds = options.wait === undefined ? 0 : Number(options.wait);
  if (!Number.isFinite(waitSeconds) || waitSeconds < 0 || waitSeconds > 7200) {
    throw new WfaError("INVALID_ARGUMENT", "--wait must be between 0 and 7200 seconds.");
  }

  const readFn = deps.readConversation || defaultReadConversation;
  const result = await readFn({
    home: deps.home || getHomeDir(),
    ...(hasUrl ? { url: String(options.url) } : { taskId: String(options["task-id"]) }),
    ...(provider ? { provider } : {}),
    mode,
    timeoutMs: timeoutSeconds * 1000,
    wait: waitSeconds * 1000,
    noReopen: Boolean(options["no-reopen"]),
    signal: deps.signal,
    deps: deps.readDeps || deps,
  });

  if (options.out !== undefined) {
    if (typeof result?.text === "string" && result.text.length > 0) {
      await writeFile(path.resolve(String(options.out)), result.text, "utf8");
      result.out = path.resolve(String(options.out));
    }
  }

  if (options.json) {
    await writeJson(stdout, result);
  } else {
    stdout.write(`[read] status=${result.status} provider=${result.provider || provider || "unknown"}\n`);
    if (result.reason) stdout.write(`[read] reason: ${result.reason}\n`);
    if (result.out) stdout.write(`[read] out: ${result.out}\n`);
    if (result.text) stdout.write(`${result.text}${result.text.endsWith("\n") ? "" : "\n"}`);
  }

  return { code: 0, result };
}

// Round 77, item 4 (F4) — standalone download entry: capture an
// existing conversation's downloads without running a new turn.
// URL-only (no --task-id); the provider is inferred from the URL host
// unless --provider is given (and then it must match the host).
async function handleDownload(argv, deps) {
  const stdout = deps.stdout || process.stdout;
  const { positional, options } = parseArgs(argv);

  if (options.help) {
    printCdpHelp(stdout);
    return { code: 0 };
  }
  if (positional.length) {
    throw new WfaError("INVALID_ARGUMENT", "wfa cdp download does not accept positional arguments.");
  }
  if (options.url === undefined) {
    throw new WfaError("INVALID_ARGUMENT", "wfa cdp download requires --url <conversation-url>.");
  }

  const provider = options.provider === undefined ? undefined : String(options.provider).toLowerCase();
  if (provider !== undefined && !["chatgpt", "gemini", "claude"].includes(provider)) {
    throw new WfaError("INVALID_ARGUMENT", `Invalid provider "${options.provider}". Must be chatgpt, gemini, or claude.`);
  }

  const mode = options.mode === undefined ? "background" : String(options.mode).toLowerCase();
  if (!["background", "visible", "headless"].includes(mode)) {
    throw new WfaError("INVALID_ARGUMENT", `Invalid mode: ${options.mode}. Must be background, visible, or headless.`);
  }

  const timeoutSeconds = options.timeout === undefined ? 60 : Number(options.timeout);
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > 300) {
    throw new WfaError("INVALID_ARGUMENT", "--timeout must be greater than 0 and at most 300 seconds.");
  }

  const downloadFn = deps.runCdpDownload || defaultRunCdpDownload;
  const result = await downloadFn({
    url: String(options.url),
    ...(provider ? { provider } : {}),
    home: deps.home || getHomeDir(),
    mode,
    ...(options["download-dir"] ? { downloadDir: String(options["download-dir"]) } : {}),
    timeoutMs: timeoutSeconds * 1000,
    signal: deps.signal,
    deps: deps.downloadDeps || deps,
  });

  if (options.json) {
    await writeJson(stdout, result);
  } else {
    stdout.write(`[download] status=${result.status} provider=${result.provider || provider || "unknown"}\n`);
    if (result.reason) stdout.write(`[download] reason: ${result.reason}\n`);
    if (result.downloadError) stdout.write(`[download] downloadError: ${result.downloadError.code}: ${result.downloadError.message || ""}\n`);
    printDownloads(stdout, result.downloads, "[download]");
  }

  return { code: result.status === "completed" ? 0 : 1, result };
}

// F2 — one provider turn through the broker, shaped like a runCdpTurn
// result so the engine fan-out can drive it. The broker record is ensured
// once by the caller and shared across providers; the engine's
// 1-per-provider / 2-total cap is the phase-one rule and the broker's own
// scheduler is the backstop. Per-provider request ids come from the engine
// (`<base>:<provider>`, `<base>:<provider>:retry:<n>`), so broker
// idempotency is preserved per attempt.
function makeBrokerRunTurn({ home, deps, ensureRecord, noWait = false }) {
  const createTurnFn = deps.createTurn || createTurn;
  const waitFn = deps.waitForTurn || waitForTurn;
  const waitSubmissionFn = deps.waitForSubmission || waitForSubmission;
  return async (turnArgs) => {
    const startTime = Date.now();
    const { provider, prompt, mode, requestId, conversationId, files,
      settleMs, stallTimeoutMs, hardTimeoutMs, minIntervalMs, geminiMode, downloadDir } = turnArgs;
    const record = await ensureRecord();
    const created = await createTurnFn(record, {
      provider, prompt, mode, requestId, settleMs, stallTimeoutMs, hardTimeoutMs,
      ...(conversationId != null ? { conversationId } : {}),
      ...(Array.isArray(files) && files.length ? { files } : {}),
      ...(minIntervalMs !== undefined ? { minIntervalMs } : {}),
      // F1/F4 (coordinator wiring): forwarded now that the broker accepts them.
      ...(geminiMode === "chat" || geminiMode === "task" ? { geminiMode } : {}),
      ...(typeof downloadDir === "string" && downloadDir.trim() ? { downloadDir } : {}),
    });
    const createdJson = created?.json;
    // R35/W3: failed() stays a pure mapping — zero I/O, never diagnoses.
    // It copies whatever decision fields the error already carries, by
    // field existence (not a code whitelist), appending them only when
    // present so the old shape is unchanged for plain errors. The three
    // core fields are submissionState / safeToResend / sendCommittedAt;
    // sendCommittedAt lives on error.turn, not on the error itself, so
    // read both. livePage is diagnostic detail, not a decision field:
    // it goes under details, never top-level (no evidence/details
    // precedent exists on these results, so the key is pinned here).
    // R35/W3 side fix: id used createdJson?.turnId, but createTurn
    // returns { id, ... }, so failed().id was always null — use the id
    // the broker actually returned.
    const failed = (reason, error = null) => {
      const out = {
        id: createdJson?.id ?? null, status: "failed",
        reason: String(reason).toLowerCase(), text: "", conversationUrl: "",
        sendCommittedAt: error?.turn?.sendCommittedAt ?? error?.sendCommittedAt ?? null,
        elapsedMs: Date.now() - startTime,
      };
      if (typeof error?.safeToResend === "boolean") out.safeToResend = error.safeToResend;
      if (typeof error?.submissionState === "string" && error.submissionState) {
        out.submissionState = error.submissionState;
      }
      if (error?.livePage !== undefined && error.livePage !== null) {
        out.details = { livePage: error.livePage };
      }
      return out;
    };
    if (created?.status !== undefined && ![200, 202].includes(created.status)) {
      return failed(createdJson?.error || createdJson?.code || "broker_error");
    }
    const turnId = createdJson?.id;
    if (!turnId) return failed("broker_error");
    if (noWait) {
      let submitted = createdJson;
      if (submitted?.sendCommittedAt == null) {
        try {
          submitted = await waitSubmissionFn({
            record, turnId, home, timeoutMs: deps.submissionTimeoutMs ?? 60000, deps,
          });
        } catch (error) {
          return failed(error?.code || "submission_not_confirmed", error);
        }
      }
      if (submitted?.sendCommittedAt == null) return failed("submission_not_confirmed");
      return {
        id: turnId, status: submitted?.state ?? "running",
        reason: submitted?.reason ?? null, text: "",
        conversationUrl: submitted?.conversationUrl ?? "",
        // R43/item 2: the bound tab, when the submission already knows
        // it, so the fan-out envelope (and fanout.json) can carry the
        // child's target binding. Null until the engine reports it.
        targetId: submitted?.targetId ?? null,
        sendCommittedAt: submitted.sendCommittedAt,
        elapsedMs: Date.now() - startTime,
      };
    }
    const turn = await waitFn({ record, turnId, home, timeoutMs: hardTimeoutMs, deps });
    const startedAtMs = Date.parse(turn.startedAt || turn.createdAt || "");
    const finishedAtMs = Date.parse(turn.finishedAt || "");
    return {
      id: turn.id ?? turnId, status: turn.state, reason: turn.reason ?? null,
      text: turn.text ?? "", conversationUrl: turn.conversationUrl ?? "",
      // Round 59 (F14): the turn record carries evidence (engine -> runner
      // -> broker turn record), but this reassembly dropped it, so the
      // fan-out envelope lost the restriction evidence (title/URL) — the
      // same drop pattern as the round-14 geminiMode and round-45 F4
      // downloads losses. Copy it unconditionally (null when absent).
      evidence: turn.evidence ?? null,
      // R43/item 2: the broker turn record carries the bound tab
      // (engine -> runner -> broker finish patch); the fan-out envelope
      // needs it so fanout.json can drive a bound read-back of the child.
      targetId: turn.targetId ?? null,
      sendCommittedAt: turn.sendCommittedAt ?? null,
      elapsedMs: Number.isFinite(startedAtMs) && Number.isFinite(finishedAtMs)
        ? Math.max(0, finishedAtMs - startedAtMs) : Math.max(0, Date.now() - startTime),
      // R36/item 1 (F8): the parent turn's own conversation. The fan-out
      // fallback needs it so the follow-up turn continues the same
      // conversation (like handleAsk) instead of starting a new one and
      // orphaning the parent one-off. fanoutEnvelope does not copy it,
      // so the public result shape is unchanged.
      conversationId: turn.conversationId ?? null,
    };
  };
}

// R43/item 2 (N3 fan-out part): the fan-out twin of handleAsk's N1
// wiring (src/task-protocol.js). Each fan-out child is prepared in the
// task ledger BEFORE its turn is created — same id + same payload
// replays, same id + different payload fails closed with
// REQUEST_ID_CONFLICT before any send — and completed with the created
// turn id once the broker accepts it. Target binding is NOT done here:
// it needs the final envelope (the engine's repo fallback may replace
// the turn after this wrapper returns), so bindFanoutChildTargets runs
// post-hoc on the fan-out results, mirroring handleAsk's bind-then-
// refuse-on-mismatch behavior. A replay still delegates to the broker
// turn: the broker's own request store replays the create, so no second
// send reaches the page, and the result is marked replayed.
function makeTaskProtocolRunTurn({ home, deps, runTurn }) {
  const prepareFn = deps.prepareTaskSubmission || defaultPrepareTaskSubmission;
  const completeFn = deps.completeTaskSubmission || defaultCompleteTaskSubmission;
  return async (turnArgs) => {
    const { provider, prompt } = turnArgs;
    const requestId = turnArgs.requestId;
    // The payload is the exact child payload the broker receives (same
    // field shape handleAsk prepares for a single turn, with the
    // per-provider request/conversation ids the engine minted).
    const payload = {
      provider,
      prompt,
      conversationId: turnArgs.conversationId ?? null,
      mode: turnArgs.mode ?? "background",
      settleMs: turnArgs.settleMs,
      stallTimeoutMs: turnArgs.stallTimeoutMs,
      hardTimeoutMs: turnArgs.hardTimeoutMs,
      ...(turnArgs.minIntervalMs !== undefined ? { minIntervalMs: turnArgs.minIntervalMs } : {}),
      ...(provider === "gemini" ? { geminiMode: turnArgs.geminiMode } : {}),
      ...(Array.isArray(turnArgs.files) && turnArgs.files.length > 0 ? { files: turnArgs.files } : {}),
    };
    const prepared = await prepareFn({ home, requestId, payload });
    const result = await runTurn(turnArgs);
    if (result?.id) {
      try {
        await completeFn({ home, requestId, turnId: result.id, requestHash: prepared.requestHash });
      } catch {}
    }
    if (prepared?.replay && prepared.turnId && result && typeof result === "object") {
      return { ...result, replayed: true };
    }
    return result;
  };
}

// R43/item 2: bind each fan-out child's final turn to its task-ledger
// record (target tab + conversation URL), so a later read can prove it
// is reading the child's own tab. Best-effort: a failed bind never fails
// a run whose answers are already in hand. bindTaskTarget refuses a
// turnId that differs from the recorded one (repo-fallback replacement),
// exactly like the single-provider path; children with no bound tab yet
// (no-wait / pre-submit failure) are skipped, not force-bound.
async function bindFanoutChildTargets({ results, home, deps }) {
  const bindFn = deps.bindTaskTarget || defaultBindTaskTarget;
  for (const result of results ?? []) {
    if (!result?.requestId || !result?.turnId || !result?.targetId) continue;
    try {
      await bindFn({
        home, requestId: result.requestId, turnId: result.turnId,
        targetId: result.targetId, conversationUrl: result.conversationUrl ?? null,
      });
    } catch {}
  }
}

// R36/item 1 (F8): the fan-out twin of the handleAsk fallback wiring.
// The engine calls this per provider with the returned turn; the runner
// fills in the broker context (record, fns, workspace) from its closure
// and delegates to the same maybeRepoFallback the single-provider path
// uses. Per-call values (prompt, mode, timeouts, conversation) come from
// the engine, which knows them for both the run and the retry paths.
// ensureRecord is memoized, so resolving the record here costs nothing
// once a turn has run.
function makeRepoFallbackRunner({ home, deps, ensureRecord, workspace }) {
  const fallbackFn = deps.maybeRepoFallback || defaultMaybeRepoFallback;
  const createTurnFn = deps.createTurn || createTurn;
  const waitFn = deps.waitForTurn || waitForTurn;
  return async ({ turn, provider, prompt, parentRequestId, conversationId, mode, settleMs, stallTimeoutMs, hardTimeoutMs, minIntervalMs }) => {
    const record = await ensureRecord();
    return fallbackFn({
      turn, provider, prompt, parentRequestId, conversationId,
      workspace, mode, settleMs, stallTimeoutMs, hardTimeoutMs,
      ...(minIntervalMs !== undefined ? { minIntervalMs } : {}),
      record, home, createTurn: createTurnFn, waitForTurn: waitFn, deps,
    });
  };
}

function makeEnsureRecord({ home, deps, mode, stdout }) {
  const ensureFn = deps.ensureBroker || ensureBroker;
  const spawnFn = deps.spawnBroker || (() => spawnDetachedBroker({ home, mode, deps, stdout }));
  let cached = null;
  return () => {
    if (!cached) cached = ensureFn({ home, spawnBroker: spawnFn });
    return cached;
  };
}

function fanoutResultSummary(result) {
  const { text = "", ...rest } = result;
  const firstLine = text.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) || "";
  return {
    ...rest,
    summary: firstLine.length > 200 ? `${firstLine.slice(0, 200)}...` : firstLine,
    textBytes: Buffer.byteLength(text, "utf8"),
  };
}

async function stageFanoutResults({ fanout, options, home, deps, stderr }) {
  if (options["no-stage"]) return;
  const stageFn = deps.stageCdpResponse || defaultStageCdpResponse;
  const workspaceRoot = options.workspace ? path.resolve(String(options.workspace)) : process.cwd();
  for (const result of fanout.results) {
    // A retry result carries no text: the answer lives in its artifact file.
    let text = result.text;
    if (!text && result.status === "completed" && result.resultPath) {
      text = await readFile(result.resultPath, "utf8").catch(() => "");
    }
    if (result.status !== "completed" || !text || !result.turnId) continue;
    try {
      result.staged = await stageFn({
        home, runId: result.turnId, provider: result.provider, text, workspaceRoot,
      });
    } catch (error) {
      // R36/item 4a: the skip reason rides in the JSON payload
      // (fanoutResultSummary spreads the result), so the stderr line is
      // suppressed in --json mode and a merged capture stays valid JSON.
      result.stageError = error?.code || error?.message || String(error);
      if (!options.json) {
        stderr.write(`[cdp] stage skipped for ${result.provider}: ${result.stageError}\n`);
      }
    }
  }
}

// Item 7 (r13) — fan-out auto-delete: the same Item 6 (§五.2) rule as the
// single-provider ask, applied per provider AFTER the run settles and the
// answers are staged. Only completed one-off turns are deleted
// (result.conversationId null; a named fan-out run passes
// `<conversation-id>:<provider>` per result, so those are always kept),
// only by the turn's own conversationUrl, --no-cleanup keeps, and a
// cleanup failure never fails the ask — the answers are already in hand.
// Deletes run sequentially, one provider at a time, so only one browser
// recovery happens at once.
async function cleanupFanoutResults({ fanout, options, home, deps, stderr }) {
  if (options["no-cleanup"]) return;
  const deleteFn = deps.deleteOneOffConversation || defaultDeleteOneOffConversation;
  for (const result of fanout.results) {
    if (result.status !== "completed") continue;
    if (result.conversationId != null) continue;
    if (typeof result.conversationUrl !== "string" || !result.conversationUrl) continue;
    let autoCleanup;
    try {
      autoCleanup = await deleteFn({
        home,
        provider: result.provider,
        conversationUrl: result.conversationUrl,
        ...(deps.recoverBrowser ? { recover: deps.recoverBrowser } : {}),
        ...(deps.connectCdp ? { connect: deps.connectCdp } : {}),
        ...(deps.driver ? { driver: deps.driver } : {}),
        ...(deps.adapters ? { adapters: deps.adapters } : {}),
      });
    } catch (error) {
      autoCleanup = {
        status: "failed",
        provider: result.provider,
        conversationUrl: result.conversationUrl,
        reason: error?.message || String(error),
      };
    }
    result.cleanup = autoCleanup;
    // Round 16, item 5: in --json mode the cleanup outcome is already in
    // the JSON payload (result.cleanup); the stderr line is not emitted,
    // or a capture that merges stdout and stderr is not valid JSON
    // (round 15 ask2). Human mode keeps the line.
    if (!options.json) {
      if (autoCleanup.status === "deleted") {
        stderr.write(`[cdp] cleanup: auto-deleted one-off conversation ${result.conversationUrl}\n`);
      } else if (autoCleanup.status === "failed") {
        stderr.write(`[cdp] cleanup: auto-delete failed for ${result.conversationUrl}: ${autoCleanup.reason || "unknown"}\n`);
      }
    }
  }
}

// Round 59 (F14): the error object a failed turn/fan-out returns so main()
// records it in the default-ON debug log. A returned turn failure used to
// carry no error object, so ctx.failure was never set and no debug-log
// entry was ever written for a failed turn — only thrown errors were
// recorded. The code is the turn reason uppercased (or FANOUT_FAILED for
// a fan-out run, whose message names each provider's outcome); the message
// carries the restriction evidence when present and never prompt/response
// text (evidence titles/URLs only).
function turnFailureError({ provider, status, reason, evidence } = {}) {
  const restriction = restrictionSummary({ provider, reason, evidence });
  const code = String(reason || "turn_failed").toUpperCase().replace(/[^A-Z0-9_]/g, "_");
  const message = restriction
    ? `Turn failed: ${restriction.reason} for ${restriction.provider} (signal: ${restriction.signal}${restriction.title ? `, title: "${restriction.title}"` : ""}${restriction.url ? `, url: "${restriction.url}"` : ""}) — stopped before submit; do not retry or resend.`
    : `Turn ended ${status}: ${reason || "unknown"}`;
  return new WfaError(code, message);
}

function fanoutFailureError(fanout) {
  const outcomes = (fanout?.results ?? [])
    .map((entry) => `${entry?.provider ?? "?"}=${entry?.reason ?? entry?.status ?? "unknown"}`)
    .join(", ");
  return new WfaError(
    "FANOUT_FAILED",
    `Fan-out ended ${fanout?.state ?? "failed"}: ${outcomes || "no results"}`,
  );
}

async function printFanout({ fanout, options, stdout }) {
  // Round 59 (F14): the restriction flag at the top of the overall result.
  // Prefer the engine's top-level flag; derive from the envelopes when
  // the caller built the fan-out object itself (retry path).
  const restrictions = Array.isArray(fanout.restrictions)
    ? fanout.restrictions
    : fanoutRestrictions(fanout.results);
  if (options.json) {
    await writeJson(stdout, {
      runId: fanout.runId, runDir: fanout.runDir, state: fanout.state,
      promptSha256: fanout.promptSha256,
      results: fanout.results.map((result) => fanoutResultSummary(result)),
      ...(restrictions.length ? { restrictions } : {}),
    });
    return;
  }
  stdout.write(`[cdp] fanout ${fanout.runId} state=${fanout.state} providers=${fanout.results.map((r) => r.provider).join(",")}\n`);
  for (const summary of restrictions) {
    for (const line of formatRestrictionLines(summary)) stdout.write(`${line}\n`);
  }
  for (const result of fanout.results) {
    stdout.write(`[cdp] ${result.provider}: ${result.status}${result.reason ? ` (${result.reason})` : ""}${result.resultPath ? ` -> ${result.resultPath}` : ""}\n`);
    if (result.staged) stdout.write(`[cdp] ${result.provider} stageRoot: ${result.staged.stageRoot}\n`);
    if (result.status !== "completed") {
      // Round 59 (F14): never suggest a retry for a restricted provider —
      // the restriction is persistent account/provider state, and the
      // retry gate would refuse it anyway. Other failures keep the hint.
      if (restrictions.some((summary) => summary.provider === result.provider)) {
        stdout.write(`[cdp] ${result.provider} is restricted (${result.reason}); do not retry — persistent account/provider state\n`);
      } else {
        stdout.write(`[cdp] retry ${result.provider} with: wfa cdp ask --retry-provider ${result.provider} --run-dir ${fanout.runDir} --prompt-file <brief>\n`);
      }
    }
  }
  stdout.write(`[cdp] run record: ${path.join(fanout.runDir, "fanout.json")}\n`);
}

// R43: the shared fan-out execution behind handleFanout and handleTrio
// (and, for the retry path, the same runTurn wrapper + post-hoc bind in
// handleFanoutRetry). Runs the engine fan-out, binds each child's final
// turn to its task-ledger record, then stages and cleans up exactly like
// the fan-out path always did. Returns the fan-out object; printing is
// the caller's job.
async function runFanoutOnce({ options, prompt, attachedFiles, mode, geminiMode, hardTimeoutMs, stallTimeoutMs, settleMs, minIntervalMs, conversationId, requestId, home, deps, stdout, stderr, providers }) {
  const fanoutFn = deps.runCdpFanout || defaultRunCdpFanout;
  const ensureRecord = makeEnsureRecord({ home, deps, mode, stdout });
  const baseRunTurn = makeBrokerRunTurn({ home, deps, ensureRecord, noWait: Boolean(options["no-wait"]) });
  // R43/item 2: N1 per-child task records (prepare/complete) for every
  // fan-out child, trio included.
  const runTurn = makeTaskProtocolRunTurn({ home, deps, runTurn: baseRunTurn });
  // R36/item 1 (F8): the fan-out path never auto-submitted the bundled
  // fallback on REPO_UNREADABLE — the runner closes that gap.
  const repoFallbackRunner = makeRepoFallbackRunner({
    home, deps, ensureRecord,
    workspace: options.workspace ? path.resolve(String(options.workspace)) : process.cwd(),
  });
  const outDir = options["out-dir"] ? path.resolve(String(options["out-dir"])) : null;
  const fanout = await fanoutFn({
    providers,
    prompt, home, baseRequestId: requestId,
    ...(outDir ? { outDir } : {}),
    serial: Boolean(options.serial), mode, geminiMode,
    ...(conversationId !== null ? { conversationId } : {}),
    files: attachedFiles, settleMs, stallTimeoutMs, hardTimeoutMs,
    ...(minIntervalMs !== undefined ? { minIntervalMs } : {}),
    runTurn,
    maybeRepoFallback: repoFallbackRunner,
  });
  // R43/item 2: target binding of each child's final turn.
  await bindFanoutChildTargets({ results: fanout.results, home, deps });
  await stageFanoutResults({ fanout, options, home, deps, stderr });
  await cleanupFanoutResults({ fanout, options, home, deps, stderr });
  return fanout;
}

async function handleFanout({ options, prompt, attachedFiles, mode, geminiMode, hardTimeoutMs, stallTimeoutMs, settleMs, minIntervalMs, conversationId, requestId, home, deps, stdout, stderr }) {
  if (options.provider !== undefined) {
    throw new WfaError("INVALID_ARGUMENT", "Use exactly one of --provider or --providers.");
  }
  const fanout = await runFanoutOnce({
    options, prompt, attachedFiles, mode, geminiMode, hardTimeoutMs, stallTimeoutMs, settleMs,
    minIntervalMs, conversationId, requestId, home, deps, stdout, stderr,
    providers: String(options.providers).split(","),
  });
  await printFanout({ fanout, options, stdout });
  return {
    code: fanout.state === "completed" ? 0 : 1,
    result: fanout,
    // Round 59 (F14): a failed fan-out must reach the debug log (see
    // turnFailureError above — a returned failure carried no error).
    ...(fanout.state === "completed" ? {} : { error: fanoutFailureError(fanout) }),
  };
}

// R43/item 1 (N4 trio): one command, same question to ChatGPT + Gemini.
// Reuses the fan-out machinery (runFanoutOnce) for the actual sending —
// one in-flight generation per provider, at most two across providers —
// and adds only what fan-out lacks for the trio contract: a parent task
// (created in the ledger, never sent) and a side-by-side comparison
// file noting who returned first and the content-difference points.
// Returns one parent task ID (the base request id) + two child task IDs
// (the per-provider turn ids). A failed side never loses the other
// side's result: the comparison file and the completed side's
// response.md are written for partial runs too.
async function handleTrio({ options, prompt, attachedFiles, mode, geminiMode, hardTimeoutMs, stallTimeoutMs, settleMs, minIntervalMs, conversationId, requestId, home, deps, stdout, stderr }) {
  if (options.provider !== undefined || options.providers !== undefined || options["retry-provider"] !== undefined) {
    throw new WfaError("INVALID_ARGUMENT", "wfa trio always asks ChatGPT + Gemini; do not pass --provider, --providers, or --retry-provider.");
  }
  if (options["code-task"]) {
    throw new WfaError("INVALID_ARGUMENT", "--code-task is not supported for trio runs yet.");
  }
  if (options["download-dir"] !== undefined) {
    throw new WfaError("INVALID_ARGUMENT", "--download-dir is not supported for trio runs yet.");
  }
  if (options["no-wait"]) {
    throw new WfaError("INVALID_ARGUMENT", "wfa trio waits for both answers; use wfa cdp ask --providers chatgpt,gemini --no-wait for submission handles.");
  }
  // The parent task is created in the ledger and never sent: its record
  // keeps turnId null forever. Same id + same brief replays (proceeds);
  // same id + a different brief fails closed here, before either child
  // sends. The parent payload is provider-less by design.
  const prepareParentFn = deps.prepareTaskSubmission || defaultPrepareTaskSubmission;
  try {
    await prepareParentFn({
      home,
      requestId,
      payload: {
        provider: null,
        prompt,
        conversationId: conversationId ?? null,
        mode,
        settleMs, stallTimeoutMs, hardTimeoutMs,
        ...(minIntervalMs !== undefined ? { minIntervalMs } : {}),
        ...(attachedFiles.length > 0 ? { files: attachedFiles } : {}),
      },
    });
  } catch (error) {
    // Same 409 JSON contract as the single-provider conflict branch.
    if (error?.code === "REQUEST_ID_CONFLICT" && options.json) {
      await writeJson(stdout, { error: "REQUEST_ID_CONFLICT", status: 409, requestId });
      return { code: 1, error };
    }
    throw error;
  }
  const fanout = await runFanoutOnce({
    options, prompt, attachedFiles, mode, geminiMode, hardTimeoutMs, stallTimeoutMs, settleMs,
    minIntervalMs, conversationId, requestId, home, deps, stdout, stderr,
    providers: ["chatgpt", "gemini"],
  });
  const buildComparisonFn = deps.buildTrioComparison || defaultBuildTrioComparison;
  const writeComparisonFn = deps.writeTrioComparison || defaultWriteTrioComparison;
  const { markdown, summary } = buildComparisonFn({
    parentTaskId: requestId, runId: fanout.runId, runDir: fanout.runDir,
    promptSha256: fanout.promptSha256, state: fanout.state, results: fanout.results,
  });
  const { comparisonPath } = await writeComparisonFn({ runDir: fanout.runDir, markdown });
  // Round 59 (F14): same restriction flag as printFanout — trio prints its
  // own lines, so it derives the flag from the envelopes here.
  const restrictions = Array.isArray(fanout.restrictions)
    ? fanout.restrictions
    : fanoutRestrictions(fanout.results);
  if (options.json) {
    await writeJson(stdout, {
      parentTaskId: requestId, runId: fanout.runId, runDir: fanout.runDir,
      state: fanout.state, promptSha256: fanout.promptSha256,
      firstReturned: summary.firstReturned,
      comparisonPath,
      results: fanout.results.map((result) => fanoutResultSummary(result)),
      ...(restrictions.length ? { restrictions } : {}),
    });
  } else {
    stdout.write(`[cdp] trio ${fanout.runId} state=${fanout.state} parent=${requestId}\n`);
    for (const restriction of restrictions) {
      for (const line of formatRestrictionLines(restriction)) stdout.write(`${line}\n`);
    }
    for (const result of fanout.results) {
      stdout.write(`[cdp] ${result.provider}: ${result.status}${result.reason ? ` (${result.reason})` : ""}${result.turnId ? ` task=${result.turnId}` : ""}${result.resultPath ? ` -> ${result.resultPath}` : ""}\n`);
      if (result.status !== "completed") {
        if (restrictions.some((restriction) => restriction.provider === result.provider)) {
          stdout.write(`[cdp] ${result.provider} is restricted (${result.reason}); do not retry — persistent account/provider state\n`);
        } else {
          stdout.write(`[cdp] retry ${result.provider} with: wfa cdp ask --retry-provider ${result.provider} --run-dir ${fanout.runDir} --prompt-file <brief>\n`);
        }
      }
    }
    stdout.write(`[cdp] first returned: ${summary.firstReturned ?? "none"}\n`);
    stdout.write(`[cdp] comparison: ${comparisonPath}\n`);
    stdout.write(`[cdp] run record: ${path.join(fanout.runDir, "fanout.json")}\n`);
  }
  return {
    code: fanout.state === "completed" ? 0 : 1,
    result: { ...fanout, parentTaskId: requestId, comparisonPath, firstReturned: summary.firstReturned },
    ...(fanout.state === "completed" ? {} : { error: fanoutFailureError(fanout) }),
  };
}

async function handleFanoutRetry({ options, prompt, home, geminiMode, deps, stdout, stderr }) {
  if (!options["run-dir"]) {
    throw new WfaError("INVALID_ARGUMENT", "--retry-provider requires --run-dir <dir> holding fanout.json.");
  }
  const retryFn = deps.retryFanoutProvider || defaultRetryFanoutProvider;
  const ensureRecord = makeEnsureRecord({ home, deps, mode: "background", stdout });
  const baseRunTurn = makeBrokerRunTurn({ home, deps, ensureRecord, noWait: false });
  // R43/item 2: N1 per-child task record for the retried child too (its
  // retry request id gets its own record).
  const runTurn = makeTaskProtocolRunTurn({ home, deps, runTurn: baseRunTurn });
  // R36/item 1 (F8): same fallback runner as the run path.
  const repoFallbackRunner = makeRepoFallbackRunner({
    home, deps, ensureRecord,
    workspace: options.workspace ? path.resolve(String(options.workspace)) : process.cwd(),
  });
  const { record, result, runDir } = await retryFn({
    runDir: path.resolve(String(options["run-dir"])),
    provider: String(options["retry-provider"]),
    prompt, home, geminiMode, runTurn,
    maybeRepoFallback: repoFallbackRunner,
  });
  const fanout = { runId: record.runId, runDir, state: record.state, promptSha256: record.promptSha256, results: [result] };
  // R43/item 2: target binding of the retried child's final turn.
  await bindFanoutChildTargets({ results: [result], home, deps });
  await stageFanoutResults({ fanout, options, home, deps, stderr });
  await cleanupFanoutResults({ fanout, options, home, deps, stderr });
  await printFanout({ fanout, options, stdout });
  return {
    code: result.status === "completed" ? 0 : 1,
    result,
    // Round 59 (F14): a failed retry must reach the debug log (see
    // turnFailureError above). The envelope carries the restriction
    // summary on result.restriction, which restrictionSummary reads as
    // evidence (signal/title/url).
    ...(result.status === "completed" ? {} : {
      error: turnFailureError({
        provider: result.provider,
        status: result.status,
        reason: result.reason,
        evidence: result.restriction ?? result.evidence ?? null,
      }),
    }),
  };
}

// R34/W3: attach the submission diagnosis to a SUBMISSION_NOT_CONFIRMED
// error that does not already carry one, using the same fields and message
// shape as the BROKER_UNREACHABLE attachment in src/broker/client.js
// (submissionState / safeToResend / livePage). Best-effort: a diagnosis
// failure never masks the original error.
async function attachSubmissionDiagnosis(error, { home, turnId, lastTurn = null, deps } = {}) {
  let diag;
  try {
    diag = await diagnoseBrokerUnreachable({ home, turnId, lastTurn, deps });
  } catch {
    return error;
  }
  error.submissionState = diag.submissionState;
  error.safeToResend = diag.safeToResend;
  error.livePage = diag.livePage;
  error.message = `${error.message || String(error)} (submissionState=${diag.submissionState}, safeToResend=${diag.safeToResend})`;
  return error;
}

async function handleAsk(argv, deps, extra = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const home = deps.home || getHomeDir();
  // R43/item 1 (N4 trio): `wfa trio` / `wfa cdp trio` reuse this ask
  // parsing (prompt, mode, timeouts, files, request id) and branch to
  // handleTrio instead of the fan-out / single-provider paths.
  const trio = extra.trio === true;

  const { positional, options } = parseArgs(argv);

  if (options.help) {
    printCdpHelp(stdout);
    return { code: 0 };
  }

  let prompt = "";
  if (options["prompt-file"]) {
    try {
      prompt = (await readFile(path.resolve(options["prompt-file"]), "utf8")).trim();
    } catch (err) {
      throw new WfaError("FILE_ERROR", `Failed to read prompt file: ${err.message}`);
    }
  } else if (options.prompt) {
    prompt = String(options.prompt).trim();
  } else if (positional.length) {
    prompt = positional.join(" ").trim();
  } else if (deps.stdin !== undefined) {
    prompt = String(deps.stdin).trim();
  } else if (!process.stdin.isTTY) {
    prompt = await readStdin();
  }

  if (!prompt) {
    throw new WfaError("EMPTY_PROMPT", "Provide --prompt, --prompt-file, or pipe prompt text through stdin.");
  }

  let attachedFiles = [];
  if (options.file) {
    const rawFiles = Array.isArray(options.file) ? options.file : [options.file];
    const expanded = await expandAttachmentInputs({ files: rawFiles, cwd: process.cwd() });
    attachedFiles = expanded.files || [];
  }

  let mode = "background";
  if (options.mode) {
    mode = String(options.mode).toLowerCase();
    if (!["background", "visible", "headless"].includes(mode)) {
      throw new WfaError("INVALID_ARGUMENT", `Invalid mode: ${options.mode}. Must be background, visible, or headless.`);
    }
  }

  // F1: --mode is the window mode; the Gemini Chat/Task switch is the
  // separate --gemini-mode flag. Rejected for task mode on a non-Gemini
  // provider. The value is forwarded in the broker turn payload for the
  // broker to pass to runCdpTurn.
  // Item 10 (§一.3): new Gemini sessions default to Task mode, matching
  // the config default (src/config.js) and the spec; --gemini-mode chat
  // is the opt-out. The mode is forwarded for Gemini turns only — a
  // task value on a non-Gemini turn would fail in runCdpTurn
  // (resolveGeminiMode rejects task for non-Gemini providers).
  // Round 15: fan-out forwards the mode too (it used to stay Chat),
  // so --gemini-mode task is accepted for fan-out runs now.
  let geminiMode = "task";
  if (options["gemini-mode"] !== undefined) {
    geminiMode = normalizeGeminiMode(options["gemini-mode"]);
    if (geminiMode === null) {
      throw new WfaError("INVALID_ARGUMENT", `Invalid --gemini-mode: ${options["gemini-mode"]}. Must be chat or task.`);
    }
    // Only an explicitly requested task mode on a non-Gemini provider
    // is rejected here: the Task default must not break non-Gemini
    // runs (those turns simply never carry a geminiMode). Fan-out
    // forwards the mode to its Gemini turns (round 15).
    if (geminiMode === "task" && options.provider !== undefined && String(options.provider).toLowerCase() !== "gemini") {
      throw new WfaError("INVALID_ARGUMENT", "--gemini-mode task only applies to --provider gemini.");
    }
  }

  // Item 9: --code-task is per-provider (the verification instructions
  // differ by provider), like --download-dir — not for fan-out runs.
  if (options["code-task"] && (options.providers !== undefined || options["retry-provider"] !== undefined)) {
    throw new WfaError("INVALID_ARGUMENT", "--code-task is not supported for fan-out runs yet.");
  }

  // F4: directory for provider-produced downloads; forwarded in the
  // broker turn payload, single-provider runs only for now.
  let downloadDir = null;
  if (options["download-dir"] !== undefined) {
    const raw = String(options["download-dir"]).trim();
    if (!raw) {
      throw new WfaError("INVALID_ARGUMENT", "Option --download-dir must be a non-empty path.");
    }
    if (options.providers !== undefined || options["retry-provider"] !== undefined) {
      throw new WfaError("INVALID_ARGUMENT", "--download-dir is not supported for fan-out runs yet.");
    }
    downloadDir = path.resolve(raw);
  }

  let hardTimeoutMs = 900000;
  let stallTimeoutMs = 420000;
  if (options.timeout !== undefined) {
    const timeoutSec = Number(options.timeout);
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
      throw new WfaError("INVALID_ARGUMENT", `Invalid --timeout: ${options.timeout}`);
    }
    hardTimeoutMs = timeoutSec * 1000;
    stallTimeoutMs = Math.min(hardTimeoutMs, 420000);
  }

  let settleMs = 4000;
  if (options.settle !== undefined) {
    settleMs = Number(options.settle);
    if (!Number.isFinite(settleMs) || settleMs < 0) {
      throw new WfaError("INVALID_ARGUMENT", `Invalid --settle: ${options.settle}`);
    }
  }

  let minIntervalMs;
  if (options["min-interval"] !== undefined) {
    const raw = String(options["min-interval"]).trim();
    if (!/^\d+$/.test(raw)) {
      throw new WfaError("INVALID_ARGUMENT", `Invalid --min-interval: ${options["min-interval"]}. Must be a non-negative integer in milliseconds.`);
    }
    minIntervalMs = Number(raw);
    if (!Number.isSafeInteger(minIntervalMs)) {
      throw new WfaError("INVALID_ARGUMENT", `Invalid --min-interval: ${options["min-interval"]}. Value exceeds the safe integer range.`);
    }
  }

  let conversationId = deps.conversationId ?? null;
  if (options["conversation-id"] !== undefined) {
    conversationId = String(options["conversation-id"]).trim();
    if (!conversationId) {
      throw new WfaError("INVALID_ARGUMENT", "Option --conversation-id must be a non-empty string.");
    }
  }

  // Round 71 (neon): --temp-chat — provider-native Temporary Chat for
  // a one-shot turn (leaves no conversation behind). Opt-in only,
  // default off; cannot combine with --conversation-id (a temp chat
  // has no conversation to restore or resume), and not for fan-out
  // runs (same boundary as --code-task/--download-dir). Forwarded in
  // the broker turn payload like geminiMode above.
  const tempChat = options["temp-chat"] === true;
  if (tempChat && conversationId !== null) {
    throw new WfaError("INVALID_ARGUMENT", "--temp-chat cannot be combined with --conversation-id.");
  }
  if (tempChat && (options.providers !== undefined || options["retry-provider"] !== undefined)) {
    throw new WfaError("INVALID_ARGUMENT", "--temp-chat is not supported for fan-out runs yet.");
  }

  let requestId;
  if (options["request-id"] !== undefined) {
    requestId = String(options["request-id"]).trim();
    if (!requestId) {
      throw new WfaError("INVALID_ARGUMENT", "Option --request-id must be a non-empty string.");
    }
  } else {
    requestId = deps.requestId || randomUUID();
  }

  // F2 — fan-out and single-provider retry branch off here; they share the
  // prompt, files, mode and timeout parsing above. The single-provider
  // --provider requirement moves below, so --providers/--retry-provider do
  // not have to name a single provider. Trio branches first: it forces
  // ChatGPT + Gemini and rejects the provider/retry selectors itself.
  if (trio) {
    return await handleTrio({
      options, prompt, attachedFiles, mode, geminiMode, hardTimeoutMs, stallTimeoutMs, settleMs,
      minIntervalMs, conversationId, requestId, home, deps, stdout, stderr,
    });
  }
  if (options["retry-provider"] !== undefined) {
    return await handleFanoutRetry({ options, prompt, home, geminiMode, deps, stdout, stderr });
  }
  if (options.providers !== undefined) {
    return await handleFanout({
      options, prompt, attachedFiles, mode, geminiMode, hardTimeoutMs, stallTimeoutMs, settleMs,
      minIntervalMs, conversationId, requestId, home, deps, stdout, stderr,
    });
  }

  if (!options.provider) {
    throw new WfaError("INVALID_ARGUMENT", "Option --provider is required. Must be chatgpt, gemini, or claude.");
  }
  const provider = String(options.provider).toLowerCase();
  if (provider !== "chatgpt" && provider !== "gemini" && provider !== "claude") {
    throw new WfaError("INVALID_ARGUMENT", `Invalid provider "${options.provider}". Must be chatgpt, gemini, or claude.`);
  }

  // Item 9 (§二.4) — --code-task: auto-package the working tree (round 15:
  // a real git bundle by default, tracked-sources zip where a bundle cannot
  // be read or when bundle creation fails) and attach it; the prompt gains
  // verification instructions scoped to what this provider can run
  // (item 11). The package is one attachment and the broker caps turns at
  // 20 files, so refuse before creating a turn that would 400.
  let codeTask = null;
  if (options["code-task"]) {
    if (attachedFiles.length >= 20) {
      throw new WfaError("INVALID_ARGUMENT", "--code-task adds the repository archive, but --file already supplies 20 attachments (the broker limit). Drop at least one --file.");
    }
    const prepareFn = deps.prepareCodeTask || defaultPrepareCodeTask;
    let archive;
    try {
      // Validate (and resolve the provider default) at the CLI boundary so
      // a bogus --code-task-format fails before any packaging or turn, even
      // when prepareCodeTask itself is injected (tests). The resolved value
      // is deliberately NOT passed through: prepareCodeTask receives the raw
      // option and resolves the default itself, so it can tell an explicit
      // --code-task-format from the default (round 17: the ChatGPT text
      // default applies to the default only, never to an explicit bundle).
      resolveCodeTaskFormat({ provider, geminiMode, format: options["code-task-format"] ?? null });
      archive = await prepareFn({
        workspace: options.workspace ? path.resolve(String(options.workspace)) : process.cwd(),
        prompt,
        requestId,
        provider,
        geminiMode,
        format: options["code-task-format"] ?? null,
      });
      // Round 49 (D14): the package IS the provider's baseline — a stale
      // one makes the provider patch the old HEAD. Fail closed here,
      // before any turn is created, unless the caller explicitly opts
      // out with --code-task-allow-stale-baseline. This runs only on the
      // --code-task package itself: a turn with no --code-task never
      // triggers a re-bundle or an upload.
      const checkFn = deps.checkCodeTaskPackageFreshness || defaultCheckCodeTaskPackageFreshness;
      await checkFn({
        packageFile: archive.archiveFile,
        knownHead: archive.head ?? null,
        cwd: options.workspace ? path.resolve(String(options.workspace)) : process.cwd(),
        allowStale: options["code-task-allow-stale-baseline"] === true,
      });
    } catch (error) {
      if (error?.code === "BUNDLE_REPO_NOT_GIT") {
        throw new WfaError("INVALID_ARGUMENT", "--code-task requires a Git working tree (the code is packaged as a repository archive). Use --file <path> instead.");
      }
      throw error;
    }
    const instructionsFn = deps.buildCodeTaskInstructions || defaultBuildCodeTaskInstructions;
    const verificationFn = deps.codeTaskVerification || defaultCodeTaskVerification;
    prompt = `${prompt}\n\n${instructionsFn({ provider, geminiMode, archiveName: archive.archiveName, format: archive.format, head: archive.head ?? null, branch: archive.branch ?? null, dirty: archive.dirty ?? false })}`;
    attachedFiles = [...attachedFiles, archive.archiveFile];
    codeTask = {
      archiveFile: archive.archiveFile,
      provider,
      geminiMode,
      verification: verificationFn(provider),
      format: archive.format,
      ...(archive.head ? { head: archive.head, branch: archive.branch ?? null } : {}),
      ...(archive.fallback ? { fallback: archive.fallback } : {}),
      ...(Array.isArray(archive.warnings) && archive.warnings.length ? { warnings: archive.warnings } : {}),
      // R36/item 4a: the package stats (refs/commits for a bundle,
      // files/bytes for text/zip) ride in the payload too — they are
      // what the gated "[cdp] code-task: attached ..." stderr line
      // used to carry, so nothing is lost by suppressing it in --json.
      ...(archive.stats ? { stats: archive.stats } : {}),
    };
    const packageSummary = archive.format === "bundle"
      ? `${archive.branch ?? "?"} at ${(archive.head ?? "").slice(0, 12)} (${archive.stats?.refs ?? "?"} refs, ${archive.stats?.commits ?? "?"} commits)`
      : archive.format === "text"
        ? `${archive.stats.files} files, ${archive.stats?.textBytes ?? "?"} bytes`
        : `${archive.stats.files} files`;
    // R36/item 4a: the package info (and warnings) are already in the
    // JSON payload (result.codeTask), so these lines are suppressed in
    // --json mode and a merged capture stays valid JSON.
    if (!options.json) {
      stderr.write(`[cdp] code-task: attached ${archive.archiveFile} (${packageSummary}); verification: ${codeTask.verification}\n`);
      for (const warning of archive.warnings ?? []) {
        stderr.write(`[cdp] code-task: warning: ${warning}\n`);
      }
    }
  }

  // Round 71 (neon): prompt-size guard — the prompt measured here is
  // the FINAL one (the --code-task block above already rewrote it), so
  // a code-task prompt that grew past the limit converts too. When the
  // prompt exceeds --max-prompt-bytes (default 120000 UTF-8 bytes, env
  // WFA_MAX_PROMPT_BYTES, 0 disables), the full prompt is written to
  // home/tmp-prompts/prompt-<ts>-<rand>.txt, attached as a file, and
  // replaced with an instruction to read it — the provider still gets
  // the whole prompt, just as an attachment instead of pasted text.
  // This is NOT muse's runner-orchestration PROMPT_OVERSIZE block
  // (src/runner-orchestration.js:373, wfa code path, --allow-oversize):
  // that one fails closed; this CLI path converts instead, because a
  // pasted prompt past the limit is silently truncated upstream while
  // an attached file is read whole. The temp file lives until the turn
  // reaches a terminal state (deleted after the result is assembled
  // below, and on the createTurn-error return); a --no-wait turn keeps
  // it — the turn is still running — and the prune below bounds the
  // leak to 24 h. Stale tmp-prompts are pruned best-effort on every
  // conversion. The persisted N1 payload (below) carries the converted
  // prompt + attachment, i.e. exactly what is sent.
  let promptConvertedFile = null;
  let promptConvertedToFile = null;
  const deletePromptTempFile = async () => {
    if (!promptConvertedFile) return;
    try { await rm(promptConvertedFile, { force: true }); } catch {}
    promptConvertedFile = null;
  };
  const resolveMaxPromptBytes = () => {
    const raw = options["max-prompt-bytes"] ?? process.env.WFA_MAX_PROMPT_BYTES ?? "120000";
    const parsed = Number.parseInt(String(raw), 10);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new WfaError("INVALID_ARGUMENT", `Invalid --max-prompt-bytes: ${raw}. Must be a non-negative integer (0 disables the guard).`);
    }
    return parsed;
  };
  {
    const maxPromptBytes = resolveMaxPromptBytes();
    if (maxPromptBytes > 0 && Buffer.byteLength(prompt, "utf8") > maxPromptBytes) {
      if (attachedFiles.length >= 20) {
        throw new WfaError("INVALID_ARGUMENT", "--max-prompt-bytes conversion would add the prompt file, but --file already supplies 20 attachments (the broker limit). Raise --max-prompt-bytes or drop at least one --file.");
      }
      const tmpDir = path.join(home, "tmp-prompts");
      try { await mkdir(tmpDir, { recursive: true }); } catch {}
      // Prune stale prompt files (>24 h) best-effort; a prune failure
      // never blocks the conversion.
      try {
        const nowMs = Date.now();
        for (const entry of await readdir(tmpDir)) {
          if (!/^prompt-\d+-[0-9a-f]+\.txt$/.test(entry)) continue;
          try {
            const st = await stat(path.join(tmpDir, entry));
            if (nowMs - st.mtimeMs > 24 * 60 * 60 * 1000) await rm(path.join(tmpDir, entry), { force: true });
          } catch {}
        }
      } catch {}
      const tmpName = `prompt-${Date.now()}-${randomUUID().slice(0, 8)}.txt`;
      const tmpFile = path.join(tmpDir, tmpName);
      try {
        await writeFile(tmpFile, prompt, "utf8");
      } catch (error) {
        throw new WfaError("PROMPT_FILE_ERROR", `Failed to write the oversized prompt to ${tmpFile}: ${error?.message || String(error)}`);
      }
      promptConvertedFile = tmpFile;
      promptConvertedToFile = {
        file: tmpName,
        promptBytes: Buffer.byteLength(prompt, "utf8"),
        maxPromptBytes,
      };
      attachedFiles = [tmpFile, ...attachedFiles];
      prompt = `Read the full prompt in the attached file ${tmpName} and respond directly to all instructions inside it.`;
      if (!options.json) {
        stderr.write(`[cdp] prompt-size guard: prompt is ${promptConvertedToFile.promptBytes} bytes (limit ${maxPromptBytes}); converted to attached file ${tmpName}\n`);
      }
    }
  }

  const startTime = Date.now();
  // R36/item 6 (N1): pre-send persistence for an explicit --request-id.
  // The task record lands on disk BEFORE any broker call, so a second
  // run with the same id + payload replays the original turn instead of
  // sending again, and the same id + a different payload fails closed
  // here (REQUEST_ID_CONFLICT, no broker call, no send). The payload is
  // the final one — the --code-task block above already rewrote the
  // prompt and attached the archive. Auto-generated ids are single-use
  // by construction and skip this entirely.
  let taskSubmission = null;
  if (options["request-id"] !== undefined) {
    const prepareFn = deps.prepareTaskSubmission || defaultPrepareTaskSubmission;
    try {
      taskSubmission = await prepareFn({
        home,
        requestId,
        payload: {
          provider,
          prompt,
          conversationId,
          mode,
          settleMs,
          stallTimeoutMs,
          hardTimeoutMs,
          ...(minIntervalMs !== undefined ? { minIntervalMs } : {}),
          ...(provider === "gemini" ? { geminiMode } : {}),
          // Round 71 (neon): tempChat is turn-affecting — part of the
          // payload fingerprint, so a retry of the same requestId with
          // a different tempChat fails closed (REQUEST_ID_CONFLICT)
          // instead of replaying the old turn.
          ...(tempChat ? { tempChat: true } : {}),
          ...(typeof downloadDir === "string" && downloadDir.trim() ? { downloadDir } : {}),
          ...(attachedFiles.length > 0 ? { files: attachedFiles } : {}),
        },
      });
    } catch (error) {
      // R36/item 6 (N1): the conflict is detected here, before any
      // broker call — but the --json contract is the broker's 409 body
      // ({error, status: 409, requestId, turnId}), not a bare stderr
      // line. Render it the same way the broker-409 branch below does;
      // human mode keeps the `wfa:` line via the runCdpCommand catch.
      if (error?.code === "REQUEST_ID_CONFLICT" && options.json) {
        let existing = null;
        try {
          existing = await (deps.readTaskRecord || defaultReadTaskRecord)(home, requestId);
        } catch {}
        await writeJson(stdout, {
          error: "REQUEST_ID_CONFLICT",
          status: 409,
          requestId,
          ...(existing?.turnId ? { turnId: existing.turnId } : {}),
        });
        return { code: 1, error };
      }
      throw error;
    }
  }
  const ensureFn = deps.ensureBroker || ensureBroker;
  const spawnFn = deps.spawnBroker || (() => spawnDetachedBroker({ home, mode, deps, stdout }));
  const record = await ensureFn({ home, spawnBroker: spawnFn });

  const createTurnFn = deps.createTurn || createTurn;
  // R36/item 6 (N1): a replay with a known turnId never creates — and
  // never sends — again. The synthesized 200 stands in for the broker's
  // own replay response; the live state is read below by waitForTurn /
  // waitForSubmission. A replay with turnId null (prepared but never
  // submitted) falls through to a real create.
  const turnRes = taskSubmission?.replay && taskSubmission.turnId
    ? { status: 200, json: { id: taskSubmission.turnId, requestId, state: "queued" } }
    : await createTurnFn(record, {
    provider,
    prompt,
    mode,
    requestId,
    settleMs,
    stallTimeoutMs,
    hardTimeoutMs,
    ...(conversationId !== null ? { conversationId } : {}),
    ...(attachedFiles.length > 0 ? { files: attachedFiles } : {}),
    ...(minIntervalMs !== undefined ? { minIntervalMs } : {}),
    ...(options["chrome-path"] ? { chromePath: options["chrome-path"] } : {}),
    // F1: forwarded for the broker to pass to runCdpTurn (broker accepts
    // geminiMode since the coordinator wiring; previously dropped).
    // Item 10: always forwarded for Gemini (Task is the default);
    // never for other providers.
    ...(provider === "gemini" ? { geminiMode } : {}),
    // Round 71 (neon): Temporary Chat — forwarded for the broker to
    // pass to runCdpTurn. Only when explicitly true; a false value is
    // the default and stays out of the payload (and the fingerprint).
    ...(tempChat ? { tempChat: true } : {}),
    // F4: download directory for provider-produced attachments.
    ...(typeof downloadDir === "string" && downloadDir.trim() ? { downloadDir } : {}),
  });

  const created = turnRes?.json;
  if (turnRes?.status !== undefined && ![200, 202].includes(turnRes.status)) {
    // Round 71: the turn was never created, so the converted prompt
    // file (if any) will never be read — delete it now.
    await deletePromptTempFile();
    if (options.json) {
      await writeJson(stdout, {
        error: created?.error || created?.code || "BROKER_ERROR",
        status: turnRes.status,
        ...(created?.orphan ? { orphan: created.orphan } : {}),
        ...(created?.hint ? { hint: created.hint } : {}),
        ...(created?.requestId ? { requestId: created.requestId } : {}),
        ...(created?.turnId ? { turnId: created.turnId } : {}),
      });
    } else {
      const code = String(created?.error || created?.code || "BROKER_ERROR").toUpperCase();
      const hint = typeof created?.hint === "string" ? created.hint.trim() : "";
      const detail = [`HTTP ${turnRes.status}`, hint].filter(Boolean).join("; ");
      stderr.write(`wfa: ${code}: ${detail}\n`);
    }
    return { code: 1, error: created };
  }

  const turnId = created?.id;
  if (!turnId) {
    stderr.write("wfa: BROKER_ERROR: Failed to create turn\n");
    return { code: 1 };
  }

  // R36/item 6 (N1): record the turn id against the task. Best-effort:
  // the broker's own request store is the backstop (it 200-replays a
  // retry with the same id + payload), so a failed write here degrades
  // to broker-side replay — it must not fail an ask whose turn already
  // exists.
  if (taskSubmission) {
    try {
      const completeFn = deps.completeTaskSubmission || defaultCompleteTaskSubmission;
      await completeFn({ home, requestId, turnId, requestHash: taskSubmission.requestHash });
    } catch {}
  }

  if (options["no-wait"]) {
    let submittedTurn = created;

    if (submittedTurn?.sendCommittedAt == null) {
      const waitSubmissionFn = deps.waitForSubmission || waitForSubmission;

      try {
        submittedTurn = await waitSubmissionFn({
          record,
          turnId,
          home,
          timeoutMs: deps.submissionTimeoutMs ?? 60000,
          deps,
        });
      } catch (error) {
        const code = error?.code || "SUBMISSION_NOT_CONFIRMED";
        // R34/W3: waitForSubmission normally attaches the diagnosis itself
        // (src/broker/client.js); only diagnose here when the error arrived
        // without one — e.g. a bare throw, or the defaulted code above.
        // Any other code passes through unchanged.
        if (code === "SUBMISSION_NOT_CONFIRMED" && error !== null && typeof error === "object" &&
            error.submissionState === undefined) {
          await attachSubmissionDiagnosis(error, { home, turnId, lastTurn: error.turn ?? null, deps });
        }
        const message = error?.message || String(error);
        stderr.write(
          `wfa: ${code}: ${message}; inspect with wfa read --task-id ${turnId} before retrying\n`
        );
        return { code: 1, error };
      }
    }

    if (submittedTurn?.sendCommittedAt == null) {
      const error = new WfaError(
        "SUBMISSION_NOT_CONFIRMED",
        `Turn ${turnId} did not expose sendCommittedAt`
      );
      // R34/W3: waitForSubmission returned a turn without the submission
      // signal, so diagnose from that turn itself — a queued turn means
      // nothing was submitted (safe to resend); anything else is not.
      await attachSubmissionDiagnosis(error, { home, turnId, lastTurn: submittedTurn, deps });
      stderr.write(
        `wfa: ${error.code}: ${error.message}; inspect with wfa read --task-id ${turnId} before retrying\n`
      );
      return { code: 1, error };
    }

    const handle = {
      id: turnId,
      requestId: created?.requestId ?? submittedTurn?.requestId ?? requestId,
      // R36/item 6 (N1): a replayed handle is the ORIGINAL turn, not a
      // second submission.
      ...(taskSubmission?.replay && taskSubmission.turnId ? { replayed: true } : {}),
      state: submittedTurn?.state ?? created?.state ?? "queued",
      poll: `wfa read --task-id ${turnId}`,
      provider,
      // Round 29, item 1: the submission handle dropped the turn's
      // conversationUrl even though the engine already publishes it with
      // the submission signal (engine onProgress carries conversationUrl
      // in the same patch as sendCommittedAt; the broker merges it into
      // the turn record, so waitForSubmission's turn already carries it).
      // A named conversation yields its real session URL; a new
      // conversation yields the adapter landing URL here (the /c/<id>
      // URL only lands after completion). Null only when the turn
      // genuinely carries none — never fabricate a URL.
      conversationUrl: typeof submittedTurn?.conversationUrl === "string" && submittedTurn.conversationUrl
        ? submittedTurn.conversationUrl
        : null,
    };
    if (options.json) {
      await writeJson(stdout, handle);
    } else {
      stdout.write(`Submitted ${handle.id} (${handle.state})\nPoll: ${handle.poll}\n`);
    }
    return { code: 0, result: handle };
  }

  const waitFn = deps.waitForTurn || waitForTurn;
  let lastCooldownKey = null;
  const onProgress = (polledTurn) => {
    const remainingMs = polledTurn?.cooldownWaitMs;
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) return;
    const key = `${remainingMs}:${polledTurn.cooldownWaitAt ?? ""}`;
    if (key === lastCooldownKey) return;
    lastCooldownKey = key;
    // R36/item 4a: a transient progress note, not in the JSON payload —
    // suppressed in --json mode so a merged capture stays valid JSON.
    if (!options.json) {
      stderr.write(`[cdp] waiting ${(remainingMs / 1000).toFixed(1)}s for the provider interval\n`);
    }
  };
  let turn = await waitFn({
    record,
    turnId,
    home,
    timeoutMs: hardTimeoutMs,
    onProgress,
    deps,
  });

  // F8 — REPO_UNREADABLE sentinel: at most one automatic bundled fallback
  // turn (same conversation, new request id, bundled input, never the
  // original prompt). The fallback turn's result replaces the parent's; a
  // planning/submission failure never loses the parent answer.
  let repoFallback = null;
  try {
    const fallbackFn = deps.maybeRepoFallback || defaultMaybeRepoFallback;
    const outcome = await fallbackFn({
      turn,
      provider,
      prompt,
      parentRequestId: requestId,
      conversationId: turn.conversationId ?? conversationId,
      workspace: options.workspace ? path.resolve(String(options.workspace)) : process.cwd(),
      mode,
      settleMs,
      stallTimeoutMs,
      hardTimeoutMs,
      ...(minIntervalMs !== undefined ? { minIntervalMs } : {}),
      record,
      home,
      createTurn: createTurnFn,
      waitForTurn: waitFn,
      onProgress,
      deps,
    });
    if (outcome.attempted) {
      repoFallback = {
        action: "retry-with-bundle",
        transport: outcome.decision.transport,
        newRequestId: outcome.decision.newRequestId,
        parentTurnId: turn.id ?? turnId,
        ...(outcome.fallbackTurn
          ? { fallbackTurnId: outcome.fallbackTurn.id ?? null, fallbackStatus: outcome.fallbackTurn.state ?? null }
          : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
      };
      if (outcome.fallbackTurn) {
        // R36/item 4a: the fallback outcome is already in the JSON
        // payload (result.repoFallback) — suppress in --json mode.
        if (!options.json) {
          stderr.write(`[cdp] repo fallback: REPO_UNREADABLE on turn ${turn.id ?? turnId}; submitted follow-up turn ${outcome.fallbackTurn.id ?? ""} (${outcome.decision.transport}, new request ${outcome.decision.newRequestId})\n`);
        }
        turn = outcome.fallbackTurn;
      } else if (!options.json) {
        stderr.write(`[cdp] repo fallback: REPO_UNREADABLE on turn ${turn.id ?? turnId}; follow-up turn could not be submitted\n`);
      }
    } else if (outcome.detected) {
      repoFallback = { action: "none", reason: outcome.decision.reason };
      if (!options.json) {
        stderr.write(`[cdp] repo fallback: REPO_UNREADABLE on turn ${turn.id ?? turnId}; no fallback (${outcome.decision.reason})\n`);
      }
    }
  } catch (error) {
    // R36/item 4a: same suppression — a skipped fallback leaves the
    // parent answer untouched, so there is nothing to lose from the
    // payload; the line is human-mode only.
    if (!options.json) {
      stderr.write(`[cdp] repo fallback skipped: ${error?.code || error?.message || String(error)}\n`);
    }
  }

  // R36/item 6 (N1): bind the completed turn's tab to the task record,
  // so a later read can prove it is reading the same tab. Best-effort:
  // the answer is in hand; a failed bind must not fail the ask.
  if (taskSubmission && turn.targetId) {
    try {
      const bindFn = deps.bindTaskTarget || defaultBindTaskTarget;
      await bindFn({ home, requestId, turnId: turn.id ?? turnId, targetId: turn.targetId, conversationUrl: turn.conversationUrl ?? null });
    } catch {}
  }

  const startedAtMs = Date.parse(turn.startedAt || turn.createdAt || "");
  const finishedAtMs = Date.parse(turn.finishedAt || "");
  const elapsedMs = Number.isFinite(startedAtMs) && Number.isFinite(finishedAtMs)
    ? Math.max(0, finishedAtMs - startedAtMs)
    : Math.max(0, Date.now() - startTime);

  const rawText = turn.text ?? "";
  const result = {
    id: turn.id ?? turnId,
    provider: turn.provider ?? provider,
    conversationId: turn.conversationId ?? conversationId,
    // R37/item 4 (N2): surface the EFFECTIVE mode, not the requested
    // one — a ChatGPT --mode headless ask runs as background, and the
    // turn record now carries browser.{mode,modeRequested,
    // modeDowngradeReason} (broker finish patch, server.js). When the
    // broker record has no browser block (old turns), fall back to the
    // requested mode exactly as before.
    mode: turn.browser?.mode ?? turn.mode ?? mode,
    ...(turn.browser?.modeRequested != null ? { modeRequested: turn.browser.modeRequested } : {}),
    ...(turn.browser?.modeDowngradeReason != null ? { modeDowngradeReason: turn.browser.modeDowngradeReason } : {}),
    ...(turn.browser != null ? { browser: turn.browser } : {}),
    status: turn.state,
    // R36/item 6 (N1): a replayed result is the ORIGINAL turn, not a
    // second submission.
    ...(taskSubmission?.replay && taskSubmission.turnId ? { replayed: true } : {}),
    text: rawText,
    reason: turn.reason ?? null,
    evidence: turn.evidence ?? null,
    ...(repoFallback ? { repoFallback } : {}),
    ...(codeTask ? { codeTask } : {}),
    // Round 71 (neon): the prompt-size guard converted the prompt to
    // an attached file — report which file and the byte counts, so a
    // live run can tell a converted turn from a pasted one.
    ...(promptConvertedToFile ? { promptConvertedToFile } : {}),
    ...(turn.sendCommittedAt != null ? { sendCommittedAt: turn.sendCommittedAt } : {}),
    // R45/item 3 (F4): the turn record carries downloads[] (engine ->
    // broker turn record), but this reassembly dropped it, so --json
    // never printed the field — the same drop pattern as the round-14
    // geminiMode loss. Copy it the same conditional-spread way: only
    // when the turn actually carries a non-empty array.
    ...(Array.isArray(turn.downloads) && turn.downloads.length ? { downloads: turn.downloads } : {}),
    // Round 27, item 2: the turn record carries the session URL
    // (engine -> runner -> broker turn record), but this reassembly
    // copied only sendCommittedAt/geminiMode, so --no-cleanup and
    // --conversation-id results came back with conversationUrl null
    // even though the URL was known — the same drop pattern as the
    // round-14 geminiMode loss. Record it in every cleanup mode;
    // null only when the turn genuinely carries none (ask never
    // submitted). Never fabricate a URL.
    conversationUrl: typeof turn.conversationUrl === "string" && turn.conversationUrl
      ? turn.conversationUrl
      : null,
    // Round 14, item 3: the engine (round 13, item 4) records the Gemini
    // mode on the turn as a string ("task"/"chat"), but this reassembly
    // copied only evidence/sendCommittedAt, so the CLI JSON top level
    // lost it. Copy it the same conditional-spread way as
    // sendCommittedAt: only when the turn actually carries a valid
    // mode — never emit null for turns that carry none (non-Gemini
    // turns). Note turn.geminiMode is the mode string; the object form
    // lives only inside evidence.geminiMode and is left untouched.
    // Round 15, item 2: gate on the provider as well as the value.
    // runCdpTurn returns geminiMode: resolvedGeminiMode unconditionally
    // (src/engines/cdp-engine.js), and resolveGeminiMode only rejects
    // "task" for non-Gemini providers, so a ChatGPT turn also carries
    // geminiMode "chat" (its provider default — round 15 made the
    // default provider-aware: Task for Gemini, Chat for others). The
    // value-only check leaked it onto ChatGPT turns. The effective
    // provider is the same turn.provider ?? provider used for the
    // result's own provider key.
    ...((turn.provider ?? provider) === "gemini" && (turn.geminiMode === "chat" || turn.geminiMode === "task") ? { geminiMode: turn.geminiMode } : {}),
    elapsedMs,
  };

  let stagedResult = null;
  const shouldStage = result.status === "completed" && Boolean(rawText) && !options["no-stage"];
  if (shouldStage) {
    const stageFn = deps.stageCdpResponse || defaultStageCdpResponse;
    const workspaceRoot = options.workspace ? path.resolve(String(options.workspace)) : process.cwd();
    try {
      stagedResult = await stageFn({
        home,
        runId: result.id,
        provider: result.provider,
        text: rawText,
        workspaceRoot,
      });
    } catch (error) {
      // staging 是优化，不能因为补丁格式不完整就丢掉本轮答案。
      const code = error?.code || error?.message || String(error);
      // R36/item 4a: the skip reason rides in the JSON payload
      // (result.stageError), so the stderr line is suppressed in
      // --json mode and a merged capture stays valid JSON.
      result.stageError = code;
      if (!options.json) {
        stderr.write(`[cdp] stage skipped: ${code}\n`);
      }
      stagedResult = null;
    }
  }

  // Item 6 (§五.2) — auto-delete the one-off session, but ONLY now: the
  // turn is persisted (waitForTurn returned it), the answer is staged
  // above, and the result is about to be printed, so a live-verification
  // run still has the conversation alive until its report is written.
  // Named sessions (conversationId given) are always kept, non-completed
  // turns are kept, --no-cleanup keeps, and a cleanup failure never fails
  // the ask — the answer is already in hand.
  // Round 71 (neon): a Temporary Chat session is ephemeral by design —
  // the provider keeps no conversation behind, so there is nothing to
  // delete; skip the cleanup when the turn actually ran in temp chat
  // (evidence.tempChatApplied), and record the skip.
  if (
    result.status === "completed" &&
    conversationId === null &&
    !options["no-cleanup"] &&
    turn.evidence?.tempChatApplied !== true &&
    typeof turn.conversationUrl === "string" &&
    turn.conversationUrl
  ) {
    const deleteFn = deps.deleteOneOffConversation || defaultDeleteOneOffConversation;
    let autoCleanup;
    try {
      autoCleanup = await deleteFn({
        home,
        provider,
        conversationUrl: turn.conversationUrl,
        ...(deps.recoverBrowser ? { recover: deps.recoverBrowser } : {}),
        ...(deps.connectCdp ? { connect: deps.connectCdp } : {}),
        ...(deps.driver ? { driver: deps.driver } : {}),
        ...(deps.adapters ? { adapters: deps.adapters } : {}),
      });
    } catch (error) {
      autoCleanup = {
        status: "failed",
        provider,
        conversationUrl: turn.conversationUrl,
        reason: error?.message || String(error),
      };
    }
    result.cleanup = autoCleanup;
    // Round 16, item 5: in --json mode the cleanup outcome is already in
    // the JSON payload (result.cleanup); the stderr line is not emitted,
    // or a capture that merges stdout and stderr is not valid JSON
    // (round 15 ask2). Human mode keeps the line.
    if (!options.json) {
      if (autoCleanup.status === "deleted") {
        stderr.write(`[cdp] cleanup: auto-deleted one-off conversation ${turn.conversationUrl}\n`);
      } else if (autoCleanup.status === "failed") {
        stderr.write(`[cdp] cleanup: auto-delete failed for ${turn.conversationUrl}: ${autoCleanup.reason || "unknown"}\n`);
      }
    }
  }

  // Round 71 (neon): record the temp-chat cleanup skip — the session
  // is ephemeral by design, there is nothing to delete. The record
  // rides the JSON payload (result.cleanup) so a live run can tell a
  // skipped temp-chat cleanup from a deleted one-off session.
  if (
    result.status === "completed" &&
    conversationId === null &&
    !options["no-cleanup"] &&
    turn.evidence?.tempChatApplied === true &&
    typeof turn.conversationUrl === "string" &&
    turn.conversationUrl
  ) {
    result.cleanup = {
      status: "skipped",
      provider,
      conversationUrl: turn.conversationUrl,
      reason: "temporary_chat_ephemeral",
    };
    if (!options.json) {
      stderr.write(`[cdp] cleanup: skipped — temporary chat session is ephemeral ${turn.conversationUrl}\n`);
    }
  }

  // Round 71: the turn reached a terminal state (waitForTurn returned
  // it — completed, failed, stalled or needs_human), so the converted
  // prompt file has been read (or will never be read) and can go. The
  // --no-wait path returned earlier and keeps the file: that turn is
  // still running.
  await deletePromptTempFile();

  // Round 59 (F14): the restriction summary for this turn (null unless the
  // reason is a restriction signal). It rides the JSON output top-level
  // and the human-readable block below; the existing one-line reason is
  // kept (it is the failure contract).
  const restriction = restrictionSummary({ provider: result.provider, reason: result.reason, evidence: result.evidence });

  if (stagedResult) {
    const firstNonEmptyLine = rawText.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) || "";
    const summary = firstNonEmptyLine.length > 200 ? `${firstNonEmptyLine.slice(0, 200)}...` : firstNonEmptyLine;
    const textBytes = Buffer.byteLength(rawText, "utf8");

    if (options.json) {
      const { text: _omittedText, ...restResult } = result;
      const jsonOutput = {
        ...restResult,
        summary,
        textBytes,
        staged: stagedResult,
        ...(restriction ? { restriction } : {}),
      };
      await writeJson(stdout, jsonOutput);
    } else {
      const elapsedSec = (elapsedMs / 1000).toFixed(1);
      stdout.write(`[cdp] provider=${provider} status=${result.status} elapsed=${elapsedSec}s\n`);
      stdout.write(`[cdp] stageRoot: ${stagedResult.stageRoot}\n`);
      stdout.write(`[cdp] manifestPath: ${stagedResult.manifestPath}\n`);
      stdout.write("[cdp] staged files:\n");
      for (const f of stagedResult.files) {
        const shortHash = (f.stagedSha256 || "").slice(0, 12);
        stdout.write(`  - ${f.path} (${f.bytes} bytes, sha256:${shortHash})\n`);
      }
      printDownloads(stdout, result.downloads);
    }
  } else if (options.json) {
    await writeJson(stdout, restriction ? { ...result, restriction } : result);
  } else {
    const elapsedSec = (elapsedMs / 1000).toFixed(1);
    stdout.write(`[cdp] provider=${provider} status=${result.status} elapsed=${elapsedSec}s\n`);
    if (result.status === "completed" && result.text) {
      stdout.write(`${result.text}${result.text.endsWith("\n") ? "" : "\n"}`);
    } else if (result.status !== "completed" && result.reason) {
      stderr.write(`[cdp] reason: ${result.reason}\n`);
      for (const line of formatRestrictionLines(restriction)) stderr.write(`${line}\n`);
    }
    printDownloads(stdout, result.downloads);
  }

  // R36/item 4a: both warnings are already in the JSON payload (the
  // 40-turn warning in result.evidence, the sent warning in
  // result.sendCommittedAt) — suppressed in --json mode so a merged
  // capture stays valid JSON.
  if (!options.json && result.evidence?.conversationWarning === "CONVERSATION_40_TURNS") {
    const turns = Number.isSafeInteger(result.evidence.conversationTurns)
      ? result.evidence.conversationTurns
      : 40;
    stderr.write(`[cdp] warning: conversation reached ${turns} turns (CONVERSATION_40_TURNS); consider starting a new conversation\n`);
  }
  if (!options.json && result.status !== "completed" && result.sendCommittedAt != null) {
    stderr.write("[cdp] warning: prompt was already sent; do not resend\n");
  }

  return {
    code: result.status === "completed" ? 0 : 1,
    result,
    // Round 59 (F14): a failed turn must reach the debug log (see
    // turnFailureError above — a returned turn failure carried no error).
    ...(result.status === "completed" ? {} : {
      error: turnFailureError({
        provider: result.provider,
        status: result.status,
        reason: result.reason,
        evidence: result.evidence,
      }),
    }),
  };
}

// F3: extract FILE: blocks from a saved provider answer to disk, with
// the integrity self-check from stage.js. A truncated answer is refused
// and nothing is written. Never writes into a repository: the extractor
// itself refuses an output dir inside repositoryRoot.
async function handleExtract(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const { options } = parseArgs(argv);
  if (options.help) {
    printCdpHelp(stdout);
    return { code: 0 };
  }
  const input = options.input !== undefined ? String(options.input).trim() : "";
  const outDir = options["out-dir"] !== undefined ? String(options["out-dir"]).trim() : "";
  if (!input) {
    throw new WfaError("INVALID_ARGUMENT", "Option --input is required for wfa cdp extract.");
  }
  if (!outDir) {
    throw new WfaError("INVALID_ARGUMENT", "Option --out-dir is required for wfa cdp extract.");
  }
  const text = await readFile(path.resolve(input), "utf8");
  const extractFn = deps.extractFileBlocksToDisk || defaultExtractFileBlocks;
  const result = await extractFn(text, {
    outputDir: path.resolve(outDir),
    ...(options.workspace ? { repositoryRoot: path.resolve(String(options.workspace)) } : {}),
  });
  if (options.json) {
    await writeJson(stdout, result);
  } else {
    stdout.write(`[cdp] extracted ${result.blockCount} blocks to ${result.outputDir}\n`);
    for (const file of result.files || []) {
      stdout.write(`  - ${file.path} (${file.bytes} bytes, sha256:${(file.sha256 || "").slice(0, 12)})\n`);
    }
    stdout.write(`[cdp] manifest: ${result.manifestPath}\n`);
  }
  return { code: 0, ...result };
}

// F7 — the ONLY cleanup trigger: an explicit user-invoked command. No
// automatic post-run deletion is wired anywhere. Deletes only
// conversations flagged createdByRun/createdRunId (see cdp-cleanup.js);
// pre-existing conversations are never targets, and the run is idempotent.
async function handleCleanup(argv, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const home = deps.home || getHomeDir();
  const { positional, options } = parseArgs(argv);
  if (options.help) {
    printCdpHelp(stdout);
    return { code: 0 };
  }
  if (positional.length) {
    throw new WfaError("INVALID_ARGUMENT", "wfa cdp cleanup does not accept positional arguments.");
  }
  const provider = options.provider === undefined ? undefined : String(options.provider).toLowerCase();
  if (provider !== undefined && !["chatgpt", "gemini", "claude"].includes(provider)) {
    throw new WfaError("INVALID_ARGUMENT", `Invalid provider "${options.provider}". Must be chatgpt, gemini, or claude.`);
  }
  const conversationId = options["conversation-id"] === undefined
    ? undefined
    : String(options["conversation-id"]).trim();
  if (conversationId !== undefined && !conversationId) {
    throw new WfaError("INVALID_ARGUMENT", "Option --conversation-id must be a non-empty string.");
  }
  const runId = options["run-id"] === undefined ? undefined : String(options["run-id"]).trim();
  if (runId !== undefined && !runId) {
    throw new WfaError("INVALID_ARGUMENT", "Option --run-id must be a non-empty string.");
  }
  // R31 defect A: --url names exactly one conversation to delete. It is
  // a narrowing flag like --conversation-id / --run-id, so it contradicts
  // them and --all the same way.
  const url = options.url === undefined ? undefined : String(options.url).trim();
  if (url !== undefined && !url) {
    throw new WfaError("INVALID_ARGUMENT", "Option --url must be a non-empty string.");
  }
  // D11: --all is the explicit bulk scope (the default when nothing
  // narrows it); it contradicts the narrowing flags.
  if (options.all !== undefined && (conversationId !== undefined || runId !== undefined)) {
    throw new WfaError("INVALID_ARGUMENT", "Option --all cannot be combined with --conversation-id or --run-id.");
  }
  if (url !== undefined && (conversationId !== undefined || runId !== undefined || options.all !== undefined)) {
    throw new WfaError("INVALID_ARGUMENT", "Option --url cannot be combined with --conversation-id, --run-id, or --all.");
  }
  // R45/item 12: --force only escapes the known-deleted record skip on
  // the --url path; it means nothing elsewhere, so it is rejected there
  // instead of silently ignored.
  if (options.force !== undefined && url === undefined) {
    throw new WfaError("INVALID_ARGUMENT", "Option --force only applies with --url.");
  }

  const cleanupFn = deps.runCdpCleanup || defaultRunCdpCleanup;
  const result = await cleanupFn({
    home,
    ...(provider !== undefined ? { provider } : {}),
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(url !== undefined ? { url } : {}),
    dryRun: Boolean(options["dry-run"]),
    force: Boolean(options.force),
    keepUnfinished: Boolean(options["keep-unfinished"]),
    keepNamed: Boolean(options["keep-named"]),
    ...(options["chrome-path"] ? { chromePath: String(options["chrome-path"]) } : {}),
    ...(deps.recoverBrowser ? { recover: deps.recoverBrowser } : {}),
    ...(deps.connectCdp ? { connect: deps.connectCdp } : {}),
    ...(deps.driver ? { driver: deps.driver } : {}),
    ...(deps.adapters ? { adapters: deps.adapters } : {}),
    ...(deps.conversationStore ? { conversationStore: deps.conversationStore } : {}),
    ...(deps.turnStore ? { turnStore: deps.turnStore } : {}),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    ...(deps.random ? { random: deps.random } : {}),
  });

  if (options.json) {
    await writeJson(stdout, result);
  } else if (result.dryRun) {
    if (!result.wouldDelete.length) {
      stdout.write("[cdp] cleanup (dry run): nothing created by this tool to delete\n");
    } else {
      stdout.write(`[cdp] cleanup (dry run): would delete ${result.wouldDelete.length} conversation(s) created by this tool:\n`);
      for (const url of result.wouldDelete) stdout.write(`  - ${url}\n`);
      stdout.write("[cdp] pre-existing conversations are never deleted; re-run without --dry-run to delete these\n");
    }
  } else if (!result.deleted.length && !result.failed.length) {
    // R31 defect B — gone sessions are reported on stdout (never the
    // stderr failure lines); "nothing to delete" still holds for this
    // run, since nothing was actually deleted.
    for (const gone of result.gone || []) {
      stdout.write(`[cdp] cleanup: already gone ${gone.conversationUrl} (conversation_gone)\n`);
    }
    if (result.skipped?.length) {
      for (const kept of result.skipped) {
        stdout.write(`[cdp] cleanup: kept ${kept.conversationUrl} (${kept.reason})\n`);
      }
    }
    stdout.write("[cdp] cleanup: nothing created by this tool to delete\n");
  } else {
    for (const url of result.deleted) stdout.write(`[cdp] cleanup: deleted ${url}\n`);
    for (const gone of result.gone || []) {
      stdout.write(`[cdp] cleanup: already gone ${gone.conversationUrl} (conversation_gone)\n`);
    }
    for (const failure of result.failed) {
      stderr.write(`[cdp] cleanup: failed to delete ${failure.conversationUrl}: ${failure.reason}\n`);
    }
    for (const kept of result.skipped || []) {
      stdout.write(`[cdp] cleanup: kept ${kept.conversationUrl} (${kept.reason})\n`);
    }
    stdout.write(`[cdp] cleanup: deleted ${result.deleted.length}, failed ${result.failed.length}, kept ${result.skipped?.length || 0}, gone ${result.gone?.length || 0}\n`);
  }

  return { code: result.status === "partial" ? 1 : 0, result };
}

export async function runCdpCommand(argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;

  if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
    printCdpHelp(stdout);
    return { code: 0 };
  }

  const subcmd = argv[0];
  if (!subcmd || !["ask", "read", "status", "login", "extract", "cleanup", "trio", "download"].includes(subcmd)) {
    stderr.write(`wfa: UNKNOWN_COMMAND: Unknown or missing cdp subcommand "${subcmd || ""}". Usage: wfa cdp <ask|read|status|login|extract|cleanup|trio|download>\n`);
    return { code: 2 };
  }

  try {
    if (subcmd === "trio") return await handleAsk(argv.slice(1), deps, { trio: true });
    if (subcmd === "status") {
      const { options } = parseArgs(argv.slice(1));
      if (options.help) {
        printCdpHelp(stdout);
        return { code: 0 };
      }
      return await handleStatus(options, deps);
    }
    if (subcmd === "login") {
      const loginFn = deps.runCdpLogin || handleLogin;
      return await loginFn(argv.slice(1), deps);
    }
    if (subcmd === "read") return await handleRead(argv.slice(1), deps);
    if (subcmd === "download") return await handleDownload(argv.slice(1), deps);
    if (subcmd === "extract") return await handleExtract(argv.slice(1), deps);
    if (subcmd === "cleanup") return await handleCleanup(argv.slice(1), deps);
    return await handleAsk(argv.slice(1), deps);
  } catch (error) {
    if (error instanceof WfaError) {
      stderr.write(`wfa: ${error.code}: ${error.message}\n`);
      return { code: 1, error };
    }
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`wfa: ${message}\n`);
    return { code: 1, error };
  }
}
