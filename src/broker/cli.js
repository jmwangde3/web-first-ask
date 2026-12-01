import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { openSync, closeSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { getHomeDir } from "../paths.js";
import { WfaError } from "../errors.js";
import { startBroker } from "./server.js";
import { createCdpRunner } from "./runner.js";
import {
  discoverBroker,
  ensureBroker,
  createTurn,
  diagnoseBrokerUnreachable,
  getStatus,
  acknowledgeProviderRestriction,
  quarantineGemini,
  releaseGeminiQuarantine,
  request,
  waitForTurn as clientWaitForTurn,
} from "./client.js";
import { TURN_STATES } from "./turns.js";
import { clearBrokerRecord, readBrokerRecord } from "./lifecycle.js";
import { readProviderStop } from "./provider-stop-store.js";
import { readGeminiQuarantine, writeGeminiQuarantine, clearGeminiQuarantine, makeGeminiQuarantine } from "./gemini-quarantine-store.js";
import * as defaultJournal from "./journal.js";
import { loadConfig } from "../config.js";
import { normalizeGeminiMode, buildCodeTaskInstructions as defaultBuildCodeTaskInstructions, prepareCodeTask as defaultPrepareCodeTask, codeTaskVerification as defaultCodeTaskVerification, resolveCodeTaskFormat, buildCodeTaskReminder } from "../engines/cdp-engine.js";
import { deleteOneOffConversation as defaultDeleteOneOffConversation } from "../engines/cdp-cleanup.js";
import { expandAttachmentInputs } from "../attachments.js";

const VALUE_FLAGS = new Set(["mode", "state", "timeout", "provider", "prompt", "prompt-file", "request-id", "conversation-id", "gemini-mode", "code-task-format", "download-dir", "file"]);

// Side finding (2026-11-26 branch acceptance): `wfa broker status --json
// | head -4` crashed with EPIPE because stdout.write to a closed pipe has
// no error handler. A stream guarded once never gets a second listener.
const pipeGuardedStreams = new WeakSet();

// Install a closed-pipe guard on the CLI output streams. A consumer that
// closes early (e.g. `| head`) is not a failure: exit 0 instead of
// crashing with an uncaught EPIPE. Any other stream error keeps the old
// behaviour (it surfaces as an uncaught exception). `exit` is injectable
// so tests can observe the decision without killing the test process.
export function installPipeGuard({ stdout = process.stdout, stderr = process.stderr, exit = (code) => process.exit(code) } = {}) {
  for (const stream of [stdout, stderr]) {
    if (!stream || typeof stream.on !== "function" || pipeGuardedStreams.has(stream)) continue;
    pipeGuardedStreams.add(stream);
    stream.on("error", (err) => {
      if (err?.code === "EPIPE") {
        exit(0);
        return;
      }
      throw err;
    });
  }
}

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
    // --file is repeatable, like `wfa cdp ask --file`: accumulate, don't overwrite.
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

function printBrokerHelp(stdout = process.stdout) {
  stdout.write(`web-first-ask (wfa) — Broker Engine

Commands:
  wfa broker start [--mode background|visible|headless] [--detach] [--json]
  wfa broker status [--json]
  wfa broker turns [--state <state>] [--json]
  wfa broker clear-orphan <turnId> [--json]
  wfa broker acknowledge-restriction [--json]
  wfa broker release-gemini-quarantine [--json]
  wfa broker stop [--json]
  wfa broker wait <id> [--timeout <s>] [--json]
  wfa broker ask --provider <chatgpt|gemini|claude> (--prompt <text> | --prompt-file <path> | stdin)
                 [--conversation-id <id>] [--mode <background|visible|headless>] [--request-id <id>] [--wait] [--timeout <s>] [--json]
                 [--gemini-mode <chat|task>] [--download-dir <dir>] [--file <path> ...] [--no-cleanup] [--code-task]

Options:
  --mode <mode>           Runner browser mode: background (default), visible, or headless
  --gemini-mode <mode>    Gemini page mode: task (default) or chat; task only applies to --provider gemini
  --download-dir <dir>    Directory for provider-produced downloads, captured after a completed turn
  --file <path>           File to attach to the turn (repeatable; same expansion as wfa cdp ask --file: relative paths resolve against the cwd, directories and globs expand; the broker turn carries at most 20 files, all absolute)
  --detach                Run broker in the background
  --json                  Output machine-readable JSON
  --state <state>         Filter turns by state
  --timeout <s>           Timeout in seconds (default: 600 for wait/ask)

Safety:
  Any provider risk-control / account restriction halts all queued and running provider work.
  Inspect the provider page and stopped turns before explicitly running:
    wfa broker acknowledge-restriction
  Gemini account-level restrictions also quarantine Gemini separately. The global acknowledgement does not release it.
  Seed a local Gemini-only quarantine for an already-known account restriction (no Gemini request is sent):
    wfa broker quarantine-gemini
  Release Gemini only after explicit user approval:
    wfa broker release-gemini-quarantine
  --provider <provider>   Provider: chatgpt, gemini, or claude
  --prompt <text>         Prompt text to submit
  --prompt-file <path>    Path to prompt file
  --request-id <id>       Optional idempotency key (auto-generated UUID if omitted)
  --conversation-id <id>  Optional named conversation key; serializes same-provider turns and retains the conversation.
                          For every code-changing turn, also pass --code-task on that invocation; it is not inherited.
  --wait                  Wait for turn completion
  --no-cleanup            Keep an unnamed one-off conversation instead of
                          auto-deleting it after a completed --wait turn.
                          Named --conversation-id sessions are always retained;
                          without --wait there is no completed result to clean up.
  --code-task             Item 9 (§二.4): package the working tree as a
                          repository archive, attach it, and instruct the
                          provider to verify per its sandbox ability
                          (item 11). Round 17: a single concatenated text
                          file by default for ChatGPT (the web uploader
                          rejects .bundle and .zip at attach,
                          live-verified 2026-11-28), a real git bundle
                          for Gemini Task, tracked-sources zip for
                          Gemini Chat and Claude; see --code-task-format.
                          Requires a Git working tree. Per invocation: repeat it for every code-changing follow-up,
                          including the same --conversation-id after local HEAD changes. Without it, no repository
                          snapshot is packaged or uploaded automatically.
  --code-task-format <bundle|zip|text>
                          Round 17: which package --code-task ships.
                          Default text for ChatGPT, bundle for Gemini
                          Task, zip for Gemini Chat and Claude; an
                          explicit value wins. If bundle/text creation
                          fails (no git, no commits, oversize) the zip
                          is used instead and the fallback is reported,
                          never silent.
  --help, -h              Show this help message
`);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export async function spawnDetachedBroker({ home, mode = "background", deps = {}, stdout } = {}) {
  const effectiveHome = home || deps.home || getHomeDir();

  const readRecordFn = deps.readBrokerRecord || readBrokerRecord;
  const clearRecordFn = deps.clearBrokerRecord || clearBrokerRecord;
  const checkPidAlive = deps.isPidAlive || pidAlive;
  const staleRecord = await readRecordFn(effectiveHome).catch(() => null);

  if (staleRecord && !checkPidAlive(staleRecord.pid)) {
    await clearRecordFn(effectiveHome, staleRecord.instanceId);
  }

  const logsDir = path.join(effectiveHome, "logs");
  await (deps.mkdir || mkdir)(logsDir, { recursive: true });
  const iso = new Date().toISOString().replace(/[:.]/g, "-");
  const logPath = path.join(logsDir, `broker-${iso}.log`);
  const openSyncFn = deps.openSync || openSync;
  const closeSyncFn = deps.closeSync || closeSync;
  const fd = openSyncFn(logPath, "a");

  const spawnFn = deps.spawn || spawn;
  const binPath = deps.binPath || process.argv[1] || path.resolve("bin/wfa.js");
  let child;
  try {
    child = spawnFn(process.execPath, [binPath, "broker", "start", "--mode", mode], {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", fd, fd],
      env: {
        ...process.env,
        ...(deps.env || {}),
        WFA_HOME: effectiveHome,
      },
    });
    if (child && typeof child.unref === "function") {
      child.unref();
    }
    return child;
  } finally {
    try {
      closeSyncFn(fd);
    } catch {}
  }
}

async function handleStart(argv, deps) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const home = deps.home || getHomeDir();
  const { options } = parseArgs(argv);

  if (options.help) {
    printBrokerHelp(stdout);
    return { code: 0 };
  }

  let runnerMode = "background";
  if (options.mode) {
    runnerMode = String(options.mode).toLowerCase();
    if (!["background", "visible", "headless"].includes(runnerMode)) {
      stderr.write(`wfa: INVALID_ARGUMENT: Invalid mode: ${options.mode}\n`);
      return { code: 1 };
    }
  }

  const discover = deps.discoverBroker || discoverBroker;

  if (options.detach) {
    const existing = await discover(home);
    if (existing) {
      if (options.json) {
        stdout.write(`${JSON.stringify(existing, null, 2)}\n`);
      } else {
        stdout.write(`broker already running on 127.0.0.1:${existing.port} (pid ${existing.pid})\n`);
      }
      return { code: 0 };
    }

    await spawnDetachedBroker({ home, mode: runnerMode, deps, stdout });

    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      await (deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms))))(200);
      const record = await discover(home);
      if (record) {
        if (options.json) {
          stdout.write(`${JSON.stringify(record, null, 2)}\n`);
        } else {
          stdout.write(`broker listening on 127.0.0.1:${record.port} (pid ${record.pid})\n`);
        }
        return { code: 0 };
      }
    }

    stderr.write("wfa: BROKER_TIMEOUT: Broker failed to start within 20s\n");
    return { code: 1 };
  }

  const makeRunner = deps.createCdpRunner || createCdpRunner;
  // F6 (coordinator wiring): load the user config once so the runner
  // (and runCdpTurn via deps.config) sees pace/cooldown/stagger ranges.
  // A config load failure must not stop the broker: defaults apply.
  let brokerConfig = deps.config ?? null;
  if (!brokerConfig) {
    try {
      brokerConfig = await (deps.loadConfig || loadConfig)(home);
    } catch {
      brokerConfig = null;
    }
  }
  const runner = makeRunner({
    home, mode: runnerMode,
    deps: brokerConfig ? { ...deps, config: brokerConfig } : deps,
  });

  const startFn = deps.startBroker || startBroker;
  let serverInstance;
  try {
    serverInstance = await startFn({
      home,
      mode: "tray",
      runner,
      log: deps.log || (() => {}),
    });
  } catch (err) {
    stderr.write(`wfa: ${err?.code || "BROKER_START_FAILED"}: ${err?.message || String(err)}\n`);
    return { code: 1 };
  }

  if (options.json) {
    stdout.write(`${JSON.stringify({
      instanceId: serverInstance.instanceId,
      port: serverInstance.port,
      token: serverInstance.token,
      url: serverInstance.url,
      pid: process.pid,
    }, null, 2)}\n`);
  } else {
    stdout.write(`broker listening on 127.0.0.1:${serverInstance.port} (pid ${process.pid})\n`);
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      resolve({ code: 0 });
    };

    const onSignal = async () => {
      try {
        await serverInstance.close();
      } catch {}
      finish();
    };

    if (serverInstance?.closed && typeof serverInstance.closed.then === "function") {
      serverInstance.closed.then(finish, finish);
    }

    if (deps.onServerReady) {
      deps.onServerReady(serverInstance, onSignal);
    }

    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  });
}

