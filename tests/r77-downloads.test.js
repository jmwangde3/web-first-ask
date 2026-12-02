import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import * as claudeAdapter from "../src/browser/adapters/claude.js";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import { buildScopeRootsJs } from "../src/browser/adapters/download-scope.js";
import { connectCdp } from "../src/browser/cdp.js";
import {
  createDownloadCancelWatcher,
  downloadAllFromProvider,
  downloadFromProvider,
  waitForDownloadedFile,
} from "../src/browser/downloads.js";
import { runCdpDownload } from "../src/engines/cdp-engine.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { runBrokerCommand } from "../src/broker/cli.js";
import { resetStaggerQueues } from "../src/browser/stagger.js";
import { WfaError } from "../src/errors.js";

// ---------------------------------------------------------------------------
// Round 77 (F4) — the five download-chain gaps:
//   1. the click hook is scoped to the CURRENT turn (historical cards
//      are never clicked);
//   2. a browser-canceled download fails fast with DOWNLOAD_CANCELED
//      via Browser.downloadProgress (directory polling stays fallback);
//   3. the human CLI output prints downloads[] (cdp ask + broker ask);
//   4. `wfa cdp download` captures an existing conversation's downloads
//      without running a new turn;
//   5. (comment-only) the best-effort selector note now records the
//      scoping; the live-DOM probe is round 78's job.
// No live browser: adapter JS runs against document stubs, the cancel
// watcher against a fake event client, capture against a real temp dir +
// stub CDP, and the CLIs against injected deps.
// ---------------------------------------------------------------------------

function runPageJs(js, documentStub, locationStub = { hostname: "chatgpt.com", pathname: "/c/abc" }) {
  return new Function("document", "location", `"use strict"; return (${js});`)(documentStub, locationStub);
}

function makeElement({ text = "", ariaLabel = null, title = null, download = null, hidden = false } = {}) {
  const el = {
    innerText: text,
    textContent: text,
    clicked: false,
    tagName: "BUTTON",
    nextElementSibling: null,
    getAttribute: (name) => {
      if (name === "aria-label") return ariaLabel;
      if (name === "title") return title;
      if (name === "download") return download;
      return null;
    },
    getBoundingClientRect: () => (hidden ? { width: 0, height: 0 } : { width: 12, height: 12 }),
    querySelectorAll: () => [],
    querySelector: () => null,
    closest: () => null,
    matches: () => false,
    click() { el.clicked = true; },
  };
  return el;
}

// A conversation container (user message or assistant block) holding
// download controls. `marker` marks it as a user-message turn marker.
function makeContainer({ triggerSelector, markerSelector, controls = [], marker = false } = {}) {
  const el = makeElement({ text: "turn" });
  el.tagName = "DIV";
  el.querySelectorAll = (selector) => (selector === triggerSelector ? [...controls] : []);
  el.matches = (selector) => marker && selector === markerSelector;
  return el;
}

const ADAPTERS = [
  ["chatgpt", chatgptAdapter],
  ["claude", claudeAdapter],
  ["gemini", geminiAdapter],
];

function markerSelectorFor(adapter) {
  return adapter.downloadTurnMarkerSelector || adapter.userMessageSelector;
}

