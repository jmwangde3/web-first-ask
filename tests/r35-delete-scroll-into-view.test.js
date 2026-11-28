import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";

// ---------------------------------------------------------------------------
// R35/item 5 — delete_menu_not_opened for an off-screen deep-session
// button.
//
// R34 live evidence (target edc38ab, SEND-BACK-r34.txt item 7): both
// delete attempts stopped at menu-open; menuButton x=294, y≈1200 with
// a 1079 viewport; hovered=false, settled=false; NO scroll fields in
// diagnostics. Mechanism: the lookup finds the link/button by size
// (isVisible never checks viewport intersection), and the sidebar
// scroll that loaded the target either restored to the top or scrolled
// past it — so the button sits below the fold. A CDP mouse event at a
// viewport-outside point never hovers or clicks, so the menu never
// opens. Fix: scroll the button itself into view once (nearest edge,
// instant) after the lookup finds it, and return the post-scroll rect;
// phase 1 and the settle probe also return the scroll snapshot so a
// menu-open failure finally carries diagnostics.scroll.
//
// Harness: minimal fake DOM adapted from
// tests/r34-sidebar-scroll-top.test.js, extended with a viewport
// (window.innerHeight) and a scrollIntoView stub that moves the
// button's rect into view.
// ---------------------------------------------------------------------------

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

function makeNode({ tag = "DIV", attrs = {}, text = "", visible = true, rect = null, children = [], overflowY = undefined } = {}) {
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
    overflowY,
    scrollIntoViewCalls: [],
    _rect: rect,
    get visible() { return shown; },
    set visible(v) { shown = v; },
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
    getBoundingClientRect: () => {
      let n = el;
      while (n) {
        if (!n.visible) return { left: 0, top: 0, width: 0, height: 0 };
        n = n.parentElement;
      }
      return el._rect || { left: 0, top: 0, width: 12, height: 12 };
    },
    querySelectorAll: (selector) => findAll(el, selector),
    querySelector: (selector) => findAll(el, selector)[0] || null,
    focus() { el.focused = true; },
    click() { el.clicked = true; },
    dispatchEvent() { return true; },
    // Fake scrollIntoView: records the call and moves this node's rect
    // into the viewport (the real call scrolls the nearest scrollable
    // ancestor so the element lands in view).
    scrollIntoView(opts) {
      el.scrollIntoViewCalls.push(opts);
      if (typeof el._onScrollIntoView === "function") el._onScrollIntoView(opts);
    },
  };
  for (const child of children) {
    child.parentElement = el;
    el.children.push(child);
  }
  return el;
}

function makeWindow({ innerHeight = 1079, omitInnerHeight = false } = {}) {
  const win = {
    getComputedStyle: (el) => {
      let n = el;
      while (n) {
        if (!n.visible) return { display: "none", visibility: "hidden", opacity: "0" };
        n = n.parentElement;
      }
      const out = { display: "block", visibility: "visible", opacity: "1" };
      if (typeof el.overflowY === "string") out.overflowY = el.overflowY;
      return out;
    },
    MouseEvent: class FakeMouseEvent {
      constructor(type, init) {
        this.type = type;
        this.bubbles = Boolean(init && init.bubbles);
      }
    },
  };
  if (!omitInnerHeight) win.innerHeight = innerHeight;
  return win;
}

function runPageJs(js, doc, location, window) {
  return new Function("document", "location", "window", `"use strict"; return (${js});`)(doc, location, window);
}

const TARGET_URL = "https://chatgpt.com/c/target-1";
const TARGET_PATH = "/c/target-1";
const IN_VIEW_RECT = { left: 100, top: 500, width: 20, height: 10 };
const BELOW_FOLD_RECT = { left: 294, top: 1200, width: 20, height: 20 };

function makeRow(href, { target = false, btnRect = null } = {}) {
  const link = makeNode({ tag: "A", attrs: { href }, text: "chat " + href });
  const btn = makeNode({
    tag: "BUTTON", attrs: { "aria-label": "聊天操作" }, visible: true,
    rect: btnRect || (target ? IN_VIEW_RECT : { left: 100, top: 50, width: 20, height: 10 }),
  });
  const row = makeNode({
    tag: "DIV", children: [makeNode({ tag: "DIV", children: [link] }), btn],
  });
  return { row, link, btn };
}

function makeScrollingNav({ initialHrefs, batches, renderDelayMs = 50 }) {
  const nav = makeNode({ tag: "NAV", overflowY: "auto", children: initialHrefs.map((href) => makeRow(href, { target: href === TARGET_PATH }).row) });
  const queue = batches.map((batch) => [...batch]);
  let scrollTopValue = 0;
  let renderTimer = null;
  let rowCount = initialHrefs.length;
  nav.scrollsToBottom = 0;
  const renderNextBatch = () => {
    renderTimer = null;
    if (scrollTopValue < nav.scrollHeight - nav.clientHeight) return;
    const batch = queue.shift();
    if (!batch) return;
    const parent = nav._rowParent || nav;
    for (const href of batch) {
      const made = makeRow(href, { target: href === TARGET_PATH });
      made.row.parentElement = parent;
      parent.children.push(made.row);
    }
    rowCount += batch.length;
  };
  Object.defineProperties(nav, {
    clientHeight: { value: 983 },
    scrollHeight: { get() { return rowCount * 50; } },
    scrollTop: {
      get() { return scrollTopValue; },
      set(v) {
        const clamped = Math.max(0, Math.min(v, nav.scrollHeight - nav.clientHeight));
        const changed = clamped !== scrollTopValue;
        scrollTopValue = clamped;
        if (changed && clamped >= nav.scrollHeight - nav.clientHeight) {
          nav.scrollsToBottom += 1;
          if (renderTimer) clearTimeout(renderTimer);
          renderTimer = setTimeout(renderNextBatch, renderDelayMs);
        }
      },
    },
  });
  return { nav, dispose() { if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; } } };
}