async function handleStatus(argv, deps) {
  const stdout = deps.stdout || process.stdout;
  const home = deps.home || getHomeDir();
  const { options } = parseArgs(argv);

  if (options.help) {
    printBrokerHelp(stdout);
    return { code: 0 };
  }

  const discover = deps.discoverBroker || discoverBroker;
  const record = await discover(home);

  if (!record) {
    let providerStop = await readProviderStop(home).catch((error) => ({
      provider: "unknown", reason: "provider_stop_state_unreadable",
      detectedAt: null, message: String(error?.code ?? error?.message ?? "read_failed"),
    }));
    const geminiQuarantine = await readGeminiQuarantine(home).catch((error) => ({
      provider: "gemini", reason: "gemini_quarantine_state_unreadable",
      detectedAt: null, message: String(error?.code ?? error?.message ?? "read_failed"),
    }));
    if (!providerStop && geminiQuarantine?.globalStopPending === true) {
      providerStop = {
        provider: "gemini",
        triggerTurnId: geminiQuarantine.triggerTurnId,
        reason: geminiQuarantine.reason,
        category: geminiQuarantine.category,
        signal: "gemini_quarantine_recovered_global_stop",
        detectedAt: geminiQuarantine.detectedAt,
      };
    }
    if (options.json) {
      stdout.write(`${JSON.stringify({ running: false, providerStop, geminiQuarantine }, null, 2)}\n`);
    } else {
      stdout.write("broker: not running\n");
      if (providerStop) {
        stderr.write(`[WFA SAFETY STOP] provider=${providerStop.provider} reason=${providerStop.reason} detectedAt=${providerStop.detectedAt || "unknown"}\n`);
        stderr.write("The stop latch is persisted. Start/acknowledge only after inspecting the provider: wfa broker acknowledge-restriction\n");
        if (providerStop.persistenceError) stderr.write(`[WFA SAFETY STOP] WARNING: stop state could not be read (${providerStop.message}).\n`);
      }
      if (geminiQuarantine) {
        stderr.write(`[WFA GEMINI QUARANTINE] reason=${geminiQuarantine.reason} detectedAt=${geminiQuarantine.detectedAt || "unknown"}\n`);
        stderr.write("Gemini remains blocked, including after global stop acknowledgement. Do not probe it; release only after explicit approval: wfa broker release-gemini-quarantine\n");
      }
    }
    return { code: 0, providerStop, geminiQuarantine };
  }

  const getStatusFn = deps.getStatus || getStatus;
  try {
    const res = await getStatusFn(record);
    const body = res?.json || {};
    const effectivePort = body.port ?? record.port ?? "";
    if (options.json) {
      stdout.write(`${JSON.stringify({ ...body, ...(body.port !== undefined ? {} : { port: record.port }) }, null, 2)}\n`);
    } else {
      stdout.write(`instanceId: ${body.instanceId ?? ""}\npid: ${body.pid ?? ""}\nport: ${effectivePort}\nmode: ${body.mode ?? ""}\nstartedAt: ${body.startedAt ?? ""}\n`);
      if (body.chrome) {
        stdout.write(`chrome: pid=${body.chrome.pid ?? ""} port=${body.chrome.port ?? ""}\n`);
      }
      if (body.providers) {
        stdout.write(`running: chatgpt=${body.providers.chatgpt ?? 0} gemini=${body.providers.gemini ?? 0} claude=${body.providers.claude ?? 0}\n`);
      }
      const activeProviderStop = body.providerStop || body.providerStopPending;
      if (activeProviderStop) {
        stderr.write(`[WFA SAFETY STOP] provider=${activeProviderStop.provider} reason=${activeProviderStop.reason} detectedAt=${activeProviderStop.detectedAt}\n`);
        stderr.write("All provider work is paused. Inspect the provider page and turns; acknowledge explicitly only when safe to resume: wfa broker acknowledge-restriction\n");
        if (activeProviderStop.persistenceError) stderr.write(`[WFA SAFETY STOP] WARNING: stop persistence failed (${activeProviderStop.persistenceError}); keep this broker running until the state is repaired.\n`);
        if (body.providerStopPending) stderr.write("[WFA SAFETY STOP] The durable stop record is still being committed; new work is already blocked.\n");
      }
      if (body.geminiQuarantine) {
        stderr.write(`[WFA GEMINI QUARANTINE] reason=${body.geminiQuarantine.reason} detectedAt=${body.geminiQuarantine.detectedAt || "unknown"}\n`);
        stderr.write("Gemini is blocked independently of the global stop. Release only after explicit approval: wfa broker release-gemini-quarantine\n");
        if (body.geminiQuarantine.persistenceError) stderr.write(`[WFA GEMINI QUARANTINE] WARNING: quarantine persistence failed (${body.geminiQuarantine.persistenceError}).\n`);
      }
    }
    return { code: 0 };
  } catch {
    if (options.json) {
      stdout.write(`${JSON.stringify({ running: false }, null, 2)}\n`);
    } else {
      stdout.write("broker: not running\n");
    }
    return { code: 0 };
  }
}