// Mock conversation: u1 -> a1 (historical controls) -> u2 -> a2 (current
// controls) -> footer. The current turn is u2 + a2 + footer; u2 itself
// may also hold controls (a card inside the user-message div).
function makeConversation(adapter, { historicalControls = [], currentControls = [], currentUserControls = [] } = {}) {
  const markerSelector = markerSelectorFor(adapter);
  const triggerSelector = adapter.downloadTriggerSelector;
  const control = (label) => makeElement({ text: label, ariaLabel: label });
  const historical = historicalControls.map(control);
  const current = currentControls.map(control);
  const currentUser = currentUserControls.map(control);
  const opts = { triggerSelector, markerSelector };
  const u1 = makeContainer({ ...opts, marker: true });
  const a1 = makeContainer({ ...opts, controls: historical });
  const u2 = makeContainer({ ...opts, controls: currentUser, marker: true });
  const a2 = makeContainer({ ...opts, controls: current });
  const footer = makeContainer({ ...opts });
  u1.nextElementSibling = a1;
  a1.nextElementSibling = u2;
  u2.nextElementSibling = a2;
  a2.nextElementSibling = footer;
  footer.nextElementSibling = null;
  const allControls = [...historical, ...current, ...currentUser];
  const doc = {
    querySelectorAll: (selector) => {
      if (selector === markerSelector) return [u1, u2];
      if (selector === triggerSelector) return [...allControls];
      return [];
    },
    querySelector: () => null,
  };
  return { doc, u1, u2, a1, a2, footer, historical, current, currentUser };
}

// ---------------------------------------------------------------------------
// Item 1 — the click hook is scoped to the current turn.
// ---------------------------------------------------------------------------

test("R77/item 1 buildScopeRootsJs: last user marker + following siblings, earlier markers excluded", () => {
  const { doc, u2, a2, footer } = makeConversation(chatgptAdapter, {
    historicalControls: ["Download old.csv"],
    currentControls: ["Download new.csv"],
  });
  const scope = runPageJs(buildScopeRootsJs(markerSelectorFor(chatgptAdapter)), doc);
  assert.equal(scope.scoped, true);
  assert.equal(scope.excludedMarkers, 1);
  assert.equal(scope.roots.length, 3);
  assert.equal(scope.roots[0], u2);
  assert.equal(scope.roots[1], a2);
  assert.equal(scope.roots[2], footer);
});

test("R77/item 1 buildScopeRootsJs: no markers falls back to document-wide, scoped:false", () => {
  const doc = { querySelectorAll: () => [], querySelector: () => null };
  const scope = runPageJs(buildScopeRootsJs(markerSelectorFor(chatgptAdapter)), doc);
  assert.equal(scope.scoped, false);
  assert.equal(scope.excludedMarkers, 0);
  assert.equal(scope.roots.length, 1);
  assert.equal(scope.roots[0], doc);
});

for (const [name, adapter] of ADAPTERS) {
  test(`R77/item 1 ${name} download click JS: unnamed clicks ONLY the current turn's controls`, () => {
    const { doc, historical, current, currentUser } = makeConversation(adapter, {
      historicalControls: ["Download old.csv"],
      currentControls: ["Download new-a.csv", "Download new-b.csv"],
      currentUserControls: ["Download in-user.csv"],
    });
    const res = runPageJs(adapter.buildDownloadClickJs(null), doc);
    assert.equal(res.clicked, true);
    assert.equal(res.clickedCount, 3);
    assert.equal(res.matchedCount, 3);
    assert.equal(res.scoped, true);
    assert.equal(res.excludedCount, 1);
    assert.equal(historical[0].clicked, false);
    assert.equal(current[0].clicked, true);
    assert.equal(current[1].clicked, true);
    assert.equal(currentUser[0].clicked, true);
  });

  test(`R77/item 1 ${name} download click JS: named filters within the current turn only`, () => {
    const { doc, historical, current } = makeConversation(adapter, {
      historicalControls: ["Download report.csv"],
      currentControls: ["Download report.csv", "Download other.csv"],
    });
    const res = runPageJs(adapter.buildDownloadClickJs("report.csv"), doc);
    assert.equal(res.clicked, true);
    assert.equal(res.clickedCount, 1);
    assert.equal(res.matchedCount, 2);
    assert.equal(res.scoped, true);
    assert.equal(res.excludedCount, 1);
    assert.equal(historical[0].clicked, false);
    assert.equal(current[0].clicked, true);
    assert.equal(current[1].clicked, false);
  });

  test(`R77/item 1 ${name} download click JS: no markers falls back document-wide, scoped:false`, () => {
    const a = makeElement({ text: "Download a.csv", ariaLabel: "Download a.csv" });
    const b = makeElement({ text: "Download b.csv", ariaLabel: "Download b.csv" });
    const doc = {
      querySelectorAll: (selector) => (selector === adapter.downloadTriggerSelector ? [a, b] : []),
      querySelector: () => null,
    };
    const res = runPageJs(adapter.buildDownloadClickJs(null), doc);
    assert.equal(res.clicked, true);
    assert.equal(res.clickedCount, 2);
    assert.equal(res.matchedCount, 2);
    assert.equal(res.scoped, false);
    assert.equal(res.excludedCount, 0);
    assert.equal(a.clicked, true);
    assert.equal(b.clicked, true);
  });

  test(`R77/item 1 ${name} download click JS: current turn without controls fails closed, history not clicked`, () => {
    const { doc, historical } = makeConversation(adapter, {
      historicalControls: ["Download old.csv"],
      currentControls: [],
    });
    const res = runPageJs(adapter.buildDownloadClickJs(null), doc);
    assert.equal(res.clicked, false);
    assert.equal(res.reason, "download_control_not_found");
    assert.equal(res.matchedCount, 0);
    assert.equal(res.scoped, true);
    assert.equal(res.excludedCount, 1);
    assert.equal(historical[0].clicked, false);
  });
}

