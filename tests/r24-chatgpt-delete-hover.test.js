import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import { dispatchTrustedClick, moveMouseTo } from "../src/browser/humanize.js";
import { makeDeleteConversation } from "../src/engines/cdp-cleanup.js";

// ---------------------------------------------------------------------------
// R24 item 1 — ChatGPT 删除: hover + dwell + hydration 诊断.
// R23 live (target b32a0d7): the 9th delete failed with
// delete_menu_not_opened while the settle diagnostics showed a stable
// rect (settled=true, rectChanged=false, lastRect == phase1Rect) on a
// visible + focused tab — layout and foreground are both excluded, so
// the button is rendered and stable but not yet interactive: a
// hydration / hover-state timing gap. del now moves the mouse onto the
// button centre (shared moveMouseTo helper — the move half of
// dispatchTrustedClick, no second Bezier copy), dwells ~500 ms so the
// hover state can apply, reads the hover state back, and only then
// dispatches the trusted click in place. Failures carry hydration
// diagnostics (readyState / hovered) so the next round can confirm or
// refute the hypothesis: readyState=complete + hovered=true still
// failing excludes hydration and points at the click landing /
// occlusion instead. No test here touches a live browser.
// ---------------------------------------------------------------------------

// --- Minimal fake DOM (adapted from tests/r22-chatgpt-delete-settle.test.js) ---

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
// :hover in this fake DOM.
function makePhase1Document({ readyState = "complete", hovered = false } = {}) {
  const location = { pathname: "/c/target-1" };
  const btn = makeNode({
    tag: "BUTTON", attrs: { "aria-label": "聊天操作" }, visible: true,
    rect: { left: 100, top: 50, width: 20, height: 10 },
  });
  btn.hovered = hovered;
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
  if (readyState !== null) doc.readyState = readyState;
  return { doc, location, refs: { btn, link, menu } };
}

// --- Scripted mock CDP (adapted from tests/r22-chatgpt-delete-settle.test.js) ---

const SETTLE_RECT = { x: 100, y: 50, width: 20, height: 10 };

function scriptedCdp({ phase1 = null, phase2 = null, legacy = null, settleRects = null, settleThrows = false, hoverCheck = null, hoverCheckThrows = false, clickpoint = null } = {}, events = null) {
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
        return { result: { value: hoverCheck ?? { success: false, reason: "unexpected_script:hovercheck" } } };
      }
      // R26 item 1: the click-point probe ("click point:
      // elementFromPoint") is answered with the scripted value (default:
      // a failure, i.e. no click-point data — del treats it as no
      // signal, so the r24 expectations only gain the call itself).
      if (expr.includes("click point: elementFromPoint")) {
        calls.push("clickpoint");
        if (events) events.push("clickpoint");
        return { result: { value: clickpoint ?? { success: false, reason: "unexpected_script:clickpoint" } } };
      }
      let kind = "unknown";
      let value = null;
      if (expr.includes("delete_pre_click_token_missing")) { kind = "phase2"; value = phase2; }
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
// moveMouseTo — the extracted move half of dispatchTrustedClick
// ---------------------------------------------------------------------------

function recordingCdp() {
  const sends = [];
  return {
    sends,
    send: async (method, params = {}) => {
      sends.push({ method, ...params });
      return {};
    },
  };
}

test("R24 item 1 moveMouseTo: bezier moves only, never presses or releases", async () => {
  const cdp = recordingCdp();
  const res = await moveMouseTo(cdp, "s1", { x: 100, y: 50 }, {
    from: { x: 0, y: 0 }, trajectory: "bezier", random: () => 0.5, sleep: async () => {},
  });
  assert.equal(res.method, "trusted-move");
  assert.equal(res.trajectory, "bezier");
  assert.ok(cdp.sends.length > 1);
  assert.ok(cdp.sends.every((s) => s.method === "Input.dispatchMouseEvent" && s.type === "mouseMoved"));
  assert.deepEqual({ x: cdp.sends.at(-1).x, y: cdp.sends.at(-1).y }, { x: 100, y: 50 });
});

test("R24 item 1 moveMouseTo: direct is a single mouseMoved to the point", async () => {
  const cdp = recordingCdp();
  await moveMouseTo(cdp, "s1", { x: 100, y: 50 }, { trajectory: "direct", sleep: async () => {} });
  assert.deepEqual(cdp.sends, [{ method: "Input.dispatchMouseEvent", type: "mouseMoved", x: 100, y: 50, button: "none" }]);
});

test("R24 item 1 dispatchTrustedClick: still moves then presses and releases (refactor unchanged)", async () => {
  const cdp = recordingCdp();
  const res = await dispatchTrustedClick(cdp, "s1", { x: 100, y: 50 }, {
    from: { x: 0, y: 0 }, trajectory: "bezier", random: () => 0.5, sleep: async () => {},
  });
  assert.equal(res.method, "trusted-click");
  const types = cdp.sends.map((s) => s.type);
  assert.deepEqual(types.slice(-2), ["mousePressed", "mouseReleased"]);
  assert.ok(types.slice(0, -2).every((t) => t === "mouseMoved"));
  assert.deepEqual({ x: cdp.sends.at(-1).x, y: cdp.sends.at(-1).y }, { x: 100, y: 50 });
});

