import test from "node:test";
import assert from "node:assert/strict";
import * as claudeAdapter from "../src/browser/adapters/claude.js";
import { makeDeleteConversation } from "../src/engines/cdp-cleanup.js";

// ---------------------------------------------------------------------------
// R41/item 2 — the Delete item is clicked with a trusted CDP click, not a
// synthetic deleteItem.click(). R40 live proved the synthetic click
// closes the Radix menu without opening the dialog (both sessions:
// confirm_dialog_not_opened, menuOpenMs 449/223, deleteState all zeros
// afterwards) — the same class as the R19 ChatGPT lesson. The fix splits
// phase 2: buildDeleteMenuItemJs locates the item and reports its rect
// (never clicks), the del hovers + dwells + dispatches the trusted click
// at the rect centre, and buildDeleteConfirmJs waits for the dialog,
// confirms and verifies. The old single phase 2 (buildDeleteMenuPollJs,
// synthetic item click) is kept as the fallback for a degenerate item
// rect. The fake DOM below models the R40 live shape: a synthetic item
// click closes the menu and opens nothing; only a trusted click on the
// item opens the dialog. No test here touches a live browser.
// ---------------------------------------------------------------------------

// Minimal fake DOM (same shape as the r38/r40 harness): supports tag +
// [attr="v"] / [attr^="v"] / [attr*="v"] / [attr] selectors, comma
// groups, and descendant queries scoped to a node. Visibility is
// per-node (ancestors included in getComputedStyle, like a real
// browser). Nodes carry their own rect (the item sits below the button)
// and a :hover flag the mock driver sets via moveMouseTo.

function matchAttrPart(el, part) {
  const m = part.match(/^([^\]=*^]+)(\*?=|\^=|=)?(?:"([^"]*)")?$/);
  if (!m) return false;
  const [, name, op, value] = m;
  const actual = el.getAttribute(name);
  if (op === undefined) return actual !== null;
  if (actual === null) return false;
  if (op === "=") return actual === value;
  if (op === "^=") return actual.startsWith(value);
  if (op === "*=") return actual.includes(value);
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
  const parts = [...rest.matchAll(/\[([^\]]+)\]/g)].map((x) => x[1]);
  if (rest.replace(/\[[^\]]+\]/g, "").trim() !== "") return false;
  return parts.every((p) => matchAttrPart(el, p));
}

