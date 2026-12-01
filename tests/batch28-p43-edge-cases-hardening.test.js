import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import { attachFiles, executeDeleteConversation } from "../src/browser/driver.js";
import { getRiskHaltPath, readRiskHalt } from "../src/browser/risk-halt.js";
import { writeGeminiQuarantine } from "../src/broker/gemini-quarantine-store.js";
import { runBrokerCommand } from "../src/broker/cli.js";
import { runCdpTurn } from "../src/engines/cdp-engine.js";
import { readConversation } from "../src/engines/cdp-read.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";

function createMockStream() {
  let buf = "";
  return { write(s) { buf += String(s); }, get output() { return buf; } };
}

test("P43-1: both cdp ask --file and broker ask --file forward image extensions (no silent drop)", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-p43-img-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pngPath = path.join(dir, "sample.png");
  const txtPath = path.join(dir, "notes.txt");
  await writeFile(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(txtPath, "hello", "utf8");

  let cdpBody = null;
  const cdpRes = await runCdpCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "check", "--file", pngPath, "--file", txtPath, "--json"],
    {
      home: dir,
      stdout: createMockStream(),
      stderr: createMockStream(),
      ensureBroker: async () => ({ host: "127.0.0.1", port: 9999, token: "t" }),
      createTurn: async (_rec, body) => {
        cdpBody = body;
        return { status: 202, json: { id: "t-cdp-1", state: "running" } };
      },
      waitForTurn: async () => ({ id: "t-cdp-1", provider: "chatgpt", state: "completed", text: "ok" }),
    },
  );
  assert.equal(cdpRes.code, 0);
  assert.deepEqual(cdpBody.files?.sort(), [txtPath, pngPath].sort());

  let brokerBody = null;
  const brokerRes = await runBrokerCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "check", "--file", pngPath, "--json"],
    {
      home: dir,
      cwd: dir,
      stdout: createMockStream(),
      stderr: createMockStream(),
      ensureBroker: async () => ({ host: "127.0.0.1", port: 9999, token: "t" }),
      createTurn: async (_rec, body) => {
        brokerBody = body;
        return { status: 202, json: { id: "t-brk-1", state: "running" } };
      },
      waitForTurn: async () => ({ id: "t-brk-1", provider: "chatgpt", state: "completed", text: "ok" }),
    },
  );
  assert.equal(brokerRes.code, 0);
  assert.deepEqual(brokerBody.files, [pngPath]);
});

test("P43-2: ChatGPT mixed TXT+PNG upload splits image via Page.fileChooserOpened and doc via DOM input", async () => {
  const ws = new EventEmitter();
  const setFilesCalls = [];
  const cdp = {
    ws,
    send: async (method, params) => {
      if (method === "DOM.setFileInputFiles") {
        setFilesCalls.push(params);
        return {};
      }
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 42 };
      if (method === "DOM.describeNode") return { node: { backendNodeId: 420 } };
      if (method === "Runtime.evaluate") {
        const expr = String(params?.expression || "");
        if (expr.includes("chipCount") || expr.includes("expected")) {
          return { result: { value: { present: true, chipCount: 2, chipTexts: ["a.png", "b.txt"], matched: ["a.png", "b.txt"], sendReady: true } } };
        }
        if (expr.includes("querySelectorAll") && !expr.includes("添加照片")) {
          return { result: { value: { count: 1, x: 100, y: 600 } } };
        }
        return { result: { value: { matchCount: 0, match: null, success: true } } };
      }
      if (method === "Input.dispatchMouseEvent" && params?.type === "mouseReleased") {
        setImmediate(() => {
          ws.emit("message", JSON.stringify({
            sessionId: "s-mix",
            method: "Page.fileChooserOpened",
            params: { frameId: "f-1", mode: "selectSingle", backendNodeId: 9001 },
          }));
        });
      }
      return {};
    },
  };

  const res = await attachFiles(cdp, "s-mix", chatgptAdapter, ["/tmp/a.png", "/tmp/b.txt"], {
    sleep: async () => {},
  });
  assert.equal(res.uploadEvidence?.backendNodeId, 9001);
  assert.equal(setFilesCalls.length, 2);
  assert.deepEqual(setFilesCalls[0], { files: ["/tmp/a.png"], backendNodeId: 9001 });
  assert.deepEqual(setFilesCalls[1].files, ["/tmp/b.txt"]);
});

