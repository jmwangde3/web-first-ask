import test from "node:test";
import assert from "node:assert/strict";
import * as claudeAdapter from "../src/browser/adapters/claude.js";
import { makeDeleteConversation } from "../src/engines/cdp-cleanup.js";

// ---------------------------------------------------------------------------
// R42/item 1 — the trusted CDP click on the Delete item STILL does not
// open the confirm dialog (R41 live, all three sessions:
// confirm_dialog_not_opened, menuOpenMs=null, deleteState all zeros,
// itemHovered=true). The item was located, hovered and clicked — the
// click did not miss — so the R40 "synthetic click closes the menu"
// hypothesis is falsified for the trusted click too. What remains is
// the click dispatch itself (a rect that went stale between locate and
// click, or the wrong item) or the dialog detection missing a dialog
// that does appear. This round:
//   (a) the del captures a menu/dialog snapshot IMMEDIATELY after the
//       item click (new buildDeletePostClickSnapshotJs), carried as
//       diagnostics.postClickState — separate from the deleteState
//       read after the 5 s dialog wait;
//   (b) the del re-locates the item right before the click and verifies
//       with elementFromPoint that the topmost element at the click
//       point is the item or its descendant (new
//       buildDeleteMenuItemClickPointJs); a definite "not the item"
//       fails closed with delete_item_click_point_blocked instead of
//       clicking blindly;
//   (c) the dialog finder also accepts the live-captured
//       cds-dialog-regions class (the 2026-11-29 DOM probe captured the
//       class but never a role="dialog" — a role-less dialog would have
//       been invisible to the old finder while the click itself worked);
//   (d) more than one distinct Delete item fails closed with
//       delete_item_ambiguous instead of taking the first/last.
//   (e) the menu-open latency is measured again for the new flow: the
//       confirm object carries no menuSeenAt, so failResult reported
//       menuOpenMs=null for the whole R41 flow (a measurement artifact,
//       not "menu never opened") — phase 2a's sighting is reused now.
// No test here touches a live browser.
// ---------------------------------------------------------------------------

