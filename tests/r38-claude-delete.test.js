import test from "node:test";
import assert from "node:assert/strict";
import * as claudeAdapter from "../src/browser/adapters/claude.js";

// ---------------------------------------------------------------------------
// R38/item 4 — Claude delete, fixed with the live sidebar/menu DOM.
//
// R37 live: login/send/read passed, but cleanup failed with
// session_menu_button_not_found and the session was retained. The live
// DOM (captured 2026-11-29, claude-delete-dom-probe, session 16d42aeb,
// sidebar title "Reply with exact text") is decisive:
// - Menu button: 1st ancestor of the sidebar link (DIV.group.hit-row),
//   aria-label "<session title> 的更多选项", three-dot icon, class
//   cds-reset group/btn, visible BEFORE and AFTER hover (not
//   hover-only). The old selector looked for "actions" / "操作" /
//   "More" — "更多选项" contains none of those, so it matched nothing.
// - Menu: visible DIV, class group/menu-popup. Delete item: DIV,
//   role=menuitem, text "删除\nD" (shortcut D) — firstLine splits on
//   \n, so "删除" matches the existing item list.
// - Confirm dialog: class cds-dialog-regions, text "删除 1 个会话？这
//   1 个会话将被永久删除。此操作无法撤销。", buttons "取消" / "删除"
//   (no aria-labels). The old dialog finder only accepted "Delete
//   chat" / "删除聊天" / "Delete conversation", none of which appear.
//   Fix: accept "删除 1 个会话" / "永久删除" too; the confirm-button
//   text "删除" already matches the existing button list.
// - The EN variants are kept for an English UI (covered below).
// No test here touches a live browser.
// ---------------------------------------------------------------------------

// Minimal fake DOM: supports tag + [attr="v"] / [attr^="v"] /
// [attr*="v"] / [attr] selectors, comma groups, and descendant
// queries scoped to a node. Visibility is per-node (ancestors included
// in getComputedStyle, like a real browser).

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

function makeNode({ tag = "DIV", attrs = {}, text = "", visible = true, children = [], onClick = null } = {}) {
  let shown = visible;
  const el = {
    tagName: tag.toUpperCase(),
    className: attrs.class || "",
    innerText: text,
    textContent: text,
    isConnected: true,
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
      return { left: 0, top: 0, width: 24, height: 24 };
    },
    querySelectorAll: (selector) => findAll(el, selector),
    querySelector: (selector) => findAll(el, selector)[0] || null,
    // Read the mutable property (not the constructor argument) so a
    // handler assigned after creation still fires.
    onClick: onClick || null,
    click() { if (typeof el.onClick === "function") el.onClick(); },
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
function makeClaudeDocument({ buttonLabel = "Reply with exact text 的更多选项", dialogText = "删除 1 个会话？这 1 个会话将被永久删除。此操作无法撤销。", confirmLabel = "删除" } = {}) {
  const location = { pathname: TARGET_PATH };
  const menuItem = makeNode({
    tag: "DIV", attrs: { role: "menuitem", "aria-label": "" },
    text: "删除\nD", visible: false,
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
    onClick: () => { menu.visible = true; menuItem.visible = true; },
  });
  menuItem.onClick = () => { dialog.visible = true; cancelBtn.visible = true; confirmBtn.visible = true; };
  const link = makeNode({
    tag: "A", attrs: { href: TARGET_PATH, "aria-current": "page" },
    text: "Reply with exact text", visible: true,
  });
  const hitRow = makeNode({
    tag: "DIV", attrs: { class: "group hit-row" },
    children: [link, menuBtn],
  });
  const nav = makeNode({ tag: "NAV", children: [hitRow] });
  const body = makeNode({ tag: "BODY", text: "", children: [nav, menu, dialog] });
  const doc = {
    title: "Reply with exact text - Claude",
    body,
    querySelectorAll: (selector) => findAll(body, selector),
    querySelector: (selector) => findAll(body, selector)[0] || null,
  };
  return { doc, location, link, menuBtn, menu, menuItem, dialog, confirmBtn };
}

function runPageJs(js, doc, location, window) {
  return new Function("document", "location", "window", `"use strict"; return (${js});`)(doc, location, window);
}

test("R38/item 4: live Chinese shape — menu button '的更多选项', delete item '删除\\nD', confirm '删除 1 个会话' -> deleted", async () => {
  const { doc, location } = makeClaudeDocument({});
  const res = await runPageJs(claudeAdapter.buildDeleteConversationJs(TARGET_URL), doc, location, makeWindow());
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(location.pathname, "/");
});

test("R38/item 4: English variants still work — 'More actions' button, 'Delete chat' dialog", async () => {
  const { doc, location } = makeClaudeDocument({
    buttonLabel: "More actions",
    dialogText: "Delete chat? This chat will be permanently deleted.",
    confirmLabel: "Delete",
  });
  const res = await runPageJs(claudeAdapter.buildDeleteConversationJs(TARGET_URL), doc, location, makeWindow());
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
});

test("R38/item 4: a button matching no label variant fails closed with session_menu_button_not_found", async () => {
  const { doc, location } = makeClaudeDocument({ buttonLabel: "Settings" });
  const res = await runPageJs(claudeAdapter.buildDeleteConversationJs(TARGET_URL), doc, location, makeWindow());
  assert.equal(res.success, false);
  assert.equal(res.reason, "session_menu_button_not_found");
});
