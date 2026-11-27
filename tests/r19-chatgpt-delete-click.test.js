import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";

// ---------------------------------------------------------------------------
// R19 item 2 — ChatGPT 删除: 菜单按钮改用全序列鼠标事件.
// R18 live (target 786bb5b): the button was found and clicked
// (diagnostics carry BUTTON / aria-label "聊天操作") yet no menu
// appeared within 5 s (delete_menu_not_opened) — the menu never opened
// at all, so the click is the problem, not the menu-item lookup. A bare
// menuBtn.click() dispatches a single click event; a Radix menu trigger
// opens on the pointer sequence (pointerdown/mousedown), and the
// sidebar "…" button only interacts on hover/active. The fix replays
// the whole sequence on the button itself in buildDeleteConversationJs
// (clickButton): mouseover/mouseenter (hover), focus, then pointerover
// → pointerdown → mousedown → pointerup → mouseup with the button's
// rect centre as coordinates, and the click itself via btn.click()
// (in a real browser btn.click() dispatches a click event — the same
// observable effect, so no second click event reaches the toggle
// trigger; the r14–r18 fake-DOM harnesses route the menu-open handler
// through .click() only, so a synthetic click dispatch alone would
// never open the menu there).
//
// Fixture difference vs r18: here the menu opens ONLY when a
// pointerdown event is dispatched on the button (the Radix shape) — a
// bare .click() does nothing. That is the control the stash check
// relies on: with only chatgpt.js stashed, the old bare-click code
// must fail this fixture with delete_menu_not_opened.
// No test here touches a live browser.
// ---------------------------------------------------------------------------

// --- Minimal fake DOM: real parent/child tree, subtree querySelectorAll ---
// (Adapted from tests/r18-chatgpt-delete-menu-timing.test.js; rects carry
// left/top so the click coordinates can be asserted, and the button
// records every event it receives.)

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

function makeWindow({ withPointerEvent = true, throwOn = null } = {}) {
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
  const win = {
    getComputedStyle: (el) => {
      let n = el;
      while (n) {
        if (!n.visible) return { display: "none", visibility: "hidden", opacity: "0" };
        n = n.parentElement;
      }
      return { display: "block", visibility: "visible", opacity: "1" };
    },
    MouseEvent: FakeMouseEvent,
  };
  if (withPointerEvent) win.PointerEvent = FakePointerEvent;
  win.throwOn = throwOn;
  return win;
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

// Builds the sidebar (row layout) + menu + confirm dialog.
// Radix shape: the menu opens ONLY when a pointerdown event is
// dispatched on the row button; a bare .click() on the button does
// nothing (the r18 live failure: click dispatched, menu never opened).
// - buttonRect: the menu button's rect; the pointer events must carry
//   its centre (left 100, top 50, 20x10 → 110, 55 by default).
// - throwOn: an event type whose dispatch throws (the dispatch step
//   must not abort the rest of the sequence).
function makeDeleteDocument({ buttonRect = { left: 100, top: 50, width: 20, height: 10 }, throwOn = null } = {}) {
  const location = { pathname: "/c/target-1" };
  const buttonEvents = [];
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
    // Bare .click() records the click and does NOT open the menu.
    onClick: () => { buttonEvents.push({ type: "click", via: "click()" }); },
    onDispatch: (ev) => {
      if (throwOn && ev.type === throwOn) throw new Error(`dispatch failed: ${ev.type}`);
      buttonEvents.push({ type: ev.type, ctor: ev.ctor, clientX: ev.clientX, clientY: ev.clientY });
      // Radix: the trigger opens on pointerdown, not on click.
      if (ev.type === "pointerdown") menuCurrent.visible = true;
    },
  });
  const linkCurrent = makeNode({
    tag: "A", attrs: { href: "/c/target-1", "aria-current": "page" }, text: "Current chat",
  });
  const rowCurrent = makeNode({
    tag: "DIV", children: [makeNode({ tag: "DIV", children: [linkCurrent] }), btnCurrent],
  });
  const nav = makeNode({ tag: "NAV", children: [rowCurrent] });
  const body = makeNode({ tag: "BODY", text: "", children: [nav, menuCurrent, confirmDialog] });
  const doc = {
    title: "Current chat - ChatGPT",
    body,
    querySelectorAll: (selector) => findAll(body, selector),
    querySelector: (selector) => findAll(body, selector)[0] || null,
  };
  return {
    doc, location,
    refs: { btnCurrent, menuCurrent, confirmDialog, currentItems: currentItemNodes, buttonEvents },
  };
}

test("R19 item 2: button receives the full pointer sequence in order, with rect-centre coordinates, via PointerEvent", async () => {
  const { doc, location, refs } = makeDeleteDocument();
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(refs.currentItems[6].clicked, true);
  assert.equal(refs.btnCurrent.focused, true);
  assert.deepEqual(
    refs.buttonEvents.map((e) => e.type),
    ["mouseover", "mouseenter", "pointerover", "pointerdown", "mousedown", "pointerup", "mouseup", "click"],
  );
  // The sequence contains pointerdown/mousedown/click in the right order.
  const types = refs.buttonEvents.map((e) => e.type);
  assert.ok(types.indexOf("pointerdown") < types.indexOf("mousedown"));
  assert.ok(types.indexOf("mousedown") < types.indexOf("click"));
  // Pointer events are PointerEvents carrying the button's rect centre.
  const pointerdown = refs.buttonEvents.find((e) => e.type === "pointerdown");
  assert.equal(pointerdown.ctor, "PointerEvent");
  assert.equal(pointerdown.clientX, 110);
  assert.equal(pointerdown.clientY, 55);
  const pointerover = refs.buttonEvents.find((e) => e.type === "pointerover");
  assert.equal(pointerover.ctor, "PointerEvent");
  assert.equal(pointerover.clientX, 110);
  assert.equal(pointerover.clientY, 55);
});

test("R19 item 2: bare .click() alone does not open the menu (Radix fixture premise); the full sequence does", async () => {
  // Control: a bare click on the button leaves the menu closed — this is
  // the shape the old code fails on (delete_menu_not_opened).
  const control = makeDeleteDocument();
  control.refs.btnCurrent.click();
  assert.equal(control.refs.menuCurrent.visible, false);
  assert.deepEqual(control.refs.buttonEvents.map((e) => e.type), ["click"]);

  // The new code opens the menu (via pointerdown) and deletes.
  const { doc, location, refs } = makeDeleteDocument();
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(refs.currentItems[6].clicked, true);
});

test("R19 item 2: no PointerEvent on the window — MouseEvent is used instead and the delete still succeeds", async () => {
  const { doc, location, refs } = makeDeleteDocument();
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow({ withPointerEvent: false }),
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  const pointerdown = refs.buttonEvents.find((e) => e.type === "pointerdown");
  assert.equal(pointerdown.ctor, "MouseEvent");
  assert.deepEqual(
    refs.buttonEvents.map((e) => e.type),
    ["mouseover", "mouseenter", "pointerover", "pointerdown", "mousedown", "pointerup", "mouseup", "click"],
  );
});

test("R19 item 2: a throwing dispatch step does not abort the sequence", async () => {
  const { doc, location, refs } = makeDeleteDocument({ throwOn: "mousedown" });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  // pointerdown (which opens the menu) and the final click still landed.
  const types = refs.buttonEvents.map((e) => e.type);
  assert.ok(types.includes("pointerdown"));
  assert.ok(types.includes("click"));
  assert.equal(refs.currentItems[6].clicked, true);
});
