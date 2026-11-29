import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readConversation } from "../src/engines/cdp-read.js";
import * as defaultDriver from "../src/browser/driver.js";

// R45/item 11 — a URL-matched tab's DOM is cached from whenever that tab
// last loaded the conversation, so after the session is deleted a
// `read --url` that attaches to the leftover tab reports `completed`
// with the old body (round 31/42 live). The fix re-validates a completed
// verdict from a URL-matched tab against server state in a throwaway tab
// before returning it: a fresh tab that lands on the provider root ("/")
// means the session is gone and the read reports conversation_gone
// instead of the cached `completed`. Only the completed verdict is
// checked — every other verdict costs nothing — and the matched tab is
// never reloaded, navigated, or closed (it may be a completed turn's work
// tab, R36 N2). Task-bound reads never verify (they match by targetId and
// stay strict/fail-closed since R43). No live browser: targets, tabs, and
// page reads are stubbed; time is virtual (deps.now / deps.sleep).

const URL = "https://chatgpt.com/c/stale-123";
const LANDING = "https://chatgpt.com/";

function virtualClock() {
  let time = 0;
  const sleeps = [];
  return {
    now: () => time,
    sleep: async (ms) => { sleeps.push(ms); time += ms; },
    sleeps,
  };
}

function completedPage(text) {
  return {
    userTurns: 1, answerTurns: 1, answerText: text,
    answerActionsVisible: true, stopVisible: false, pendingCount: 0,
  };
}

function emptyPage() {
  return {
    userTurns: 0, answerTurns: 0, answerText: "",
    answerActionsVisible: null, stopVisible: false, pendingCount: 0,
  };
}

// Fake browser: targets are page tabs; openTab creates a new tab whose URL
// is the configured landing URL (what the fresh tab shows after load);
// readTurnState answers per targetId via pageFor; closeTarget removes the
// tab, like a real Chrome.
function makeWorld({ initialTargets = [], verifyLandingUrl = URL, pageFor = () => emptyPage() } = {}) {
  const calls = { open: [], attach: [], closeTarget: [], read: [] };
  const state = { targets: initialTargets.map((target) => ({ ...target, type: "page" })) };
  let created = 0;
  const cdp = {
    async send(method, params = {}) {
      if (method === "Target.getTargets") {
        return { targetInfos: state.targets.map((target) => ({ ...target })) };
      }
      if (method === "Target.closeTarget") {
        calls.closeTarget.push(params.targetId);
        state.targets = state.targets.filter((target) => target.targetId !== params.targetId);
        return {};
      }
      if (method === "Target.attachToTarget") return { sessionId: `session-${params.targetId}` };
      if (method === "Target.createTarget") {
        const targetId = `created-${state.targets.length + 1}`;
        state.targets.push({ targetId, type: "page", url: params.url || "about:blank" });
        return { targetId };
      }
      return {};
    },
    close() {},
  };
  const driver = {
    listPageTargets: defaultDriver.listPageTargets,
    attachTab: async (_cdp, targetId) => {
      calls.attach.push(targetId);
      return { targetId, sessionId: `session-${targetId}` };
    },
    openTab: async (_cdp, url) => {
      calls.open.push(url);
      created += 1;
      const targetId = `opened-${created}`;
      state.targets.push({ targetId, type: "page", url: verifyLandingUrl });
      return { targetId, sessionId: `session-${targetId}` };
    },
    readTurnState: async (_cdp, sessionId) => {
      calls.read.push(sessionId);
      return pageFor(String(sessionId).replace(/^session-/, ""));
    },
  };
  return { cdp, driver, calls, state };
}

function baseDeps(clock, world) {
  return {
    now: clock.now,
    sleep: clock.sleep,
    recoverBrowser: async () => ({ action: "ADOPT", chrome: { port: 9222 } }),
    connectCdp: async () => world.cdp,
    driver: world.driver,
  };
}

