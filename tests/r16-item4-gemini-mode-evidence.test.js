import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCdpTurn } from "../src/engines/cdp-engine.js";

// Round 16, item 4 (R15 live verification): `--gemini-mode chat` ran to
// `completed` with top-level `"geminiMode":"chat"`, but `evidence` had no
// `geminiMode` object (only userTurns/ackSamples/clickMechanism), so the
// mode switch could not be confirmed from evidence. Root cause: the
// chat-mode state read runs once, right after the editor is ready, and
// the Task control renders later — the read returns mode "unknown", the
// engine discards it, geminiModeResult stays null, and both the
// completion-path spread and withTerminalStatus skip the evidence fill.
// These tests drive runCdpTurn with a stub CDP/driver (same pattern as
// tests/r13-item4-gemini-mode.test.js); no live browser is touched.

// ---------------------------------------------------------------------------
// Engine harness (mock CDP + mock driver)
// ---------------------------------------------------------------------------

async function withTempDir(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-r16i4-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// stateQueue: values returned for successive buildGeminiModeStateJs reads
// (shifted per read; the last value repeats once the queue is empty).
// toggleResult: value returned for the buildTaskModeJs evaluate, as in the
// R13 harness. sleep is a no-op so the observe poll costs no wall time;
// sleepCalls counts how many poll intervals the engine waited.
function makeEngineHarness({ toggleResult = null, stateQueue = [] } = {}) {
  const counters = { typed: 0, submitted: 0, sleepCalls: 0, stateReads: 0 };
  const evaluated = [];
  const remaining = [...stateQueue];
  const lastState = stateQueue.length > 0 ? stateQueue[stateQueue.length - 1] : undefined;
  const cdp = {
    send: async (method, params = {}) => {
      if (method === "Runtime.evaluate") {
        const expression = String(params?.expression || "");
        evaluated.push(expression);
        if (expression === "window.location.href") return { result: { value: "" } };
        if (expression.includes("typedBeforeClick")) return { result: { value: toggleResult } };
        if (expression.includes("controlFound")) {
          counters.stateReads += 1;
          const value = remaining.length > 0 ? remaining.shift() : lastState;
          return { result: { value } };
        }
        return { result: { value: "" } };
      }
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
    typePrompt: async () => { counters.typed += 1; return { typedChars: 1, replacedChars: 0 }; },
    submitTurn: async () => { counters.submitted += 1; return { submittedAt: Date.now() }; },
    // Mirror the R15 live shape: completion evidence carries userTurns,
    // ACK samples and the click mechanism, but no geminiMode.
    waitForCompletion: async () => ({
      status: "completed",
      reason: "completed",
      text: "answer",
      evidence: {
        userTurns: 1,
        ackSamples: [{ userTurns: 1, editorEmpty: true, stopVisible: false }],
        clickMechanism: "trusted",
      },
    }),
  };
  const deps = {
    enforceCooldown: async () => {},
    skipTurnLock: true,
    pace: async () => 0,
    recordLastTurn: async () => {},
    recoverBrowser: async () => ({ action: "ADOPT", chrome: { pid: 1234, port: 9222 } }),
    connectCdp: async () => cdp,
    sleep: async () => { counters.sleepCalls += 1; },
    driver,
  };
  return { deps, counters, evaluated };
}

const unknownState = { mode: "unknown", pressed: null, controlFound: false, placeholder: null };
const chatState = { mode: "chat", pressed: false, controlFound: true, placeholder: "Ask Gemini" };

test("R16 item 4: chat completed, Task control rendering late is polled for and observed", async () => {
  await withTempDir(async (home) => {
    const { deps, counters } = makeEngineHarness({
      stateQueue: [unknownState, unknownState, chatState],
    });
    const result = await runCdpTurn({
      provider: "gemini", prompt: "hello", home, geminiMode: "chat", deps,
    });
    assert.equal(result.status, "completed");
    assert.equal(result.geminiMode, "chat");
    // The R15 defect: completed chat carried no evidence.geminiMode.
    assert.equal(result.evidence.geminiMode.mode, "chat");
    assert.equal(result.evidence.geminiMode.mode, result.geminiMode);
    assert.equal(result.evidence.geminiMode.step, "observed");
    assert.equal(result.evidence.geminiMode.already, true);
    assert.equal(result.evidence.geminiMode.applied, false);
    assert.equal(result.evidence.geminiMode.placeholder, "Ask Gemini");
    // The poll waited out the two "unknown" reads, then stopped.
    assert.equal(counters.stateReads, 3);
    assert.equal(counters.sleepCalls, 2);
    // The existing completion evidence is untouched.
    assert.equal(result.evidence.userTurns, 1);
    assert.equal(result.evidence.clickMechanism, "trusted");
    assert.deepEqual(result.evidence.ackSamples, [{ userTurns: 1, editorEmpty: true, stopVisible: false }]);
  });
});

test("R16 item 4: chat completed, Task control never appearing still records geminiMode", async () => {
  await withTempDir(async (home) => {
    const { deps, counters } = makeEngineHarness({
      stateQueue: [unknownState],
    });
    const result = await runCdpTurn({
      provider: "gemini", prompt: "hello", home, geminiMode: "chat", deps,
    });
    assert.equal(result.status, "completed");
    assert.equal(result.geminiMode, "chat");
    // No page observation was possible: the record is honest about it
    // (step "requested", already unknown) instead of claiming one, but
    // the mode is present and consistent with the top level.
    assert.equal(result.evidence.geminiMode.mode, "chat");
    assert.equal(result.evidence.geminiMode.mode, result.geminiMode);
    assert.equal(result.evidence.geminiMode.step, "requested");
    assert.equal(result.evidence.geminiMode.already, null);
    assert.equal(result.evidence.geminiMode.applied, false);
    assert.equal(result.evidence.geminiMode.placeholderVerified, false);
    assert.equal(result.evidence.geminiMode.placeholder, null);
    // The poll is bounded: 10 reads, 9 waits, then it stops.
    assert.equal(counters.stateReads, 10);
    assert.equal(counters.sleepCalls, 9);
    assert.equal(result.evidence.userTurns, 1);
  });
});

test("R16 item 4: chat completed, state read returning no object is not retried", async () => {
  await withTempDir(async (home) => {
    // The stub returns "" for the state read (no state object), as in
    // the cdp-attach-d3-f4 harness: the adapter cannot report on this
    // page, so polling would only spin.
    const { deps, counters } = makeEngineHarness({ stateQueue: [""] });
    const result = await runCdpTurn({
      provider: "gemini", prompt: "hello", home, geminiMode: "chat", deps,
    });
    assert.equal(result.status, "completed");
    assert.equal(result.geminiMode, "chat");
    assert.equal(result.evidence.geminiMode.mode, "chat");
    assert.equal(result.evidence.geminiMode.step, "requested");
    assert.equal(counters.stateReads, 1);
    assert.equal(counters.sleepCalls, 0);
  });
});

test("R16 item 4: task completed still records the observed task mode in evidence", async () => {
  await withTempDir(async (home) => {
    const { deps } = makeEngineHarness({
      toggleResult: {
        success: true, step: "already", mode: "task", typedBeforeClick: 0,
        placeholderVerified: true, placeholder: "Describe a task",
      },
      stateQueue: [{ mode: "task", pressed: true, controlFound: true, placeholder: "Describe a task" }],
    });
    const result = await runCdpTurn({
      provider: "gemini", prompt: "run the checks", home, geminiMode: "task", deps,
    });
    assert.equal(result.status, "completed");
    assert.equal(result.geminiMode, "task");
    assert.equal(result.evidence.geminiMode.mode, "task");
    assert.equal(result.evidence.geminiMode.mode, result.geminiMode);
    assert.equal(result.evidence.geminiMode.step, "already");
    assert.equal(result.evidence.geminiMode.already, true);
    assert.equal(result.evidence.geminiMode.applied, false);
    assert.equal(result.evidence.geminiMode.placeholderVerified, true);
  });
});

test("R16 item 4: chatgpt turn gains no geminiMode object in evidence", async () => {
  await withTempDir(async (home) => {
    const { deps } = makeEngineHarness({ stateQueue: [chatState] });
    const result = await runCdpTurn({
      provider: "chatgpt", prompt: "hello", home, geminiMode: "chat", deps,
    });
    assert.equal(result.status, "completed");
    // The engine top level still carries the resolved mode string (the
    // CLI gates it out for non-Gemini providers); the evidence object
    // must not gain one — the CLI copies evidence verbatim.
    assert.equal("geminiMode" in result.evidence, false);
    assert.equal(result.evidence.userTurns, 1);
  });
});
