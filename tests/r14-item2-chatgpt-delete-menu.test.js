import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";

// ---------------------------------------------------------------------------
// R14 item 2 — ChatGPT 中文 UI fan-out 删除失败 (r13: delete_menu_item_not_found)
// Root cause (chatgpt.js buildDeleteConversationJs, menu-button lookup): the
// old ancestor walk swept the WHOLE subtree of each ancestor with
// querySelectorAll('button[aria-label="聊天操作"], ...'), so once it climbed
// past the current item's wrapper into a date-group / list container it
// could return a lone *visible* button belonging to ANOTHER item (stale
// hover in a background tab, active item elsewhere, section-level menu).
// btns.length === 1 gave that wrong button full confidence; clicking it
// opened a menu with no 删除/删除聊天 item -> delete_menu_item_not_found
// (and a wrong item's menu could in principle have deleted the wrong
// conversation). The fix scopes the search to the current item's own
// container: the widest ancestor whose subtree holds no conversation link
// other than this one; several visible buttons inside one item fall back
// to the one nearest the link. No test here touches a live browser.
// ---------------------------------------------------------------------------

// --- Minimal fake DOM: real parent/child tree, subtree querySelectorAll ---

function matchAttrPart(el, part) {
  // part like: role="menu" | href^="/c/" | aria-modal="true" | data-state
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

function makeNode({ tag = "DIV", attrs = {}, text = "", visible = true, children = [], onClick = null } = {}) {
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
  };
  for (const child of children) {
    child.parentElement = el;
    el.children.push(child);
  }
  return el;
}

// getComputedStyle must reflect effective (ancestor-aware) visibility, as
// in a real browser: a hidden ancestor hides the subtree.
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
  };
}

function runDeleteJs(js, doc, location, window) {
  return new Function("document", "location", "window", `"use strict"; return (${js});`)(doc, location, window);
}

const TARGET_URL = "https://chatgpt.com/c/target-1";

// Builds the sidebar + menu + confirm-dialog fake DOM. Options:
// - currentBtnVisible: the current item's own "..." button state
//   (background tab, no hover -> hidden, the r13 live shape).
// - otherBtnVisible: another item's "..." button (stale hover).
// - extraBtnInCurrentItem: a second visible "..." button nested deep
//   inside the current item, wired to the WRONG menu (intra-item ambiguity).
// Returns { doc, location, refs } with refs to every button/menu.
function makeDeleteDocument({ currentBtnVisible = true, otherBtnVisible = false, extraBtnInCurrentItem = false } = {}) {
  const location = { pathname: "/c/target-1" };
  const menuCurrent = makeNode({
    tag: "DIV", attrs: { role: "menu" }, visible: false, children: [
      makeNode({ tag: "DIV", attrs: { role: "menuitem" }, text: "打开" }),
      makeNode({ tag: "DIV", attrs: { role: "menuitem" }, text: "删除聊天" }),
    ],
  });
  const menuOther = makeNode({
    tag: "DIV", attrs: { role: "menu" }, visible: false, children: [
      makeNode({ tag: "DIV", attrs: { role: "menuitem" }, text: "打开" }),
      makeNode({ tag: "DIV", attrs: { role: "menuitem" }, text: "重命名" }),
    ],
  });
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
  // Clicking a delete menuitem opens the confirm dialog.
  menuCurrent.children[1].click = () => { menuCurrent.children[1].clicked = true; confirmDialog.visible = true; };
  menuOther.children[0].click = () => { menuOther.children[0].clicked = true; };

  const btnCurrent = makeNode({
    tag: "BUTTON", attrs: { "aria-label": "聊天操作" }, visible: currentBtnVisible,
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

  const rowCurrentChildren = [
    makeNode({ tag: "DIV", children: [linkCurrent] }),
    btnCurrent,
  ];
  let btnExtraRef = null;
  if (extraBtnInCurrentItem) {
    // A second visible "..." button deep inside the current item, wired to
    // the wrong menu: only the nearest-to-link button may be picked.
    const btnExtra = makeNode({
      tag: "BUTTON", attrs: { "aria-label": "聊天操作" }, visible: true,
      onClick: () => { menuOther.visible = true; },
    });
    rowCurrentChildren.push(makeNode({
      tag: "DIV", children: [makeNode({ tag: "DIV", children: [btnExtra] })],
    }));
    btnExtraRef = btnExtra;
  }
  const rowCurrent = makeNode({ tag: "DIV", children: rowCurrentChildren });
  const rowOther = makeNode({ tag: "DIV", children: [linkOther, btnOther] });
  const list = makeNode({ tag: "DIV", children: [rowOther, rowCurrent] });
  const nav = makeNode({ tag: "NAV", children: [list] });
  const body = makeNode({ tag: "BODY", text: "", children: [nav, menuCurrent, menuOther, confirmDialog] });
  const doc = {
    title: "Current chat - ChatGPT",
    body,
    querySelectorAll: (selector) => findAll(body, selector),
    querySelector: (selector) => findAll(body, selector)[0] || null,
  };
  return {
    doc, location,
    refs: { btnCurrent, btnOther, btnExtra: btnExtraRef || null, menuCurrent, menuOther, confirmDialog, linkCurrent },
  };
}

test("R14 item 2: r13 repro — current button hidden, other item's button visible: never opens the wrong menu", async () => {
  const { doc, location, refs } = makeDeleteDocument({ currentBtnVisible: false, otherBtnVisible: true });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  // Fail closed with the honest reason: no usable button in THIS item.
  assert.equal(res.success, false);
  assert.equal(res.reason, "session_menu_button_not_found");
  // The other item's button (the one the old walk returned) is untouched,
  // so its menu never opened and no wrong conversation can be deleted.
  assert.equal(refs.btnOther.clicked, false);
  assert.equal(refs.menuOther.visible, false);
  assert.equal(refs.btnCurrent.clicked, false);
});

test("R14 item 2: multiple visible menu buttons — the current item's own button is clicked, others untouched", async () => {
  const { doc, location, refs } = makeDeleteDocument({ currentBtnVisible: true, otherBtnVisible: true });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(refs.btnCurrent.clicked, true);
  assert.equal(refs.btnOther.clicked, false);
  assert.equal(refs.menuOther.visible, false);
  assert.equal(location.pathname, "/");
});

test("R14 item 2: two visible buttons inside one item — the one nearest the link wins", async () => {
  const { doc, location, refs } = makeDeleteDocument({ currentBtnVisible: true, otherBtnVisible: false, extraBtnInCurrentItem: true });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(refs.btnCurrent.clicked, true);
  assert.equal(refs.btnExtra.clicked, false);
  assert.equal(refs.menuOther.visible, false);
});

test("R14 item 2: single visible button, happy path — delete completes via the Chinese UI labels", async () => {
  const { doc, location, refs } = makeDeleteDocument({ currentBtnVisible: true, otherBtnVisible: false });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(refs.btnCurrent.clicked, true);
});