// ---------------------------------------------------------------------------
// Phase 1 + hover check — buildDeleteMenuButtonJs / buildDeleteHoverCheckJs
// ---------------------------------------------------------------------------

test("R24 item 1 phase 1: returns readyState and hovered alongside the rect", async () => {
  const { doc, location, refs } = makePhase1Document({ readyState: "complete", hovered: false });
  const res = await runPageJs(
    chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.deepEqual(res.rect, { x: 100, y: 50, width: 20, height: 10 });
  assert.equal(res.readyState, "complete");
  assert.equal(res.hovered, false);
  assert.equal(refs.btn.clicked, false);

  const hoveredDoc = makePhase1Document({ readyState: "interactive", hovered: true });
  const res2 = await runPageJs(
    chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL),
    hoveredDoc.doc, hoveredDoc.location, makeWindow(),
  );
  assert.equal(res2.success, true);
  assert.equal(res2.readyState, "interactive");
  assert.equal(res2.hovered, true);
});

test("R24 item 1 phase 1: a page without readyState / matches reports nulls, not a throw", async () => {
  const { doc, location, refs } = makePhase1Document({ readyState: null });
  delete refs.btn.matches;
  const res = await runPageJs(
    chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal("readyState" in res, true);
  assert.equal(res.readyState, null);
  assert.equal("hovered" in res, true);
  assert.equal(res.hovered, null);
});

test("R24 item 1 hover check: returns readyState and hovered, never clicks, never stamps a menu", async () => {
  const { doc, location, refs } = makePhase1Document({ readyState: "complete", hovered: true });
  const res = await runPageJs(
    chatgptAdapter.buildDeleteHoverCheckJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.readyState, "complete");
  assert.equal(res.hovered, true);
  assert.equal(refs.btn.clicked, false);
  assert.equal(refs.menu.__wfaPreClickMenuToken, undefined);
});

test("R24 item 1 hover check: button not found keeps the legacy reason", async () => {
  const { doc, location } = makePhase1Document();
  doc.querySelectorAll('button[aria-label="聊天操作"]')[0].visible = false;
  const res = await runPageJs(
    chatgptAdapter.buildDeleteHoverCheckJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "session_menu_button_not_found");
});

test("R24 item 1 hover check: wrong target URL is refused", async () => {
  const { doc, location } = makePhase1Document();
  const res = await runPageJs(
    chatgptAdapter.buildDeleteHoverCheckJs("https://chatgpt.com/c/other-9"),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "target_url_mismatch");
});

test("R24 item 1 hover check: reuses the phase-1 lookup with short waits", async () => {
  const check = chatgptAdapter.buildDeleteHoverCheckJs(TARGET_URL);
  assert.ok(check.includes('a[aria-current="page"]'));
  assert.ok(check.includes('button[aria-label="聊天操作"]'));
  assert.equal((check.match(/\}, 500\);/g) || []).length, 2);
  assert.ok(!check.includes("10000") && !check.includes("4000"));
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

test("R24 item 1 del: navigate -> settle -> phase 1 -> activate -> hover -> dwell -> hover check -> click -> phase 2", async () => {
  const events = [];
  const sleeps = [];
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: { success: true, verified: "route_changed" },
    hoverCheck: { success: true, readyState: "complete", hovered: true },
  }, events);
  const driver = recordingDriver(events);
  const del = delDeps({ cdp, driver, sleeps });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true, menuOpenMs: null });
  // R26 item 1: the click-point probe runs between the hover check and
  // the click (answered with a failure here, so no clickPoint is minted).
  assert.deepEqual(events, ["openTab", "settle", "settle", "phase1", "activate", "hover", "hovercheck", "clickpoint", "click", "phase2"]);
  // One 500 ms settle interval between the two probes, one 500 ms dwell.
  assert.deepEqual(sleeps, [500, 500]);
  assert.equal(del.stats.deletes, 1);
  // Hover targets the same randomised point as the click (random 0.5).
  assert.deepEqual(driver.hoverCalls[0].point, { x: 110, y: 55 });
  assert.equal(driver.hoverCalls[0].opts.trajectory, "bezier");
  assert.deepEqual(driver.hoverCalls[0].opts.from, { x: 0, y: 55 });
  // After a successful hover the click goes in place: from == point, so
  // the mouse never travels away from the button and back.
  assert.deepEqual(driver.clickCalls[0].point, { x: 110, y: 55 });
  assert.deepEqual(driver.clickCalls[0].opts.from, { x: 110, y: 55 });
});

