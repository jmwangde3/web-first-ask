import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import { makeDeleteConversation } from "../src/engines/cdp-cleanup.js";

// ---------------------------------------------------------------------------
// R36/item 2 — fan-out3 (list freshness) + shape C (exhausted container).
//
// Shape C: the first /c/ link sits in the main content and its container
// is already at the bottom; the old code set global exhausted=true and
// never tried the next anchor's container, so a deep target failed even
// though the real sidebar scroller was one anchor away. The scroll
// fragment now records each bottomed-out container and tries the next
// anchor's container; only when no container is left does the wait end
// exhausted (diagnostics.containersExhausted).
//
// Fan-out3: a just-created first-screen session's link never enters the
// DOM during the 10 s lookup wait. When phase 1 fails with
// current_session_link_not_found and the target was never seen in the DOM
// at all, del reloads the tab once and re-runs phase 1 once; a retry
// failure carries diagnostics.listRefreshed. A target that WAS seen, or
// any other reason, never retries.
//
// Fake-DOM harness adapted from tests/r34-sidebar-scroll-top.test.js;
// scripted-CDP del harness adapted from
// tests/r28-chatgpt-delete-menu-open-ms.test.js.
// ---------------------------------------------------------------------------

// --- Minimal fake DOM (r34) ---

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
    click() { el.clicked = true; },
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
}

function runPageJs(js, doc, location, window) {
  return new Function("document", "location", "window", `"use strict"; return (${js});`)(doc, location, window);
}

const TARGET_URL = "https://chatgpt.com/c/target-1";
const TARGET_PATH = "/c/target-1";
const TARGET_BTN_RECT = { left: 100, top: 500, width: 20, height: 10 };
const OTHER_BTN_RECT = { left: 100, top: 50, width: 20, height: 10 };

function makeRow(href, { target = false } = {}) {
  const link = makeNode({ tag: "A", attrs: { href }, text: "chat " + href });
  const btn = makeNode({
    tag: "BUTTON", attrs: { "aria-label": "聊天操作" }, visible: true,
    rect: target ? TARGET_BTN_RECT : OTHER_BTN_RECT,
  });
  const row = makeNode({
    tag: "DIV", children: [makeNode({ tag: "DIV", children: [link] }), btn],
  });
  return { row, link, btn };
}

// 真正可滚的 nav: scrollTop 写入到底触发 debounce 加载, 写入值按浏览器
// 方式钳制到 [0, sh-ch], 只有值真正变化才触发加载.
function makeScrollingNav({ initialHrefs, batches, renderDelayMs = 50, startAtBottom = false }) {
  const nav = makeNode({ tag: "NAV", overflowY: "auto", children: initialHrefs.map((href) => makeRow(href, { target: href === TARGET_PATH }).row) });
  const queue = batches.map((batch) => [...batch]);
  let scrollTopValue = 0;
  let renderTimer = null;
  let rowCount = initialHrefs.length;
  nav.scrollsToBottom = 0;
  nav.scrollTopValues = [];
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
        nav.scrollTopValues.push(clamped);
        if (changed && clamped >= nav.scrollHeight - nav.clientHeight) {
          nav.scrollsToBottom += 1;
          if (renderTimer) clearTimeout(renderTimer);
          renderTimer = setTimeout(renderNextBatch, renderDelayMs);
        }
      },
    },
  });
  if (startAtBottom) scrollTopValue = nav.scrollHeight - nav.clientHeight;
  return { nav, dispose() { if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; } } };
}

// 已到底的主内容容器: sh>ch、overflow-y:auto、scrollTop 已在最大值,
// 再写入 scrollHeight 也钳制回原值 (setter 一次尝试即证明到底).
function makeAtBottomContainer(children) {
  const c = makeNode({ tag: "DIV", overflowY: "auto", children });
  let top = 1500;
  c.setterAttempts = 0;
  Object.defineProperties(c, {
    clientHeight: { value: 500 },
    scrollHeight: { value: 2000 },
    scrollTop: {
      get() { return top; },
      set(v) {
        c.setterAttempts += 1;
        top = Math.max(0, Math.min(v, 1500));
      },
    },
  });
  return c;
}

