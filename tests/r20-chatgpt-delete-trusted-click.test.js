import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import { makeDeleteConversation } from "../src/engines/cdp-cleanup.js";

// ---------------------------------------------------------------------------
// R20 item 2 — ChatGPT 删除: 可信 CDP 鼠标点击 (两阶段拆分).
// R19 live (target a5fb416): the full synthetic pointer/mouse sequence
// still did not open the Radix menu (delete_menu_not_opened, single
// provider and fan-out alike) — synthetic events, however complete, do
// not trigger it. The trusted CDP mouse click is the only interaction
// verified to open it (same as the submit path, r15). So the delete flow
// is split: phase 1 (buildDeleteMenuButtonJs) finds the menu button with
// the legacy lookup and returns its rect without clicking; the driver
// (cdp-cleanup del) dispatches the trusted click on the rect centre;
// phase 2 (buildDeleteMenuPollJs) runs the legacy menu poll / delete-item
// click / confirm / verify unchanged. The legacy single evaluate
// (buildDeleteConversationJs) stays as the fallback: adapters without
// the two-phase functions, and a throwing trusted click, both fall back
// to it. Menus visible before the click are excluded by a per-run token
// stamped on the node in phase 1 (the old preVisibleMenus Set cannot
// cross two evaluates).
// No test here touches a live browser.
// ---------------------------------------------------------------------------

// --- Minimal fake DOM (adapted from tests/r19-chatgpt-delete-click.test.js) ---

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

function makeNode({ tag = "DIV", attrs = {}, text = "", visible = true, rect = null, children = [], onClick = null, onDispatch = null } = {}) {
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
    onDispatch,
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
    click() {
      el.clicked = true;
      if (onClick) onClick();
    },
    dispatchEvent(ev) {
      let n = el;
      while (n) {
        if (typeof n.onDispatch === "function") n.onDispatch(ev);
        if (!ev || !ev.bubbles) break;
        n = n.parentElement;
      }
      return true;
    },
  };
  for (const child of children) {
    child.parentElement = el;
    el.children.push(child);
  }
  return el;
}

function makeWindow() {
  class FakeMouseEvent {
    constructor(type, init) {
      this.type = type;
      this.bubbles = Boolean(init && init.bubbles);
      this.cancelable = Boolean(init && init.cancelable);
      this.view = init ? init.view : null;
      this.clientX = init ? init.clientX : 0;
      this.clientY = init ? init.clientY : 0;
      this.ctor = "MouseEvent";
    }
  }
  class FakePointerEvent extends FakeMouseEvent {
    constructor(type, init) {
      super(type, init);
      this.ctor = "PointerEvent";
    }
  }
  return {
    getComputedStyle: (el) => {
      let n = el;
      while (n) {
        if (!n.visible) return { display: "none", visibility: "hidden", opacity: "0" };
        n = n.parentElement;
      }
      return { display: "block", visibility: "visible", opacity: "1" };
    },
    MouseEvent: FakeMouseEvent,
    PointerEvent: FakePointerEvent,
  };
}

function runPageJs(js, doc, location, window) {
  return new Function("document", "location", "window", `"use strict"; return (${js});`)(doc, location, window);
}

const TARGET_URL = "https://chatgpt.com/c/target-1";
const ITEM_CLASS = "no-drag rounded-xl text-start select-none itemBase";
const DELETE_TEXTS = new Set(["删除", "Delete", "删除聊天", "Delete chat"]);

const REAL_ITEMS = [
  { tag: "BUTTON", role: "button", text: "置顶 P", cls: ITEM_CLASS },
  { tag: "BUTTON", role: "button", text: "重命名 R", cls: ITEM_CLASS },
  { tag: "BUTTON", role: "button", text: "分享", cls: ITEM_CLASS },
  { tag: "BUTTON", role: "button", text: "锁定", cls: ITEM_CLASS },
  { tag: "BUTTON", role: "button", text: "移至项目", cls: ITEM_CLASS },
  { tag: "BUTTON", role: "button", text: "归档 A", cls: ITEM_CLASS },
  { tag: "BUTTON", role: "button", text: "删除", cls: ITEM_CLASS },
];

function makeItemNode(spec) {
  const attrs = {};
  if (spec.role) attrs.role = spec.role;
  if (spec.cls) attrs.class = spec.cls;
  return makeNode({ tag: spec.tag, attrs, text: spec.text });
}