// ---------------------------------------------------------------------------
// Item 2 — download-cancel detection.
// ---------------------------------------------------------------------------

function makeEventCdp({ clickedValue }) {
  const listeners = new Set();
  return {
    listeners,
    send: async (method) => {
      if (method === "Page.setDownloadBehavior") return {};
      if (method === "Runtime.evaluate") return { result: { value: clickedValue } };
      return {};
    },
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    offEvent(fn) { listeners.delete(fn); },
    emit(msg) { for (const fn of [...listeners]) fn(msg); },
  };
}

test("R77/item 2 createDownloadCancelWatcher: canceled fires only for a tracked guid", () => {
  const cdp = makeEventCdp({ clickedValue: { clicked: true, clickedCount: 1, matchedCount: 1 } });
  const watcher = createDownloadCancelWatcher(cdp);
  assert.equal(watcher.canceled, false);
  // A cancel for a guid never seen must not fail the wait (another tab).
  cdp.emit({ method: "Browser.downloadProgress", params: { guid: "other", state: "canceled" } });
  assert.equal(watcher.canceled, false);
  cdp.emit({ method: "Browser.downloadWillBegin", params: { guid: "g1" } });
  cdp.emit({ method: "Browser.downloadProgress", params: { guid: "g1", state: "inProgress", receivedBytes: 9145, totalBytes: 9145 } });
  assert.equal(watcher.canceled, false);
  cdp.emit({ method: "Browser.downloadProgress", params: { guid: "g1", state: "canceled" } });
  assert.equal(watcher.canceled, true);
  assert.equal(watcher.canceledGuid, "g1");
  assert.equal(watcher.isCanceled(), true);
  watcher.dispose();
  assert.equal(cdp.listeners.size, 0);
});

test("R77/item 2 createDownloadCancelWatcher: completed untracks, so a later cancel is ignored", () => {
  const cdp = makeEventCdp({ clickedValue: { clicked: true, clickedCount: 1, matchedCount: 1 } });
  const watcher = createDownloadCancelWatcher(cdp);
  cdp.emit({ method: "Browser.downloadWillBegin", params: { guid: "g2" } });
  cdp.emit({ method: "Browser.downloadProgress", params: { guid: "g2", state: "completed" } });
  cdp.emit({ method: "Browser.downloadProgress", params: { guid: "g2", state: "canceled" } });
  assert.equal(watcher.canceled, false);
  watcher.dispose();
});

test("R77/item 2 createDownloadCancelWatcher: a client without onEvent yields a no-op watcher", () => {
  const watcher = createDownloadCancelWatcher({ send: async () => ({}) });
  assert.equal(watcher.canceled, false);
  assert.equal(watcher.isCanceled(), false);
  watcher.dispose();
});

