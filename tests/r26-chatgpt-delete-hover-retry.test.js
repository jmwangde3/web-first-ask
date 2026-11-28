import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import { makeDeleteConversation } from "../src/engines/cdp-cleanup.js";

// ---------------------------------------------------------------------------
// R26 item 1 — ChatGPT 删除: hover 健壮性 (重试) + 点击落点诊断.
// R25 live (target c352005): the 6th delete failed with
// delete_menu_not_opened while the FIRST diagnostics.hydration sample
// read { readyState: "complete", hovered: false } on a settled rect
// (settleMs=2903, settled=true, rectChanged=false) on a visible +
// focused tab — layout, foreground AND hydration are all excluded, and
// the r24 assumption that the hover takes effect is refuted: the
// trusted hover move does not always put the button into hover state.
// del now retries the hover once after re-locating the button (fresh
// phase-1 lookup), records a throwing hover move instead of swallowing
// it silently (diagnostics.hydration.hoverMoveError), and reads
// document.elementFromPoint at the click point before the click so a
// failure can show what the click actually hit
// (diagnostics.clickPoint). A still-false hover never blocks the click.
// No test here touches a live browser.
// ---------------------------------------------------------------------------

// --- Minimal fake DOM (adapted from tests/r24-chatgpt-delete-hover.test.js) ---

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
    hovered: false,
    parentElement: null,
    children: [],
    get visible() { return shown; },
    set visible(v) { shown = v; },
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
    matches: (selector) => (selector === ":hover" ? el.hovered : false),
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