// Sidebar (row layout) + menu + confirm dialog. The menu opens ONLY when
// the driver-equivalent action opens it — a bare .click() on the button
// does nothing (the r19 Radix shape). `staleMenu: true` adds a second,
// already-visible menu (another session's) after the current one in
// document order: without the per-run token exclusion the poll would
// take its delete item (last in document order wins).
function makeDeleteDocument({ buttonRect = { left: 100, top: 50, width: 20, height: 10 }, staleMenu = false } = {}) {
  const location = { pathname: "/c/target-1" };
  const state = { staleDeleteClicked: false };
  const confirmDialog = makeNode({
    tag: "DIV", attrs: { role: "dialog", "aria-modal": "true" }, visible: false,
    text: "删除聊天\n确定要删除这个聊天吗？",
    children: [
      makeNode({ tag: "BUTTON", text: "取消" }),
      makeNode({
        tag: "BUTTON", text: "删除聊天",
        onClick: () => { location.pathname = "/"; },
      }),
    ],
  });
  const currentItemNodes = REAL_ITEMS.map(makeItemNode);
  const menuCurrent = makeNode({
    tag: "DIV",
    attrs: { role: "menu", class: "flex max-h-[min(350px,calc(100dvh_-_16px))] flex-col overflow-y-auto" },
    visible: false,
    children: currentItemNodes,
  });
  for (const it of currentItemNodes) {
    if (DELETE_TEXTS.has(it.innerText.split("\n")[0].trim())) {
      it.click = () => { it.clicked = true; confirmDialog.visible = true; };
    }
  }
  const btnCurrent = makeNode({
    tag: "BUTTON", attrs: { "aria-label": "聊天操作" }, visible: true, rect: buttonRect,
    onClick: () => { btnCurrent.clicked = true; },
  });
  const linkCurrent = makeNode({
    tag: "A", attrs: { href: "/c/target-1", "aria-current": "page" }, text: "Current chat",
  });
  const rowCurrent = makeNode({
    tag: "DIV", children: [makeNode({ tag: "DIV", children: [linkCurrent] }), btnCurrent],
  });
  const nav = makeNode({ tag: "NAV", children: [rowCurrent] });
  const bodyChildren = [nav, menuCurrent];
  let staleMenuNode = null;
  let staleItems = [];
  if (staleMenu) {
    staleItems = REAL_ITEMS.map(makeItemNode);
    staleMenuNode = makeNode({
      tag: "DIV", attrs: { role: "menu", class: "stale-menu" }, visible: true, children: staleItems,
    });
    for (const it of staleItems) {
      if (DELETE_TEXTS.has(it.innerText.split("\n")[0].trim())) {
        it.click = () => { state.staleDeleteClicked = true; confirmDialog.visible = true; };
      }
    }
    bodyChildren.push(staleMenuNode);
  }
  bodyChildren.push(confirmDialog);
  const body = makeNode({ tag: "BODY", text: "", children: bodyChildren });
  const doc = {
    title: "Current chat - ChatGPT",
    body,
    querySelectorAll: (selector) => findAll(body, selector),
    querySelector: (selector) => findAll(body, selector)[0] || null,
  };
  return {
    doc, location,
    refs: { btnCurrent, menuCurrent, staleMenuNode, confirmDialog, currentItems: currentItemNodes, staleItems, state },
  };
}

// Mock CDP that really evaluates the adapter JS against the fake DOM.
function evaluatingCdp(doc, location, win) {
  return {
    send: async (method, params = {}) => {
      if (method !== "Runtime.evaluate") return {};
      const value = await runPageJs(params.expression, doc, location, win);
      return { result: { value } };
    },
  };
}

