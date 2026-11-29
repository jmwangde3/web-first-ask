import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { getHomeDir } from "../src/paths.js";
import {
  getTasksDir,
  prepareTaskSubmission,
  completeTaskSubmission,
} from "../src/task-protocol.js";

// ---------------------------------------------------------------------------
// R41/item 3 — the no-wait six-field handle must not depend on the shared
// default home. The R40 provider run failed cdp-read.test.js:748/:777
// because a stale task record for --request-id req-no-wait (left by an
// earlier run) made prepareTaskSubmission replay it, so the handle
// gained a seventh field replayed:true. The two no-wait tests in
// tests/cdp-read.test.js now run against isolated homes; this test
// proves the isolation: with a stale record deliberately present in
// the DEFAULT home, the command (run against an isolated home) still
// returns exactly the six fields and still creates the turn.
// ---------------------------------------------------------------------------

function stream() {
  let value = "";
  return { write: (chunk) => { value += chunk; }, get output() { return value; } };
}

// Remove the task record for one request id from one home's tasks dir
// (the file name is a hash of the id, so scan by content). Only that
// id's file is touched — other records are never deleted.
async function removeTaskRecord(home, requestId) {
  const dir = getTasksDir(home);
  let names = [];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    try {
      const record = JSON.parse(await readFile(file, "utf8"));
      if (record?.requestId === requestId) await rm(file, { force: true });
    } catch {}
  }
}

test("R41/item 3: stale task record in the default home does not leak replayed:true into the no-wait handle", async () => {
  const defaultHome = getHomeDir();
  const requestId = "req-no-wait";
  // Seed the exact stale state the provider run hit: a completed
  // record for this request id in the SHARED default home. The seed
  // payload only has to hash-match itself (the sanity replay below);
  // the command under test never reads this home, so the CLI's own
  // payload fields are irrelevant here.
  await removeTaskRecord(defaultHome, requestId);
  try {
    const seed = await prepareTaskSubmission({
      home: defaultHome,
      requestId,
      payload: { provider: "chatgpt", prompt: "send once" },
    });
    assert.equal(seed.replay, false, "the seed is the first write for this id");
    await completeTaskSubmission({
      home: defaultHome,
      requestId,
      turnId: "stale-turn",
      requestHash: seed.requestHash,
    });
    // Sanity: the default home now replays this id — the stale state
    // is real, not a no-op seed.
    const replay = await prepareTaskSubmission({
      home: defaultHome,
      requestId,
      payload: { provider: "chatgpt", prompt: "send once" },
    });
    assert.equal(replay.replay, true);
    assert.equal(replay.turnId, "stale-turn");

    // Run the command against an ISOLATED home: the stale record must
    // be invisible, so the handle is the plain six fields and the turn
    // is really created (a replay would skip createTurn).
    const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r41-nowait-"));
    try {
      const stdout = stream();
      const stderr = stream();
      let createCalls = 0;
      let submissionCalls = 0;
      const result = await runCdpCommand([
        "ask", "--provider", "chatgpt", "--prompt", "send once", "--request-id", "req-no-wait", "--no-wait", "--json",
      ], {
        home,
        stdout,
        stderr,
        ensureBroker: async () => ({ host: "127.0.0.1", port: 43210, token: "test" }),
        createTurn: async (_record, payload) => {
          createCalls += 1;
          assert.equal(payload.requestId, "req-no-wait");
          return { status: 202, json: { id: "turn-no-wait", requestId: "req-no-wait", state: "queued" } };
        },
        waitForSubmission: async ({ turnId }) => {
          submissionCalls += 1;
          return { id: turnId, state: "running", sendCommittedAt: 123 };
        },
        waitForTurn: async () => { throw new Error("waitForTurn must not be called"); },
        stageCdpResponse: async () => { throw new Error("staging must not be called"); },
      });
      assert.equal(result.code, 0);
      assert.deepEqual(result.result, {
        id: "turn-no-wait",
        requestId: "req-no-wait",
        state: "running",
        poll: "wfa read --task-id turn-no-wait",
        provider: "chatgpt",
        conversationUrl: null,
      });
      assert.deepEqual(Object.keys(JSON.parse(stdout.output)), ["id", "requestId", "state", "poll", "provider", "conversationUrl"]);
      assert.equal(createCalls, 1, "a replay would skip createTurn entirely");
      assert.equal(submissionCalls, 1);
      assert.equal(stderr.output, "");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  } finally {
    // The seeded record is removed even on failure, so this test never
    // leaves the stale state behind for the next run.
    await removeTaskRecord(defaultHome, requestId);
  }
});
