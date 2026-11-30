import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  bindTaskTarget,
  completeTaskSubmission,
  hashTaskPayload,
  prepareTaskSubmission,
  readTaskRecord,
  requireLiveTarget,
} from "../src/task-protocol.js";
import { computeRequestHash } from "../src/broker/server.js";

async function withHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-task-protocol-"));
  try { await fn(home); } finally { await rm(home, { recursive: true, force: true }); }
}

const payload = {
  provider: "gemini",
  prompt: "PRIVATE_PROMPT_CONTENT",
  conversationId: null,
  mode: "background",
  settleMs: 12000,
  stallTimeoutMs: 420000,
  hardTimeoutMs: 900000,
  minIntervalMs: 0,
  geminiMode: "task",
  downloadDir: null,
  files: [],
};

test("task payload fingerprint agrees with the broker and stores no prompt body", async () => {
  await withHome(async (home) => {
    const requestHash = hashTaskPayload(payload);
    const brokerHash = computeRequestHash(payload, createHash("sha256").update(payload.prompt).digest("hex"));
    assert.equal(requestHash, brokerHash);

    const prepared = await prepareTaskSubmission({ home, requestId: "same-request", payload });
    assert.equal(prepared.replay, false);
    const record = await readTaskRecord(home, "same-request");
    assert.equal(record.requestHash, requestHash);
    assert.equal(record.turnId, null);

    const files = await readdir(path.join(home, "tasks"));
    assert.equal(files.length, 1);
    const raw = await readFile(path.join(home, "tasks", files[0]), "utf8");
    assert.equal(raw.includes(payload.prompt), false);
    assert.equal(raw.includes("promptPreview"), false);
  });
});

test("same request id and payload replay the existing turn; changed payload conflicts", async () => {
  await withHome(async (home) => {
    await prepareTaskSubmission({ home, requestId: "replay-id", payload });
    const prepared = await prepareTaskSubmission({ home, requestId: "replay-id", payload });
    assert.deepEqual(prepared, {
      replay: true,
      turnId: null,
      requestHash: hashTaskPayload(payload),
    });

    await completeTaskSubmission({
      home,
      requestId: "replay-id",
      turnId: "turn-123",
      requestHash: hashTaskPayload(payload),
    });
    const replay = await prepareTaskSubmission({ home, requestId: "replay-id", payload });
    assert.equal(replay.replay, true);
    assert.equal(replay.turnId, "turn-123");

    await assert.rejects(
      prepareTaskSubmission({ home, requestId: "replay-id", payload: { ...payload, geminiMode: "chat" } }),
      (error) => error?.code === "REQUEST_ID_CONFLICT",
    );
  });
});

test("task target binding is immutable to another turn and read requires the exact live target", async () => {
  await withHome(async (home) => {
    await prepareTaskSubmission({ home, requestId: "bind-id", payload });
    await completeTaskSubmission({ home, requestId: "bind-id", turnId: "turn-a", requestHash: hashTaskPayload(payload) });
    const bound = await bindTaskTarget({
      home,
      requestId: "bind-id",
      turnId: "turn-a",
      targetId: "target-a",
      conversationUrl: "https://gemini.google.com/app/conversation-a",
    });
    assert.equal(bound.targetId, "target-a");
    assert.equal(requireLiveTarget([{ targetId: "target-a" }], "target-a"), true);
    assert.throws(() => requireLiveTarget([{ targetId: "target-b" }], "target-a"), (error) => error?.code === "SESSION_TAB_MISSING");

    const unchanged = await bindTaskTarget({ home, requestId: "bind-id", turnId: "turn-b", targetId: "target-b" });
    assert.equal(unchanged.turnId, "turn-a");
    assert.equal(unchanged.targetId, "target-a");
  });
});
