import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { installInputTrace, readInputTrace } from "../src/browser/driver.js";
import { runCdpTurn } from "../src/engines/cdp-engine.js";

// Round 65 (F10): the input-event trace for the work tab.
//
// Rounds 56 and 64 never obtained event-level samples (per-char
// keydown, mouse trajectory) because the only listener anyone attached
// was the local verifier's own probe script — it enumerated sessions
// before the work tab existed and attached to anchor/about:blank
// sessions, never the work tab. There was no product code that injected
// a listener at all. The fix installs the listener on the work tab's
// session right after openTab (Page.addScriptToEvaluateOnNewDocument
// for future documents + Runtime.evaluate for the current one) and
// reads the log back after submit into the terminal evidence. Opt-in
// via WFA_INPUT_TRACE=1 (or deps.inputTrace in tests); best-effort,
// zero impact when off.

const FAKE_LOG = {
  keydown: [{ t: 1, key: "a", code: "KeyA" }, { t: 2, key: "b", code: "KeyB" }],
  mousemove: [{ t: 3, x: 10, y: 20 }],
  mousedown: [{ t: 4, x: 10, y: 20, button: 0 }],
  mouseup: [{ t: 5, x: 10, y: 20, button: 0 }],
};

function makeRecordingCdp({ log = FAKE_LOG, throwOn = [] } = {}) {
  const calls = [];
  return {
    calls,
    send: async (method, params = {}, sessionId) => {
      calls.push({ method, params, sessionId });
      if (throwOn.includes(method)) throw new Error(`${method} failed`);
      if (method === "Runtime.evaluate") return { result: { value: log } };
      return {};
    },
    close() {},
  };
}

test("r65: installInputTrace injects the listener for future documents and the current one", async () => {
  const cdp = makeRecordingCdp({ log: null });
  assert.equal(await installInputTrace(cdp, "sess-1"), true);
  const addScript = cdp.calls.find((call) => call.method === "Page.addScriptToEvaluateOnNewDocument");
  assert.ok(addScript, "must register the listener for new documents");
  assert.equal(addScript.sessionId, "sess-1");
  assert.match(addScript.params.source, /__wfaInputLog/);
  // Idempotent: a second install on the same document is a no-op.
  assert.match(addScript.params.source, /if \(window\.__wfaInputLog\) return/);
  const evaluate = cdp.calls.find((call) => call.method === "Runtime.evaluate");
  assert.ok(evaluate, "must install on the already-loaded document too");
  assert.equal(evaluate.params.expression, addScript.params.source);
});

test("r65: installInputTrace never throws — a failed install is a silent no-op", async () => {
  const cdp = makeRecordingCdp({ throwOn: ["Page.addScriptToEvaluateOnNewDocument", "Runtime.evaluate"] });
  assert.equal(await installInputTrace(cdp, "sess-1"), false);
});

test("r65: readInputTrace returns counts and the event arrays", async () => {
  const cdp = makeRecordingCdp();
  const trace = await readInputTrace(cdp, "sess-1");
  assert.deepEqual(trace.counts, { keydown: 2, mousemove: 1, mousedown: 1, mouseup: 1 });
  assert.deepEqual(trace.keydown, FAKE_LOG.keydown);
  assert.deepEqual(trace.mousedown, FAKE_LOG.mousedown);
  assert.equal("mousemoveTruncated" in trace, false);
});

test("r65: readInputTrace returns null when no log is installed, and on evaluate failure", async () => {
  const absent = makeRecordingCdp({ log: null });
  assert.equal(await readInputTrace(absent, "sess-1"), null);
  const failing = makeRecordingCdp({ throwOn: ["Runtime.evaluate"] });
  assert.equal(await readInputTrace(failing, "sess-1"), null);
});