test("P43-3: corrupt risk-control-halt.json fails closed in readRiskHalt and readConversation", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p43-corrupt-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(getRiskHaltPath(home), "{not-valid-json", "utf8");

  await assert.rejects(() => readRiskHalt(home), { code: "RISK_HALT_STATE_INVALID" });

  let recoverCalled = 0;
  await assert.rejects(
    () => readConversation({
      home,
      provider: "chatgpt",
      url: "https://chatgpt.com/c/abc",
      deps: {
        recoverBrowser: async () => { recoverCalled += 1; return {}; },
      },
    }),
    { code: "RISK_CONTROL_HALTED" },
  );
  assert.equal(recoverCalled, 0);
});

test("P43-4: post-submit HTTP 429 aborts waitForCompletion immediately and preserves sendCommittedAt", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p43-post429-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const ws = new EventEmitter();

  const res = await runCdpTurn({
    provider: "chatgpt",
    prompt: "hello",
    home,
    mode: "background",
    deps: {
      recoverBrowser: async () => ({ action: "ADOPT", chrome: { pid: 100, port: 9222 } }),
      connectCdp: async () => ({
        ws,
        send: async () => ({ result: { value: "https://chatgpt.com/c/123" } }),
        close() {},
      }),
      driver: {
        openTab: async () => ({ targetId: "t-1", sessionId: "s-post429" }),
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
          pageError: null,
        }),
        typePrompt: async () => ({ typedChars: 5 }),
        submitTurn: async () => ({ submitted: true }),
        waitForCompletion: async (_cdp, _sid, _ad, { signal }) => {
          setImmediate(() => {
            ws.emit("message", JSON.stringify({
              sessionId: "s-post429",
              method: "Network.responseReceived",
              params: { requestId: "r-post", type: "Fetch", response: { url: "https://chatgpt.com/backend-api/f/conversation", status: 429 } },
            }));
          });
          return await new Promise((_, reject) => {
            signal.addEventListener("abort", () => {
              const err = new Error("aborted");
              err.code = "CANCELLED";
              reject(err);
            }, { once: true });
          });
        },
      },
    },
  });

  assert.equal(res.status, "needs_human");
  assert.equal(res.reason, "provider_rate_limited");
  assert.equal(res.evidence?.networkRestriction?.signal, "network_http_429");
  assert.equal(res.evidence?.riskControlDetected, true);
  assert.ok(typeof res.sendCommittedAt === "number" && res.sendCommittedAt > 0);
});