async function handleTurns(argv, deps) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const home = deps.home || getHomeDir();
  const { options } = parseArgs(argv);

  if (options.help) {
    printBrokerHelp(stdout);
    return { code: 0 };
  }

  if (options.state && !TURN_STATES.includes(options.state)) {
    stderr.write(`wfa: INVALID_ARGUMENT: Invalid turn state: ${options.state}\n`);
    return { code: 1 };
  }

  const discover = deps.discoverBroker || discoverBroker;
  const record = await discover(home);
  if (!record) {
    stderr.write("wfa: BROKER_NOT_RUNNING: Broker is not running\n");
    return { code: 1 };
  }

  const reqFn = deps.request || request;
  const route = options.state ? `/turns?state=${encodeURIComponent(options.state)}` : "/turns";
  try {
    const res = await reqFn(record, "GET", route);
    const turns = res?.json || [];
    const journal = deps.journal || defaultJournal;
    const orphans = await journal.listOrphans(home).catch(() => []);

    if (options.json) {
      stdout.write(`${JSON.stringify({ turns, orphans }, null, 2)}\n`);
    } else {
      for (const turn of turns) {
        const elapsed = turn.startedAt
          ? `${Math.round((Date.now() - new Date(turn.startedAt).getTime()) / 1000)}s`
          : "-";
        stdout.write(`${turn.id}  ${turn.state}  ${turn.provider}  ${elapsed}  ${turn.reason || "-"}\n`);
      }
      stdout.write(`orphaned turns: ${orphans.length}\n`);
      for (const orphan of orphans) {
        stdout.write(`  ${orphan.turnId}  ${orphan.submittedAt}  ${orphan.provider}\n`);
      }
    }
    return { code: 0, turns, orphans };
  } catch (err) {
    stderr.write(`wfa: BROKER_UNREACHABLE: ${err?.message || String(err)}\n`);
    return { code: 1 };
  }
}

