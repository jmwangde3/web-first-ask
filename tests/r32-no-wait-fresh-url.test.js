import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runCdpTurn } from "../src/engines/cdp-engine.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { readConversation } from "../src/engines/cdp-read.js";
import { startBroker } from "../src/broker/server.js";
import { readResult } from "../src/broker/result-store.js";
import { readTurn } from "../src/broker/turn-store.js";
import * as conversationStore from "../src/browser/conversation-store.js";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";

const LANDING_URL = "https://chatgpt.com/";
const REAL_URL = "https://chatgpt.com/c/r32-fresh-aaaa1111";
const OTHER_URL = "https://chatgpt.com/c/r32-other-bbbb2222";
const NAMED_URL = "https://chatgpt.com/c/r32-named-cccc3333";

// Round 32, item 3: a fresh session only learns its real /c/<id> URL
// from the engine's completion-time refresh (cdp-engine.js). The
// submit-time handle still carries the landing URL by design (r29),
// and the broker + read paths faithfully persist whatever the engine
// returns — so a silent miss in that one read stranded the completed
// turn on the landing URL (R31 item 6). These tests drive runCdpTurn
// with a mock CDP layer: Runtime.evaluate is the only reader and it
// swallows every failure to "", so when it yields nothing the engine
// must fall back to the browser's target list for the same tab, and
// never adopt another tab's URL or fabricate one.
function createEngineDeps({
  evalOutcomes = ["real"],
  evalRealUrl = REAL_URL,
  targetInfos = [{ targetId: "target-1", url: REAL_URL, type: "page" }],
  counters = {},
} = {}) {
  const outcomes = [...evalOutcomes];
  const cdp = {
    send: async (method, params = {}) => {
      if (method === "Runtime.evaluate") {
        const outcome = outcomes.length > 0 ? outcomes.shift() : "real";
        if (outcome === "throw") {
          throw new Error("CDP_TIMEOUT: Runtime.evaluate timed out");
        }
        if (outcome === "empty") return { result: { value: "" } };
        if (outcome === "landing") return { result: { value: LANDING_URL } };
        return { result: { value: evalRealUrl } };
      }
      if (method === "Target.getTargets") {
        counters.getTargetsCalls = (counters.getTargetsCalls || 0) + 1;
        return { targetInfos };
      }
      if (method === "Target.closeTarget") return { success: true };
      return {};
    },
    close() {},
  };

  return {
    conversationStore,
    enforceCooldown: async () => {},
    recordLastTurn: async () => {},
    skipTurnLock: true,
    pace: async () => 0,
    recoverBrowser: async () => ({
      action: "ADOPT",
      chrome: { pid: 1234, port: 9222 },
    }),
    connectCdp: async () => cdp,
    driver: {
      openTab: async (_cdp, url) => {
        counters.openedUrls = [...(counters.openedUrls || []), url];
        return { targetId: "target-1", sessionId: "session-1" };
      },
      waitForEditor: async () => true,
      readTurnState: async () => ({
        userTurns: 0,
        answerTurns: 0,
        answerText: "",
        stopVisible: false,
        editorEmpty: true,
        loggedOut: false,
        pageError: null,
      }),
      typePrompt: async (_cdp, _sessionId, _adapter, prompt) => {
        counters.typed = (counters.typed || 0) + 1;
        return { typedChars: prompt.length, replacedChars: 0 };
      },
      submitTurn: async () => {
        counters.submitted = (counters.submitted || 0) + 1;
        return { submittedAt: Date.now() };
      },
      waitForCompletion: async () => ({
        status: "completed",
        reason: "completed",
        text: "R32_FRESH_ANSWER",
        evidence: {},
      }),
    },
  };
}

async function runFreshEngine(home, deps, extra = {}) {
  const patches = [];
  const result = await runCdpTurn({
    provider: "chatgpt",
    prompt: "fresh no-wait probe",
    home,
    onProgress: (patch) => {
      patches.push(patch);
    },
    ...extra,
    deps,
  });
  return { result, patches };
}

