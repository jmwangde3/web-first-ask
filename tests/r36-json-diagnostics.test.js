import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { runBrokerCommand } from "../src/broker/cli.js";

// ---------------------------------------------------------------------------
// R36/item 4a — --json output stays one valid JSON document in a merged
// capture.
//
// Round 16 fixed the two known causes (atomic single stdout write; the
// `[cdp] cleanup:` line suppressed in --json mode) but left a documented
// residual hazard: other stderr diagnostics emitted during a --json run
// (code-task, cooldown, repo-fallback, stage-skipped, 40-turn warnings)
// still land in a merged capture. This round closes it for the ask path:
// every such line is either already in the JSON payload (repoFallback,
// codeTask, cleanup, evidence.conversationWarning, sendCommittedAt) or
// recorded into it (stageError), so the stderr line is suppressed in
// --json mode. The broker side gets the same treatment: `wfa broker ask
// --wait --json` used to print the turn JSON with a plain stdout.write
// and then emit `[broker] code-task:` / `[broker] cleanup:` lines after
// it, so a merged capture held trailing garbage after the document; it
// now prints exactly one final document (turn + codeTask + cleanup)
// with an atomic write, and a timeout in --json mode is a JSON error
// document instead of a bare stderr line.
// These tests model the merged capture by passing ONE mock stream as
// both stdout and stderr and assert the captured output is exactly one
// JSON document. No test here touches a live browser.
// ---------------------------------------------------------------------------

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
    clear() {
      content = "";
    },
  };
}

async function withHome(run) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r36-json-"));
  try {
    return await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const ONE_OFF_URL = "https://chatgpt.com/c/one-off-1";

function mockCdpAsk({ turn, fallback = null, stageThrows = false } = {}) {
  const record = { instanceId: "test", pid: 1, port: 1 };
  const deleteCalls = [];
  return {
    deleteCalls,
    deps: {
      record,
      ensureBroker: async () => record,
      createTurn: async (_record, _payload) => ({ status: 202, json: { id: "turn-1", state: "queued" } }),
      waitForTurn: async ({ onProgress } = {}) => {
        if (typeof onProgress === "function") {
          onProgress({ cooldownWaitMs: 5000, cooldownWaitAt: "t1" });
        }
        return turn;
      },
      waitForSubmission: async () => ({ ...turn, sendCommittedAt: 123 }),
      maybeRepoFallback: async () => fallback ?? { attempted: false },
      stageCdpResponse: async () => {
        if (stageThrows) {
          const error = new Error("stage failed");
          error.code = "STAGE_FAILED";
          throw error;
        }
        return { stageRoot: "/tmp/stage", manifestPath: "/tmp/stage/m.json", files: [] };
      },
      deleteOneOffConversation: async (args) => {
        deleteCalls.push(args);
        return { status: "deleted", provider: args.provider, conversationUrl: args.conversationUrl };
      },
      requestId: "req-r36-4a",
    },
  };
}

const FALLBACK_TURN = {
  id: "turn-fb",
  state: "completed",
  text: "bundled answer",
  reason: null,
  provider: "chatgpt",
  conversationId: null,
  conversationUrl: ONE_OFF_URL,
  sendCommittedAt: 456,
  evidence: { conversationWarning: "CONVERSATION_40_TURNS", conversationTurns: 40 },
};

test("R36/item 4a cdp ask --json: stage skip + repo fallback + cooldown + 40-turn warning stay out of the merged capture", async () => {
  await withHome(async (home) => {
    const { deps, deleteCalls } = mockCdpAsk({
      turn: { ...FALLBACK_TURN, id: "turn-1", text: "REPO_UNREADABLE" },
      fallback: {
        attempted: true,
        decision: { transport: "zip", newRequestId: "req-fb" },
        fallbackTurn: FALLBACK_TURN,
      },
      stageThrows: true,
    });
    const shared = createMockStream();
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hi", "--json"],
      { home, stdout: shared, stderr: shared, ...deps },
    );
    assert.equal(res.code, 0);
    assert.equal(deleteCalls.length, 1, "the delete itself still runs");
    assert.doesNotMatch(shared.output, /\[cdp\]/, "no diagnostic line may leak into the JSON capture");
    const parsed = JSON.parse(shared.output);
    assert.equal(parsed.status, "completed");
    assert.equal(parsed.stageError, "STAGE_FAILED");
    assert.equal(parsed.repoFallback.action, "retry-with-bundle");
    assert.equal(parsed.repoFallback.newRequestId, "req-fb");
    assert.equal(parsed.cleanup.status, "deleted");
  });
});