function makeDoc(body, extra = {}) {
  const location = { pathname: TARGET_PATH };
  const doc = {
    title: "R35 - ChatGPT",
    body,
    querySelectorAll: (selector) => findAll(body, selector),
    querySelector: (selector) => findAll(body, selector)[0] || null,
    ...extra,
  };
  return { doc, location };
}

function otherHref(i) {
  return "/c/other-" + i;
}

function firstScreenHrefs(count) {
  const out = [];
  for (let i = 0; i < count; i += 1) out.push(otherHref(i));
  return out;
}

const FAST_PHASE1_SCROLL = { scroll: { maxScrolls: 3, throttleMs: 100, graceMs: 0, restoreSettleMs: 2000 } };

test("R35 phase 1: off-screen button is scrolled into view and the rect read is post-scroll (r34 live shape)", async () => {
  const { row, btn } = makeRow(TARGET_PATH, { target: true, btnRect: BELOW_FOLD_RECT });
  // The fake scrollIntoView lands the button in the viewport.
  btn._onScrollIntoView = () => { btn._rect = { left: 294, top: 500, width: 20, height: 20 }; };
  const body = makeNode({ tag: "BODY", children: [row] });
  const { doc, location } = makeDoc(body);
  const res = await runPageJs(
    chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(btn.scrollIntoViewCalls.length, 1);
  assert.deepEqual(btn.scrollIntoViewCalls[0], { block: "nearest", inline: "nearest", behavior: "instant" });
  // The returned rect is the post-scroll rect — the coordinates del
  // will hover and click are inside the viewport now.
  assert.deepEqual(res.rect, { x: 294, y: 500, width: 20, height: 20 });
  assert.equal(res.scrolledIntoView, true);
  // No sidebar scrolling happened in this first-screen shape, so no
  // scroll snapshot is minted.
  assert.equal("scroll" in res, false);
});

test("R35 phase 1: in-viewport button is left alone", async () => {
  const { row, btn } = makeRow(TARGET_PATH, { target: true, btnRect: IN_VIEW_RECT });
  const body = makeNode({ tag: "BODY", children: [row] });
  const { doc, location } = makeDoc(body);
  const res = await runPageJs(
    chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(btn.scrollIntoViewCalls.length, 0);
  assert.deepEqual(res.rect, { x: 100, y: 500, width: 20, height: 10 });
  assert.equal("scrolledIntoView" in res, false);
});

test("R35 phase 1: no innerHeight means no scroll (mock-DOM guard, old behaviour unchanged)", async () => {
  const { row, btn } = makeRow(TARGET_PATH, { target: true, btnRect: BELOW_FOLD_RECT });
  const body = makeNode({ tag: "BODY", children: [row] });
  const { doc, location } = makeDoc(body);
  const res = await runPageJs(
    chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL),
    doc, location, makeWindow({ omitInnerHeight: true }),
  );
  assert.equal(res.success, true);
  assert.equal(btn.scrollIntoViewCalls.length, 0);
  assert.deepEqual(res.rect, { x: 294, y: 1200, width: 20, height: 20 });
  assert.equal("scrolledIntoView" in res, false);
});

test("R35 settle probe: off-screen button is scrolled into view and the probe rect is post-scroll", async () => {
  const { row, btn } = makeRow(TARGET_PATH, { target: true, btnRect: BELOW_FOLD_RECT });
  btn._onScrollIntoView = () => { btn._rect = { left: 294, top: 500, width: 20, height: 20 }; };
  const body = makeNode({ tag: "BODY", children: [row] });
  const { doc, location } = makeDoc(body);
  const res = await runPageJs(
    chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(btn.scrollIntoViewCalls.length, 1);
  assert.deepEqual(res.rect, { x: 294, y: 500, width: 20, height: 20 });
  assert.equal(res.scrolledIntoView, true);
});

test("R35 phase 1: deep target found after scrolling carries the scroll snapshot", async () => {
  const { nav, dispose } = makeScrollingNav({
    initialHrefs: firstScreenHrefs(20),
    batches: [
      [otherHref(20), otherHref(21), otherHref(22), otherHref(23), otherHref(24), otherHref(25)],
      [otherHref(26), otherHref(27), otherHref(28), otherHref(29), otherHref(30), TARGET_PATH],
    ],
  });
  try {
    const body = makeNode({ tag: "BODY", children: [nav] });
    const { doc, location } = makeDoc(body);
    const res = await runPageJs(
      chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL, FAST_PHASE1_SCROLL),
      doc, location, makeWindow(),
    );
    assert.equal(res.success, true);
    // Two effective scrolls loaded the target batch; the snapshot is
    // present so del can attach it to a later menu-open failure.
    assert.equal(res.scroll.scrolledSteps, 2);
    assert.equal(res.scroll.scrollerFound, true);
    assert.equal(nav.scrollsToBottom, 2);
  } finally {
    dispose();
  }
});
