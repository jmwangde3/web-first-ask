import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEBUG_LOG_MAX_BYTES, DEBUG_LOG_MAX_ENTRIES, debugLogPath } from "../src/debug-log.js";

const run = promisify(execFile);
const workers = 4;
const perWorker = 40;
const workerScript = `
import { recordRepro } from ${JSON.stringify(new URL("../src/debug-log.js", import.meta.url).href)};
const [home, phase, worker, count, step] = process.argv.slice(1);
for (let i = 0; i < Number(count); i++) {
  const taskId = phase + ':' + worker + ':' + String(i).padStart(2, '0');
  if (!await recordRepro({ taskId, step }, { home })) throw new Error('append failed: ' + taskId);
}
`;

async function writePhase(home, phase, step) {
  const env = { ...process.env, WFA_HOME: home, WFA_DEBUG_LOG: "1" };
  const outcomes = await Promise.allSettled(Array.from({ length: workers }, (_, i) =>
    run(process.execPath, ["--input-type=module", "-e", workerScript, home, phase, String(i), String(perWorker), step],
      { env, timeout: 120000, windowsHide: true })));
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") throw outcome.reason;
  }
}

async function snapshot(home) {
  const raw = await readFile(debugLogPath(home), "utf8");
  assert.ok(raw.endsWith("\n"), "incomplete JSONL record");
  assert.ok(Buffer.byteLength(raw, "utf8") <= DEBUG_LOG_MAX_BYTES);
  const lines = raw.slice(0, -1).split("\n");
  const entries = lines.map((line) => JSON.parse(line));
  assert.ok(entries.length <= DEBUG_LOG_MAX_ENTRIES);
  assert.equal(new Set(entries.map((e) => e.taskId)).size, entries.length);
  assert.deepEqual((await readdir(home)).filter((name) => name.startsWith("debug")), ["debug.log"]);
  return { entries, bytes: Buffer.byteLength(raw, "utf8") };
}

function assertWorkerSuffixes(entries, phases) {
  const groups = new Map();
  for (const entry of entries) {
    assert.equal(entry.kind, "repro");
    const [phase, worker, seq] = entry.taskId.split(":");
    assert.ok(phases.includes(phase));
    assert.match(worker, /^[0-3]$/);
    assert.match(seq, /^\d{2}$/);
    const key = `${phase}:${worker}`;
    const list = groups.get(key) ?? [];
    list.push(Number(seq));
    groups.set(key, list);
  }
  for (const list of groups.values()) {
    assert.deepEqual(list, Array.from({ length: list.length }, (_, i) => perWorker - list.length + i));
  }
}

test("F11 multi-process sustained writes preserve count and UTF-8 byte rotation", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-debug-stress-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  await writePhase(home, "first", "short");
  const first = await snapshot(home);
  assert.equal(first.entries.length, workers * perWorker, "lost write below caps");
  assertWorkerSuffixes(first.entries, ["first"]);

  await writePhase(home, "second", "short");
  const second = await snapshot(home);
  assert.equal(second.entries.length, DEBUG_LOG_MAX_ENTRIES);
  assert.equal(second.entries.filter((e) => e.taskId.startsWith("second:")).length, workers * perWorker);
  assert.deepEqual(second.entries.slice(0, DEBUG_LOG_MAX_ENTRIES - workers * perWorker), first.entries.slice(-(DEBUG_LOG_MAX_ENTRIES - workers * perWorker)));
  assertWorkerSuffixes(second.entries, ["first", "second"]);

  await writePhase(home, "bytes", "界".repeat(2000));
  const last = await snapshot(home);
  assert.ok(last.entries.length > 0 && last.entries.length < DEBUG_LOG_MAX_ENTRIES);
  assertWorkerSuffixes(last.entries, ["bytes"]);
  const entryBytes = Buffer.byteLength(JSON.stringify(last.entries.at(-1)) + "\n", "utf8");
  assert.ok(last.bytes + entryBytes > DEBUG_LOG_MAX_BYTES, "pruned more entries than the cap requires");
  t.diagnostic(JSON.stringify({ writes: workers * perWorker * 3, belowCap: first.entries.length, countRotation: second.entries.length, byteRotation: last.entries.length, finalBytes: last.bytes }));
});
