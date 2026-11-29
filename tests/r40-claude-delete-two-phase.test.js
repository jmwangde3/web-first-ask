import test from "node:test";
import assert from "node:assert/strict";
import * as claudeAdapter from "../src/browser/adapters/claude.js";
import { makeDeleteConversation } from "../src/engines/cdp-cleanup.js";

// ---------------------------------------------------------------------------
// R40/item 2 — Claude delete goes two-phase, the same proven pattern as
// ChatGPT (r20): phase 1 locates the menu button and stamps pre-click
// menus, the del dispatches a trusted CDP click at the rect centre,
// phase 2 polls for the just-opened menu, clicks Delete, confirms and
// verifies. R39 live proved the synthetic menuBtn.click() cannot open
// the Radix menu (the delete item was reached, but the confirm dialog
// never appeared within 5 s — confirm_button_not_found with
// menuOpenMs=null); the trusted click is the only interaction R19
// verified against a Radix menu. The legacy single-evaluate is kept as
// the del's fallback and is built from the same fragments: it now
// verifies the menu actually opened (delete_menu_not_opened) instead of
// falling through to a document-wide [role="menuitem"] search that could
// click another session's Delete item, and it distinguishes
// confirm_dialog_not_opened (no dialog appeared) from
// confirm_button_not_found (a dialog appeared but no button matched),
// with deleteState diagnostics on every failure. No test here touches a
// live browser.
// ---------------------------------------------------------------------------

