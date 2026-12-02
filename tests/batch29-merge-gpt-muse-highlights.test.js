import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import { buildChromeArgs } from "../src/browser/launch.js";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import { startBroker } from "../src/broker/server.js";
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

test("M11 (P54): tripRiskHalt blocks concurrent /turns synchronously, returns 507 on persist failure while staying fail-closed, and stale /risk-halt/clear returns 409", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-m11-broker-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  let enteredResolve, releaseResolve;
  const entered = new Promise((r) => { enteredResolve = r; });
  const release = new Promise((r) => { releaseResolve = r; });
  let shouldFailWrite = true;
  const broker = await startBroker({
    home,
    mode: "tray",
    runner: { async run() { return { status: "completed", text: "ok" }; } },
    deps: {
      writeRiskHalt: async (_dir, info) => {
        if (shouldFailWrite) {
          enteredResolve();
          await release;
          throw Object.assign(new Error("EACCES: disk read-only"), { code: "EACCES" });
        }
        return { schema: 1, active: true, ...info, trippedAt: new Date().toISOString() };
      },
      clearRiskHalt: async () => {
        await new Promise((r) => setTimeout(r, 40));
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

  shouldFailWrite = false;
  const clearPromise = fetch(`${broker.url}/risk-halt/clear`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, connection: "close" },
  });
  await new Promise((r) => setTimeout(r, 10));
  const trip2Res = await fetch(`${broker.url}/risk-halt/trip`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "chatgpt", reason: "account_restricted", forceNewEvent: true }),
  });
  assert.equal(trip2Res.status, 200);
  const clearRes = await clearPromise;
  assert.equal(clearRes.status, 409);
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