test("R77/item 2 waitForDownloadedFile: isCanceled fails fast with DOWNLOAD_CANCELED, not the full timeout", async () => {
  let fakeNow = 1000;
  let sleeps = 0;
  let cancelCalls = 0;
  await assert.rejects(
    () => waitForDownloadedFile("/tmp/wfa-r77-no-dir", {
      timeoutMs: 5000,
      pollIntervalMs: 250,
      sleep: async () => { sleeps += 1; fakeNow += 250; },
      now: () => fakeNow,
      readdir: async () => [],
      stat: async () => { throw new Error("no such file"); },
      isCanceled: () => { cancelCalls += 1; return cancelCalls >= 2; },
    }),
    (err) => err?.code === "DOWNLOAD_CANCELED",
  );
  assert.equal(sleeps, 1);
  assert.ok(fakeNow - 1000 < 5000, "must fail fast instead of burning the timeout");
});

test("R77/item 2 waitForDownloadedFile: a file that lands before the cancel still wins", async () => {
  let fakeNow = 1000;
  let cancelCalls = 0;
  const found = await waitForDownloadedFile("/tmp/wfa-r77-dl", {
    timeoutMs: 5000,
    pollIntervalMs: 250,
    sleep: async () => { fakeNow += 250; },
    now: () => fakeNow,
    readdir: async () => ["a.csv"],
    stat: async () => ({ isFile: () => true, size: 10, mtimeMs: 5 }),
    isCanceled: () => { cancelCalls += 1; return cancelCalls >= 2; },
  });
  assert.equal(found.fileName, "a.csv");
  assert.equal(found.sizeBytes, 10);
});

async function withTempDir(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-r77-downloads-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("R77/item 2 downloadAllFromProvider: partial cancel throws DOWNLOAD_CANCELED with the landed records", async () => {
  await withTempDir(async (dir) => {
    const downloadDir = path.join(dir, "dl");
    const cdp = makeEventCdp({ clickedValue: { clicked: true, clickedCount: 2, matchedCount: 2 } });
    let fakeNow = 1000;
    let sleeps = 0;
    const sleep = async () => {
      sleeps += 1;
      fakeNow += 250;
      if (sleeps === 1) {
        await writeFile(path.join(downloadDir, "a.csv"), Buffer.from("first file", "utf8"));
        cdp.emit({ method: "Browser.downloadWillBegin", params: { guid: "g1" } });
      }
      if (sleeps === 2) {
        cdp.emit({ method: "Browser.downloadProgress", params: { guid: "g1", state: "canceled" } });
      }
    };
    await assert.rejects(
      () => downloadAllFromProvider(cdp, "sess-1", geminiAdapter, {
        downloadDir, timeoutMs: 5000, pollIntervalMs: 50, sleep, now: () => fakeNow,
      }),
      (err) => {
        assert.equal(err?.code, "DOWNLOAD_CANCELED");
        assert.equal(err?.details?.expectedCount, 2);
        assert.equal(err?.details?.capturedCount, 1);
        assert.deepEqual(err.details.records.map((r) => r.fileName), ["a.csv"]);
        return true;
      },
    );
    assert.equal(cdp.listeners.size, 0, "the watcher is disposed after the capture");
  });
});

test("R77/item 2 downloadFromProvider: cancel with nothing landed throws DOWNLOAD_CANCELED", async () => {
  await withTempDir(async (dir) => {
    const downloadDir = path.join(dir, "dl");
    const cdp = makeEventCdp({ clickedValue: { clicked: true, clickedCount: 1, matchedCount: 1 } });
    let fakeNow = 1000;
    let sleeps = 0;
    const sleep = async () => {
      sleeps += 1;
      fakeNow += 250;
      if (sleeps === 1) {
        cdp.emit({ method: "Browser.downloadWillBegin", params: { guid: "g9" } });
        cdp.emit({ method: "Browser.downloadProgress", params: { guid: "g9", state: "canceled" } });
      }
    };
    await assert.rejects(
      () => downloadFromProvider(cdp, "sess-1", chatgptAdapter, {
        downloadDir, timeoutMs: 5000, pollIntervalMs: 50, sleep, now: () => fakeNow,
      }),
      (err) => err?.code === "DOWNLOAD_CANCELED",
    );
    assert.ok(fakeNow - 1000 < 5000, "must fail fast instead of burning the timeout");
    assert.equal(cdp.listeners.size, 0, "the watcher is disposed after the capture");
  });
});

// ---------------------------------------------------------------------------
// Item 2 (cdp.js) — the event stream carries browser-level events.
// ---------------------------------------------------------------------------

class MockWebSocket extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
    this.readyState = 1; // OPEN
    this.sentMessages = [];
  }

  send(data) {
    this.sentMessages.push(data);
  }

  close() {
    this.readyState = 3; // CLOSED
    this.emit("close");
  }

  simulateMessage(msgObj) {
    this.emit("message", { data: JSON.stringify(msgObj) });
  }
}

