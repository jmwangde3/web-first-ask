import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";

// ---------------------------------------------------------------------------
// R17 item 2 — ChatGPT 删除: 菜单项的 role 是 BUTTON, 不是 menuitem.
// Live DOM captured by the verifier after opening the menu
// (REPORT-4f8f8db5.md §4): the page holds 31 [role="menu"] nodes, almost
// all invisible; the visible menu's container class starts with
// "flex max-h-[min(350px,calc(100dvh_-_16px))] flex-col overflo…"; its
// 7 items, in order, are 置顶 P / 重命名 R / 分享 / 锁定 / 移至项目 /
// 归档 A / 删除, each a <button> with role "button" and class
// "no-drag rounded-xl text-start select-none itemBase". The old
// [role="menuitem"] lookup therefore never matched anything — r16
// hypothesis (b), now confirmed, is the direct cause of
// delete_menu_item_not_found. The fix accepts role "menuitem" (compat),
// role "button", or a bare <button>, but ONLY inside a visible menu
// container — never document-wide, never outside a menu. Text stays
// first-line exact match: "删除对话" is not a delete item and must not
// match. No test here touches a live browser.
// ---------------------------------------------------------------------------

// --- Minimal fake DOM: real parent/child tree, subtree querySelectorAll ---
// (Copied from tests/r16-item3-chatgpt-delete-fallback.test.js.)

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

