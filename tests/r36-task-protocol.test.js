import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  bindTaskTarget,
  completeTaskSubmission,
  hashTaskPayload,
  prepareTaskSubmission,
  readTaskRecord,
  requireLiveTarget,
} from "../src/task-protocol.js";
import { computeRequestHash } from "../src/broker/server.js";
import { hashPrompt } from "../src/broker/journal.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { runCdpTurn } from "../src/engines/cdp-engine.js";
import { readConversation } from "../src/engines/cdp-read.js";
import * as defaultDriver from "../src/browser/driver.js";

// ---------------------------------------------------------------------------
// R36/item 6 (N1 first batch: N1 + N2 + N3, CODE-TASK-4D).
//
// N1 — pre-send persistence + request_id idempotency + target-ID binding
// + SESSION_TAB_MISSING fail-closed (new src/task-protocol.js, wired
// into handleAsk for an explicit --request-id only).
// N2 — no tab close on finish + ChatGPT headless downgraded to
// background (requirement 13: ChatGPT always headful-hidden, headless
// Gemini-only). bringToFront:false holds by code read (no
// Page.bringToFront anywhere in src/) and detached:true already holds
// (launchChrome); the live parts (foreground never changes, Chrome
// starts once) are round-37 verification items.
// N3 — wfa read by taskId fails closed when the bound tab is gone
// (readConversation), instead of opening a new tab by URL.
// ---------------------------------------------------------------------------

