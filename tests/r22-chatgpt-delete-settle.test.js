import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import { makeDeleteConversation } from "../src/engines/cdp-cleanup.js";

// ---------------------------------------------------------------------------
// R22 item 1 — ChatGPT 删除: settle 等待 (rect 稳定) + 诊断.
// R21 live (target f863275): delete failed 4/5 with delete_menu_not_opened
// while the button was found, the trusted click was dispatched and the tab
// was foreground + focused (visibilityState=visible, hasFocus=true) — the
// r20 "tab in background" hypothesis is refuted. Most likely remaining
// cause is a timing/hydration race: the delete runs right after
// Page.navigate returns (navigation initiated, not loaded/hydrated), so the
// button may be rendered but its React handlers not yet attached, or the
// layout still shifting (phase-1 rect stale by the time the Bezier mouse
// move completes). del now polls the button rect (a light adapter probe
// reusing the phase-1 lookup) until two consecutive reads agree, bounded
// by 5 s, then runs phase 1 unchanged; a settle timeout never blocks the
// delete. Failures carry settle diagnostics (settleMs / settled /
// rectChanged / lastRect / phase1Rect) so the next round can confirm or
// refute the race: rectChanged=true means the layout was still moving;
// a stable rect that still fails rules layout out and points at hydration.
// No test here touches a live browser.
// ---------------------------------------------------------------------------

// --- Minimal fake DOM (adapted from tests/r21-chatgpt-delete-activate.test.js) ---

function matchAttrPart(el, part) {
  const m = part.match(/^([^\]=^]+)(\^?=)?(?:"([^"]*)")?$/);
  if (!m) return false;
  const [, name, op, value] = m;
  const actual = el.getAttribute(name);
  if (op === undefined) return actual !== null;
  if (actual === null) return false;
  if (op === "=") return actual === value;
  if (op === "^=") return actual.startsWith(value);
  return false;
}

function matchGroup(el, group) {
  group = group.trim();
  let rest = group;
  const tag = group.match(/^([a-zA-Z][a-zA-Z0-9]*)/);
  if (tag && !group.startsWith("[")) {
    if (el.tagName !== tag[1].toUpperCase()) return false;
    rest = group.slice(tag[1].length);
  }
  const parts = [...rest.matchAll(/\[([^\]]+)\]/g)].map((m) => m[1]);
  if (rest.replace(/\[[^\]]+\]/g, "").trim() !== "") return false;
  return parts.every((p) => matchAttrPart(el, p));
}

function matchesSelector(el, selector) {
  return selector.split(",").some((g) => matchGroup(el, g));
}

