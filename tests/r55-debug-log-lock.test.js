import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  appendDebugEntry,
  debugLogPath,
  readDebugEntries,
  recordFailure,
} from "../src/debug-log.js";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function tempHome(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r55-debug-lock-"));
  t.after(async () => {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return home;
}

async function lockDirEntries(home) {
  const dir = path.join(home, "cdp-turn-locks-v2");
  return readdir(dir).catch(() => []);
}

// Round 55 (F11): concurrent appends in one process used to lose entries —
// every contender read the same file, wrote its own tmp file, and the last
// rename won. The store lock now serializes the read-modify-write cycle.
test("Round 55 (F11): concurrent in-process appends all survive", async (t) => {
  const home = await tempHome(t);
  const count = 20;
  await Promise.all(Array.from({ length: count }, (_, i) =>
    recordFailure({ argv: ["bogus"], errorCode: "X", excerpt: `failure-${i}` }, { home })));
  const entries = await readDebugEntries({ home });
  assert.equal(entries.length, count, `expected ${count} entries, got ${entries.length}`);
  for (let i = 0; i < count; i += 1) {
    assert.ok(entries.some((entry) => entry.excerpt === `failure-${i}`), `missing failure-${i}`);
  }
  // Every guard was released: no lock files left behind.
  assert.deepEqual(await lockDirEntries(home), []);
});

test("Round 55 (F11): concurrent appends from separate processes all survive", async (t) => {
  const home = await tempHome(t);
  const debugLogUrl = pathToFileURL(path.join(repoRoot, "src", "debug-log.js")).href;
  const childScript = `
    import { recordFailure } from ${JSON.stringify(debugLogUrl)};
    import { setTimeout as sleep } from "node:timers/promises";
    const index = Number(process.env.WFA_CHILD_INDEX);
    // A small pause between appends stretches each child across ~100 ms,
    // so the five children genuinely overlap (without it, process-start
    // stagger alone exceeds the append window and the race never fires).
    for (let i = 0; i < 10; i += 1) {
      await recordFailure({ argv: ["bogus"], errorCode: "X", excerpt: "child-" + index + "-" + i }, { home: process.env.WFA_HOME });
      await sleep(10);
    }
  `;
  const children = Array.from({ length: 5 }, (_, index) =>
    execFileAsync(process.execPath, ["--input-type=module", "-e", childScript], {
      env: { ...process.env, WFA_HOME: home, WFA_CHILD_INDEX: String(index) },
    }));
  await Promise.all(children);
  const entries = await readDebugEntries({ home });
  assert.equal(entries.length, 50, `expected 50 entries, got ${entries.length}`);
  for (let child = 0; child < 5; child += 1) {
    for (let i = 0; i < 10; i += 1) {
      assert.ok(entries.some((entry) => entry.excerpt === `child-${child}-${i}`), `missing child-${child}-${i}`);
    }
  }
});

test("Round 55 (F11): a lock that cannot be acquired drops the entry, never throws", async (t) => {
  const home = await tempHome(t);
  const busy = async () => {
    const error = new Error("Conversation debug.log on provider debug-log is busy executing another turn");
    error.code = "CONCURRENT_TURN_BUSY";
    throw error;
  };
  const result = await appendDebugEntry(
    { ts: new Date().toISOString(), kind: "failure", command: "bogus", argv: ["bogus"], errorCode: "X", excerpt: "boom" },
    { home, acquireLock: busy },
  );
  assert.equal(result, false);
  assert.equal(await readFile(debugLogPath(home), "utf8").catch(() => ""), "");
});

test("Round 55 (F11): a failing guard release still reports the append", async (t) => {
  const home = await tempHome(t);
  const flaky = async () => ({ release: async () => { throw new Error("release failed"); } });
  const result = await appendDebugEntry(
    { ts: new Date().toISOString(), kind: "failure", command: "bogus", argv: ["bogus"], errorCode: "X", excerpt: "boom" },
    { home, acquireLock: flaky },
  );
  assert.equal(result, true);
  const entries = await readDebugEntries({ home });
  assert.equal(entries.length, 1);
});