// Scripted mock CDP: answers each delete script by content markers.
// R22 item 1: the settle probe ("settle probe") is answered with a stable
// rect by default, so del's settle ends after two probes; pass settle: null
// to model a button the settle never sees (the mock then falls back to the
// unexpected-script value, which del treats as no rect).
function scriptedCdp({ phase1 = null, phase2 = null, legacy = null, settle = { success: true, rect: { x: 100, y: 50, width: 20, height: 10 } }, clickpoint = null } = {}) {
  const calls = [];
  const cdp = {
    calls,
    send: async (method, params = {}) => {
      if (method !== "Runtime.evaluate") return {};
      const expr = String(params?.expression || "");
      let kind = "unknown";
      let value = null;
      if (expr.includes("settle probe")) { kind = "settle"; value = settle; }
      // R26 item 1: the click-point probe ("click point:
      // elementFromPoint") is answered with the scripted value (default:
      // a failure, i.e. no click-point data — del treats it as no
      // signal, so the r20 expectations only gain the call itself).
      else if (expr.includes("click point: elementFromPoint")) { kind = "clickpoint"; value = clickpoint; }
      else if (expr.includes("delete_pre_click_token_missing")) { kind = "phase2"; value = phase2; }
      else if (expr.includes("menuButton: {")) { kind = "phase1"; value = phase1; }
      else if (expr.includes("clickButton(menuBtn)")) { kind = "legacy"; value = legacy; }
      calls.push(kind);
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
};

// ---------------------------------------------------------------------------
// Phase 1 — buildDeleteMenuButtonJs
// ---------------------------------------------------------------------------

test("R20 item 2 phase 1: returns the button rect and info, and never clicks the button", async () => {
  const { doc, location, refs } = makeDeleteDocument();
  const res = await runPageJs(
    chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.deepEqual(res.rect, { x: 100, y: 50, width: 20, height: 10 });
  assert.equal(res.menuButton.tag, "BUTTON");
  assert.equal(res.menuButton.ariaLabel, "聊天操作");
  assert.equal(typeof res.preClickMenuToken, "string");
  assert.ok(res.preClickMenuToken.startsWith("wfa-"));
  // No click of any kind: the menu stays closed and the button untouched.
  assert.equal(refs.btnCurrent.clicked, false);
  assert.equal(refs.menuCurrent.visible, false);
});

test("R20 item 2 phase 1: stamps menus visible before the click with the run token", async () => {
  const { doc, location, refs } = makeDeleteDocument({ staleMenu: true });
  const res = await runPageJs(
    chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(refs.staleMenuNode.__wfaPreClickMenuToken, res.preClickMenuToken);
  // The not-yet-open current menu is invisible, so it is not stamped.
  assert.equal(refs.menuCurrent.__wfaPreClickMenuToken, undefined);
});

test("R20 item 2 phase 1: button not found keeps the legacy reason", async () => {
  const { doc, location } = makeDeleteDocument();
  // Hide the button: the lookup fails closed exactly like the legacy path.
  doc.querySelectorAll('button[aria-label="聊天操作"]')[0].visible = false;
  const res = await runPageJs(
    chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "session_menu_button_not_found");
});

test("R20 item 2 phase 1: wrong target URL is refused", async () => {
  const { doc, location } = makeDeleteDocument();
  const res = await runPageJs(
    chatgptAdapter.buildDeleteMenuButtonJs("https://chatgpt.com/c/other-9"),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "target_url_mismatch");
});

// ---------------------------------------------------------------------------
// Phase 2 — buildDeleteMenuPollJs
// ---------------------------------------------------------------------------

test("R20 item 2 phase 2: with the menu already open it completes the delete and never touches the button", async () => {
  const { doc, location, refs } = makeDeleteDocument();
  refs.menuCurrent.visible = true;
  const res = await runPageJs(
    chatgptAdapter.buildDeleteMenuPollJs(TARGET_URL, "wfa-test-token-1"),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(refs.currentItems[6].clicked, true);
  assert.equal(refs.btnCurrent.clicked, false);
  assert.equal(location.pathname, "/");
});

test("R20 item 2 phase 2: a stale menu stamped with the run token is skipped, the just-opened menu wins", async () => {
  const { doc, location, refs } = makeDeleteDocument({ staleMenu: true });
  refs.menuCurrent.visible = true;
  refs.staleMenuNode.__wfaPreClickMenuToken = "wfa-test-token-1";
  const res = await runPageJs(
    chatgptAdapter.buildDeleteMenuPollJs(TARGET_URL, "wfa-test-token-1"),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(refs.currentItems[6].clicked, true);
  assert.equal(refs.state.staleDeleteClicked, false);
});

test("R20 item 2 phase 2: no token fails closed instead of risking a stale menu", async () => {
  const { doc, location, refs } = makeDeleteDocument();
  refs.menuCurrent.visible = true;
  const res = await runPageJs(
    chatgptAdapter.buildDeleteMenuPollJs(TARGET_URL, null),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_pre_click_token_missing");
  assert.equal(refs.currentItems[6].clicked, false);
});

test("R20 item 2 phase 2: menu never opens -> delete_menu_not_opened (legacy reason kept)", async () => {
  const { doc, location } = makeDeleteDocument();
  const res = await runPageJs(
    chatgptAdapter.buildDeleteMenuPollJs(TARGET_URL, "wfa-test-token-1", { tag: "BUTTON", ariaLabel: "聊天操作", text: "" }),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_not_opened");
  assert.equal(res.diagnostics.waitedMs, 5000);
  // The diagnostics carry the phase-1 button info (phase 2 has no menuBtn).
  assert.deepEqual(res.diagnostics.menuButton, { tag: "BUTTON", ariaLabel: "聊天操作", text: "" });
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

test("R20 item 2 del: phase 1 -> trusted click at the rect centre -> phase 2 deletes", async () => {
  const { doc, location, refs } = makeDeleteDocument();
  const trustedCalls = [];
  const driver = {
    openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }),
    dispatchTrustedClick: async (_cdp, sessionId, point, opts) => {
      trustedCalls.push({ sessionId, point, opts });
      // The trusted click is what opens the Radix menu on the live page.
      refs.menuCurrent.visible = true;
      return { x: point.x, y: point.y };
    },
  };
  const del = delDeps({ cdp: evaluatingCdp(doc, location, makeWindow()), driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, true);
  // R28 item 2 — the real adapter reports menuSeenAt, so the success
  // carries a real latency: the menu was already visible when the click
  // landed, so it is ~0 ms (same-millisecond clock reads).
  assert.equal(typeof res.menuOpenMs, "number");
  assert.ok(res.menuOpenMs >= 0 && res.menuOpenMs < 5000);
  assert.equal(trustedCalls.length, 1);
  assert.equal(trustedCalls[0].sessionId, "s1");
  // random () => 0.5 puts randomPointInRect exactly on the rect centre.
  assert.deepEqual(trustedCalls[0].point, { x: 110, y: 55 });
  assert.equal(trustedCalls[0].opts.trajectory, "bezier");
  assert.equal(refs.currentItems[6].clicked, true);
  assert.equal(refs.btnCurrent.clicked, false);
  assert.equal(location.pathname, "/");
  assert.equal(del.stats.deletes, 1);
});

test("R20 item 2 del: stale menu present — phase 1 stamps it, phase 2 uses the just-opened menu", async () => {
  const { doc, location, refs } = makeDeleteDocument({ staleMenu: true });
  const driver = {
    openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }),
    dispatchTrustedClick: async () => { refs.menuCurrent.visible = true; },
  };
  const del = delDeps({ cdp: evaluatingCdp(doc, location, makeWindow()), driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, true);
  // R28 item 2 — real adapter, real menuSeenAt: a real latency number.
  assert.equal(typeof res.menuOpenMs, "number");
  assert.ok(res.menuOpenMs >= 0 && res.menuOpenMs < 5000);
  assert.equal(refs.currentItems[6].clicked, true);
  assert.equal(refs.state.staleDeleteClicked, false);
});

test("R20 item 2 del: trusted click throws -> falls back to the legacy single evaluate", async () => {
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    legacy: { success: true, verified: "route_changed" },
  });
  const trustedCalls = [];
  const driver = {
    openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }),
    dispatchTrustedClick: async (_cdp, _sid, point) => {
      trustedCalls.push(point);
      throw new Error("Input.dispatchMouseEvent failed");
    },
  };
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true });
  assert.equal(trustedCalls.length, 1);
  assert.deepEqual(trustedCalls[0], { x: 110, y: 55 });
  // R22 item 1: two settle probes (stable rect) before phase 1.
  // R26 item 1: the click-point probe runs before the click.
  assert.deepEqual(cdp.calls, ["settle", "settle", "phase1", "clickpoint", "legacy"]);
});

test("R20 item 2 del: phase 2 receives the token phase 1 returned", async () => {
  let phase2Expr = null;
  const cdp = {
    send: async (method, params = {}) => {
      if (method !== "Runtime.evaluate") return {};
      const expr = String(params?.expression || "");
      if (expr.includes("delete_pre_click_token_missing")) {
        phase2Expr = expr;
        return { result: { value: { success: true, verified: "route_changed" } } };
      }
      if (expr.includes("menuButton: {")) return { result: { value: PHASE1_OK } };
      return { result: { value: { success: false, reason: "unexpected" } } };
    },
  };
  const trustedPoints = [];
  const driver = {
    openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }),
    dispatchTrustedClick: async (_cdp, _sid, point) => { trustedPoints.push(point); },
  };
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true, menuOpenMs: null });
  assert.ok(phase2Expr && phase2Expr.includes('"wfa-test-token-1"'), "phase 2 must carry the phase-1 token");
  assert.deepEqual(trustedPoints, [{ x: 110, y: 55 }]);
});