test("r65: readInputTrace keeps the mouse path compact past 200 samples", async () => {
  const moves = Array.from({ length: 500 }, (_, i) => ({ t: i, x: i, y: i }));
  const cdp = makeRecordingCdp({ log: { ...FAKE_LOG, mousemove: moves } });
  const trace = await readInputTrace(cdp, "sess-1");
  assert.equal(trace.counts.mousemove, 500);
  assert.equal(trace.mousemove.length, 200);
  assert.equal(trace.mousemove[0].x, 0);
  assert.equal(trace.mousemove[99].x, 99);
  assert.equal(trace.mousemove[100].x, 400);
  assert.equal(trace.mousemove[199].x, 499);
  assert.equal(trace.mousemoveTruncated, true);
});

// --- Engine wiring ---------------------------------------------------------

async function withTempDir(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-r65-input-trace-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runTurnWithTrace({ inputTrace, submitImpl } = {}) {
  const cdp = makeRecordingCdp();
  let result;
  await withTempDir(async (home) => {
    result = await runCdpTurn({
      provider: "chatgpt",
      prompt: "ab",
      home,
      deps: {
        ...(inputTrace ? { inputTrace: true } : {}),
        enforceCooldown: async () => {},
        skipTurnLock: true,
        pace: async () => 0,
        recoverBrowser: async () => ({ action: "ADOPT", chrome: { pid: 1234, port: 9222 } }),
        connectCdp: async () => cdp,
        driver: {
          // The real trace helpers: the engine falls back to null for a
          // driver that omits them (the codebase's partial-driver
          // pattern), so the mock must carry them explicitly.
          installInputTrace,
          readInputTrace,
          openTab: async () => ({ targetId: "target-1", sessionId: "session-1" }),
          waitForEditor: async () => true,
          readTurnState: async () => ({
            userTurns: 0, answerTurns: 0, answerText: "", stopVisible: false,
            editorEmpty: true, loggedOut: false, pageError: null,
          }),
          typePrompt: async () => ({ typedChars: 2, replacedChars: 0 }),
          submitTurn: submitImpl ?? (async () => ({
            submittedAt: Date.now(), ackSamples: [], clickMechanism: "trusted", method: "click",
          })),
          waitForCompletion: async () => ({ status: "completed", reason: "completed", text: "answer", evidence: {} }),
        },
      },
    });
  });
  return { result, cdp };
}

test("r65 engine: with the trace on, the completed turn's evidence carries the work-tab samples", async () => {
  const { result, cdp } = await runTurnWithTrace({ inputTrace: true });
  assert.equal(result.status, "completed");
  assert.ok(cdp.calls.some((call) => call.method === "Page.addScriptToEvaluateOnNewDocument"),
    "the listener must be installed on the work tab's session");
  assert.ok(result.evidence.inputTrace, "evidence must carry the input trace");
  assert.deepEqual(result.evidence.inputTrace.counts, { keydown: 2, mousemove: 1, mousedown: 1, mouseup: 1 });
  assert.deepEqual(result.evidence.inputTrace.keydown, FAKE_LOG.keydown);
});

test("r65 engine: with the trace off, nothing is installed and evidence carries no trace", async () => {
  const { result, cdp } = await runTurnWithTrace({});
  assert.equal(result.status, "completed");
  assert.equal(cdp.calls.some((call) => call.method === "Page.addScriptToEvaluateOnNewDocument"), false);
  assert.equal("inputTrace" in (result.evidence || {}), false);
});

test("r65 engine: a send_unconfirmed turn still carries the trace — its samples settle the ACK question", async () => {
  const submitErr = new Error("send not confirmed");
  submitErr.code = "SEND_UNCONFIRMED";
  submitErr.ackSamples = [];
  const { result } = await runTurnWithTrace({
    inputTrace: true,
    submitImpl: async () => { throw submitErr; },
  });
  assert.equal(result.status, "needs_human");
  assert.equal(result.reason, "send_unconfirmed");
  assert.ok(result.evidence.inputTrace, "the unconfirmed evidence must carry the input trace");
  assert.equal(result.evidence.inputTrace.counts.keydown, 2);
});
