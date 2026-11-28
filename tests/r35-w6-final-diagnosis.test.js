import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { waitForSubmission, waitForTurn, getTurn } from "../src/broker/client.js";
import { readConversation } from "../src/engines/cdp-read.js";

// ---------------------------------------------------------------------------
// R35/W6 — diagnosis exactly once, at the final throw.
//
// R34 wired the capability (attach on BROKER_TIMEOUT when the caller
// passes a turnId) but no production caller did, and the two wait loops
// had a hole at their final exit: waitForSubmission's SUBMISSION_TIMEOUT
// branch diagnosed nothing at all, and waitForTurn recoded every final
// BROKER_TIMEOUT as BROKER_UNREACHABLE. The fix diagnoses once at the
// final throw of waitForSubmission / waitForTurn (never inside the poll
// loop — request() would diagnose on every transient timeout), preserves
// the last connection error's code, reuses a diagnosis the error already
// carries, and wires read --task-id's single (non-polling) getTurn.
// The cdp-read poll-loop getTurn (:492) is deliberately NOT wired: its
// errors are swallowed, so there is no final throw to carry a diagnosis.
// ---------------------------------------------------------------------------

const tempHome = () => mkdtemp(path.join(os.tmpdir(), "wfa-r35-w6-test-"));
const TURN_ID = "00000000-0000-4000-8000-000000000301";
const RECORD = { host: "127.0.0.1", port: 41999, token: "tok" };

// Mock deps for diagnoseBrokerUnreachable, one per diagnosis state.
// probeLivePage is stubbed to null so no CDP probe runs; the counter
// proves whether a diagnosis ran at all (reuse must run zero).
function diagnosisDeps(kind, counters = {}) {
  const base = {
    readResult: async () => null,
    probeLivePage: async () => {
      counters.probeCalls = (counters.probeCalls ?? 0) + 1;
      return null;
    },
  };
  if (kind === "committed") {
    return {
      ...base,
      readCommit: async () => {
        counters.commitReads = (counters.commitReads ?? 0) + 1;
        return { turnId: TURN_ID, provider: "chatgpt" };
      },
      readTurn: async () => null,
    };
  }
  if (kind === "not_submitted") {
    return {
      ...base,
      readCommit: async () => null,
      readTurn: async () => ({ state: "queued", provider: "chatgpt" }),
    };
  }
  return {
    ...base,
    readCommit: async () => null,
    readTurn: async () => null,
  };
}

function timeoutError() {
  return Object.assign(new Error("timeout"), { code: "BROKER_TIMEOUT" });
}

function diagnosedTimeoutError() {
  return Object.assign(new Error("timeout"), {
    code: "BROKER_TIMEOUT",
    submissionState: "not_submitted",
    safeToResend: true,
    livePage: { marker: "from-last-error" },
  });
}

// Virtual clock: the wait loops advance time only through deps.now/sleep.
function virtualClock() {
  let nowMs = 0;
  return {
    now: () => nowMs,
    sleep: async (ms) => { nowMs += ms; },
  };
}

test("R35/W6 waitForSubmission BROKER_TIMEOUT final exit diagnoses once (SUBMISSION_TIMEOUT keeps its code)", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const counters = {};
  const clock = virtualClock();
  await assert.rejects(
    () => waitForSubmission({
      record: RECORD,
      turnId: TURN_ID,
      home,
      timeoutMs: 50,
      pollIntervalMs: 10,
      deps: {
        ...diagnosisDeps("committed", counters),
        ...clock,
        discoverBroker: async () => RECORD,
        getTurn: async () => { throw timeoutError(); },
      },
    }),
    (err) => {
      assert.equal(err?.code, "SUBMISSION_TIMEOUT");
      assert.equal(err?.turnId, TURN_ID);
      assert.equal(err?.submissionState, "committed");
      assert.equal(err?.safeToResend, false);
      assert.equal(err?.livePage, null);
      assert.ok(err?.message.includes("submissionState=committed"));
      assert.ok(err?.message.includes("safeToResend=false"));
      return true;
    },
  );
  // Exactly one diagnosis: the final exit only, never per poll tick.
  assert.equal(counters.probeCalls, 1);
  assert.equal(counters.commitReads, 1);
});

test("R35/W6 waitForSubmission reuses a diagnosis the last error already carries", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const counters = {};
  const clock = virtualClock();
  await assert.rejects(
    () => waitForSubmission({
      record: RECORD,
      turnId: TURN_ID,
      home,
      timeoutMs: 50,
      pollIntervalMs: 10,
      deps: {
        ...diagnosisDeps("committed", counters),
        ...clock,
        discoverBroker: async () => RECORD,
        getTurn: async () => { throw diagnosedTimeoutError(); },
      },
    }),
    (err) => {
      assert.equal(err?.code, "SUBMISSION_TIMEOUT");
      assert.equal(err?.submissionState, "not_submitted");
      assert.equal(err?.safeToResend, true);
      assert.deepEqual(err?.livePage, { marker: "from-last-error" });
      return true;
    },
  );
  assert.equal(counters.probeCalls ?? 0, 0);
  assert.equal(counters.commitReads ?? 0, 0);
});