function findAll(root, selector) {
  const out = [];
  const walk = (el) => {
    for (const child of el.children) {
      if (matchesSelector(child, selector)) out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}

function makeNode({ tag = "DIV", attrs = {}, text = "", visible = true, rect = null, children = [] } = {}) {
  let shown = visible;
  const el = {
    tagName: tag.toUpperCase(),
    className: attrs.class || "",
    innerText: text,
    textContent: text,
    isConnected: true,
    clicked: false,
    focused: false,
    parentElement: null,
    children: [],
    get visible() { return shown; },
    set visible(v) { shown = v; },
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
    getBoundingClientRect: () => {
      let n = el;
      while (n) {
        if (!n.visible) return { left: 0, top: 0, width: 0, height: 0 };
        n = n.parentElement;
      }
      return rect || { left: 0, top: 0, width: 12, height: 12 };
    },
    querySelectorAll: (selector) => findAll(el, selector),
    querySelector: (selector) => findAll(el, selector)[0] || null,
    focus() { el.focused = true; },
    click() { el.clicked = true; },
    dispatchEvent() { return true; },
  };
  for (const child of children) {
    child.parentElement = el;
    el.children.push(child);
  }
  return el;
}

function makeWindow() {
  return {
    getComputedStyle: (el) => {
      let n = el;
      while (n) {
        if (!n.visible) return { display: "none", visibility: "hidden", opacity: "0" };
        n = n.parentElement;
      }
      return { display: "block", visibility: "visible", opacity: "1" };
    },
    MouseEvent: class FakeMouseEvent {
      constructor(type, init) {
        this.type = type;
        this.bubbles = Boolean(init && init.bubbles);
      }
    },
  };
}

function runPageJs(js, doc, location, window) {
  return new Function("document", "location", "window", `"use strict"; return (${js});`)(doc, location, window);
}

const TARGET_URL = "https://chatgpt.com/c/target-1";

// Phase 1 only needs the sidebar row (link + menu button); a visible menu
// node is included so the probe's no-stamp rule can be checked (phase 1
// would stamp it with the run token; the probe must not).
function makePhase1Document() {
  const location = { pathname: "/c/target-1" };
  const btn = makeNode({
    tag: "BUTTON", attrs: { "aria-label": "聊天操作" }, visible: true,
    rect: { left: 100, top: 50, width: 20, height: 10 },
  });
  const link = makeNode({
    tag: "A", attrs: { href: "/c/target-1", "aria-current": "page" }, text: "Current chat",
  });
  const row = makeNode({
    tag: "DIV", children: [makeNode({ tag: "DIV", children: [link] }), btn],
  });
  const nav = makeNode({ tag: "NAV", children: [row] });
  const menu = makeNode({ tag: "DIV", attrs: { role: "menu" }, visible: true });
  const body = makeNode({ tag: "BODY", text: "", children: [nav, menu] });
  const doc = {
    title: "Current chat - ChatGPT",
    body,
    querySelectorAll: (selector) => findAll(body, selector),
    querySelector: (selector) => findAll(body, selector)[0] || null,
  };
  return { doc, location, refs: { btn, link, menu } };
}

// --- Scripted mock CDP (adapted from tests/r21-chatgpt-delete-activate.test.js) ---

const SETTLE_RECT = { x: 100, y: 50, width: 20, height: 10 };

// settleRects: array of rects (one per probe, last repeats) or a function
// of the probe index; null entries mean "button not found on this probe".
// null (default) means one stable rect. settle: null also means "never
// found" (the mock falls back to the unexpected-script value, which del
// treats as no rect).
function scriptedCdp({ phase1 = null, phase2 = null, legacy = null, settleRects = null, settleThrows = false, clickpoint = null } = {}, events = null) {
  const calls = [];
  let settleIdx = 0;
  const nextSettleRect = () => {
    if (typeof settleRects === "function") return settleRects(settleIdx);
    const list = settleRects ?? [SETTLE_RECT];
    return list[Math.min(settleIdx, list.length - 1)];
  };
  const cdp = {
    calls,
    send: async (method, params = {}) => {
      if (method !== "Runtime.evaluate") return {};
      const expr = String(params?.expression || "");
      if (expr.includes("settle probe")) {
        // Recorded before the throw: the probe was attempted.
        calls.push("settle");
        if (events) events.push("settle");
        if (settleThrows) throw new Error("session_detached");
        const rect = nextSettleRect();
        settleIdx += 1;
        const value = rect ? { success: true, rect } : { success: false, reason: "session_menu_button_not_found" };
        return { result: { value } };
      }
      let kind = "unknown";
      let value = null;
      if (expr.includes("delete_pre_click_token_missing")) { kind = "phase2"; value = phase2; }
      // R26 item 1: the click-point probe ("click point:
      // elementFromPoint") is answered with the scripted value (default:
      // a failure, i.e. no click-point data — del treats it as no
      // signal, so the r22 expectations only gain the call itself).
      else if (expr.includes("click point: elementFromPoint")) { kind = "clickpoint"; value = clickpoint; }
      else if (expr.includes("menuButton: {")) { kind = "phase1"; value = phase1; }
      else if (expr.includes("clickButton(menuBtn)")) { kind = "legacy"; value = legacy; }
      calls.push(kind);
      if (events) events.push(kind);
      return { result: { value: value ?? { success: false, reason: "unexpected_script:" + kind } } };
    },
  };
  return cdp;
}

const PHASE1_OK = {
  success: true,
  rect: { x: 100, y: 50, width: 20, height: 10 },
  menuButton: { tag: "BUTTON", ariaLabel: "聊天操作", text: "" },
  preClickMenuToken: "wfa-test-token-1",
  visibilityState: "visible",
  hasFocus: true,
};

// ---------------------------------------------------------------------------
// Probe — buildDeleteButtonRectJs
// ---------------------------------------------------------------------------

test("R22 item 1 probe: returns the button rect, never clicks, never stamps a visible menu", async () => {
  const { doc, location, refs } = makePhase1Document();
  const res = await runPageJs(
    chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.deepEqual(res.rect, { x: 100, y: 50, width: 20, height: 10 });
  assert.equal(refs.btn.clicked, false);
  // Phase 1 stamps visible menus with the run token; the probe must not
  // leave any token behind, or phase 2 could mistake a stale menu for the
  // one this click opened.
  assert.equal(refs.menu.__wfaPreClickMenuToken, undefined);
});

test("R22 item 1 probe: button not found keeps the legacy reason", async () => {
  const { doc, location } = makePhase1Document();
  doc.querySelectorAll('button[aria-label="聊天操作"]')[0].visible = false;
  const res = await runPageJs(
    chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "session_menu_button_not_found");
});

test("R22 item 1 probe: wrong target URL is refused", async () => {
  const { doc, location } = makePhase1Document();
  const res = await runPageJs(
    chatgptAdapter.buildDeleteButtonRectJs("https://chatgpt.com/c/other-9"),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "target_url_mismatch");
});

test("R22 item 1 probe: reuses the phase-1 lookup with short waits; phase 1 keeps the long waits", () => {
  const probe = chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL);
  const phase1 = chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL);
  // Same lookup: sidebar link + item-scoped button labels.
  assert.ok(probe.includes('a[aria-current="page"]'));
  assert.ok(probe.includes('button[aria-label="聊天操作"]'));
  // Short waits in the probe (link + button), so one probe never blocks
  // the delete the way phase 1's 10 s / 4 s waits would.
  assert.equal((probe.match(/\}, 500\);/g) || []).length, 2);
  assert.ok(!probe.includes("10000") && !probe.includes("4000"));
  // Phase 1 is untouched: still the 10 s link wait and the 4 s button wait.
  assert.ok(phase1.includes("}, 10000);"));
  assert.ok(phase1.includes("}, 4000);"));
});

