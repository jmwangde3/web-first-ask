import { copyFile, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "./store.js";
import { resolveRepository } from "./repository.js";
import { getHomeDir } from "./paths.js";
import { loadConfig, saveBrowserMode, saveGeminiMode, validateGeminiMode } from "./config.js";
import { executeTask, refreshTask, runDetachedBatchWorker } from "./runner.js";
import { collectTask, listTasks, abandonProvider, waitForTask } from "./recovery.js";
import { checkAskBridge, prepareChromeStartup, resolveAskBridge, runProcess } from "./ask-bridge.js";
import { buildCodePrompt, buildComparePrompt } from "./prompts.js";
import { normalizeProviders } from "./jobs.js";
import { DEFAULT_STALL_TIMEOUT_SECONDS } from "./constants.js";
import { WfaError } from "./errors.js";
import { updateAskBridge } from "./maintenance.js";
import { truncate } from "./util.js";
import { expandAttachmentInputs } from "./attachments.js";
import { readTaskResult, stageTaskFiles, applyStagedFiles } from "./stage.js";
import { runCdpCommand } from "./engines/cdp-cli.js";
import { runBrokerCommand } from "./broker/cli.js";
import {
  appendDebugEntry, debugLogPath, failureEntry, isDebugLogDisabled,
  readDebugEntries, recordRepro, stripDebugLogOptOut,
} from "./debug-log.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VALUE_FLAGS = new Set([
  "provider", "providers", "workspace", "prompt", "prompt-file", "requirement",
  "file", "image", "timeout", "request-id", "concurrency", "reasoning",
  "reasoning-map", "model", "model-map", "context", "limit",
  "mode", "brief-file", "followup", "dir", "exclude", "poll-ms",
  "repo-url", "stall-timeout", "target", "gemini-mode", "task-id", "step",
]);
const REPEAT_FLAGS = new Set(["file", "image", "dir", "exclude"]);

function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) { positional.push(token); continue; }
    const equalAt = token.indexOf("=");
    const name = token.slice(2, equalAt === -1 ? undefined : equalAt);
    if (!name) throw new WfaError("ARGUMENT_ERROR", `Invalid option: ${token}`);
    let value;
    if (equalAt !== -1) value = token.slice(equalAt + 1);
    else if (VALUE_FLAGS.has(name)) {
      value = argv[++i];
      if (value === undefined || value.startsWith("--")) {
        throw new WfaError("ARGUMENT_ERROR", `Option --${name} requires a value.`);
      }
    } else value = true;
    if (REPEAT_FLAGS.has(name)) { options[name] ??= []; options[name].push(value); }
    else options[name] = value;
  }
  return { positional, options };
}

function parseMap(value, label) {
  if (!value) return {};
  const result = {};
  for (const part of String(value).split(",")) {
    const index = part.indexOf("=");
    if (index < 1 || index === part.length - 1) {
      throw new WfaError("ARGUMENT_ERROR", `Invalid ${label} entry "${part}". Use provider=value pairs separated by commas.`);
    }
    result[part.slice(0, index).trim().toLowerCase()] = part.slice(index + 1).trim();
  }
  return result;
}

// A detached or background stdin never reaches EOF and never yields data, so an
// unconditional `for await` over it waits forever instead of failing. Node also
// cannot tell a Windows pipe from /dev/null via fstat (every is*() returns
// false), so the reliable signal is "did any byte arrive". Wait for a first
// chunk with a short grace period; once data flows, read to EOF normally.
function readStdin(firstByteTimeoutMs = 400) {
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.pause();
      resolve(Buffer.concat(chunks).toString("utf8").trim());
    };
    const timer = setTimeout(() => { if (!chunks.length) finish(); }, firstByteTimeoutMs);
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
    process.stdin.resume();
  });
}

async function readPrompt(options, positional = []) {
  if (options.prompt && options["prompt-file"]) throw new WfaError("ARGUMENT_ERROR", "Use only one of --prompt and --prompt-file.");
  if (options["prompt-file"]) return (await readFile(path.resolve(options["prompt-file"]), "utf8")).trim();
  if (options.prompt) return String(options.prompt).trim();
  if (positional.length) return positional.join(" ").trim();
  if (!process.stdin.isTTY) return await readStdin();
  return "";
}

function defaultWorkspace(value) {
  return value || path.basename(process.cwd()).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[^A-Za-z0-9]+/, "") || "workspace";
}

// `--bundle-repo` stays a bare flag, but `--bundle-repo=zip` switches the
// transport from inline text (subject to the prompt truncation ceiling) to a
// native archive upload (not subject to it).
function resolveBundleRepoMode(value) {
  if (!value) return null;
  const mode = value === true ? "inline" : String(value).toLowerCase();
  if (!["inline", "zip"].includes(mode)) {
    throw new WfaError("ARGUMENT_ERROR", `Invalid --bundle-repo value "${value}". Use --bundle-repo, --bundle-repo=inline, or --bundle-repo=zip.`);
  }
  return mode;
}

