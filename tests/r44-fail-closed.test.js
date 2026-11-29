import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readConversation } from "../src/engines/cdp-read.js";
import * as defaultDriver from "../src/browser/driver.js";

// ---------------------------------------------------------------------------
// R44/item 2 (N3 fail-closed) — contract settled from code BEFORE fixing:
//
// (A) N1 idempotent replay WINS for a COMPLETED task. The store check at
// the top of readConversation (cdp-read.js:350-353) returns directResult
// before any broker lookup, probe, recovery, connect, or tab logic, and
// the same check repeats at the top of the poll loop (:577-580).
// directResult is a pure object build (source: "result-store"); the
// result-store read is a pure file read. The fail-closed machinery
// (findMatchingTarget strictTarget, requireLiveTarget -> SESSION_TAB_MISSING)
// is only reachable once that check fails, and every test pinning it uses
// a NON-completed task (r36-task-protocol.test.js:358-387 state "running";
// r37-broker-read-tab-missing.test.js readResult null + state "running";
// r43-fanout-readback.test.js:305,330 readResult null + state "running").
// No test anywhere combined completed + non-empty text + gone bound tab;
// code decides that combination, and code says (A). Pinned below:
// completed + gone bound tab + broker down -> result-store, zero browser
// calls. The round-43 live expectation (SESSION_TAB_MISSING for a
// completed child) was wrong on that half; the TRUE fail-closed live case
// is a task with NO stored result + gone bound tab (already pinned).
//
// The only real gap under (A): a read that ENTERS the loop (no completed
// result yet, no bound target yet) may open a tab by URL to observe, and
// if the result lands before the next loop-top store check, the loop
// returns directResult and leaves that tab orphaned. The fix closes a
// tab this read opened when the loop's store check fires. A purely
// store-served read (completed at entry) can open no tab at all —
// pinned below. The observed r43 live tab (f949717667bd15bd, a NEW
// conversation id) cannot have come from any read path: reads navigate
// to the recorded conversationUrl, they never mint a conversation id;
// that id is the no-request-id trio replay round's session.
// No live browser: broker, targets, and page reads are stubbed.
// ---------------------------------------------------------------------------

async function withHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r44-fail-closed-"));
  try {
    return await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function makeCdp({ targets = [] } = {}) {
  const calls = [];
  const state = {
    targets: targets.map((target) => ({ ...target })),
    calls,
    closed: false,
    async send(method, params = {}, sessionId) {
      calls.push({ method, params, sessionId });
      if (method === "Target.getTargets") return { targetInfos: state.targets.map((target) => ({ ...target })) };
      if (method === "Target.attachToTarget") return { sessionId: `session-${params.targetId}` };
      if (method === "Target.createTarget") {
        const targetId = `created-${state.targets.length + 1}`;
        state.targets.push({ targetId, type: "page", url: params.url || "about:blank" });
        return { targetId };
      }
      if (method === "Target.closeTarget") return { success: true };
      return {};
    },
    close() { state.closed = true; },
  };
  return state;
}

test("R44/item 2 read: completed stored result + gone bound tab replays from the store, zero browser calls", async () => {
  await withHome(async (home) => {
    let recoveryCalls = 0;
    let connectCalls = 0;
    let listCalls = 0;
    let openCalls = 0;
    let attachCalls = 0;
    const result = await readConversation({
      home,
      taskId: "turn-complete-gone-tab",
      deps: {
        resultStore: {
          readResult: async () => ({
            turnId: "turn-complete-gone-tab",
            provider: "gemini",
            state: "completed",
            text: "Stored answer",
            conversationUrl: "https://gemini.google.com/app/2aa0fee1216bbf86",
            targetId: "target-gone",
          }),
        },
        discoverBroker: async () => { throw new Error("broker must not be consulted for a stored result"); },
        getTurn: async () => { throw new Error("broker must not be consulted for a stored result"); },
        recoverBrowser: async () => { recoveryCalls++; throw new Error("must not recover"); },
        connectCdp: async () => { connectCalls++; throw new Error("must not connect"); },
        driver: {
          listPageTargets: async () => { listCalls++; throw new Error("must not list targets"); },
          attachTab: async () => { attachCalls++; throw new Error("must not attach"); },
          openTab: async () => { openCalls++; throw new Error("must not open a tab"); },
          readTurnState: async () => { throw new Error("must not read page state"); },
        },
      },
    });

    assert.equal(result.status, "completed");
    assert.equal(result.text, "Stored answer");
    assert.equal(result.source, "result-store");
    assert.equal(recoveryCalls, 0);
    assert.equal(connectCalls, 0);
    assert.equal(listCalls, 0);
    assert.equal(openCalls, 0);
    assert.equal(attachCalls, 0);
  });
});

test("R44/item 2 read: result landing after this read opened a tab serves from the store and closes that tab", async () => {
  await withHome(async (home) => {
    const cdp = makeCdp({ targets: [] });
    let openCalls = 0;
    let readCalls = 0;
    const running = {
      turnId: "turn-lands-late",
      provider: "gemini",
      state: "running",
      text: "",
      conversationUrl: "https://gemini.google.com/app/2aa0fee1216bbf86",
    };
    const completed = {
      turnId: "turn-lands-late",
      provider: "gemini",
      state: "completed",
      text: "Final answer",
      conversationUrl: "https://gemini.google.com/app/2aa0fee1216bbf86",
    };
    const result = await readConversation({
      home,
      taskId: "turn-lands-late",
      wait: 30000,
      deps: {
        resultStore: {
          // Entry + first loop-top check: still running, so the read
          // proceeds to open a tab; second loop-top check: completed.
          readResult: async () => {
            readCalls++;
            return readCalls >= 3 ? completed : running;
          },
        },
        discoverBroker: async () => null,
        getTurn: async () => { throw new Error("broker must not be consulted"); },
        recoverBrowser: async () => ({ action: "ADOPT", chrome: { port: 9222 } }),
        connectCdp: async () => cdp,
        driver: {
          listPageTargets: defaultDriver.listPageTargets,
          attachTab: async () => { throw new Error("must not attach"); },
          openTab: async () => {
            openCalls++;
            return { targetId: "opened-tab", sessionId: "session-opened" };
          },
          readTurnState: async () => ({
            userTurns: 0, answerTurns: 0, answerText: "",
            answerActionsVisible: false, stopVisible: false,
            editorEmpty: true, loggedOut: false, pageError: null,
          }),
        },
        sleep: async () => {},
      },
    });

    assert.equal(result.status, "completed");
    assert.equal(result.text, "Final answer");
    assert.equal(result.source, "result-store");
    assert.equal(openCalls, 1);
    const closes = cdp.calls.filter((call) => call.method === "Target.closeTarget");
    assert.equal(closes.length, 1);
    assert.equal(closes[0].params.targetId, "opened-tab");
  });
});
