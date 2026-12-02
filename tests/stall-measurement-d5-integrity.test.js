import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { summarizePauses } from "../src/stall-measurement.js";

const run = promisify(execFile);
const script = fileURLToPath(new URL("../scripts/summarize-pauses.mjs", import.meta.url));
const start = (taskId, atMs) => ({ type: "pause_start", taskId, atMs });
const end = (taskId, atMs, durationMs, extra = {}) => ({ type: "pause_end", taskId, atMs, durationMs, ...extra });
const finish = (taskId) => ({ type: "run_end", taskId });

async function logs(t, ...contents) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-d5-integrity-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return Promise.all(contents.map(async (content, i) => {
    const file = path.join(dir, `run-${i}.jsonl`);
    await writeFile(file, typeof content === "string" ? content : content.map(e => JSON.stringify(e)).join("\n") + "\n");
    return file;
  }));
}

test("D5 a run_end censors the open pause and a later run cannot close it", () => {
  const summary = summarizePauses([start("same", 0), finish("same"), end("same", 50, 50)]);
  assert.equal(summary.completedPauses, 0);
  assert.equal(summary.openPauses, 1);
  assert.equal(summary.p50Ms, null);
});

test("D5 interleaved task identities keep their own open pauses", () => {
  const summary = summarizePauses([start("a", 0), start("b", 100), end("b", 120, 20, { timedOut: true }), finish("b"), end("b", 150, 50)]);
  assert.equal(summary.completedPauses, 0);
  assert.equal(summary.openPauses, 1);
  assert.equal(summary.timedOutPauses, 1);
});

test("D5 a replacement start and malformed duration cannot fabricate a completed pause", () => {
  const summary = summarizePauses([start("a", 0), start("a", 100), end("a", 120, null)]);
  assert.equal(summary.completedPauses, 0);
  assert.equal(summary.openPauses, 2);
  assert.equal(summary.maxMs, null);
});

test("D5 offline CLI never pairs a start with an orphan end in another file", async (t) => {
  const files = await logs(t, [start("same", 0)], [end("same", 20, 20), start("same", 100), end("same", 140, 40)]);
  const { stdout } = await run(process.execPath, [script, ...files]);
  assert.match(stdout, /pauses: 2 \(1 completed, 1 open\/censored, 0 timed out\)/);
  assert.match(stdout, /p50: 40 ms/);
  assert.match(stdout, /max: 40 ms/);
});

test("D5 offline CLI refuses a malformed log instead of reporting a partial distribution", async (t) => {
  const files = await logs(t, [start("a", 0), end("a", 10, 10)], '{"type": "pause_start"}\n{broken\n');
  await assert.rejects(run(process.execPath, [script, ...files]), error => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /malformed/i);
    assert.equal(error.stdout, "");
    return true;
  });
});

test("D5 valid independent logs aggregate durations rather than per-log percentiles", async (t) => {
  const files = await logs(t, [start("a", 0), end("a", 10, 10), finish("a")],
    [start("b", 0), end("b", 30, 30), start("b", 50), end("b", 100, 50), finish("b")]);
  const { stdout } = await run(process.execPath, [script, ...files]);
  assert.match(stdout, /pauses: 3 \(3 completed, 0 open\/censored, 0 timed out\)/);
  assert.match(stdout, /p50: 30 ms/);
  assert.match(stdout, /p90: 50 ms/);
});

test("D5 delayed end cannot consume a replacement start with a different timestamp", () => {
  const summary = summarizePauses([start("a", 0), start("a", 100), end("a", 120, 120), end("a", 140, 40), finish("a")]);
  assert.equal(summary.openPauses, 1);
  assert.deepEqual(summary.durationsMs, [40]);
});

test("D5 CLI refuses unreadable input or a syntactically valid non-event", async (t) => {
  const [valid, invalid] = await logs(t, [start("a", 0), end("a", 10, 10)], 'null\n');
  for (const file of [invalid, path.join(path.dirname(valid), "missing.jsonl")]) {
    await assert.rejects(run(process.execPath, [script, valid, file]), error => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, "");
      assert.match(error.stderr, /malformed|cannot read/);
      return true;
    });
  }
});
