import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ensureBroker, request } from "../src/broker/client.js";

const tempHome = () => mkdtemp(path.join(os.tmpdir(), "wfa-r34-w6-test-"));
const TURN_ID = "00000000-0000-4000-8000-000000000201";
const RECORD = { host: "127.0.0.1", port: 41999, token: "tok" };

// R34/W6: mock deps for diagnoseBrokerUnreachable, one per diagnosis state.
// probeLivePage is stubbed to null so no CDP probe runs.
function diagnosisDeps(kind) {
  const base = { readResult: async () => null, probeLivePage: async () => null };
  if (kind === "committed") {
    return {
      ...base,
      readCommit: async () => ({ turnId: TURN_ID, provider: "chatgpt" }),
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

function assertDiagnosis(err, submissionState, safeToResend) {
  assert.equal(err?.code, "BROKER_TIMEOUT");
  assert.equal(err?.turnId, TURN_ID);
  assert.equal(err?.submissionState, submissionState);
  assert.equal(err?.safeToResend, safeToResend);
  assert.equal(err?.livePage, null);
  assert.ok(err?.message.includes(`submissionState=${submissionState}`));
  assert.ok(err?.message.includes(`safeToResend=${safeToResend}`));
}

function assertBareTimeout(err) {
  assert.equal(err?.code, "BROKER_TIMEOUT");
  assert.equal(err?.message, "BROKER_TIMEOUT");
  assert.equal(Object.hasOwn(err, "turnId"), false);
  assert.equal(Object.hasOwn(err, "submissionState"), false);
  assert.equal(Object.hasOwn(err, "safeToResend"), false);
  assert.equal(Object.hasOwn(err, "livePage"), false);
}

// request() reads the global fetch, so stub it to fail exactly like a
// 5s AbortSignal timeout would, without waiting 5s.
function stubFetchTimeout(t) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
}

test("R34/W6 ensureBroker spawn timeout with turnId reports committed / safeToResend=false", async t => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  await assert.rejects(
    () => ensureBroker({
      home,
      timeoutMs: 100,
      spawnBroker: () => new Promise(() => {}),
      turnId: TURN_ID,
      deps: diagnosisDeps("committed"),
    }),
    (err) => {
      assertDiagnosis(err, "committed", false);
      return true;
    },
  );
});

test("R34/W6 ensureBroker no-broker loop timeout with turnId reports not_submitted / safeToResend=true", async t => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  await assert.rejects(
    () => ensureBroker({
      home,
      timeoutMs: 100,
      spawnBroker: async () => {},
      turnId: TURN_ID,
      deps: diagnosisDeps("not_submitted"),
    }),
    (err) => {
      assertDiagnosis(err, "not_submitted", true);
      return true;
    },
  );
});

test("R34/W6 ensureBroker live-lock-holder timeout with turnId reports uncertain / safeToResend=false", async t => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(
    path.join(home, "broker-start.lock"),
    JSON.stringify({ pid: process.pid, createdAt: Date.now(), lockId: "live-holder" }),
  );
  await assert.rejects(
    () => ensureBroker({
      home,
      timeoutMs: 100,
      spawnBroker: async () => {},
      turnId: TURN_ID,
      deps: diagnosisDeps("uncertain"),
    }),
    (err) => {
      assertDiagnosis(err, "uncertain", false);
      return true;
    },
  );
});

test("R34/W6 ensureBroker timeout without turnId keeps the bare error shape", async t => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  await assert.rejects(
    () => ensureBroker({
      home,
      timeoutMs: 100,
      spawnBroker: () => new Promise(() => {}),
    }),
    (err) => {
      assertBareTimeout(err);
      return true;
    },
  );
});

test("R34/W6 request timeout with turnId reports committed / safeToResend=false", async t => {
  stubFetchTimeout(t);
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  await assert.rejects(
    () => request(RECORD, "GET", "/status", undefined,
      { home, turnId: TURN_ID, deps: diagnosisDeps("committed") }),
    (err) => {
      assertDiagnosis(err, "committed", false);
      return true;
    },
  );
});

test("R34/W6 request timeout with turnId reports not_submitted / safeToResend=true", async t => {
  stubFetchTimeout(t);
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  await assert.rejects(
    () => request(RECORD, "GET", "/status", undefined,
      { home, turnId: TURN_ID, deps: diagnosisDeps("not_submitted") }),
    (err) => {
      assertDiagnosis(err, "not_submitted", true);
      return true;
    },
  );
});

test("R34/W6 request timeout with turnId reports uncertain / safeToResend=false", async t => {
  stubFetchTimeout(t);
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  await assert.rejects(
    () => request(RECORD, "GET", "/status", undefined,
      { home, turnId: TURN_ID, deps: diagnosisDeps("uncertain") }),
    (err) => {
      assertDiagnosis(err, "uncertain", false);
      return true;
    },
  );
});

test("R34/W6 request timeout without turnId keeps the bare error shape and cause", async t => {
  stubFetchTimeout(t);
  await assert.rejects(
    () => request(RECORD, "GET", "/status"),
    (err) => {
      assertBareTimeout(err);
      assert.equal(err?.cause?.name, "TimeoutError");
      return true;
    },
  );
});
