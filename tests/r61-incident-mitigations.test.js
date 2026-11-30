import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer as createNetServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildChromeArgs, launchChrome, pickDebugPort, DEFAULT_DEBUG_PORT } from "../src/browser/launch.js";
import { attachFiles } from "../src/browser/driver.js";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import { applyGeminiMode, runCdpTurn, applyRepoFallback, isFailClosedReason, PROVIDER_SLOT_CONVERSATION_ID, PROVIDER_SLOT_TIMEOUT_MS } from "../src/engines/cdp-engine.js";
import { createScheduler, schedule, release, snapshot, markProviderFailClosed, isProviderFailClosed } from "../src/broker/queue.js";
import { createTurn } from "../src/broker/turns.js";

// Round 61 (D17) — Gemini restriction incident mitigations:
// fixed debug port + AutomationControlled flag removed, on-screen window
// position + background sink, trusted clicks, per-provider serialization,
// fail closed after provider-UI failures.

test("r61: buildChromeArgs never sets the AutomationControlled flag and defaults to a fixed port", () => {
  for (const mode of ["background", "headful", "headless", "visible"]) {
    const args = buildChromeArgs({ userDataDir: "/tmp/profile", mode });
    assert.ok(!args.some((arg) => arg.includes("AutomationControlled")),
      `${mode} must not include the AutomationControlled flag`);
    assert.ok(args.includes(`--remote-debugging-port=${DEFAULT_DEBUG_PORT}`),
      `${mode} must default to the fixed debug port ${DEFAULT_DEBUG_PORT}`);
    assert.ok(!args.includes("--remote-debugging-port=0"),
      `${mode} must never use port 0 (port 0 itself makes native navigator.webdriver true)`);
  }
  assert.equal(DEFAULT_DEBUG_PORT, 9222);
});

test("r61: buildChromeArgs rejects port 0 and invalid ports", () => {
  for (const debugPort of [0, -1, 1.5, "9222", NaN, 70000]) {
    assert.throws(
      () => buildChromeArgs({ userDataDir: "/tmp/profile", mode: "background", debugPort }),
      (error) => error?.code === "INVALID_DEBUG_PORT",
      `debugPort ${debugPort} must throw INVALID_DEBUG_PORT`,
    );
  }
  const args = buildChromeArgs({ userDataDir: "/tmp/profile", mode: "background", debugPort: 23498 });
  assert.ok(args.includes("--remote-debugging-port=23498"));
});

test("r61: buildChromeArgs parks the window on-screen at a fixed per-profile position, never off-screen", () => {
  // Round 63: pick-once-keep-fixed — the same profile gets the same
  // position on every call (a real user's window position is stable);
  // different profiles get independently derived in-range positions.
  // Per-launch jitter (round 61) is itself abnormal and is gone.
  const positionOf = (args) => {
    const positionArg = args.find((arg) => arg.startsWith("--window-position="));
    assert.ok(positionArg, "must set --window-position");
    const [, x, y] = /^--window-position=(-?\d+),(-?\d+)$/.exec(positionArg);
    return { x: Number(x), y: Number(y) };
  };
  for (const mode of ["background", "headful"]) {
    const first = positionOf(buildChromeArgs({ userDataDir: "/tmp/profile", mode }));
    assert.ok(first.x >= 60 && first.x <= 140, `window x must be 60-140, got ${first.x}`);
    assert.ok(first.y >= 40 && first.y <= 100, `window y must be 40-100, got ${first.y}`);
    for (let i = 0; i < 20; i += 1) {
      assert.deepEqual(
        positionOf(buildChromeArgs({ userDataDir: "/tmp/profile", mode })),
        first,
        `${mode} must keep the same position for the same profile`,
      );
    }
  }
  const seen = new Set();
  for (let i = 0; i < 50; i += 1) {
    const { x, y } = positionOf(buildChromeArgs({ userDataDir: `/tmp/profile-${i}`, mode: "background" }));
    assert.ok(x >= 60 && x <= 140, `window x must be 60-140, got ${x}`);
    assert.ok(y >= 40 && y <= 100, `window y must be 40-100, got ${y}`);
    seen.add(`${x},${y}`);
  }
  assert.ok(seen.size > 1, "different profiles must not all collapse to one position");
});