async function handleAcknowledgeRestriction(argv, deps) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const home = deps.home || getHomeDir();
  const { options } = parseArgs(argv);
  if (options.help) {
    stdout.write("Usage: wfa broker acknowledge-restriction [--json]\n\nExplicitly clear the persisted provider-restriction stop after you have inspected and resolved the provider issue.\n");
    return { code: 0 };
  }
  const ensureFn = deps.ensureBroker || ensureBroker;
  let record;
  try {
    record = await ensureFn({
      home,
      spawnBroker: () => spawnDetachedBroker({ home, mode: "background", deps, stdout }),
    });
  } catch (error) {
    stderr.write(`wfa: ${error?.code || "BROKER_UNREACHABLE"}: ${error?.message || String(error)}\n`);
    return { code: 1 };
  }
  const acknowledgeFn = deps.acknowledgeProviderRestriction || acknowledgeProviderRestriction;
  try {
    const response = await acknowledgeFn(record);
    if (response?.status >= 400) {
      const message = response?.json?.code || "PROVIDER_STOP_ACKNOWLEDGE_FAILED";
      stderr.write(`wfa: ${message}\n`);
      return { code: 1, error: response.json };
    }
    if (options.json) {
      stdout.write(`${JSON.stringify(response?.json || { cleared: false }, null, 2)}\n`);
    } else if (response?.json?.cleared) {
      stdout.write("Provider restriction stop acknowledged. Previously halted turns will not be restarted.\n");
      if (response?.json?.geminiQuarantine) {
        stdout.write("Gemini remains separately quarantined. Other providers may run; Gemini remains blocked until the explicit release command.\n");
      } else {
        stdout.write("New WFA tasks may be submitted.\n");
      }
    } else {
      stdout.write("No active provider restriction stop.\n");
    }
    return { code: 0, result: response?.json };
  } catch (error) {
    stderr.write(`wfa: BROKER_UNREACHABLE: ${error?.message || String(error)}\n`);
    return { code: 1, error };
  }
}

async function findExistingBrokerWithoutStarting(home, deps = {}) {
  const discover = deps.discoverBroker || discoverBroker;
  const record = await discover(home);
  if (record) return record;
  // A live but temporarily unreachable broker may still hold in-memory
  // quarantine state. Never bypass it by writing only the disk copy.
  const stored = await (deps.readBrokerRecord || readBrokerRecord)(home).catch((error) => {
    throw new WfaError("BROKER_STATUS_UNAVAILABLE", `Cannot inspect the existing broker record: ${error?.code || error?.message || "unknown error"}`);
  });
  if (stored && (deps.isPidAlive || pidAlive)(stored.pid)) {
    throw new WfaError("BROKER_STATUS_UNAVAILABLE", "A broker process is running but its status endpoint is unavailable; refusing a local-only state change.");
  }
  return null;
}

async function handleQuarantineGemini(argv, deps) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const home = deps.home || getHomeDir();
  const { options, positional } = parseArgs(argv);
  if (options.help) {
    stdout.write("Usage: wfa broker quarantine-gemini [--json]\n\nPersist a Gemini-only account-restriction quarantine for an already-known incident. This command never starts a broker or Chrome and never opens Gemini or sends a provider request. It does not clear or acknowledge the global provider stop.\n");
    return { code: 0 };
  }
  if (positional.length) {
    stderr.write("wfa: INVALID_ARGUMENT: quarantine-gemini does not accept positional arguments\n");
    return { code: 2 };
  }
  try {
    const record = await findExistingBrokerWithoutStarting(home, deps);
    let response;
    if (record) {
      const quarantineFn = deps.quarantineGemini || quarantineGemini;
      response = await quarantineFn(record);
      if (response?.status >= 400) {
        const message = response?.json?.code || "GEMINI_QUARANTINE_CREATE_FAILED";
        stderr.write(`wfa: ${message}\n`);
        return { code: 1, error: response.json };
      }
      response = response?.json || { created: false };
    } else {
      const existing = await readGeminiQuarantine(home);
      if (existing) {
        response = { created: false, geminiQuarantine: existing };
      } else {
        const quarantine = makeGeminiQuarantine({
          triggerTurnId: "manual-user-quarantine",
          reason: "account_restricted",
          category: "account_restriction",
          signal: "user_declared_quarantine",
          detectedAt: new Date().toISOString(),
          globalStopPending: false,
        });
        response = { created: true, geminiQuarantine: await writeGeminiQuarantine(home, quarantine) };
      }
    }
    if (options.json) {
      stdout.write(`${JSON.stringify(response, null, 2)}\n`);
    } else if (response.created) {
      stdout.write("Gemini quarantine persisted locally. No broker or Chrome was started; no Gemini page was opened and no Gemini request was sent. The global provider-stop latch was not changed.\n");
    } else {
      stdout.write("Gemini is already quarantined. No broker or Chrome was started and no provider request was sent.\n");
    }
    return { code: 0, result: response };
  } catch (error) {
    stderr.write(`wfa: ${error?.code || "GEMINI_QUARANTINE_CREATE_FAILED"}: ${error?.message || String(error)}\n`);
    return { code: 1, error };
  }
}

async function handleReleaseGeminiQuarantine(argv, deps) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const home = deps.home || getHomeDir();
  const { options, positional } = parseArgs(argv);
  if (options.help) {
    stdout.write("Usage: wfa broker release-gemini-quarantine [--json]\n\nExplicitly release the Gemini-only quarantine after the user has independently reviewed and resolved the Gemini account restriction. The global provider stop must be acknowledged separately first. This command never starts a broker or Chrome.\n");
    return { code: 0 };
  }
  if (positional.length) {
    stderr.write("wfa: INVALID_ARGUMENT: release-gemini-quarantine does not accept positional arguments\n");
    return { code: 2 };
  }
  try {
    const record = await findExistingBrokerWithoutStarting(home, deps);
    let response;
    if (record) {
      const releaseFn = deps.releaseGeminiQuarantine || releaseGeminiQuarantine;
      const result = await releaseFn(record);
      if (result?.status >= 400) {
        const message = result?.json?.code || "GEMINI_QUARANTINE_RELEASE_FAILED";
        stderr.write(`wfa: ${message}\n`);
        return { code: 1, error: result.json };
      }
      response = result?.json || { cleared: false };
    } else {
      const globalStop = await readProviderStop(home);
      if (globalStop) {
        throw new WfaError("PROVIDER_RESTRICTION_HALT_ACTIVE", "A global provider stop is still active. Acknowledge it separately before releasing the Gemini quarantine.");
      }
      const previous = await readGeminiQuarantine(home);
      if (!previous) response = { cleared: false, geminiQuarantine: null };
      else {
        await clearGeminiQuarantine(home);
        response = { cleared: true, previous };
      }
    }
    if (options.json) {
      stdout.write(`${JSON.stringify(response, null, 2)}\n`);
    } else if (response.cleared) {
      stdout.write("Gemini quarantine explicitly released. No broker or Chrome was started; the user must decide whether the account is ready.\n");
    } else {
      stdout.write("Gemini is not quarantined. No broker or Chrome was started.\n");
    }
    return { code: 0, result: response };
  } catch (error) {
    stderr.write(`wfa: ${error?.code || "GEMINI_QUARANTINE_RELEASE_FAILED"}: ${error?.message || String(error)}\n`);
    return { code: 1, error };
  }
}

