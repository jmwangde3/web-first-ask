import { buildSharedDownloadTriggerJs } from "../src/browser/adapters/download-scope.js";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import { buildChromeArgs } from "../src/browser/launch.js";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import { startBroker } from "../src/broker/server.js";
import { writeRiskHalt, clearRiskHalt, readRiskHalt } from "../src/browser/risk-halt.js";
import { readBrokerRecord } from "../src/broker/lifecycle.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { collectDownloads, snapshotDownloadDir, triggerAndWaitForDownloads, waitForDownloadPageReady, waitForEditor } from "../src/browser/driver.js";
import { Store } from "../src/store.js";
import { utimes, writeFile } from "node:fs/promises";

function createMockStream() {
  let buf = "";
  return { write(s) { buf += String(s); }, get output() { return buf; } };
}

test("M1: buildChromeArgs keeps positive on-screen window without --no-startup-window so launchChrome sinkWindowToBottom has a live HWND", () => {
  const bg = buildChromeArgs({ userDataDir: "/tmp/p", mode: "background", debugPort: 9222 });
  assert.equal(bg.includes("--no-startup-window"), false);
  assert.equal(bg.some((a) => a.startsWith("--window-position=")), true);
});

test("M2 (muse download-scope): current_turn scope skips historical buttons and collapses nested user-message wrappers", () => {
  const clicked = [];
  const makeNode = (tag, { parent = null, isMarker = false, isBtn = false, label = "" } = {}) => {
    const node = {
      tagName: tag,
      isConnected: true,
      disabled: false,
      parentElement: parent,
      children: [],
      matches: (sel) => isMarker && String(sel).includes("user-message"),
      getAttribute: (k) => (k === "aria-label" ? label : null),
      getBoundingClientRect: () => ({ width: 32, height: 32 }),
      click: () => { if (isBtn) clicked.push(label); },
      querySelectorAll(sel) {
        const s = String(sel);
        const out = [];
        const walk = (n) => {
          for (const c of n.children) {
            if (s.includes("user-message") && c._isMarker) out.push(c);
            if (s.includes("下载文件") && c._isBtn) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
      _isMarker: isMarker,
      _isBtn: isBtn,
    };
    if (parent) parent.children.push(node);
    return node;
  };

  // Build 2-turn DOM: Turn 1 has old-report.md button; Turn 2 has nested outer+inner user-message wrapper and new-patch.md button
  const thread = makeNode("MAIN");
  const turn1 = makeNode("DIV", { parent: thread });
  makeNode("DIV", { parent: turn1, isMarker: true });
  makeNode("BUTTON", { parent: turn1, isBtn: true, label: "下载文件" }); // historical button

  const turn2 = makeNode("DIV", { parent: thread });
  const outerUser = makeNode("DIV", { parent: turn2, isMarker: true });
  const wrapDiv = makeNode("DIV", { parent: outerUser });
  makeNode("DIV", { parent: wrapDiv, isMarker: true }); // nested inner user marker
  makeNode("BUTTON", { parent: turn2, isBtn: true, label: "Download file" }); // current-turn button

  const sandbox = {
    window: { getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) },
    document: { querySelectorAll: (sel) => thread.querySelectorAll(sel) },
  };

  const scopedRes = vm.runInNewContext(chatgptAdapter.buildDownloadTriggerJs({ scope: "current_turn" }), sandbox);
  assert.equal(scopedRes.scoped, true);
  assert.equal(scopedRes.clickedCount, 1);
  assert.deepEqual([...scopedRes.labels], ["Download file"]);
  assert.deepEqual(clicked, ["Download file"]);

  // When scope === "all", both historical and current buttons are clicked
  clicked.length = 0;
  const allRes = vm.runInNewContext(chatgptAdapter.buildDownloadTriggerJs({ scope: "all" }), sandbox);
  assert.equal(allRes.scoped, false);
  assert.equal(allRes.clickedCount, 2);
  assert.deepEqual(clicked, ["下载文件", "Download file"]);
});

test("M3 (gpt D17): broker graceful shutdown retains broker.json/lock until in-flight safety write settles", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-m3-broker-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  let enteredResolve;
  const entered = new Promise((r) => { enteredResolve = r; });
  let releaseResolve;
  const release = new Promise((r) => { releaseResolve = r; });

  const broker = await startBroker({
    home,
    mode: "tray",
    runner: { async run() { return { status: "completed", text: "ok" }; } },
    deps: {
      writeRiskHalt: async (_dir, info) => {
        enteredResolve();
        await release;
        return { schema: 1, active: true, provider: info.provider, reason: info.reason, trippedAt: new Date().toISOString() };
      },
    },
  });
  t.after(async () => {
    releaseResolve();
    await broker.close().catch(() => {});
  });

  const tripReq = fetch(`${broker.url}/risk-halt/trip`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "chatgpt", reason: "provider_rate_limited" }),
  });
  await entered;

  const closing = broker.close();
  await new Promise((r) => setTimeout(r, 80));
  const recordWhileClosing = await readBrokerRecord(home);
  assert.equal(recordWhileClosing?.instanceId, broker.instanceId, "broker record/lock must remain owned while safety write is in flight");

  releaseResolve();
  const res = await tripReq;
  assert.equal(res.status, 200);
  await closing;
  assert.equal(await readBrokerRecord(home), null, "broker record must be cleared after safety write settles");
});

