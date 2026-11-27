import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCdpTurn } from "../src/engines/cdp-engine.js";

// Round 13, item 4 (REPORT-98994776 §3 R1, §4.5): the page was verifiably
// in Task mode (任务 pressed=true, placeholder 描述任务) but the result
// JSON carried no geminiMode. The mode step had observed Task —
// applyGeminiMode returned step "already" — yet the turn ended
// send_unconfirmed and the failure path dropped the observation.
// These tests drive runCdpTurn with a stub CDP/driver (same pattern as
// tests/adapters-f1-f5.test.js); no live browser is touched.

// ---------------------------------------------------------------------------
// Engine harness (mock CDP + mock driver)
// ---------------------------------------------------------------------------

async function withTempDir(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-r13i4-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeEngineHarness({ toggleResult, stateResult } = {}) {
  const counters = { typed: 0, submitted: 0 };
  const evaluated = [];
  const cdp = {
    send: async (method, params = {}) => {
      if (method === "Runtime.evaluate") {
        const expression = String(params?.expression || "");
        evaluated.push(expression);
        if (expression === "window.location.href") return { result: { value: "" } };
        if (expression.includes("typedBeforeClick")) return { result: { value: toggleResult } };
        if (expression.includes("controlFound")) return { result: { value: stateResult } };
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
    waitForCompletion: async () => ({ status: "completed", reason: "completed", text: "answer", evidence: {} }),
  };
  const deps = {
    enforceCooldown: async () => {},
    skipTurnLock: true,
    pace: async () => 0,
    recordLastTurn: async () => {},
    recoverBrowser: async () => ({ action: "ADOPT", chrome: { pid: 1234, port: 9222 } }),
    connectCdp: async () => cdp,
    driver,
  };
  return { deps, counters, evaluated };
}

// The page is already in Task mode: the toggle reports step "already"
// (no click) and the state re-check confirms task, exactly as R1 saw it
// (任务 pressed=true, placeholder 描述任务).
function makeAlreadyTaskHarness() {
  return makeEngineHarness({
    toggleResult: {
      success: true, step: "already", mode: "task", typedBeforeClick: 0,
      placeholderVerified: true, placeholder: "描述任务",
    },
    stateResult: { mode: "task", pressed: true, controlFound: true, placeholder: "描述任务" },
  });
}

test("R13 item 4: page already in Task mode + SEND_UNCONFIRMED still records geminiMode", async () => {
  await withTempDir(async (home) => {
    const { deps, counters } = makeAlreadyTaskHarness();
    deps.driver.submitTurn = async () => {
      counters.submitted += 1;
      throw Object.assign(
        new Error("Send button clicked but no user turn appeared"),
        {
          code: "SEND_UNCONFIRMED",
          submitAttempts: ["click", "enter-fallback"],
          ackSamples: [{ userTurns: 0, editorEmpty: false, stopVisible: false }],
        }
      );
    };
    const result = await runCdpTurn({
      provider: "gemini", prompt: "run the checks", home, geminiMode: "task", deps,
    });
    assert.equal(result.status, "needs_human");
    assert.equal(result.reason, "send_unconfirmed");
    assert.equal(counters.submitted, 1);
    // The R1 defect: the failure path carried no mode at all.
    assert.equal(result.geminiMode, "task");
    assert.equal(result.evidence.geminiMode.mode, "task");
    assert.equal(result.evidence.geminiMode.already, true);
    assert.equal(result.evidence.geminiMode.step, "already");
    assert.equal(result.evidence.geminiMode.applied, false);
    assert.equal(result.evidence.geminiMode.placeholderVerified, true);
    // The existing failure evidence is untouched.
    assert.deepEqual(result.evidence.submitAttempts, ["click", "enter-fallback"]);
    assert.deepEqual(result.evidence.ackSamples, [{ userTurns: 0, editorEmpty: false, stopVisible: false }]);
    assert.equal("sendCommittedAt" in result, false);
  });
});

test("R13 item 4: page already in Task mode + attach failure still records geminiMode", async () => {
  await withTempDir(async (home) => {
    const { deps } = makeAlreadyTaskHarness();
    deps.driver.attachFiles = async () => {
      throw new Error("attachment upload failed");
    };
    const result = await runCdpTurn({
      provider: "gemini", prompt: "run the checks", home, geminiMode: "task",
      files: ["/tmp/d3-attachment-r1.txt"], deps,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "ATTACH_UPLOAD_FAILED");
    assert.equal(result.geminiMode, "task");
    assert.equal(result.evidence.geminiMode.mode, "task");
    assert.equal(result.evidence.geminiMode.already, true);
    assert.equal(result.evidence.geminiMode.step, "already");
  });
});
