import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import * as claudeAdapter from "../src/browser/adapters/claude.js";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import { downloadAllFromProvider } from "../src/browser/downloads.js";
import { runCdpTurn } from "../src/engines/cdp-engine.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { resetStaggerQueues } from "../src/browser/stagger.js";
import { WfaError } from "../src/errors.js";

// ---------------------------------------------------------------------------
// R45/item 3 (F4) — one answer can produce several downloadable files.
// Before: the engine called downloadFromProvider once (one record) and
// each adapter's buildDownloadClickJs clicked only the first match
// (named[0] || controls[0]); the CLI reassembly dropped `downloads`
// from the handleAsk JSON entirely. After: the click hook clicks every
// match, downloadAllFromProvider waits for one landed file per click,
// the engine returns all records, and the CLI prints them.
// No live browser: adapter JS runs against document stubs, the
// multi-file capture against a real temp dir + stub CDP.
// ---------------------------------------------------------------------------

function makeElement({ text = "", ariaLabel = null, title = null, download = null, hidden = false } = {}) {
  const el = {
    innerText: text,
    textContent: text,
    clicked: false,
    tagName: "BUTTON",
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
    click() { el.clicked = true; },
  };
  return el;
}

function runPageJs(js, documentStub, locationStub = { hostname: "chatgpt.com", pathname: "/c/abc" }) {
  return new Function("document", "location", `"use strict"; return (${js});`)(documentStub, locationStub);
}