test("P43-5: readConversation and cleanup respect independent Gemini quarantine", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p43-gq-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeGeminiQuarantine(home, { triggerTurnId: "t-1", reason: "account_restricted" });

  let recoverCalled = 0;
  await assert.rejects(
    () => readConversation({
      home,
      provider: "gemini",
      url: "https://gemini.google.com/app/abc",
      deps: { recoverBrowser: async () => { recoverCalled += 1; return {}; } },
    }),
    { code: "GEMINI_QUARANTINED" },
  );
  assert.equal(recoverCalled, 0);

  const singleOut = createMockStream();
  const singleRes = await runCdpCommand(
    ["cleanup", "--url", "https://gemini.google.com/app/abc", "--provider", "gemini", "--json"],
    {
      home,
      stdout: singleOut,
      stderr: createMockStream(),
      recoverBrowser: async () => { recoverCalled += 1; return {}; },
    },
  );
  assert.equal(singleRes.code, 1);
  assert.equal(recoverCalled, 0);
  assert.equal(JSON.parse(singleOut.output).abortedReason, "gemini_quarantined");

  // Bulk cleanup skips Gemini candidates without opening Chrome if only Gemini is queued
  const bulkOut = createMockStream();
  const bulkRes = await runCdpCommand(["cleanup", "--all", "--json"], {
    home,
    stdout: bulkOut,
    stderr: createMockStream(),
    resultStore: {
      readResults: async () => [
        { turnId: "tg1", provider: "gemini", conversationUrl: "https://gemini.google.com/app/abc", createdByWfa: true, state: "completed" },
      ],
    },
    recoverBrowser: async () => { recoverCalled += 1; return {}; },
  });
  assert.equal(bulkRes.code, 0);
  assert.equal(recoverCalled, 0);
  const bulkJson = JSON.parse(bulkOut.output);
  assert.equal(bulkJson.skipped.some((s) => s.reason === "gemini_quarantined"), true);
});