test("r61: pickDebugPort falls back to the next free fixed port, never 0", async () => {
  // Port-agnostic (round 63): the machine's 9222 may be held by another
  // process (round-62 live: WorkBuddy.exe PID 7956 held 9222), so no
  // assertion may assume a specific real port is free. The fallback
  // logic is exercised with an injected createServer below, and with a
  // real bind in the next test.
  const start = 41111;
  // A createServer that refuses the start port pushes the pick to start+1.
  const refusingServer = () => {
    const server = createNetServer();
    const originalListen = server.listen.bind(server);
    server.listen = (port, host, callback) => {
      if (port === start) {
        queueMicrotask(() => server.emit("error", Object.assign(new Error("EADDRINUSE"), { code: "EADDRINUSE" })));
        return server;
      }
      return originalListen(port, host, callback);
    };
    return server;
  };
  assert.equal(await pickDebugPort({ start, createServer: refusingServer }), start + 1);
  // Exhaustion never falls back to 0: every port refused rejects.
  const alwaysRefusing = () => {
    const server = createNetServer();
    server.listen = (_port, _host, _callback) => {
      queueMicrotask(() => server.emit("error", Object.assign(new Error("EADDRINUSE"), { code: "EADDRINUSE" })));
      return server;
    };
    return server;
  };
  await assert.rejects(
    pickDebugPort({ attempts: 3, createServer: alwaysRefusing }),
    (error) => error?.code === "PORT_EXHAUSTED",
  );
});

test("r61: pickDebugPort skips a port that is really bound", async (t) => {
  // Port-agnostic (round 63): bind an OS-assigned port instead of 9222.
  const server = createNetServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const boundPort = server.address().port;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const picked = await pickDebugPort({ start: boundPort });
  assert.ok(picked > boundPort, `pick must skip the bound port ${boundPort}, got ${picked}`);
  assert.ok(picked < boundPort + 32, `pick must land within the scan window, got ${picked}`);
  assert.notEqual(picked, 0, "pick must never be port 0");
});

function makeFakeChild(pid = 43210) {
  const child = new EventEmitter();
  child.pid = pid;
  child.unref = () => {};
  return child;
}

async function launchWithMocks(t, { mode, sinkImpl, pickPort = 9222, fgHwnd = "0x1234" } = {}) {
  const profileDir = await mkdtemp(path.join(tmpdir(), "wfa-r61-"));
  t.after(() => rm(profileDir, { recursive: true, force: true }));
  const child = makeFakeChild();
  const sinkCalls = [];
  let spawnArgs = null;
  const launched = await launchChrome({
    profileDir,
    mode,
    deps: {
      resolveChromeExecutable: async () => "/fake/chrome",
      spawn: (_executable, args, _options) => {
        spawnArgs = args;
        queueMicrotask(() => child.emit("spawn"));
        return child;
      },
      queryProcess: async () => ({
        creationDate: "2026-11-25T00:00:00.000Z",
        executablePath: "/fake/chrome",
      }),
      readDevToolsActivePort: async () => ({ port: pickPort, wsPath: "/devtools/browser/detached-test" }),
      cdpProbe: async () => ({ ok: true }),
      terminateProcessAndWait: async () => {},
      pickDebugPort: async () => pickPort,
      getForegroundWindowHwnd: async () => fgHwnd,
      sinkChromeWindowToBottom: sinkImpl ?? (async (pid, hwnd) => {
        sinkCalls.push({ pid, hwnd });
        return { sunk: true };
      }),
    },
  });
  return { launched, sinkCalls, spawnArgs, profileDir };
}

test("r61: launchChrome sinks once in background mode and hands focus back to the pre-launch window", async (t) => {
  const { launched, sinkCalls, spawnArgs } = await launchWithMocks(t, { mode: "background" });
  assert.equal(launched.pid, 43210);
  assert.equal(launched.debugPort, 9222);
  assert.equal(launched.windowSunk, true);
  assert.equal(launched.sinkError, undefined);
  assert.equal(sinkCalls.length, 1);
  assert.deepEqual(sinkCalls[0], { pid: 43210, hwnd: "0x1234" });
  assert.ok(spawnArgs.includes("--remote-debugging-port=9222"));
  assert.ok(!spawnArgs.some((arg) => arg.includes("AutomationControlled")));
  const positionArg = spawnArgs.find((arg) => arg.startsWith("--window-position="));
  const [, x, y] = /^--window-position=(-?\d+),(-?\d+)$/.exec(positionArg);
  assert.ok(Number(x) >= 60 && Number(x) <= 140);
  assert.ok(Number(y) >= 40 && Number(y) <= 100);
});