test("R36/item 4a cdp ask human mode: the same diagnostics ARE emitted on stderr", async () => {
  await withHome(async (home) => {
    const { deps } = mockCdpAsk({
      turn: { ...FALLBACK_TURN, id: "turn-1", text: "REPO_UNREADABLE" },
      fallback: {
        attempted: true,
        decision: { transport: "zip", newRequestId: "req-fb" },
        fallbackTurn: FALLBACK_TURN,
      },
      stageThrows: true,
    });
    const stdout = createMockStream();
    const stderr = createMockStream();
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hi"],
      { home, stdout, stderr, ...deps },
    );
    assert.equal(res.code, 0);
    assert.match(stderr.output, /\[cdp\] repo fallback:/);
    assert.match(stderr.output, /\[cdp\] stage skipped: STAGE_FAILED/);
    assert.match(stderr.output, /\[cdp\] waiting 5\.0s for the provider interval/);
    assert.match(stderr.output, /\[cdp\] warning: conversation reached 40 turns/);
  });
});

test("R36/item 4a cdp ask --json: failed turn with sendCommittedAt emits no warning lines", async () => {
  await withHome(async (home) => {
    const { deps } = mockCdpAsk({
      turn: {
        id: "turn-1",
        state: "failed",
        text: "",
        reason: "cancelled",
        provider: "chatgpt",
        conversationId: null,
        conversationUrl: ONE_OFF_URL,
        sendCommittedAt: 123,
        evidence: { conversationWarning: "CONVERSATION_40_TURNS", conversationTurns: 41 },
      },
    });
    const shared = createMockStream();
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hi", "--json"],
      { home, stdout: shared, stderr: shared, ...deps },
    );
    assert.equal(res.code, 1);
    assert.doesNotMatch(shared.output, /\[cdp\] warning/);
    const parsed = JSON.parse(shared.output);
    assert.equal(parsed.status, "failed");
    assert.equal(parsed.sendCommittedAt, 123);
  });
});

test("R36/item 4a cdp ask --json: code-task lines are suppressed, codeTask stays in the JSON", async () => {
  await withHome(async (home) => {
    const { deps } = mockCdpAsk({
      turn: {
        id: "turn-1",
        state: "completed",
        text: "done",
        reason: null,
        provider: "chatgpt",
        conversationId: null,
        conversationUrl: ONE_OFF_URL,
        sendCommittedAt: 123,
        evidence: null,
      },
    });
    deps.prepareCodeTask = async () => ({
      archiveFile: "/tmp/.wfa/repo-abcdef012345678.txt",
      archiveName: "repo-abcdef012345678.txt",
      format: "text",
      head: "abcdef012345",
      branch: "muse",
      dirty: false,
      stats: { files: 3, textBytes: 100 },
      warnings: ["big bundle"],
    });
    deps.buildCodeTaskInstructions = () => "Verify the attached working tree.";
    deps.codeTaskVerification = () => "npm test";
    const shared = createMockStream();
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hi", "--code-task", "--json"],
      { home, stdout: shared, stderr: shared, ...deps },
    );
    assert.equal(res.code, 0);
    assert.doesNotMatch(shared.output, /\[cdp\] code-task:/);
    const parsed = JSON.parse(shared.output);
    assert.equal(parsed.codeTask.format, "text");
    assert.deepEqual(parsed.codeTask.warnings, ["big bundle"]);
  });
});

test("R36/item 4a cdp ask --providers --json: fan-out stage skip stays out of the merged capture", async () => {
  await withHome(async (home) => {
    const shared = createMockStream();
    const res = await runCdpCommand(
      ["ask", "--providers", "chatgpt,gemini", "--prompt", "hi", "--json"],
      {
        home,
        stdout: shared,
        stderr: shared,
        runCdpFanout: async () => ({
          runId: "fan-r36-4a",
          runDir: "/tmp/fan-r36-4a",
          state: "completed",
          promptSha256: "x",
          results: [
            {
              provider: "chatgpt", requestId: "req:chatgpt", conversationId: null,
              turnId: "turn-chatgpt", status: "completed", reason: null, error: null,
              text: "Answer from chatgpt", conversationUrl: ONE_OFF_URL,
              sendCommittedAt: 123, elapsedMs: 1000, resultPath: null, attempts: [],
            },
          ],
        }),
        stageCdpResponse: async () => {
          const error = new Error("stage failed");
          error.code = "STAGE_FAILED";
          throw error;
        },
        deleteOneOffConversation: async (args) => (
          { status: "deleted", provider: args.provider, conversationUrl: args.conversationUrl }
        ),
        requestId: "req-r36-4a",
      },
    );
    assert.equal(res.code, 0);
    assert.doesNotMatch(shared.output, /\[cdp\] stage skipped/);
    const parsed = JSON.parse(shared.output);
    assert.equal(parsed.results[0].stageError, "STAGE_FAILED");
    assert.equal(parsed.results[0].cleanup.status, "deleted");
  });
});

