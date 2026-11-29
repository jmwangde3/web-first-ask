import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { retryFanoutProvider, runCdpFanout } from "../src/engines/cdp-engine.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { readConversation } from "../src/engines/cdp-read.js";
import { hashTaskPayload, readTaskRecord } from "../src/task-protocol.js";
import { computeRequestHash } from "../src/broker/server.js";
import { hashPrompt } from "../src/broker/journal.js";
import { hashRequestId } from "../src/broker/request-store.js";

// ---------------------------------------------------------------------------
// R43/item 2 (N3 fan-out part) — fan-out children get N1-grade read-back.
//
// Settled from code before writing anything:
//  - Target-ID binding of the read to the child turn: PRESENT for the
//    broker turn records (server.js finish patch + turn-store persist
//    targetId; readConversation binds to it), but ABSENT from fanout.json
//    and from the CLI task ledger — the fan-out path never prepared,
//    completed, or bound a child task record, and the envelope dropped
//    targetId. Fixed here: targetId is plumbed broker turn -> envelope
//    -> fanout.json, and every fan-out child gets prepare/complete/bind.
//  - Fail-closed read when the bound tab is gone: PRESENT (R36/R37
//    probe + requireLiveTarget) — pinned by tests, no code change.
//  - Idempotent replay of a child read: PRESENT (result-store
//    directResult) — pinned by tests, no code change.
//  - One hole WAS found: findMatchingTarget fell back to URL matching
//    for task-bound reads, so a gone bound tab plus a same-URL tab
//    silently read the WRONG tab. Fixed: task-bound reads match by
//    target ID only and fail closed (SESSION_TAB_MISSING).
// No live browser: broker turns, targets, and page reads are stubbed.
// ---------------------------------------------------------------------------