test("r61: launchChrome never sinks in headful mode", async (t) => {
  const { launched, sinkCalls } = await launchWithMocks(t, { mode: "headful" });
  assert.equal(launched.pid, 43210);
  assert.equal(launched.windowSunk, false);
  assert.equal(sinkCalls.length, 0);
});

test("r61: launchChrome still succeeds when the sink fails, with the window visible", async (t) => {
  const { launched, sinkCalls } = await launchWithMocks(t, {
    mode: "background",
    sinkImpl: async () => { throw new Error("powershell missing"); },
  });
  assert.equal(launched.pid, 43210);
  assert.equal(launched.windowSunk, false);
  assert.match(launched.sinkError, /powershell missing/);
  assert.equal(sinkCalls.length, 0);
});

// --- Trusted clicks: Gemini mode switch -----------------------------------

function geminiModeCdp({ rectValue, stateValue }) {
  const seen = [];
  return {
    seen,
    send: async (method, params = {}, _sessionId) => {
      seen.push({ method, expression: params?.expression });
      const expression = String(params?.expression || "");
      if (expression === "RECT_JS") return { result: { value: rectValue } };
      if (expression === "STATE_JS") return { result: { value: stateValue } };
      if (expression === "TOGGLE_JS") {
        return { result: { value: {
          success: true, step: "clicked", mode: "task",
          placeholderVerified: true, placeholder: "Describe a task",
        } } };
      }
      return { result: { value: {} } };
    },
  };
}

const geminiModeAdapter = {
  buildTaskModeJs: () => "TOGGLE_JS",
  buildTaskModeRectJs: () => "RECT_JS",
  buildGeminiModeStateJs: () => "STATE_JS",
  taskModePlaceholderTexts: ["Describe a task"],
};

test("r61: applyGeminiMode presses the Task switch with a trusted click when the rect is known", async () => {
  const cdp = geminiModeCdp({
    rectValue: { center: { x: 100, y: 50 }, pressed: false },
    stateValue: { mode: "task", placeholder: "Describe a task" },
  });
  const clicks = [];
  const dispatchClick = async (_cdp, _sessionId, point, options) => {
    clicks.push({ point, options });
    return { x: point.x, y: point.y, method: "trusted-click" };
  };
  const result = await applyGeminiMode(cdp, "sess-1", geminiModeAdapter, "task", { dispatchClick });
  assert.equal(result.modeClickMechanism, "trusted");
  assert.equal(result.applied, true);
  assert.equal(result.mode, "task");
  assert.equal(result.placeholderVerified, true);
  assert.equal(clicks.length, 1);
  assert.deepEqual(clicks[0].point, { x: 100, y: 50 });
  assert.equal(clicks[0].options.trajectory, "direct");
  assert.ok(!cdp.seen.some((call) => call.expression === "TOGGLE_JS"),
    "the trusted path must not also run the in-page toggle");
});

test("r61: applyGeminiMode reports already and never clicks when the mode is set", async () => {
  const cdp = geminiModeCdp({
    rectValue: { center: { x: 100, y: 50 }, pressed: true },
    stateValue: { mode: "task", placeholder: "Describe a task" },
  });
  const clicks = [];
  const result = await applyGeminiMode(cdp, "sess-1", geminiModeAdapter, "task", {
    dispatchClick: async () => { clicks.push(1); },
  });
  assert.equal(result.modeClickMechanism, "already");
  assert.equal(result.applied, false);
  assert.equal(clicks.length, 0);
});

test("r61: applyGeminiMode falls back to the in-page toggle when the rect is unknown", async () => {
  const cdp = geminiModeCdp({
    rectValue: null,
    stateValue: { mode: "task", placeholder: "Describe a task" },
  });
  const clicks = [];
  const result = await applyGeminiMode(cdp, "sess-1", geminiModeAdapter, "task", {
    dispatchClick: async () => { clicks.push(1); },
  });
  assert.equal(result.modeClickMechanism, "js-fallback");
  assert.equal(result.applied, true);
  assert.equal(clicks.length, 0);
  assert.ok(cdp.seen.some((call) => call.expression === "TOGGLE_JS"));
});