test("R77/item 2 connectCdp: onEvent receives method-only messages; id messages still resolve sends only", async () => {
  let createdWs = null;
  const mockFactory = class extends MockWebSocket {
    constructor(url) {
      super(url);
      createdWs = this;
    }
  };
  const client = await connectCdp("ws://127.0.0.1:9222/devtools/browser/test", {
    wsClass: mockFactory,
    sendTimeoutMs: 1000,
  });
  const seen = [];
  const throwing = () => { throw new Error("listener boom"); };
  client.onEvent(throwing);
  const off = client.onEvent((msg) => seen.push(msg));
  createdWs.simulateMessage({ method: "Browser.downloadProgress", params: { guid: "g1", state: "canceled" } });
  assert.equal(seen.length, 1, "a throwing listener must not break routing for the others");
  assert.equal(seen[0].method, "Browser.downloadProgress");
  assert.equal(seen[0].params.guid, "g1");
  // An id-bearing message is a command reply, not an event.
  const cmd = client.send("Page.enable", {}, undefined, { timeoutMs: 500 });
  createdWs.simulateMessage({ id: 1, result: { ok: true } });
  assert.deepEqual(await cmd, { ok: true });
  assert.equal(seen.length, 1);
  off();
  client.offEvent(throwing);
  createdWs.simulateMessage({ method: "Browser.downloadWillBegin", params: { guid: "g2" } });
  assert.equal(seen.length, 1, "offEvent/unsubscribe must stop delivery");
  client.close();
});

// ---------------------------------------------------------------------------
// Item 3 — human CLI output prints downloads[].
// ---------------------------------------------------------------------------

function createMockStream() {
  let content = "";
  return {
    write: (chunk) => { content += chunk; return true; },
    get output() { return content; },
  };
}

function mockBrokerDeps(turnResult) {
  const record = { instanceId: "mock-inst", pid: 5000, port: 9444, host: "127.0.0.1", token: "tok" };
  return {
    ensureBroker: async () => record,
    createTurn: async () => ({ status: 202, json: { id: "mock-turn-1" } }),
    waitForTurn: async () => turnResult,
  };
}

const R77_DOWNLOADS = [
  { fileName: "a.csv", path: "/tmp/dl/a.csv", sizeBytes: 3, sha256: "a".repeat(64), provider: "chatgpt", downloadedAt: "2026-11-30T00:00:00.000Z" },
  { fileName: "b.csv", path: "/tmp/dl/b.csv", sizeBytes: 4, sha256: "b".repeat(64), provider: "chatgpt", downloadedAt: "2026-11-30T00:00:00.000Z" },
];

function completedTurn(downloads) {
  return {
    id: "mock-turn-1",
    state: "completed",
    provider: "chatgpt",
    text: "answer with files",
    reason: "completed",
    ...(downloads ? { downloads } : {}),
    sendCommittedAt: Date.now(),
    startedAt: new Date(Date.now() - 2500).toISOString(),
    finishedAt: new Date().toISOString(),
  };
}