async function withHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r36-n1-"));
  try {
    return await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const PAYLOAD = {
  provider: "chatgpt",
  prompt: "Say hi",
  conversationId: null,
  mode: "background",
  settleMs: 1000,
  stallTimeoutMs: 2000,
  hardTimeoutMs: 3000,
  minIntervalMs: undefined,
  geminiMode: undefined,
  downloadDir: undefined,
  files: [],
};

test("R36/item 6 N1: CLI fingerprint agrees with the broker's computeRequestHash", () => {
  const promptSha256 = hashPrompt(PAYLOAD.prompt);
  const brokerHash = computeRequestHash(
    {
      provider: PAYLOAD.provider,
      conversationId: PAYLOAD.conversationId,
      mode: PAYLOAD.mode,
      settleMs: PAYLOAD.settleMs,
      stallTimeoutMs: PAYLOAD.stallTimeoutMs,
      hardTimeoutMs: PAYLOAD.hardTimeoutMs,
      minIntervalMs: PAYLOAD.minIntervalMs,
      geminiMode: PAYLOAD.geminiMode,
      downloadDir: PAYLOAD.downloadDir,
      files: PAYLOAD.files,
    },
    promptSha256,
  );
  assert.equal(hashTaskPayload(PAYLOAD), brokerHash);
  // ... and with files present (the broker only hashes non-empty lists).
  const withFiles = { ...PAYLOAD, files: ["/tmp/a.txt", "/tmp/b.md"] };
  assert.equal(
    hashTaskPayload(withFiles),
    computeRequestHash({ ...withFiles, files: withFiles.files }, promptSha256),
  );
  assert.notEqual(hashTaskPayload(withFiles), hashTaskPayload(PAYLOAD));
  assert.notEqual(hashTaskPayload({ ...PAYLOAD, prompt: "Say bye" }), hashTaskPayload(PAYLOAD));
  assert.notEqual(hashTaskPayload({ ...PAYLOAD, mode: "visible" }), hashTaskPayload(PAYLOAD));
});

test("R36/item 6 N1: prepare/complete/bind round-trip, replay, and conflict", async () => {
  await withHome(async (home) => {
    const first = await prepareTaskSubmission({ home, requestId: "req-1", payload: PAYLOAD });
    assert.equal(first.replay, false);
    assert.equal(first.turnId, null);
    const stored = await readTaskRecord(home, "req-1");
    assert.equal(stored.requestId, "req-1");
    assert.equal(stored.requestHash, first.requestHash);
    assert.equal(stored.turnId, null);
    // Exactly one record file, written 0600 like the broker's own store.
    // (The mode itself is asserted in the separate POSIX-only test
    // below — R37/item 1.)
    const files = await readdir(path.join(home, "tasks"));
    assert.equal(files.length, 1);
    assert.match(files[0], /^[0-9a-f]{64}\.json$/);
    // Same id + same payload before any submit: replay, no turn yet.
    const again = await prepareTaskSubmission({ home, requestId: "req-1", payload: PAYLOAD });
    assert.equal(again.replay, true);
    assert.equal(again.turnId, null);
    // Complete the submission, then the replay carries the turn id.
    await completeTaskSubmission({ home, requestId: "req-1", turnId: "turn-1", requestHash: first.requestHash });
    const replay = await prepareTaskSubmission({ home, requestId: "req-1", payload: PAYLOAD });
    assert.equal(replay.replay, true);
    assert.equal(replay.turnId, "turn-1");
    // Bind the target tab.
    await bindTaskTarget({ home, requestId: "req-1", turnId: "turn-1", targetId: "target-9", conversationUrl: "https://chatgpt.com/c/abc" });
    const bound = await readTaskRecord(home, "req-1");
    assert.equal(bound.targetId, "target-9");
    assert.equal(bound.conversationUrl, "https://chatgpt.com/c/abc");
    // Same id + different payload: conflict, no send, record untouched.
    await assert.rejects(
      () => prepareTaskSubmission({ home, requestId: "req-1", payload: { ...PAYLOAD, prompt: "Different" } }),
      { code: "REQUEST_ID_CONFLICT" },
    );
    assert.equal((await readTaskRecord(home, "req-1")).turnId, "turn-1");
    // A bind for another turn id does not overwrite this record's turn.
    await bindTaskTarget({ home, requestId: "req-1", turnId: "turn-other", targetId: "target-x" });
    assert.equal((await readTaskRecord(home, "req-1")).targetId, "target-9");
    // Unknown request id: no record, no throw. Completing one rebuilds
    // the record from the passed hash (the record-deleted-mid-flight
    // path) instead of dropping the turn id.
    assert.equal(await readTaskRecord(home, "req-nope"), null);
    const rebuilt = await completeTaskSubmission({ home, requestId: "req-nope", turnId: "turn-z", requestHash: "abc" });
    assert.equal(rebuilt.turnId, "turn-z");
    assert.equal(rebuilt.requestHash, "abc");
    assert.equal((await readTaskRecord(home, "req-nope")).turnId, "turn-z");
  });
});

// R37/item 1: the task record file is written 0600 — POSIX only.
// Windows ignores chmod 0600 and the file comes back 0666 (438), so
// R36 live failed this assertion as 438 !== 384. The assertion is
// skipped on win32; product code is unchanged (writeTaskRecord still
// passes mode: 0o600, a best-effort on Windows).
test("R37/item 1 N1: task record file is written 0600 (POSIX only)", { skip: process.platform === "win32" }, async () => {
  await withHome(async (home) => {
    await prepareTaskSubmission({ home, requestId: "req-1", payload: PAYLOAD });
    const files = await readdir(path.join(home, "tasks"));
    assert.equal(files.length, 1);
    assert.equal((await stat(path.join(home, "tasks", files[0]))).mode & 0o777, 0o600);
  });
});

test("R36/item 6 N1: requireLiveTarget is a pure fail-closed check", () => {
  assert.equal(requireLiveTarget([{ targetId: "a" }, { targetId: "b" }], "b"), true);
  assert.throws(() => requireLiveTarget([{ targetId: "a" }], "b"), { code: "SESSION_TAB_MISSING" });
  assert.throws(() => requireLiveTarget([], "b"), { code: "SESSION_TAB_MISSING" });
  assert.throws(() => requireLiveTarget([{ targetId: "a" }], null), { code: "SESSION_TAB_MISSING" });
});

function createMockStream() {
  let content = "";
  return {
    write: (chunk) => { content += chunk; return true; },
    get output() { return content; },
  };
}

function mockCdpAsk({ turn, createCalls }) {
  const record = { instanceId: "test", pid: 1, port: 1 };
  return {
    record,
    ensureBroker: async () => record,
    createTurn: async (_record, _payload) => {
      createCalls.push(_payload);
      return { status: 202, json: { id: "turn-1", state: "queued" } };
    },
    waitForTurn: async () => turn,
    waitForSubmission: async () => ({ ...turn, sendCommittedAt: 123 }),
    maybeRepoFallback: async () => ({ attempted: false }),
    stageCdpResponse: async () => ({ stageRoot: "/tmp/stage", manifestPath: "/tmp/stage/m.json", files: [] }),
    deleteOneOffConversation: async (args) => ({ status: "deleted", provider: args.provider, conversationUrl: args.conversationUrl }),
  };
}

const COMPLETED_TURN = {
  id: "turn-1",
  state: "completed",
  text: "the answer",
  reason: null,
  provider: "chatgpt",
  conversationId: null,
  conversationUrl: "https://chatgpt.com/c/one-off-1",
  targetId: "target-1",
  sendCommittedAt: 123,
  evidence: null,
};

test("R36/item 6 N1 handleAsk: same --request-id + same payload replays the original turn, never creates again", async () => {
  await withHome(async (home) => {
    const createCalls = [];
    const deps = mockCdpAsk({ turn: COMPLETED_TURN, createCalls });
    const stdout = createMockStream();
    const stderr = createMockStream();
    const first = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "Say hi", "--request-id", "req-n1", "--json"],
      { home, stdout, stderr, ...deps },
    );
    assert.equal(first.code, 0);
    assert.equal(createCalls.length, 1);
    assert.equal(JSON.parse(stdout.output).id, "turn-1");
    assert.equal(JSON.parse(stdout.output).replayed, undefined);
    const stored = await readTaskRecord(home, "req-n1");
    assert.equal(stored.turnId, "turn-1");
    assert.equal(stored.targetId, "target-1");
    assert.equal(stored.conversationUrl, "https://chatgpt.com/c/one-off-1");

    const stdout2 = createMockStream();
    const second = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "Say hi", "--request-id", "req-n1", "--json"],
      { home, stdout: stdout2, stderr, ...deps },
    );
    assert.equal(second.code, 0);
    assert.equal(createCalls.length, 1, "no second createTurn — no second send");
    const parsed = JSON.parse(stdout2.output);
    assert.equal(parsed.id, "turn-1", "the original task id is returned");
    assert.equal(parsed.replayed, true);
  });
});