test("r61: applyGeminiMode falls back to the in-page toggle when the trusted click throws", async () => {
  const cdp = geminiModeCdp({
    rectValue: { center: { x: 100, y: 50 }, pressed: false },
    stateValue: { mode: "task", placeholder: "Describe a task" },
  });
  const result = await applyGeminiMode(cdp, "sess-1", geminiModeAdapter, "task", {
    dispatchClick: async () => { throw new Error("no mouse"); },
  });
  assert.equal(result.modeClickMechanism, "js-fallback");
  assert.equal(result.applied, true);
});

test("r61: applyGeminiMode without a rect builder keeps the old toggle path", async () => {
  const cdp = geminiModeCdp({
    rectValue: null,
    stateValue: { mode: "task", placeholder: "Describe a task" },
  });
  const { buildTaskModeRectJs: _rect, ...noRectAdapter } = geminiModeAdapter;
  const result = await applyGeminiMode(cdp, "sess-1", noRectAdapter, "task", {
    dispatchClick: async () => { throw new Error("must not be called"); },
  });
  assert.equal(result.modeClickMechanism, "js-fallback");
  assert.equal(result.applied, true);
});

// --- Trusted clicks: attach/upload trigger ---------------------------------

function attachMockCdp({ rectValue, uploadFirstFails = false } = {}) {
  const cdpSent = [];
  let uploadCalls = 0;
  const mock = {
    sent: cdpSent,
    send: async (method, params = {}, sessionId) => {
      cdpSent.push({ method, params, sessionId });
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 42 };
      if (method === "DOM.setFileInputFiles") return {};
      if (method === "Input.dispatchMouseEvent") return {};
      if (method === "Runtime.evaluate") {
        const expression = String(params?.expression || "");
        // The rect probe is the only expression that computes a center
        // from rect.left + rect.width / 2. (Matching on
        // "getBoundingClientRect" is wrong: the upload JS and the chip
        // verify JS both call it too, and the verify poll would then
        // receive rect values forever instead of its chip verdict.)
        if (expression.includes("rect.left + rect.width / 2")) {
          return { result: { value: rectValue } };
        }
        if (expression.includes("chipCount")) {
          return { result: { value: {
            present: true, sendReady: true, matched: [true], chipCount: 1,
            chipTexts: ["package.json"], inputFiles: [],
          } } };
        }
        if (expression.includes("Add files and more")) {
          uploadCalls += 1;
          if (uploadFirstFails && uploadCalls === 1) {
            return { result: { value: { success: false, reason: "input_not_enabled" } } };
          }
          return { result: { value: { success: true } } };
        }
        return { result: { value: { editorFound: true } } };
      }
      return {};
    },
  };
  return mock;
}

test("r61: attachFiles presses the upload trigger with a trusted click and skips the in-page trigger click", async () => {
  const mock = attachMockCdp({ rectValue: { center: { x: 120, y: 60 } } });
  const testFile = path.resolve("package.json");
  const res = await attachFiles(mock, "sess-1", chatgptAdapter, [testFile], {
    sleep: async () => {},
    now: () => 0,
  });
  assert.deepEqual(res.attached, [testFile]);
  assert.equal(res.uploadClickMechanism, "trusted");
  const mouseEvents = mock.sent.filter((c) => c.method === "Input.dispatchMouseEvent");
  assert.equal(mouseEvents.filter((c) => c.params.type === "mousePressed").length, 1);
  assert.equal(mouseEvents.find((c) => c.params.type === "mousePressed").params.x, 120);
  assert.equal(mouseEvents.find((c) => c.params.type === "mousePressed").params.y, 60);
  const uploadEval = mock.sent.find((c) => {
    const expression = String(c.params?.expression || "");
    return c.method === "Runtime.evaluate" && expression.includes("Add files and more") &&
      (expression.includes("if (!true)") || expression.includes("if (!false)"));
  });
  assert.ok(uploadEval, "the upload JS must still run for the input wait");
  assert.ok(String(uploadEval.params.expression).includes("if (!true)"),
    "the trusted run must pass skipTriggerClick: true");
});

