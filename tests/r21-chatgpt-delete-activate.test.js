import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import { makeDeleteConversation } from "../src/engines/cdp-cleanup.js";

// ---------------------------------------------------------------------------
// R21 item 2 — ChatGPT 删除: 删除标签页激活到前台 + 诊断.
// R20 live (target a9fae08): single-provider one-off delete failed twice
// (delete_menu_not_opened, clickMechanism=trusted) while fan-out delete
// passed twice on the same broker / Chrome minutes apart, through the
// identical del + two-phase trusted-click path. The difference must be
// tab/page state, not delete logic — and del never activated the tab
// (activateTab is never called in cdp-cleanup.js / cdp-engine.js) while
// openTab creates it with background: true. So del now activates the
// delete tab to the foreground (best-effort, once) before the trusted
// click, and phase 1 reports the pre-click tab state (visibilityState /
// hasFocus) so the next live verification can confirm or refute the
// foreground hypothesis. Activation failing never fails the delete.
// No test here touches a live browser.
// ---------------------------------------------------------------------------

// --- Minimal fake DOM (adapted from tests/r20-chatgpt-delete-trusted-click.test.js) ---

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

// Phase 1 only needs the sidebar row (link + menu button); no menu or
// confirm dialog. visibilityState / hasFocus are set on the doc object
// when the test wants the page to report them.
function makePhase1Document({ visibilityState, hasFocus } = {}) {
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
  const body = makeNode({ tag: "BODY", text: "", children: [nav] });
  const doc = {
    title: "Current chat - ChatGPT",
    body,
    querySelectorAll: (selector) => findAll(body, selector),
    querySelector: (selector) => findAll(body, selector)[0] || null,
  };
  if (visibilityState !== undefined) doc.visibilityState = visibilityState;
  if (hasFocus !== undefined) doc.hasFocus = hasFocus;
  return { doc, location, refs: { btn, link } };
}

// --- Scripted mock CDP (adapted from tests/r20-chatgpt-delete-trusted-click.test.js) ---

function scriptedCdp({ phase1 = null, phase2 = null, legacy = null, settle = { success: true, rect: { x: 100, y: 50, width: 20, height: 10 } }, clickpoint = null } = {}, events = null) {
  const calls = [];
  const cdp = {
    calls,
    send: async (method, params = {}) => {
      if (method !== "Runtime.evaluate") return {};
      const expr = String(params?.expression || "");
      let kind = "unknown";
      let value = null;
      // R22 item 1: the settle probe ("settle probe") is answered with a
      // stable rect by default, so del's settle ends after two probes;
      // pass settle: null to model a button the settle never sees (the
      // mock then falls back to the unexpected-script value, which del
      // treats as no rect).
      if (expr.includes("settle probe")) { kind = "settle"; value = settle; }
      // R26 item 1: the click-point probe ("click point:
      // elementFromPoint") is answered with the scripted value (default:
      // a failure, i.e. no click-point data — del treats it as no
      // signal, so the r21 expectations only gain the call itself).
      else if (expr.includes("click point: elementFromPoint")) { kind = "clickpoint"; value = clickpoint; }
      else if (expr.includes("delete_pre_click_token_missing")) { kind = "phase2"; value = phase2; }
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
  // The r20 one-off shape: background tab, unfocused.
  visibilityState: "hidden",
  hasFocus: false,
};

// ---------------------------------------------------------------------------
// Phase 1 — buildDeleteMenuButtonJs reports the pre-click tab state
// ---------------------------------------------------------------------------

test("R21 item 2 phase 1: returns visibilityState and hasFocus alongside the rect", async () => {
  const { doc, location, refs } = makePhase1Document({
    visibilityState: "visible",
    hasFocus: () => true,
  });
  const res = await runPageJs(
    chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.deepEqual(res.rect, { x: 100, y: 50, width: 20, height: 10 });
  assert.equal(res.visibilityState, "visible");
  assert.equal(res.hasFocus, true);
  // The lookup itself is unchanged: button found, never clicked.
  assert.equal(refs.btn.clicked, false);
});

test("R21 item 2 phase 1: a page without the tab-state APIs reports nulls, not a throw", async () => {
  const { doc, location } = makePhase1Document();
  const res = await runPageJs(
    chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal("visibilityState" in res, true);
  assert.equal(res.visibilityState, null);
  assert.equal("hasFocus" in res, true);
  assert.equal(res.hasFocus, null);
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
  const activateCalls = [];
  const driver = {
    activateCalls,
    openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }),
    activateTab: async (cdpArg, targetId) => {
      events.push("activate");
      activateCalls.push({ cdpArg, targetId });
      if (activateThrows) throw new Error("Target.activateTarget failed");
      return { targetId, activated: true };
    },
    dispatchTrustedClick: async () => { events.push("click"); },
  };
  return driver;
}

test("R21 item 2 del: activateTab runs once between phase 1 and the trusted click", async () => {
  const events = [];
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: { success: true, verified: "route_changed" },
  }, events);
  const driver = recordingDriver(events);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true, menuOpenMs: null });
  // R22 item 1: two settle probes (stable rect) before phase 1.
  assert.deepEqual(events, ["settle", "settle", "phase1", "activate", "clickpoint", "click", "phase2"]);
  // Exactly once, on the delete tab, with the (cdp, targetId) signature.
  assert.equal(driver.activateCalls.length, 1);
  assert.equal(driver.activateCalls[0].cdpArg, cdp);
  assert.equal(driver.activateCalls[0].targetId, "tab-1");
});

