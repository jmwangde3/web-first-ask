import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { waitForSubmission } from "../src/broker/client.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";

const tempHome = () => mkdtemp(path.join(os.tmpdir(), "wfa-r34-w3-test-"));
const TURN_ID = "00000000-0000-4000-8000-000000000301";
const RECORD = { host: "127.0.0.1", port: 43210, token: "test-token" };

function stream() {
  let value = "";
  return { write: (chunk) => { value += chunk; }, get output() { return value; } };
}

// R34/W3: mock deps for diagnoseBrokerUnreachable, one per diagnosis state
// (same shape as the R34/W6 diagnosisDeps). probeLivePage is stubbed to
// null so no CDP probe runs.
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
  assert.equal(err?.code, "SUBMISSION_NOT_CONFIRMED");
  assert.equal(err?.submissionState, submissionState);
  assert.equal(err?.safeToResend, safeToResend);
  assert.equal(err?.livePage, null);
  assert.ok(err?.message.includes(`submissionState=${submissionState}`));
  assert.ok(err?.message.includes(`safeToResend=${safeToResend}`));
}

function assertNoDiagnosis(err) {
  assert.equal(Object.hasOwn(err, "submissionState"), false);
  assert.equal(Object.hasOwn(err, "safeToResend"), false);
  assert.equal(Object.hasOwn(err, "livePage"), false);
}

// waitForSubmission polls with virtual time so a terminal turn fails fast.
function submissionDeps(overrides = {}) {
  let virtualTime = 0;
  return {
    now: () => virtualTime,
    sleep: async (ms) => { virtualTime += ms; },
    ...overrides,
  };
}

test("R34/W3 waitForSubmission SUBMISSION_NOT_CONFIRMED reports committed / safeToResend=false when journal exists", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  await assert.rejects(
    () => waitForSubmission({
      record: RECORD,
      turnId: TURN_ID,
      home,
      timeoutMs: 1000,
      deps: submissionDeps({
        ...diagnosisDeps("committed"),
        getTurn: async (_record, id) => ({
          status: 200,
          json: { id, state: "failed" },
        }),
      }),
    }),
    (err) => {
      assertDiagnosis(err, "committed", false);
      assert.equal(err?.turnId, TURN_ID);
      assert.equal(err?.turn?.state, "failed");
      assert.ok(err?.message.includes("ended with state=failed before sendCommittedAt was recorded"));
      return true;
    },
  );
});

test("R34/W3 waitForSubmission SUBMISSION_NOT_CONFIRMED reports uncertain / safeToResend=false when no journal and turn ended", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  await assert.rejects(
    () => waitForSubmission({
      record: RECORD,
      turnId: TURN_ID,
      home,
      timeoutMs: 1000,
      deps: submissionDeps({
        ...diagnosisDeps("uncertain"),
        getTurn: async (_record, id) => ({
          status: 200,
          json: { id, state: "failed" },
        }),
      }),
    }),
    (err) => {
      assertDiagnosis(err, "uncertain", false);
      assert.equal(err?.turnId, TURN_ID);
      return true;
    },
  );
});

test("R34/W3 waitForSubmission without turnId leaves the error undiagnosed", async () => {
  await assert.rejects(
    () => waitForSubmission({
      record: RECORD,
      turnId: "   ",
      timeoutMs: 1000,
      deps: submissionDeps(),
    }),
    (err) => {
      assert.equal(err?.code, "INVALID_ARGUMENT");
      assertNoDiagnosis(err);
      return true;
    },
  );
});

function noWaitArgs() {
  return [
    "ask", "--provider", "chatgpt", "--prompt", "r34 w3 probe",
    "--request-id", "req-r34-w3", "--no-wait", "--json",
  ];
}

function noWaitBaseDeps(home, overrides = {}) {
  return {
    home,
    ensureBroker: async () => RECORD,
    createTurn: async () => ({
      status: 202,
      json: { id: TURN_ID, requestId: "req-r34-w3", state: "queued" },
    }),
    ...overrides,
  };
}