test("M4: wfa cdp download --last-turn forwards scope=current_turn and --help documents --last-turn", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-m4-home-"));
  const dlDir = await mkdtemp(path.join(os.tmpdir(), "wfa-m4-dl-"));
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(dlDir, { recursive: true, force: true });
  });

  const helpOut = createMockStream();
  const helpRes = await runCdpCommand(["--help"], { stdout: helpOut, stderr: createMockStream() });
  assert.equal(helpRes.code, 0);
  assert.match(helpOut.output, /--last-turn/);

  let observedScope = null;
  const dlOut = createMockStream();
  const dlRes = await runCdpCommand(
    ["download", "--url", "https://chatgpt.com/c/scope-test", "--download-dir", dlDir, "--last-turn", "--json"],
    {
      home,
      stdout: dlOut,
      stderr: createMockStream(),
      hydrateWaitMs: 0,
      recoverBrowser: async () => ({ chrome: { port: 9222 } }),
      connectCdp: async () => ({ send: async () => ({}), close: () => {} }),
      driver: {
        configureDownloadBehavior: async () => ({ configured: true }),
        snapshotDownloadDir: async () => new Set(),
        openTab: async () => ({ targetId: "t-scope", sessionId: "s-scope" }),
        closeTab: async () => {},
        triggerAndWaitForDownloads: async (_cdp, _sid, _adapter, opts) => {
          observedScope = opts.scope;
          return { status: "completed", reason: null, clickedCount: 1, labels: ["下载文件"], waitedMs: 5, events: [] };
        },
        collectDownloads: async () => [{ name: "a.md", path: path.join(dlDir, "a.md"), bytes: 5, sha256: "deadbeef" }],
      },
    },
  );
  assert.equal(dlRes.code, 0);
  assert.equal(observedScope, "current_turn");
});

test("M5 (muse §1.2): waitForDownloadPageReady returns ready immediately when visible download controls appear", async () => {
  let polls = 0;
  const cdp = {
    send: async (method, params) => {
      if (method === "Runtime.evaluate" && String(params?.expression || "").includes("controlCount")) {
        polls += 1;
        return { result: { value: { readyState: "interactive", controlCount: polls >= 2 ? 2 : 0, bodyLength: 400 } } };
      }
      return { result: { value: { answerTurns: 0, userTurns: 0, loggedOut: false, hasChallenge: false } } };
    },
  };
  const res = await waitForDownloadPageReady(cdp, "s-m5", chatgptAdapter, {
    timeoutMs: 5000,
    pollMs: 1,
    sleepFn: async () => {},
  });
  assert.equal(res.ready, true);
  assert.equal(res.controlCount, 2);
  assert.equal(polls, 2);
});

