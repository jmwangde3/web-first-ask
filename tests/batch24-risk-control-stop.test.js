import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import * as claudeAdapter from "../src/browser/adapters/claude.js";
import { runCdpTurn } from "../src/engines/cdp-engine.js";
import { runCdpCommand, isRiskControlReason } from "../src/engines/cdp-cli.js";

function createMockStream() {
  let buf = "";
  return { write(s) { buf += String(s); }, get output() { return buf; } };
}

test("P35-1: adapters detect usage-limit / risk-control titles and Claude alert banners", () => {
  for (const adapter of [chatgptAdapter, geminiAdapter, claudeAdapter]) {
    assert.match("查看服务使用限制", adapter.turnChallengeTitlePattern);
    assert.match("Service usage limit", adapter.turnChallengeTitlePattern);
    assert.match("Unusual activity detected", adapter.turnChallengeTitlePattern);
    assert.match("账号受限", adapter.turnChallengeTitlePattern);
  }

  assert.equal(isRiskControlReason("human_verification_required"), true);
  assert.equal(isRiskControlReason("provider_rate_limited"), true);
  assert.equal(isRiskControlReason("service_usage_limit"), true);
  assert.equal(isRiskControlReason("completed"), false);

  const alertNode = {
    innerText: "You've reached your usage limit. 查看服务使用限制",
    getBoundingClientRect: () => ({ width: 320, height: 40 }),
  };
  const mockDoc = {
    title: "Claude",
    querySelectorAll: (sel) => {
      if (String(sel).includes('[role="alert"]')) return [alertNode];
      return [];
    },
    querySelector: () => null,
  };
  const sandbox = {
    document: mockDoc,
    location: { href: "https://claude.ai/new" },
    window: { innerWidth: 1280, innerHeight: 800 },
  };
  const raw = vm.runInNewContext(claudeAdapter.buildReadStateJs(), sandbox);
  const state = JSON.parse(raw);
  assert.equal(state.pageError?.reason, "provider_rate_limited");
  assert.match(state.pageError?.message || "", /usage limit|查看服务使用限制/);
});

test("P35-2: runCdpTurn fast-stops BEFORE typing/submitting when initialState has provider_rate_limited", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p35-engine-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  let typeCalled = 0;
  let submitCalled = 0;
  const cdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") return { result: { value: "https://chatgpt.com/" } };
      return {};
    },
    close() {},
  };

  const result = await runCdpTurn({
    provider: "chatgpt",
    prompt: "hello",
    home,
    mode: "background",
    deps: {
      recoverBrowser: async () => ({ action: "ADOPT", chrome: { pid: 1234, port: 9222 } }),
      connectCdp: async () => cdp,
      driver: {
        openTab: async () => ({ targetId: "t-1", sessionId: "s-1" }),
        closeTab: async () => {},
        waitForEditor: async () => ({ ready: true }),
        readTurnState: async () => ({
          title: "ChatGPT",
          url: "https://chatgpt.com/",
          userTurns: 0,
          answerTurns: 0,
          answerText: "",
          stopVisible: false,
          editorEmpty: true,
          loggedOut: false,
          isChallenge: false,
          pageError: { reason: "provider_rate_limited", message: "查看服务使用限制" },
        }),
        typePrompt: async () => { typeCalled += 1; return { typed: true }; },
        submitTurn: async () => { submitCalled += 1; return { submitted: true }; },
        waitForCompletion: async () => ({ status: "completed", text: "should not run" }),
      },
    },
  });

  assert.equal(result.status, "needs_human");
  assert.equal(result.reason, "provider_rate_limited");
  assert.equal(result.evidence?.riskControlDetected, true);
  assert.equal(result.evidence?.stopImmediately, true);
  assert.equal(typeCalled, 0);
  assert.equal(submitCalled, 0);
});

test("P35-3: single-provider ask emits riskControlDetected, stopImmediately, and [wfa][STOP] on stderr", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-p35-ask-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stdout = createMockStream();
  const stderr = createMockStream();

  const res = await runCdpCommand(
    ["ask", "--provider", "gemini", "--prompt", "hi", "--json"],
    {
      home: dir,
      stdout,
      stderr,
      ensureBroker: async () => ({ host: "127.0.0.1", port: 9999, token: "t" }),
      createTurn: async () => ({ status: 202, json: { id: "turn-gem-1", state: "running" } }),
      waitForTurn: async () => ({
        id: "turn-gem-1",
        provider: "gemini",
        state: "needs_human",
        reason: "provider_rate_limited",
        text: "",
        evidence: { pageError: { reason: "provider_rate_limited", message: "查看服务使用限制" } },
      }),
    },
  );

  assert.equal(res.code, 1);
  const out = JSON.parse(stdout.output);
  assert.equal(out.riskControlDetected, true);
  assert.equal(out.stopImmediately, true);
  assert.match(stderr.output, /\[wfa\]\[STOP\]/);
});