test.beforeEach(() => resetStaggerQueues());

test("R77/item 3 CLI: cdp ask human output prints downloads[] (plain branch)", async (t) => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "wfa-r77-downloads-cli-"));
  t.after(async () => { await rm(tmpHome, { recursive: true, force: true }); });
  const stdout = createMockStream();
  const stderr = createMockStream();
  const res = await runCdpCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "Test prompt", "--no-stage"],
    { stdout, stderr, home: tmpHome, ...mockBrokerDeps(completedTurn(R77_DOWNLOADS)) },
  );
  assert.equal(res.code, 0);
  assert.match(stdout.output, /\[cdp\] downloads:/);
  assert.match(stdout.output, /- a\.csv \(3 bytes\) — \/tmp\/dl\/a\.csv/);
  assert.match(stdout.output, /- b\.csv \(4 bytes\) — \/tmp\/dl\/b\.csv/);
});

test("R77/item 3 CLI: cdp ask human output prints nothing when the turn carries no downloads", async (t) => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "wfa-r77-downloads-cli-"));
  t.after(async () => { await rm(tmpHome, { recursive: true, force: true }); });
  const stdout = createMockStream();
  const stderr = createMockStream();
  const res = await runCdpCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "Test prompt", "--no-stage"],
    { stdout, stderr, home: tmpHome, ...mockBrokerDeps(completedTurn(null)) },
  );
  assert.equal(res.code, 0);
  assert.doesNotMatch(stdout.output, /downloads:/);
});

test("R77/item 3 CLI: broker ask --wait human output prints downloads[]", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };
  let pollCount = 0;
  const res = await runBrokerCommand(["ask", "--provider", "chatgpt", "--prompt", "Explain quantum computing", "--wait"], {
    stdout,
    stderr,
    ensureBroker: async () => mockRecord,
    createTurn: async () => ({ status: 202, json: { id: "turn-wait-1", state: "accepted" } }),
    getTurn: async (rec, id) => {
      pollCount += 1;
      if (pollCount === 1) {
        return { status: 200, json: { id, state: "running" } };
      }
      return { status: 200, json: { id, state: "completed", text: "Quantum computing is...", downloads: R77_DOWNLOADS } };
    },
    sleep: async () => {},
  });
  assert.equal(res.code, 0);
  assert.match(stdout.output, /Quantum computing is\.\.\./);
  assert.match(stdout.output, /\[broker\] downloads:/);
  assert.match(stdout.output, /- a\.csv \(3 bytes\) — \/tmp\/dl\/a\.csv/);
  assert.ok(pollCount >= 2);
});

test("R77/item 3 CLI: broker ask --wait prints nothing when the turn carries no downloads", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };
  const res = await runBrokerCommand(["ask", "--provider", "chatgpt", "--prompt", "Hello", "--wait"], {
    stdout,
    stderr,
    ensureBroker: async () => mockRecord,
    createTurn: async () => ({ status: 202, json: { id: "turn-wait-2", state: "accepted" } }),
    getTurn: async (rec, id) => ({ status: 200, json: { id, state: "completed", text: "Hi." } }),
    sleep: async () => {},
  });
  assert.equal(res.code, 0);
  assert.equal(stdout.output, "Hi.\n");
  assert.doesNotMatch(stdout.output, /downloads:/);
});

// ---------------------------------------------------------------------------
// Item 4 — `wfa cdp download`.
// ---------------------------------------------------------------------------