function matchesSelector(el, selector) {
  return String(selector).split(",").some((g) => matchGroup(el, g));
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

function makeNode({ tag = "DIV", attrs = {}, text = "", visible = true, children = [], onClick = null, rect = null } = {}) {
  let shown = visible;
  const el = {
    tagName: tag.toUpperCase(),
    className: attrs.class || "",
    innerText: text,
    textContent: text,
    isConnected: true,
    parentElement: null,
    children: [],
    clicked: false,
    hovered: false,
    get visible() { return shown; },
    set visible(v) { shown = v; },
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
    getBoundingClientRect: () => {
      let n = el;
      while (n) {
        if (!n.visible) return { left: 0, top: 0, width: 0, height: 0 };
        n = n.parentElement;
      }
      return rect || { left: 0, top: 0, width: 24, height: 24 };
    },
    querySelectorAll: (selector) => findAll(el, selector),
    querySelector: (selector) => findAll(el, selector)[0] || null,
    matches: (selector) => (selector === ":hover" ? Boolean(el.hovered) : false),
    onClick: onClick || null,
    click() {
      el.clicked = true;
      if (typeof el.onClick === "function") el.onClick();
    },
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

const TARGET_URL = "https://claude.ai/chat/16d42aeb-c12f-4005-a84f-d67e1c0bc574";
const TARGET_PATH = "/chat/16d42aeb-c12f-4005-a84f-d67e1c0bc574";

// Live-shape Claude sidebar: link + menu button in the 1st ancestor
// (DIV.group.hit-row); menu + confirm dialog hidden until clicked.
// - syntheticOpensMenu:false — the synthetic menuBtn.click() does NOT
//   open the Radix menu (the R39 live behaviour); only a trusted click
//   (the test, or the del) opens it.
// - syntheticItemOpensDialog:false (default, the R40 live shape) — a
//   synthetic menuItem.click() closes the menu and opens NO dialog;
//   true restores the r40 model where it opens the dialog.
// - foreignMenu:true — another session's menu is already open and
//   visible, with its own Delete item (must never be clicked).
// - itemText — the menu item's first line (default "删除").
function makeClaudeDocument({
  buttonLabel = "Reply with exact text 的更多选项",
  dialogText = "删除 1 个会话？这 1 个会话将被永久删除。此操作无法撤销。",
  confirmLabel = "删除",
  syntheticOpensMenu = true,
  syntheticItemOpensDialog = false,
  foreignMenu = false,
  itemText = "删除",
} = {}) {
  const location = { pathname: TARGET_PATH };
  const state = { foreignDeleteClicked: false };
  const menuItem = makeNode({
    tag: "DIV", attrs: { role: "menuitem", "aria-label": "" },
    text: `${itemText}\nD`, visible: false,
    rect: { left: 0, top: 100, width: 24, height: 24 },
  });
  const menu = makeNode({
    tag: "DIV", attrs: { class: "group/menu-popup" },
    children: [menuItem], visible: false,
  });
  const cancelBtn = makeNode({ tag: "BUTTON", text: "取消", visible: false });
  const confirmBtn = makeNode({
    tag: "BUTTON", text: confirmLabel, visible: false,
    onClick: () => { location.pathname = "/"; },
  });
  const dialog = makeNode({
    tag: "DIV", attrs: { role: "dialog", "aria-modal": "true", class: "cds-dialog-regions" },
    text: dialogText + "取消" + confirmLabel,
    children: [cancelBtn, confirmBtn], visible: false,
  });
  const menuBtn = makeNode({
    tag: "BUTTON", attrs: { "aria-label": buttonLabel, class: "cds-reset group/btn" },
    visible: true,
    onClick: syntheticOpensMenu ? () => { menu.visible = true; menuItem.visible = true; } : null,
  });
  // R40 live shape: the synthetic click closes the menu and opens
  // nothing (the dialog never appears); only a trusted click on the
  // item opens it (modelled by the test's mock driver, not here).
  menuItem.onClick = syntheticItemOpensDialog
    ? () => { dialog.visible = true; cancelBtn.visible = true; confirmBtn.visible = true; }
    : () => { menu.visible = false; menuItem.visible = false; };
  const link = makeNode({
    tag: "A", attrs: { href: TARGET_PATH, "aria-current": "page" },
    text: "Reply with exact text", visible: true,
  });
  const hitRow = makeNode({
    tag: "DIV", attrs: { class: "group hit-row" },
    children: [link, menuBtn],
  });
  const nav = makeNode({ tag: "NAV", children: [hitRow] });
  const bodyChildren = [nav, menu, dialog];
  let foreignMenuNode = null;
  let foreignItem = null;
  if (foreignMenu) {
    foreignItem = makeNode({
      tag: "DIV", attrs: { role: "menuitem" }, text: "删除\nD", visible: true,
      onClick: () => { state.foreignDeleteClicked = true; },
    });
    foreignMenuNode = makeNode({
      tag: "DIV", attrs: { class: "group/menu-popup" },
      children: [foreignItem], visible: true,
    });
    bodyChildren.push(foreignMenuNode);
  }
  const body = makeNode({ tag: "BODY", text: "", children: bodyChildren });
  const doc = {
    title: "Reply with exact text - Claude",
    body,
    readyState: "interactive",
    querySelectorAll: (selector) => findAll(body, selector),
    querySelector: (selector) => findAll(body, selector)[0] || null,
  };
  // Hover tracking for the mock driver's moveMouseTo: the node whose
  // rect contains the point becomes :hover, all others lose it.
  const hoverAt = (point) => {
    const all = [];
    const walk = (el) => {
      all.push(el);
      for (const child of el.children) walk(child);
    };
    walk(body);
    for (const node of all) {
      const r = node.getBoundingClientRect();
      node.hovered = r.width > 0 && r.height > 0
        && point.x >= (r.x ?? r.left ?? 0) && point.x < (r.x ?? r.left ?? 0) + r.width
        && point.y >= (r.y ?? r.top ?? 0) && point.y < (r.y ?? r.top ?? 0) + r.height;
    }
  };
  return { doc, location, link, menuBtn, menu, menuItem, dialog, cancelBtn, confirmBtn, foreignMenuNode, foreignItem, state, hoverAt };
}

function runPageJs(js, doc, location, window) {
  return new Function("document", "location", "window", `"use strict"; return (${js});`)(doc, location, window);
}

function evaluatingCdp(doc, location, win) {
  return {
    send: async (method, params = {}) => {
      if (method !== "Runtime.evaluate") return {};
      const value = await runPageJs(params.expression, doc, location, win);
      return { result: { value } };
    },
  };
}

function delDeps({ cdp, driver, adapters, random = () => 0.5 } = {}) {
  return makeDeleteConversation({
    cdp,
    driver: driver ?? { openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }) },
    adapters: adapters ?? { claude: claudeAdapter },
    sleep: async () => {},
    random,
  });
}

const TOKEN = "wfa-test-token-1";
const MENU_BUTTON = { tag: "BUTTON", ariaLabel: "Reply with exact text 的更多选项", text: "" };

// Mock driver for the del tests: a trusted click routes by point — the
// button rect opens the menu, the item rect opens the dialog (and
// closes the menu, as Radix does on select). moveMouseTo updates the
// fake :hover state so the item hover check can read it.
function makeDelDriver(refs, { trustedClickThrowsAt = null } = {}) {
  const trustedCalls = [];
  const driver = {
    openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }),
    moveMouseTo: async (_cdp, _sessionId, point) => {
      refs.hoverAt(point);
      return { x: point.x, y: point.y };
    },
    dispatchTrustedClick: async (_cdp, sessionId, point, opts) => {
      trustedCalls.push({ sessionId, point, opts });
      if (trustedClickThrowsAt !== null && trustedCalls.length === trustedClickThrowsAt) {
        throw new Error("trusted click unavailable");
      }
      if (point.y >= 100) {
        refs.menu.visible = false;
        refs.menuItem.visible = false;
        refs.dialog.visible = true;
        refs.cancelBtn.visible = true;
        refs.confirmBtn.visible = true;
      } else {
        refs.menu.visible = true;
        refs.menuItem.visible = true;
      }
      return { x: point.x, y: point.y };
    },
  };
  return { driver, trustedCalls };
}