// ---------------------------------------------------------------------------
// del orchestration — makeDeleteConversation
// ---------------------------------------------------------------------------

function delDeps({ cdp, driver, adapters, random = () => 0.5 } = {}) {
  return makeDeleteConversation({
    cdp,
    driver: driver ?? { openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }) },
    adapters: adapters ?? { chatgpt: chatgptAdapter },
    sleep: async () => {},
    random,
  });
}

function recordingDriver(events, { activateThrows = false } = {}) {
  const driver = {
    openTab: async () => {
      events.push("openTab");
      return { targetId: "tab-1", sessionId: "s1" };
    },
    activateTab: async () => {
      events.push("activate");
      if (activateThrows) throw new Error("Target.activateTarget failed");
      return { targetId: "tab-1", activated: true };
    },
    dispatchTrustedClick: async () => { events.push("click"); },
  };
  return driver;
}

test("R22 item 1 del: stable rect runs navigate -> settle -> phase 1 -> activate -> click -> phase 2", async () => {
  const events = [];
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: { success: true, verified: "route_changed" },
  }, events);
  const driver = recordingDriver(events);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true, menuOpenMs: null });
  // Two settle probes (first read, then the confirming second read), then
  // the unchanged phase 1 -> activate -> click -> phase 2 order.
  assert.deepEqual(events, ["openTab", "settle", "settle", "phase1", "activate", "clickpoint", "click", "phase2"]);
  assert.equal(del.stats.deletes, 1);
});

test("R22 item 1 del: rect changing keeps polling until two consecutive reads agree", async () => {
  const events = [];
  const rectA = { x: 100, y: 50, width: 20, height: 10 };
  const rectB = { x: 102, y: 50, width: 20, height: 10 };
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: { success: true, verified: "route_changed" },
    settleRects: [rectA, rectB, rectB],
  }, events);
  const driver = recordingDriver(events);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true, menuOpenMs: null });
  assert.deepEqual(events, ["openTab", "settle", "settle", "settle", "phase1", "activate", "clickpoint", "click", "phase2"]);
});