test("M6 (muse §1.3 + P53): waitForEditor uses adapter DOM loggedOut signal (no false positive on conversation titled '登录失败排查')", async () => {
  // Part 1: true positive when adapter readTurnState reports loggedOut=true twice after loginSettleMs
  let clock = 0;
  let polls = 0;
  const cdpLoggedOut = {
    send: async (_method, params) => {
      const expr = String(params?.expression || "");
      if (expr.includes("hasPassword")) {
        polls += 1;
        return {
          result: {
            value: {
              found: false,
              title: "ChatGPT",
              url: "https://chatgpt.com/",
              hasPassword: false,
              bodyLength: 120,
              emptyBody: false,
            },
          },
        };
      }
      return { result: { value: { loggedOut: true, hasChallenge: false } } };
    },
  };
  await assert.rejects(
    () => waitForEditor(cdpLoggedOut, "s-m6a", chatgptAdapter, {
      timeoutMs: 30000,
      pollIntervalMs: 500,
      loginSettleMs: 1000,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
    }),
    { code: "LOGIN_REQUIRED" },
  );
  assert.ok(polls <= 5, `expected fast-fail within 5 polls, got ${polls}`);

  // Part 2: false-positive guard — logged-in conversation titled "登录失败排查" must NOT trigger LOGIN_REQUIRED
  let clock2 = 0;
  let polls2 = 0;
  const cdpTitleWithLogin = {
    send: async (_method, params) => {
      const expr = String(params?.expression || "");
      if (expr.includes("hasPassword")) {
        polls2 += 1;
        return {
          result: {
            value: {
              found: polls2 >= 5,
              title: "登录失败排查 - ChatGPT",
              url: "https://chatgpt.com/c/conv-123",
              hasPassword: false,
              bodyLength: 400,
              emptyBody: false,
            },
          },
        };
      }
      return { result: { value: { loggedOut: false, hasChallenge: false } } };
    },
  };
  const found = await waitForEditor(cdpTitleWithLogin, "s-m6b", chatgptAdapter, {
    timeoutMs: 10000,
    pollIntervalMs: 500,
    loginSettleMs: 1000,
    now: () => clock2,
    sleep: async (ms) => { clock2 += ms; },
  });
  assert.equal(found, true);
  assert.equal(polls2, 5);
});

test("M7 (muse §1.6): Store.withLock reclaims stale own-PID leftover lock not in heldStoreLocks", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-m7-store-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new Store(home);
  await writeFile(store.paths.lock, JSON.stringify({
    pid: process.pid,
    host: os.hostname(),
    createdAt: Date.now() - 5000,
    token: "stale-leftover-token",
  }), "utf8");
  const result = await store.withLock(async () => "acquired", 1000);
  assert.equal(result, "acquired");
});

test("M8 (§1.15 & §2.6): wfa cdp download defaults --download-dir to <home>/downloads and rejects invalid --max-prompt-bytes", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-m8-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  let capturedDir = null;
  const dlOut = createMockStream();
  const dlRes = await runCdpCommand(
    ["download", "--url", "https://chatgpt.com/c/default-dir", "--json"],
    {
      home,
      stdout: dlOut,
      stderr: createMockStream(),
      hydrateWaitMs: 0,
      recoverBrowser: async () => ({ chrome: { port: 9222 } }),
      connectCdp: async () => ({ send: async () => ({}), close: () => {} }),
      driver: {
        configureDownloadBehavior: async (_c, dir) => { capturedDir = dir; return { configured: true }; },
        snapshotDownloadDir: async () => new Set(),
        openTab: async () => ({ targetId: "t-m8", sessionId: "s-m8" }),
        closeTab: async () => {},
        triggerAndWaitForDownloads: async () => ({ status: "completed", reason: null, clickedCount: 1, labels: ["下载文件"], waitedMs: 5, events: [] }),
        collectDownloads: async () => [{ name: "x.md", path: path.join(home, "downloads", "x.md"), bytes: 3, sha256: "aaa" }],
      },
    },
  );
  assert.equal(dlRes.code, 0);
  assert.equal(capturedDir, path.join(home, "downloads"));

  const badOut = createMockStream();
  const badErr = createMockStream();
  const badRes = await runCdpCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "hi", "--max-prompt-bytes", "abc"],
    { home, stdout: badOut, stderr: badErr },
  );
  assert.equal(badRes.code, 1);
  assert.match(badErr.output, /INVALID_ARGUMENT/);
});

test("M9 (P51): triggerAndWaitForDownloads propagates scoped and excludedMarkers into downloadDiagnostics", async (t) => {
  const dlDir = await mkdtemp(path.join(os.tmpdir(), "wfa-m9-dl-"));
  t.after(() => rm(dlDir, { recursive: true, force: true }));
  const cdp = {
    send: async () => {
      await writeFile(path.join(dlDir, "brief.md"), "ok", "utf8");
      return { result: { value: { clickedCount: 1, labels: ["下载文件"], scoped: true, excludedMarkers: 4 } } };
    },
  };
  const res = await triggerAndWaitForDownloads(cdp, "s-m9", chatgptAdapter, {
    downloadDir: dlDir,
    beforeFiles: new Set(),
    timeoutMs: 1000,
    pollMs: 10,
    scope: "current_turn",
  });
  assert.equal(res.status, "completed");
  assert.equal(res.scoped, true);
  assert.equal(res.excludedMarkers, 4);
});