test("R24 item 1 del: a throwing hover move still dispatches the click (hover failure is not a delete failure)", async () => {
  const events = [];
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: { success: true, verified: "route_changed" },
    hoverCheck: { success: true, readyState: "complete", hovered: false },
  }, events);
  const driver = recordingDriver(events, { hoverThrows: true });
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true, menuOpenMs: null });
  // R26 item 1: the hover check reads hovered=false, so del retries once
  // (fresh phase 1 -> hover -> hover check) before the click; the retry
  // hover throws again, but the click still goes ahead — a failed hover
  // (or a failed retry) is never a delete failure.
  assert.deepEqual(events, ["openTab", "settle", "settle", "phase1", "activate", "hover", "hovercheck", "phase1", "hover", "hovercheck", "clickpoint", "click", "phase2"]);
  // No hover to stay on: the click keeps the old Bezier approach.
  assert.deepEqual(driver.clickCalls[0].opts.from, { x: 0, y: 55 });
});

test("R24 item 1 del: a throwing hover check never blocks the click", async () => {
  const events = [];
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: { success: true, verified: "route_changed" },
    hoverCheckThrows: true,
  }, events);
  const driver = recordingDriver(events);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true, menuOpenMs: null });
  // R26 item 1: the click-point probe runs between the hover check and
  // the click.
  assert.deepEqual(events, ["openTab", "settle", "settle", "phase1", "activate", "hover", "hovercheck", "clickpoint", "click", "phase2"]);
});

test("R24 item 1 del: a driver without moveMouseTo keeps the old order exactly (no hover, no dwell)", async () => {
  const events = [];
  const sleeps = [];
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: { success: true, verified: "route_changed" },
  }, events);
  const driver = {
    openTab: async () => {
      events.push("openTab");
      return { targetId: "tab-1", sessionId: "s1" };
    },
    activateTab: async () => {
      events.push("activate");
      return { targetId: "tab-1", activated: true };
    },
    dispatchTrustedClick: async () => { events.push("click"); },
  };
  const del = delDeps({ cdp, driver, sleeps });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true, menuOpenMs: null });
  // R26 item 1: no hover without moveMouseTo, but the click-point probe
  // still runs before the click (it needs no driver mouse capability —
  // it is a page-side elementFromPoint read).
  assert.deepEqual(events, ["openTab", "settle", "settle", "phase1", "activate", "clickpoint", "click", "phase2"]);
  // Only the settle interval sleep: no dwell without a hover.
  assert.deepEqual(sleeps, [500]);
});

test("R24 item 1 del: an adapter without buildDeleteHoverCheckJs hovers but skips the check", async () => {
  const events = [];
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: { success: true, verified: "route_changed" },
  }, events);
  const driver = recordingDriver(events);
  const adapters = {
    chatgpt: {
      buildDeleteMenuButtonJs: chatgptAdapter.buildDeleteMenuButtonJs,
      buildDeleteMenuPollJs: chatgptAdapter.buildDeleteMenuPollJs,
      buildDeleteConversationJs: chatgptAdapter.buildDeleteConversationJs,
      buildDeleteButtonRectJs: chatgptAdapter.buildDeleteButtonRectJs,
    },
  };
  const del = delDeps({ cdp, driver, adapters });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true, menuOpenMs: null });
  assert.deepEqual(events, ["openTab", "settle", "settle", "phase1", "activate", "hover", "click", "phase2"]);
  assert.deepEqual(cdp.calls, ["settle", "settle", "phase1", "phase2"]);
});

test("R24 item 1 del: phase-2 failure carries hydration (hover check wins over the phase-1 baseline)", async () => {
  const cdp = scriptedCdp({
    phase1: { ...PHASE1_OK, readyState: "complete", hovered: false },
    phase2: {
      success: false,
      reason: "delete_menu_not_opened",
      diagnostics: { detail: "按钮已点击但无可见菜单", waitedMs: 5000 },
    },
    hoverCheck: { success: true, readyState: "complete", hovered: true },
  });
  const driver = recordingDriver([]);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_not_opened");
  // readyState=complete + hovered=true on a failure excludes hydration:
  // the next round reads this instead of guessing.
  assert.deepEqual(res.diagnostics.hydration, { readyState: "complete", hovered: true });
  // The settle diagnostics still ride along.
  assert.equal(res.diagnostics.settle.settled, true);
  assert.deepEqual(res.diagnostics.settle.phase1Rect, { x: 100, y: 50, width: 20, height: 10 });
});

test("R24 item 1 del: phase-1 failure carries the phase-1 hydration state", async () => {
  const cdp = scriptedCdp({
    phase1: { success: false, reason: "session_menu_button_not_found", readyState: "loading" },
    legacy: { success: true },
  });
  const driver = recordingDriver([]);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "session_menu_button_not_found");
  // Only the real value is kept: hovered was absent, so no hovered key.
  assert.deepEqual(res.diagnostics.hydration, { readyState: "loading" });
  assert.equal("hovered" in res.diagnostics.hydration, false);
});

test("R24 item 1 del: no hydration data anywhere mints no hydration key", async () => {
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: {
      success: false,
      reason: "delete_menu_not_opened",
      diagnostics: { detail: "按钮已点击但无可见菜单", waitedMs: 5000 },
    },
    hoverCheck: { success: false, reason: "session_menu_button_not_found" },
  });
  const driver = recordingDriver([]);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_not_opened");
  assert.equal("hydration" in res.diagnostics, false);
  assert.equal(res.diagnostics.settle.settled, true);
});