test("R36/item 6 N1 handleAsk: same --request-id + different payload fails closed before any broker call", async () => {
  await withHome(async (home) => {
    const createCalls = [];
    const deps = mockCdpAsk({ turn: COMPLETED_TURN, createCalls });
    await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "Say hi", "--request-id", "req-n1"],
      { home, stdout: createMockStream(), stderr: createMockStream(), ...deps },
    );
    assert.equal(createCalls.length, 1);
    // runCdpCommand converts a throw into { code: 1, error } — the
    // conflict surfaces there, never as a send.
    const stderr2 = createMockStream();
    const conflict = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "Say something else", "--request-id", "req-n1"],
      { home, stdout: createMockStream(), stderr: stderr2, ...deps },
    );
    assert.equal(conflict.code, 1);
    assert.equal(conflict.error?.code, "REQUEST_ID_CONFLICT");
    assert.match(stderr2.output, /REQUEST_ID_CONFLICT/);
    assert.equal(createCalls.length, 1, "the conflicting run never reached createTurn");
  });
});

test("R36/item 6 N1 handleAsk: no --request-id writes no task record", async () => {
  await withHome(async (home) => {
    const createCalls = [];
    const deps = mockCdpAsk({ turn: COMPLETED_TURN, createCalls });
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "Say hi", "--json"],
      { home, stdout: createMockStream(), stderr: createMockStream(), requestId: "auto-uuid-1", ...deps },
    );
    assert.equal(res.code, 0);
    assert.equal(createCalls.length, 1);
    assert.equal(createCalls[0].requestId, "auto-uuid-1");
    await assert.rejects(() => readFile(path.join(home, "tasks", "x.json"), "utf8"));
  });
});