test("M10 (P52): repeat download overwriting an existing same-name file is detected via mtimeMs without falsely reporting untouched files", async (t) => {
  const dlDir = await mkdtemp(path.join(os.tmpdir(), "wfa-m10-dl-"));
  t.after(() => rm(dlDir, { recursive: true, force: true }));

  const existingFile = path.join(dlDir, "brief.md");
  const untouchedFile = path.join(dlDir, "older.md");
  await writeFile(existingFile, "v1-content", "utf8");
  await writeFile(untouchedFile, "keep-old", "utf8");
  const past = new Date(Date.now() - 10_000);
  await utimes(existingFile, past, past);
  await utimes(untouchedFile, past, past);

  const before = await snapshotDownloadDir(dlDir);
  assert.equal(before instanceof Set, true);
  assert.equal(before.has("brief.md"), true);

  // Overwrite brief.md in place with same byte length and newer mtime
  const cdp = {
    send: async () => {
      await writeFile(existingFile, "v2-content", "utf8");
      return { result: { value: { clickedCount: 1, labels: ["下载文件"], scoped: true, excludedMarkers: 1 } } };
    },
  };
  const trig = await triggerAndWaitForDownloads(cdp, "s-m10", chatgptAdapter, {
    downloadDir: dlDir,
    beforeFiles: before,
    timeoutMs: 1000,
    pollMs: 10,
  });
  assert.equal(trig.status, "completed");

  const files = await collectDownloads({ downloadDir: dlDir, beforeFiles: before });
  assert.equal(files?.length, 1);
  assert.equal(files[0].name, "brief.md");
});

test("M11 (P54-P55): tripRiskHalt blocks concurrent /turns synchronously, returns 507 on persist failure, and stale /risk-halt/clear returns 409 while re-persisting disk halt", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-m11-broker-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  let enteredResolve, releaseResolve;
  const entered = new Promise((r) => { enteredResolve = r; });
  const release = new Promise((r) => { releaseResolve = r; });
  let clearStartedResolve, releaseClearResolve;
  const clearStarted = new Promise((r) => { clearStartedResolve = r; });
  const releaseClear = new Promise((r) => { releaseClearResolve = r; });
  let shouldFailWrite = true;

  const broker = await startBroker({
    home,
    mode: "tray",
    runner: { async run() { return { status: "completed", text: "ok" }; } },
    deps: {
      writeRiskHalt: async (dir, info) => {
        if (shouldFailWrite) {
          enteredResolve();
          await release;
          throw Object.assign(new Error("EACCES: disk read-only"), { code: "EACCES" });
        }
        return writeRiskHalt(dir, info);
      },
      clearRiskHalt: async (dir) => {
        clearStartedResolve();
        await releaseClear;
        // Simulate worst-case interleave: clear's unlink runs AFTER trip2 wrote the new file.
        return clearRiskHalt(dir);
      },
    },
  });
  t.after(() => broker.close().catch(() => {}));

  const tripReq = fetch(`${broker.url}/risk-halt/trip`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "chatgpt", reason: "provider_rate_limited" }),
  });
  await entered;

  const concurrentTurn = await fetch(`${broker.url}/turns`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "chatgpt", prompt: "hello" }),
  });
  assert.equal(concurrentTurn.status, 423);

  releaseResolve();
  const tripRes = await tripReq;
  assert.equal(tripRes.status, 507);
  const afterFailTurn = await fetch(`${broker.url}/turns`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "chatgpt", prompt: "hello2" }),
  });
  assert.equal(afterFailTurn.status, 423);

  // Deterministic barrier: hold clearRiskHalt until trip2 finishes writing, then release clear's rm()
  shouldFailWrite = false;
  const clearPromise = fetch(`${broker.url}/risk-halt/clear`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, connection: "close" },
  });
  await clearStarted;
  // Fire trip2 while clearRiskHalt holds the serial mutation mutex; trip2 synchronously
  // bumps generation and queues its write strictly AFTER clearRiskHalt finishes.
  const trip2Promise = fetch(`${broker.url}/risk-halt/trip`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "chatgpt", reason: "account_restricted", forceNewEvent: true }),
  });
  await new Promise((r) => setTimeout(r, 15));
  releaseClearResolve();
  const [clearRes, trip2Res] = await Promise.all([clearPromise, trip2Promise]);
  assert.equal(trip2Res.status, 200);
  assert.equal(clearRes.status, 409);

  // Durable disk invariant: halt file must STILL exist on disk with trip2's reason after 409
  const persistedHalt = await readRiskHalt(home);
  assert.equal(persistedHalt?.active, true);
  assert.equal(persistedHalt?.reason, "account_restricted");

  const stillBlocked = await fetch(`${broker.url}/turns`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "chatgpt", prompt: "hello3" }),
  });
  assert.equal(stillBlocked.status, 423);
});

