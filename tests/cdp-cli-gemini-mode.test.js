import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCdpCommand } from "../src/engines/cdp-cli.js";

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

// Same broker trio the ask path uses in tests/cdp-cli.test.js: the turn
// returned by waitForTurn is the persisted turn record, which carries
// geminiMode as a string ("task"/"chat") or null.
function mockBrokerDeps(turnResult) {
  const record = { instanceId: "mock-inst", pid: 5000, port: 9444, host: "127.0.0.1", token: "tok" };
  const created = { status: 202, json: { id: "mock-turn-1" } };
  return {
    ensureBroker: async () => record,
    createTurn: async () => created,
    waitForTurn: async () => turnResult,
  };
}

async function runAskJson(t, { provider, turn }) {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "wfa-cdp-gemini-mode-"));
  t.after(async () => {
    await rm(tmpHome, { recursive: true, force: true });
  });
  const stdout = createMockStream();
  const stderr = createMockStream();
  const res = await runCdpCommand(
    ["ask", "--provider", provider, "--prompt", "Test prompt", "--json", "--no-stage"],
    { stdout, stderr, home: tmpHome, ...mockBrokerDeps(turn) },
  );
  return { res, parsed: JSON.parse(stdout.output), stderr: stderr.output };
}

// Round 14, item 3 (round-13 verification REPORT-a48b0b53 §5): the engine
// records geminiMode on the turn, but the CLI output reassembly dropped
// it, so the JSON top level had no geminiMode for either terminal state.
// The turn's geminiMode is a string; evidence.geminiMode is the separate
// mode-step result object and must stay where it is.
test("wfa cdp ask --json: completed gemini turn carries geminiMode \"task\" on the top level", async (t) => {
  const { res, parsed } = await runAskJson(t, {
    provider: "gemini",
    turn: {
      id: "mock-turn-1",
      state: "completed",
      provider: "gemini",
      text: "Hello from mock Gemini response",
      reason: "completed",
      geminiMode: "task",
      evidence: {
        answerChars: 32,
        geminiMode: { applied: false, already: true, mode: "task", step: "observed" },
      },
      sendCommittedAt: Date.now(),
      startedAt: new Date(Date.now() - 2500).toISOString(),
      finishedAt: new Date().toISOString(),
    },
  });

  assert.equal(res.code, 0);
  assert.equal(parsed.status, "completed");
  assert.equal(parsed.geminiMode, "task");
  assert.equal(typeof parsed.geminiMode, "string");
  assert.deepEqual(parsed.evidence.geminiMode, { applied: false, already: true, mode: "task", step: "observed" });
});

test("wfa cdp ask --json: send_unconfirmed gemini turn carries geminiMode \"task\" on the top level", async (t) => {
  const { res, parsed } = await runAskJson(t, {
    provider: "gemini",
    turn: {
      id: "mock-turn-1",
      state: "send_unconfirmed",
      provider: "gemini",
      text: "",
      reason: "send_unconfirmed",
      geminiMode: "task",
      evidence: {
        geminiMode: { applied: false, already: true, mode: "task", step: "observed" },
      },
      sendCommittedAt: Date.now(),
      startedAt: new Date(Date.now() - 70000).toISOString(),
      finishedAt: new Date().toISOString(),
    },
  });

  assert.equal(res.code, 1);
  assert.equal(parsed.status, "send_unconfirmed");
  assert.equal(parsed.geminiMode, "task");
  assert.equal(typeof parsed.geminiMode, "string");
});

test("wfa cdp ask --json: turn without geminiMode emits no geminiMode key (no null pollution)", async (t) => {
  const { res, parsed } = await runAskJson(t, {
    provider: "chatgpt",
    turn: {
      id: "mock-turn-1",
      state: "completed",
      provider: "chatgpt",
      text: "Hello from mock ChatGPT response",
      reason: "completed",
      evidence: { answerChars: 32 },
      sendCommittedAt: Date.now(),
      startedAt: new Date(Date.now() - 2500).toISOString(),
      finishedAt: new Date().toISOString(),
    },
  });

  assert.equal(res.code, 0);
  assert.equal(parsed.status, "completed");
  assert.equal("geminiMode" in parsed, false);
  assert.equal(parsed.geminiMode, undefined);
});