async function handleStop(argv, deps) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const home = deps.home || getHomeDir();
  const { options } = parseArgs(argv);

  if (options.help) {
    printBrokerHelp(stdout);
    return { code: 0 };
  }

  const discover = deps.discoverBroker || discoverBroker;
  const record = await discover(home);
  if (!record) {
    stderr.write("wfa: BROKER_UNREACHABLE: Broker is not running\n");
    return { code: 1 };
  }

  const reqFn = deps.request || request;
  try {
    await reqFn(record, "POST", "/shutdown");
    if (options.json) {
      stdout.write(`${JSON.stringify({ stopping: true }, null, 2)}\n`);
    } else {
      stdout.write("broker stopping\n");
    }
    return { code: 0 };
  } catch (err) {
    stderr.write(`wfa: BROKER_UNREACHABLE: ${err?.message || String(err)}\n`);
    return { code: 1 };
  }
}

function readStdinFromStream(stream = process.stdin, firstByteTimeoutMs = 400) {
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (typeof stream.pause === "function") {
        try { stream.pause(); } catch {}
      }
      resolve(Buffer.concat(chunks).toString("utf8").trim());
    };
    const timer = setTimeout(() => { if (!chunks.length) finish(); }, firstByteTimeoutMs);
    stream.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    stream.on("end", finish);
    stream.on("error", finish);
    if (typeof stream.resume === "function") {
      try { stream.resume(); } catch {}
    }
  });
}

async function resolvePrompt(options, positional = [], deps = {}) {
  if (options.prompt && options["prompt-file"]) {
    throw new WfaError("INVALID_ARGUMENT", "Use only one of --prompt and --prompt-file.");
  }
  if (options["prompt-file"]) {
    const readFileFn = deps.readFile || readFile;
    const content = await readFileFn(path.resolve(options["prompt-file"]), "utf8");
    return content.trim();
  }
  if (options.prompt) {
    return String(options.prompt).trim();
  }
  if (positional.length) {
    return positional.join(" ").trim();
  }
  if (deps.readStdin) {
    return (await deps.readStdin()).trim();
  }
  const stdinStream = deps.stdin || process.stdin;
  if (!stdinStream.isTTY) {
    return await readStdinFromStream(stdinStream, 400);
  }
  return "";
}

// Round 36, item 4a — --json output must be exactly one JSON document
// on stdout (same rule as src/engines/cdp-cli.js writeJson, round 16):
// build the complete string first, write it in one call, and wait for
// the flush before returning, so a later stderr line cannot land in the
// middle of it in a merged capture. Injected test streams append
// synchronously, so they resolve immediately; only the real
// process.stdout awaits the write callback.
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

async function waitForTurn({
  record,
  turnId,
  home,
  timeoutSec = 600,
  json = false,
  stdout = process.stdout,
  stderr = process.stderr,
  deps = {},
  // Round 17, item 4: extra fields merged into the printed JSON (the
  // caller-owned result detail the raw turn record does not carry — e.g.
  // the --code-task package info). handleWait passes none, so its output
  // is unchanged; handleBrokerAsk passes { codeTask } so an attach
  // failure (or any terminal state) still reports the degrade in the
  // JSON the user actually sees, instead of only in the returned object
  // and stderr.
  extra = null,
  // Round 36, item 4a: print the result document here (default, the
  // handleWait shape). handleBrokerAsk --wait --json passes false: it
  // prints ONE final document itself after the auto-cleanup, so the
  // turn JSON plus the cleanup outcome land in a single document and
  // no stderr line can follow the JSON in a merged capture.
  print = true,
}) {
  const waitFn = deps.waitForTurn || clientWaitForTurn;
  let turn;
  try {
    turn = await waitFn({
      record,
      turnId,
      home,
      timeoutMs: timeoutSec * 1000,
      deps,
    });
  } catch (err) {
    if (err?.code === "TIMEOUT") {
      // Round 36, item 4a: in --json mode the timeout is a JSON
      // document, not a bare stderr line — a merged capture with only
      // the line in it is not valid JSON. With print:false the caller
      // prints the final document (handleBrokerAsk --wait --json).
      if (json) {
        if (print) await writeJson(stdout, { error: "TIMEOUT", turnId, timeoutSec });
        return { code: 1, turnId, timedOut: true };
      }
      stderr.write(`wfa: TIMEOUT: Turn ${turnId} did not finish within ${timeoutSec}s\n`);
      return { code: 1 };
    }
    throw err;
  }

  const state = turn.state;
  if (state === "completed") {
    if (json) {
      if (print) await writeJson(stdout, { ...turn, ...(extra ?? {}) });
    } else {
      const text = turn.text || "";
      stdout.write(`${text}${text.endsWith("\n") ? "" : "\n"}`);
    }
    return { code: 0, turn };
  }

  if (json) {
    if (print) await writeJson(stdout, { ...turn, ...(extra ?? {}) });
  } else {
    const warning = turn.sendCommittedAt ? " (prompt was already sent; do not resend)" : "";
    stderr.write(`[broker] turn ${turnId} ended with state=${state} reason=${turn.reason || ""}${warning}\n`);
    if (turn.evidence?.providerStop) {
      const stop = turn.evidence.providerStop;
      stderr.write(`[WFA SAFETY STOP] provider=${stop.provider} reason=${stop.reason} detectedAt=${stop.detectedAt}\n`);
      stderr.write("All provider work was halted. Inspect the provider page and existing turns. Do not retry or resume until you explicitly acknowledge: wfa broker acknowledge-restriction\n");
    }
  }
  return { code: 1, turn };
}