test("P35-4: multi-provider fan-out flags riskControlDetected, omits retryCommand, and alerts on stderr", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-p35-fanout-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stdout = createMockStream();
  const stderr = createMockStream();

  const res = await runCdpCommand(
    ["ask", "--providers", "chatgpt,gemini", "--prompt", "hi", "--artifact-dir", dir, "--json"],
    {
      home: dir,
      stdout,
      stderr,
      ensureBroker: async () => ({ host: "127.0.0.1", port: 9999, token: "t" }),
      createTurn: async (_rec, body) => ({
        status: 202,
        json: { id: `turn-${body.provider}`, state: "running" },
      }),
      waitForTurn: async ({ turnId }) => {
        if (turnId === "turn-gemini") {
          return {
            id: turnId,
            provider: "gemini",
            state: "needs_human",
            reason: "human_verification_required",
            text: "",
          };
        }
        return { id: turnId, provider: "chatgpt", state: "completed", text: "ok" };
      },
    },
  );

  assert.equal(res.code, 1);
  const out = JSON.parse(stdout.output);
  assert.equal(out.riskControlDetected, true);
  assert.equal(out.stopImmediately, true);
  assert.deepEqual(out.riskControlProviders, ["gemini"]);
  assert.equal(out.providers.gemini.riskControlDetected, true);
  assert.equal(out.providers.gemini.stopImmediately, true);
  assert.equal(out.providers.gemini.retryCommand, undefined);
  assert.match(stderr.output, /\[wfa\]\[STOP\]/);
});

test("P35-5: bulk cleanup --all immediately aborts remaining items on risk control", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-p35-cleanup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stdout = createMockStream();
  const stderr = createMockStream();
  const openedUrls = [];

  const res = await runCdpCommand(
    ["cleanup", "--all", "--json"],
    {
      home: dir,
      stdout,
      stderr,
      resultStore: {
        readResults: async () => [
          { turnId: "t1", provider: "chatgpt", conversationUrl: "https://chatgpt.com/c/aaa", createdByWfa: true, state: "completed" },
          { turnId: "t2", provider: "chatgpt", conversationUrl: "https://chatgpt.com/c/bbb", createdByWfa: true, state: "completed" },
        ],
      },
      recoverBrowser: async () => ({ action: "ADOPT", chrome: { pid: 1234, port: 9222 } }),
      connectCdp: async () => ({
        send: async (method) => {
          if (method === "Runtime.evaluate") {
            return { result: { value: { success: false, reason: "human_verification_required" } } };
          }
          return {};
        },
        close() {},
      }),
      driver: {
        openTab: async (_cdp, url) => {
          openedUrls.push(url);
          return { targetId: `tab-${openedUrls.length}`, sessionId: `sess-${openedUrls.length}` };
        },
        closeTab: async () => {},
      },
    },
  );

  assert.equal(res.code, 1);
  assert.deepEqual(openedUrls, ["https://chatgpt.com/c/aaa"]);
  const out = JSON.parse(stdout.output);
  assert.equal(out.riskControlDetected, true);
  assert.equal(out.stopImmediately, true);
  assert.equal(out.abortedReason, "risk_control_detected");
  assert.equal(out.cleaned.length, 1);
  assert.match(stderr.output, /\[wfa\]\[STOP\]/);
});

import { waitForEditor, classifyRunError } from "../src/browser/driver.js";
import { withStartSlot, resetStaggerQueues } from "../src/browser/stagger.js";
import { readRiskHalt } from "../src/browser/risk-halt.js";
import { startBroker } from "../src/broker/server.js";