function makeNode({ tag = "DIV", attrs = {}, text = "", visible = true, children = [], onClick = null, onDispatch = null } = {}) {
  let shown = visible;
  const el = {
    tagName: tag.toUpperCase(),
    className: attrs.class || "",
    innerText: text,
    textContent: text,
    isConnected: true,
    clicked: false,
    parentElement: null,
    children: [],
    onDispatch,
    get visible() { return shown; },
    set visible(v) { shown = v; },
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
    getBoundingClientRect: () => {
      let n = el;
      while (n) {
        if (!n.visible) return { width: 0, height: 0 };
        n = n.parentElement;
      }
      return { width: 12, height: 12 };
    },
    querySelectorAll: (selector) => findAll(el, selector),
    querySelector: (selector) => findAll(el, selector)[0] || null,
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
  return {
    getComputedStyle: (el) => {
      let n = el;
      while (n) {
        if (!n.visible) return { display: "none", visibility: "hidden", opacity: "0" };
        n = n.parentElement;
      }
      return { display: "block", visibility: "visible", opacity: "1" };
    },
    MouseEvent: class {
      constructor(type, init) {
        this.type = type;
        this.bubbles = Boolean(init && init.bubbles);
      }
    },
  };
}

function runDeleteJs(js, doc, location, window) {
  return new Function("document", "location", "window", `"use strict"; return (${js});`)(doc, location, window);
}

const TARGET_URL = "https://chatgpt.com/c/target-1";
const ITEM_CLASS = "no-drag rounded-xl text-start select-none itemBase";
const DELETE_TEXTS = new Set(["删除", "Delete", "删除聊天", "Delete chat"]);

// The 7 live menu items, in the captured order, as <button role="button">.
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

// Builds the sidebar (row layout) + menus + confirm dialog.
// - fillerCount invisible [role="menu"] nodes (every 6th holds a 删除聊天
//   menuitem, to prove invisible menus are never taken from); with the
//   other menu and the current menu the default total is 31, as live.
// - currentItems: the items of the menu opened by the current row's button.
// - staleVisibleMenu: a second, already-visible menu placed BEFORE the
//   current menu in document order, holding its own 删除 item.
function makeDeleteDocument({
  currentItems = REAL_ITEMS,
  fillerCount = 29,
  staleVisibleMenu = false,
  otherBtnVisible = false,
} = {}) {
  const location = { pathname: "/c/target-1" };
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
  const menuOther = makeNode({
    tag: "DIV", attrs: { role: "menu" }, visible: false, children: [
      makeNode({ tag: "DIV", attrs: { role: "menuitem" }, text: "打开" }),
      makeNode({ tag: "DIV", attrs: { role: "menuitem" }, text: "重命名" }),
    ],
  });
  const fillerDeleteItems = [];
  const fillers = [];
  for (let i = 0; i < fillerCount; i += 1) {
    const items = [makeNode({ tag: "DIV", attrs: { role: "menuitem" }, text: "打开" })];
    if (i % 6 === 0) {
      const del = makeNode({ tag: "DIV", attrs: { role: "menuitem" }, text: "删除聊天" });
      items.push(del);
      fillerDeleteItems.push(del);
    }
    fillers.push(makeNode({ tag: "DIV", attrs: { role: "menu" }, visible: false, children: items }));
  }
  let staleDelete = null;
  let staleMenu = null;
  if (staleVisibleMenu) {
    const staleItems = [
      makeNode({ tag: "BUTTON", attrs: { role: "button", class: ITEM_CLASS }, text: "打开" }),
      makeNode({ tag: "BUTTON", attrs: { role: "button", class: ITEM_CLASS }, text: "删除" }),
    ];
    staleDelete = staleItems[1];
    staleMenu = makeNode({ tag: "DIV", attrs: { role: "menu" }, visible: true, children: staleItems });
  }
  const currentItemNodes = currentItems.map(makeItemNode);
  const menuCurrent = makeNode({
    tag: "DIV",
    attrs: { role: "menu", class: "flex max-h-[min(350px,calc(100dvh_-_16px))] flex-col overflow-y-auto" },
    visible: false,
    children: currentItemNodes,
  });
  // A delete-text item opens the confirm dialog when clicked, as the live
  // page does; any other item just records its click.
  for (const it of currentItemNodes) {
    if (DELETE_TEXTS.has(it.innerText.split("\n")[0].trim())) {
      it.click = () => { it.clicked = true; confirmDialog.visible = true; };
    }
  }
  const btnCurrent = makeNode({
    tag: "BUTTON", attrs: { "aria-label": "聊天操作" }, visible: true,
    onClick: () => { menuCurrent.visible = true; },
  });
  const btnOther = makeNode({
    tag: "BUTTON", attrs: { "aria-label": "聊天操作" }, visible: otherBtnVisible,
    onClick: () => { menuOther.visible = true; },
  });
  const linkCurrent = makeNode({
    tag: "A", attrs: { href: "/c/target-1", "aria-current": "page" }, text: "Current chat",
  });
  const linkOther = makeNode({
    tag: "A", attrs: { href: "/c/other-1" }, text: "Other chat",
  });
  const rowCurrent = makeNode({
    tag: "DIV", children: [makeNode({ tag: "DIV", children: [linkCurrent] }), btnCurrent],
  });
  const rowOther = makeNode({ tag: "DIV", children: [linkOther, btnOther] });
  const list = makeNode({ tag: "DIV", children: [rowOther, rowCurrent] });
  const nav = makeNode({ tag: "NAV", children: [list] });
  const bodyChildren = [nav, ...fillers];
  if (staleMenu) bodyChildren.push(staleMenu);
  bodyChildren.push(menuCurrent, menuOther, confirmDialog);
  const body = makeNode({ tag: "BODY", text: "", children: bodyChildren });
  const doc = {
    title: "Current chat - ChatGPT",
    body,
    querySelectorAll: (selector) => findAll(body, selector),
    querySelector: (selector) => findAll(body, selector)[0] || null,
  };
  return {
    doc, location,
    refs: {
      btnCurrent, btnOther, menuCurrent, menuOther, confirmDialog,
      currentItems: currentItemNodes, fillerDeleteItems, staleDelete,
    },
  };
}

test("R17 item 2: real live shape — 31 role=menu nodes, visible menu holds 7 BUTTON items in live order: 删除 is clicked, nothing else is", async () => {
  const { doc, location, refs } = makeDeleteDocument();
  assert.equal(doc.querySelectorAll('[role="menu"]').length, 31);
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(refs.btnCurrent.clicked, true);
  // Only the 删除 item (last of the 7) is clicked.
  for (let i = 0; i < 6; i += 1) assert.equal(refs.currentItems[i].clicked, false);
  assert.equal(refs.currentItems[6].clicked, true);
  assert.equal(refs.currentItems[6].innerText, "删除");
  // No delete item hiding in an invisible menu is ever taken.
  for (const del of refs.fillerDeleteItems) assert.equal(del.clicked, false);
  assert.equal(refs.btnOther.clicked, false);
});

test("R17 item 2: 删除对话 is not a delete item — menu with only 删除对话 fails closed", async () => {
  const items = REAL_ITEMS.slice(0, 6).concat(
    [{ tag: "BUTTON", role: "button", text: "删除对话", cls: ITEM_CLASS }],
  );
  const { doc, location, refs } = makeDeleteDocument({ currentItems: items });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_item_not_found");
  for (const it of refs.currentItems) assert.equal(it.clicked, false);
});

test("R17 item 2: menu holds both 删除对话 and 删除 — only 删除 is clicked", async () => {
  const items = REAL_ITEMS.slice(0, 6).concat(
    [{ tag: "BUTTON", role: "button", text: "删除对话", cls: ITEM_CLASS }],
    [{ tag: "BUTTON", role: "button", text: "删除", cls: ITEM_CLASS }],
  );
  const { doc, location, refs } = makeDeleteDocument({ currentItems: items });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(refs.currentItems[6].clicked, false);
  assert.equal(refs.currentItems[6].innerText, "删除对话");
  assert.equal(refs.currentItems[7].clicked, true);
  assert.equal(refs.currentItems[7].innerText, "删除");
});

test("R17 item 2: old menuitem shape still works — DIV role=menuitem 删除聊天", async () => {
  const items = [
    { tag: "DIV", role: "menuitem", text: "打开" },
    { tag: "DIV", role: "menuitem", text: "删除聊天" },
  ];
  const { doc, location, refs } = makeDeleteDocument({ currentItems: items });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(refs.currentItems[0].clicked, false);
  assert.equal(refs.currentItems[1].clicked, true);
});

test("R17 item 2: bare <button> with no role attribute and text 删除 still works", async () => {
  const items = [
    { tag: "BUTTON", role: null, text: "打开", cls: ITEM_CLASS },
    { tag: "BUTTON", role: null, text: "删除", cls: ITEM_CLASS },
  ];
  const { doc, location, refs } = makeDeleteDocument({ currentItems: items });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(refs.currentItems[0].clicked, false);
  assert.equal(refs.currentItems[1].clicked, true);
});

test("R17 item 2: visible menu with no delete item fails closed", async () => {
  const { doc, location, refs } = makeDeleteDocument({ currentItems: REAL_ITEMS.slice(0, 6) });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_item_not_found");
  for (const it of refs.currentItems) assert.equal(it.clicked, false);
});

test("R17 item 2: two visible menus — the just-opened (last in document order) menu wins, the stale menu's 删除 untouched", async () => {
  const { doc, location, refs } = makeDeleteDocument({ staleVisibleMenu: true });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(refs.currentItems[6].clicked, true);
  assert.equal(refs.staleDelete.clicked, false);
});