// Minimal fake DOM (same shape as the r38/r40/r41 harness): supports
// tag + [attr="v"] / [attr^="v"] / [attr*="v"] / [attr] selectors,
// comma groups, and descendant queries scoped to a node. Visibility is
// per-node (ancestors included in getComputedStyle, like a real
// browser). Nodes carry their own rect (the item sits below the button)
// and a :hover flag the mock driver sets via moveMouseTo. The doc also
// implements elementFromPoint (last matching node in document order
// wins, i.e. topmost).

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
// Options beyond the r41 harness:
// - dialogRoleless:true — the dialog carries the live class
//   cds-dialog-regions but NO role/aria-modal (the 2026-11-29 probe
//   captured the class, never a role).
// - coverItem:true — an opaque overlay div covering the item rect,
//   later in document order (topmost at the click point).
// - secondMenu:true — a second menu with its own Delete item, hidden
//   until the test/driver shows it (never stamped: it appears after
//   phase 1).
// - wrapMenuInOpenState:true — the menu sits inside a
//   div[data-state="open"] wrapper, so the item is reachable under TWO
//   matching containers (must still count once).
// - shiftItemOnHover:true — hovering the item shifts its rect down
//   100 px (a layout shift between locate and click); hover state is
//   recomputed after the shift, like a real browser.
function makeClaudeDocument({
  buttonLabel = "Reply with exact text 的更多选项",
  dialogText = "删除 1 个会话？这 1 个会话将被永久删除。此操作无法撤销。",
  confirmLabel = "删除",
  syntheticOpensMenu = true,
  syntheticItemOpensDialog = false,
  foreignMenu = false,
  itemText = "删除",
  dialogRoleless = false,
  coverItem = false,
  secondMenu = false,
  wrapMenuInOpenState = false,
  shiftItemOnHover = false,
} = {}) {
  const location = { pathname: TARGET_PATH };
  const state = { foreignDeleteClicked: false };
  const itemRect = { left: 0, top: 100, width: 24, height: 24 };
  const menuItem = makeNode({
    tag: "DIV", attrs: { role: "menuitem", "aria-label": "" },
    text: `${itemText}\nD`, visible: false,
    rect: itemRect,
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
    tag: "DIV",
    attrs: dialogRoleless
      ? { class: "cds-dialog-regions" }
      : { role: "dialog", "aria-modal": "true", class: "cds-dialog-regions" },
    text: dialogText + "取消" + confirmLabel,
    children: [cancelBtn, confirmBtn], visible: false,
  });
  const menuBtn = makeNode({
    tag: "BUTTON", attrs: { "aria-label": buttonLabel, class: "cds-reset group/btn" },
    visible: true,
    onClick: syntheticOpensMenu ? () => { menu.visible = true; menuItem.visible = true; } : null,
  });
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
  const menuHolder = wrapMenuInOpenState
    ? makeNode({ tag: "DIV", attrs: { "data-state": "open" }, children: [menu], visible: true })
    : menu;
  const bodyChildren = [nav, menuHolder, dialog];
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
  let secondMenuNode = null;
  let secondItem = null;
  if (secondMenu) {
    secondItem = makeNode({
      tag: "DIV", attrs: { role: "menuitem" }, text: "删除\nD", visible: false,
      rect: { left: 0, top: 150, width: 24, height: 24 },
    });
    secondMenuNode = makeNode({
      tag: "DIV", attrs: { class: "group/menu-popup" },
      children: [secondItem], visible: false,
    });
    bodyChildren.push(secondMenuNode);
  }
  let overlayNode = null;
  if (coverItem) {
    overlayNode = makeNode({
      tag: "DIV", attrs: { class: "overlay" }, text: "", visible: true,
      rect: { left: 0, top: 100, width: 24, height: 24 },
    });
    bodyChildren.push(overlayNode);
  }
  const body = makeNode({ tag: "BODY", text: "", children: bodyChildren });
  const doc = {
    title: "Reply with exact text - Claude",
    body,
    readyState: "interactive",
    querySelectorAll: (selector) => findAll(body, selector),
    querySelector: (selector) => findAll(body, selector)[0] || null,
    elementFromPoint: (x, y) => {
      let top = null;
      const walk = (el) => {
        for (const child of el.children) {
          const r = child.getBoundingClientRect();
          const rx = r.x ?? r.left ?? 0;
          const ry = r.y ?? r.top ?? 0;
          if (r.width > 0 && r.height > 0 && x >= rx && x < rx + r.width && y >= ry && y < ry + r.height) top = child;
          walk(child);
        }
      };
      walk(body);
      return top;
    },
  };
  // Hover tracking for the mock driver's moveMouseTo: the node whose
  // rect contains the point becomes :hover, all others lose it. With
  // shiftItemOnHover the item moves down 100 px when the mouse arrives
  // on it, and hover is recomputed after the move.
  const hoverAt = (point) => {
    if (shiftItemOnHover) {
      const r = menuItem.getBoundingClientRect();
      const rx = r.x ?? r.left ?? 0;
      const ry = r.y ?? r.top ?? 0;
      if (point.x >= rx && point.x < rx + r.width && point.y >= ry && point.y < ry + r.height) {
        itemRect.top += 100;
      }
    }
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
  return { doc, location, link, menuBtn, menu, menuItem, dialog, cancelBtn, confirmBtn, foreignMenuNode, foreignItem, secondMenuNode, secondItem, overlayNode, state, hoverAt };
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
const ITEM_POINT = { x: 12, y: 112 };

// Mock driver for the del tests: a trusted click routes by point — the
// button rect opens the menu, the item rect closes the menu and (unless
// onItemClick is "nothing", the R41 live shape) opens the dialog.
// moveMouseTo updates the fake :hover state so the item hover check can
// read it. onButtonClickExtra runs after a button click (e.g. to open
// a second menu that phase 1 never stamped).
function makeDelDriver(refs, { trustedClickThrowsAt = null, onItemClick = "dialog", onButtonClickExtra = null } = {}) {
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
        if (onItemClick === "dialog") {
          refs.dialog.visible = true;
          refs.cancelBtn.visible = true;
          refs.confirmBtn.visible = true;
        }
      } else {
        refs.menu.visible = true;
        refs.menuItem.visible = true;
        if (typeof onButtonClickExtra === "function") onButtonClickExtra();
      }
      return { x: point.x, y: point.y };
    },
  };
  return { driver, trustedCalls };
}

