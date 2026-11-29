import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCdpTurn } from "../src/engines/cdp-engine.js";

// ---------------------------------------------------------------------------
// R41/item 1b — the double-turn question: R40 live had userTurns=2 with
// baseline 0 and no retry, and the code reading settles the only
// in-process second-submit path — submitTurn's Enter fallback firing
// after a click whose landing the ACK poll missed (submitTurn is called
// exactly once per turn; the broker/engine never re-submit). The
// terminal evidence already carried ackSamples + clickMechanism but not
// WHICH submit path ran, so the next round could not tell "click only"
// from "click + Enter". submitTurn's method ("click" | "enter-fallback"
// | "enter") is now carried as submitMethod. These tests drive
// runCdpTurn with a stub driver (same pattern as
// tests/r16-item4-gemini-mode-evidence.test.js); no live browser.
// ---------------------------------------------------------------------------

async function withTempDir(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-r41-submit-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeHarness({ submitResult }) {
  const cdp = {
    send: async (method, params = {}) => {
      if (method === "Runtime.evaluate") return { result: { value: "" } };
      return {};
    },
    close() {},
  };
  const driver = {
    openTab: async () => ({ targetId: "target-1", sessionId: "session-1" }),
    waitForEditor: async () => true,
    readTurnState: async () => ({
      userTurns: 0, answerTurns: 0, answerText: "", stopVisible: false,
      editorEmpty: true, loggedOut: false, pageError: null,
    }),
    waitForComposerReady: async () => ({ ok: true, status: "ready" }),
    typePrompt: async () => ({ typedChars: 1, replacedChars: 0 }),
    submitTurn: async () => submitResult,
    waitForCompletion: async () => ({
      status: "completed",
      reason: "completed",
      text: "answer",
      evidence: { userTurns: 1 },
    }),
  };
  const deps = {
    enforceCooldown: async () => {},
    skipTurnLock: true,
    pace: async () => 0,
    recordLastTurn: async () => {},
    recoverBrowser: async () => ({ action: "ADOPT", chrome: { pid: 1234, port: 9222 } }),
    connectCdp: async () => cdp,
    sleep: async () => {},
    driver,
  };
  return { deps };
}

test("R41/item 1b: submitMethod 'enter-fallback' reaches the terminal evidence", async () => {
  await withTempDir(async (home) => {
    const { deps } = makeHarness({
      submitResult: {
        submittedAt: Date.now(),
        method: "enter-fallback",
        ackSamples: [{ userTurns: 0, editorEmpty: false, stopVisible: false }],
        clickMechanism: "trusted",
      },
    });
    const result = await runCdpTurn({ provider: "chatgpt", prompt: "hello", home, deps });
    assert.equal(result.status, "completed");
    assert.equal(result.evidence.submitMethod, "enter-fallback");
    assert.equal(result.evidence.clickMechanism, "trusted");
    assert.deepEqual(result.evidence.ackSamples, [{ userTurns: 0, editorEmpty: false, stopVisible: false }]);
  });
});

test("R41/item 1b: submitMethod 'click' reaches the terminal evidence", async () => {
  await withTempDir(async (home) => {
    const { deps } = makeHarness({
      submitResult: { submittedAt: Date.now(), method: "click", clickMechanism: "trusted" },
    });
    const result = await runCdpTurn({ provider: "chatgpt", prompt: "hello", home, deps });
    assert.equal(result.status, "completed");
    assert.equal(result.evidence.submitMethod, "click");
  });
});

test("R41/item 1b: a submitTurn without a method mints no submitMethod key", async () => {
  await withTempDir(async (home) => {
    const { deps } = makeHarness({
      submitResult: { submittedAt: Date.now() },
    });
    const result = await runCdpTurn({ provider: "chatgpt", prompt: "hello", home, deps });
    assert.equal(result.status, "completed");
    assert.equal("submitMethod" in result.evidence, false);
  });
});