// Minimal fake DOM (same shape as the r38 harness): supports tag +
// [attr="v"] / [attr^="v"] / [attr*="v"] / [attr] selectors, comma
// groups, and descendant queries scoped to a node. Visibility is
// per-node (ancestors included in getComputedStyle, like a real
// browser).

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
    get visible() { return shown; },
    set visible(v) { shown = v; },
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
    getBoundingClientRect: () => {
      let n = el;
      while (n) {
        if (!n.visible) return { left: 0, top: 0, width: 0, height: 0 };
        n = n.parentElement;
      }
      // R41/item 2 — a node may carry its own rect (the menu item sits
      // below the button live); the default keeps the old 24x24 at
      // the origin, so the button rect assertions are unchanged.
      return rect || { left: 0, top: 0, width: 24, height: 24 };
    },
    querySelectorAll: (selector) => findAll(el, selector),
    querySelector: (selector) => findAll(el, selector)[0] || null,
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
// Options model the R39 live failure modes:
// - syntheticOpensMenu:false — the synthetic menuBtn.click() does NOT
//   open the Radix menu (the R39 live behaviour); only a trusted click
//   (the test, or the del) opens it.
// - foreignMenu:true — another session's menu is already open and
//   visible, with its own Delete item (must never be clicked).
// - dialogOpens:false — clicking the Delete item never opens the
//   confirm dialog (the R39 live symptom).
function makeClaudeDocument({
  buttonLabel = "Reply with exact text 的更多选项",
  dialogText = "删除 1 个会话？这 1 个会话将被永久删除。此操作无法撤销。",
  confirmLabel = "删除",
  syntheticOpensMenu = true,
  foreignMenu = false,
  dialogOpens = true,
} = {}) {
  const location = { pathname: TARGET_PATH };
  const state = { foreignDeleteClicked: false };
  const menuItem = makeNode({
    tag: "DIV", attrs: { role: "menuitem", "aria-label": "" },
    text: "删除\nD", visible: false,
    // R41/item 2 — the item sits below the button, so a trusted click
    // aimed at it lands on a different point than the button click.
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
  menuItem.onClick = dialogOpens
    ? () => { dialog.visible = true; cancelBtn.visible = true; confirmBtn.visible = true; }
    : null;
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
    querySelectorAll: (selector) => findAll(body, selector),
    querySelector: (selector) => findAll(body, selector)[0] || null,
  };
  return { doc, location, link, menuBtn, menu, menuItem, dialog, confirmBtn, foreignMenuNode, foreignItem, state };
}

function runPageJs(js, doc, location, window) {
  return new Function("document", "location", "window", `"use strict"; return (${js});`)(doc, location, window);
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

// ---------------------------------------------------------------------------
// Phase 1 — buildDeleteMenuButtonJs
// ---------------------------------------------------------------------------

test("R40/item 2 phase 1: returns the button rect and info, stamps a pre-visible menu, and never clicks", async () => {
  const { doc, location, menuBtn, menu, state } = makeClaudeDocument({ foreignMenu: true });
  const res = await runPageJs(claudeAdapter.buildDeleteMenuButtonJs(TARGET_URL), doc, location, makeWindow());
  assert.equal(res.success, true);
  assert.deepEqual(res.rect, { x: 0, y: 0, width: 24, height: 24 });
  assert.equal(res.menuButton.tag, "BUTTON");
  assert.equal(res.menuButton.ariaLabel, "Reply with exact text 的更多选项");
  assert.equal(typeof res.preClickMenuToken, "string");
  assert.ok(res.preClickMenuToken.length > 0);
  assert.equal(menuBtn.clicked, false, "phase 1 must never click the button");
  assert.equal(menu.visible, false, "phase 1 must never open the menu");
  // The foreign menu was visible before the click, so it is stamped
  // with the run token and phase 2 will exclude it.
  assert.equal(doc.querySelectorAll('[class*="menu-popup"]').length, 2);
  const foreign = doc.querySelectorAll('[class*="menu-popup"]').find((m) => m !== menu);
  assert.equal(foreign.__wfaPreClickMenuToken, res.preClickMenuToken);
  assert.equal(state.foreignDeleteClicked, false);
});

test("R40/item 2 phase 1: button not found keeps the legacy reason", async () => {
  const { doc, location } = makeClaudeDocument({ buttonLabel: "Nope" });
  const res = await runPageJs(claudeAdapter.buildDeleteMenuButtonJs(TARGET_URL), doc, location, makeWindow());
  assert.equal(res.success, false);
  assert.equal(res.reason, "session_menu_button_not_found");
});

test("R40/item 2 phase 1: wrong target URL is refused", async () => {
  const { doc, location } = makeClaudeDocument();
  const res = await runPageJs(
    claudeAdapter.buildDeleteMenuButtonJs("https://claude.ai/chat/other-session"),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "target_url_mismatch");
});

// ---------------------------------------------------------------------------
// Phase 2 — buildDeleteMenuPollJs
// ---------------------------------------------------------------------------

test("R40/item 2 phase 2: with the menu already open it completes the delete and never touches the button", async () => {
  const { doc, location, menuBtn, menu, menuItem, confirmBtn } = makeClaudeDocument();
  menu.visible = true;
  menuItem.visible = true;
  const res = await runPageJs(claudeAdapter.buildDeleteMenuPollJs(TARGET_URL, TOKEN, MENU_BUTTON), doc, location, makeWindow());
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(typeof res.menuSeenAt, "number");
  assert.equal(menuBtn.clicked, false);
  assert.equal(menuItem.clicked, true);
  assert.equal(confirmBtn.clicked, true);
  assert.equal(location.pathname, "/");
});

test("R40/item 2 phase 2: a stale menu stamped with the run token is skipped, the just-opened menu wins", async () => {
  const { doc, location, menu, menuItem, state } = makeClaudeDocument({ foreignMenu: true });
  const phase1 = await runPageJs(claudeAdapter.buildDeleteMenuButtonJs(TARGET_URL), doc, location, makeWindow());
  assert.equal(phase1.success, true);
  // The trusted click opens the current menu (the foreign menu stays
  // stamped from phase 1).
  menu.visible = true;
  menuItem.visible = true;
  const res = await runPageJs(
    claudeAdapter.buildDeleteMenuPollJs(TARGET_URL, phase1.preClickMenuToken, phase1.menuButton),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(menuItem.clicked, true);
  assert.equal(state.foreignDeleteClicked, false);
});

test("R40/item 2 phase 2: no token fails closed instead of risking a stale menu", async () => {
  const { doc, location, menu, menuItem } = makeClaudeDocument();
  menu.visible = true;
  menuItem.visible = true;
  const res = await runPageJs(claudeAdapter.buildDeleteMenuPollJs(TARGET_URL, null, MENU_BUTTON), doc, location, makeWindow());
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_token_missing");
  assert.equal(menuItem.clicked, false);
});

test("R40/item 2 phase 2: menu never opens -> delete_menu_not_opened with deleteState (the R39 live shape)", async () => {
  const { doc, location } = makeClaudeDocument({ syntheticOpensMenu: false });
  const res = await runPageJs(claudeAdapter.buildDeleteMenuPollJs(TARGET_URL, TOKEN, MENU_BUTTON), doc, location, makeWindow());
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_not_opened");
  assert.equal(res.menuSeenAt, null);
  assert.equal(res.diagnostics.deleteState.menuOpen, false);
  assert.equal(res.diagnostics.deleteState.menuItemCount, 0);
  assert.equal(res.diagnostics.deleteState.dialogCount, 0);
});

test("R40/item 2 phase 2: delete item clicked but the dialog never opens -> confirm_dialog_not_opened (not confirm_button_not_found)", async () => {
  const { doc, location, menu, menuItem } = makeClaudeDocument({ dialogOpens: false });
  menu.visible = true;
  menuItem.visible = true;
  const res = await runPageJs(claudeAdapter.buildDeleteMenuPollJs(TARGET_URL, TOKEN, MENU_BUTTON), doc, location, makeWindow());
  assert.equal(res.success, false);
  assert.equal(res.reason, "confirm_dialog_not_opened");
  assert.equal(typeof res.menuSeenAt, "number");
  assert.equal(res.diagnostics.deleteState.menuOpen, true);
  assert.equal(res.diagnostics.deleteState.menuItemCount, 1);
  assert.equal(res.diagnostics.deleteState.dialogCount, 0);
});

test("R40/item 2 phase 2: dialog opens but no button matches -> confirm_button_not_found with the dialog's buttons listed", async () => {
  const { doc, location, menu, menuItem } = makeClaudeDocument({ confirmLabel: "确认" });
  menu.visible = true;
  menuItem.visible = true;
  const res = await runPageJs(claudeAdapter.buildDeleteMenuPollJs(TARGET_URL, TOKEN, MENU_BUTTON), doc, location, makeWindow());
  assert.equal(res.success, false);
  assert.equal(res.reason, "confirm_button_not_found");
  assert.equal(res.diagnostics.deleteState.dialogCount, 1);
  assert.deepEqual(res.diagnostics.deleteState.dialogButtonLabels, ["取消", "确认"]);
});

// ---------------------------------------------------------------------------
// Legacy — buildDeleteConversationJs (del fallback, same fragments)
// ---------------------------------------------------------------------------

test("R40/item 2 legacy: a foreign open menu is stamped and never picked up — the menu not opening fails closed", async () => {
  const { doc, location, menuItem, state } = makeClaudeDocument({ foreignMenu: true, syntheticOpensMenu: false });
  const res = await runPageJs(claudeAdapter.buildDeleteConversationJs(TARGET_URL), doc, location, makeWindow());
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_not_opened");
  assert.equal(state.foreignDeleteClicked, false, "the foreign menu's Delete item must never be clicked");
  assert.equal(menuItem.clicked, false);
});

test("R40/item 2 legacy: with a foreign menu open, the synthetic click still deletes the target session", async () => {
  const { doc, location, menuItem, state } = makeClaudeDocument({ foreignMenu: true, syntheticOpensMenu: true });
  const res = await runPageJs(claudeAdapter.buildDeleteConversationJs(TARGET_URL), doc, location, makeWindow());
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(menuItem.clicked, true);
  assert.equal(state.foreignDeleteClicked, false);
});

// ---------------------------------------------------------------------------
// del orchestration — makeDeleteConversation
// ---------------------------------------------------------------------------

test("R40/item 2 del: phase 1 -> trusted click opens the Radix menu -> phase 2 deletes (synthetic click cannot open it)", async () => {
  // R41/item 2 behaviour-change update: the delete item is now also
  // clicked with a trusted CDP click (R40 live: the synthetic item
  // click closed the menu without opening the dialog), so the del makes
  // TWO trusted clicks. The mock routes by click point — the button
  // rect opens the menu, the item rect (below the button) opens the
  // dialog — and the item is never synthetically clicked.
  const { doc, location, refs } = (() => {
    const built = makeClaudeDocument({ syntheticOpensMenu: false });
    return { doc: built.doc, location: built.location, refs: built };
  })();
  const trustedCalls = [];
  const driver = {
    openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }),
    dispatchTrustedClick: async (_cdp, sessionId, point, opts) => {
      trustedCalls.push({ sessionId, point, opts });
      if (point.y >= 100) {
        // Trusted click on the Delete item: the menu closes and the
        // confirm dialog opens (the R40 live failure was the synthetic
        // click doing the first half without the second).
        refs.menu.visible = false;
        refs.menuItem.visible = false;
        refs.dialog.visible = true;
        refs.confirmBtn.visible = true;
      } else {
        // The trusted click is what opens the Radix menu on the live
        // page; the synthetic click (legacy) cannot.
        refs.menu.visible = true;
        refs.menuItem.visible = true;
      }
      return { x: point.x, y: point.y };
    },
  };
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

test("R40/item 2 del: trusted click throws -> falls back to the legacy single evaluate", async () => {
  const { doc, location, refs } = (() => {
    const built = makeClaudeDocument({ syntheticOpensMenu: true });
    return { doc: built.doc, location: built.location, refs: built };
  })();
  const driver = {
    openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }),
    dispatchTrustedClick: async () => { throw new Error("trusted click unavailable"); },
  };
  const del = delDeps({ cdp: evaluatingCdp(doc, location, makeWindow()), driver });
  const res = await del({ provider: "claude", conversationUrl: TARGET_URL });
  assert.equal(res.success, true);
  assert.equal(refs.menuItem.clicked, true, "the legacy synthetic click deleted the session");
  assert.equal(location.pathname, "/");
});

test("R40/item 2 del: phase 2 failure is reported with its reason and deleteState diagnostics", async () => {
  const { doc, location } = makeClaudeDocument({ syntheticOpensMenu: false });
  const driver = {
    openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }),
    // The trusted click lands but the menu never opens.
    dispatchTrustedClick: async () => {},
  };
  const del = delDeps({ cdp: evaluatingCdp(doc, location, makeWindow()), driver });
  const res = await del({ provider: "claude", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_not_opened");
  assert.equal(res.menuOpenMs, null);
  assert.equal(res.diagnostics.deleteState.menuOpen, false);
});

test("R40/item 2: the two-phase functions exist on the Claude adapter only as an addition — legacy builder kept", () => {
  assert.equal(typeof claudeAdapter.buildDeleteMenuButtonJs, "function");
  assert.equal(typeof claudeAdapter.buildDeleteMenuPollJs, "function");
  assert.equal(typeof claudeAdapter.buildDeleteConversationJs, "function");
  assert.ok(claudeAdapter.buildDeleteMenuButtonJs(TARGET_URL).includes("preClickMenuToken"));
  assert.ok(claudeAdapter.buildDeleteMenuPollJs(TARGET_URL, "wfa-t").includes("delete_token_missing"));
  // The legacy builder still contains the synthetic click (the
  // fallback) and now stamps before it.
  assert.ok(claudeAdapter.buildDeleteConversationJs(TARGET_URL).includes("menuBtn.click()"));
  assert.ok(claudeAdapter.buildDeleteConversationJs(TARGET_URL).includes("__wfaPreClickMenuToken"));
});