async function withHome(run) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r32-fresh-url-"));
  try {
    return await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("r32 fresh url: completion-time evaluate yields nothing, target list recovers the real /c/ URL", async () => {
  await withHome(async (home) => {
    const counters = {};
    const deps = createEngineDeps({ evalOutcomes: ["empty"], counters });
    const { result, patches } = await runFreshEngine(home, deps);

    assert.equal(result.status, "completed");
    assert.equal(result.conversationUrl, REAL_URL);
    assert.deepEqual(result.evidence.urlRefresh, { source: "targets" });
    // The completion-time publish carries the recovered URL (the
    // submit-time patch still carries the landing URL by design).
    assert.equal(patches.at(-1).conversationUrl, REAL_URL);
    assert.equal(patches[0].conversationUrl, LANDING_URL);
    // The tab opened at the landing URL; nothing was fabricated.
    assert.deepEqual(counters.openedUrls, [chatgptAdapter.url]);
  });
});

test("r32 fresh url: completion-time evaluate throws, target list recovers the real /c/ URL", async () => {
  await withHome(async (home) => {
    const counters = {};
    const deps = createEngineDeps({ evalOutcomes: ["throw"], counters });
    const { result, patches } = await runFreshEngine(home, deps);

    assert.equal(result.status, "completed");
    assert.equal(result.conversationUrl, REAL_URL);
    assert.deepEqual(result.evidence.urlRefresh, { source: "targets" });
    assert.equal(patches.at(-1).conversationUrl, REAL_URL);
  });
});

test("r32 fresh url: evaluate returns the real URL directly, target list is never consulted", async () => {
  await withHome(async (home) => {
    const counters = {};
    const deps = createEngineDeps({ evalOutcomes: ["real"], counters });
    const { result, patches } = await runFreshEngine(home, deps);

    assert.equal(result.status, "completed");
    assert.equal(result.conversationUrl, REAL_URL);
    assert.deepEqual(result.evidence.urlRefresh, { source: "evaluate" });
    assert.equal(patches.at(-1).conversationUrl, REAL_URL);
    assert.equal(counters.getTargetsCalls || 0, 0);
  });
});

test("r32 fresh url: both sources yield nothing usable, landing URL is kept honestly, never fabricated", async () => {
  await withHome(async (home) => {
    const counters = {};
    const deps = createEngineDeps({
      evalOutcomes: ["empty"],
      targetInfos: [],
      counters,
    });
    const { result, patches } = await runFreshEngine(home, deps);

    assert.equal(result.status, "completed");
    assert.equal(result.conversationUrl, LANDING_URL);
    assert.deepEqual(result.evidence.urlRefresh, { source: "none" });
    assert.equal(patches.at(-1).conversationUrl, LANDING_URL);
  });
});

test("r32 fresh url: target list without this tab's entry never donates another tab's URL", async () => {
  await withHome(async (home) => {
    const counters = {};
    const deps = createEngineDeps({
      evalOutcomes: ["empty"],
      targetInfos: [{ targetId: "target-OTHER", url: OTHER_URL, type: "page" }],
      counters,
    });
    const { result } = await runFreshEngine(home, deps);

    assert.equal(result.status, "completed");
    assert.equal(result.conversationUrl, LANDING_URL);
    assert.notEqual(result.conversationUrl, OTHER_URL);
    assert.deepEqual(result.evidence.urlRefresh, { source: "none" });
  });
});

test("r32 fresh url: named session keeps its restored URL even when the completion evaluate fails", async () => {
  await withHome(async (home) => {
    await conversationStore.saveSession(home, "chatgpt", "r32-named", {
      conversationUrl: NAMED_URL,
      turnCount: 1,
    });
    const counters = {};
    // First evaluate is the restore check (real URL, matches the
    // stored session); the completion-time evaluate yields nothing.
    const deps = createEngineDeps({
      evalOutcomes: ["real", "empty"],
      evalRealUrl: NAMED_URL,
      targetInfos: [{ targetId: "target-1", url: NAMED_URL, type: "page" }],
      counters,
    });
    const patches = [];
    const result = await runCdpTurn({
      provider: "chatgpt",
      prompt: "continue this conversation",
      home,
      conversationId: "r32-named",
      onProgress: (patch) => {
        patches.push(patch);
      },
      deps,
    });

    assert.equal(result.status, "completed");
    assert.equal(result.conversationUrl, NAMED_URL);
    assert.deepEqual(result.evidence.urlRefresh, { source: "targets" });
    assert.equal(patches.at(-1).conversationUrl, NAMED_URL);
    const session = await conversationStore.loadSession(home, "chatgpt", "r32-named");
    assert.equal(session.conversationUrl, NAMED_URL);
    assert.equal(session.turnCount, 2);
  });
});

// Broker + read acceptance: the --no-wait handle still carries the
// landing URL (submit-time knowledge, r29), but once the turn
// completes, read --task-id returns the real /c/<id> URL from the
// persisted result — the exact R31 item 6 symptom, mocked end to end.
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

function freshRunner({ delayMs = 800 } = {}) {
  return async (_turn, _signal, { onProgress }) => {
    await onProgress({
      conversationUrl: LANDING_URL,
      targetId: "r32-work",
      sendCommittedAt: Date.now(),
    });
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    await onProgress({ conversationUrl: REAL_URL, targetId: "r32-work" });
    return {
      status: "completed",
      text: "R32_FRESH_ANSWER",
      reason: "completed",
      conversationUrl: REAL_URL,
    };
  };
}

test("r32 fresh url: no-wait handle stays landing, post-completion read returns the real /c/ URL", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r32-nowait-read-"));
  let server;
  t.after(async () => {
    await server?.close();
    await rm(home, { recursive: true, force: true });
  });
  const stdout = createMockStream();
  const stderr = createMockStream();
  const res = await runCdpCommand([
    "ask",
    "--provider", "chatgpt",
    "--prompt", "no-wait fresh url probe",
    "--no-wait",
    "--no-stage",
    "--timeout", "30",
    "--min-interval", "0",
    "--request-id", "r32-nowait-fresh-1",
    "--json",
  ], {
    home,
    stdout,
    stderr,
    spawnBroker: async () => {
      server = await startBroker({
        home,
        mode: "off",
        idleTimeoutMs: 5000,
        runner: { run: freshRunner() },
      });
    },
  });

  assert.equal(res.code, 0);
  const handle = JSON.parse(stdout.output);
  assert.equal(handle.conversationUrl, LANDING_URL);
  assert.equal(handle.state, "running");

  // Wait for the broker to persist the completed result.
  const turnId = handle.id;
  let stored = null;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    stored = await readResult(home, turnId);
    if (stored?.state === "completed") break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(stored?.state, "completed");
  assert.equal(stored?.conversationUrl, REAL_URL);

  // The persisted turn snapshot is terminal too (the completion-time
  // publish is awaited before finish, so the running-state snapshot
  // cannot overwrite it).
  const turnRecord = await readTurn(home, turnId);
  assert.equal(turnRecord?.state, "completed");
  assert.equal(turnRecord?.conversationUrl, REAL_URL);

  const read = await readConversation({ home, taskId: turnId });
  assert.equal(read.status, "completed");
  assert.equal(read.conversationUrl, REAL_URL);
  assert.equal(read.text, "R32_FRESH_ANSWER");
});