test("r61: attachFiles falls back to the in-page trigger click when the rect is unknown", async () => {
  const mock = attachMockCdp({ rectValue: null });
  const testFile = path.resolve("package.json");
  const res = await attachFiles(mock, "sess-1", chatgptAdapter, [testFile], {
    sleep: async () => {},
    now: () => 0,
  });
  assert.deepEqual(res.attached, [testFile]);
  assert.equal(res.uploadClickMechanism, "js-fallback");
  assert.equal(mock.sent.filter((c) => c.method === "Input.dispatchMouseEvent").length, 0);
  const uploadEval = mock.sent.find((c) => {
    const expression = String(c.params?.expression || "");
    return c.method === "Runtime.evaluate" && expression.includes("Add files and more") &&
      (expression.includes("if (!true)") || expression.includes("if (!false)"));
  });
  assert.ok(String(uploadEval.params.expression).includes("if (!false)"),
    "the fallback run must pass skipTriggerClick: false");
});

test("r61: attachFiles retries with the plain path when the trusted trigger did not open the UI", async () => {
  const mock = attachMockCdp({ rectValue: { center: { x: 120, y: 60 } }, uploadFirstFails: true });
  const testFile = path.resolve("package.json");
  const res = await attachFiles(mock, "sess-1", chatgptAdapter, [testFile], {
    sleep: async () => {},
    now: () => 0,
  });
  assert.deepEqual(res.attached, [testFile]);
  assert.equal(res.uploadClickMechanism, "trusted_then_js_fallback");
  const uploadEvals = mock.sent.filter((c) => {
    const expression = String(c.params?.expression || "");
    // The upload JS interpolates skipTriggerClick as "if (!true)" /
    // "if (!false)". The rect probe also mentions the trigger selector
    // and an "if (!el" guard, so neither marker alone is enough.
    return c.method === "Runtime.evaluate" && expression.includes("Add files and more") &&
      (expression.includes("if (!true)") || expression.includes("if (!false)"));
  });
  assert.equal(uploadEvals.length, 2);
  assert.ok(String(uploadEvals[0].params.expression).includes("if (!true)"));
  assert.ok(String(uploadEvals[1].params.expression).includes("if (!false)"));
});

// --- Per-provider serialization --------------------------------------------

test("r61: runCdpTurn fails fast when another turn holds the provider slot", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "wfa-r61-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const acquireCalls = [];
  let turnLockReleased = false;
  const fakeAcquire = async (_home, _provider, opts) => {
    acquireCalls.push({ conversationId: opts.conversationId, timeoutMs: opts.timeoutMs, turnId: opts.turnId });
    if (opts.conversationId === PROVIDER_SLOT_CONVERSATION_ID) {
      const error = new Error("provider slot busy");
      error.code = "CONCURRENT_TURN_BUSY";
      throw error;
    }
    return { release: async () => { turnLockReleased = true; } };
  };
  // Lock-acquisition failures throw out of runCdpTurn (the same contract
  // as the existing CONCURRENT_TURN_BUSY turn-lock throw): the broker
  // server converts the throw into a failed turn record. The slot
  // failure is a transient "busy", not a provider-UI failure, so it
  // must NOT fail-close the provider.
  await assert.rejects(
    runCdpTurn({
      provider: "gemini",
      prompt: "hi",
      home,
      deps: {
        acquireTurnLock: fakeAcquire,
        recordLastTurn: async () => {},
      },
    }),
    (error) => error?.code === "PROVIDER_TURN_IN_FLIGHT",
  );
  assert.equal(acquireCalls.length, 2);
  assert.equal(acquireCalls[0].conversationId !== PROVIDER_SLOT_CONVERSATION_ID, true);
  assert.equal(acquireCalls[1].conversationId, PROVIDER_SLOT_CONVERSATION_ID);
  assert.equal(acquireCalls[1].timeoutMs, PROVIDER_SLOT_TIMEOUT_MS);
  assert.equal(turnLockReleased, true);
  assert.equal(PROVIDER_SLOT_TIMEOUT_MS, 2000);
});