test("P35-6: waitForEditor fast-fails on poll #1 with ACCOUNT_RESTRICTED on myaccount.google.com/restrictions/280 and Review service restriction", async () => {
  let evalCalls = 0;
  const cdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        evalCalls += 1;
        return {
          result: {
            value: {
              found: false,
              title: "Review service restriction",
              url: "https://myaccount.google.com/restrictions/280?continue=https://gemini.google.com/app",
              hasPassword: false,
              bodyLength: 180,
              emptyBody: false,
            },
          },
        };
      }
      return {};
    },
  };

  await assert.rejects(
    () => waitForEditor(cdp, "s-1", geminiAdapter, { timeoutMs: 5000, pollIntervalMs: 10 }),
    (err) => {
      assert.equal(err?.code, "ACCOUNT_RESTRICTED");
      assert.equal(err?.details?.riskControlDetected, true);
      assert.equal(err?.details?.stopImmediately, true);
      assert.equal(err?.details?.restricted, true);
      return true;
    },
  );
  assert.equal(evalCalls, 1);

  const classified = classifyRunError({
    code: "ACCOUNT_RESTRICTED",
    message: 'Account/service restriction detected for gemini (title: "查看服务使用限制")',
  });
  assert.equal(classified.state, "needs_human");
  assert.equal(classified.code, "ACCOUNT_RESTRICTED");
});

test("P35-7: withStartSlot serializes same-provider tab-open bursts while allowing cross-provider parallelism", async () => {
  resetStaggerQueues();
  let fakeNow = 1000;
  const slept = [];
  const startTimes = [];
  const fakeSleep = async (ms) => {
    slept.push(ms);
    fakeNow += ms;
  };

  await Promise.all([
    withStartSlot("gemini", async () => { startTimes.push(fakeNow); }, {
      enabled: true,
      minMs: 5000,
      maxMs: 5000,
      now: () => fakeNow,
      sleep: fakeSleep,
      random: () => 0,
    }),
    withStartSlot("gemini", async () => { startTimes.push(fakeNow); }, {
      enabled: true,
      minMs: 5000,
      maxMs: 5000,
      now: () => fakeNow,
      sleep: fakeSleep,
      random: () => 0,
    }),
  ]);

  assert.deepEqual(slept, [5000]);
  assert.equal(startTimes[1] - startTimes[0], 5000);
  resetStaggerQueues();
});

test("P35-8: broker trips persistent global risk-control halt, aborts queued turns, rejects new POST /turns with 423, blocks cleanup, and resets via reset-risk-halt", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p35-broker-halt-"));

  let resolveFirst;
  let runnerCalls = 0;
  const broker = await startBroker({
    home,
    maxPerProvider: 1,
    maxTotal: 2,
    runner: {
      run: async (turn) => {
        runnerCalls += 1;
        if (runnerCalls === 1) {
          await new Promise((r) => { resolveFirst = r; });
          return {
            status: "needs_human",
            text: "",
            reason: "account_restricted",
            evidence: {
              title: "查看服务使用限制",
              url: "https://myaccount.google.com/restrictions/280?continue=https://gemini.google.com/app",
              riskControlDetected: true,
              stopImmediately: true,
            },
          };
        }
        return { status: "completed", text: `ok-${turn.id}` };
      },
    },
  });
  t.after(async () => {
    await broker.close();
    await rm(home, { recursive: true, force: true });
  });

  const headers = {
    "x-wfa-token": broker.token, connection: "close",
    "Content-Type": "application/json",
  };

  // Submit 2 turns on gemini (maxPerProvider=1 -> turn1 runs, turn2 queues)
  const r1 = await fetch(`${broker.url}/turns`, {
    method: "POST",
    headers,
    body: JSON.stringify({ provider: "gemini", prompt: "turn 1" }),
  });
  assert.equal(r1.status, 202);
  const t1 = await r1.json();

  const r2 = await fetch(`${broker.url}/turns`, {
    method: "POST",
    headers,
    body: JSON.stringify({ provider: "gemini", prompt: "turn 2" }),
  });
  assert.equal(r2.status, 202);
  const t2 = await r2.json();
  assert.equal(t2.state, "queued");

  // Wait until turn1 is inside runner, then trip account_restricted
  while (!resolveFirst) await new Promise((r) => setTimeout(r, 10));
  resolveFirst();

  // Wait for turn2 to be aborted as risk_control_halted
  let t2State = null;
  for (let i = 0; i < 40; i += 1) {
    const res = await fetch(`${broker.url}/turns/${t2.id}`, { headers });
    t2State = await res.json();
    if (t2State.state !== "queued") break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(t2State.state, "failed");
  assert.equal(t2State.reason, "risk_control_halted");
  assert.equal(runnerCalls, 1);

  // Persistent file written
  const haltFile = await readRiskHalt(home);
  assert.equal(haltFile?.active, true);
  assert.equal(haltFile?.provider, "gemini");
  assert.equal(haltFile?.reason, "account_restricted");

  // New POST /turns (even for another provider like chatgpt) is rejected with 423
  const r3 = await fetch(`${broker.url}/turns`, {
    method: "POST",
    headers,
    body: JSON.stringify({ provider: "chatgpt", prompt: "should be blocked" }),
  });
  assert.equal(r3.status, 423);
  const j3 = await r3.json();
  assert.equal(j3.code, "RISK_CONTROL_HALTED");
  assert.equal(j3.riskControlDetected, true);
  assert.equal(j3.stopImmediately, true);

  // Cleanup refuses to open any tab while risk halt is active
  const cleanOut = createMockStream();
  const cleanErr = createMockStream();
  let openTabCalled = 0;
  const cleanRes = await runCdpCommand(["cleanup", "--all", "--json"], {
    home,
    stdout: cleanOut,
    stderr: cleanErr,
    driver: { openTab: async () => { openTabCalled += 1; return {}; }, closeTab: async () => {} },
  });
  assert.equal(cleanRes.code, 1);
  assert.equal(openTabCalled, 0);
  assert.match(cleanErr.output, /\[wfa\]\[STOP\]/);

  // Explicit reset clears both disk file and live broker
  const resetOut = createMockStream();
  const resetRes = await runCdpCommand(["reset-risk-halt", "--json"], {
    home,
    stdout: resetOut,
    stderr: createMockStream(),
    discoverBroker: async () => ({ host: "127.0.0.1", port: broker.port, token: broker.token }),
  });
  assert.equal(resetRes.code, 0);
  const resetJson = JSON.parse(resetOut.output);
  assert.equal(resetJson.cleared, true);
  assert.equal(resetJson.brokerCleared, true);
  assert.equal(await readRiskHalt(home), null);

  // Subsequent POST /turns succeeds again
  const r4 = await fetch(`${broker.url}/turns`, {
    method: "POST",
    headers,
    body: JSON.stringify({ provider: "chatgpt", prompt: "after explicit reset" }),
  });
  assert.equal(r4.status, 202);
});

