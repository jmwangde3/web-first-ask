import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readConversation } from "../src/engines/cdp-read.js";

// ---------------------------------------------------------------------------
// R37/item 3 (N1) — broker-mediated read must report a gone bound tab as
// tab_missing / SESSION_TAB_MISSING, not BROKER_UNREACHABLE.
//
// R36 live: a no-wait turn's tab was closed, then `wfa read --task-id`
// returned BROKER_UNREACHABLE (submissionState=committed,
// safeToResend=false). The fail-closed check (requireLiveTarget,
// cdp-read.js:585 in the direct-CDP read) never ran: the throwing
// getTurn — or a broker that is not running — pre-empts it. The fix
// probes the bound tab from the local turn record before either
// BROKER_UNREACHABLE throw. The probe lists targets only; it opens no
// new tab. Unprovable cases (no bound tab, tab still alive, probe
// error) keep the old BROKER_UNREACHABLE behavior.
// ---------------------------------------------------------------------------

const tempHome = () => mkdtemp(path.join(os.tmpdir(), "wfa-r37-tab-missing-"));
const TURN_ID = "00000000-0000-4000-8000-000000000301";
const RECORD = { host: "127.0.0.1", port: 41999, token: "tok" };
const BOUND = { targetId: "target-gone", conversationUrl: "https://chatgpt.com/c/abc" };

function timeoutError() {
  return Object.assign(new Error("timeout"), { code: "BROKER_TIMEOUT" });
}

// Persisted turn of a no-wait submission: committed, bound to a tab.
function persistedTurn(overrides = {}) {
  return {
    id: TURN_ID,
    provider: "chatgpt",
    state: "running",
    targetId: BOUND.targetId,
    conversationUrl: BOUND.conversationUrl,
    ...overrides,
  };
}

function baseDeps(overrides = {}) {
  return {
    resultStore: { readResult: async () => null },
    turnStore: { readTurn: async () => persistedTurn() },
    journal: { readCommit: async () => null },
    discoverBroker: async () => RECORD,
    getTurn: async () => { throw timeoutError(); },
    // diagnoseBrokerUnreachable must never run on the tab_missing path.
    probeLivePage: async () => {
      throw new Error("diagnosis must not run when the tab is provably gone");
    },
    ...overrides,
  };
}

// Probe CDP: recover returns a live browser, listPageTargets returns the
// given targets, close must be called by the probe itself.
function probeCdp(targets, tracker) {
  return {
    recoverBrowser: async () => {
      tracker.recoverCalls = (tracker.recoverCalls ?? 0) + 1;
      return { chrome: { port: 9222 } };
    },
    connectCdp: async (port) => {
      tracker.connectPort = port;
      return {
        close: () => { tracker.closed = true; },
      };
    },
    driver: {
      listPageTargets: async () => {
        tracker.listCalls = (tracker.listCalls ?? 0) + 1;
        return targets;
      },
    },
  };
}

test("R37/item 3 N1: throwing getTurn + gone bound tab -> tab_missing, no diagnosis", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const tracker = {};
  const result = await readConversation({
    home,
    taskId: TURN_ID,
    deps: baseDeps(probeCdp(
      [{ targetId: "target-other", url: "https://chatgpt.com/" }],
      tracker,
    )),
  });
  assert.equal(result.status, "tab_missing");
  assert.equal(result.state, "tab_missing");
  assert.equal(result.reason, "SESSION_TAB_MISSING");
  assert.equal(result.taskId, TURN_ID);
  assert.equal(result.targetId, BOUND.targetId);
  assert.equal(result.conversationUrl, BOUND.conversationUrl);
  assert.equal(result.text, "");
  // The probe listed targets once, connected to the recovered browser,
  // and closed its own connection; it opened no new tab.
  assert.equal(tracker.recoverCalls, 1);
  assert.equal(tracker.connectPort, 9222);
  assert.equal(tracker.listCalls, 1);
  assert.equal(tracker.closed, true);
});

test("R37/item 3 N1: broker not running + gone bound tab -> tab_missing", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const tracker = {};
  let getTurnCalls = 0;
  const result = await readConversation({
    home,
    taskId: TURN_ID,
    deps: baseDeps({
      discoverBroker: async () => null,
      getTurn: async () => { getTurnCalls += 1; throw timeoutError(); },
      ...probeCdp([], tracker),
    }),
  });
  assert.equal(result.status, "tab_missing");
  assert.equal(result.reason, "SESSION_TAB_MISSING");
  assert.equal(getTurnCalls, 0);
  assert.equal(tracker.closed, true);
});

test("R37/item 3 N1: bound tab still alive -> BROKER_UNREACHABLE as before", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const tracker = {};
  await assert.rejects(
    () => readConversation({
      home,
      taskId: TURN_ID,
      deps: baseDeps({
        ...probeCdp(
          [
            { targetId: "target-other", url: "https://chatgpt.com/" },
            { targetId: BOUND.targetId, url: BOUND.conversationUrl },
          ],
          tracker,
        ),
        probeLivePage: async () => null,
        // Diagnosis needs the commit/turn readers; queued + never
        // committed -> not_submitted, safe to resend.
        readCommit: async () => null,
        readTurn: async () => ({ state: "queued", provider: "chatgpt" }),
      }),
    }),
    (err) => {
      assert.equal(err?.code, "BROKER_UNREACHABLE");
      assert.equal(err?.turnId, TURN_ID);
      return true;
    },
  );
  assert.equal(tracker.closed, true);
});

test("R37/item 3 N1: no bound tab in local records -> BROKER_UNREACHABLE as before", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const tracker = {};
  await assert.rejects(
    () => readConversation({
      home,
      taskId: TURN_ID,
      deps: baseDeps({
        turnStore: {
          readTurn: async () => persistedTurn({ targetId: undefined, conversationUrl: undefined }),
        },
        ...probeCdp([{ targetId: "target-other", url: "https://chatgpt.com/" }], tracker),
        probeLivePage: async () => null,
      }),
    }),
    (err) => {
      assert.equal(err?.code, "BROKER_UNREACHABLE");
      return true;
    },
  );
  // No bound tab means the probe never even connects.
  assert.equal(tracker.recoverCalls ?? 0, 0);
  assert.equal(tracker.listCalls ?? 0, 0);
});