test("R20 item 2 del: phase 1 reports button-not-found -> reason returned directly, no click, no legacy run", async () => {
  const cdp = scriptedCdp({
    phase1: { success: false, reason: "session_menu_button_not_found" },
    legacy: { success: true },
    // R22 item 1: the button is absent from the start, so the settle
    // never sees it either (no settle diagnostics are minted).
    settle: null,
  });
  const trustedCalls = [];
  const driver = {
    openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }),
    dispatchTrustedClick: async () => { trustedCalls.push(1); },
  };
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: false, reason: "session_menu_button_not_found", menuOpenMs: null });
  assert.equal(trustedCalls.length, 0);
  // 11 fruitless settle probes, then phase 1 failing closed as before.
  assert.equal(cdp.calls.filter((k) => k === "settle").length, 11);
  assert.equal(cdp.calls[11], "phase1");
});

test("R20 item 2 del: degenerate rect -> no click dispatched, legacy single evaluate runs", async () => {
  const cdp = scriptedCdp({
    phase1: { success: true, rect: { x: 0, y: 0, width: 0, height: 0 }, preClickMenuToken: "wfa-t" },
    legacy: { success: true, verified: "route_changed" },
  });
  const trustedCalls = [];
  const driver = {
    openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }),
    dispatchTrustedClick: async () => { trustedCalls.push(1); },
  };
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true });
  assert.equal(trustedCalls.length, 0);
  // R22 item 1: two settle probes (stable rect) before phase 1.
  assert.deepEqual(cdp.calls, ["settle", "settle", "phase1", "legacy"]);
});

