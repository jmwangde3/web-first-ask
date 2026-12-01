import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startBroker } from "../src/broker/server.js";
import { discoverBroker, createTurn as remoteCreateTurn, getTurn } from "../src/broker/client.js";
import { runCdpTurn } from "../src/engines/cdp-engine.js";
import * as defaultDriver from "../src/browser/driver.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";

// ---------------------------------------------------------------------------
// R37/item 4 (N2) — the ChatGPT headless->background downgrade must be
// visible at the top level of the ask result, and a freshly launched
// background-mode Chrome must not steal the foreground.
//
// R36 live: `wfa cdp ask --mode headless` still showed mode=headless
// with no browser.mode / modeRequested / modeDowngradeReason, and the
// foreground pid changed 35316 -> 29316. Two loss points, both fixed
// here:
//   (1) broker finish patch (server.js) dropped the engine result's
//       `browser` block, so the turn record never carried it;
//   (2) the CLI reassembly (cdp-cli.js) copied the REQUESTED mode
//       (turn.mode) instead of the effective one.
// The foreground fix: launchChrome only hides headless windows
// (windowsHide: mode === "headless"); a background launch is a real
// headful window at -2000,-2000 that Windows may foreground on
// creation. runCdpTurn now minimizes it right after connecting, when
// THIS turn launched the browser (SAFE_START) and the effective mode
// is background. ADOPT is untouched.
// ---------------------------------------------------------------------------

const tempHome = () => mkdtemp(path.join(os.tmpdir(), "wfa-r37-n2-"));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function eventually(fn, limitMs = 5000) {
  const until = Date.now() + limitMs;
  while (Date.now() < until) {
    const value = await fn();
    if (value) return value;
    await delay(10);
  }
  assert.fail("Condition was not met");
}

function createMockStream() {
  let content = "";
  return {
    write: (chunk) => { content += chunk; return true; },
    get output() { return content; },
  };
}

const DOWNGRADE_BROWSER = {
  pid: 29316,
  port: 9222,
  mode: "background",
  modeRequested: "headless",
  modeDowngradeReason: "chatgpt-headless-unsupported",
  reused: false,
};

// --- (1) broker finish patch: the turn record keeps the browser block ---

test("R37/item 4 N2: broker turn record keeps the engine result browser block", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const server = await startBroker({
    home,
    mode: "tray",
    runner: {
      run: async () => ({
        status: "completed",
        text: "ok",
        browser: DOWNGRADE_BROWSER,
      }),
      cancel() {},
    },
  });
  t.after(async () => { await server.close(); });

  const record = await discoverBroker(home);
  const created = await remoteCreateTurn(record, {
    provider: "chatgpt",
    prompt: "hi",
    requestId: "req-r37-n2-1",
    mode: "headless",
  });
  assert.equal(created.status, 202);
  const done = await eventually(async () => {
    const res = await getTurn(record, created.json.id);
    return res.json.state === "completed" ? res.json : null;
  });
  assert.deepEqual(done.browser, DOWNGRADE_BROWSER);
  // The turn-record persist is async (finish's finally), so the file
  // lags the in-memory turn by a few ms — poll it like the turn itself.
  const stored = await eventually(async () => {
    const record = JSON.parse(await readFile(path.join(home, "turns", "records", `${created.json.id}.json`), "utf8"));
    return record.browser ? record : null;
  });
  assert.deepEqual(stored.browser, DOWNGRADE_BROWSER);

  // Broker restart: the completed turn restored from the stores still
  // reports the effective mode + downgrade reason, and the runner does
  // not re-run.
  await server.close();
  let secondRuns = 0;
  const server2 = await startBroker({
    home,
    mode: "tray",
    runner: { run: async () => { secondRuns += 1; return { status: "completed", text: "must not re-run" }; }, cancel() {} },
  });
  t.after(async () => { await server2.close(); });
  const record2 = await discoverBroker(home);
  const restored = await getTurn(record2, created.json.id);
  assert.equal(restored.json.state, "completed");
  assert.deepEqual(restored.json.browser, DOWNGRADE_BROWSER);
  assert.equal(secondRuns, 0);
});

// --- (2) CLI reassembly: effective mode + downgrade fields at top level ---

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

test("R37/item 4 N2: ask result shows effective background mode + downgrade reason", async () => {
  const home = await tempHome();
  const createCalls = [];
  const turn = {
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
    mode: "headless",
    browser: DOWNGRADE_BROWSER,
  };
  const stdout = createMockStream();
  const res = await runCdpCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "Say hi", "--mode", "headless", "--json"],
    { home, stdout, stderr: createMockStream(), ...mockCdpAsk({ turn, createCalls }) },
  );
  assert.equal(res.code, 0);
  const parsed = JSON.parse(stdout.output);
  assert.equal(parsed.mode, "background", "effective mode, not the requested one");
  assert.equal(parsed.modeRequested, "headless");
  assert.equal(parsed.modeDowngradeReason, "chatgpt-headless-unsupported");
  assert.deepEqual(parsed.browser, DOWNGRADE_BROWSER);
});