async function withTempDir(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-r45-downloads-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const ADAPTERS = [
  ["chatgpt", chatgptAdapter],
  ["claude", claudeAdapter],
  ["gemini", geminiAdapter],
];

for (const [name, adapter] of ADAPTERS) {
  test(`R45/item 3 ${name} download click JS: unnamed clicks EVERY visible control`, () => {
    const a = makeElement({ text: "Download a.csv", ariaLabel: "Download a.csv" });
    const b = makeElement({ text: "Download b.csv", ariaLabel: "Download b.csv" });
    const hidden = makeElement({ text: "Download c.csv", ariaLabel: "Download c.csv", hidden: true });
    const doc = {
      querySelectorAll: (selector) => (/download/i.test(selector) ? [a, b, hidden] : []),
      querySelector: () => null,
    };
    const res = runPageJs(adapter.buildDownloadClickJs(null), doc);
    assert.equal(res.clicked, true);
    assert.equal(res.clickedCount, 2);
    assert.equal(res.matchedCount, 2);
    assert.equal(a.clicked, true);
    assert.equal(b.clicked, true);
    assert.equal(hidden.clicked, false);
  });

  test(`R45/item 3 ${name} download click JS: named clicks every matching control, no other`, () => {
    const first = makeElement({ text: "Download report.zip", ariaLabel: "Download report.zip" });
    const second = makeElement({ text: "report.zip", ariaLabel: "Download file" });
    const other = makeElement({ text: "Download other.zip", ariaLabel: "Download other.zip" });
    const doc = {
      querySelectorAll: (selector) => (/download/i.test(selector) ? [other, first, second] : []),
      querySelector: () => null,
    };
    const res = runPageJs(adapter.buildDownloadClickJs("report.zip"), doc);
    assert.equal(res.clicked, true);
    assert.equal(res.clickedCount, 2);
    assert.equal(first.clicked, true);
    assert.equal(second.clicked, true);
    assert.equal(other.clicked, false);
  });

  test(`R45/item 3 ${name} download click JS: miss still fails closed, nothing clicked`, () => {
    const other = makeElement({ text: "Download other.zip", ariaLabel: "Download other.zip" });
    const doc = {
      querySelectorAll: (selector) => (/download/i.test(selector) ? [other] : []),
      querySelector: () => null,
    };
    const res = runPageJs(adapter.buildDownloadClickJs("missing.zip"), doc);
    assert.equal(res.clicked, false);
    assert.equal(res.reason, "download_control_not_found");
    assert.equal(other.clicked, false);
  });
}

function makeMockCdp({ clickedValue }) {
  return {
    send: async (method) => {
      if (method === "Page.setDownloadBehavior") return {};
      if (method === "Runtime.evaluate") return { result: { value: clickedValue } };
      return {};
    },
  };
}

test("R45/item 3 downloadAllFromProvider: two clicked controls -> two verified records", async () => {
  await withTempDir(async (dir) => {
    const downloadDir = path.join(dir, "dl");
    const contentA = Buffer.from("first file", "utf8");
    const contentB = Buffer.from("second file!", "utf8");
    let fakeNow = 1000;
    let sleeps = 0;
    const sleep = async () => {
      sleeps += 1;
      fakeNow += 250;
      if (sleeps === 1) await writeFile(path.join(downloadDir, "a.csv"), contentA);
      if (sleeps === 3) await writeFile(path.join(downloadDir, "b.csv"), contentB);
    };
    const records = await downloadAllFromProvider(
      makeMockCdp({ clickedValue: { clicked: true, clickedCount: 2, matchedCount: 2 } }),
      "sess-1",
      geminiAdapter,
      { downloadDir, timeoutMs: 5000, pollIntervalMs: 50, sleep, now: () => fakeNow },
    );
    assert.equal(records.length, 2);
    assert.equal(records[0].fileName, "a.csv");
    assert.equal(records[0].sizeBytes, contentA.length);
    assert.equal(records[0].sha256, createHash("sha256").update(contentA).digest("hex"));
    assert.equal(records[1].fileName, "b.csv");
    assert.equal(records[1].sizeBytes, contentB.length);
    assert.equal(records[1].sha256, createHash("sha256").update(contentB).digest("hex"));
    assert.equal(records[0].provider, "gemini");
    assert.equal(typeof records[0].downloadedAt, "string");
  });
});

test("R45/item 3 downloadAllFromProvider: partial capture throws DOWNLOAD_TIMEOUT but carries the landed records", async () => {
  await withTempDir(async (dir) => {
    const downloadDir = path.join(dir, "dl");
    let fakeNow = 1000;
    let sleeps = 0;
    const sleep = async () => {
      sleeps += 1;
      fakeNow += 250;
      if (sleeps === 1) await writeFile(path.join(downloadDir, "a.csv"), Buffer.from("only one", "utf8"));
      if (sleeps === 3) await writeFile(path.join(downloadDir, "b.csv"), Buffer.from("only two", "utf8"));
    };
    await assert.rejects(
      () => downloadAllFromProvider(
        makeMockCdp({ clickedValue: { clicked: true, clickedCount: 3, matchedCount: 3 } }),
        "sess-1",
        geminiAdapter,
        { downloadDir, timeoutMs: 5000, pollIntervalMs: 50, sleep, now: () => fakeNow },
      ),
      (err) => {
        assert.equal(err?.code, "DOWNLOAD_TIMEOUT");
        assert.equal(err?.details?.expectedCount, 3);
        assert.equal(err?.details?.capturedCount, 2);
        assert.equal(err?.details?.records?.length, 2);
        assert.deepEqual(err.details.records.map((r) => r.fileName), ["a.csv", "b.csv"]);
        return true;
      },
    );
  });
});

test("R45/item 3 downloadAllFromProvider: no control clicked -> DOWNLOAD_CONTROL_NOT_FOUND, nothing captured", async () => {
  await withTempDir(async (dir) => {
    await assert.rejects(
      () => downloadAllFromProvider(
        makeMockCdp({ clickedValue: { clicked: false, reason: "download_control_not_found", matchedCount: 0 } }),
        "sess-1",
        chatgptAdapter,
        { downloadDir: path.join(dir, "dl"), timeoutMs: 500 },
      ),
      (err) => err?.code === "DOWNLOAD_CONTROL_NOT_FOUND",
    );
  });
});

test("R45/item 3 downloadAllFromProvider: adapter without clickedCount falls back to a single file", async () => {
  await withTempDir(async (dir) => {
    const downloadDir = path.join(dir, "dl");
    const content = Buffer.from("legacy single", "utf8");
    let fakeNow = 1000;
    let sleeps = 0;
    const sleep = async () => {
      sleeps += 1;
      fakeNow += 250;
      if (sleeps === 1) await writeFile(path.join(downloadDir, "only.csv"), content);
    };
    const records = await downloadAllFromProvider(
      makeMockCdp({ clickedValue: { clicked: true, matchedCount: 1 } }),
      "sess-1",
      claudeAdapter,
      { downloadDir, timeoutMs: 5000, pollIntervalMs: 50, sleep, now: () => fakeNow },
    );
    assert.equal(records.length, 1);
    assert.equal(records[0].fileName, "only.csv");
    assert.equal(records[0].provider, "claude");
  });
});

// ---------------------------------------------------------------------------
// Engine: a completed turn returns every captured record on `downloads`;
// a partial capture keeps the landed records and flags the shortfall.
// ---------------------------------------------------------------------------

test.beforeEach(() => resetStaggerQueues());

function engineHarness({ downloadAllStub } = {}) {
  let now = 10000;
  const deps = {
    adapters: { chatgpt: { id: "chatgpt", url: "https://chatgpt.com/" } },
    recoverBrowser: async () => ({ action: "ADOPT", chrome: { port: 9222 } }),
    connectCdp: async () => ({
      url: "https://chatgpt.com/",
      async send(method) {
        if (method === "Runtime.evaluate") return { result: { value: this.url } };
        return {};
      },
      close() {},
    }),
    driver: {
      async openTab(cdp, url) { cdp.url = url; return { targetId: "target", sessionId: "session" }; },
      async waitForEditor() {},
      async readTurnState() { return { userTurns: 1, answerTurns: 1, answerText: "old" }; },
      async typePrompt() { return { typedChars: 1, replacedChars: 0 }; },
      async submitTurn(cdp) { if (cdp.url === "https://chatgpt.com/") cdp.url = "https://chatgpt.com/c/new-123"; },
      async waitForCompletion() { return { status: "completed", text: "ok" }; },
    },
    conversationStore: {
      async loadSession() { return null; },
      async saveSession() {},
    },
    skipTurnLock: true,
      withSendSlot: async (_provider, submit) => submit(),
    enforceCooldown: async () => {},
    recordLastTurn: async () => {},
    pace: async () => {},
    onSendIntent: async () => {},
    staggerNow: () => now,
    staggerSleep: async (ms) => { now += ms; },
    random: () => 0.5,
    ...(downloadAllStub ? { downloadAllFromProvider: downloadAllStub } : {}),
  };
  return {
    run: (overrides = {}) => runCdpTurn({
      provider: "chatgpt", prompt: "hello", minIntervalMs: 0, deps, ...overrides,
    }),
  };
}

test("R45/item 3 engine: completed turn with a download dir returns all captured records", async () => {
  await withTempDir(async (dir) => {
    const records = [
      { fileName: "a.csv", path: path.join(dir, "a.csv"), sizeBytes: 3, sha256: "a".repeat(64), provider: "chatgpt", downloadedAt: "2026-11-30T00:00:00.000Z" },
      { fileName: "b.csv", path: path.join(dir, "b.csv"), sizeBytes: 4, sha256: "b".repeat(64), provider: "chatgpt", downloadedAt: "2026-11-30T00:00:00.000Z" },
    ];
    const { run } = engineHarness({ downloadAllStub: async () => records });
    const result = await run({ downloadDir: path.join(dir, "dl") });
    assert.equal(result.status, "completed");
    assert.deepEqual(result.downloads, records);
  });
});

test("R45/item 3 engine: partial capture keeps landed records and records the shortfall", async () => {
  await withTempDir(async (dir) => {
    const landed = [
      { fileName: "a.csv", path: path.join(dir, "a.csv"), sizeBytes: 3, sha256: "a".repeat(64), provider: "chatgpt", downloadedAt: "2026-11-30T00:00:00.000Z" },
    ];
    const partialErr = new WfaError("DOWNLOAD_TIMEOUT", "Only 1 of 2 downloads landed");
    partialErr.details = { records: landed, expectedCount: 2, capturedCount: 1 };
    const { run } = engineHarness({ downloadAllStub: async () => { throw partialErr; } });
    const result = await run({ downloadDir: path.join(dir, "dl") });
    assert.equal(result.status, "completed");
    assert.deepEqual(result.downloads, landed);
    assert.equal(result.evidence.downloadError.code, "DOWNLOAD_TIMEOUT");
  });
});

// ---------------------------------------------------------------------------
// CLI: handleAsk --json prints the turn record's downloads[].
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

test("R45/item 3 CLI: ask --json prints downloads[] from the turn record", async (t) => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "wfa-r45-downloads-cli-"));
  t.after(async () => { await rm(tmpHome, { recursive: true, force: true }); });
  const stdout = createMockStream();
  const stderr = createMockStream();
  const downloads = [
    { fileName: "a.csv", path: "/tmp/dl/a.csv", sizeBytes: 3, sha256: "a".repeat(64), provider: "chatgpt", downloadedAt: "2026-11-30T00:00:00.000Z" },
    { fileName: "b.csv", path: "/tmp/dl/b.csv", sizeBytes: 4, sha256: "b".repeat(64), provider: "chatgpt", downloadedAt: "2026-11-30T00:00:00.000Z" },
  ];
  const res = await runCdpCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "Test prompt", "--json", "--no-stage"],
    {
      stdout, stderr, home: tmpHome,
      ...mockBrokerDeps({
        id: "mock-turn-1",
        state: "completed",
        provider: "chatgpt",
        text: "answer with files",
        reason: "completed",
        downloads,
        sendCommittedAt: Date.now(),
        startedAt: new Date(Date.now() - 2500).toISOString(),
        finishedAt: new Date().toISOString(),
      }),
    },
  );
  assert.equal(res.code, 0);
  assert.deepEqual(JSON.parse(stdout.output).downloads, downloads);
});

test("R45/item 3 CLI: ask --json omits downloads when the turn carries none", async (t) => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "wfa-r45-downloads-cli-"));
  t.after(async () => { await rm(tmpHome, { recursive: true, force: true }); });
  const stdout = createMockStream();
  const stderr = createMockStream();
  const res = await runCdpCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "Test prompt", "--json", "--no-stage"],
    {
      stdout, stderr, home: tmpHome,
      ...mockBrokerDeps({
        id: "mock-turn-1",
        state: "completed",
        provider: "chatgpt",
        text: "plain answer",
        reason: "completed",
        sendCommittedAt: Date.now(),
        startedAt: new Date(Date.now() - 2500).toISOString(),
        finishedAt: new Date().toISOString(),
      }),
    },
  );
  assert.equal(res.code, 0);
  assert.equal("downloads" in JSON.parse(stdout.output), false);
});