async function withHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r43-fanout-read-"));
  try {
    return await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function mockStream() {
  return {
    output: "",
    write(chunk) {
      this.output += String(chunk);
      return true;
    },
  };
}

test("R43/item 2 fanout: fanout.json carries each child's targetId", async () => {
  await withHome(async (home) => {
    const runTurn = async ({ provider }) => ({
      id: `turn-${provider}`, status: "completed", reason: null, text: `answer ${provider}`,
      conversationUrl: `https://${provider}.example/c/1`,
      targetId: `target-${provider}`, sendCommittedAt: 1000, elapsedMs: 10,
    });
    const fanout = await runCdpFanout({
      providers: ["chatgpt", "gemini"], prompt: "Say hi", home,
      runTurn, outDir: path.join(home, "run"),
    });
    assert.equal(fanout.state, "completed");
    const record = JSON.parse(await readFile(path.join(fanout.runDir, "fanout.json"), "utf8"));
    const byProvider = Object.fromEntries(record.results.map((result) => [result.provider, result]));
    assert.equal(byProvider.chatgpt.targetId, "target-chatgpt");
    assert.equal(byProvider.gemini.targetId, "target-gemini");
    assert.equal(byProvider.chatgpt.turnId, "turn-chatgpt");
    assert.equal(record.results[0].text, undefined, "no answer text in the run record");
  });
});

test("R43/item 2 fanout: a retried child records its new targetId in fanout.json", async () => {
  await withHome(async (home) => {
    const failingTurn = async ({ provider }) => {
      throw Object.assign(new Error("login required"), { code: "LOGIN_REQUIRED" });
    };
    const runDir = path.join(home, "run");
    const first = await runCdpFanout({
      providers: ["chatgpt"], prompt: "Say hi", home,
      runTurn: failingTurn, outDir: runDir,
    });
    assert.equal(first.state, "failed");
    assert.equal(first.results[0].reason, "login_required");
    const retriedTurn = async ({ requestId }) => {
      assert.match(requestId, /:retry:1$/);
      return {
        id: "turn-chatgpt-retry", status: "completed", reason: null, text: "retried answer",
        conversationUrl: "https://chatgpt.com/c/2",
        targetId: "target-retry", sendCommittedAt: 1000, elapsedMs: 10,
      };
    };
    const { record, result } = await retryFanoutProvider({
      runDir, provider: "chatgpt", prompt: "Say hi", home, runTurn: retriedTurn,
    });
    assert.equal(result.status, "completed");
    assert.equal(result.turnId, "turn-chatgpt-retry");
    assert.equal(result.targetId, "target-retry");
    assert.ok(result.completedAt);
    const saved = JSON.parse(await readFile(path.join(runDir, "fanout.json"), "utf8"));
    assert.equal(saved.state, "completed");
    assert.equal(saved.results[0].targetId, "target-retry");
    assert.equal(saved.results[0].turnId, "turn-chatgpt-retry");
    assert.equal(saved.results[0].attempts.length, 1);
    assert.equal(saved.results[0].attempts[0].requestId, result.requestId);
  });
});

test("R43/item 2 fanout: child payload fingerprint agrees with the broker's computeRequestHash", () => {
  for (const [provider, extra] of [
    ["chatgpt", {}],
    ["gemini", { geminiMode: "task" }],
  ]) {
    const payload = {
      provider,
      prompt: "Say hi",
      conversationId: `conv-1:${provider}`,
      mode: "background",
      settleMs: 4000,
      stallTimeoutMs: 420000,
      hardTimeoutMs: 900000,
      minIntervalMs: undefined,
      geminiMode: extra.geminiMode,
      downloadDir: undefined,
      files: [],
    };
    const brokerHash = computeRequestHash(
      {
        provider: payload.provider,
        conversationId: payload.conversationId,
        mode: payload.mode,
        settleMs: payload.settleMs,
        stallTimeoutMs: payload.stallTimeoutMs,
        hardTimeoutMs: payload.hardTimeoutMs,
        minIntervalMs: payload.minIntervalMs,
        geminiMode: payload.geminiMode,
        downloadDir: payload.downloadDir,
        files: payload.files,
      },
      hashPrompt(payload.prompt),
    );
    assert.equal(hashTaskPayload(payload), brokerHash, `child payload agrees for ${provider}`);
  }
});

// --- CLI fan-out with stubbed broker turns (no live browser) --------------

function brokerDeps() {
  const createCalls = [];
  const turnIdsByRequest = new Map();
  let counter = 0;
  const deps = {
    ensureBroker: async () => ({ host: "127.0.0.1", port: 1, token: "t" }),
    createTurn: async (_record, payload) => {
      createCalls.push(payload);
      if (!turnIdsByRequest.has(payload.requestId)) {
        counter += 1;
        turnIdsByRequest.set(payload.requestId, `turn-${payload.provider}-${counter}`);
      }
      return { status: 202, json: { id: turnIdsByRequest.get(payload.requestId), state: "queued" } };
    },
    waitForTurn: async ({ turnId }) => {
      const provider = turnId.includes("gemini") ? "gemini" : "chatgpt";
      return {
        id: turnId, state: "completed", reason: null, text: `answer ${provider}`,
        conversationUrl: provider === "chatgpt" ? "https://chatgpt.com/c/1" : "https://gemini.google.com/app/1",
        conversationId: null, sendCommittedAt: 1000, targetId: `target-${provider}`,
        startedAt: "2026-11-29T00:00:00.000Z", finishedAt: "2026-11-29T00:00:01.000Z",
      };
    },
    maybeRepoFallback: async () => ({ attempted: false }),
    stageCdpResponse: async () => ({ stageRoot: "/tmp/staged", staged: [] }),
    deleteOneOffConversation: async () => ({ status: "skipped" }),
  };
  return { deps, createCalls, turnIdsByRequest };
}

async function fanoutAsk(home, deps, { requestId, prompt, outDir }) {
  const stdout = mockStream();
  const res = await runCdpCommand(
    ["ask", "--providers", "chatgpt,gemini", "--prompt", prompt, "--request-id", requestId,
      "--json", "--out-dir", outDir],
    { home, stdout, stderr: mockStream(), ...deps },
  );
  return { res, parsed: JSON.parse(stdout.output) };
}

test("R43/item 2 fanout CLI: each child gets an N1 task record with turnId + bound target", async () => {
  await withHome(async (home) => {
    const { deps, createCalls } = brokerDeps();
    const outDir = path.join(home, "run");
    const { res, parsed } = await fanoutAsk(home, deps, {
      requestId: "fan-1", prompt: "Say hi", outDir,
    });
    assert.equal(res.code, 0);
    assert.equal(parsed.state, "completed");
    assert.equal(createCalls.length, 2);
    assert.deepEqual(createCalls.map((call) => call.requestId).sort(),
      ["fan-1:chatgpt", "fan-1:gemini"]);
    const byProvider = Object.fromEntries(parsed.results.map((result) => [result.provider, result]));
    for (const provider of ["chatgpt", "gemini"]) {
      const record = await readTaskRecord(home, `fan-1:${provider}`);
      assert.ok(record, `child record exists for ${provider}`);
      assert.equal(record.turnId, byProvider[provider].turnId);
      assert.equal(record.targetId, `target-${provider}`);
      assert.equal(record.requestId, `fan-1:${provider}`);
    }
    // The run record on disk carries the same binding.
    const saved = JSON.parse(await readFile(path.join(outDir, "fanout.json"), "utf8"));
    const savedByProvider = Object.fromEntries(saved.results.map((result) => [result.provider, result]));
    assert.equal(savedByProvider.chatgpt.targetId, "target-chatgpt");
    assert.equal(savedByProvider.gemini.targetId, "target-gemini");
    // No parent record for a plain fan-out run: the base id is only the
    // request-id prefix, not a task of its own.
    assert.equal(await readTaskRecord(home, "fan-1"), null);
  });
});

test("R43/item 2 fanout CLI: same base id + different brief fails both children closed, nothing sent", async () => {
  await withHome(async (home) => {
    const { deps, createCalls } = brokerDeps();
    const outDir = path.join(home, "run");
    const first = await fanoutAsk(home, deps, { requestId: "fan-2", prompt: "Say hi", outDir });
    assert.equal(first.res.code, 0);
    assert.equal(createCalls.length, 2);
    const second = await fanoutAsk(home, deps, { requestId: "fan-2", prompt: "A different brief", outDir });
    assert.equal(second.res.code, 1);
    assert.equal(second.parsed.state, "failed");
    assert.ok(second.parsed.results.every((result) => result.status === "failed"));
    assert.ok(second.parsed.results.every((result) => result.reason === "request_id_conflict"));
    assert.equal(createCalls.length, 2, "no child was created for the conflicting brief");
  });
});

test("R43/item 2 fanout CLI: identical re-run replays both children, same turn ids", async () => {
  await withHome(async (home) => {
    const { deps, createCalls } = brokerDeps();
    const outDir = path.join(home, "run");
    const args = { requestId: "fan-3", prompt: "Say hi", outDir };
    const first = await fanoutAsk(home, deps, args);
    assert.equal(first.res.code, 0);
    const firstTurns = Object.fromEntries(
      first.parsed.results.map((result) => [result.provider, result.turnId]));
    const second = await fanoutAsk(home, deps, args);
    assert.equal(second.res.code, 0);
    const secondTurns = Object.fromEntries(
      second.parsed.results.map((result) => [result.provider, result.turnId]));
    assert.deepEqual(secondTurns, firstTurns);
    assert.ok(second.parsed.results.every((result) => result.replayed === true));
    assert.equal(createCalls.length, 4, "broker replayed both creates; no new turn minted");
  });
});

// --- Child read-back: pins + the wrong-tab hole -----------------------------

const TURN_ID = "00000000-0000-4000-8000-000000000302";
const BROKER_RECORD = { host: "127.0.0.1", port: 41999, token: "tok" };
const CHILD_URL = "https://chatgpt.com/c/child";
const BOUND_TARGET = "target-child";
const OTHER_TARGET = "target-other";

function childTurn(overrides = {}) {
  return {
    id: TURN_ID,
    provider: "chatgpt",
    state: "running",
    targetId: BOUND_TARGET,
    conversationUrl: CHILD_URL,
    ...overrides,
  };
}

function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms) => { t += ms; } };
}