function downloadHarness({ downloadAllStub, waitForEditorStub } = {}) {
  const closedTargets = [];
  let cdpClosed = false;
  let openedUrl = null;
  let connectedPort = null;
  const fakeCdp = {
    send: async (method, params) => {
      if (method === "Target.closeTarget") closedTargets.push(params.targetId);
      return {};
    },
    close: () => { cdpClosed = true; },
    onEvent: () => () => {},
  };
  const driver = {
    openTab: async (cdpArg, urlArg) => { openedUrl = urlArg; return { targetId: "t-1", sessionId: "s-1" }; },
    waitForEditor: waitForEditorStub || (async () => ({})),
  };
  const deps = {
    recoverBrowser: async () => ({ action: "OK", chrome: { port: 9222 } }),
    connectCdp: async (port) => { connectedPort = port; return fakeCdp; },
    driver,
    downloadAllFromProvider: downloadAllStub || (async () => R77_DOWNLOADS),
  };
  return {
    deps,
    closedTargets,
    get cdpClosed() { return cdpClosed; },
    get openedUrl() { return openedUrl; },
    get connectedPort() { return connectedPort; },
  };
}

test("R77/item 4 runCdpDownload: opens the existing conversation, captures, closes the tab", async () => {
  const h = downloadHarness();
  const result = await runCdpDownload({
    url: "https://chatgpt.com/c/abc",
    home: "/tmp/wfa-r77-home",
    deps: h.deps,
  });
  assert.equal(result.status, "completed");
  assert.equal(result.provider, "chatgpt");
  assert.equal(result.conversationUrl, "https://chatgpt.com/c/abc");
  assert.deepEqual(result.downloads, R77_DOWNLOADS);
  assert.equal(result.downloadError, null);
  assert.equal(h.connectedPort, 9222);
  assert.equal(h.openedUrl, "https://chatgpt.com/c/abc");
  assert.deepEqual(h.closedTargets, ["t-1"]);
  assert.equal(h.cdpClosed, true);
});

test("R77/item 4 runCdpDownload: logged-out page returns needs_human/login_required, tab still closed", async () => {
  const h = downloadHarness({
    waitForEditorStub: async () => { throw new WfaError("LOGIN_REQUIRED", "login required"); },
  });
  const result = await runCdpDownload({
    url: "https://chatgpt.com/c/abc",
    home: "/tmp/wfa-r77-home",
    deps: h.deps,
  });
  assert.equal(result.status, "needs_human");
  assert.equal(result.reason, "login_required");
  assert.deepEqual(result.downloads, []);
  assert.deepEqual(h.closedTargets, ["t-1"]);
  assert.equal(h.cdpClosed, true);
});