function makeDoc(body, extra = {}) {
  const location = { pathname: TARGET_PATH };
  const doc = {
    title: "R36 - ChatGPT",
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
const FAST_PROBE_SCROLL = { scroll: { maxScrolls: 3, throttleMs: 100, graceMs: 0, restoreSettleMs: 100 } };

test("R36/item 2 shape C phase 1: first anchor's container at bottom — next anchor's scroller loads the deep target", async () => {
  const main = makeAtBottomContainer([makeRow("/c/main-1").row]);
  const { nav, dispose } = makeScrollingNav({
    initialHrefs: firstScreenHrefs(20),
    batches: [
      [otherHref(20), otherHref(21), otherHref(22), otherHref(23), otherHref(24), otherHref(25)],
      [otherHref(26), otherHref(27), otherHref(28), otherHref(29), otherHref(30), TARGET_PATH],
    ],
  });
  try {
    const body = makeNode({ tag: "BODY", children: [main, nav] });
    const { doc, location } = makeDoc(body);
    const res = await runPageJs(
      chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL, FAST_PHASE1_SCROLL),
      doc, location, makeWindow(),
    );
    assert.equal(res.success, true);
    assert.deepEqual(res.rect, { x: 100, y: 500, width: 20, height: 10 });
    // The main container's setter was tried exactly once (the
    // at-bottom attempt) and then skipped — the old code failed here
    // with global exhausted=true and never touched the nav.
    assert.equal(main.setterAttempts, 1);
    // Exactly two effective scrolls on the real nav — one per batch.
    assert.equal(nav.scrollsToBottom, 2);
    assert.equal("diagnostics" in res, false);
  } finally {
    dispose();
  }
});

test("R36/item 2 shape C probe: every container exhausted — honest failure with containersExhausted, restored via the last one", async () => {
  const main = makeAtBottomContainer([makeRow("/c/main-1").row]);
  const body = makeNode({ tag: "BODY", children: [main] });
  const { doc, location } = makeDoc(body);
  const res = await runPageJs(
    chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL, FAST_PROBE_SCROLL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "current_session_link_not_found");
  assert.deepEqual(res.diagnostics.scroll, {
    scrollerFound: true,
    noGrowthAfterSettle: true,
    containersExhausted: 1,
    restoredToTop: true,
    targetVisibleAfterRestore: false,
    targetInDomAfterRestore: false,
  });
  assert.equal(main.scrollTop, 0, "restored via the last exhausted container");
});

test("R36/item 2 shape C control: no scrollable container at all — old shape, no containersExhausted key", async () => {
  const rows = firstScreenHrefs(20).map((href) => makeRow(href).row);
  const body = makeNode({ tag: "BODY", children: rows });
  const { doc, location } = makeDoc(body);
  const res = await runPageJs(
    chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL, FAST_PROBE_SCROLL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "current_session_link_not_found");
  assert.deepEqual(res.diagnostics.scroll, { scrollerFound: false });
});

// --- Scripted-CDP del harness (r28) ---

const PHASE1_OK = {
  success: true,
  rect: { x: 100, y: 50, width: 20, height: 10 },
  menuButton: { tag: "BUTTON", ariaLabel: "聊天操作", text: "" },
  preClickMenuToken: "wfa-test-token-1",
  visibilityState: "visible",
  hasFocus: true,
  readyState: "complete",
  hovered: false,
};

const SETTLE_RECT = { x: 100, y: 50, width: 20, height: 10 };
const LINK_NOT_FOUND = { success: false, reason: "current_session_link_not_found" };

function scriptedDelCdp({ phase1Values, phase2, hoverCheck } = {}) {
  const calls = { phase1: 0, reload: 0, settle: 0 };
  let phase1Idx = 0;
  const cdp = {
    calls,
    send: async (method, params = {}) => {
      if (method === "Page.reload") {
        calls.reload += 1;
        return {};
      }
      if (method !== "Runtime.evaluate") return {};
      const expr = String(params?.expression || "");
      if (expr.includes("settle probe")) {
        calls.settle += 1;
        return { result: { value: { success: true, rect: SETTLE_RECT } } };
      }
      if (expr.includes("hover check: hover state")) {
        return { result: { value: hoverCheck ?? { success: true, readyState: "complete", hovered: true } } };
      }
      if (expr.includes("click point: elementFromPoint")) {
        return { result: { value: { success: false, reason: "unexpected_script:clickpoint" } } };
      }
      if (expr.includes("delete_pre_click_token_missing")) {
        return { result: { value: phase2 ?? { success: true, verified: "route_changed", menuSeenAt: Date.now() } } };
      }
      if (expr.includes("menuButton: {")) {
        calls.phase1 += 1;
        const value = phase1Values[Math.min(phase1Idx, phase1Values.length - 1)];
        phase1Idx += 1;
        return { result: { value } };
      }
      if (expr.includes("clickButton(menuBtn)")) {
        return { result: { value: { success: true, verified: "route_changed" } } };
      }
      return { result: { value: { success: false, reason: "unexpected_script" } } };
    },
  };
  return cdp;
}

function testDriver(events) {
  return {
    openTab: async () => {
      events.push("openTab");
      return { targetId: "tab-1", sessionId: "s1" };
    },
    activateTab: async () => {
      events.push("activate");
      return { targetId: "tab-1", activated: true };
    },
    moveMouseTo: async () => {
      events.push("hover");
      return { x: 110, y: 55, method: "trusted-move", trajectory: "bezier" };
    },
    dispatchTrustedClick: async () => {
      events.push("click");
    },
  };
}

function makeDel(cdp, events) {
  return makeDeleteConversation({
    cdp,
    driver: testDriver(events),
    adapters: { chatgpt: chatgptAdapter },
    sleep: async () => {},
    random: () => 0.5,
  });
}

test("R36/item 2 fan-out3 del: link never in DOM — one reload, retried phase 1 finds the button, delete succeeds", async () => {
  const events = [];
  const cdp = scriptedDelCdp({ phase1Values: [LINK_NOT_FOUND, PHASE1_OK] });
  const del = makeDel(cdp, events);
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, true);
  assert.equal(cdp.calls.reload, 1, "exactly one reload");
  assert.equal(cdp.calls.phase1, 2, "phase 1 ran twice (original + retry)");
  assert.deepEqual(events, ["openTab", "activate", "hover", "click"]);
});