function printTask(task, json = false, replayed = false) {
  const children = Object.fromEntries(Object.entries(task.children ?? {}).map(([provider, child]) => [provider, {
    state: child.state, result: child.resultPath ?? null, thread: child.threadUrl ?? null,
    error: child.error ?? null, errorCode: child.errorCode ?? null,
    recoveryHint: child.recoveryHint ?? null,
    autoCollected: child.completionProof?.source === "ask-bridge-batch-terminal",
    retryAfterAt: child.retryAfterAt ?? null, retryAfterEstimated: child.retryAfterEstimated ?? false,
    responseHeuristics: child.responseHeuristics ?? null,
    sessionIsolationWarning: child.sessionIsolationWarning ?? null,
    threadMismatch: child.threadMismatch ?? null,
    repoUnreadable: Boolean(child.repoUnreadable), repoUnreadableEvidence: child.repoUnreadableEvidence ?? null,
    repoFallbackCommand: child.repoFallbackCommand ?? null,
    stall: child.stall ?? null, retriedAsSingleBatch: Boolean(child.retriedAsSingleBatch),
    retryLogs: child.retryLogs ?? null,
  }]));
  const summary = { taskId: task.taskId, requestId: task.requestId, workspace: task.workspace,
    kind: task.kind, state: task.state,
    geminiMode: task.geminiMode ?? null, geminiModeReport: task.geminiModeReport ?? null,
    sessionPolicy: task.sessionPolicy ?? (task.fresh ? "fresh" : "continue"),
    executionPending: Boolean(task.executionPending), replayed,
    retryWarnings: task.retryWarnings ?? [], killedStalledPids: task.killedStalledPids ?? [],
    providers: children };
  if (json) { process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`); return; }
  process.stdout.write(`Task: ${task.taskId}${replayed ? " (existing request; not resent)" : ""}\n`);
  process.stdout.write(`Workspace: ${task.workspace}\nState: ${task.state}\nSession: ${summary.sessionPolicy}\n`);
  if (task.executionPending) process.stdout.write("Execution cleanup: pending; completed results are readable but the workspace/provider lock remains active.\n");
  if (summary.killedStalledPids.length) {
    process.stdout.write(`Stall termination: SIGTERM sent to detached PID(s) ${summary.killedStalledPids.join(", ")} during refresh (process exit not confirmed).\n`);
  }
  if (task.geminiModeReport) {
    const report = task.geminiModeReport;
    // The switch is page state: pressing it after text was typed does not
    // clear the composer. Report the character count as an observation, not as
    // a failure; the older `error` branch stays for tasks recorded before
    // 0.2.10.
    const outcome = !report.applied
      ? "NOT applied"
      : report.typedBeforeClick
        ? `switch pressed with ${report.typedBeforeClick} characters already in the composer`
        : report.error ? "applied, but after typing had started" : "switch pressed before typing";
    process.stdout.write(`Gemini mode: ${report.requested} (${outcome})${report.error ? ` - ${report.error}` : ""}\n`);
  }
  for (const warning of task.retryWarnings ?? []) process.stdout.write(`Retry: ${warning}\n`);
  for (const [provider, child] of Object.entries(children)) {
    process.stdout.write(`- ${provider}: ${child.state}${child.retriedAsSingleBatch ? " (after a single-job retry)" : ""}\n`);
    if (child.result) process.stdout.write(`  Result: ${child.result}\n`);
    if (child.thread) process.stdout.write(`  Conversation: ${child.thread}\n`);
    if (child.errorCode) process.stdout.write(`  Error: ${child.errorCode}${child.retryAfterAt ? ` (retry after ${child.retryAfterAt}${child.retryAfterEstimated ? ", estimated" : ""})` : ""}\n`);
    if (child.error) process.stdout.write(`  Detail: ${truncate(child.error, 500)}\n`);
    if (child.recoveryHint) process.stdout.write(`  Hint: ${child.recoveryHint}\n`);
    for (const reason of child.responseHeuristics?.reasons ?? []) process.stdout.write(`  Warning: ${reason}\n`);
    if (child.sessionIsolationWarning) process.stdout.write(`  Warning: ${child.sessionIsolationWarning}\n`);
    if (child.threadMismatch) process.stdout.write(`  THREAD MISMATCH: expected ${child.threadMismatch.expected}; actual ${child.threadMismatch.actual}. Do not trust session isolation.\n`);
    if (child.repoUnreadable) process.stdout.write(`  REPO_UNREADABLE: ${child.repoUnreadableEvidence?.matched}\n  Next: ${child.repoFallbackCommand}\n`);
    if (child.stall) process.stdout.write(`  STALLED: ${child.stall.silentSeconds}s without progress/metadata changes.\n  Next: wfa collect ${task.taskId} --provider ${provider} OR wfa resolve ${task.taskId} --provider ${provider} --confirm (after verification).\n`);
  }
  process.stdout.write("Verified ask-bridge completed artifacts are collected automatically. Use `wfa collect <task-id> --provider <provider>` to retrieve a saved result; --confirm-complete is only for manual recovery.\n");
}

function help() {
  process.stdout.write(`web-first-ask (wfa) — native CDP web AI delegation

Commands:
  wfa send        Submit a provider request and return a non-blocking handle
  wfa read        Read a conversation or poll a submitted turn
  wfa cdp ask     Ask one provider or fan out with --providers
  wfa cdp read    Read a conversation or poll a submitted turn
  wfa cdp login   Log in to a provider through native CDP
  wfa cdp status  Show native CDP / browser status
  wfa cdp extract Extract verified FILE: blocks from an answer
  wfa cdp cleanup Delete only WFA-created conversations [--dry-run]
  wfa broker      Turn queue: start | stop | status | turns | wait
  wfa debug show  Show recent recorded failures and repro steps [--limit N] [--json]
  wfa debug repro --task-id <id> --step "..."  Record how to reproduce a failure
  wfa doctor      Check Node.js and Chrome environment
  wfa install-skill [--target codex|workbuddy|path]  Install web-first Skill
  wfa --version   Show version

Common options (cdp ask):
  --provider chatgpt|gemini|claude
  --providers chatgpt,gemini[,claude]  Fan-out to selected providers
  --prompt <text> | --prompt-file <path> | stdin
  --conversation-id <id>   Resume the same provider conversation
  --file <path|glob|dir>   Repeatable attachment (native CDP upload)
  --workspace <dir>        Staging root for code replies
  --no-stage               Keep full reply instead of slim receipt
  --mode background|visible|headless
  --json                   Machine-readable output

Legacy task commands (ask/code/compare/collect/apply/resolve/result/list/wait/
attach/stage/upstream) have been removed. wfa login remains only as a
legacy ask-bridge compatibility command; native sessions use wfa cdp login.

Debug logging is ON by default: failed commands are recorded to the debug
log under WFA_HOME (never prompt or response contents, only the command,
error code and a short excerpt). Opt out with --no-debug-log (anywhere in
the command) or WFA_DEBUG_LOG=0.
`);
}

async function runLogin(provider, config) {
  const command = resolveAskBridge(config);
  const result = await runProcess(command, ["--backend", "browser", "--provider", provider, "login"], { inherit: true });
  if (result.spawnError || result.code !== 0) {
    throw new WfaError("LOGIN_FAILED", result.spawnError?.message ?? `ask-bridge login exited with ${result.code}.`);
  }
}

async function installSkill(target = "codex") {
  if (typeof target !== "string" || !target.trim()) throw new WfaError("ARGUMENT_ERROR", "--target must be codex, workbuddy or an explicit directory.");
  const source = path.join(ROOT, "skills", "web-first", "SKILL.md");
  const alias = target.toLowerCase();
  const base = alias === "codex" || alias === "workbuddy"
    ? path.join(os.homedir(), `.${alias}`, "skills")
    : path.resolve(target === "~" ? os.homedir()
      : target.startsWith("~/") || target.startsWith("~\\") ? path.join(os.homedir(), target.slice(2)) : target);
  const destination = path.join(base, "web-first", "SKILL.md");
  await mkdir(path.dirname(destination), { recursive: true });
  await copyFile(source, destination);
  process.stdout.write(`Installed Skill: ${destination}\nRestart or refresh Skill discovery if needed.\n`);
}

function printChromeStatus(status, output = process.stdout) {
  output.write(`Chrome startup profile: ${status.profileStatus}; repaired: ${status.repairedProfiles.length}; log rotated: ${status.logRotated ? "yes" : "no"}\n`);
  for (const warning of status.warnings ?? []) output.write(`Chrome startup warning: ${warning}\n`);
}

// The two writes every transaction depends on, measured where the store
// actually lives. A filter driver, an antivirus scanner or a network redirector
// can turn each of them into 15-30 s, which is invisible until a session is
// killed mid-write and leaves a lock behind. This is the explicit diagnostic
// mode for that: never on the normal command path.
async function probeStoreWrites(home) {
  const target = path.join(home, `.write-probe-${process.pid}`);
  const rotated = `${target}.rotated`;
  const probe = { overwriteMs: null, renameMs: null, error: null };
  try {
    await mkdir(home, { recursive: true });
    await writeFile(target, "seed");
    let started = Date.now();
    await writeFile(target, "again");
    probe.overwriteMs = Date.now() - started;
    await writeFile(rotated, "seed");
    started = Date.now();
    await rename(target, rotated);
    probe.renameMs = Date.now() - started;
  } catch (error) {
    probe.error = error?.code ?? String(error?.message ?? error);
  } finally {
    await unlink(target).catch(() => {});
    await unlink(rotated).catch(() => {});
  }
  return probe;
}

async function doctor(config) {
  const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
  const supported = (nodeMajor === 20 && nodeMinor >= 19)
    || (nodeMajor === 22 && nodeMinor >= 12) || nodeMajor >= 23;
  if (!supported) throw new WfaError("NODE_VERSION", `ask-bridge requires Node.js ^20.19.0, ^22.12.0 or >=23.0.0; found ${process.versions.node}.`);
  // Say what is being checked before the two slow external probes run: an empty
  // terminal while Chrome is being repaired reads as a hang.
  process.stderr.write("Checking Chrome startup repair and the ask-bridge binary...\n");
  const chrome = await prepareChromeStartup({ apply: true });
  // R34/W7 + R35/W7: ask-bridge is legacy-only (`wfa ask`); a missing or
  // outdated binary must not fail the whole doctor run — `wfa cdp` /
  // `wfa broker` never use it. Missing and outdated are downgraded
  // equally (user decision 2026-11-29: downgrade, do NOT remove the
  // check): "not installed passes, installed-but-old fails" would be
  // backwards. NODE_VERSION still throws above and in checkAskBridge —
  // Node is a hard prerequisite for the whole tool, not a legacy
  // component — and is never caught here. An outdated binary never
  // prints "Batch command: available".
  let result = null;
  let askBridgeWarning = null;
  let askBridgeOutdated = false;
  let askBridgeOutdatedVersion = null;
  try {
    result = await checkAskBridge(config);
  } catch (error) {
    if (error?.code === "ASK_BRIDGE_NOT_FOUND") {
      askBridgeWarning = error.message;
    } else if (error?.code === "ASK_BRIDGE_BACKEND_UNAVAILABLE" ||
        error?.code === "ASK_BRIDGE_BATCH_UNAVAILABLE") {
      askBridgeWarning = error.message;
      askBridgeOutdated = true;
      // R35/W7: checkAskBridge attaches the probed version to the
      // outdated errors; without it (e.g. a hand-built error) fall back
      // to a version-less line rather than printing no version at all.
      askBridgeOutdatedVersion = typeof error?.version === "string" && error.version
        ? error.version
        : null;
    } else throw error;
  }
  process.stdout.write(`Node.js: ${process.versions.node} OK\n`);
  if (result) {
    process.stdout.write(`ask-bridge: ${result.version}\nBatch command: available\n`);
  } else if (askBridgeOutdatedVersion) {
    process.stdout.write(`ask-bridge: ${askBridgeOutdatedVersion} (outdated legacy binary; ignored by wfa cdp)\n`);
  } else if (askBridgeOutdated) {
    process.stdout.write("ask-bridge: installed but outdated (legacy binary; ignored by wfa cdp)\n");
  } else {
    process.stdout.write("ask-bridge: not installed (optional; not required by wfa cdp)\n");
  }
  process.stdout.write(`Data directory: ${getHomeDir()}\n`);
  if (askBridgeWarning) {
    // R34/W7: warn, do not fail — only legacy `wfa ask` needs ask-bridge.
    const reason = askBridgeOutdated
      ? "ask-bridge is outdated, so legacy `wfa ask` is unavailable."
      : "ask-bridge is not installed, so legacy `wfa ask` is unavailable.";
    process.stdout.write(`Warning: ${reason} ${askBridgeWarning}\n`);
  }
  const probe = await probeStoreWrites(getHomeDir());
  const show = (ms) => (ms === null ? "n/a" : `${ms} ms`);
  const slow = (probe.overwriteMs ?? 0) > 2000 || (probe.renameMs ?? 0) > 2000;
  process.stdout.write(`Store writes: ${show(probe.overwriteMs)} overwrite, ${show(probe.renameMs)} rename${probe.error ? ` (probe failed: ${probe.error})` : ""}${slow ? "  <-- SLOW" : ""}\n`);
  if (slow) {
    process.stdout.write("  Something is intercepting writes to the data directory. Every task transaction\n"
      + "  pays that cost, and a run killed mid-write leaves a lock that costs the same again.\n"
      + "  Point WFA_HOME at a directory on a fast local volume; the ledger can be copied over.\n");
  }
  printChromeStatus(chrome);
}

function debugHelp() {
  process.stdout.write(`wfa debug — inspect the default-ON debug issue log

Commands:
  wfa debug show [--limit N] [--json]   Show recent recorded failures and repro steps
  wfa debug repro --task-id <id> --step "..."   Record how to reproduce a failure

Failures are recorded automatically unless disabled with --no-debug-log
(anywhere in the command) or WFA_DEBUG_LOG=0. The log never contains
prompt or response contents, only the command, error code and a short
excerpt. Location: ${debugLogPath()}
`);
}

async function runDebugCommand(positional, options, { debugDisabled }) {
  const [sub] = positional;
  if (!sub || sub === "help" || options.help) { debugHelp(); return 0; }
  const home = getHomeDir();
  if (sub === "show") {
    const limit = options.limit === undefined ? 20 : Number(options.limit);
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new WfaError("ARGUMENT_ERROR", `Invalid --limit "${options.limit}". Expected a positive integer.`);
    }
    const entries = (await readDebugEntries({ home })).slice(-limit);
    if (options.json) {
      process.stdout.write(`${JSON.stringify(entries, null, 2)}\n`);
      return 0;
    }
    if (!entries.length) {
      process.stdout.write(`No debug entries recorded yet. Log: ${debugLogPath(home)}\n`);
      return 0;
    }
    for (const entry of entries) {
      if (entry.kind === "repro") {
        process.stdout.write(`${entry.ts} [repro] task ${entry.taskId}: ${entry.step}\n`);
      } else {
        process.stdout.write(`${entry.ts} [failure] ${entry.command ?? ""}${entry.taskId ? ` task ${entry.taskId}` : ""} — ${entry.errorCode ?? ""}${entry.excerpt ? `: ${entry.excerpt}` : ""}\n`);
      }
    }
    return 0;
  }
  if (sub === "repro") {
    const taskId = options["task-id"];
    const step = options.step;
    if (!taskId || !String(step ?? "").trim()) {
      throw new WfaError("ARGUMENT_ERROR", "Usage: wfa debug repro --task-id <id> --step \"...\"");
    }
    if (debugDisabled || isDebugLogDisabled({ env: process.env })) {
      process.stdout.write("Debug logging is disabled (--no-debug-log or WFA_DEBUG_LOG=0); repro step not recorded.\n");
      return 1;
    }
    const recorded = await recordRepro({ taskId, step }, { home });
    if (!recorded) throw new WfaError("DEBUG_LOG_WRITE_FAILED", `Could not append to ${debugLogPath(home)}.`);
    process.stdout.write(`Recorded repro step for task ${taskId} in ${debugLogPath(home)}\n`);
    return 0;
  }
  throw new WfaError("ARGUMENT_ERROR", `Unknown debug subcommand "${sub}". Use: wfa debug show | wfa debug repro --task-id <id> --step "..."`);
}

// Pull a stable code + excerpt out of whatever a delegated subcommand
// reports as its failure. Only string fields are used: an arbitrary object
// must never be serialized into the log, where it could smuggle prompt or
// response content.
const SAFE_ERROR_EXCERPTS = Object.freeze({
  LEGACY_COMMAND_REMOVED: "Legacy command is disabled; use the native CDP command.",
  PROMPT_NOT_TYPED: "Composer read-back verification failed.",
  ATTACH_UPLOAD_FAILED: "Attachment upload verification failed.",
  SUBMITTED_WITH_UNVERIFIED_ATTACHMENT: "Post-submit attachment verification failed.",
  SEND_UNCONFIRMED: "Provider submission could not be confirmed.",
  MESSAGE_SELECTOR_UNRESOLVED: "Provider response extraction could not be confirmed.",
  HUMAN_VERIFICATION_REQUIRED: "Provider page requires human verification.",
});

// Never copy arbitrary exception messages into the debug log: some error
// paths include prompt fragments, attachment names, URLs or response text.
// A small static summary is safe; the exact failure code remains available.
function errorDetail(error) {
  const code = error instanceof Error
    ? (error.code ?? "ERROR")
    : (error && typeof error === "object"
      ? (error.code ?? (typeof error.error === "string" && error.error ? error.error : "ERROR"))
      : "ERROR");
  const taskId = error && typeof error === "object"
    ? (error.taskId ?? error.turnId ?? error.id ?? null)
    : null;
  return {
    code,
    excerpt: SAFE_ERROR_EXCERPTS[code] ?? "",
    taskId: typeof taskId === "string" ? taskId : null,
  };
}

// Thin wrapper around dispatch: records failed commands in the default-ON
// debug log, then preserves the original contract (exit code, or throw).
export async function main(argv = process.argv.slice(2), deps = {}) {
  const debugDisabled = isDebugLogDisabled({ argv });
  const cleanArgv = stripDebugLogOptOut(argv);
  const ctx = { debugDisabled, failure: null };
  try {
    const code = await dispatch(cleanArgv, deps, ctx);
    // A delegated subcommand that failed with an error object (e.g. a cdp
    // submission failure) reports code 1 without throwing; record it the
    // same way as a thrown error. A bare non-zero exit (e.g. `wait`
    // timing out) is an expected outcome, not a failure, so it is not logged.
    if (code !== 0 && ctx.failure) {
      const detail = errorDetail(ctx.failure);
      await appendDebugEntry(failureEntry({
        argv: cleanArgv, errorCode: detail.code, excerpt: detail.excerpt, taskId: detail.taskId,
      }), { disabled: debugDisabled });
    }
    return code;
  } catch (error) {
    // Best-effort: recording a failure must never mask the original error.
    const detail = errorDetail(error);
    await appendDebugEntry(failureEntry({
      argv: cleanArgv, errorCode: detail.code, excerpt: detail.excerpt,
    }), { disabled: debugDisabled });
    throw error;
  }
}

async function dispatch(argv, deps, ctx) {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "help") { help(); return; }
  if (command === "--version" || command === "-V" || command === "version") {
    const pkg = JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8"));
    process.stdout.write(`wfa ${pkg.version}\n`);
    return;
  }
  if (command === "cdp") {
    const res = await runCdpCommand(rest, deps);
    if (res?.error) ctx.failure = res.error;
    return res?.code ?? 0;
  }
  if (command === "send") {
    const args = rest.includes("--no-wait") ? rest : [...rest, "--no-wait"];
    const res = await runCdpCommand(["ask", ...args], deps);
    if (res?.error) ctx.failure = res.error;
    return res?.code ?? 0;
  }
  if (command === "read") {
    const res = await runCdpCommand(["read", ...rest], deps);
    if (res?.error) ctx.failure = res.error;
    return res?.code ?? 0;
  }
  if (command === "broker") {
    const res = await runBrokerCommand(rest, deps);
    if (res?.error) ctx.failure = res.error;
    return res?.code ?? 0;
  }
  const { positional, options } = parseArgs(rest);
  if (options.help) { help(); return; }
  if (Object.prototype.hasOwnProperty.call(options, "engine")) {
    throw new WfaError(
      "UNSUPPORTED_ENGINE",
      "--engine is not supported. WFA routes commands by command family: cdp uses the native CDP path, broker uses the native broker path, and legacy ask, code, and compare use ask-bridge. The --engine option does not select or invoke an external engine."
    );
  }
  if (Object.prototype.hasOwnProperty.call(options, "reasoning")
    || Object.prototype.hasOwnProperty.call(options, "reasoning-map")) {
    throw new WfaError("REASONING_DISABLED", "Reasoning-strength selection is temporarily disabled. Remove --reasoning/--reasoning-map; WFA now uses each provider's current web UI setting.");
  }
  // 三方裁决 2026-11-24：legacy（ask-bridge）路径已移除。
  // 放在通用参数校验之后，确保 --reasoning 等校验仍生效；真正执行 legacy 命令时明确拦截。
  const LEGACY_REMOVED = new Set([
    "ask", "compare", "code", "collect", "apply", "resolve", "result",
    "list", "wait", "attach", "stage", "upstream", "__batch-worker",
    "browser-mode", "gemini-mode", "status", "unlock", "login",
  ]);
  if (LEGACY_REMOVED.has(command)) {
    const hint = ["ask", "compare", "code"].includes(command)
      ? ' Use "wfa cdp ask --provider <provider>" instead.'
      : ' Native CDP responses are staged automatically; use "wfa cdp" / "wfa broker".';
    throw new WfaError("LEGACY_COMMAND_REMOVED", `Legacy command "wfa ${command}" was removed.${hint}`);
  }
  if (command === "debug") {
    return runDebugCommand(positional, options, { debugDisabled: ctx.debugDisabled });
  }
  const home = getHomeDir();
  const store = new Store(home);

  // Private detached-worker entry point. It only executes pre-existing tasks;
  // no new provider submission can be triggered by a user-supplied prompt.
  if (command === "__batch-worker") {
    if (positional.length !== 2 || Object.keys(options).length) {
      throw new WfaError("ARGUMENT_ERROR", "Invalid detached batch worker invocation.");
    }
    return runDetachedBatchWorker(positional[0], positional[1], { home, store });
  }
  if (command === "browser-mode") {
    if (positional.length > 1 || Object.keys(options).length > 0) {
      throw new WfaError("ARGUMENT_ERROR", "Usage: wfa browser-mode [headless|headful]");
    }
    const [mode] = positional;
    if (mode === undefined) {
      const config = await loadConfig(home);
      process.stdout.write(`${config.browserMode}\n`);
      const status = await prepareChromeStartup({ apply: false });
      // Preserve the existing stdout format (one mode) for scripts using it.
      printChromeStatus(status, process.stderr);
      return;
    }
    await saveBrowserMode(store, mode);
    const status = await prepareChromeStartup({ apply: true });
    process.stdout.write(`Saved browser mode: ${mode}\n`);
    printChromeStatus(status);
    process.stdout.write("If ask-bridge is already running Chrome, wait for active tasks to finish and run `ask-bridge close` to use this mode on the next request.\n");
    return;
  }
  if (command === "gemini-mode") {
    if (positional.length > 1 || Object.keys(options).length > 0) {
      throw new WfaError("ARGUMENT_ERROR", "Usage: wfa gemini-mode [chat|task]");
    }
    const [mode] = positional;
    if (mode === undefined) {
      const config = await loadConfig(home);
      process.stdout.write(`${config.geminiMode}\n`);
      return;
    }
    await saveGeminiMode(store, mode);
    process.stdout.write(`Saved Gemini mode: ${mode}\n`);
    return;
  }
  const config = await loadConfig(home);
  if (command === "doctor") return doctor(config);
  if (command === "install-skill") {
    if (positional.length || Object.keys(options).some((key) => key !== "target")) {
      throw new WfaError("ARGUMENT_ERROR", "Usage: wfa install-skill [--target codex|workbuddy|<skills-directory>]");
    }
    return installSkill(options.target);
  }
  if (command === "login") {
    const provider = normalizeProviders([options.provider], [config.defaultProvider])[0];
    return runLogin(provider, config);
  }
  if (command === "upstream") {
    if (positional[0] !== "update") throw new WfaError("ARGUMENT_ERROR", "Usage: wfa upstream update");
    return updateAskBridge(config, store);
  }
  if (command === "status") {
    const taskId = positional[0];
    if (!taskId) throw new WfaError("ARGUMENT_ERROR", "Usage: wfa status <task-id>");
    const task = await refreshTask(taskId, { home, store });
    return printTask(task, Boolean(options.json));
  }
  if (command === "unlock") {
    if (positional.length || Object.keys(options).some((key) => key !== "json")) {
      throw new WfaError("ARGUMENT_ERROR", "Usage: wfa unlock [--json]");
    }
    const result = await store.unlock();
    if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else if (result.reason === "no lock file") process.stdout.write(`No task-store lock at ${result.path}. Nothing to clear.\n`);
    else if (result.removed) {
      process.stdout.write(`Cleared the stale task-store lock at ${result.path}${Number.isInteger(result.owner?.pid) ? ` (owner pid ${result.owner.pid} is gone)` : ""}.\n`);
    } else {
      process.stdout.write(`Could not clear ${result.path}: ${result.reason}.\nIf a filter driver or antivirus holds the file, point WFA_HOME at another directory; the old task ledger can be copied over.\n`);
    }
    return result.removed || result.reason === "no lock file" ? 0 : 1;
  }
  if (command === "list") {
    const limit = Number(options.limit ?? 20);
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new WfaError("ARGUMENT_ERROR", `Invalid --limit "${options.limit}". Expected a positive integer. Hint: use --limit 20.`);
    }
    const tasks = await listTasks({ home, store });
    const selected = tasks.slice(0, limit);
    // --no-refresh was parsed but never honoured, so a read-only listing still
    // ran up to `limit` write transactions -- each of them contending for the
    // store lock. Refresh sequentially for the same reason: a burst of parallel
    // refreshes is a burst of lock waiters.
    const refreshed = [];
    for (const task of selected) {
      if (options["no-refresh"]) { refreshed.push(task); continue; }
      if (task.detached || task.executionPending || ["preparing", "running"].includes(task.state)) {
        refreshed.push(await refreshTask(task.taskId, { home, store }));
        continue;
      }
      refreshed.push(task);
    }
    const result = refreshed.map((task) => ({
      taskId: task.taskId, workspace: task.workspace, kind: task.kind, state: task.state,
      providers: Object.fromEntries(Object.entries(task.children).map(([key, value]) => [key, value.state])),
      createdAt: task.createdAt,
      killedStalledPids: task.killedStalledPids ?? [],
    }));
    process.stdout.write(`${options.json ? JSON.stringify(result, null, 2)
      : result.flatMap((item) => [
        `${item.taskId}  ${item.state.padEnd(16)} ${item.workspace}  ${Object.entries(item.providers).map(([p, s]) => `${p}:${s}`).join(" ")}`,
        ...(item.killedStalledPids.length ? [`  Stall termination: SIGTERM sent to detached PID(s) ${item.killedStalledPids.join(", ")} during refresh (process exit not confirmed).`] : []),
      ]).join("\n")}\n`);
    return;
  }
  if (command === "wait" || command === "attach") {
    const taskId = positional[0];
    if (!taskId) throw new WfaError("ARGUMENT_ERROR", `Usage: wfa ${command} <task-id> [--provider <provider>] [--timeout <seconds>] [--stage] [--json]`);
    if (options["no-collect"]) throw new WfaError("ARGUMENT_ERROR", "--no-collect is obsolete: wait and attach never resend or invoke ask-bridge get.");
    const timeoutSeconds = options.timeout === undefined ? 300 : Number(options.timeout);
    const pollMs = options["poll-ms"] === undefined ? 2000 : Number(options["poll-ms"]);
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 0 || timeoutSeconds > 7200) {
      throw new WfaError("INVALID_TIMEOUT", "Wait timeout must be an integer from 0 to 7200 seconds.");
    }
    if (!Number.isInteger(pollMs) || pollMs < 250 || pollMs > 60000) {
      throw new WfaError("INVALID_POLL_INTERVAL", "--poll-ms must be an integer from 250 to 60000.");
    }
    const result = await waitForTask(taskId, {
      provider: options.provider, timeoutSeconds, pollMs, stage: Boolean(options.stage), home, store, config,
    });
    printTask(result.task, Boolean(options.json), false);
    if (!options.json) {
      for (const item of result.collected ?? []) {
        process.stdout.write(`Auto-collected (${item.provider}) from verified ask-bridge terminal metadata: ${item.resultPath}\n`);
      }
      for (const s of result.staged ?? []) {
        process.stdout.write(`Staged (${s.provider}): ${s.files?.length ?? 0} file(s) -> ${s.stageRoot}\n`);
      }
      if (result.task.executionPending) process.stdout.write("ask-bridge batch cleanup is still running; completed results are safe to read, but the workspace remains locked until the process exits.\n");
    }
    return result.task.state === "completed" ? 0 : 1;
  }
  if (command === "collect") {
    const taskId = positional[0];
    if (!taskId) throw new WfaError("ARGUMENT_ERROR", "Usage: wfa collect <task-id> --provider <provider> [--confirm-complete]");
    const result = await collectTask(taskId, {
      provider: options.provider, confirmComplete: Boolean(options["confirm-complete"]), home, store, config,
    });
    process.stdout.write(`${result.autoCollected ? "Auto-collected" : result.alreadyCollected ? "Result already saved" : "Manually collected"} (${result.provider}): ${result.resultPath}\nTask state: ${result.task.state}${result.executionPending ? " (batch cleanup pending; workspace remains locked)" : ""}\n`);
    return;
  }
  if (command === "result") {
    const taskId = positional[0];
    if (!taskId) throw new WfaError("ARGUMENT_ERROR", "Usage: wfa result <task-id> --provider <provider> [--stdout]");
    const result = await readTaskResult(taskId, { provider: options.provider, stdout: Boolean(options.stdout), home, store });
    if (options.stdout) {
      for (const reason of result.responseHeuristics?.reasons ?? []) process.stderr.write(`Warning: ${reason}\n`);
      if (result.sessionIsolationWarning) process.stderr.write(`Warning: ${result.sessionIsolationWarning}\n`);
      process.stdout.write(result.body);
      if (!result.body.endsWith("\n")) process.stdout.write("\n");
    } else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (command === "stage") {
    const taskId = positional[0];
    if (!taskId) throw new WfaError("ARGUMENT_ERROR", "Usage: wfa stage <task-id> --provider <provider>");
    const result = await stageTaskFiles(taskId, { provider: options.provider, home, store });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (command === "apply") {
    const taskId = positional[0];
    if (!taskId) throw new WfaError("ARGUMENT_ERROR", "Usage: wfa apply <task-id> --provider <provider> [--confirm]");
    if (!options.confirm) {
      const staged = await stageTaskFiles(taskId, { provider: options.provider, home, store });
      const preview = await applyStagedFiles(taskId, { provider: options.provider, home, store });
      process.stdout.write(`${JSON.stringify({ ...preview, staged }, null, 2)}\n`);
      process.stdout.write("Preview only. Inspect the staged files, then run the same command with --confirm to apply.\n");
      return;
    }
    const result = await applyStagedFiles(taskId, { provider: options.provider, confirm: true, home, store });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (command === "resolve") {
    const taskId = positional[0];
    if (!taskId || !options.provider) throw new WfaError("ARGUMENT_ERROR", "Usage: wfa resolve <task-id> --provider <provider> --confirm");
    await refreshTask(taskId, { home, store });
    const provider = normalizeProviders([options.provider])[0];
    const result = await abandonProvider(taskId, provider, { confirm: Boolean(options.confirm), home, store });
    process.stdout.write(`Provider ${options.provider} abandoned. Task state: ${result.state}\n`);
    return;
  }
  if (!["ask", "compare", "code"].includes(command)) {
    throw new WfaError("UNKNOWN_COMMAND", `Unknown command "${command}". Run wfa --help.`);
  }

  if (options["continue-session"] && (options["new-session"] || options.fresh)) {
    throw new WfaError("ARGUMENT_ERROR", "--continue-session conflicts with --fresh/--new-session.");
  }
  if (options["repo-url"] && options["no-repo"]) throw new WfaError("ARGUMENT_ERROR", "--repo-url conflicts with --no-repo.");
  const repository = await resolveRepository({
    cwd: process.cwd(), repoUrl: options["repo-url"], noRepo: Boolean(options["no-repo"]),
  });
  let prompt = command === "code" && options.requirement
    ? (options["prompt-file"] ? await readPrompt({ "prompt-file": options["prompt-file"] }) : "")
    : await readPrompt(options, positional);
  const rawFiles = [...(options.file ?? []), ...(options.dir ?? [])];
  const rawImages = options.image ?? [];
  const expanded = rawFiles.length || rawImages.length
    ? await expandAttachmentInputs({ files: rawFiles, images: rawImages, excludes: options.exclude ?? [], cwd: process.cwd() })
    : { files: [], images: [] };
  const files = expanded.files;
  const images = expanded.images;
  const bundleRepoMode = resolveBundleRepoMode(options["bundle-repo"]);
  let mode = "full-file";
  if (command === "code") {
    const requirement = options.requirement || prompt;
    if (!requirement) throw new WfaError("ARGUMENT_ERROR", "wfa code requires --requirement or --prompt.");
    if (!files.length && !repository.available && !bundleRepoMode) {
      throw new WfaError("ARGUMENT_ERROR", "wfa code requires --file/--dir or a Git repository with a remote (--repo-url also works).");
    }
    mode = String(options.mode ?? "full-file").toLowerCase();
    if (!["full-file", "spec"].includes(mode)) {
      throw new WfaError("ARGUMENT_ERROR", `Invalid --mode "${mode}". Use "full-file" or "spec".`);
    }
    prompt = buildCodePrompt({
      requirement,
      filePaths: bundleRepoMode === "zip"
        ? ["Source: extract the attached repository archive and read the files you need from it"]
        : bundleRepoMode
          ? ["Source: use the inlined REPOSITORY SOURCE BUNDLE below, not a remote reference"]
          : files.length ? [...files, ...images].map((file) => {
            const relative = path.relative(process.cwd(), path.resolve(file));
            return (relative || path.basename(file)).split(path.sep).join("/");
          }) : (repository.available ? ["Source: read the REPOSITORY reference below directly"] : []),
      context: [options.context, ...(options.requirement && prompt ? [prompt] : [])].filter(Boolean).join("\n\n"),
      mode,
    });
  }
  if (!prompt) throw new WfaError("EMPTY_PROMPT", "Provide --prompt, --prompt-file, or pipe prompt text through stdin.");
  if (options.stage && (command !== "code" || mode !== "full-file")) {
    throw new WfaError("STAGE_REQUIRES_FULL_FILE", "--stage requires wfa code --mode full-file; spec and ordinary ask/compare results cannot be staged.");
  }
  let followupDefaultProviders = null;
  if (options.followup && !options.providers && !options.provider) {
    const snap = await store.snapshot();
    const parent = snap.tasks.tasks[options.followup];
    if (parent?.providers?.length === 1) followupDefaultProviders = parent.providers;
    if (parent?.providers?.length > 1) {
      throw new WfaError("FOLLOWUP_PROVIDER_REQUIRED", `Parent task ${options.followup} has multiple providers. Specify exactly one --provider to continue a verified conversation.`);
    }
  }
  let providers;
  if (command === "compare") {
    providers = normalizeProviders(options.providers ? [options.providers] : (options.provider ? [options.provider] : []), config.defaultCompareProviders);
  } else if (options.providers) providers = normalizeProviders([options.providers], config.defaultCompareProviders);
  else providers = normalizeProviders([options.provider], followupDefaultProviders ?? config.defaultProviders);
  if (providers.length > 1) prompt = buildComparePrompt(prompt, command === "code" ? mode : "full-file");
  if (options["new-session"] || options.fresh) {
    process.stderr.write("Note: --new-session is already the default. ask-bridge can still reuse an open tab; inspect any threadMismatch warning.\n");
  }
  for (const warning of repository.warnings ?? []) process.stderr.write(`Repository warning: ${warning}\n`);
  // The repository URL and commit leave the machine and the provider may read
  // that remote instead of the working tree, so say so before it happens rather
  // than after an answer that describes code the user has not written yet.
  if (repository.available && !bundleRepoMode && command !== "compare") {
    const where = [repository.url, repository.commit].filter(Boolean).join("@");
    process.stderr.write(`Note: sending repository reference ${where || repository.reason}; the provider may read that remote instead of your working tree. Use --no-repo to send the prompt only, or --bundle-repo=zip to send the actual sources.\n`);
  }
  const modelByProvider = parseMap(options["model-map"], "model-map");
  const geminiMode = options["gemini-mode"] === undefined ? undefined : validateGeminiMode(options["gemini-mode"]);
  const result = await executeTask({
    kind: command, prompt, providers, provider: options.provider,
    workspace: defaultWorkspace(options.workspace), files, images, workspaceRoot: process.cwd(),
    repository, repoUrl: options["repo-url"], noRepo: Boolean(options["no-repo"]),
    bundleRepo: Boolean(bundleRepoMode), bundleRepoMode, repoExcludes: options.exclude ?? [],
    bundleLines: command === "code" ? options["no-bundle-lines"] !== true : Boolean(options["bundle-lines"]),
    dryRun: Boolean(options["dry-run"]), allowSensitive: Boolean(options["allow-sensitive"]),
    allowOversize: Boolean(options["allow-oversize"]),
    allowGeminiAttachments: Boolean(options["allow-gemini-attachments"]),
    geminiMode,
    briefFile: options["brief-file"], noBrief: Boolean(options["no-brief"]),
    followupTaskId: options.followup, continueSession: Boolean(options["continue-session"]),
    stallTimeoutSeconds: options["stall-timeout"] === undefined ? DEFAULT_STALL_TIMEOUT_SECONDS : Number(options["stall-timeout"]),
    detach: Boolean(options.detach), mode,
    timeoutSeconds: options.timeout ? Number(options.timeout) : config.defaultTimeoutSeconds,
    concurrency: options.concurrency ? Number(options.concurrency) : undefined,
    model: options.model, modelByProvider, requestId: options["request-id"],
    // New session is the documented default, so the flag the task records is
    // "fresh unless the caller asked to continue"; executeTask itself keeps a
    // direct call's sessions when no flag is given.
    fresh: !options.followup && !options["continue-session"],
    downloadImages: options["download-images"] === undefined ? undefined : Boolean(options["download-images"]),
    onProgressLine: (stream, line) => { process.stderr.write(`[ask-bridge ${stream}] ${line}\n`); },
    onTaskCreated: (task) => {
      process.stderr.write(`Started task ${task.taskId} (request ${task.requestId}); ${options.detach ? "detached worker" : "waiting inside one local CLI process"}.\n`);
    },
  }, { home, store, config });
  if (result.dryRun) {
    process.stdout.write(`${JSON.stringify(result.preview, null, 2)}\n`);
    return result.preview.blocked ? 2 : 0;
  }
  if (options.stage && !result.detached && result.task.state === "completed") {
    for (const p of Object.keys(result.task.children ?? {})) {
      if (result.task.children[p]?.state === "completed" && result.task.children[p].resultPath) {
        await stageTaskFiles(result.task.taskId, { provider: p, home, store });
      }
    }
  }
  printTask(result.task, Boolean(options.json), Boolean(result.replayed));
  if (result.detached) return 0;
  return result.task.state === "completed" ? 0 : 1;
}