import { buildChromeArgs, pickFreePort } from "../src/browser/launch.js";
import { ensureProviderMode } from "../src/browser/driver.js";

test("P35-9: pickFreePort returns non-zero port and buildChromeArgs uses non-zero port + positive on-screen position without AutomationControlled", async () => {
  const port = await pickFreePort();
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);

  const bgArgs = buildChromeArgs({ userDataDir: "/tmp/p35", mode: "background", debugPort: port });
  assert.ok(bgArgs.includes(`--remote-debugging-port=${port}`));
  assert.ok(!bgArgs.includes("--remote-debugging-port=0"));
  assert.ok(!bgArgs.includes("--disable-blink-features=AutomationControlled"));
  const posArg = bgArgs.find((a) => a.startsWith("--window-position="));
  assert.ok(posArg && /^--window-position=\d+,\d+$/.test(posArg), `expected positive window-position, got ${posArg}`);
});

test("P35-10: ensureProviderMode uses trusted curved click first and falls back to DOM .click() when needed", async () => {
  const mouseEvents = [];
  let locateCalls = 0;
  const cdpTrusted = {
    send: async (method) => {
      if (method === "Input.dispatchMouseEvent") {
        mouseEvents.push(method);
        return {};
      }
      if (method === "Runtime.evaluate") {
        locateCalls += 1;
        if (locateCalls === 1) {
          return { result: { value: { found: true, active: false, mode: "task", x: 320, y: 540, placeholder: "" } } };
        }
        return { result: { value: { found: true, active: true, mode: "task", x: 320, y: 540, placeholder: "" } } };
      }
      return {};
    },
  };
  const rTrusted = await ensureProviderMode(cdpTrusted, "s-1", geminiAdapter, "task", {
    timeoutMs: 2000,
    sleep: async () => {},
  });
  assert.equal(rTrusted.ok, true);
  assert.equal(rTrusted.active, true);
  assert.equal(rTrusted.clickPath, "trusted");
  assert.ok(mouseEvents.length >= 3, "expected curved mouse move + press + release");

  let evalCount = 0;
  const cdpFallback = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        evalCount += 1;
        // 1st: locate (inactive), 2nd: verify after trusted click (still inactive), 3rd: buildEnsureModeJs (.click() succeeds)
        if (evalCount <= 2) {
          return { result: { value: { found: true, active: false, mode: "task", x: 320, y: 540, placeholder: "" } } };
        }
        return { result: { value: { ok: true, active: true, switched: true, mode: "task", reason: "mode_active" } } };
      }
      return {};
    },
  };
  const rFallback = await ensureProviderMode(cdpFallback, "s-1", geminiAdapter, "task", {
    timeoutMs: 2000,
    sleep: async () => {},
  });
  assert.equal(rFallback.ok, true);
  assert.equal(rFallback.active, true);
  assert.equal(rFallback.clickPath, "fallback_dom_click");
});