test("R22 item 1 del: settle timeout still enters phase 1 (never blocks the delete)", async () => {
  const events = [];
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: { success: true, verified: "route_changed" },
    // A rect that moves on every read: the settle never stabilises.
    settleRects: (i) => ({ x: 100 + i, y: 50, width: 20, height: 10 }),
  }, events);
  const driver = recordingDriver(events);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true, menuOpenMs: null });
  // 11 probes (5 s / 500 ms + the first read), then phase 1 as usual.
  assert.equal(events.filter((e) => e === "settle").length, 11);
  assert.deepEqual(events.slice(12), ["phase1", "activate", "clickpoint", "click", "phase2"]);
});

test("R22 item 1 del: settle probes throwing do not stop the delete", async () => {
  const events = [];
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: { success: true, verified: "route_changed" },
    settleThrows: true,
  }, events);
  const driver = recordingDriver(events);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true, menuOpenMs: null });
  assert.equal(events.filter((e) => e === "settle").length, 11);
  assert.deepEqual(events.slice(12), ["phase1", "activate", "clickpoint", "click", "phase2"]);
});

test("R22 item 1 del: stable-rect phase-2 failure carries the settle diagnostics", async () => {
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: {
      success: false,
      reason: "delete_menu_not_opened",
      diagnostics: { detail: "按钮已点击但无可见菜单", waitedMs: 5000 },
    },
  });
  const driver = recordingDriver([]);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_not_opened");
  // The phase-2 diagnostics are kept, and the settle evidence joins them.
  assert.equal(res.diagnostics.waitedMs, 5000);
  assert.equal(res.diagnostics.detail, "按钮已点击但无可见菜单");
  const settle = res.diagnostics.settle;
  assert.equal(typeof settle.settleMs, "number");
  assert.ok(settle.settleMs >= 0);
  assert.equal(settle.settled, true);
  assert.equal(settle.rectChanged, false);
  assert.deepEqual(settle.lastRect, { x: 100, y: 50, width: 20, height: 10 });
  assert.deepEqual(settle.phase1Rect, { x: 100, y: 50, width: 20, height: 10 });
});

test("R22 item 1 del: moving-rect phase-2 failure reports rectChanged and unsettled", async () => {
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: {
      success: false,
      reason: "delete_menu_not_opened",
      diagnostics: { detail: "按钮已点击但无可见菜单", waitedMs: 5000 },
    },
    settleRects: (i) => ({ x: 100 + i, y: 50, width: 20, height: 10 }),
  });
  const driver = recordingDriver([]);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_not_opened");
  const settle = res.diagnostics.settle;
  assert.equal(settle.settled, false);
  assert.equal(settle.rectChanged, true);
  // Last of the 11 probes (index 10).
  assert.deepEqual(settle.lastRect, { x: 110, y: 50, width: 20, height: 10 });
  assert.deepEqual(settle.phase1Rect, { x: 100, y: 50, width: 20, height: 10 });
});

test("R22 item 1 del: a settle that never sees the button mints no diagnostics key", async () => {
  const cdp = scriptedCdp({
    phase1: { success: false, reason: "session_menu_button_not_found" },
    legacy: { success: true },
    settleRects: [null],
  });
  const driver = recordingDriver([]);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: false, reason: "session_menu_button_not_found", menuOpenMs: null });
  assert.equal("diagnostics" in res, false);
  // 11 fruitless probes, then phase 1 failing closed as before.
  assert.equal(cdp.calls.filter((k) => k === "settle").length, 11);
  assert.equal(cdp.calls[11], "phase1");
});

test("R22 item 1 del: an adapter without buildDeleteButtonRectJs skips the settle", async () => {
  const events = [];
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: { success: true, verified: "route_changed" },
  }, events);
  const driver = recordingDriver(events);
  // Older adapter shape: two-phase functions but no settle probe.
  const adapters = {
    chatgpt: {
      buildDeleteMenuButtonJs: chatgptAdapter.buildDeleteMenuButtonJs,
      buildDeleteMenuPollJs: chatgptAdapter.buildDeleteMenuPollJs,
      buildDeleteConversationJs: chatgptAdapter.buildDeleteConversationJs,
    },
  };
  const del = delDeps({ cdp, driver, adapters });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true, menuOpenMs: null });
  assert.deepEqual(events, ["openTab", "phase1", "activate", "click", "phase2"]);
  assert.deepEqual(cdp.calls, ["phase1", "phase2"]);
});