test("M12 (P54): current_turn download scope fails closed (0 clicks) when page has historical buttons but no user markers", () => {
  const clicked = [];
  const histBtn = {
    isConnected: true,
    disabled: false,
    getAttribute: (k) => (k === "aria-label" ? "下载文件" : null),
    getBoundingClientRect: () => ({ width: 32, height: 32 }),
    click: () => clicked.push("hist"),
  };
  const sandbox = {
    window: { getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) },
    document: {
      querySelectorAll: (sel) => (String(sel).includes("user-message") ? [] : [histBtn]),
    },
  };
  const res = vm.runInNewContext(chatgptAdapter.buildDownloadTriggerJs({ scope: "current_turn" }), sandbox);
  assert.equal(res.clickedCount, 0);
  assert.equal(res.scoped, false);
  assert.deepEqual(clicked, []);
});

test("M13 (P54): triggerAndWaitForDownloads preserves scoped and excludedMarkers on timeout", async (t) => {
  const dlDir = await mkdtemp(path.join(os.tmpdir(), "wfa-m13-dl-"));
  t.after(() => rm(dlDir, { recursive: true, force: true }));
  const cdp = {
    send: async () => ({
      result: { value: { clickedCount: 1, labels: ["下载文件"], scoped: true, excludedMarkers: 7 } },
    }),
  };
  const res = await triggerAndWaitForDownloads(cdp, "s-m13", chatgptAdapter, {
    downloadDir: dlDir,
    beforeFiles: new Set(),
    timeoutMs: 30,
    pollMs: 10,
    scope: "current_turn",
  });
  assert.equal(res.status, "timeout");
  assert.equal(res.scoped, true);
  assert.equal(res.excludedMarkers, 7);
});

test("M14 (P55): reset-risk-halt CLI routes through running broker CAS first and preserves disk halt on 409", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-m14-reset-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeRiskHalt(home, { provider: "chatgpt", reason: "account_restricted" });

  // Case 1: running broker returns 409 -> CLI exits 1, cleared=false, disk file NOT deleted
  let out = "";
  const r409 = await runCdpCommand(["reset-risk-halt", "--json"], {
    home,
    stdout: { write: (s) => { out += s; } },
    stderr: { write: () => {} },
    discoverBroker: async () => ({ host: "127.0.0.1", port: 19999, token: "tok" }),
    fetch: async () => ({
      ok: false,
      status: 409,
      json: async () => ({ cleared: false, code: "STALE_RISK_HALT_CLEAR", error: "Newer halt arrived." }),
    }),
  });
  assert.equal(r409.code, 1);
  assert.equal(JSON.parse(out).cleared, false);
  assert.equal(JSON.parse(out).code, "STALE_RISK_HALT_CLEAR");
  assert.equal((await readRiskHalt(home))?.active, true);

  // Case 2: running broker returns 200 -> CLI exits 0, brokerCleared=true
  out = "";
  const r200 = await runCdpCommand(["reset-risk-halt", "--json"], {
    home,
    stdout: { write: (s) => { out += s; } },
    stderr: { write: () => {} },
    discoverBroker: async () => ({ host: "127.0.0.1", port: 19999, token: "tok" }),
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ cleared: true }) }),
  });
  assert.equal(r200.code, 0);
  assert.equal(JSON.parse(out).brokerCleared, true);

  // Case 3: no running broker -> falls back to direct local clearRiskHalt
  out = "";
  const rLocal = await runCdpCommand(["reset-risk-halt", "--json"], {
    home,
    stdout: { write: (s) => { out += s; } },
    stderr: { write: () => {} },
    discoverBroker: async () => null,
  });
  assert.equal(rLocal.code, 0);
  assert.equal(JSON.parse(out).cleared, true);
  assert.equal(JSON.parse(out).brokerCleared, false);
  assert.equal(await readRiskHalt(home), null);
});

