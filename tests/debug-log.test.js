import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { main } from "../src/cli.js";
import {
  appendDebugEntry,
  DEBUG_LOG_MAX_BYTES,
  DEBUG_LOG_MAX_ENTRIES,
  debugLogPath,
  readDebugEntries,
  recordFailure,
  recordRepro,
  sanitizeArgv,
} from "../src/debug-log.js";

async function tempHome(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-debug-log-"));
  const prevHome = process.env.WFA_HOME;
  const prevDebug = process.env.WFA_DEBUG_LOG;
  process.env.WFA_HOME = home;
  delete process.env.WFA_DEBUG_LOG;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.WFA_HOME;
    else process.env.WFA_HOME = prevHome;
    if (prevDebug === undefined) delete process.env.WFA_DEBUG_LOG;
    else process.env.WFA_DEBUG_LOG = prevDebug;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return home;
}

function captureStdout() {
  let out = "";
  const original = process.stdout.write;
  process.stdout.write = (chunk, ...args) => {
    out += String(chunk);
    return true;
  };
  return { text: () => out, restore: () => { process.stdout.write = original; } };
}

async function logText(home) {
  return readFile(debugLogPath(home), "utf8").catch(() => "");
}

test("sanitizeArgv drops prompt values and free-form positionals", () => {
  assert.deepEqual(
    sanitizeArgv(["cdp", "ask", "--provider", "gemini", "--prompt", "SECRET_PROMPT_TEXT"]),
    ["cdp", "ask", "--provider", "gemini", "--prompt"],
  );
  assert.deepEqual(
    sanitizeArgv(["cdp", "ask", "--prompt=SECRET_PROMPT_TEXT"]),
    ["cdp", "ask", "--prompt"],
  );
  // A positional prompt (`wfa send <prompt>`) is dropped entirely.
  assert.deepEqual(sanitizeArgv(["send", "SECRET_POSITIONAL_PROMPT"]), ["send"]);
  // Opaque identifiers survive: task ids are for correlation, not content.
  assert.deepEqual(
    sanitizeArgv(["debug", "repro", "--task-id", "task-1", "--step", "SECRET_STEP"]),
    ["debug", "repro", "--task-id", "task-1", "--step"],
  );
});

test("failed command is recorded automatically with code and excerpt, never prompt text", async (t) => {
  const home = await tempHome(t);
  await assert.rejects(
    () => main(["ask", "--prompt", "SECRET_PROMPT_TEXT"]),
    (error) => error?.code === "LEGACY_COMMAND_REMOVED",
  );
  const entries = await readDebugEntries({ home });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, "failure");
  assert.equal(entries[0].errorCode, "LEGACY_COMMAND_REMOVED");
  assert.match(entries[0].excerpt, /Legacy command/);
  assert.ok(entries[0].ts);
  assert.ok(!(await logText(home)).includes("SECRET_PROMPT_TEXT"));
});

test("failure excerpt is bounded", async (t) => {
  const home = await tempHome(t);
  await recordFailure({ argv: ["bogus"], errorCode: "X", excerpt: "y".repeat(5000) }, { home });
  const [entry] = await readDebugEntries({ home });
  assert.ok(entry.excerpt.length <= 520, `excerpt length ${entry.excerpt.length}`);
});

test("--no-debug-log opts out, in either position", async (t) => {
  const home = await tempHome(t);
  await assert.rejects(() => main(["--no-debug-log", "boguscmd"]), (e) => e?.code === "UNKNOWN_COMMAND");
  await assert.rejects(() => main(["boguscmd", "--no-debug-log"]), (e) => e?.code === "UNKNOWN_COMMAND");
  assert.deepEqual((await readdir(home).catch(() => [])).filter((n) => n.startsWith("debug")), []);
});

test("WFA_DEBUG_LOG=0 opts out", async (t) => {
  const home = await tempHome(t);
  process.env.WFA_DEBUG_LOG = "0";
  await assert.rejects(() => main(["boguscmd"]), (e) => e?.code === "UNKNOWN_COMMAND");
  assert.deepEqual((await readdir(home).catch(() => [])).filter((n) => n.startsWith("debug")), []);
});