test("R35/W6 waitForSubmission timeout with no connection error still diagnoses from the last turn", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const clock = virtualClock();
  await assert.rejects(
    () => waitForSubmission({
      record: RECORD,
      turnId: TURN_ID,
      home,
      timeoutMs: 25,
      pollIntervalMs: 10,
      deps: {
        ...diagnosisDeps("uncertain"),
        ...clock,
        discoverBroker: async () => RECORD,
        getTurn: async (_record, id) => ({
          status: 200,
          json: { id, state: "running", sendCommittedAt: null },
        }),
      },
    }),
    (err) => {
      assert.equal(err?.code, "SUBMISSION_TIMEOUT");
      assert.equal(err?.turnId, TURN_ID);
      // Last turn is running, never committed, not queued.
      assert.equal(err?.submissionState, "uncertain");
      assert.equal(err?.safeToResend, false);
      return true;
    },
  );
});

test("R35/W6 waitForTurn preserves BROKER_TIMEOUT instead of recoding it BROKER_UNREACHABLE", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const counters = {};
  const clock = virtualClock();
  await assert.rejects(
    () => waitForTurn({
      record: RECORD,
      turnId: TURN_ID,
      home,
      timeoutMs: 50,
      pollIntervalMs: 10,
      deps: {
        ...diagnosisDeps("committed", counters),
        ...clock,
        discoverBroker: async () => null,
        getTurn: async () => { throw timeoutError(); },
      },
    }),
    (err) => {
      assert.equal(err?.code, "BROKER_TIMEOUT");
      assert.equal(err?.turnId, TURN_ID);
      assert.equal(err?.submissionState, "committed");
      assert.equal(err?.safeToResend, false);
      assert.equal(err?.livePage, null);
      assert.ok(err?.message.startsWith("BROKER_TIMEOUT: broker did not respond"));
      return true;
    },
  );
  assert.equal(counters.probeCalls, 1);
});

test("R35/W6 waitForTurn reuses a diagnosis the last error already carries", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const counters = {};
  const clock = virtualClock();
  await assert.rejects(
    () => waitForTurn({
      record: RECORD,
      turnId: TURN_ID,
      home,
      timeoutMs: 50,
      pollIntervalMs: 10,
      deps: {
        ...diagnosisDeps("committed", counters),
        ...clock,
        discoverBroker: async () => null,
        getTurn: async () => { throw diagnosedTimeoutError(); },
      },
    }),
    (err) => {
      assert.equal(err?.code, "BROKER_TIMEOUT");
      assert.equal(err?.submissionState, "not_submitted");
      assert.equal(err?.safeToResend, true);
      assert.deepEqual(err?.livePage, { marker: "from-last-error" });
      return true;
    },
  );
  assert.equal(counters.probeCalls ?? 0, 0);
});

test("R35/W6 getTurn forwards home/turnId so a timeout carries the diagnosis", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  await assert.rejects(
    () => getTurn(RECORD, TURN_ID, { home, turnId: TURN_ID, deps: diagnosisDeps("not_submitted") }),
    (err) => {
      assert.equal(err?.code, "BROKER_TIMEOUT");
      assert.equal(err?.submissionState, "not_submitted");
      assert.equal(err?.safeToResend, true);
      return true;
    },
  );
  await assert.rejects(
    () => getTurn(RECORD, TURN_ID),
    (err) => {
      assert.equal(err?.code, "BROKER_TIMEOUT");
      assert.equal(Object.hasOwn(err, "submissionState"), false);
      return true;
    },
  );
});

test("R35/W6 read --task-id first getTurn passes home/turnId and reuses its diagnosis", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const counters = {};
  let seenOptions = null;
  await assert.rejects(
    () => readConversation({
      home,
      taskId: TURN_ID,
      deps: {
        resultStore: { readResult: async () => null },
        turnStore: {
          readTurn: async () => ({ id: TURN_ID, provider: "chatgpt", state: "queued" }),
        },
        journal: { readCommit: async () => null },
        discoverBroker: async () => RECORD,
        getTurn: async (_record, id, options) => {
          seenOptions = options;
          throw diagnosedTimeoutError();
        },
        probeLivePage: async () => {
          counters.probeCalls = (counters.probeCalls ?? 0) + 1;
          return null;
        },
      },
    }),
    (err) => {
      assert.equal(err?.code, "BROKER_UNREACHABLE");
      assert.equal(err?.turnId, TURN_ID);
      // Reused, not re-diagnosed: the marker survives, the probe never ran.
      assert.equal(err?.submissionState, "not_submitted");
      assert.equal(err?.safeToResend, true);
      assert.deepEqual(err?.livePage, { marker: "from-last-error" });
      return true;
    },
  );
  assert.equal(seenOptions?.turnId, TURN_ID);
  assert.equal(seenOptions?.home, home);
  assert.equal(counters.probeCalls ?? 0, 0);
});

test("R35/W6 read --task-id bare timeout still diagnoses fresh from the persisted record", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  await assert.rejects(
    () => readConversation({
      home,
      taskId: TURN_ID,
      deps: {
        resultStore: { readResult: async () => null },
        turnStore: {
          readTurn: async () => ({ id: TURN_ID, provider: "chatgpt", state: "queued" }),
        },
        journal: { readCommit: async () => null },
        discoverBroker: async () => RECORD,
        getTurn: async () => { throw timeoutError(); },
        probeLivePage: async () => null,
      },
    }),
    (err) => {
      assert.equal(err?.code, "BROKER_UNREACHABLE");
      // Persisted turn is queued and never committed: safe to resend.
      assert.equal(err?.submissionState, "not_submitted");
      assert.equal(err?.safeToResend, true);
      return true;
    },
  );
});