test("M15 (P55): triggerAndWaitForDownloads surfaces download_scope_unavailable when adapter reports scope_unavailable", async () => {
  const cdp = {
    send: async () => ({
      result: { value: { clickedCount: 0, labels: [], scoped: false, excludedMarkers: 0, reason: "scope_unavailable" } },
    }),
  };
  const res = await triggerAndWaitForDownloads(cdp, "s-m15", chatgptAdapter, {
    scope: "current_turn",
    buttonWaitMs: 0,
  });
  assert.equal(res.status, "no_buttons");
  assert.equal(res.reason, "download_scope_unavailable");
  assert.equal(res.scoped, false);
});

test("M16 (P56 R1): POST /turns final admission gate rejects turn with 423 and 0 runner calls when risk-halt trips mid-admission", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-m16-admit-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  let runnerCalls = 0;
  let enteredJournalResolve, releaseJournalResolve;
  const enteredJournal = new Promise((r) => { enteredJournalResolve = r; });
  const releaseJournal = new Promise((r) => { releaseJournalResolve = r; });

  const broker = await startBroker({
    home,
    mode: "tray",
    runner: {
      async run() {
        runnerCalls += 1;
        return { status: "completed", text: "ok" };
      },
    },
    deps: {
      journal: {
        hashPrompt: () => "hash-m16",
        listOrphans: async () => [],
        findCommitted: async () => {
          enteredJournalResolve();
          await releaseJournal;
          return null;
        },
      },
    },
  });
  t.after(() => broker.close().catch(() => {}));

  const turnPromise = fetch(`${broker.url}/turns`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "chatgpt", prompt: "hello" }),
  });
  await enteredJournal;

  const tripRes = await fetch(`${broker.url}/risk-halt/trip`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "chatgpt", reason: "account_restricted" }),
  });
  assert.equal(tripRes.status, 200);

  releaseJournalResolve();
  const turnRes = await turnPromise;
  assert.equal(turnRes.status, 423);
  assert.equal(runnerCalls, 0);
});

test("M17 (P56 R2): concurrent second /risk-halt/trip shares in-flight persist failure and both return 507", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-m17-concurrent-trip-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  let enteredResolve, releaseResolve;
  const entered = new Promise((r) => { enteredResolve = r; });
  const release = new Promise((r) => { releaseResolve = r; });

  const broker = await startBroker({
    home,
    mode: "tray",
    runner: { async run() { return { status: "completed", text: "ok" }; } },
    deps: {
      writeRiskHalt: async () => {
        enteredResolve();
        await release;
        throw Object.assign(new Error("EACCES: disk read-only"), { code: "EACCES" });
      },
    },
  });
  t.after(() => broker.close().catch(() => {}));

  const trip1 = fetch(`${broker.url}/risk-halt/trip`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "chatgpt", reason: "provider_rate_limited" }),
  });
  await entered;

  const trip2 = fetch(`${broker.url}/risk-halt/trip`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "chatgpt", reason: "provider_rate_limited" }),
  });

  releaseResolve();
  const [r1, r2] = await Promise.all([trip1, trip2]);
  assert.equal(r1.status, 507);
  assert.equal(r2.status, 507);
});