async function handleWait(argv, deps) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const home = deps.home || getHomeDir();
  const { positional, options } = parseArgs(argv);

  if (options.help) {
    printBrokerHelp(stdout);
    return { code: 0 };
  }

  const turnId = positional[0];
  if (!turnId) {
    stderr.write("wfa: INVALID_ARGUMENT: Turn ID is required\n");
    return { code: 1 };
  }

  let timeoutSec = 600;
  if (options.timeout !== undefined) {
    const t = Number(options.timeout);
    if (!Number.isFinite(t) || t <= 0) {
      stderr.write(`wfa: INVALID_ARGUMENT: Invalid --timeout: ${options.timeout}\n`);
      return { code: 1 };
    }
    timeoutSec = t;
  }

  const discover = deps.discoverBroker || discoverBroker;
  const record = await discover(home);
  if (!record) {
    const diag = await diagnoseBrokerUnreachable({ home, turnId, deps });
    const err = Object.assign(
      new Error(`BROKER_UNREACHABLE: Broker is not running (submissionState=${diag.submissionState}, safeToResend=${diag.safeToResend})`),
      { code: "BROKER_UNREACHABLE", turnId, ...diag }
    );
    stderr.write(`wfa: ${err.message}\n`);
    return { code: 1, error: err };
  }

  return await waitForTurn({
    record,
    turnId,
    home,
    timeoutSec,
    json: Boolean(options.json),
    stdout,
    stderr,
    deps,
  });
}

