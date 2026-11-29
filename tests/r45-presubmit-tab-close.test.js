import test from "node:test";
import assert from "node:assert/strict";
import { runCdpTurn } from "../src/engines/cdp-engine.js";
import { resetStaggerQueues } from "../src/browser/stagger.js";

// ---------------------------------------------------------------------------
// R45/item 13 — a turn that never submitted leaks its blank work tab.
// Before: runCdpTurn's finally closed only the CDP connection; the N2
// retention comment said retention was unconditional, and no
// Target.closeTarget existed anywhere in the turn path. After: the
// finally closes the work tab when the turn never reached the submit
// step (EDITOR_NOT_FOUND, ATTACH_UPLOAD_FAILED, PROMPT_NOT_TYPED);
// a turn that submitted — or entered submit, so the outcome is
// uncertain (SEND_UNCONFIRMED) — keeps its tab. A failed close never
// fails the turn's error reporting.
// No live browser: driver and CDP are stubbed; closeTarget calls are
// recorded on the mock.
// ---------------------------------------------------------------------------

test.beforeEach(() => resetStaggerQueues());

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function harness({ driverOverrides = {}, closeTargetThrows = false } = {}) {
  let now = 10000;
  const cdpCalls = [];
  const cdp = {
    url: "https://chatgpt.com/",
    calls: cdpCalls,
    async send(method, params = {}, sessionId) {
      cdpCalls.push({ method, params, sessionId });
      if (method === "Target.closeTarget") {
        if (closeTargetThrows) throw new Error("target already gone");
        return { success: true };
      }
      if (method === "Runtime.evaluate") return { result: { value: this.url } };
      return {};
    },
    close() {},
  };
  const deps = {
    adapters: { chatgpt: { id: "chatgpt", url: "https://chatgpt.com/" } },
    recoverBrowser: async () => ({ action: "ADOPT", chrome: { port: 9222 } }),
    connectCdp: async () => cdp,
    driver: {
      async openTab(c, url) { c.url = url; return { targetId: "work-tab", sessionId: "session" }; },
      async waitForEditor() {},
      async readTurnState() { return { userTurns: 1, answerTurns: 1, answerText: "old" }; },
      async typePrompt() { return { typedChars: 1, replacedChars: 0 }; },
      async submitTurn(c) { if (c.url === "https://chatgpt.com/") c.url = "https://chatgpt.com/c/new-123"; },
      async waitForCompletion() { return { status: "completed", text: "ok" }; },
      ...driverOverrides,
    },
    conversationStore: {
      async loadSession() { return null; },
      async saveSession() {},
    },
    skipTurnLock: true,
    enforceCooldown: async () => {},
    recordLastTurn: async () => {},
    pace: async () => {},
    onSendIntent: async () => {},
    // The composer capture on PROMPT_NOT_TYPED writes a file; keep the
    // test hermetic by making the capture itself fail (best-effort).
    captureComposerState: async () => { throw new Error("no capture in test"); },
    staggerNow: () => now,
    staggerSleep: async (ms) => { now += ms; },
    random: () => 0.5,
  };
  const run = (overrides = {}) => runCdpTurn({
    provider: "chatgpt", prompt: "hello", minIntervalMs: 0, deps, ...overrides,
  });
  const closes = () => cdpCalls.filter((call) => call.method === "Target.closeTarget");
  return { run, closes };
}

test("R45/item 13 EDITOR_NOT_FOUND closes the blank work tab", async () => {
  const { run, closes } = harness({
    driverOverrides: {
      async waitForEditor() { throw codedError("EDITOR_NOT_FOUND", "editor not found"); },
    },
  });
  const result = await run();
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "editor_not_found");
  assert.equal(closes().length, 1);
  assert.equal(closes()[0].params.targetId, "work-tab");
});

test("R45/item 13 ATTACH_UPLOAD_FAILED closes the blank work tab", async () => {
  const { run, closes } = harness({
    driverOverrides: {
      async attachFiles() { throw codedError("ATTACH_UPLOAD_FAILED", "chip never appeared"); },
    },
  });
  const result = await run({ files: ["/tmp/a.txt"] });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "ATTACH_UPLOAD_FAILED");
  assert.equal(closes().length, 1);
  assert.equal(closes()[0].params.targetId, "work-tab");
});

test("R45/item 13 PROMPT_NOT_TYPED closes the blank work tab", async () => {
  const { run, closes } = harness({
    driverOverrides: {
      async typePrompt() { throw codedError("PROMPT_NOT_TYPED", "typed text did not land"); },
    },
  });
  const result = await run();
  assert.equal(result.status, "needs_human");
  assert.equal(result.reason, "prompt_not_typed");
  assert.equal(closes().length, 1);
  assert.equal(closes()[0].params.targetId, "work-tab");
});

test("R45/item 13 completed turn keeps its work tab (N2 retention unchanged)", async () => {
  const { run, closes } = harness();
  const result = await run();
  assert.equal(result.status, "completed");
  assert.equal(result.text, "ok");
  assert.equal(closes().length, 0);
});

test("R45/item 13 SEND_UNCONFIRMED keeps the tab: the send may have happened", async () => {
  const { run, closes } = harness({
    driverOverrides: {
      async submitTurn() { throw codedError("SEND_UNCONFIRMED", "no ACK after click"); },
    },
  });
  const result = await run();
  assert.equal(result.status, "needs_human");
  assert.equal(result.reason, "send_unconfirmed");
  assert.equal(closes().length, 0);
});

test("R45/item 13 a failing tab close never fails the turn's error reporting", async () => {
  const { run, closes } = harness({
    driverOverrides: {
      async waitForEditor() { throw codedError("EDITOR_NOT_FOUND", "editor not found"); },
    },
    closeTargetThrows: true,
  });
  const result = await run();
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "editor_not_found");
  assert.equal(closes().length, 1);
});