// readyState: "complete" by default; null omits the property entirely
// (a page without the API). hovered: whether the menu button matches
// :hover in this fake DOM. topmost: the node document.elementFromPoint
// returns (default: the button itself); null omits elementFromPoint
// entirely (a page without the API).
function makePhase1Document({ readyState = "complete", hovered = false, topmost = null } = {}) {
  const location = { pathname: "/c/target-1" };
  const icon = makeNode({ tag: "SPAN", attrs: { class: "btn-icon" }, text: "" });
  const btn = makeNode({
    tag: "BUTTON", attrs: { "aria-label": "聊天操作" }, visible: true,
    rect: { left: 100, top: 50, width: 20, height: 10 },
    children: [icon],
  });
  btn.hovered = hovered;
  const overlay = makeNode({
    tag: "DIV", attrs: { class: "tooltip-overlay" }, visible: true,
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
  const body = makeNode({ tag: "BODY", text: "", children: [nav, menu, overlay] });
  const doc = {
    title: "Current chat - ChatGPT",
    body,
    querySelectorAll: (selector) => findAll(body, selector),
    querySelector: (selector) => findAll(body, selector)[0] || null,
  };
  if (readyState !== null) doc.readyState = readyState;
  if (topmost !== null) {
    const top = topmost === "button" ? btn : topmost === "icon" ? icon : topmost === "overlay" ? overlay : topmost;
    doc.elementFromPoint = () => top;
  }
  return { doc, location, refs: { btn, icon, overlay, link, menu } };
}

// --- Scripted mock CDP (adapted from tests/r24-chatgpt-delete-hover.test.js) ---

const SETTLE_RECT = { x: 100, y: 50, width: 20, height: 10 };

// phase1 / hoverCheck may be a single value or a function of the call
// index (for the retry: a fresh rect / a second hover-state read).
// clickpoint is the scripted answer to the click-point probe. exprs
// records every evaluated script (for the retry-token assertion).
function scriptedCdp({ phase1 = null, phase2 = null, legacy = null, settleRects = null, settleThrows = false, hoverCheck = null, hoverCheckThrows = false, clickpoint = null } = {}, events = null) {
  const calls = [];
  const exprs = [];
  let settleIdx = 0;
  let phase1Idx = 0;
  let hoverCheckIdx = 0;
  const pick = (v, idx) => (typeof v === "function" ? v(idx) : v);
  const nextSettleRect = () => {
    if (typeof settleRects === "function") return settleRects(settleIdx);
    const list = settleRects ?? [SETTLE_RECT];
    return list[Math.min(settleIdx, list.length - 1)];
  };
  const cdp = {
    calls,
    exprs,
    send: async (method, params = {}) => {
      if (method !== "Runtime.evaluate") return {};
      const expr = String(params?.expression || "");
      exprs.push(expr);
      if (expr.includes("settle probe")) {
        calls.push("settle");
        if (events) events.push("settle");
        if (settleThrows) throw new Error("session_detached");
        const rect = nextSettleRect();
        settleIdx += 1;
        const value = rect ? { success: true, rect } : { success: false, reason: "session_menu_button_not_found" };
        return { result: { value } };
      }
      if (expr.includes("hover check: hover state")) {
        calls.push("hovercheck");
        if (events) events.push("hovercheck");
        if (hoverCheckThrows) throw new Error("session_detached");
        const value = pick(hoverCheck, hoverCheckIdx);
        hoverCheckIdx += 1;
        return { result: { value: value ?? { success: false, reason: "unexpected_script:hovercheck" } } };
      }
      if (expr.includes("click point: elementFromPoint")) {
        calls.push("clickpoint");
        if (events) events.push("clickpoint");
        return { result: { value: clickpoint ?? { success: false, reason: "unexpected_script:clickpoint" } } };
      }
      let kind = "unknown";
      let value = null;
      if (expr.includes("delete_pre_click_token_missing")) { kind = "phase2"; value = phase2; }
      else if (expr.includes("menuButton: {")) {
        kind = "phase1";
        value = pick(phase1, phase1Idx);
        phase1Idx += 1;
      }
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
  readyState: "complete",
  hovered: false,
};

// ---------------------------------------------------------------------------
// Click-point probe — buildDeleteClickPointJs
// ---------------------------------------------------------------------------

test("R26 item 1 click-point probe: topmost is the button -> isButton true, no occlusion", async () => {
  const { doc, location, refs } = makePhase1Document({ topmost: "button" });
  const res = await runPageJs(
    chatgptAdapter.buildDeleteClickPointJs(TARGET_URL, { x: 110, y: 55 }),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.isButton, true);
  assert.equal(res.topmost.tag, "BUTTON");
  assert.equal(res.topmost.ariaLabel, "聊天操作");
  assert.equal(refs.btn.clicked, false);
});

test("R26 item 1 click-point probe: topmost is a button descendant -> still the button", async () => {
  const { doc, location } = makePhase1Document({ topmost: "icon" });
  const res = await runPageJs(
    chatgptAdapter.buildDeleteClickPointJs(TARGET_URL, { x: 110, y: 55 }),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.isButton, true);
  assert.equal(res.topmost.tag, "SPAN");
  assert.equal(res.topmost.class, "btn-icon");
});

test("R26 item 1 click-point probe: topmost is an overlay -> isButton false with its info", async () => {
  const { doc, location } = makePhase1Document({ topmost: "overlay" });
  const res = await runPageJs(
    chatgptAdapter.buildDeleteClickPointJs(TARGET_URL, { x: 110, y: 55 }),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.isButton, false);
  assert.deepEqual(res.topmost, { tag: "DIV", class: "tooltip-overlay", ariaLabel: null });
});

test("R26 item 1 click-point probe: a page without elementFromPoint reports topmost null, not a throw", async () => {
  const { doc, location } = makePhase1Document({ topmost: null });
  const res = await runPageJs(
    chatgptAdapter.buildDeleteClickPointJs(TARGET_URL, { x: 110, y: 55 }),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.isButton, false);
  assert.equal(res.topmost, null);
});

test("R26 item 1 click-point probe: button not found keeps the legacy reason", async () => {
  const { doc, location } = makePhase1Document({ topmost: "button" });
  doc.querySelectorAll('button[aria-label="聊天操作"]')[0].visible = false;
  const res = await runPageJs(
    chatgptAdapter.buildDeleteClickPointJs(TARGET_URL, { x: 110, y: 55 }),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "session_menu_button_not_found");
});

test("R26 item 1 click-point probe: wrong target URL is refused", async () => {
  const { doc, location } = makePhase1Document({ topmost: "button" });
  const res = await runPageJs(
    chatgptAdapter.buildDeleteClickPointJs("https://chatgpt.com/c/other-9", { x: 110, y: 55 }),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "target_url_mismatch");
});

test("R26 item 1 click-point probe: reuses the phase-1 lookup with short waits, never clicks or stamps", async () => {
  const { doc, location, refs } = makePhase1Document({ topmost: "button" });
  const probe = chatgptAdapter.buildDeleteClickPointJs(TARGET_URL, { x: 110, y: 55 });
  assert.ok(probe.includes('a[aria-current="page"]'));
  assert.ok(probe.includes('button[aria-label="聊天操作"]'));
  assert.equal((probe.match(/\}, 500\);/g) || []).length, 2);
  assert.ok(!probe.includes("10000") && !probe.includes("4000"));
  assert.ok(probe.includes("elementFromPoint(110, 55)"));
  const res = await runPageJs(probe, doc, location, makeWindow());
  assert.equal(res.success, true);
  assert.equal(refs.btn.clicked, false);
  assert.equal(refs.menu.__wfaPreClickMenuToken, undefined);
});

// ---------------------------------------------------------------------------
// del orchestration — makeDeleteConversation
// ---------------------------------------------------------------------------

function delDeps({ cdp, driver, adapters, random = () => 0.5, sleeps = null } = {}) {
  return makeDeleteConversation({
    cdp,
    driver: driver ?? { openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }) },
    adapters: adapters ?? { chatgpt: chatgptAdapter },
    sleep: async (ms) => { if (sleeps) sleeps.push(ms); },
    random,
  });
}