async function handleBrokerAsk(argv, deps) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const home = deps.home || getHomeDir();

  let positional, options;
  try {
    const parsed = parseArgs(argv);
    positional = parsed.positional;
    options = parsed.options;
  } catch (err) {
    stderr.write(`wfa: ${err?.code || "INVALID_ARGUMENT"}: ${err?.message || String(err)}\n`);
    return { code: 2 };
  }

  if (options.help) {
    printBrokerHelp(stdout);
    return { code: 0 };
  }

  const provider = options.provider ? String(options.provider).toLowerCase() : "";
  if (!provider || !["chatgpt", "gemini", "claude"].includes(provider)) {
    stderr.write("wfa: INVALID_ARGUMENT: Provider must be chatgpt, gemini, or claude\n");
    return { code: 2 };
  }

  let conversationId = null;
  if (options["conversation-id"] !== undefined) {
    conversationId = String(options["conversation-id"]).trim();
    if (!conversationId) {
      stderr.write("wfa: INVALID_ARGUMENT: Option --conversation-id must be a non-empty string.\n");
      return { code: 2 };
    }
  }

  let mode;
  if (options.mode) {
    mode = String(options.mode).toLowerCase();
    if (!["background", "visible", "headless"].includes(mode)) {
      stderr.write(`wfa: INVALID_ARGUMENT: Invalid mode: ${options.mode}\n`);
      return { code: 2 };
    }
  }

  // F1/F4: `wfa broker ask` used to have no such flags at all, so the values
  // could never reach the broker even after the server allowlist fix.
  // Validation mirrors `wfa cdp ask` (same messages): task only for gemini,
  // download-dir a non-empty path resolved like the CDP path does.
  // Item 10 (§一.3): new Gemini sessions default to Task mode;
  // --gemini-mode chat is the opt-out.
  let geminiMode = "task";
  if (options["gemini-mode"] !== undefined) {
    geminiMode = normalizeGeminiMode(options["gemini-mode"]);
    if (geminiMode === null) {
      stderr.write(`wfa: INVALID_ARGUMENT: Invalid --gemini-mode: ${options["gemini-mode"]}. Must be chat or task.\n`);
      return { code: 2 };
    }
    // Only an explicitly requested task mode is rejected for a
    // non-Gemini provider: the Task default must not break ChatGPT
    // runs (those simply never forward the mode).
    if (geminiMode === "task" && provider !== "gemini") {
      stderr.write("wfa: INVALID_ARGUMENT: --gemini-mode task only applies to --provider gemini.\n");
      return { code: 2 };
    }
  }

  let downloadDir = null;
  if (options["download-dir"] !== undefined) {
    const raw = String(options["download-dir"]).trim();
    if (!raw) {
      stderr.write("wfa: INVALID_ARGUMENT: Option --download-dir must be a non-empty path.\n");
      return { code: 2 };
    }
    downloadDir = path.resolve(raw);
  }

  // D3: `wfa broker ask --file` mirrors `wfa cdp ask --file` (repeatable,
  // same expansion: relative paths resolve against the cwd, directories and
  // globs expand). The expanded list is absolute, so `createTurn`'s own
  // validation (absolute paths, at most 20) applies server-side and a
  // violation surfaces as the existing 400 INVALID_ARGUMENT / 409
  // REQUEST_ID_CONFLICT broker error, not a new CLI error.
  let files = [];
  if (options.file !== undefined) {
    const rawFiles = Array.isArray(options.file) ? options.file : [options.file];
    try {
      const expanded = await expandAttachmentInputs({ files: rawFiles, cwd: process.cwd() });
      // D3 r3: native broker --file accepts images too. The expansion
      // result keeps images separate for callers that need that distinction;
      // the turn payload must carry both groups or an image is silently lost.
      files = [...(expanded.files || []), ...(expanded.images || [])]
        .sort((a, b) => a.localeCompare(b));
    } catch (err) {
      stderr.write(`wfa: ${err?.code || "INVALID_ARGUMENT"}: ${err?.message || String(err)}\n`);
      return { code: 2 };
    }
  }

  let requestId;
  if (options["request-id"] !== undefined) {
    requestId = String(options["request-id"]).trim();
    if (!requestId) {
      stderr.write("wfa: INVALID_ARGUMENT: Option --request-id must be a non-empty string.\n");
      return { code: 2 };
    }
  } else {
    requestId = deps.requestId || randomUUID();
  }

  let prompt;
  try {
    prompt = await resolvePrompt(options, positional, deps);
  } catch (err) {
    stderr.write(`wfa: ${err?.code || "INVALID_ARGUMENT"}: ${err?.message || String(err)}\n`);
    return { code: 2 };
  }

  if (!prompt) {
    stderr.write("wfa: INVALID_ARGUMENT: Prompt is required\n");
    return { code: 2 };
  }

  // Item 9 (§二.4) — --code-task, same shape as `wfa cdp ask`: package the
  // working tree (round 15: a real git bundle by default, tracked-sources
  // zip where a bundle cannot be read or when bundle creation fails) and
  // attach it, and append verification instructions scoped to what this
  // provider can run (item 11). The package is one attachment; the broker
  // caps turns at 20 files.
  let codeTask = null;
  if (options["code-task"]) {
    if (files.length >= 20) {
      stderr.write("wfa: INVALID_ARGUMENT: --code-task adds the repository archive, but --file already supplies 20 attachments (the broker limit). Drop at least one --file.\n");
      return { code: 2 };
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
      archive = await prepareFn({ workspace: process.cwd(), prompt, requestId, provider, geminiMode, format: options["code-task-format"] ?? null });
    } catch (error) {
      if (error?.code === "BUNDLE_REPO_NOT_GIT") {
        stderr.write("wfa: INVALID_ARGUMENT: --code-task requires a Git working tree (the code is packaged as a repository archive). Use --file <path> instead.\n");
        return { code: 2 };
      }
      stderr.write(`wfa: ${error?.code || "INVALID_ARGUMENT"}: ${error?.message || String(error)}\n`);
      return { code: 2 };
    }
    const instructionsFn = deps.buildCodeTaskInstructions || defaultBuildCodeTaskInstructions;
    const verificationFn = deps.codeTaskVerification || defaultCodeTaskVerification;
    prompt = `${prompt}\n\n${instructionsFn({ provider, geminiMode, archiveName: archive.archiveName, format: archive.format, head: archive.head ?? null, branch: archive.branch ?? null, dirty: archive.dirty ?? false })}`;
    files = [...files, archive.archiveFile];
    codeTask = {
      archiveFile: archive.archiveFile,
      provider,
      geminiMode,
      verification: verificationFn(provider),
      format: archive.format,
      ...(archive.head ? { head: archive.head, branch: archive.branch ?? null } : {}),
      ...(archive.fallback ? { fallback: archive.fallback } : {}),
      ...(Array.isArray(archive.warnings) && archive.warnings.length ? { warnings: archive.warnings } : {}),
    };
    const packageSummary = archive.format === "bundle"
      ? `${archive.branch ?? "?"} at ${(archive.head ?? "").slice(0, 12)} (${archive.stats?.refs ?? "?"} refs, ${archive.stats?.commits ?? "?"} commits)`
      : archive.format === "text"
        ? `${archive.stats.files} files, ${archive.stats?.textBytes ?? "?"} bytes`
        : `${archive.stats.files} files`;
    // Round 36, item 4a: the package info (and warnings) are already in
    // the JSON payload (waitForTurn's extra / the final document), so
    // these lines are suppressed in --json mode and a merged capture
    // stays valid JSON.
    if (!options.json) {
      stderr.write(`[broker] code-task: attached ${archive.archiveFile} (${packageSummary}); verification: ${codeTask.verification}\n`);
      for (const warning of archive.warnings ?? []) {
        stderr.write(`[broker] code-task: warning: ${warning}\n`);
      }
    }
  }

  const codeTaskReminder = buildCodeTaskReminder({
    command: "broker",
    conversationId,
    enabled: Boolean(options["code-task"]),
    json: Boolean(options.json),
  });
  if (codeTaskReminder) stderr.write(codeTaskReminder);

  let timeoutSec = 600;
  if (options.timeout !== undefined) {
    const t = Number(options.timeout);
    if (!Number.isFinite(t) || t <= 0) {
      stderr.write(`wfa: INVALID_ARGUMENT: Invalid --timeout: ${options.timeout}\n`);
      return { code: 2 };
    }
    timeoutSec = t;
  }

  const ensureFn = deps.ensureBroker || ensureBroker;
  let record;
  try {
    record = await ensureFn({
      home,
      spawnBroker: () => spawnDetachedBroker({ home, mode: mode || "background", deps, stdout }),
    });
  } catch (err) {
    stderr.write(`wfa: ${err?.code || "BROKER_TIMEOUT"}: ${err?.message || String(err)}\n`);
    return { code: 1 };
  }

  const createTurnFn = deps.createTurn || createTurn;
  let turnRes;
  try {
    turnRes = await createTurnFn(record, {
      provider,
      prompt,
      requestId,
      ...(conversationId !== null ? { conversationId } : {}),
      ...(mode ? { mode } : {}),
      // F1/F4: forwarded (only when set) so the broker turn carries them
      // to runCdpTurn; same shape as `wfa cdp ask`. Item 10: geminiMode
      // is always forwarded for Gemini (Task is the default); never for
      // other providers (task would fail in runCdpTurn's resolveGeminiMode).
      ...(provider === "gemini" ? { geminiMode } : {}),
      ...(typeof downloadDir === "string" && downloadDir.trim() ? { downloadDir } : {}),
      // D3: attachments, forwarded only when given; the broker validates
      // them (absolute, at most 20) and the 400/409 path below surfaces it.
      ...(files.length ? { files } : {}),
    });
  } catch (err) {
    stderr.write(`wfa: ${err?.code || "BROKER_UNREACHABLE"}: ${err?.message || String(err)}\n`);
    return { code: 1 };
  }

  const created = turnRes?.json;

  if (turnRes?.status >= 400) {
    if (options.json) {
      stdout.write(`${JSON.stringify({
        error: created?.error || created?.code || "BROKER_ERROR",
        status: turnRes.status,
        ...(created?.orphan ? { orphan: created.orphan } : {}),
        ...(created?.hint ? { hint: created.hint } : {}),
        ...(created?.requestId ? { requestId: created.requestId } : {}),
        ...(created?.turnId ? { turnId: created.turnId } : {}),
        ...(created?.providerStop ? { providerStop: created.providerStop } : {}),
        ...(created?.geminiQuarantine ? { geminiQuarantine: created.geminiQuarantine } : {}),
      }, null, 2)}\n`);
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

  if (!options.wait) {
    if (options.json) {
      stdout.write(`${JSON.stringify({ id: turnId, state: created?.state || "accepted" }, null, 2)}\n`);
    } else {
      stdout.write(`turn ${turnId}\n`);
    }
    return { code: 0, turn: created, ...(codeTask ? { codeTask } : {}) };
  }

  const waited = await waitForTurn({
    record,
    turnId,
    home,
    timeoutSec,
    json: Boolean(options.json),
    stdout,
    stderr,
    deps,
    // Round 17, item 4: the printed JSON is the turn record; without
    // this the --code-task degrade (warnings/fallback/format) never
    // reaches it — live verification 2026-11-28 saw exactly that loss
    // on an ATTACH_UPLOAD_FAILED turn (degrade only in stderr).
    // Round 36, item 4a: in --json mode the final document is printed
    // once below, after the auto-cleanup — not here.
    print: !options.json,
    ...(codeTask ? { extra: { codeTask } } : {}),
  });

  // Item 6 (§五.2) — same rule as `wfa cdp ask`, on the broker path: the
  // turn is persisted and its result is in hand (waitForTurn returned it),
  // so a completed one-off turn's conversation can go now. Broker asks
  // name no conversation, so every broker turn is one-off. Without --wait
  // this point is never reached. A cleanup failure never fails the ask.
  let cleanup = null;
  if (
    waited?.turn?.state === "completed" &&
    conversationId === null &&
    !options["no-cleanup"] &&
    typeof waited.turn.conversationUrl === "string" &&
    waited.turn.conversationUrl
  ) {
    const deleteFn = deps.deleteOneOffConversation || defaultDeleteOneOffConversation;
    const cleanupMode = waited.turn.browser?.mode ?? waited.turn.mode ?? mode ?? "background";
    try {
      cleanup = await deleteFn({
        home,
        provider,
        conversationUrl: waited.turn.conversationUrl,
        ...(cleanupMode === "visible" ? { activateTabForDelete: true } : {}),
        ...(deps.recoverBrowser ? { recover: deps.recoverBrowser } : {}),
        ...(deps.connectCdp ? { connect: deps.connectCdp } : {}),
        ...(deps.driver ? { driver: deps.driver } : {}),
        ...(deps.adapters ? { adapters: deps.adapters } : {}),
      });
    } catch (error) {
      cleanup = {
        status: "failed",
        provider,
        conversationUrl: waited.turn.conversationUrl,
        reason: error?.message || String(error),
      };
    }
    // Round 36, item 4a: the cleanup outcome is in the final JSON
    // document in --json mode — suppress the stderr line so a merged
    // capture stays valid JSON.
    if (!options.json) {
      if (cleanup.status === "deleted") {
        stderr.write(`[broker] cleanup: auto-deleted one-off conversation ${waited.turn.conversationUrl}\n`);
      } else if (cleanup.status === "failed") {
        stderr.write(`[broker] cleanup: auto-delete failed for ${waited.turn.conversationUrl}: ${cleanup.reason || "unknown"}\n`);
      }
    }
  }

  // Round 36, item 4a: --json mode prints exactly one document: the
  // turn, the --code-task package info, and the cleanup outcome. In
  // human mode nothing is printed here (waitForTurn already printed
  // the turn text, and the cleanup lines went to stderr above).
  if (options.json) {
    if (waited.turn) {
      await writeJson(stdout, { ...waited.turn, ...(codeTask ? { codeTask } : {}), ...(cleanup ? { cleanup } : {}) });
    } else {
      await writeJson(stdout, { error: "TIMEOUT", turnId, timeoutSec, ...(codeTask ? { codeTask } : {}) });
    }
  }

  return { ...waited, ...(codeTask ? { codeTask } : {}), ...(cleanup ? { cleanup } : {}) };
}

async function handleClearOrphan(argv, deps) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const home = deps.home || getHomeDir();
  const { positional, options } = parseArgs(argv);

  const turnId = positional[0];
  if (!turnId) {
    stderr.write("wfa: INVALID_ARGUMENT: Missing <turnId> for clear-orphan\n");
    return { code: 1 };
  }

  const journal = deps.journal || defaultJournal;
  const orphans = await journal.listOrphans(home).catch(() => []);
  const orphan = orphans.find((o) => o.turnId === turnId);
  if (!orphan) {
    stderr.write(`wfa: NOT_FOUND: Orphan turn "${turnId}" not found\n`);
    return { code: 1 };
  }

  await journal.clearCommit(home, turnId);
  if (options.json) {
    stdout.write(`${JSON.stringify({ cleared: true, orphan }, null, 2)}\n`);
  } else {
    stdout.write(`cleared orphan ${orphan.turnId} (${orphan.provider}, submittedAt: ${orphan.submittedAt})\n`);
  }
  return { code: 0, cleared: true, orphan };
}