test("R36/item 2 fan-out3 del: link still missing after reload — failure carries listRefreshed, still one reload only", async () => {
  const events = [];
  const cdp = scriptedDelCdp({ phase1Values: [LINK_NOT_FOUND, LINK_NOT_FOUND] });
  const del = makeDel(cdp, events);
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "current_session_link_not_found");
  assert.equal(cdp.calls.reload, 1, "never a second reload");
  assert.equal(cdp.calls.phase1, 2, "phase 1 ran twice, not more");
  assert.equal(res.diagnostics.listRefreshed, true);
});

test("R36/item 2 fan-out3 del: target WAS seen during scroll — no reload, no listRefreshed", async () => {
  const events = [];
  const seenOnce = {
    success: false,
    reason: "current_session_link_not_found",
    diagnostics: { scroll: { scrollerFound: true, targetSeenDuringScroll: true } },
  };
  const cdp = scriptedDelCdp({ phase1Values: [seenOnce, PHASE1_OK] });
  const del = makeDel(cdp, events);
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "current_session_link_not_found");
  assert.equal(cdp.calls.reload, 0, "a seen target is a scroll/depth shape, not a freshness shape");
  assert.equal(cdp.calls.phase1, 1);
  assert.equal(res.diagnostics?.listRefreshed, undefined);
});

test("R36/item 2 fan-out3 del: other phase-1 reason — no reload", async () => {
  const events = [];
  const other = { success: false, reason: "session_menu_button_not_found" };
  const cdp = scriptedDelCdp({ phase1Values: [other, PHASE1_OK] });
  const del = makeDel(cdp, events);
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "session_menu_button_not_found");
  assert.equal(cdp.calls.reload, 0);
  assert.equal(cdp.calls.phase1, 1);
});