test("R43/item 2 read: completed child turn replays identically from the result store", async () => {
  await withHome(async (home) => {
    const stored = {
      state: "completed", text: "child answer", turnId: TURN_ID,
      provider: "chatgpt", conversationUrl: CHILD_URL, targetId: BOUND_TARGET,
    };
    const deps = {
      resultStore: { readResult: async () => stored },
      turnStore: { readTurn: async () => childTurn({ state: "completed" }) },
      journal: { readCommit: async () => null },
      discoverBroker: async () => null,
      getTurn: async () => { throw new Error("broker must not be consulted for a stored result"); },
    };
    const first = await readConversation({ home, taskId: TURN_ID, deps });
    const second = await readConversation({ home, taskId: TURN_ID, deps });
    assert.deepEqual(second, first);
    assert.equal(first.status, "completed");
    assert.equal(first.text, "child answer");
    assert.equal(first.taskId, TURN_ID);
    assert.equal(first.targetId, BOUND_TARGET);
    assert.equal(first.source, "result-store");
  });
});

test("R43/item 2 read: bound tab gone + broker down fails closed as tab_missing (pin)", async () => {
  await withHome(async (home) => {
    const tracker = {};
    const result = await readConversation({
      home,
      taskId: TURN_ID,
      deps: {
        resultStore: { readResult: async () => null },
        turnStore: { readTurn: async () => childTurn() },
        journal: { readCommit: async () => null },
        discoverBroker: async () => null,
        getTurn: async () => { throw Object.assign(new Error("timeout"), { code: "BROKER_TIMEOUT" }); },
        recoverBrowser: async () => ({ chrome: { port: 9222 } }),
        connectCdp: async () => ({ close: () => { tracker.closed = true; } }),
        driver: { listPageTargets: async () => [] },
      },
    });
    assert.equal(result.status, "tab_missing");
    assert.equal(result.reason, "SESSION_TAB_MISSING");
    assert.equal(result.targetId, BOUND_TARGET);
    assert.equal(result.text, "");
    assert.equal(tracker.closed, true);
  });
});