// ---------------------------------------------------------------------------
// Phase 2a — buildDeleteMenuItemJs (locates, never clicks)
// ---------------------------------------------------------------------------

test("R41/item 2 phase 2a: with the menu open it returns the item rect and never clicks", async () => {
  const { doc, location, menu, menuItem } = makeClaudeDocument();
  menu.visible = true;
  menuItem.visible = true;
  const res = await runPageJs(claudeAdapter.buildDeleteMenuItemJs(TARGET_URL, TOKEN, MENU_BUTTON), doc, location, makeWindow());
  assert.equal(res.success, true);
  assert.deepEqual(res.rect, { x: 0, y: 100, width: 24, height: 24 });
  assert.equal(res.menuItem.tag, "DIV");
  assert.equal(typeof res.menuSeenAt, "number");
  assert.equal(res.hovered, false, "the mouse has not moved to the item yet");
  assert.equal(menuItem.clicked, false, "phase 2a must never click the item");
  assert.equal(menu.visible, true, "phase 2a must leave the menu open");
});

test("R41/item 2 phase 2a: menu never opens -> delete_menu_not_opened with deleteState (the R40 live shape)", async () => {
  const { doc, location } = makeClaudeDocument({ syntheticOpensMenu: false });
  const res = await runPageJs(claudeAdapter.buildDeleteMenuItemJs(TARGET_URL, TOKEN, MENU_BUTTON), doc, location, makeWindow());
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_not_opened");
  assert.equal(res.menuSeenAt, null);
  assert.equal(res.diagnostics.deleteState.menuOpen, false);
  assert.equal(res.diagnostics.deleteState.menuItemCount, 0);
});