// ---------------------------------------------------------------------------
// Click-point verification — buildDeleteMenuItemClickPointJs
// ---------------------------------------------------------------------------

test("R42/item 1 click-point: point on the item verifies, fresh rect returned", async () => {
  const { doc, location, menu, menuItem } = makeClaudeDocument();
  menu.visible = true;
  menuItem.visible = true;
  const res = await runPageJs(
    claudeAdapter.buildDeleteMenuItemClickPointJs(TARGET_URL, TOKEN, ITEM_POINT), doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.isItem, true);
  assert.deepEqual(res.rect, { x: 0, y: 100, width: 24, height: 24 });
  assert.equal(res.topmost.tag, "DIV");
  assert.equal(typeof res.menuSeenAt, "number");
  assert.equal(res.matchedItemCount, 1);
  assert.equal(menuItem.clicked, false, "verification must never click");
});

test("R42/item 1 click-point: point covered by an overlay blocks the click", async () => {
  const { doc, location, menu, menuItem } = makeClaudeDocument({ coverItem: true });
  menu.visible = true;
  menuItem.visible = true;
  const res = await runPageJs(
    claudeAdapter.buildDeleteMenuItemClickPointJs(TARGET_URL, TOKEN, ITEM_POINT), doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_item_click_point_blocked");
  assert.equal(res.diagnostics.topmost.tag, "DIV");
  assert.equal(res.diagnostics.topmost.class, "overlay");
  assert.deepEqual(res.diagnostics.itemRect, { x: 0, y: 100, width: 24, height: 24 });
  assert.deepEqual(res.diagnostics.clickedPoint, ITEM_POINT);
  assert.equal(menuItem.clicked, false);
});

test("R42/item 1 click-point: two Delete items are ambiguous", async () => {
  const { doc, location, menu, menuItem, secondMenuNode, secondItem } = makeClaudeDocument({ secondMenu: true });
  menu.visible = true;
  menuItem.visible = true;
  secondMenuNode.visible = true;
  secondItem.visible = true;
  const res = await runPageJs(
    claudeAdapter.buildDeleteMenuItemClickPointJs(TARGET_URL, TOKEN, ITEM_POINT), doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_item_ambiguous");
  assert.equal(res.diagnostics.matchedItems.length, 2);
  assert.deepEqual(res.diagnostics.seenMenuItems, [["删除"], ["删除"]]);
  assert.equal(menuItem.clicked, false);
  assert.equal(secondItem.clicked, false);
});

test("R42/item 1 click-point: menu closed by re-locate time -> delete_menu_not_opened", async () => {
  const { doc, location } = makeClaudeDocument();
  const res = await runPageJs(
    claudeAdapter.buildDeleteMenuItemClickPointJs(TARGET_URL, TOKEN, ITEM_POINT), doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_not_opened");
  assert.equal(res.diagnostics.deleteState.menuOpen, false);
});

test("R42/item 1 click-point: no elementFromPoint is unverifiable, not a failure", async () => {
  const { doc, location, menu, menuItem } = makeClaudeDocument();
  menu.visible = true;
  menuItem.visible = true;
  delete doc.elementFromPoint;
  const res = await runPageJs(
    claudeAdapter.buildDeleteMenuItemClickPointJs(TARGET_URL, TOKEN, ITEM_POINT), doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.isItem, null);
  assert.equal(res.elementFromPointUnavailable, true);
  assert.deepEqual(res.rect, { x: 0, y: 100, width: 24, height: 24 });
});

// ---------------------------------------------------------------------------
// Phase 2a ambiguity — buildDeleteMenuItemJs
// ---------------------------------------------------------------------------

test("R42/item 1 phase 2a: two Delete items -> delete_item_ambiguous, neither clicked", async () => {
  const { doc, location, menu, menuItem, secondMenuNode, secondItem } = makeClaudeDocument({ secondMenu: true });
  menu.visible = true;
  menuItem.visible = true;
  secondMenuNode.visible = true;
  secondItem.visible = true;
  const res = await runPageJs(claudeAdapter.buildDeleteMenuItemJs(TARGET_URL, TOKEN, MENU_BUTTON), doc, location, makeWindow());
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_item_ambiguous");
  assert.equal(res.diagnostics.matchedItems.length, 2);
  assert.deepEqual(res.diagnostics.seenMenuItems, [["删除"], ["删除"]]);
  assert.equal(menuItem.clicked, false);
  assert.equal(secondItem.clicked, false);
});

test("R42/item 1 phase 2a: one item under two matching containers counts once (no false ambiguous)", async () => {
  const { doc, location, menu, menuItem } = makeClaudeDocument({ wrapMenuInOpenState: true });
  menu.visible = true;
  menuItem.visible = true;
  const res = await runPageJs(claudeAdapter.buildDeleteMenuItemJs(TARGET_URL, TOKEN, MENU_BUTTON), doc, location, makeWindow());
  assert.equal(res.success, true);
  assert.equal(res.matchedItems.length, 1);
  assert.equal(res.matchedItems[0].text, "删除");
  assert.deepEqual(res.rect, { x: 0, y: 100, width: 24, height: 24 });
  assert.equal(menuItem.clicked, false);
});

test("R42/item 1 phase 2a: success now carries matchedItems", async () => {
  const { doc, location, menu, menuItem } = makeClaudeDocument();
  menu.visible = true;
  menuItem.visible = true;
  const res = await runPageJs(claudeAdapter.buildDeleteMenuItemJs(TARGET_URL, TOKEN, MENU_BUTTON), doc, location, makeWindow());
  assert.equal(res.success, true);
  assert.deepEqual(res.matchedItems, [{ text: "删除", rect: { x: 0, y: 100, width: 24, height: 24 } }]);
});

// ---------------------------------------------------------------------------
// Immediate post-click snapshot + role-less dialog detection
// ---------------------------------------------------------------------------

test("R42/item 1 snapshot: menu closed + role-less dialog open right after the click", async () => {
  const built = makeClaudeDocument({ dialogRoleless: true });
  const { doc, location, dialog, cancelBtn, confirmBtn } = built;
  dialog.visible = true;
  cancelBtn.visible = true;
  confirmBtn.visible = true;
  const res = await runPageJs(
    claudeAdapter.buildDeletePostClickSnapshotJs(TARGET_URL, ITEM_POINT), doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.snapshot.menuOpen, false);
  assert.equal(res.snapshot.dialogCount, 1, "the class selector counts the role-less dialog");
  assert.equal(res.snapshot.dialogCandidates.length, 1);
  assert.equal(res.snapshot.dialogCandidates[0].matchesConfirmText, true);
  assert.equal(res.snapshot.confirmDialogFound, true);
  assert.equal(res.snapshot.topmostAtClickPoint, null, "nothing is at the item point once the menu closed");
  assert.deepEqual(res.snapshot.clickedPoint, ITEM_POINT);
  assert.equal(typeof res.snapshot.atMs, "number");
});

test("R42/item 1 snapshot: menu closed + no dialog -> the R41 live shape, captured at click time", async () => {
  const { doc, location } = makeClaudeDocument();
  const res = await runPageJs(
    claudeAdapter.buildDeletePostClickSnapshotJs(TARGET_URL, ITEM_POINT), doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.snapshot.menuOpen, false);
  assert.equal(res.snapshot.dialogCount, 0);
  assert.deepEqual(res.snapshot.dialogCandidates, []);
  assert.equal(res.snapshot.confirmDialogFound, false);
});

test("R42/item 1 confirm: a dialog with the live class but no role is found (the (b) fix)", async () => {
  const { doc, location, dialog, confirmBtn } = makeClaudeDocument({ dialogRoleless: true });
  dialog.visible = true;
  confirmBtn.visible = true;
  const res = await runPageJs(claudeAdapter.buildDeleteConfirmJs(TARGET_URL, MENU_BUTTON), doc, location, makeWindow());
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(confirmBtn.clicked, true);
  assert.equal(location.pathname, "/");
});

// ---------------------------------------------------------------------------
// Del level
// ---------------------------------------------------------------------------

test("R42/item 1 del: R41 live shape now carries the immediate post-click snapshot + a real menuOpenMs", async () => {
  const built = makeClaudeDocument({ syntheticOpensMenu: false });
  const { doc, location, refs } = { doc: built.doc, location: built.location, refs: built };
  const { driver, trustedCalls } = makeDelDriver(refs, { onItemClick: "nothing" });
  const del = delDeps({ cdp: evaluatingCdp(doc, location, makeWindow()), driver });
  const res = await del({ provider: "claude", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "confirm_dialog_not_opened");
  assert.equal(typeof res.menuOpenMs, "number", "phase 2a's menuSeenAt is reused (the R41 null was an artifact)");
  assert.ok(res.menuOpenMs >= 0 && res.menuOpenMs < 5000);
  assert.equal(res.diagnostics.postClickState.menuOpen, false);
  assert.equal(res.diagnostics.postClickState.dialogCount, 0);
  assert.deepEqual(res.diagnostics.postClickState.dialogCandidates, []);
  assert.equal(res.diagnostics.postClickState.confirmDialogFound, false);
  assert.equal(res.diagnostics.hydration.itemHovered, true);
  assert.equal(trustedCalls.length, 2, "button click + item click both went out");
  assert.equal(refs.menuItem.clicked, false, "the item must never be synthetically clicked");
  assert.equal(location.pathname, TARGET_PATH);
});

test("R42/item 1 del: stale rect blocks the click — one trusted call only", async () => {
  const built = makeClaudeDocument({ syntheticOpensMenu: false, shiftItemOnHover: true });
  const { doc, location, refs } = { doc: built.doc, location: built.location, refs: built };
  const { driver, trustedCalls } = makeDelDriver(refs);
  const del = delDeps({ cdp: evaluatingCdp(doc, location, makeWindow()), driver });
  const res = await del({ provider: "claude", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_item_click_point_blocked");
  assert.equal(trustedCalls.length, 1, "only the menu-button click went out");
  assert.equal(refs.menuItem.clicked, false);
  assert.equal(res.diagnostics.itemRect.y, 200, "the fresh rect proves the item moved after locate");
  assert.equal(res.diagnostics.topmost, null, "nothing is at the stale point anymore");
  assert.equal(res.diagnostics.deleteState.menuOpen, true, "the menu itself was still open — only the item moved");
  assert.equal(location.pathname, TARGET_PATH);
});

test("R42/item 1 del: second menu opening on the button click is ambiguous — no item click", async () => {
  const built = makeClaudeDocument({ syntheticOpensMenu: false, secondMenu: true });
  const { doc, location, refs } = { doc: built.doc, location: built.location, refs: built };
  const { driver, trustedCalls } = makeDelDriver(refs, {
    onButtonClickExtra: () => { refs.secondMenuNode.visible = true; refs.secondItem.visible = true; },
  });
  const del = delDeps({ cdp: evaluatingCdp(doc, location, makeWindow()), driver });
  const res = await del({ provider: "claude", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_item_ambiguous");
  assert.equal(res.diagnostics.matchedItems.length, 2);
  assert.equal(trustedCalls.length, 1, "only the menu-button click went out");
  assert.equal(refs.menuItem.clicked, false);
  assert.equal(refs.secondItem.clicked, false);
  assert.equal(location.pathname, TARGET_PATH);
});

test("R42/item 1 del: role-less dialog opens on the item click -> delete succeeds", async () => {
  const built = makeClaudeDocument({ syntheticOpensMenu: false, dialogRoleless: true });
  const { doc, location, refs } = { doc: built.doc, location: built.location, refs: built };
  const { driver, trustedCalls } = makeDelDriver(refs);
  const del = delDeps({ cdp: evaluatingCdp(doc, location, makeWindow()), driver });
  const res = await del({ provider: "claude", conversationUrl: TARGET_URL });
  assert.equal(res.success, true);
  assert.equal(typeof res.menuOpenMs, "number");
  assert.equal(trustedCalls.length, 2);
  assert.equal(refs.menuItem.clicked, false, "the item must never be synthetically clicked");
  assert.equal(refs.confirmBtn.clicked, true, "the dialog confirm keeps its synthetic click");
  assert.equal(location.pathname, "/");
  assert.equal(del.stats.deletes, 1);
});

test("R42/item 1 del: a throwing click-point check never blocks the click", async () => {
  const built = makeClaudeDocument({ syntheticOpensMenu: false });
  const { doc, location, refs } = { doc: built.doc, location: built.location, refs: built };
  const { driver, trustedCalls } = makeDelDriver(refs);
  const adapters = {
    claude: {
      ...claudeAdapter,
      buildDeleteMenuItemClickPointJs: () => "(async () => { throw new Error('probe boom'); })()",
    },
  };
  const del = delDeps({ cdp: evaluatingCdp(doc, location, makeWindow()), driver, adapters });
  const res = await del({ provider: "claude", conversationUrl: TARGET_URL });
  assert.equal(res.success, true);
  assert.equal(trustedCalls.length, 2, "the click went out despite the throwing check");
  assert.equal(refs.confirmBtn.clicked, true);
  assert.equal(location.pathname, "/");
});

test("R42/item 1 del: R41 happy path still passes with verification + snapshot in the flow", async () => {
  const built = makeClaudeDocument({ syntheticOpensMenu: false });
  const { doc, location, refs } = { doc: built.doc, location: built.location, refs: built };
  const { driver, trustedCalls } = makeDelDriver(refs);
  const del = delDeps({ cdp: evaluatingCdp(doc, location, makeWindow()), driver });
  const res = await del({ provider: "claude", conversationUrl: TARGET_URL });
  assert.equal(res.success, true);
  assert.equal(typeof res.menuOpenMs, "number");
  assert.ok(res.menuOpenMs >= 0 && res.menuOpenMs < 5000);
  assert.equal(trustedCalls.length, 2);
  assert.deepEqual(trustedCalls[0].point, { x: 12, y: 12 });
  assert.deepEqual(trustedCalls[1].point, { x: 12, y: 112 });
  assert.equal(refs.menuItem.clicked, false, "the item must never be synthetically clicked");
  assert.equal(refs.menuBtn.clicked, false);
  assert.equal(refs.confirmBtn.clicked, true, "the dialog confirm keeps its synthetic click");
  assert.equal(location.pathname, "/");
  assert.equal(del.stats.deletes, 1);
});

test("R42/item 1: the new delete functions exist alongside the old builders", () => {
  assert.equal(typeof claudeAdapter.buildDeleteMenuItemClickPointJs, "function");
  assert.equal(typeof claudeAdapter.buildDeletePostClickSnapshotJs, "function");
  assert.equal(typeof claudeAdapter.buildDeleteMenuItemJs, "function");
  assert.equal(typeof claudeAdapter.buildDeleteConfirmJs, "function");
  assert.equal(typeof claudeAdapter.buildDeleteMenuItemHoverCheckJs, "function");
  assert.ok(claudeAdapter.buildDeleteMenuItemClickPointJs(TARGET_URL, "wfa-t", ITEM_POINT).includes("delete_item_click_point_blocked"));
  assert.ok(claudeAdapter.buildDeleteMenuItemClickPointJs(TARGET_URL, "wfa-t", ITEM_POINT).includes("delete_item_ambiguous"));
  assert.ok(claudeAdapter.buildDeletePostClickSnapshotJs(TARGET_URL, ITEM_POINT).includes("dialogCandidates"));
  assert.ok(claudeAdapter.buildDeletePostClickSnapshotJs(TARGET_URL, ITEM_POINT).includes("confirmDialogFound"));
});