test("R34/W3 cdp ask --no-wait keeps a diagnosis already attached by waitForSubmission (no double diagnosis)", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const stdout = stream();
  const stderr = stream();
  const diagnosed = Object.assign(
    new Error(`Turn ${TURN_ID} ended with state=failed before sendCommittedAt was recorded (submissionState=uncertain, safeToResend=false)`),
    {
      code: "SUBMISSION_NOT_CONFIRMED",
      turnId: TURN_ID,
      turn: { id: TURN_ID, state: "failed" },
      submissionState: "uncertain",
      safeToResend: false,
      livePage: null,
    },
  );
  const result = await runCdpCommand(noWaitArgs(), {
    stdout,
    stderr,
    ...noWaitBaseDeps(home, {
      ...diagnosisDeps("committed"),
      waitForSubmission: async () => { throw diagnosed; },
    }),
  });
  assert.equal(result.code, 1);
  assertDiagnosis(result.error, "uncertain", false);
  // The diagnosis must appear exactly once in the printed line: the CLI
  // must not re-diagnose (and re-append) an already-diagnosed error.
  assert.equal(stderr.output.split("submissionState=").length - 1, 1);
  assert.ok(stderr.output.includes(`inspect with wfa read --task-id ${TURN_ID} before retrying`));
});

test("R34/W3 cdp ask --no-wait diagnoses a bare SUBMISSION_NOT_CONFIRMED (uncertain / safeToResend=false)", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const stdout = stream();
  const stderr = stream();
  const result = await runCdpCommand(noWaitArgs(), {
    stdout,
    stderr,
    ...noWaitBaseDeps(home, {
      ...diagnosisDeps("uncertain"),
      waitForSubmission: async () => {
        throw Object.assign(
          new Error(`Turn ${TURN_ID} ended with state=failed before sendCommittedAt was recorded`),
          {
            code: "SUBMISSION_NOT_CONFIRMED",
            turnId: TURN_ID,
            turn: { id: TURN_ID, state: "failed" },
          },
        );
      },
    }),
  });
  assert.equal(result.code, 1);
  assertDiagnosis(result.error, "uncertain", false);
  assert.ok(stderr.output.includes(`wfa: SUBMISSION_NOT_CONFIRMED: Turn ${TURN_ID} ended with state=failed`));
});

test("R34/W3 cdp ask --no-wait fallback diagnoses a queued turn as not_submitted / safeToResend=true", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const stdout = stream();
  const stderr = stream();
  const result = await runCdpCommand(noWaitArgs(), {
    stdout,
    stderr,
    ...noWaitBaseDeps(home, {
      ...diagnosisDeps("not_submitted"),
      waitForSubmission: async () => ({ id: TURN_ID, state: "queued" }),
    }),
  });
  assert.equal(result.code, 1);
  assertDiagnosis(result.error, "not_submitted", true);
  assert.ok(result.error.message.includes(`Turn ${TURN_ID} did not expose sendCommittedAt`));
  assert.ok(stderr.output.includes("safeToResend=true"));
});

test("R34/W3 cdp ask --no-wait fallback diagnoses a failed turn with a journal commit as committed", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const stdout = stream();
  const stderr = stream();
  const result = await runCdpCommand(noWaitArgs(), {
    stdout,
    stderr,
    ...noWaitBaseDeps(home, {
      ...diagnosisDeps("committed"),
      waitForSubmission: async () => ({ id: TURN_ID, state: "failed" }),
    }),
  });
  assert.equal(result.code, 1);
  assertDiagnosis(result.error, "committed", false);
});

test("R34/W3 cdp ask --no-wait leaves other errors undiagnosed", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const stdout = stream();
  const stderr = stream();
  const result = await runCdpCommand(noWaitArgs(), {
    stdout,
    stderr,
    ...noWaitBaseDeps(home, {
      ...diagnosisDeps("committed"),
      waitForSubmission: async () => {
        throw Object.assign(new Error(`Turn ${TURN_ID} was not found by the broker`), {
          code: "TURN_NOT_FOUND",
          turnId: TURN_ID,
        });
      },
    }),
  });
  assert.equal(result.code, 1);
  assert.equal(result.error?.code, "TURN_NOT_FOUND");
  assertNoDiagnosis(result.error);
  assert.equal(stderr.output.includes("submissionState="), false);
});