test("R41/item 2 phase 2a: menu open but no Delete item -> delete_menu_item_not_found with the items listed", async () => {
  const { doc, location, menu, menuItem } = makeClaudeDocument({ itemText: "重命名" });
  menu.visible = true;
  menuItem.visible = true;
  const res = await runPageJs(claudeAdapter.buildDeleteMenuItemJs(TARGET_URL, TOKEN, MENU_BUTTON), doc, location, makeWindow());
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_item_not_found");
  assert.equal(typeof res.menuSeenAt, "number");
  assert.deepEqual(res.diagnostics.seenMenuItems, [["重命名"]]);
  assert.equal(menuItem.clicked, false);
});

test("R41/item 2 phase 2a: a stale menu stamped with the run token is skipped, the just-opened menu wins", async () => {
  const { doc, location, menu, menuItem, state } = makeClaudeDocument({ foreignMenu: true });
  const phase1 = await runPageJs(claudeAdapter.buildDeleteMenuButtonJs(TARGET_URL), doc, location, makeWindow());
  assert.equal(phase1.success, true);
  menu.visible = true;
  menuItem.visible = true;
  const res = await runPageJs(
    claudeAdapter.buildDeleteMenuItemJs(TARGET_URL, phase1.preClickMenuToken, phase1.menuButton),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.deepEqual(res.rect, { x: 0, y: 100, width: 24, height: 24 });
  assert.equal(menuItem.clicked, false);
  assert.equal(state.foreignDeleteClicked, false);
});

test("R41/item 2 phase 2a: no token fails closed instead of risking a stale menu", async () => {
  const { doc, location, menu, menuItem } = makeClaudeDocument();
  menu.visible = true;
  menuItem.visible = true;
  const res = await runPageJs(claudeAdapter.buildDeleteMenuItemJs(TARGET_URL, null, MENU_BUTTON), doc, location, makeWindow());
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_token_missing");
  assert.equal(menuItem.clicked, false);
});

// ---------------------------------------------------------------------------
// Phase 2b — buildDeleteConfirmJs
// ---------------------------------------------------------------------------

test("R41/item 2 phase 2b: with the dialog open it confirms and verifies the delete", async () => {
  const { doc, location, dialog, confirmBtn } = makeClaudeDocument();
  dialog.visible = true;
  confirmBtn.visible = true;
  const res = await runPageJs(claudeAdapter.buildDeleteConfirmJs(TARGET_URL, MENU_BUTTON), doc, location, makeWindow());
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(confirmBtn.clicked, true);
  assert.equal(location.pathname, "/");
});

test("R41/item 2 phase 2b: dialog never opens -> confirm_dialog_not_opened with deleteState", async () => {
  const { doc, location } = makeClaudeDocument();
  const res = await runPageJs(claudeAdapter.buildDeleteConfirmJs(TARGET_URL, MENU_BUTTON), doc, location, makeWindow());
  assert.equal(res.success, false);
  assert.equal(res.reason, "confirm_dialog_not_opened");
  assert.equal(res.diagnostics.deleteState.dialogCount, 0);
});

test("R41/item 2 phase 2b: dialog opens but no button matches -> confirm_button_not_found with the buttons listed", async () => {
  const { doc, location, dialog, cancelBtn, confirmBtn } = makeClaudeDocument({ confirmLabel: "确认" });
  dialog.visible = true;
  cancelBtn.visible = true;
  confirmBtn.visible = true;
  const res = await runPageJs(claudeAdapter.buildDeleteConfirmJs(TARGET_URL, MENU_BUTTON), doc, location, makeWindow());
  assert.equal(res.success, false);
  assert.equal(res.reason, "confirm_button_not_found");
  assert.equal(res.diagnostics.deleteState.dialogCount, 1);
  assert.deepEqual(res.diagnostics.deleteState.dialogButtonLabels, ["取消", "确认"]);
});

// ---------------------------------------------------------------------------
// Item hover check — buildDeleteMenuItemHoverCheckJs
// ---------------------------------------------------------------------------

test("R41/item 2 hover check: hovered item reads true, unhovered reads false, closed menu reads null", async () => {
  const built = makeClaudeDocument();
  const { doc, location, menu, menuItem } = built;
  menu.visible = true;
  menuItem.visible = true;
  const before = await runPageJs(
    claudeAdapter.buildDeleteMenuItemHoverCheckJs(TARGET_URL, TOKEN), doc, location, makeWindow(),
  );
  assert.equal(before.success, true);
  assert.equal(before.hovered, false);
  built.hoverAt({ x: 12, y: 112 });
  const after = await runPageJs(
    claudeAdapter.buildDeleteMenuItemHoverCheckJs(TARGET_URL, TOKEN), doc, location, makeWindow(),
  );
  assert.equal(after.success, true);
  assert.equal(after.hovered, true);
  menu.visible = false;
  menuItem.visible = false;
  const closed = await runPageJs(
    claudeAdapter.buildDeleteMenuItemHoverCheckJs(TARGET_URL, TOKEN), doc, location, makeWindow(),
  );
  assert.equal(closed.success, true);
  assert.equal(closed.hovered, null);
});

// ---------------------------------------------------------------------------
// Old code fails the R40 live shape; new code passes it (del level)
// ---------------------------------------------------------------------------

test("R41/item 2 old code: synthetic item click closes the menu but opens no dialog -> confirm_dialog_not_opened (R40 live)", async () => {
  const { doc, location, menu, menuItem } = makeClaudeDocument();
  menu.visible = true;
  menuItem.visible = true;
  const res = await runPageJs(claudeAdapter.buildDeleteMenuPollJs(TARGET_URL, TOKEN, MENU_BUTTON), doc, location, makeWindow());
  assert.equal(res.success, false);
  assert.equal(res.reason, "confirm_dialog_not_opened");
  assert.equal(menuItem.clicked, true, "the old code did click the item — synthetically");
  assert.equal(menu.visible, false, "the synthetic click closed the menu");
  // The R40 live deleteState exactly: menu closed, nothing open.
  assert.equal(res.diagnostics.deleteState.menuOpen, false);
  assert.equal(res.diagnostics.deleteState.menuCount, 0);
  assert.equal(res.diagnostics.deleteState.menuItemCount, 0);
  assert.equal(res.diagnostics.deleteState.dialogCount, 0);
});

test("R41/item 2 del: R40 live shape passes with the trusted item click — two trusted clicks, item never synthetic", async () => {
  const built = makeClaudeDocument({ syntheticOpensMenu: false });
  const { doc, location, refs } = { doc: built.doc, location: built.location, refs: built };
  const { driver, trustedCalls } = makeDelDriver(refs);
  const del = delDeps({ cdp: evaluatingCdp(doc, location, makeWindow()), driver });
  const res = await del({ provider: "claude", conversationUrl: TARGET_URL });
  assert.equal(res.success, true);
  assert.equal(typeof res.menuOpenMs, "number");
  assert.ok(res.menuOpenMs >= 0 && res.menuOpenMs < 5000);
  assert.equal(trustedCalls.length, 2);
  assert.equal(trustedCalls[0].sessionId, "s1");
  // random () => 0.5 puts randomPointInRect exactly on the rect centre.
  assert.deepEqual(trustedCalls[0].point, { x: 12, y: 12 });
  assert.deepEqual(trustedCalls[1].point, { x: 12, y: 112 });
  assert.equal(trustedCalls[0].opts.trajectory, "bezier");
  assert.equal(trustedCalls[1].opts.trajectory, "bezier");
  assert.equal(refs.menuItem.clicked, false, "the item must never be synthetically clicked");
  assert.equal(refs.menuBtn.clicked, false);
  assert.equal(refs.confirmBtn.clicked, true, "the dialog confirm keeps its synthetic click");
  assert.equal(location.pathname, "/");
  assert.equal(del.stats.deletes, 1);
});

test("R41/item 2 del: trusted item click throws -> delete_item_click_failed, never the legacy path", async () => {
  const built = makeClaudeDocument({ syntheticOpensMenu: false });
  const { doc, location, refs } = { doc: built.doc, location: built.location, refs: built };
  // The second trusted click (the item) throws; the first (the button)
  // opened the menu. The legacy path would toggle the menu closed, so
  // the del must fail closed instead of running it.
  const { driver, trustedCalls } = makeDelDriver(refs, { trustedClickThrowsAt: 2 });
  const del = delDeps({ cdp: evaluatingCdp(doc, location, makeWindow()), driver });
  const res = await del({ provider: "claude", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_item_click_failed");
  assert.equal(typeof res.menuOpenMs, "number", "the menu was seen before the throw");
  assert.equal(res.diagnostics.menuItem.tag, "DIV");
  assert.equal(res.diagnostics.hydration.itemHovered, true, "the mouse hovered the item before the click");
  assert.equal(trustedCalls.length, 2);
  assert.equal(refs.menuItem.clicked, false, "the legacy synthetic path must not run");
  assert.equal(location.pathname, TARGET_PATH);
});

test("R41/item 2 del: degenerate item rect falls back to the old phase 2 (synthetic item click)", async () => {
  const built = makeClaudeDocument({ syntheticOpensMenu: false });
  const { doc, location, refs } = { doc: built.doc, location: built.location, refs: built };
  const { driver, trustedCalls } = makeDelDriver(refs);
  // The item locator reports a degenerate (zero-size) rect, so no
  // trusted click has a target; the del falls through to the old
  // phase-2 evaluate, whose synthetic item click fails the live shape.
  const adapters = {
    claude: {
      ...claudeAdapter,
      buildDeleteMenuItemJs: () => `(async () => ({ success: true, rect: { x: 0, y: 100, width: 0, height: 24 }, menuItem: { tag: "DIV" }, menuSeenAt: Date.now(), hovered: false }))()`,
    },
  };
  const del = delDeps({ cdp: evaluatingCdp(doc, location, makeWindow()), driver, adapters });
  const res = await del({ provider: "claude", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "confirm_dialog_not_opened");
  assert.equal(trustedCalls.length, 1, "only the menu-button click went out");
  assert.equal(refs.menuItem.clicked, true, "the fallback used the synthetic item click");
});

test("R41/item 2 del: confirm failure after the trusted item click carries itemHovered=true", async () => {
  const built = makeClaudeDocument({ syntheticOpensMenu: false, confirmLabel: "确认" });
  const { doc, location, refs } = { doc: built.doc, location: built.location, refs: built };
  const { driver } = makeDelDriver(refs);
  const del = delDeps({ cdp: evaluatingCdp(doc, location, makeWindow()), driver });
  const res = await del({ provider: "claude", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "confirm_button_not_found");
  assert.deepEqual(res.diagnostics.deleteState.dialogButtonLabels, ["取消", "确认"]);
  assert.equal(res.diagnostics.hydration.itemHovered, true);
  assert.equal(refs.menuItem.clicked, false);
});

test("R41/item 2: the new delete functions exist alongside the old two-phase builders", () => {
  assert.equal(typeof claudeAdapter.buildDeleteMenuItemJs, "function");
  assert.equal(typeof claudeAdapter.buildDeleteConfirmJs, "function");
  assert.equal(typeof claudeAdapter.buildDeleteMenuItemHoverCheckJs, "function");
  assert.equal(typeof claudeAdapter.buildDeleteMenuButtonJs, "function");
  assert.equal(typeof claudeAdapter.buildDeleteMenuPollJs, "function");
  assert.equal(typeof claudeAdapter.buildDeleteConversationJs, "function");
  assert.ok(claudeAdapter.buildDeleteMenuItemJs(TARGET_URL, "wfa-t").includes("delete_menu_item_not_found"));
  assert.ok(claudeAdapter.buildDeleteConfirmJs(TARGET_URL).includes("confirm_dialog_not_opened"));
  assert.ok(claudeAdapter.buildDeleteMenuItemHoverCheckJs(TARGET_URL, "wfa-t").includes(":hover"));
});
