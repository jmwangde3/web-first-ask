import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { startBroker } from "../src/broker/server.js";

// ---------------------------------------------------------------------------
// R35/W3 — makeBrokerRunTurn's failed() copies the submission diagnosis
// from the error, by field existence (never by code whitelist, never
// with a fresh diagnosis: failed() stays a pure mapping, zero I/O).
// Fields: submissionState / safeToResend / sendCommittedAt (the last
// from error.turn, which is where it lives); livePage goes under
// details, never top-level. The old shape is unchanged for plain
// errors. Side fix in the same round: failed().id used
// createdJson?.turnId, but createTurn returns { id, ... }, so the id
// was always null — it now uses the broker-returned id.
// Scope boundary: failed() only covers the --no-wait catch and the
// create-failures; a waiting-mode waitForTurn throw propagates and
// does not go through failed().
// ---------------------------------------------------------------------------

function createMockStream() {
  let content = "";
  return {
    write: (chunk) => {
      content += chunk;
      return true;
    },
    get output() {
      return content;
    },
  };
}

const FANOUT_ARGV = [
  "ask",
  "--providers", "chatgpt",
  "--prompt", "r35 w3 probe",
  "--no-wait",
  "--no-stage",
  "--no-cleanup",
  "--json",
  "--timeout", "30",
  "--min-interval", "0",
];

test("R35/W3 no-wait fan-out failure carries the real submission diagnosis (and a real id)", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r35-w3-real-"));
  let server;
  t.after(async () => {
    await server?.close();
    await rm(home, { recursive: true, force: true });
  });
  const stdout = createMockStream();
  const stderr = createMockStream();
  const res = await runCdpCommand([...FANOUT_ARGV, "--request-id", "r35-w3-real-1"], {
    home,
    stdout,
    stderr,
    spawnBroker: async () => {
      server = await startBroker({
        home,
        mode: "off",
        idleTimeoutMs: 5000,
        // Ends terminally failed without ever publishing
        // sendCommittedAt: waitForSubmission throws
        // SUBMISSION_NOT_CONFIRMED with the diagnosis attached.
        runner: { run: async () => ({ status: "failed", reason: "engine_probe_fail", text: "" }) },
      });
    },
  });
  assert.equal(res.code, 1);
  const [result] = res.result.results;
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "submission_not_confirmed");
  // The turn id comes from createTurn now — the old code returned null
  // (failed().id was always null); the envelope surfaces it as turnId.
  assert.equal(typeof result.turnId, "string");
  assert.ok(result.turnId.length > 0);
  // Terminal "failed" turn, never committed, not queued.
  assert.equal(result.submissionState, "uncertain");
  assert.equal(result.safeToResend, false);
  assert.equal(result.sendCommittedAt, null);
  // No live page to probe (no conversation URL / target on the turn).
  assert.equal("details" in result, false);
});

test("R35/W3 failed() copies diagnosis + livePage + sendCommittedAt from a diagnosed error", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r35-w3-mock-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const stdout = createMockStream();
  const stderr = createMockStream();
  const diagnosed = Object.assign(new Error("Turn turn-mock-1 ended with state=failed before sendCommittedAt was recorded"), {
    code: "SUBMISSION_NOT_CONFIRMED",
    turnId: "turn-mock-1",
    submissionState: "committed",
    safeToResend: false,
    livePage: {
      targetId: "tab-1",
      url: "https://chatgpt.com/c/mock-1",
      answerChars: 3,
      answerActionsVisible: false,
      pendingCount: 0,
      stopVisible: false,
      editorEmpty: true,
    },
    turn: { id: "turn-mock-1", state: "failed", sendCommittedAt: "2026-11-29T00:00:00.000Z" },
  });
  const res = await runCdpCommand([...FANOUT_ARGV, "--request-id", "r35-w3-mock-1"], {
    home,
    stdout,
    stderr,
    ensureBroker: async () => ({ host: "127.0.0.1", port: 1, token: "tok" }),
    createTurn: async () => ({ status: 202, json: { id: "turn-mock-1", state: "queued" } }),
    waitForSubmission: async () => { throw diagnosed; },
  });
  assert.equal(res.code, 1);
  const [result] = res.result.results;
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "submission_not_confirmed");
  assert.equal(result.turnId, "turn-mock-1");
  assert.equal(result.submissionState, "committed");
  assert.equal(result.safeToResend, false);
  // sendCommittedAt comes from error.turn, not from the error itself.
  assert.equal(result.sendCommittedAt, "2026-11-29T00:00:00.000Z");
  // livePage rides under details, never top-level.
  assert.deepEqual(result.details, { livePage: diagnosed.livePage });
  assert.equal("livePage" in result, false);
  // The --json printout carries the same fields (fanoutResultSummary
  // spreads the rest of the result through).
  const printed = JSON.parse(stdout.output);
  assert.equal(printed.results[0].submissionState, "committed");
  assert.equal(printed.results[0].safeToResend, false);
});

test("R35/W3 failed() keeps the old shape for a bare error (no diagnosis fields)", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r35-w3-bare-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const stdout = createMockStream();
  const stderr = createMockStream();
  const res = await runCdpCommand([...FANOUT_ARGV, "--request-id", "r35-w3-bare-1"], {
    home,
    stdout,
    stderr,
    ensureBroker: async () => ({ host: "127.0.0.1", port: 1, token: "tok" }),
    createTurn: async () => ({ status: 202, json: { id: "turn-mock-2", state: "queued" } }),
    waitForSubmission: async () => {
      throw Object.assign(new Error("timeout"), { code: "BROKER_TIMEOUT" });
    },
  });
  assert.equal(res.code, 1);
  const [result] = res.result.results;
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "broker_timeout");
  assert.equal(result.turnId, "turn-mock-2");
  assert.equal(result.sendCommittedAt, null);
  assert.equal("submissionState" in result, false);
  assert.equal("safeToResend" in result, false);
  assert.equal("details" in result, false);
});
