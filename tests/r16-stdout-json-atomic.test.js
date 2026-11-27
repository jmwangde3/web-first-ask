import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCdpCommand } from "../src/engines/cdp-cli.js";

// Round 16, item 5 — round 15 (REPORT-e586357d) corrupted a captured ask2
// JSON: a `[cdp] cleanup:` line landed in the same capture as the JSON, so
// the file was not valid JSON while the broker record was intact. The
// failure needs the two streams merged into one capture (the round-15
// "写盘" capture, e.g. `> file 2>&1` or a harness that writes both streams
// to one file): process.stdout is asynchronous when redirected to a
// file/pipe while process.stderr is synchronous, so log bytes can land in
// the same byte stream as the JSON — ahead of it (the cleanup line, which
// is emitted on every completed one-off ask) or, for a large JSON still
// flushing through a pipe, in the middle of it (reproduced with a 200 KB
// payload: a post-JSON stderr line at byte 131153 of the JSON).
// These tests model the merged capture by passing ONE mock stream as both
// stdout and stderr and assert the captured output is exactly one JSON
// document. With the pre-fix code the first two tests fail: the shared
// stream holds the cleanup line plus the JSON and JSON.parse throws.

function createMockStream() {
  let content = "";
  return {
    write: (chunk) => {
      content += chunk;
      return true;
    },
    get output() {
      return content;
    },
  };
}

async function withHome(run) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r16-json-"));
  try {
    return await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const CHATGPT_ONE_OFF = "https://chatgpt.com/c/one-off-1";
const GEMINI_ONE_OFF = "https://gemini.google.com/app/abc123";

function mockCdpAsk({ turn, deleteCalls }) {
  const record = { instanceId: "test", pid: 1, port: 1 };
  return {
    record,
    ensureBroker: async () => record,
    createTurn: async (_record, _payload) => ({ status: 202, json: { id: "turn-1", state: "queued" } }),
    waitForTurn: async () => turn,
    waitForSubmission: async () => ({ ...turn, sendCommittedAt: 123 }),
    maybeRepoFallback: async () => ({ attempted: false }),
    stageCdpResponse: async () => ({ stageRoot: "/tmp/stage", manifestPath: "/tmp/stage/m.json", files: [] }),
    deleteOneOffConversation: async (args) => {
      deleteCalls.push(args);
      return { status: "deleted", provider: args.provider, conversationUrl: args.conversationUrl };
    },
    requestId: "req-r16-5",
  };
}

const COMPLETED_ONE_OFF_TURN = {
  id: "turn-1",
  state: "completed",
  text: "the answer",
  reason: null,
  provider: "chatgpt",
  conversationId: null,
  conversationUrl: CHATGPT_ONE_OFF,
  sendCommittedAt: 123,
};

test("R16 item 5: cdp ask --json stays valid JSON when stdout/stderr share one capture and cleanup deletes", async () => {
  await withHome(async (home) => {
    const deleteCalls = [];
    // One stream for both channels: the merged capture (`> file 2>&1`).
    const shared = createMockStream();
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hi", "--json"],
      { home, stdout: shared, stderr: shared, ...mockCdpAsk({ turn: COMPLETED_ONE_OFF_TURN, deleteCalls }) },
    );
    assert.equal(res.code, 0);
    assert.equal(deleteCalls.length, 1, "the delete itself still runs");
    assert.doesNotMatch(shared.output, /\[cdp\] cleanup/, "no log line may leak into the JSON capture");
    const parsed = JSON.parse(shared.output);
    assert.equal(parsed.status, "completed");
    assert.equal(parsed.cleanup.status, "deleted");
    assert.equal(parsed.cleanup.conversationUrl, CHATGPT_ONE_OFF);
  });
});

function fanoutResult(provider, conversationUrl) {
  return {
    provider,
    requestId: `req-r16-5:${provider}`,
    conversationId: null,
    turnId: `turn-${provider}`,
    status: "completed",
    reason: null,
    error: null,
    text: `Answer from ${provider}`,
    conversationUrl,
    sendCommittedAt: 123,
    elapsedMs: 1000,
    resultPath: null,
    attempts: [],
  };
}

test("R16 item 5: cdp ask --providers --json stays valid JSON when stdout/stderr share one capture and fan-out cleanup deletes", async () => {
  await withHome(async (home) => {
    const deleteCalls = [];
    const shared = createMockStream();
    const deps = {
      runCdpFanout: async () => ({
        runId: "fan-r16-5",
        runDir: "/tmp/fan-r16-5",
        state: "completed",
        promptSha256: "x",
        results: [fanoutResult("chatgpt", CHATGPT_ONE_OFF), fanoutResult("gemini", GEMINI_ONE_OFF)],
      }),
      stageCdpResponse: async () => ({ stageRoot: "/tmp/stage", manifestPath: "/tmp/stage/m.json", files: [] }),
      deleteOneOffConversation: async (args) => {
        deleteCalls.push(args);
        return { status: "deleted", provider: args.provider, conversationUrl: args.conversationUrl };
      },
      requestId: "req-r16-5",
    };
    const res = await runCdpCommand(
      ["ask", "--providers", "chatgpt,gemini", "--prompt", "hi", "--json"],
      { home, stdout: shared, stderr: shared, ...deps },
    );
    assert.equal(res.code, 0);
    assert.equal(deleteCalls.length, 2, "both one-off sessions still deleted");
    assert.doesNotMatch(shared.output, /\[cdp\] cleanup/, "no log line may leak into the JSON capture");
    const parsed = JSON.parse(shared.output);
    assert.deepEqual(parsed.results.map((r) => r.cleanup.status), ["deleted", "deleted"]);
  });
});

test("R16 item 5: cdp ask without --json still logs the auto-delete line on stderr", async () => {
  await withHome(async (home) => {
    const deleteCalls = [];
    const stdout = createMockStream();
    const stderr = createMockStream();
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hi"],
      { home, stdout, stderr, ...mockCdpAsk({ turn: COMPLETED_ONE_OFF_TURN, deleteCalls }) },
    );
    assert.equal(res.code, 0);
    assert.equal(deleteCalls.length, 1);
    assert.equal(res.result.cleanup.status, "deleted");
    assert.match(stderr.output, /auto-deleted one-off conversation/);
    assert.match(stderr.output, new RegExp(CHATGPT_ONE_OFF.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });
});