test("R77/item 4 runCdpDownload: zero landed files is failed with the capture code as reason", async () => {
  const h = downloadHarness({
    downloadAllStub: async () => { throw new WfaError("DOWNLOAD_TIMEOUT", "No download appeared"); },
  });
  const result = await runCdpDownload({
    url: "https://chatgpt.com/c/abc",
    home: "/tmp/wfa-r77-home",
    deps: h.deps,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "download_timeout");
  assert.equal(result.downloadError.code, "DOWNLOAD_TIMEOUT");
  assert.deepEqual(result.downloads, []);
});

test("R77/item 4 runCdpDownload: partial capture is completed with the landed records + downloadError", async () => {
  const partial = [R77_DOWNLOADS[0]];
  const err = new WfaError("DOWNLOAD_CANCELED", "Download canceled by the browser");
  err.details = { records: partial, expectedCount: 2, capturedCount: 1 };
  const h = downloadHarness({ downloadAllStub: async () => { throw err; } });
  const result = await runCdpDownload({
    url: "https://chatgpt.com/c/abc",
    home: "/tmp/wfa-r77-home",
    deps: h.deps,
  });
  assert.equal(result.status, "completed");
  assert.deepEqual(result.downloads, partial);
  assert.equal(result.downloadError.code, "DOWNLOAD_CANCELED");
});

test("R77/item 4 runCdpDownload: provider mismatch with the URL host is INVALID_ARGUMENT", async () => {
  const h = downloadHarness();
  await assert.rejects(
    () => runCdpDownload({ url: "https://chatgpt.com/c/abc", provider: "claude", home: "/tmp/wfa-r77-home", deps: h.deps }),
    (err) => err?.code === "INVALID_ARGUMENT",
  );
  await assert.rejects(
    () => runCdpDownload({ url: "https://example.com/c/abc", home: "/tmp/wfa-r77-home", deps: h.deps }),
    (err) => err?.code === "INVALID_ARGUMENT",
  );
  await assert.rejects(
    () => runCdpDownload({ home: "/tmp/wfa-r77-home", deps: h.deps }),
    (err) => err?.code === "INVALID_ARGUMENT",
  );
});

test("R77/item 4 runCdpDownload: recovery-required returns needs_human; missing port returns failed", async () => {
  const h = downloadHarness();
  h.deps.recoverBrowser = async () => ({ action: "RECOVERY_REQUIRED", reason: "chrome_restart_needed", evidence: null });
  const needsHuman = await runCdpDownload({ url: "https://chatgpt.com/c/abc", home: "/tmp/wfa-r77-home", deps: h.deps });
  assert.equal(needsHuman.status, "needs_human");
  assert.equal(needsHuman.reason, "chrome_restart_needed");

  const h2 = downloadHarness();
  h2.deps.recoverBrowser = async () => ({ action: "OK", chrome: null, reason: "chrome_port_missing" });
  const failed = await runCdpDownload({ url: "https://chatgpt.com/c/abc", home: "/tmp/wfa-r77-home", deps: h2.deps });
  assert.equal(failed.status, "failed");
  assert.equal(failed.reason, "chrome_port_missing");
});

test("R77/item 4 CLI: cdp download prints the captured files, human and --json", async (t) => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "wfa-r77-download-cli-"));
  t.after(async () => { await rm(tmpHome, { recursive: true, force: true }); });
  const stdout = createMockStream();
  const stderr = createMockStream();
  let capturedArgs = null;
  const runCdpDownloadStub = async (args) => {
    capturedArgs = args;
    return { status: "completed", provider: "chatgpt", conversationUrl: args.url, downloads: R77_DOWNLOADS, downloadError: null, elapsedMs: 5 };
  };
  const res = await runCdpCommand(
    ["download", "--url", "https://chatgpt.com/c/abc"],
    { stdout, stderr, home: tmpHome, runCdpDownload: runCdpDownloadStub },
  );
  assert.equal(res.code, 0);
  assert.equal(capturedArgs.url, "https://chatgpt.com/c/abc");
  assert.equal(capturedArgs.provider, undefined, "the provider is inferred from the URL host when omitted");
  assert.equal(capturedArgs.downloadDir, undefined, "no --download-dir means the engine default applies");
  assert.match(stdout.output, /\[download\] status=completed provider=chatgpt/);
  assert.match(stdout.output, /\[download\] downloads:/);
  assert.match(stdout.output, /- a\.csv \(3 bytes\) — \/tmp\/dl\/a\.csv/);

  const stdoutJson = createMockStream();
  const resJson = await runCdpCommand(
    ["download", "--url", "https://chatgpt.com/c/abc", "--json"],
    { stdout: stdoutJson, stderr, home: tmpHome, runCdpDownload: runCdpDownloadStub },
  );
  assert.equal(resJson.code, 0);
  assert.deepEqual(JSON.parse(stdoutJson.output).downloads, R77_DOWNLOADS);
});

test("R77/item 4 CLI: cdp download without --url is INVALID_ARGUMENT; help lists the subcommand", async (t) => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "wfa-r77-download-cli-"));
  t.after(async () => { await rm(tmpHome, { recursive: true, force: true }); });
  const stdout = createMockStream();
  const stderr = createMockStream();
  const res = await runCdpCommand(["download"], { stdout, stderr, home: tmpHome });
  assert.equal(res.code, 1);
  assert.match(stderr.output, /INVALID_ARGUMENT/);
  assert.match(stderr.output, /--url/);

  const helpOut = createMockStream();
  const helpRes = await runCdpCommand(["--help"], { stdout: helpOut, stderr });
  assert.equal(helpRes.code, 0);
  assert.match(helpOut.output, /wfa cdp download --url <conversation-url>/);
});