export async function runBrokerCommand(argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;

  // EPIPE guard (see installPipeGuard): piping to `head` must exit
  // cleanly instead of crashing the command.
  installPipeGuard({ stdout, stderr, ...(deps.pipeGuardExit ? { exit: deps.pipeGuardExit } : {}) });

  if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
    printBrokerHelp(stdout);
    return { code: 0 };
  }

  const subcmd = argv[0];
  if (!subcmd || !["start", "status", "turns", "stop", "wait", "ask", "clear-orphan", "acknowledge-restriction", "quarantine-gemini", "release-gemini-quarantine"].includes(subcmd)) {
    stderr.write(`wfa: UNKNOWN_COMMAND: Unknown or missing broker subcommand "${subcmd || ""}". Usage: wfa broker <start|status|turns|stop|wait|ask|clear-orphan|acknowledge-restriction|quarantine-gemini|release-gemini-quarantine>\n`);
    return { code: 2 };
  }

  try {
    if (subcmd === "start") return await handleStart(argv.slice(1), deps);
    if (subcmd === "status") return await handleStatus(argv.slice(1), deps);
    if (subcmd === "turns") return await handleTurns(argv.slice(1), deps);
    if (subcmd === "stop") return await handleStop(argv.slice(1), deps);
    if (subcmd === "acknowledge-restriction") return await handleAcknowledgeRestriction(argv.slice(1), deps);
    if (subcmd === "quarantine-gemini") return await handleQuarantineGemini(argv.slice(1), deps);
    if (subcmd === "release-gemini-quarantine") return await handleReleaseGeminiQuarantine(argv.slice(1), deps);
    if (subcmd === "wait") return await handleWait(argv.slice(1), deps);
    if (subcmd === "ask") return await handleBrokerAsk(argv.slice(1), deps);
    if (subcmd === "clear-orphan") return await handleClearOrphan(argv.slice(1), deps);
  } catch (error) {
    if (error instanceof WfaError) {
      stderr.write(`wfa: ${error.code}: ${error.message}\n`);
      const code = (subcmd === "ask" && (error.code === "INVALID_ARGUMENT" || error.code === "ARGUMENT_ERROR")) ? 2 : 1;
      return { code, error };
    }
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`wfa: ${message}\n`);
    return { code: 1, error };
  }
}
