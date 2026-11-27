import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";

// ---------------------------------------------------------------------------
// R18 item 1 — ChatGPT 删除: 菜单渲染时序 + 错误区分.
// R17 live (REPORT-a8db03b6.md): delete still fails with
// delete_menu_item_not_found, but the probe shows the menu items DO have
// role="menuitem" (r16's "role is BUTTON" was the tagName, not the ARIA
// role) — so the r17 selector fix was not the point. Remaining suspect
// (a): Radix menus render asynchronously, and the old one-shot lookup
// raced the render. The fix polls up to ~5 s at ~250 ms for a visible
// menu holding a delete item, and distinguishes two failures:
//  - no visible menu appears at all: delete_menu_not_opened (button was
//    clicked but the menu never rendered), diagnostics carry
//    "按钮已点击但无可见菜单" + the clicked button's info;
//  - a visible menu appears but holds no delete item:
//    delete_menu_item_not_found, diagnostics carry the visible menu's
//    item texts.
// Guardrails unchanged (r16/r17): only inside a visible menu container,
// last in document order wins, never outside a menu, fail closed.
// One addition: menus already visible before the click are excluded —
// a stale menu from another session must never supply the delete item,
// even if the just-opened menu renders late.
// No test here touches a live browser.
// ---------------------------------------------------------------------------

// --- Minimal fake DOM: real parent/child tree, subtree querySelectorAll ---
// (Copied from tests/r17-chatgpt-delete-menu-role.test.js.)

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
// - menuOpens: false means clicking the row button never opens any menu
//   (the menu never renders — the delete_menu_not_opened shape).
// - menuDelayMs: the menu becomes visible that many ms after the click,
//   like a Radix menu rendering asynchronously (0 = synchronous, as in
//   the r16/r17 harness).
// - staleVisibleMenu: a second, already-visible menu placed BEFORE the
//   current menu in document order, holding its own 删除 item.
function makeDeleteDocument({
  currentItems = REAL_ITEMS,
  menuOpens = true,
  menuDelayMs = 0,
  staleVisibleMenu = false,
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
    onClick: () => {
      if (!menuOpens) return;
      if (menuDelayMs > 0) setTimeout(() => { menuCurrent.visible = true; }, menuDelayMs);
      else menuCurrent.visible = true;
    },
  });
  const linkCurrent = makeNode({
    tag: "A", attrs: { href: "/c/target-1", "aria-current": "page" }, text: "Current chat",
  });
  const rowCurrent = makeNode({
    tag: "DIV", children: [makeNode({ tag: "DIV", children: [linkCurrent] }), btnCurrent],
  });
  const nav = makeNode({ tag: "NAV", children: [rowCurrent] });
  const bodyChildren = [nav];
  if (staleMenu) bodyChildren.push(staleMenu);
  bodyChildren.push(menuCurrent, confirmDialog);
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
      btnCurrent, menuCurrent, confirmDialog,
      currentItems: currentItemNodes, staleDelete,
    },
  };
}

test("R18 item 1: menu renders ~600 ms after the click — polling finds it, 删除 is clicked", async () => {
  const { doc, location, refs } = makeDeleteDocument({ menuDelayMs: 600 });
  const started = Date.now();
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  const elapsed = Date.now() - started;
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(refs.btnCurrent.clicked, true);
  for (let i = 0; i < 6; i += 1) assert.equal(refs.currentItems[i].clicked, false);
  assert.equal(refs.currentItems[6].clicked, true);
  assert.equal(refs.currentItems[6].innerText, "删除");
  // The old one-shot lookup would have failed here: the menu was not
  // visible when the click returned. Elapsed must cover the render delay.
  assert.ok(elapsed >= 500, `expected polling to wait out the render delay, elapsed=${elapsed}ms`);
});

test("R18 item 1: menu never appears — new error delete_menu_not_opened with button info in diagnostics", async () => {
  const { doc, location, refs } = makeDeleteDocument({ menuOpens: false });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_not_opened");
  assert.equal(res.diagnostics.detail, "按钮已点击但无可见菜单");
  assert.equal(res.diagnostics.menuButton.tag, "BUTTON");
  assert.equal(res.diagnostics.menuButton.ariaLabel, "聊天操作");
  assert.equal(res.diagnostics.waitedMs, 5000);
  assert.equal(refs.btnCurrent.clicked, true);
  for (const it of refs.currentItems) assert.equal(it.clicked, false);
});

test("R18 item 1: menu appears but holds no delete item — old error delete_menu_item_not_found with the visible menu's item texts", async () => {
  const { doc, location, refs } = makeDeleteDocument({ currentItems: REAL_ITEMS.slice(0, 6) });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_item_not_found");
  assert.deepEqual(res.diagnostics.menuItems, [
    ["置顶 P", "重命名 R", "分享", "锁定", "移至项目", "归档 A"],
  ]);
  for (const it of refs.currentItems) assert.equal(it.clicked, false);
});

test("R18 item 1: stale visible menu + current menu delayed — polling keeps waiting past the stale menu, the just-opened menu wins", async () => {
  const { doc, location, refs } = makeDeleteDocument({ staleVisibleMenu: true, menuDelayMs: 600 });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(refs.currentItems[6].clicked, true);
  assert.equal(refs.currentItems[6].innerText, "删除");
  assert.equal(refs.staleDelete.clicked, false);
});