import { launchChrome, readDevToolsActivePort } from "../src/browser/launch.js";
import { writeRiskHalt } from "../src/browser/risk-halt.js";
import { EventEmitter } from "node:events";

test("P35-11: launchChrome probes explicit non-zero debugPort directly without Chrome writing DevToolsActivePort and materializes DevToolsActivePort for ADOPT", async (t) => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "wfa-p35-launch-"));
  t.after(() => rm(profileDir, { recursive: true, force: true }));

  let probeAttempts = 0;
  const fakeChild = Object.assign(new EventEmitter(), { pid: 42424, unref() {} });
  const launched = await launchChrome({
    profileDir,
    mode: "background",
    timeoutMs: 2000,
    deps: {
      resolveChromeExecutable: async () => "/fake/chrome",
      pickFreePort: async () => 23457,
      spawn: () => {
        setImmediate(() => fakeChild.emit("spawn"));
        return fakeChild;
      },
      queryProcess: async () => ({
        pid: 42424,
        creationDate: "2026-12-01T00:00:00Z",
        executablePath: "/fake/chrome",
      }),
      cdpProbe: async (port) => {
        probeAttempts += 1;
        assert.equal(port, 23457);
        if (probeAttempts === 1) return { ok: false, error: "ECONNREFUSED" };
        return {
          ok: true,
          browser: "Chrome/158.0.0.0",
          webSocketDebuggerUrl: "ws://127.0.0.1:23457/devtools/browser/abc-123",
        };
      },
      sinkWindowToBottom: async () => ({ sunk: true }),
      terminateProcessAndWait: async () => {},
    },
  });

  assert.equal(launched.actualDebugPort, 23457);
  assert.equal(launched.wsPath, "/devtools/browser/abc-123");
  assert.equal(probeAttempts, 2);

  // Downstream recovery/ADOPT must be able to read DevToolsActivePort written by launchChrome
  const active = await readDevToolsActivePort(profileDir, { timeoutMs: 500 });
  assert.deepEqual(active, { port: 23457, wsPath: "/devtools/browser/abc-123" });
});

test("P35-12: invalid WFA_START_STAGGER env falls back to 5000-8000ms and handleLogin blocks when risk halt is active", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p35-login-halt-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const prevMin = process.env.WFA_START_STAGGER_MIN_MS;
  const prevMax = process.env.WFA_START_STAGGER_MAX_MS;
  process.env.WFA_START_STAGGER_MIN_MS = "not-a-number";
  process.env.WFA_START_STAGGER_MAX_MS = "-5";
  resetStaggerQueues();
  try {
    let fakeNow = 1000;
    const slept = [];
    await Promise.all([
      withStartSlot("gemini", async () => {}, {
        enabled: true,
        now: () => fakeNow,
        sleep: async (ms) => { slept.push(ms); fakeNow += ms; },
        random: () => 0,
      }),
      withStartSlot("gemini", async () => {}, {
        enabled: true,
        now: () => fakeNow,
        sleep: async (ms) => { slept.push(ms); fakeNow += ms; },
        random: () => 0,
      }),
    ]);
    assert.deepEqual(slept, [5000]);
  } finally {
    if (prevMin === undefined) delete process.env.WFA_START_STAGGER_MIN_MS;
    else process.env.WFA_START_STAGGER_MIN_MS = prevMin;
    if (prevMax === undefined) delete process.env.WFA_START_STAGGER_MAX_MS;
    else process.env.WFA_START_STAGGER_MAX_MS = prevMax;
    resetStaggerQueues();
  }

  await writeRiskHalt(home, { provider: "gemini", reason: "account_restricted" });
  const stdout = createMockStream();
  const stderr = createMockStream();
  const loginRes = await runCdpCommand(["login", "--provider", "chatgpt", "--json"], {
    home,
    stdout,
    stderr,
  });
  assert.equal(loginRes.code, 1);
  assert.match(stderr.output, /\[wfa\]\[STOP\]/);
  const parsed = JSON.parse(stdout.output);
  assert.equal(parsed.riskControlDetected, true);
  assert.equal(parsed.abortedReason, "risk_control_halted");
});