test("P43-6: ChatGPT delete script opens collapsed sidebar and dispatches hover events before locating menu button", async () => {
  let sidebarOpen = false;
  let hovered = false;
  let deleted = false;
  let menuOpen = false;
  let confirmOpen = false;

  const openSidebarBtn = {
    isConnected: true,
    getBoundingClientRect: () => ({ width: 32, height: 32 }),
    click: () => { sidebarOpen = true; },
  };
  const menuBtn = {
    isConnected: true,
    getBoundingClientRect: () => (hovered ? { width: 24, height: 24 } : { width: 0, height: 0 }),
    click: () => { menuOpen = true; },
  };
  const deleteItem = {
    isConnected: true,
    innerText: "Delete",
    getBoundingClientRect: () => ({ width: 80, height: 28 }),
    click: () => { confirmOpen = true; },
  };
  const confirmBtn = {
    isConnected: true,
    innerText: "Delete",
    getBoundingClientRect: () => ({ width: 80, height: 32 }),
    click: () => { deleted = true; },
  };
  const rowEl = {
    tagName: "LI",
    isConnected: true,
    parentElement: { tagName: "NAV" },
    dispatchEvent: (ev) => { if (ev.type === "pointerover" || ev.type === "mouseenter") hovered = true; },
    querySelectorAll: (sel) => (String(sel).includes("Chat actions") ? [menuBtn] : []),
  };
  const linkEl = {
    isConnected: true,
    parentElement: rowEl,
    getAttribute: (k) => (k === "href" ? "/c/thread-999" : (k === "aria-current" ? "page" : null)),
    getBoundingClientRect: () => (sidebarOpen && !deleted ? { width: 180, height: 32 } : { width: 0, height: 0 }),
    dispatchEvent: (ev) => { if (ev.type === "pointerover" || ev.type === "mouseenter") hovered = true; },
    scrollIntoView: () => {},
  };
  const menuContainer = {
    isConnected: true,
    getBoundingClientRect: () => ({ width: 140, height: 120 }),
    querySelectorAll: () => [deleteItem],
  };
  const dialogEl = {
    isConnected: true,
    innerText: "Delete chat?",
    getAttribute: (k) => (k === "aria-modal" ? "true" : null),
    getBoundingClientRect: () => ({ width: 400, height: 220 }),
    querySelectorAll: () => [confirmBtn],
  };

  const sandbox = {
    URL,
    Event: class { constructor(type) { this.type = type; } },
    setTimeout,
    Date,
    location: { get pathname() { return deleted ? "/" : "/c/thread-999"; } },
    window: { getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1", overflowY: "auto" }) },
    document: {
      title: "Thread 999",
      body: { innerText: "" },
      querySelector: (sel) => (String(sel).includes("open-sidebar-button") && !sidebarOpen ? openSidebarBtn : null),
      querySelectorAll: (sel) => {
        const s = String(sel);
        if (s.includes('a[href^="/c/"]') || s.includes('aria-current="page"')) return sidebarOpen && !deleted ? [linkEl] : [];
        if (s.includes('[role="menu"]')) return menuOpen ? [menuContainer] : [];
        if (s.includes('[role="dialog"]')) return confirmOpen ? [dialogEl] : [];
        return [];
      },
    },
  };

  const script = chatgptAdapter.buildDeleteConversationJs("https://chatgpt.com/c/thread-999", {
    initialWaitMs: 500,
    pollIntervalMs: 10,
    menuWaitMs: 500,
    menuRetryMs: 200,
  });
  const result = await vm.runInNewContext(script, sandbox);
  assert.equal(sidebarOpen, true);
  assert.equal(hovered, true);
  assert.equal(result.success, true);
});

test("P44-1: ChatGPT photo chooser activates targetId first and falls back to Page.bringToFront retry when hidden tab ignores first click", async () => {
  const ws = new EventEmitter();
  let broughtToFront = false;
  let activateCalls = 0;
  let menuClicked = false;
  const cdp = {
    ws,
    send: async (method, params) => {
      if (method === "Target.activateTarget") {
        activateCalls += 1;
        return {};
      }
      if (method === "Page.bringToFront") {
        broughtToFront = true;
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expr = String(params?.expression || "");
        if (expr.includes("chipCount") || expr.includes("expected")) {
          return { result: { value: { present: true, chipCount: 1, chipTexts: ["sample.png"], matched: ["sample.png"], sendReady: true } } };
        }
        if (expr.includes("添加照片")) {
          return {
            result: {
              value: broughtToFront
                ? { matchCount: 1, match: { label: "添加照片和文件", x: 878, y: 592 } }
                : { matchCount: 0, match: null },
            },
          };
        }
        return { result: { value: { count: 1, x: 120, y: 640 } } };
      }
      if (method === "Input.dispatchMouseEvent" && params?.type === "mouseReleased") {
        if (broughtToFront && Math.abs(params.x - 878) < 20 && Math.abs(params.y - 592) < 20) {
          menuClicked = true;
          setImmediate(() => {
            ws.emit("message", JSON.stringify({
              sessionId: "s-bg-img",
              method: "Page.fileChooserOpened",
              params: { frameId: "f-1", mode: "selectSingle", backendNodeId: 7788 },
            }));
          });
        }
      }
      return {};
    },
  };

  const res = await attachFiles(cdp, "s-bg-img", chatgptAdapter, ["/tmp/sample.png"], {
    targetId: "tgt-bg-1",
    sleep: async () => {},
  });
  assert.equal(activateCalls, 1);
  assert.equal(broughtToFront, true);
  assert.equal(menuClicked, true);
  assert.equal(res.uploadEvidence?.backendNodeId, 7788);
  assert.equal(res.uploadEvidence?.diagnostics?.bringToFrontRetried, true);
});

test("P45-1: ChatGPT buildAttachmentVerifyJs matches image thumbnail chips via aria-label and img[alt] (including dedup suffix) and fails closed on mismatch", () => {
  const makeDoc = (chips) => ({
    querySelector: () => null,
    querySelectorAll: (sel) => {
      const s = String(sel);
      if (s.includes("composer-attachment")) return chips;
      if (s.includes("send-button")) {
        return [{
          disabled: false,
          getAttribute: () => null,
          getBoundingClientRect: () => ({ width: 32, height: 32 }),
        }];
      }
      return [];
    },
  });

  // Case 1: real ChatGPT image thumbnail chip (empty innerText, filename in aria-label and img[alt] with (1) dedup suffix)
  const imgChip = {
    isConnected: true,
    innerText: "",
    textContent: "",
    getBoundingClientRect: () => ({ width: 56, height: 56 }),
    getAttribute: (k) => (k === "aria-label" ? "sample(1).png" : null),
    querySelector: (sel) => (sel === "img" ? { alt: "sample(1).png" } : null),
    querySelectorAll: (sel) => {
      if (sel === "img[alt]") return [{ getAttribute: (k) => (k === "alt" ? "sample(1).png" : null) }];
      if (sel === "[aria-label]") return [{ getAttribute: (k) => (k === "aria-label" ? "移除文件" : null) }];
      return [];
    },
  };
  const okAria = vm.runInNewContext(
    chatgptAdapter.buildAttachmentVerifyJs(["C:\\tmp\\sample.png"]),
    { document: makeDoc([imgChip]) },
  );
  assert.equal(okAria.present, true);
  assert.deepEqual([...okAria.matched], [true]);
  assert.equal(okAria.imageChipCount, 1);

  // Case 2: image chip with filename only on inner img[alt]
  const imgAltOnlyChip = {
    isConnected: true,
    innerText: "",
    textContent: "",
    getBoundingClientRect: () => ({ width: 56, height: 56 }),
    getAttribute: () => null,
    querySelector: (sel) => (sel === "img" ? { alt: "photo(2).jpg" } : null),
    querySelectorAll: (sel) => (sel === "img[alt]" ? [{ alt: "photo(2).jpg" }] : []),
  };
  const okAltOnly = vm.runInNewContext(
    chatgptAdapter.buildAttachmentVerifyJs(["/tmp/photo.jpg"]),
    { document: makeDoc([imgAltOnlyChip]) },
  );
  assert.equal(okAltOnly.present, true);
  assert.deepEqual([...okAltOnly.matched], [true]);

  // Case 3: fail-closed when image chip filename does not match expected file
  const wrongImgChip = {
    isConnected: true,
    innerText: "",
    textContent: "",
    getBoundingClientRect: () => ({ width: 56, height: 56 }),
    getAttribute: (k) => (k === "aria-label" ? "other.png" : null),
    querySelector: (sel) => (sel === "img" ? { alt: "other.png" } : null),
    querySelectorAll: (sel) => (sel === "img[alt]" ? [{ getAttribute: () => "other.png" }] : []),
  };
  const failMismatch = vm.runInNewContext(
    chatgptAdapter.buildAttachmentVerifyJs(["/tmp/sample.png"]),
    { document: makeDoc([wrongImgChip]) },
  );
  assert.equal(failMismatch.present, false);
  assert.deepEqual([...failMismatch.matched], [false]);
});

test("P46-1: ChatGPT delete script steps through virtualized sidebar with constant visible link count without skipping middle rows", async () => {
  const target = "/c/virtual-target-15";
  const allHrefs = Array.from({ length: 30 }, (_, i) => (i === 15 ? target : `/c/item-${i}`));
  const windowSize = 11;
  let scrollTopVal = 0;
  let menuOpen = false;
  let dialogOpen = false;
  let deleted = false;
  const visitedTops = [];

  const makeRow = (href) => {
    const menuBtn = {
      isConnected: true,
      getBoundingClientRect: () => ({ left: 200, top: 120, width: 24, height: 24 }),
      click: () => { menuOpen = true; },
    };
    const row = {
      tagName: "LI",
      isConnected: true,
      parentElement: null,
      querySelectorAll: (sel) => (String(sel).includes("聊天操作") ? [menuBtn] : []),
    };
    const anchor = {
      isConnected: true,
      parentElement: row,
      getAttribute: (k) => (k === "href" ? href : null),
      getBoundingClientRect: () => ({ left: 12, top: 120, width: 180, height: 32 }),
      scrollIntoView: () => {},
    };
    return { anchor, row };
  };

  const scroller = {
    isConnected: true,
    tagName: "DIV",
    parentElement: { tagName: "BODY" },
    clientHeight: 500,
    scrollHeight: 3000,
    get scrollTop() { return scrollTopVal; },
    set scrollTop(v) {
      scrollTopVal = v;
      visitedTops.push(v);
    },
    dispatchEvent: () => {},
    querySelectorAll: () => [],
  };

  const getWindowAnchors = () => {
    const start = Math.min(allHrefs.length - windowSize, Math.floor(scrollTopVal / 100));
    return allHrefs.slice(start, start + windowSize).map((h) => {
      const item = makeRow(h);
      item.row.parentElement = scroller;
      return item.anchor;
    });
  };

  const deleteItem = {
    isConnected: true,
    innerText: "删除",
    querySelectorAll: () => [deleteItem],
    getBoundingClientRect: () => ({ width: 80, height: 28 }),
    click: () => { menuOpen = false; dialogOpen = true; },
  };
  const confirmBtn = {
    isConnected: true,
    innerText: "删除聊天",
    getBoundingClientRect: () => ({ width: 90, height: 32 }),
    click: () => { dialogOpen = false; deleted = true; },
  };
  const dialog = {
    isConnected: true,
    className: "modal",
    innerText: "删除聊天？",
    getBoundingClientRect: () => ({ width: 400, height: 220 }),
    querySelectorAll: () => [confirmBtn],
  };

  const sandbox = {
    URL,
    Event: class { constructor(type) { this.type = type; } },
    setTimeout,
    Date,
    location: { get pathname() { return deleted ? "/" : target; } },
    window: { getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1", overflowY: "auto" }) },
    document: {
      title: "Virtual Thread",
      body: { innerText: "" },
      querySelector: () => null,
      querySelectorAll: (sel) => {
        const s = String(sel);
        if (s === 'a[href^="/c/"]') return deleted ? [] : getWindowAnchors();
        if (s.includes("nav, aside")) return [scroller];
        if (s.includes('[role="menu"]') || s === '[role="menuitem"]') return menuOpen ? [deleteItem] : [];
        if (s.includes('[role="dialog"]')) return dialogOpen ? [dialog] : [];
        return [];
      },
    },
  };

  const js = chatgptAdapter.buildDeleteConversationJs(`https://chatgpt.com${target}`, {
    initialWaitMs: 30,
    maxScrollSteps: 10,
    scrollSettleMs: 30,
    maxNoGrowthSteps: 2,
    totalLinkTimeoutMs: 1000,
    pollIntervalMs: 10,
  });
  const res = await vm.runInNewContext(js, sandbox);
  assert.equal(res.success, true);
  assert.ok(visitedTops.length >= 2 && visitedTops[0] < 3000, "must step through virtualized list instead of jumping to scrollHeight");
});

test("P46-2: executeDeleteConversation activates background tab and dispatches trusted CDP click on delete_menu_item_not_found", async () => {
  const calls = [];
  let evalCount = 0;
  const cdp = {
    send: async (method, params) => {
      calls.push({ method, params });
      if (method === "Runtime.evaluate") {
        evalCount += 1;
        if (evalCount === 1) {
          return {
            result: {
              value: {
                success: false,
                reason: "delete_menu_item_not_found",
                menuBtnCoords: { x: 212, y: 132 },
              },
            },
          };
        }
        return { result: { value: { success: true, verified: "route_changed" } } };
      }
      return {};
    },
  };
  const fakeAdapter = {
    buildDeleteConversationJs: () => "/* delete */",
  };
  const res = await executeDeleteConversation(cdp, "s-del-1", fakeAdapter, "https://chatgpt.com/c/abc", {
    targetId: "tgt-del-1",
    sleep: async () => {},
  });
  assert.equal(res?.result?.value?.success, true);
  assert.equal(calls.some((c) => c.method === "Target.activateTarget" && c.params?.targetId === "tgt-del-1"), true);
  assert.equal(calls.some((c) => c.method === "Page.bringToFront"), true);
  assert.equal(calls.some((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mouseReleased" && Math.abs(c.params.x - 212) <= 2 && Math.abs(c.params.y - 132) <= 2), true);
  assert.equal(evalCount, 2);
});