function mockBrokerAsk({ turn, timeout = false } = {}) {
  const record = { host: "127.0.0.1", port: 5050, token: "test-token" };
  const deleteCalls = [];
  return {
    deleteCalls,
    deps: {
      ensureBroker: async () => record,
      createTurn: async () => ({ status: 202, json: { id: "turn-wait-1", state: "accepted" } }),
      waitForTurn: async () => {
        if (timeout) {
          const error = new Error("turn timed out");
          error.code = "TIMEOUT";
          throw error;
        }
        return turn;
      },
      deleteOneOffConversation: async (args) => {
        deleteCalls.push(args);
        return { status: "deleted", provider: args.provider, conversationUrl: args.conversationUrl };
      },
      prepareCodeTask: async () => ({
        archiveFile: "/tmp/.wfa/repo-abcdef012345678.txt",
        archiveName: "repo-abcdef012345678.txt",
        format: "text",
        head: "abcdef012345",
        branch: "muse",
        dirty: false,
        stats: { files: 3, textBytes: 100 },
        warnings: [],
      }),
      buildCodeTaskInstructions: () => "Verify the attached working tree.",
      codeTaskVerification: () => "npm test",
    },
  };
}

test("R36/item 4a broker ask --wait --json: one document carrying turn + codeTask + cleanup", async () => {
  await withHome(async (home) => {
    const { deps, deleteCalls } = mockBrokerAsk({
      turn: {
        id: "turn-wait-1",
        state: "completed",
        text: "the answer",
        reason: null,
        provider: "chatgpt",
        conversationUrl: ONE_OFF_URL,
        sendCommittedAt: 123,
      },
    });
    const shared = createMockStream();
    const res = await runBrokerCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hi", "--wait", "--code-task", "--json"],
      { home, stdout: shared, stderr: shared, ...deps },
    );
    assert.equal(res.code, 0);
    assert.equal(deleteCalls.length, 1, "the auto-cleanup still runs");
    assert.doesNotMatch(shared.output, /\[broker\]/, "no diagnostic line may leak into the JSON capture");
    const parsed = JSON.parse(shared.output);
    assert.equal(parsed.state, "completed");
    assert.equal(parsed.text, "the answer");
    assert.equal(parsed.codeTask.format, "text");
    assert.equal(parsed.cleanup.status, "deleted");
    assert.equal(parsed.cleanup.conversationUrl, ONE_OFF_URL);
  });
});

test("R36/item 4a broker ask --wait --json: timeout is a JSON error document, not a bare stderr line", async () => {
  await withHome(async (home) => {
    const { deps } = mockBrokerAsk({ timeout: true });
    const shared = createMockStream();
    const res = await runBrokerCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hi", "--wait", "--json"],
      { home, stdout: shared, stderr: shared, ...deps },
    );
    assert.equal(res.code, 1);
    const parsed = JSON.parse(shared.output);
    assert.equal(parsed.error, "TIMEOUT");
    assert.equal(parsed.turnId, "turn-wait-1");
  });
});

test("R36/item 4a broker ask --wait human mode: answer text on stdout, cleanup line on stderr", async () => {
  await withHome(async (home) => {
    const { deps } = mockBrokerAsk({
      turn: {
        id: "turn-wait-1",
        state: "completed",
        text: "the answer",
        reason: null,
        provider: "chatgpt",
        conversationUrl: ONE_OFF_URL,
        sendCommittedAt: 123,
      },
    });
    const stdout = createMockStream();
    const stderr = createMockStream();
    const res = await runBrokerCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hi", "--wait"],
      { home, stdout, stderr, ...deps },
    );
    assert.equal(res.code, 0);
    assert.equal(stdout.output, "the answer\n");
    assert.match(stderr.output, /\[broker\] cleanup: auto-deleted one-off conversation/);
  });
});
