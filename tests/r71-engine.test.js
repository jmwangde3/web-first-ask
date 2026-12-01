// Round 71: engine wiring — item 4 (main) the passive 429 monitor
// fails the turn fast before submit, and item 6 (neon) Temporary Chat
// navigates ChatGPT to its temp URL / enables Gemini's temp-chat
// button and records tempChatApplied. Style follows the runCdpTurn
// tests in tests/cdp-cli.test.js (mock driver + mock cdp).
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCdpTurn } from "../src/engines/cdp-engine.js";

function mockRecoverBrowser(port = 9222) {
  return async () => ({
    action: "SAFE_START",
    reason: "no_lock_profile_free",
    evidence: {},
    chrome: { pid: 4242, port },
  });
}

function baseDriver(overrides = {}) {
  return {
    openTab: async (cdp, url, options) => {
      const tab = { targetId: "target-1", sessionId: "session-1" };
      if (typeof options?.onAttached === "function") await options.onAttached(tab);
      return tab;
    },
    waitForEditor: async () => true,
    readTurnState: async () => ({ userTurns: 0, answerTurns: 0 }),
    typePrompt: async () => ({ typedChars: 5 }),
    submitTurn: async () => ({ submittedAt: Date.now() }),
    waitForCompletion: async () => ({
      status: "completed",
      reason: "completed",
      text: "mock answer",
      evidence: { answerChars: 11 },
    }),
    ...overrides,
  };
}

function mockCdp() {
  return {
    ws: {},
    send: async (method) => {
      if (method === "Runtime.evaluate") return { result: { value: "https://chatgpt.com/c/test-id" } };
      return {};
    },
    close: () => {},
  };
}