test("R43/item 2 read: bound tab gone but a same-URL tab exists -> fails closed, never reads the other tab", async () => {
  await withHome(async (home) => {
    let attachCalls = 0;
    let readCalls = 0;
    const { now, sleep } = clock();
    const result = await readConversation({
      home,
      taskId: TURN_ID,
      deps: {
        now,
        sleep,
        resultStore: { readResult: async () => null },
        turnStore: { readTurn: async () => childTurn() },
        journal: { readCommit: async () => null },
        discoverBroker: async () => BROKER_RECORD,
        getTurn: async () => ({ status: 200, json: childTurn() }),
        recoverBrowser: async () => ({ chrome: { port: 9222 } }),
        connectCdp: async () => ({ close: () => {} }),
        driver: {
          // The bound tab is gone; another tab shows the SAME
          // conversation URL. Old code attached to it by URL and
          // returned its answer; new code must fail closed.
          listPageTargets: async () => [{ targetId: OTHER_TARGET, url: CHILD_URL }],
          attachTab: async () => { attachCalls += 1; return { sessionId: "sess-1" }; },
          readTurnState: async () => {
            readCalls += 1;
            return {
              answerText: "wrong tab answer", answerActionsVisible: true,
              userTurns: 1, answerTurns: 1, pendingCount: 0, stopVisible: false,
            };
          },
        },
      },
    });
    assert.equal(result.status, "tab_missing");
    assert.equal(result.state, "tab_missing");
    assert.equal(result.reason, "SESSION_TAB_MISSING");
    assert.equal(result.text, "");
    assert.equal(attachCalls, 0, "never attached to the same-URL tab");
    assert.equal(readCalls, 0, "never read the same-URL tab");
  });
});

test("R43/item 2 read: bound tab live among same-URL tabs -> reads its own tab (pin)", async () => {
  await withHome(async (home) => {
    const attached = [];
    const { now, sleep } = clock();
    const result = await readConversation({
      home,
      taskId: TURN_ID,
      deps: {
        now,
        sleep,
        resultStore: { readResult: async () => null },
        turnStore: { readTurn: async () => childTurn() },
        journal: { readCommit: async () => null },
        discoverBroker: async () => BROKER_RECORD,
        getTurn: async () => ({ status: 200, json: childTurn() }),
        recoverBrowser: async () => ({ chrome: { port: 9222 } }),
        connectCdp: async () => ({ close: () => {} }),
        driver: {
          listPageTargets: async () => [
            { targetId: OTHER_TARGET, url: CHILD_URL },
            { targetId: BOUND_TARGET, url: CHILD_URL },
          ],
          attachTab: async (_cdp, targetId) => { attached.push(targetId); return { sessionId: "sess-1" }; },
          readTurnState: async () => ({
            answerText: "bound tab answer", answerActionsVisible: true,
            userTurns: 1, answerTurns: 1, pendingCount: 0, stopVisible: false,
          }),
        },
      },
    });
    assert.equal(result.status, "completed");
    assert.equal(result.text, "bound tab answer");
    assert.equal(result.targetId, BOUND_TARGET);
    assert.deepEqual(attached, [BOUND_TARGET], "attached to the bound tab, not the same-URL twin");
  });
});

test("R43/item 2 read: URL read still attaches by URL (no bound target, pin)", async () => {
  await withHome(async (home) => {
    const attached = [];
    const { now, sleep } = clock();
    const result = await readConversation({
      home,
      url: CHILD_URL,
      deps: {
        now,
        sleep,
        recoverBrowser: async () => ({ chrome: { port: 9222 } }),
        connectCdp: async () => ({ close: () => {} }),
        driver: {
          listPageTargets: async () => [{ targetId: OTHER_TARGET, url: CHILD_URL }],
          attachTab: async (_cdp, targetId) => { attached.push(targetId); return { sessionId: "sess-1" }; },
          readTurnState: async () => ({
            answerText: "url tab answer", answerActionsVisible: true,
            userTurns: 1, answerTurns: 1, pendingCount: 0, stopVisible: false,
          }),
        },
      },
    });
    assert.equal(result.status, "completed");
    assert.equal(result.text, "url tab answer");
    assert.deepEqual(attached, [OTHER_TARGET]);
  });
});