test("R21 item 2 del: activateTab throwing does not stop the delete", async () => {
  const events = [];
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: { success: true, verified: "route_changed" },
  }, events);
  const driver = recordingDriver(events, { activateThrows: true });
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true, menuOpenMs: null });
  // The click still went ahead and phase 2 still ran.
  // R22 item 1: two settle probes (stable rect) before phase 1.
  assert.deepEqual(events, ["settle", "settle", "phase1", "activate", "clickpoint", "click", "phase2"]);
});

test("R21 item 2 del: a driver without activateTab still deletes (old mocks)", async () => {
  const events = [];
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: { success: true, verified: "route_changed" },
  }, events);
  const driver = {
    openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }),
    dispatchTrustedClick: async () => { events.push("click"); },
  };
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true, menuOpenMs: null });
  // R22 item 1: two settle probes (stable rect) before phase 1.
  assert.deepEqual(events, ["settle", "settle", "phase1", "clickpoint", "click", "phase2"]);
});

test("R21 item 2 del: phase 2 failure carries the phase-1 tab state in diagnostics", async () => {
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
  // The phase-2 diagnostics are kept, and the pre-click tab state joins them.
  assert.equal(res.diagnostics.waitedMs, 5000);
  assert.equal(res.diagnostics.detail, "按钮已点击但无可见菜单");
  assert.equal(res.diagnostics.visibilityState, "hidden");
  assert.equal(res.diagnostics.hasFocus, false);
  // R22 item 1: two settle probes (stable rect) before phase 1.
  assert.deepEqual(cdp.calls, ["settle", "settle", "phase1", "clickpoint", "phase2"]);
});

test("R21 item 2 del: phase 1 button-not-found with tab state returns it in diagnostics", async () => {
  const events = [];
  const cdp = scriptedCdp({
    phase1: {
      success: false,
      reason: "session_menu_button_not_found",
      visibilityState: "visible",
      hasFocus: true,
    },
    legacy: { success: true },
    // R22 item 1: the button is absent from the start, so the settle
    // never sees it either (no settle diagnostics are minted).
    settle: null,
  }, events);
  const driver = recordingDriver(events);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "session_menu_button_not_found");
  assert.equal(res.diagnostics.visibilityState, "visible");
  assert.equal(res.diagnostics.hasFocus, true);
  // No activation and no click: the button was never found.
  // 11 fruitless settle probes, then phase 1 failing closed as before.
  assert.equal(events.filter((e) => e === "settle").length, 11);
  assert.equal(events[11], "phase1");
  assert.equal(driver.activateCalls.length, 0);
});

test("R21 item 2 del: a phase 2 evaluate throw still reports the pre-click tab state", async () => {
  const cdp = {
    send: async (method, params = {}) => {
      if (method !== "Runtime.evaluate") return {};
      const expr = String(params?.expression || "");
      if (expr.includes("delete_pre_click_token_missing")) throw new Error("session_detached");
      if (expr.includes("menuButton: {")) return { result: { value: PHASE1_OK } };
      return { result: { value: { success: false, reason: "unexpected" } } };
    },
  };
  const driver = recordingDriver([]);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "session_detached");
  assert.equal(res.diagnostics.visibilityState, "hidden");
  assert.equal(res.diagnostics.hasFocus, false);
});

test("R21 item 2 del: a failure without any tab state adds no diagnostics key", async () => {
  const phase1NoState = {
    success: true,
    rect: { x: 100, y: 50, width: 20, height: 10 },
    menuButton: { tag: "BUTTON", ariaLabel: "聊天操作", text: "" },
    preClickMenuToken: "wfa-test-token-1",
  };
  const cdp = scriptedCdp({
    phase1: phase1NoState,
    phase2: { success: false, reason: "delete_menu_not_opened" },
    // R22 item 1: the settle never sees the button (it appears only after
    // the settle window, in time for phase 1's longer waits), so no settle
    // diagnostics are minted either — nothing anywhere, no key.
    settle: null,
  });
  const driver = recordingDriver([]);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_not_opened");
  assert.equal("diagnostics" in res, false);
});