async function withHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r45-stale-read-"));
  try {
    return await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("R45/item 11 read --url: a deleted session is reported gone, never completed from the stale tab", async () => {
  await withHome(async (home) => {
    const clock = virtualClock();
    const world = makeWorld({
      initialTargets: [{ targetId: "stale-tab", url: URL }],
      verifyLandingUrl: LANDING,
      pageFor: (targetId) => (targetId === "stale-tab" ? completedPage("Old cached answer") : emptyPage()),
    });

    const result = await readConversation({
      home, url: URL, deps: baseDeps(clock, world),
    });

    assert.equal(result.status, "unconfirmed");
    assert.equal(result.reason, "conversation_gone");
    assert.equal(result.text, "");
    assert.equal(result.partial, false);
    // The stale tab was attached and read (its cached DOM is what the
    // completed verdict came from) but never closed (N2: a completed
    // turn's work tab is kept); only the throwaway verify tab was closed.
    assert.deepEqual(world.calls.attach, ["stale-tab"]);
    assert.equal(world.calls.open.length, 1);
    assert.deepEqual(world.calls.closeTarget, ["opened-1"]);
  });
});

test("R45/item 11 read --url: a live session still reads completed from the matched tab", async () => {
  await withHome(async (home) => {
    const clock = virtualClock();
    const world = makeWorld({
      initialTargets: [{ targetId: "stale-tab", url: URL }],
      verifyLandingUrl: URL,
      pageFor: (targetId) => {
        if (targetId === "opened-1") return completedPage("Fresh answer");
        if (targetId === "stale-tab") return completedPage("Old cached answer");
        return emptyPage();
      },
    });

    const result = await readConversation({
      home, url: URL, deps: baseDeps(clock, world),
    });

    assert.equal(result.status, "completed");
    assert.equal(result.text, "Old cached answer");
    assert.deepEqual(world.calls.attach, ["stale-tab"]);
    assert.equal(world.calls.open.length, 1);
    assert.deepEqual(world.calls.closeTarget, ["opened-1"]);
  });
});

test("R45/item 11 read --url: an inconclusive check falls back to the matched tab (old behaviour)", async () => {
  await withHome(async (home) => {
    const clock = virtualClock();
    const world = makeWorld({
      initialTargets: [{ targetId: "stale-tab", url: URL }],
      verifyLandingUrl: URL,
      pageFor: (targetId) => (targetId === "stale-tab" ? completedPage("Old cached answer") : emptyPage()),
    });

    const result = await readConversation({
      home, url: URL, deps: baseDeps(clock, world),
    });

    // The verify tab stayed on the conversation URL with no text for the
    // whole 10 s budget, so the check is "unknown" and the completed
    // verdict from the matched tab is returned unchanged.
    assert.equal(result.status, "completed");
    assert.equal(result.text, "Old cached answer");
    assert.deepEqual(world.calls.attach, ["stale-tab"]);
    assert.deepEqual(world.calls.closeTarget, ["opened-1"]);
    assert.ok(clock.sleeps.length > 0, "the verify budget must be spent polling, not one fixed sleep");
  });
});

test("R45/item 11 read --url with no matching tab opens by URL directly, with no verify tab", async () => {
  await withHome(async (home) => {
    const clock = virtualClock();
    const world = makeWorld({
      initialTargets: [],
      pageFor: (targetId) => (targetId === "opened-1" ? completedPage("Fresh answer") : emptyPage()),
    });

    const result = await readConversation({
      home, url: URL, deps: baseDeps(clock, world),
    });

    assert.equal(result.status, "completed");
    assert.equal(result.text, "Fresh answer");
    // Exactly one openTab: the read's own tab. A verify tab would be a
    // second open.
    assert.equal(world.calls.open.length, 1);
    assert.deepEqual(world.calls.closeTarget, []);
  });
});

test("R45/item 11 task-bound read: the bound tab is attached with no verification tab", async () => {
  await withHome(async (home) => {
    const clock = virtualClock();
    const turn = {
      provider: "chatgpt", state: "running",
      conversationUrl: URL, targetId: "bound-tab",
    };
    const world = makeWorld({
      initialTargets: [{ targetId: "bound-tab", url: URL }],
      pageFor: (targetId) => (targetId === "bound-tab" ? completedPage("Bound answer") : emptyPage()),
    });

    const result = await readConversation({
      home,
      taskId: "turn-bound-1",
      deps: {
        ...baseDeps(clock, world),
        resultStore: { readResult: async () => null },
        turnStore: { readTurn: async () => turn },
        readCommit: async () => null,
        discoverBroker: async () => ({ port: 1234 }),
        getTurn: async () => ({ status: 200, json: turn }),
      },
    });

    assert.equal(result.status, "completed");
    assert.equal(result.text, "Bound answer");
    assert.deepEqual(world.calls.attach, ["bound-tab"]);
    assert.deepEqual(world.calls.open, []);
  });
});

test("R45/item 11 unbound task read: a URL-matched tab for a deleted session is reported gone", async () => {
  await withHome(async (home) => {
    const clock = virtualClock();
    const turn = {
      provider: "chatgpt", state: "running",
      conversationUrl: URL, targetId: null,
    };
    const world = makeWorld({
      initialTargets: [{ targetId: "stale-tab", url: URL }],
      verifyLandingUrl: LANDING,
      pageFor: (targetId) => (targetId === "stale-tab" ? completedPage("Old cached answer") : emptyPage()),
    });

    const result = await readConversation({
      home,
      taskId: "turn-unbound-1",
      deps: {
        ...baseDeps(clock, world),
        resultStore: { readResult: async () => null },
        turnStore: { readTurn: async () => turn },
        readCommit: async () => null,
        discoverBroker: async () => ({ port: 1234 }),
        getTurn: async () => ({ status: 200, json: turn }),
      },
    });

    assert.equal(result.status, "unconfirmed");
    assert.equal(result.reason, "conversation_gone");
    assert.equal(result.text, "");
    assert.deepEqual(world.calls.attach, ["stale-tab"]);
    assert.equal(world.calls.open.length, 1);
    assert.deepEqual(world.calls.closeTarget, ["opened-1"]);
  });
});
