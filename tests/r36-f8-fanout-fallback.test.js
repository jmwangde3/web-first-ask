import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { retryFanoutProvider, runCdpFanout } from "../src/engines/cdp-engine.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";

// ---------------------------------------------------------------------------
// R36/item 1 (F8): the single-provider path auto-submits a bundled
// fallback turn on REPO_UNREADABLE; the fan-out path never did — a
// REPO_UNREADABLE fan-out answer was returned as-is. The engine now runs
// the same fallback per provider (run + retry), and the CLI wires the
// broker-backed runner into both fan-out handlers. A fallback failure
// never loses the parent answer, and a thrown turn is never re-checked.
// No live browser is involved: runTurn and the fallback runner are
// mocked; the CLI wiring test drives runCdpCommand with a mocked
// runCdpFanout that captures the runner.
// ---------------------------------------------------------------------------

async function withHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r36-f8-"));
  try {
    return await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const PARENT_TURN = {
  id: "turn-chatgpt",
  status: "completed",
  reason: null,
  text: "REPO_UNREADABLE: I cannot read the repository from this prompt.",
  conversationUrl: "https://chatgpt.com/c/parent",
  conversationId: "conv-parent",
  sendCommittedAt: 1000,
  elapsedMs: 100,
};

const FALLBACK_TURN = {
  id: "turn-fb",
  state: "completed",
  reason: null,
  text: "bundled answer",
  conversationUrl: "https://chatgpt.com/c/fb",
  sendCommittedAt: 2000,
};

function fallbackOutcome() {
  return {
    attempted: true,
    decision: { transport: "zip", newRequestId: "req-fb" },
    fallbackTurn: FALLBACK_TURN,
  };
}

test("R36/item 1 F8 run: REPO_UNREADABLE parent is replaced by the fallback turn, evidence recorded", async () => {
  await withHome(async (home) => {
    const runnerCalls = [];
    const maybeRepoFallback = async (args) => {
      runnerCalls.push(args);
      return fallbackOutcome();
    };
    const runTurn = async ({ provider }) => ({ ...PARENT_TURN, id: `turn-${provider}` });
    const fanout = await runCdpFanout({
      providers: ["chatgpt"], prompt: "Say hi", home, runTurn,
      outDir: path.join(home, "run"), maybeRepoFallback,
    });
    assert.equal(fanout.state, "completed");
    assert.equal(runnerCalls.length, 1);
    assert.equal(runnerCalls[0].provider, "chatgpt");
    assert.equal(runnerCalls[0].parentRequestId, `${fanout.record.baseRequestId}:chatgpt`);
    // The parent turn's own conversation is passed, so the fallback
    // continues it instead of starting a new one.
    assert.equal(runnerCalls[0].conversationId, "conv-parent");
    assert.equal(runnerCalls[0].turn.state, "completed");
    assert.match(runnerCalls[0].turn.text, /REPO_UNREADABLE/);
    const [result] = fanout.results;
    assert.equal(result.text, "bundled answer");
    assert.equal(result.conversationUrl, "https://chatgpt.com/c/fb");
    assert.equal(result.turnId, "turn-fb");
    assert.equal(result.repoFallback.action, "retry-with-bundle");
    assert.equal(result.repoFallback.transport, "zip");
    assert.equal(result.repoFallback.newRequestId, "req-fb");
    assert.equal(result.repoFallback.parentTurnId, "turn-chatgpt");
    assert.equal(result.repoFallback.fallbackTurnId, "turn-fb");
    // The evidence persists to fanout.json (only text is stripped) and
    // the artifact carries the fallback answer.
    const record = JSON.parse(await readFile(path.join(fanout.runDir, "fanout.json"), "utf8"));
    assert.equal(record.results[0].repoFallback.newRequestId, "req-fb");
    assert.equal(record.results[0].text, undefined);
    assert.equal(await readFile(path.join(fanout.runDir, "chatgpt", "response.md"), "utf8"), "bundled answer");
  });
});

test("R36/item 1 F8 run: normal answer calls the runner but is unchanged, no repoFallback key", async () => {
  await withHome(async (home) => {
    let calls = 0;
    const maybeRepoFallback = async () => { calls += 1; return { attempted: false }; };
    const runTurn = async ({ provider }) => ({
      id: `turn-${provider}`, status: "completed", reason: null, text: "plain answer",
      conversationUrl: "https://chatgpt.com/c/1", sendCommittedAt: 1000, elapsedMs: 10,
    });
    const fanout = await runCdpFanout({
      providers: ["chatgpt"], prompt: "Say hi", home, runTurn,
      outDir: path.join(home, "run"), maybeRepoFallback,
    });
    assert.equal(calls, 1, "the runner is consulted for every returned result");
    assert.equal(fanout.results[0].text, "plain answer");
    assert.equal("repoFallback" in fanout.results[0], false);
  });
});

test("R36/item 1 F8 run: detected-but-declined sentinel keeps the parent answer with action none", async () => {
  await withHome(async (home) => {
    const maybeRepoFallback = async () => ({
      attempted: false, detected: true, decision: { reason: "bundle-too-large" },
    });
    const runTurn = async ({ provider }) => ({ ...PARENT_TURN, id: `turn-${provider}` });
    const fanout = await runCdpFanout({
      providers: ["chatgpt"], prompt: "Say hi", home, runTurn,
      outDir: path.join(home, "run"), maybeRepoFallback,
    });
    assert.equal(fanout.results[0].text, PARENT_TURN.text);
    assert.deepEqual(fanout.results[0].repoFallback, { action: "none", reason: "bundle-too-large" });
  });
});

test("R36/item 1 F8 run: throwing runner and attempted-but-uncreated fallback both keep the parent answer", async () => {
  await withHome(async (home) => {
    const throwing = async () => { throw new Error("broker down"); };
    const runTurn = async ({ provider }) => ({ ...PARENT_TURN, id: `turn-${provider}` });
    const fanout = await runCdpFanout({
      providers: ["chatgpt"], prompt: "Say hi", home, runTurn,
      outDir: path.join(home, "run1"), maybeRepoFallback: throwing,
    });
    assert.equal(fanout.results[0].text, PARENT_TURN.text);
    assert.equal("repoFallback" in fanout.results[0], false);

    const uncreated = async () => ({
      attempted: true,
      decision: { transport: "zip", newRequestId: "req-fb" },
      fallbackTurn: null,
      error: { code: "BROKER_ERROR", message: "Fallback turn was not created" },
    });
    const fanout2 = await runCdpFanout({
      providers: ["chatgpt"], prompt: "Say hi", home, runTurn,
      outDir: path.join(home, "run2"), maybeRepoFallback: uncreated,
    });
    assert.equal(fanout2.results[0].text, PARENT_TURN.text);
    assert.equal(fanout2.results[0].repoFallback.action, "retry-with-bundle");
    assert.equal(fanout2.results[0].repoFallback.error.code, "BROKER_ERROR");
  });
});

test("R36/item 1 F8 run: thrown turn is never re-checked (runner not called)", async () => {
  await withHome(async (home) => {
    let calls = 0;
    const maybeRepoFallback = async () => { calls += 1; return fallbackOutcome(); };
    const runTurn = async () => { throw Object.assign(new Error("boom"), { code: "BROKER_TIMEOUT" }); };
    const fanout = await runCdpFanout({
      providers: ["chatgpt"], prompt: "Say hi", home, runTurn,
      outDir: path.join(home, "run"), maybeRepoFallback,
    });
    assert.equal(calls, 0);
    assert.equal(fanout.results[0].status, "failed");
    assert.equal("repoFallback" in fanout.results[0], false);
  });
});

test("R36/item 1 F8 retry: REPO_UNREADABLE retry result is replaced by the fallback turn", async () => {
  await withHome(async (home) => {
    const failedTurn = async ({ provider }) => ({
      id: `turn-${provider}`, status: "failed", reason: "login_required", text: "",
      conversationUrl: "", sendCommittedAt: null, elapsedMs: 10,
    });
    const first = await runCdpFanout({
      providers: ["chatgpt"], prompt: "Say hi", home, runTurn: failedTurn,
      outDir: path.join(home, "run"),
    });
    assert.equal(first.results[0].status, "failed");
    const retryTurn = async ({ provider }) => ({ ...PARENT_TURN, id: `turn-retry-${provider}` });
    const { result } = await retryFanoutProvider({
      runDir: first.runDir, provider: "chatgpt", prompt: "Say hi", home,
      runTurn: retryTurn, maybeRepoFallback: async () => fallbackOutcome(),
    });
    // A retry result carries no text by contract (the answer lives in
    // its artifact file) — the fallback is visible through the
    // repoFallback evidence and the artifact, not result.text.
    assert.equal(result.text, undefined);
    assert.equal(result.status, "completed");
    assert.equal(result.repoFallback.newRequestId, "req-fb");
    assert.equal(result.repoFallback.parentTurnId, "turn-retry-chatgpt");
    assert.equal(await readFile(path.join(first.runDir, "chatgpt", "response.md"), "utf8"), "bundled answer");
    const record = JSON.parse(await readFile(path.join(first.runDir, "fanout.json"), "utf8"));
    assert.equal(record.results[0].repoFallback.newRequestId, "req-fb");
  });
});

function createMockStream() {
  let content = "";
  return {
    write: (chunk) => { content += chunk; return true; },
    get output() { return content; },
  };
}

test("R36/item 1 F8 CLI wiring: handleFanout passes a broker-backed runner to runCdpFanout", async () => {
  await withHome(async (home) => {
    const stdout = createMockStream();
    const stderr = createMockStream();
    const record = { instanceId: "test", pid: 1, port: 1 };
    let capturedRunner = null;
    let innerCalls = 0;
    const res = await runCdpCommand(
      ["ask", "--providers", "chatgpt", "--prompt", "Say hi", "--no-stage", "--no-cleanup"],
      {
        home, stdout, stderr,
        ensureBroker: async () => record,
        createTurn: async () => ({ status: 202, json: { id: "turn-1", state: "queued" } }),
        waitForTurn: async () => ({ id: "turn-1", state: "completed", text: "ok" }),
        maybeRepoFallback: async (args) => {
          innerCalls += 1;
          assert.equal(args.record, record, "the runner resolves the broker record");
          assert.equal(typeof args.createTurn, "function");
          assert.equal(typeof args.waitForTurn, "function");
          assert.equal(args.workspace, process.cwd());
          assert.equal(args.mode, "background");
          return { attempted: false };
        },
        runCdpFanout: async (args) => {
          capturedRunner = args.maybeRepoFallback;
          return {
            runId: "fan-test", runDir: path.join(home, "run"), state: "completed",
            promptSha256: "x", results: [],
          };
        },
      },
    );
    assert.equal(res.code, 0);
    assert.equal(typeof capturedRunner, "function", "handleFanout passes the runner");
    await capturedRunner({
      turn: { ...PARENT_TURN, state: "completed" },
      provider: "chatgpt", prompt: "Say hi", parentRequestId: "req:chatgpt",
      conversationId: "conv-parent", mode: "background",
      settleMs: 1000, stallTimeoutMs: 2000, hardTimeoutMs: 3000,
    });
    assert.equal(innerCalls, 1, "the captured runner delegates to maybeRepoFallback");
  });
});