// Round 73: these tests mock the browser entirely, so they must not touch
// the real shared WFA_HOME — runCdpTurn's outer finally records the last
// turn (Store lock on <home>/last-turn.lock), and a release whose unlink
// is slow leaves a file the next test in this process waits on (round-72
// full-run flake). Each test gets its own temp home.
async function withTempHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r71-engine-"));
  try {
    return await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("r71 engine: a 429 seen during page load fails the turn before any typing", async () => {
  await withTempHome(async (home) => {
    let typed = 0;
    let submitted = 0;
    let monitorDisposed = false;
    const createNetworkMonitor = ({ onRestriction }) => ({
      attach: async () => {
        // Simulate the monitor firing while the page loads.
        onRestriction({ category: "rate_limit", reason: "provider_rate_limited", signal: "network_http_429", httpStatus: 429, requestId: "r1" });
        return { enabled: true };
      },
      dispose: () => { monitorDisposed = true; },
    });
    const driver = baseDriver({
      typePrompt: async () => { typed += 1; return { typedChars: 5 }; },
      submitTurn: async () => { submitted += 1; return { submittedAt: Date.now() }; },
    });
    const result = await runCdpTurn({
      provider: "chatgpt",
      prompt: "hello",
      home,
      mode: "background",
      minIntervalMs: 0,
      deps: {
        recoverBrowser: mockRecoverBrowser(),
        connectCdp: async () => mockCdp(),
        driver,
        createNetworkMonitor,
      },
    });
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "provider_rate_limited");
    assert.equal(result.evidence?.signal, "network_http_429");
    assert.equal(result.evidence?.httpStatus, 429);
    assert.equal(typed, 0, "nothing is typed after a restriction is seen");
    assert.equal(submitted, 0, "nothing is submitted after a restriction is seen");
    assert.equal(monitorDisposed, true, "the monitor is disposed with the turn");
  });
});
test("r71 engine: no 429 means the turn runs normally and the monitor is disposed", async () => {
  await withTempHome(async (home) => {
    let disposed = false;
    const createNetworkMonitor = () => ({
      attach: async () => ({ enabled: true }),
      dispose: () => { disposed = true; },
    });
    const result = await runCdpTurn({
      provider: "chatgpt",
      prompt: "hello",
      home,
      mode: "background",
      minIntervalMs: 0,
      deps: {
        recoverBrowser: mockRecoverBrowser(),
        connectCdp: async () => mockCdp(),
        driver: baseDriver(),
        createNetworkMonitor,
      },
    });
    assert.equal(result.status, "completed");
    assert.equal(result.text, "mock answer");
    assert.equal(disposed, true);
  });
});
test("r71 engine: a monitor attach failure never fails the turn", async () => {
  await withTempHome(async (home) => {
    const createNetworkMonitor = () => ({
      attach: async () => { throw new Error("Network.enable refused"); },
      dispose: () => {},
    });
    const result = await runCdpTurn({
      provider: "chatgpt",
      prompt: "hello",
      home,
      mode: "background",
      minIntervalMs: 0,
      deps: {
        recoverBrowser: mockRecoverBrowser(),
        connectCdp: async () => mockCdp(),
        driver: baseDriver(),
        createNetworkMonitor,
      },
    });
    assert.equal(result.status, "completed");
  });
});
test("r71 engine: temp chat navigates ChatGPT to the temporary-chat URL", async () => {
  await withTempHome(async (home) => {
    let openedUrl = null;
    const driver = baseDriver({
      openTab: async (cdp, url, options) => {
        openedUrl = url;
        const tab = { targetId: "target-1", sessionId: "session-1" };
        if (typeof options?.onAttached === "function") await options.onAttached(tab);
        return tab;
      },
    });
    const result = await runCdpTurn({
      provider: "chatgpt",
      prompt: "hello",
      home,
      mode: "background",
      minIntervalMs: 0,
      tempChat: true,
      deps: {
        recoverBrowser: mockRecoverBrowser(),
        connectCdp: async () => mockCdp(),
        driver,
      },
    });
    assert.equal(result.status, "completed");
    assert.equal(openedUrl, "https://chatgpt.com/?temporary-chat=true");
    assert.equal(result.evidence?.tempChatApplied, true);
  });
});
test("r71 engine: temp chat enables Gemini via the toolbar button and records it", async () => {
  await withTempHome(async (home) => {
    let enableCalls = 0;
    const driver = baseDriver({
      enableTempChat: async () => {
        enableCalls += 1;
        return { applied: true, clickPath: "trusted" };
      },
    });
    const result = await runCdpTurn({
      provider: "gemini",
      geminiMode: "chat",
      prompt: "hello",
      home,
      mode: "background",
      minIntervalMs: 0,
      tempChat: true,
      deps: {
        recoverBrowser: mockRecoverBrowser(),
        connectCdp: async () => mockCdp(),
        driver,
      },
    });
    assert.equal(result.status, "completed");
    assert.equal(enableCalls, 1);
    assert.equal(result.evidence?.tempChatApplied, true);
  });
});
test("r71 engine: temp chat not applied is recorded as false, turn proceeds normally", async () => {
  await withTempHome(async (home) => {
    const driver = baseDriver({
      enableTempChat: async () => ({ applied: false, clickPath: null }),
    });
    const result = await runCdpTurn({
      provider: "gemini",
      geminiMode: "chat",
      prompt: "hello",
      home,
      mode: "background",
      minIntervalMs: 0,
      tempChat: true,
      deps: {
        recoverBrowser: mockRecoverBrowser(),
        connectCdp: async () => mockCdp(),
        driver,
      },
    });
    assert.equal(result.status, "completed");
    assert.equal(result.evidence?.tempChatApplied, false);
  });
});
test("r71 engine: without temp chat the evidence carries no tempChatApplied", async () => {
  await withTempHome(async (home) => {
    const result = await runCdpTurn({
      provider: "chatgpt",
      prompt: "hello",
      home,
      mode: "background",
      minIntervalMs: 0,
      deps: {
        recoverBrowser: mockRecoverBrowser(),
        connectCdp: async () => mockCdp(),
        driver: baseDriver(),
      },
    });
    assert.equal(result.status, "completed");
    assert.equal(result.evidence?.tempChatApplied, undefined);
  });
});