function recordingDriver(events, { hoverThrows = false } = {}) {
  const hoverCalls = [];
  const clickCalls = [];
  const driver = {
    hoverCalls,
    clickCalls,
    openTab: async () => {
      events.push("openTab");
      return { targetId: "tab-1", sessionId: "s1" };
    },
    activateTab: async () => {
      events.push("activate");
      return { targetId: "tab-1", activated: true };
    },
    moveMouseTo: async (cdpArg, sessionId, point, opts) => {
      events.push("hover");
      hoverCalls.push({ point, opts });
      if (hoverThrows) throw new Error("Input.dispatchMouseEvent failed");
      return { ...point, method: "trusted-move", trajectory: "bezier" };
    },
    dispatchTrustedClick: async (cdpArg, sessionId, point, opts) => {
      events.push("click");
      clickCalls.push({ point, opts });
    },
  };
  return driver;
}

test("R26 item 1 del: hovered=false re-locates the button and retries the hover once, then clicks", async () => {
  const events = [];
  const sleeps = [];
  // The retry phase 1 finds the button at a FRESH rect (the layout moved
  // after phase 1) and stamps a FRESH token; the retry hover targets the
  // fresh rect, and phase 2 must carry the fresh token, not the first.
  const phase1Seq = (idx) => idx === 0
    ? PHASE1_OK
    : { ...PHASE1_OK, rect: { x: 120, y: 60, width: 20, height: 10 }, preClickMenuToken: "wfa-test-token-2" };
  const hoverCheckSeq = (idx) => idx === 0
    ? { success: true, readyState: "complete", hovered: false }
    : { success: true, readyState: "complete", hovered: true };
  const cdp = scriptedCdp({
    phase1: phase1Seq,
    phase2: { success: true, verified: "route_changed" },
    hoverCheck: hoverCheckSeq,
  }, events);
  const driver = recordingDriver(events);
  const del = delDeps({ cdp, driver, sleeps });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true, menuOpenMs: null });
  assert.deepEqual(events, ["openTab", "settle", "settle", "phase1", "activate", "hover", "hovercheck", "phase1", "hover", "hovercheck", "clickpoint", "click", "phase2"]);
  // Settle interval + first dwell + retry dwell.
  assert.deepEqual(sleeps, [500, 500, 500]);
  assert.equal(del.stats.deletes, 1);
  // First hover targets the first rect (random 0.5 -> centre-ish point).
  assert.deepEqual(driver.hoverCalls[0].point, { x: 110, y: 55 });
  // Retry hover targets the FRESH rect.
  assert.deepEqual(driver.hoverCalls[1].point, { x: 130, y: 65 });
  // The click goes in place at the fresh point (retry hover succeeded).
  assert.deepEqual(driver.clickCalls[0].point, { x: 130, y: 65 });
  assert.deepEqual(driver.clickCalls[0].opts.from, { x: 130, y: 65 });
  // Phase 2 carries the RETRY token: the token of the phase 1 that ran
  // last, so the menus stamped by the retry are the excluded ones.
  const phase2Expr = cdp.exprs.find((e) => e.includes("delete_pre_click_token_missing"));
  assert.ok(phase2Expr && phase2Expr.includes('"wfa-test-token-2"'), "phase 2 must carry the retry token");
  assert.ok(!phase2Expr.includes('"wfa-test-token-1"'), "phase 2 must not carry the stale first token");
});