test("M18 (P56 R5+R7+R8): eventId persists to disk, clearRiskHalt surfaces errors, and failed Gemini quarantine write stays fail-closed after global clear", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-m18-persist-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const broker = await startBroker({
    home,
    mode: "tray",
    runner: { async run() { return { status: "completed", text: "ok" }; } },
    deps: {
      writeGeminiQuarantine: async () => {
        throw Object.assign(new Error("EACCES: quarantine write failed"), { code: "EACCES" });
      },
    },
  });
  t.after(() => broker.close().catch(() => {}));

  const tripRes = await fetch(`${broker.url}/risk-halt/trip`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "gemini", reason: "account_restricted" }),
  });
  assert.equal(tripRes.status, 200);
  const diskHalt = await readRiskHalt(home);
  assert.equal(typeof diskHalt?.eventId, "string");
  assert.ok(diskHalt.eventId.length > 8);

  // P57: When Gemini quarantine failed to persist, global clear is blocked (409) so
  // the durable global halt file is preserved across broker restart.
  const clearRes = await fetch(`${broker.url}/risk-halt/clear`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, connection: "close" },
  });
  assert.equal(clearRes.status, 409);
  const clearBody = await clearRes.json();
  assert.equal(clearBody.code, "GEMINI_QUARANTINE_NOT_PERSISTED");
  assert.equal((await readRiskHalt(home))?.active, true);
  const gemTurn = await fetch(`${broker.url}/turns`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "gemini", prompt: "should stay blocked" }),
  });
  assert.equal(gemTurn.status, 423);

  // CLI local clear error propagation (R7)
  let out = "";
  const errRes = await runCdpCommand(["reset-risk-halt", "--json"], {
    home,
    stdout: { write: (s) => { out += s; } },
    stderr: { write: () => {} },
    discoverBroker: async () => null,
    readBrokerRecord: async () => null,
    clearRiskHalt: async () => { throw Object.assign(new Error("EACCES: cannot delete"), { code: "EACCES" }); },
  });
  assert.equal(errRes.code, 1);
  assert.equal(JSON.parse(out).cleared, false);
  assert.equal(JSON.parse(out).code, "EACCES");
});

test("M19 (P56 R10): current_turn download scope fails closed when markerSelector is missing or blank", () => {
  const clicked = [];
  const btn = {
    isConnected: true,
    disabled: false,
    getAttribute: (k) => (k === "aria-label" ? "下载文件" : null),
    getBoundingClientRect: () => ({ width: 32, height: 32 }),
    click: () => clicked.push("btn"),
  };
  const sandbox = {
    window: { getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) },
    document: { querySelectorAll: () => [btn] },
  };
  const res = vm.runInNewContext(buildSharedDownloadTriggerJs({ scope: "current_turn", markerSelector: "" }), sandbox);
  assert.equal(res.clickedCount, 0);
  assert.equal(res.reason, "scope_unavailable");
  assert.deepEqual(clicked, []);
});

test("M20 (P56 R11): waitForDownloadPageReady with scope=current_turn ignores historical buttons until current-turn button hydrates", async () => {
  const mkEl = (parent, attrs = {}) => {
    const el = {
      parentElement: parent,
      isConnected: true,
      disabled: false,
      children: [],
      matches: (sel) => Boolean(attrs.isMarker && sel.includes("user-message")),
      getAttribute: (k) => attrs[k] || null,
      getBoundingClientRect: () => ({ width: 24, height: 24 }),
      querySelectorAll: (sel) => {
        const out = [];
        const walk = (n) => {
          for (const c of n.children || []) {
            if (sel.includes("user-message") && c._attrs?.isMarker) out.push(c);
            if (sel.includes("下载文件") && c._attrs?.isDownload) out.push(c);
            walk(c);
          }
        };
        walk(el);
        return out;
      },
      _attrs: attrs,
    };
    if (parent) parent.children.push(el);
    return el;
  };

  let poll = 0;
  const cdp = {
    send: async (_method, params) => {
      poll += 1;
      // Turn 1 has a historical download button; Turn 2's download button only appears on poll 2.
      const doc = mkEl(null);
      const t1 = mkEl(doc);
      mkEl(t1, { isMarker: true });
      mkEl(t1, { isDownload: true, "aria-label": "下载文件" });
      const t2 = mkEl(doc);
      mkEl(t2, { isMarker: true });
      if (poll >= 2) mkEl(t2, { isDownload: true, "aria-label": "下载文件" });
      const val = vm.runInNewContext(params.expression, {
        window: { getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) },
        document: {
          readyState: "complete",
          body: { innerText: "turn 1 turn 2" },
          querySelectorAll: (sel) => doc.querySelectorAll(sel),
        },
      });
      return { result: { value: val } };
    },
  };

  const res = await waitForDownloadPageReady(cdp, "s-m20", { userMessageMarkerSelector: 'div[class*="user-message"]' }, {
    timeoutMs: 2000,
    pollMs: 1,
    settleMs: 100,
    settlePolls: 6,
    scope: "current_turn",
    sleepFn: async () => {},
  });
  assert.equal(res.ready, true);
  assert.equal(res.controlCount, 1);
  assert.equal(poll, 2);
});