test("r61: scheduler defaults are 1 per provider / 2 total", () => {
  const defaults = createScheduler();
  assert.equal(defaults.maxPerProvider, 1);
  assert.equal(defaults.maxTotal, 2);
  const scheduler = createScheduler();
  const a = createTurn({ provider: "gemini", prompt: "one", conversationId: "c-1" });
  const b = createTurn({ provider: "gemini", prompt: "two", conversationId: "c-2" });
  const c = createTurn({ provider: "chatgpt", prompt: "three", conversationId: "c-3" });
  assert.deepEqual(schedule(scheduler, a), { accepted: true });
  assert.equal(schedule(scheduler, b).reason, "provider_busy");
  assert.deepEqual(schedule(scheduler, c), { accepted: true });
  release(scheduler, a);
  release(scheduler, b);
  release(scheduler, c);
});

// --- Fail closed ------------------------------------------------------------

test("r61: isFailClosedReason matches the two provider-UI failures, case-insensitively", () => {
  assert.equal(isFailClosedReason("gemini_mode_failed"), true);
  assert.equal(isFailClosedReason("GEMINI_MODE_FAILED"), true);
  assert.equal(isFailClosedReason("attach_upload_failed"), true);
  assert.equal(isFailClosedReason("ATTACH_UPLOAD_FAILED"), true);
  assert.equal(isFailClosedReason("repo_unreadable"), false);
  assert.equal(isFailClosedReason("login_required"), false);
  assert.equal(isFailClosedReason(null), false);
  assert.equal(isFailClosedReason(""), false);
});

test("r61: scheduler fail-closed refuses new turns for the provider only", () => {
  const scheduler = createScheduler();
  assert.equal(markProviderFailClosed(scheduler, "gemini", {
    triggerTurnId: "t-1", triggerReason: "gemini_mode_failed",
  }), true);
  // Second mark is a no-op: the first trigger stays on the record.
  assert.equal(markProviderFailClosed(scheduler, "gemini", {
    triggerTurnId: "t-2", triggerReason: "attach_upload_failed",
  }), false);
  assert.equal(isProviderFailClosed(scheduler, "gemini"), true);
  assert.equal(isProviderFailClosed(scheduler, "chatgpt"), false);

  const geminiTurn = createTurn({ provider: "gemini", prompt: "hi", conversationId: "c-1" });
  assert.deepEqual(schedule(scheduler, geminiTurn), { accepted: false, reason: "provider_fail_closed" });
  const chatgptTurn = createTurn({ provider: "chatgpt", prompt: "hi", conversationId: "c-2" });
  assert.deepEqual(schedule(scheduler, chatgptTurn), { accepted: true });
  const state = snapshot(scheduler);
  assert.equal(state.failClosed.length, 1);
  assert.equal(state.failClosed[0].provider, "gemini");
  assert.equal(state.failClosed[0].triggerTurnId, "t-1");
  assert.equal(state.failClosed[0].triggerReason, "gemini_mode_failed");
  release(scheduler, geminiTurn);
  release(scheduler, chatgptTurn);
});

test("r61: applyRepoFallback does not start a fallback turn after a provider-UI failure", async () => {
  let calls = 0;
  const maybeRepoFallback = async () => {
    calls += 1;
    return { attempted: false, detected: false };
  };
  const base = {
    provider: "gemini", prompt: "hi", parentRequestId: null, conversationId: null,
    mode: "background", settleMs: null, stallTimeoutMs: null, hardTimeoutMs: null,
    minIntervalMs: null, maybeRepoFallback,
  };
  const modeFailed = await applyRepoFallback({
    ...base,
    result: { status: "failed", reason: "gemini_mode_failed", text: "" },
  });
  assert.equal(calls, 0);
  assert.deepEqual(modeFailed.repoFallback, { action: "none", reason: "fail_closed_after_gemini_mode_failed" });
  assert.equal(modeFailed.reason, "gemini_mode_failed");

  const attachFailed = await applyRepoFallback({
    ...base,
    result: { status: "needs_human", reason: "ATTACH_UPLOAD_FAILED", text: "" },
  });
  assert.equal(calls, 0);
  assert.deepEqual(attachFailed.repoFallback, { action: "none", reason: "fail_closed_after_attach_upload_failed" });

  // The fallback's normal case (repo-side failure) is unaffected.
  const repoFailed = await applyRepoFallback({
    ...base,
    result: { status: "failed", reason: "repo_unreadable", text: "" },
  });
  assert.equal(calls, 1);
  assert.equal(repoFailed.repoFallback, undefined);
});