test("R20 item 2 del: adapter without the two-phase functions takes the legacy path (trusted click never called)", async () => {
  const cdp = scriptedCdp({
    legacy: { success: true, verified: "route_changed" },
  });
  const trustedCalls = [];
  const driver = {
    openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }),
    dispatchTrustedClick: async () => { trustedCalls.push(1); },
  };
  // Gemini shape: only buildDeleteConversationJs, no phase functions.
  const geminiLike = { buildDeleteConversationJs: chatgptAdapter.buildDeleteConversationJs };
  const del = delDeps({ cdp, driver, adapters: { chatgpt: geminiLike } });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true });
  assert.equal(trustedCalls.length, 0);
  assert.deepEqual(cdp.calls, ["legacy"]);
});

test("R20 item 2 del: driver without dispatchTrustedClick takes the legacy path", async () => {
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    legacy: { success: true, verified: "route_changed" },
  });
  const driver = { openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }) };
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: true });
  // Phase 1 is never evaluated: without a trusted-click implementation
  // there is no two-phase path to run.
  assert.deepEqual(cdp.calls, ["legacy"]);
});

test("R20 item 2 del: phase 2 failure is reported with its reason and diagnostics", async () => {
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: {
      success: false,
      reason: "delete_menu_not_opened",
      diagnostics: { detail: "按钮已点击但无可见菜单", waitedMs: 5000 },
    },
  });
  const driver = {
    openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }),
    dispatchTrustedClick: async () => {},
  };
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_not_opened");
  assert.equal(res.diagnostics.waitedMs, 5000);
  // R22 item 1: two settle probes (stable rect) before phase 1.
  // R26 item 1: the click-point probe runs before the click.
  assert.deepEqual(cdp.calls, ["settle", "settle", "phase1", "clickpoint", "phase2"]);
});

test("R20 item 2: the two-phase functions exist on the ChatGPT adapter only as an addition — legacy builder kept", () => {
  assert.equal(typeof chatgptAdapter.buildDeleteMenuButtonJs, "function");
  assert.equal(typeof chatgptAdapter.buildDeleteMenuPollJs, "function");
  assert.equal(typeof chatgptAdapter.buildDeleteConversationJs, "function");
  // The legacy builder still contains the synthetic click sequence (the
  // fallback) and the shared lookup; the two-phase builders share it.
  assert.ok(chatgptAdapter.buildDeleteConversationJs(TARGET_URL).includes("clickButton(menuBtn)"));
  assert.ok(chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL).includes("preClickMenuToken"));
  assert.ok(chatgptAdapter.buildDeleteMenuPollJs(TARGET_URL, "wfa-t").includes("delete_pre_click_token_missing"));
});