test("R26 item 1 del: a second hovered=false still clicks and does not block the delete", async () => {
  const events = [];
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: { success: true, verified: "route_changed" },
    hoverCheck: { success: true, readyState: "complete", hovered: false },
  }, events);
  const driver = recordingDriver(events);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true, menuOpenMs: null });
  // Exactly ONE retry (one extra phase 1 + hover + hover check), then the
  // click goes ahead anyway — a still-false hover is recorded, not fatal.
  assert.deepEqual(events, ["openTab", "settle", "settle", "phase1", "activate", "hover", "hovercheck", "phase1", "hover", "hovercheck", "clickpoint", "click", "phase2"]);
  assert.equal(driver.hoverCalls.length, 2);
  assert.equal(driver.clickCalls.length, 1);
});

test("R26 item 1 del: a failing retry phase 1 keeps the original rect and still clicks", async () => {
  const events = [];
  const phase1Seq = (idx) => idx === 0
    ? PHASE1_OK
    : { success: false, reason: "session_menu_button_not_found" };
  const cdp = scriptedCdp({
    phase1: phase1Seq,
    phase2: { success: true, verified: "route_changed" },
    hoverCheck: { success: true, readyState: "complete", hovered: false },
  }, events);
  const driver = recordingDriver(events);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true, menuOpenMs: null });
  // Retry lookup ran and failed; no retry hover, no second hover check —
  // the delete proceeds with the original phase 1 / point.
  assert.deepEqual(events, ["openTab", "settle", "settle", "phase1", "activate", "hover", "hovercheck", "phase1", "clickpoint", "click", "phase2"]);
  assert.equal(driver.hoverCalls.length, 1);
  assert.deepEqual(driver.clickCalls[0].point, { x: 110, y: 55 });
  const phase2Expr = cdp.exprs.find((e) => e.includes("delete_pre_click_token_missing"));
  assert.ok(phase2Expr && phase2Expr.includes('"wfa-test-token-1"'), "phase 2 keeps the original token");
});