// --- N2 ---

function makeCdp() {
  return {
    targets: [],
    async send(method, params = {}) {
      if (method === "Target.getTargets") return { targetInfos: this.targets.map((target) => ({ ...target })) };
      if (method === "Target.createTarget") {
        const targetId = "anchor-target";
        this.targets.push({ targetId, type: "page", url: params.url || "about:blank" });
        return { targetId };
      }
      return {};
    },
    close() {},
  };
}

async function runLoggedOutTurn({ provider, mode }) {
  let recoverMode = null;
  const result = await runCdpTurn({
    provider,
    prompt: "test",
    mode,
    minIntervalMs: 0,
    deps: {
      skipTurnLock: true,
      enforceCooldown: async () => {},
      recordLastTurn: async () => {},
      withSendSlot: async (_provider, fn) => fn(),
      pace: async () => {},
      recoverBrowser: async (args) => {
        recoverMode = args.mode;
        return { action: "ADOPT", chrome: { pid: 123, port: 9222 } };
      },
      connectCdp: async () => makeCdp(),
      driver: {
        ...defaultDriver,
        openTab: async () => ({ targetId: "work-target", sessionId: "work-session" }),
        waitForEditor: async () => true,
        readTurnState: async () => ({ loggedOut: true, title: "ChatGPT" }),
      },
    },
  });
  return { result, recoverMode };
}

test("R36/item 6 N2: ChatGPT --mode headless is downgraded to background, reported honestly", async () => {
  const { result, recoverMode } = await runLoggedOutTurn({ provider: "chatgpt", mode: "headless" });
  assert.equal(result.status, "needs_human");
  assert.equal(recoverMode, "background", "the browser is launched headful-hidden, never headless");
  assert.equal(result.browser.mode, "background");
  assert.equal(result.browser.modeRequested, "headless");
  assert.equal(result.browser.modeDowngradeReason, "chatgpt-headless-unsupported");
});

test("R36/item 6 N2: Gemini --mode headless stays headless", async () => {
  const { result, recoverMode } = await runLoggedOutTurn({ provider: "gemini", mode: "headless" });
  assert.equal(result.status, "needs_human");
  assert.equal(recoverMode, "headless");
  assert.equal(result.browser.mode, "headless");
  assert.equal("modeRequested" in result.browser, false);
});

test("R36/item 6 N2: ChatGPT background mode is unchanged (no downgrade fields)", async () => {
  const { result, recoverMode } = await runLoggedOutTurn({ provider: "chatgpt", mode: "background" });
  assert.equal(recoverMode, "background");
  assert.equal(result.browser.mode, "background");
  assert.equal("modeRequested" in result.browser, false);
});

// --- N3 ---

function makeReadCdp({ targets = [] } = {}) {
  const calls = [];
  const state = {
    targets: targets.map((target) => ({ ...target })),
    calls,
    closed: false,
    async send(method, params = {}, sessionId) {
      calls.push({ method, params, sessionId });
      if (method === "Target.getTargets") return { targetInfos: state.targets.map((target) => ({ ...target })) };
      if (method === "Target.attachToTarget") return { sessionId: `session-${params.targetId}` };
      if (method === "Target.closeTarget") return { success: true };
      return {};
    },
    close() { state.closed = true; },
  };
  return state;
}