test("debug repro appends to the same log and debug show lists it", async (t) => {
  const home = await tempHome(t);
  const cap = captureStdout();
  try {
    assert.equal(await main(["debug", "repro", "--task-id", "task-1", "--step", "run wfa cdp ask, observe SEND_UNCONFIRMED"]), 0);
    assert.match(cap.text(), /Recorded repro step for task task-1/);
    const entries = await readDebugEntries({ home });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].kind, "repro");
    assert.equal(entries[0].taskId, "task-1");
    assert.equal(entries[0].step, "run wfa cdp ask, observe SEND_UNCONFIRMED");
  } finally {
    cap.restore();
  }
  const capShow = captureStdout();
  try {
    assert.equal(await main(["debug", "show"]), 0);
    assert.match(capShow.text(), /\[repro\] task task-1: run wfa cdp ask/);
  } finally {
    capShow.restore();
  }
});

test("debug repro requires --task-id and --step", async (t) => {
  await tempHome(t);
  await assert.rejects(() => main(["debug", "repro", "--task-id", "task-1"]), (e) => e?.code === "ARGUMENT_ERROR");
  await assert.rejects(() => main(["debug", "repro", "--step", "do x"]), (e) => e?.code === "ARGUMENT_ERROR");
});

test("debug show --json is parseable and wfa debug lists the subcommands", async (t) => {
  const home = await tempHome(t);
  await recordFailure({ argv: ["bogus"], errorCode: "X", excerpt: "boom" }, { home });
  const cap = captureStdout();
  try {
    assert.equal(await main(["debug", "show", "--json"]), 0);
    const parsed = JSON.parse(cap.text());
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].errorCode, "X");
  } finally {
    cap.restore();
  }
  const capHelp = captureStdout();
  try {
    assert.equal(await main(["debug"]), 0);
    assert.match(capHelp.text(), /wfa debug repro --task-id <id> --step/);
  } finally {
    capHelp.restore();
  }
});

test("entry cap prunes oldest first", async (t) => {
  const home = await tempHome(t);
  for (let i = 0; i < DEBUG_LOG_MAX_ENTRIES + 5; i += 1) {
    await recordFailure({ argv: ["bogus"], errorCode: "X", excerpt: `failure-${i}` }, { home });
  }
  const entries = await readDebugEntries({ home });
  assert.equal(entries.length, DEBUG_LOG_MAX_ENTRIES);
  assert.equal(entries[0].excerpt, "failure-5");
  assert.equal(entries.at(-1).excerpt, `failure-${DEBUG_LOG_MAX_ENTRIES + 4}`);
});

test("byte cap prunes oldest first", async (t) => {
  const home = await tempHome(t);
  for (let i = 0; i < 150; i += 1) {
    await recordRepro({ taskId: `task-${i}`, step: "s".repeat(2000) }, { home });
  }
  const size = (await stat(debugLogPath(home))).size;
  assert.ok(size <= DEBUG_LOG_MAX_BYTES, `log size ${size} exceeds ${DEBUG_LOG_MAX_BYTES}`);
  const entries = await readDebugEntries({ home });
  assert.equal(entries.at(-1).taskId, "task-149");
  assert.ok(entries.length < 150, "oldest entries pruned to respect the byte cap");
});


test("oversized single entry is refused without evicting existing entries", async (t) => {
  const home = await tempHome(t);
  // UTF-8 bytes, not JavaScript character count, govern the cap.
  const oversized = { kind: "repro", taskId: "界".repeat(90000), step: "test" };
  assert.equal(await appendDebugEntry(oversized, { home }), false);
  assert.equal((await readdir(home)).length, 0);
  assert.equal(await recordRepro({ taskId: "existing", step: "test" }, { home }), true);
  const before = await readFile(debugLogPath(home));
  assert.equal(await appendDebugEntry(oversized, { home }), false);
  assert.deepEqual(await readFile(debugLogPath(home)), before);
});

test("single entry exactly at byte cap is retained; one extra byte is refused", async (t) => {
  const home = await tempHome(t);
  const entry = { kind: "repro", step: "" };
  const overhead = Buffer.byteLength(JSON.stringify(entry) + "\n", "utf8");
  entry.step = "x".repeat(DEBUG_LOG_MAX_BYTES - overhead);
  assert.equal(await appendDebugEntry(entry, { home }), true);
  assert.equal((await stat(debugLogPath(home))).size, DEBUG_LOG_MAX_BYTES);
  assert.equal(await appendDebugEntry({ ...entry, step: entry.step + "x" }, { home }), false);
  assert.deepEqual(await readDebugEntries({ home }), [entry]);
  assert.equal(await recordRepro({ taskId: "new", step: "replacement" }, { home }), true);
  assert.deepEqual((await readDebugEntries({ home })).map((e) => e.taskId), ["new"]);
});
