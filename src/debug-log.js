// Default-ON debug issue log (F11, requirements §一.4).
//
// A failed `wfa` command is recorded automatically: timestamp, sanitized
// argv, error code and a bounded excerpt of the failure. Prompt and
// response contents are NEVER recorded: argv values are dropped except for
// a small allowlist of flags whose values cannot be prompt/response
// content (provider, mode, task id), and free-form positionals are dropped
// outright — for `wfa send <prompt>` the prompt itself is a positional.
// A `debug repro` entry records only the reproduction step text the local
// agent supplies. The log is a JSONL file with an entry-count cap and a
// byte cap; oldest entries are pruned first so it cannot grow without
// limit. Logging is best-effort: a failure to read or write the log is
// swallowed, so recording a failure can never fail the command itself.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Store } from "./store.js";
import { getHomeDir } from "./paths.js";
import { retryTransientFs, truncate } from "./util.js";

export const DEBUG_LOG_MAX_ENTRIES = 200;
export const DEBUG_LOG_MAX_BYTES = 256 * 1024;
export const DEBUG_LOG_EXCERPT_MAX_CHARS = 500;
export const DEBUG_LOG_STEP_MAX_CHARS = 2000;
export const DEBUG_LOG_FILE = "debug.log";

// Flags whose values are safe to keep: opaque identifiers and mode names,
// never free-form text.
const SAFE_VALUE_FLAGS = new Set(["provider", "providers", "mode", "gemini-mode", "task-id", "target"]);

// Second-token subcommands (`cdp ask`, `debug repro`). Any other second
// token is a positional — prompt text or a file path — and is dropped.
const SUBCOMMANDS = new Set(["ask", "read", "login", "status", "cleanup", "start", "stop", "turns", "wait", "show", "repro"]);

export function debugLogPath(home = getHomeDir()) {
  return path.join(home, DEBUG_LOG_FILE);
}

export function isDebugLogDisabled({ argv = [], env = process.env } = {}) {
  if (argv.includes("--no-debug-log")) return true;
  const value = String(env.WFA_DEBUG_LOG ?? "").trim().toLowerCase();
  return ["0", "false", "no", "off"].includes(value);
}

export function stripDebugLogOptOut(argv = []) {
  return argv.filter((token) => token !== "--no-debug-log");
}

// Keep the command, its subcommand and flag names; drop every value except
// for SAFE_VALUE_FLAGS, and drop free-form positionals (prompt text).
export function sanitizeArgv(argv = []) {
  const clean = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--no-debug-log") continue;
    if (token.startsWith("--")) {
      const equalAt = token.indexOf("=");
      const name = equalAt === -1 ? token.slice(2) : token.slice(2, equalAt);
      if (!name) continue;
      if (SAFE_VALUE_FLAGS.has(name)) {
        if (equalAt !== -1) clean.push(`--${name}=${truncate(token.slice(equalAt + 1), 120)}`);
        else if (argv[i + 1] !== undefined && !String(argv[i + 1]).startsWith("--")) {
          clean.push(`--${name}`, truncate(String(argv[i + 1]), 120));
          i += 1;
        } else clean.push(`--${name}`);
      } else clean.push(`--${name}`);
      continue;
    }
    // Keep the command and a known subcommand (`cdp ask`, `debug repro`);
    // any other positional may be prompt text or a file path.
    if (clean.length === 0) clean.push(token);
    else if (clean.length === 1 && SUBCOMMANDS.has(token)) clean.push(token);
  }
  return clean;
}

export function failureEntry({ argv = [], errorCode = "UNKNOWN", excerpt = "", taskId = null } = {}) {
  const clean = sanitizeArgv(argv);
  const entry = {
    ts: new Date().toISOString(),
    kind: "failure",
    command: clean.slice(0, 2).filter((token) => !token.startsWith("--")).join(" ") || clean[0] || "",
    argv: clean,
    errorCode: String(errorCode || "UNKNOWN"),
    excerpt: truncate(String(excerpt || ""), DEBUG_LOG_EXCERPT_MAX_CHARS),
  };
  if (taskId) entry.taskId = String(taskId);
  return entry;
}

export function reproEntry({ taskId, step }) {
  return {
    ts: new Date().toISOString(),
    kind: "repro",
    command: "debug repro",
    taskId: String(taskId),
    step: truncate(String(step), DEBUG_LOG_STEP_MAX_CHARS),
  };
}

function serializeEntries(entries) {
  return entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
}

function pruneEntries(entries) {
  const kept = [...entries];
  while (kept.length > 1
    && (kept.length > DEBUG_LOG_MAX_ENTRIES
      || Buffer.byteLength(serializeEntries(kept), "utf8") > DEBUG_LOG_MAX_BYTES)) {
    kept.shift();
  }
  return kept;
}

export async function readDebugEntries({ home = getHomeDir() } = {}) {
  let text;
  try { text = await retryTransientFs(() => readFile(debugLogPath(home), "utf8")); }
  catch (error) { if (error?.code === "ENOENT") return []; throw error; }
  if (!text) return [];
  const entries = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === "object") entries.push(entry);
    } catch {
      // Skip a corrupt line; the next append rewrites the file clean.
    }
  }
  return entries;
}

// Best-effort append with oldest-first pruning. Returns false when logging
// is disabled or the write failed; never throws.
export async function appendDebugEntry(entry, { home = getHomeDir(), disabled = false, env = process.env } = {}) {
  if (disabled || isDebugLogDisabled({ env })) return false;
  const file = debugLogPath(home);
  try {
    // A single oversized entry cannot be made to fit by evicting older
    // entries. Reject it before taking the lock or replacing the log.
    if (Buffer.byteLength(serializeEntries([entry]), "utf8") > DEBUG_LOG_MAX_BYTES) return false;
    await retryTransientFs(() => mkdir(path.dirname(file), { recursive: true }));
    const store = new Store(home);
    // Keep debug-log rotation independent of the task ledger lock while
    // still serializing read/prune/replace across processes.
    store.paths.lock = path.join(path.dirname(file), "debug.lock");
    await store.withLock(async () => {
      const entries = pruneEntries([...await readDebugEntries({ home }), entry]);
      const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
      try {
        await retryTransientFs(() => writeFile(tmp, serializeEntries(entries), "utf8"));
        await retryTransientFs(() => rename(tmp, file));
      } finally {
        await retryTransientFs(() => rm(tmp, { force: true })).catch(() => {});
      }
    });
    return true;
  } catch {
    return false;
  }
}

export async function recordFailure({ argv, errorCode, excerpt, taskId } = {}, opts = {}) {
  return appendDebugEntry(failureEntry({ argv, errorCode, excerpt, taskId }), opts);
}

export async function recordRepro({ taskId, step } = {}, opts = {}) {
  if (!taskId || !String(step ?? "").trim()) return false;
  return appendDebugEntry(reproEntry({ taskId, step }), opts);
}