test("R37/item 4 N2: ask result without a browser block falls back to the requested mode", async () => {
  const home = await tempHome();
  const createCalls = [];
  const turn = {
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
    mode: "headless",
  };
  const stdout = createMockStream();
  const res = await runCdpCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "Say hi", "--mode", "headless", "--json"],
    { home, stdout, stderr: createMockStream(), ...mockCdpAsk({ turn, createCalls }) },
  );
  assert.equal(res.code, 0);
  const parsed = JSON.parse(stdout.output);
  assert.equal(parsed.mode, "headless");
  assert.equal("modeRequested" in parsed, false);
  assert.equal("modeDowngradeReason" in parsed, false);
  assert.equal("browser" in parsed, false);
});

// --- (3) engine: background Chrome is NOT minimized (round 65, D19) ---
// The R37 minimize is removed: round-64 live verification showed it put
// screenX/screenY at -25600 during the turn, defeating the round-61/63
// on-screen window goal (D17 exposure ①). Foreground protection is now
// owned by the round-61 sink (launch.js). The mock still records
// Browser.getWindowForTarget / Browser.setWindowBounds calls so a
// regression that reintroduces either is caught here.

function makeCdp(tracker) {
  return {
    targets: [],
    async send(method, params = {}) {
      if (method === "Target.getTargets") return { targetInfos: this.targets.map((target) => ({ ...target })) };
      if (method === "Target.createTarget") {
        const targetId = "anchor-target";
        this.targets.push({ targetId, type: "page", url: params.url || "about:blank" });
        return { targetId };
      }
      if (method === "Browser.getWindowForTarget") {
        tracker.windowForTargetCalls.push(params);
        if (tracker.failWindowLookup) throw new Error("no window");
        return { windowId: 7 };
      }
      if (method === "Browser.setWindowBounds") {
        tracker.setBoundsCalls.push(params);
        return {};
      }
      return {};
    },
    close() {},
  };
}

async function runTurn({ provider, mode, recoveryAction, tracker = {} }) {
  tracker.windowForTargetCalls = [];
  tracker.setBoundsCalls = [];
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
        return { action: recoveryAction, chrome: { pid: 123, port: 9222 } };
      },
      connectCdp: async () => makeCdp(tracker),
      driver: {
        ...defaultDriver,
        openTab: async () => ({ targetId: "work-target", sessionId: "work-session" }),
        waitForEditor: async () => true,
        readTurnState: async () => ({ loggedOut: true, title: "ChatGPT" }),
      },
    },
  });
  return { result, recoverMode, tracker };
}

test("R37/item 4 N2, round 65 (D19): SAFE_START + downgraded background does NOT minimize the fresh window", async () => {
  const { result, recoverMode, tracker } = await runTurn({ provider: "chatgpt", mode: "headless", recoveryAction: "SAFE_START" });
  assert.equal(result.status, "needs_human");
  assert.equal(recoverMode, "background");
  assert.equal(result.browser.mode, "background");
  assert.equal(result.browser.modeRequested, "headless");
  // Round 65: no window lookup and no minimize — the window stays
  // on-screen at its fixed per-profile position; the round-61 sink
  // owns foreground protection instead.
  assert.equal(tracker.windowForTargetCalls.length, 0);
  assert.equal(tracker.setBoundsCalls.length, 0);
});

test("R37/item 4 N2: ADOPT never minimizes (the window is already running)", async () => {
  const { tracker } = await runTurn({ provider: "chatgpt", mode: "headless", recoveryAction: "ADOPT" });
  assert.equal(tracker.windowForTargetCalls.length, 0);
  assert.equal(tracker.setBoundsCalls.length, 0);
});

test("R37/item 4 N2, round 65 (D19): SAFE_START + plain background does not minimize either; headless Gemini does not", async () => {
  const background = await runTurn({ provider: "chatgpt", mode: "background", recoveryAction: "SAFE_START" });
  assert.equal(background.tracker.windowForTargetCalls.length, 0);
  assert.equal(background.tracker.setBoundsCalls.length, 0);

  const gemini = await runTurn({ provider: "gemini", mode: "headless", recoveryAction: "SAFE_START" });
  assert.equal(gemini.result.browser.mode, "headless");
  assert.equal(gemini.tracker.setBoundsCalls.length, 0);
});

test("R37/item 4 N2, round 65 (D19): no window lookup happens at all in background SAFE_START", async () => {
  // The lookup itself is gone, so even a failing lookup cannot affect
  // the turn — the old failWindowLookup tripwire is kept to prove the
  // call site is dead, not merely error-tolerant.
  const { result, tracker } = await runTurn({
    provider: "chatgpt",
    mode: "headless",
    recoveryAction: "SAFE_START",
    tracker: { failWindowLookup: true },
  });
  assert.equal(result.status, "needs_human");
  assert.equal(result.browser.mode, "background");
  assert.equal(tracker.windowForTargetCalls.length, 0);
  assert.equal(tracker.setBoundsCalls.length, 0);
});