test("R26 item 1 del: an occluding topmost element is recorded as clickPoint on failure", async () => {
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: {
      success: false,
      reason: "delete_menu_not_opened",
      diagnostics: { detail: "按钮已点击但无可见菜单", waitedMs: 5000 },
    },
    hoverCheck: { success: true, readyState: "complete", hovered: true },
    clickpoint: {
      success: true,
      topmost: { tag: "DIV", class: "tooltip-overlay", ariaLabel: "聊天操作" },
      isButton: false,
    },
  });
  const driver = recordingDriver([]);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_not_opened");
  assert.deepEqual(res.diagnostics.clickPoint, { tag: "DIV", class: "tooltip-overlay", ariaLabel: "聊天操作" });
  // The hydration diagnostics still ride along.
  assert.deepEqual(res.diagnostics.hydration, { readyState: "complete", hovered: true });
  assert.equal(res.diagnostics.settle.settled, true);
});

test("R26 item 1 del: a topmost that IS the button mints no clickPoint key", async () => {
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: {
      success: false,
      reason: "delete_menu_not_opened",
      diagnostics: { detail: "按钮已点击但无可见菜单", waitedMs: 5000 },
    },
    hoverCheck: { success: true, readyState: "complete", hovered: true },
    clickpoint: {
      success: true,
      topmost: { tag: "BUTTON", class: "", ariaLabel: "聊天操作" },
      isButton: true,
    },
  });
  const driver = recordingDriver([]);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_not_opened");
  assert.equal("clickPoint" in res.diagnostics, false);
});

test("R26 item 1 del: a click-point probe with only nulls mints no clickPoint key", async () => {
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: {
      success: false,
      reason: "delete_menu_not_opened",
      diagnostics: { detail: "按钮已点击但无可见菜单", waitedMs: 5000 },
    },
    hoverCheck: { success: true, readyState: "complete", hovered: true },
    clickpoint: { success: true, topmost: null, isButton: false },
  });
  const driver = recordingDriver([]);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal("clickPoint" in res.diagnostics, false);
});

test("R26 item 1 del: a throwing hover move is recorded as hoverMoveError and still clicks", async () => {
  const events = [];
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: {
      success: false,
      reason: "delete_menu_not_opened",
      diagnostics: { detail: "按钮已点击但无可见菜单", waitedMs: 5000 },
    },
    hoverCheck: { success: true, readyState: "complete", hovered: false },
  }, events);
  const driver = recordingDriver(events, { hoverThrows: true });
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_not_opened");
  // The click still went ahead (both the first hover and the retry hover
  // threw, but neither blocked it).
  assert.ok(events.includes("click"));
  assert.equal(driver.clickCalls.length, 1);
  // The throw is no longer silent: it is recorded in the hydration
  // diagnostics alongside the hover state.
  assert.deepEqual(res.diagnostics.hydration, {
    readyState: "complete",
    hovered: false,
    hoverMoveError: "Input.dispatchMouseEvent failed",
  });
});

test("R26 item 1 del: an adapter without buildDeleteClickPointJs skips the probe", async () => {
  const events = [];
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: { success: true, verified: "route_changed" },
    hoverCheck: { success: true, readyState: "complete", hovered: true },
  }, events);
  const driver = recordingDriver(events);
  const adapters = {
    chatgpt: {
      buildDeleteMenuButtonJs: chatgptAdapter.buildDeleteMenuButtonJs,
      buildDeleteMenuPollJs: chatgptAdapter.buildDeleteMenuPollJs,
      buildDeleteConversationJs: chatgptAdapter.buildDeleteConversationJs,
      buildDeleteButtonRectJs: chatgptAdapter.buildDeleteButtonRectJs,
      buildDeleteHoverCheckJs: chatgptAdapter.buildDeleteHoverCheckJs,
    },
  };
  const del = delDeps({ cdp, driver, adapters });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true, menuOpenMs: null });
  assert.deepEqual(events, ["openTab", "settle", "settle", "phase1", "activate", "hover", "hovercheck", "click", "phase2"]);
  // The hover check ran; only the click-point probe is absent.
  assert.deepEqual(cdp.calls, ["settle", "settle", "phase1", "hovercheck", "phase2"]);
});