test("R36/item 6 N3: read --task-id with the bound tab gone fails SESSION_TAB_MISSING and opens nothing", async () => {
  const cdp = makeReadCdp({ targets: [] });
  let openCalls = 0;
  let attachCalls = 0;
  const result = await readConversation({
    home: "/tmp/wfa-read-test",
    taskId: "turn-missing",
    deps: {
      resultStore: {
        readResult: async () => ({
          turnId: "turn-missing",
          provider: "chatgpt",
          state: "running",
          conversationUrl: "https://chatgpt.com/c/missing",
          targetId: "gone-target",
        }),
      },
      discoverBroker: async () => null,
      recoverBrowser: async () => ({ action: "ADOPT", chrome: { port: 9222 } }),
      connectCdp: async () => cdp,
      driver: {
        listPageTargets: defaultDriver.listPageTargets,
        openTab: async () => { openCalls++; return { targetId: "new", sessionId: "new-session" }; },
        attachTab: async () => { attachCalls++; return { targetId: "gone-target", sessionId: "s" }; },
      },
    },
  });
  assert.equal(result.status, "tab_missing");
  assert.equal(result.reason, "SESSION_TAB_MISSING");
  assert.equal(openCalls, 0, "no new tab is opened for a bound task");
  assert.equal(attachCalls, 0, "nothing to attach to");
});

test("R36/item 6 N3: read --task-id with the bound tab live attaches to it and opens nothing", async () => {
  const cdp = makeReadCdp({ targets: [{ targetId: "live-target", type: "page", url: "https://chatgpt.com/c/missing" }] });
  let openCalls = 0;
  let attachCalls = 0;
  const result = await readConversation({
    home: "/tmp/wfa-read-test",
    taskId: "turn-live",
    deps: {
      resultStore: {
        readResult: async () => ({
          turnId: "turn-live",
          provider: "chatgpt",
          state: "running",
          conversationUrl: "https://chatgpt.com/c/missing",
          targetId: "live-target",
        }),
      },
      discoverBroker: async () => null,
      recoverBrowser: async () => ({ action: "ADOPT", chrome: { port: 9222 } }),
      connectCdp: async () => cdp,
      driver: {
        listPageTargets: defaultDriver.listPageTargets,
        openTab: async () => { openCalls++; return { targetId: "new", sessionId: "new-session" }; },
        attachTab: async () => { attachCalls++; return { targetId: "live-target", sessionId: "live-session" }; },
        readTurnState: async () => ({
          userTurns: 1, answerTurns: 1, answerText: "Partial text",
          answerActionsVisible: false, stopVisible: false,
        }),
      },
    },
  });
  assert.equal(attachCalls, 1, "the bound tab is attached to");
  assert.equal(openCalls, 0);
  assert.equal(result.status, "streaming");
});

test("R36/item 6 N3: read by URL with no matching tab still opens by URL (old behavior kept)", async () => {
  const cdp = makeReadCdp({ targets: [] });
  let openCalls = 0;
  const result = await readConversation({
    home: "/tmp/wfa-read-test",
    url: "https://chatgpt.com/c/thread-1",
    deps: {
      recoverBrowser: async () => ({ action: "ADOPT", chrome: { port: 9222 } }),
      connectCdp: async () => cdp,
      driver: {
        listPageTargets: defaultDriver.listPageTargets,
        openTab: async (_cdp, url) => {
          openCalls++;
          assert.equal(url, "https://chatgpt.com/c/thread-1");
          return { targetId: "opened-read-tab", sessionId: "opened-session" };
        },
        readTurnState: async () => ({
          userTurns: 1, answerTurns: 1, answerText: "Partial text",
          answerActionsVisible: false, stopVisible: false,
        }),
      },
    },
  });
  assert.equal(result.status, "streaming");
  assert.equal(openCalls, 1);
});
