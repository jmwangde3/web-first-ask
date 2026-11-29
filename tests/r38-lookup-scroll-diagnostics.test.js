import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import { makeDeleteConversation } from "../src/engines/cdp-cleanup.js";

// ---------------------------------------------------------------------------
// R38/item 6 — the lookup sidebar scroll must reach the delete
// diagnostics on success and failure.
//
// R37 live (target 2eb21a6): a deep session (link y=1084, viewport
// 1079) was deleted, menuOpenMs=451, but the JSON carried NO scroll
// fields. Root cause, traced in code (not guessed from the report):
// the scroll that loads the target happens inside the adapter's lookup
// evaluates, and del only ever read the TOP-LEVEL `scroll` key of those
// values (captureDeleteScroll, cdp-cleanup.js) — but the failure
// returns (link-not-found / button-not-found) nest the snapshot under
// `diagnostics.scroll`, so a settle probe that scrolled to load the
// target and then failed its short 500 ms wait (the 1200 ms render
// lands after it) had its scroll dropped, and phase 1 later found the
// link without scrolling, so no fields were minted at all. Two more
// drops on the same path: session_menu_button_not_found returned no
// snapshot at all (either path), and the legacy success return dropped
// everything (runLegacy returned a bare { success: true }).
//
// Fix: (1) del's captureDeleteScroll also reads diagnostics.scroll
// (nested read only fires when there is no top-level scroll, so a fresh
// top-level snapshot always wins); (2) the adapter attaches the scroll
// snapshot to session_menu_button_not_found (two-phase body + legacy
// copy) and to the legacy success return; (3) runLegacy captures the
// legacy value and carries diagnostics on success; (4) the snapshot
// also carries linksAtLastScroll (the loading position at the last
// effective scroll). No test here touches a live browser.
// ---------------------------------------------------------------------------

// --- Minimal fake DOM (copied from tests/r32-deep-session-scroll-diagnostics.test.js) ---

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

function makeNode({ tag = "DIV", attrs = {}, text = "", visible = true, rect = null, children = [] } = {}) {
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

function runPageJs(js, doc, location, window) {
  return new Function("document", "location", "window", `"use strict"; return (${js});`)(doc, location, window);
}

const TARGET_URL = "https://chatgpt.com/c/target-1";
const TARGET_PATH = "/c/target-1";
const TARGET_BTN_RECT = { left: 100, top: 500, width: 20, height: 10 };
const OTHER_BTN_RECT = { left: 100, top: 50, width: 20, height: 10 };

function makeRow(href, { target = false, hiddenLink = false, noButton = false } = {}) {
  const link = makeNode({ tag: "A", attrs: { href }, text: "chat " + href, visible: !hiddenLink });
  const children = [makeNode({ tag: "DIV", children: [link] })];
  let btn = null;
  if (!noButton) {
    btn = makeNode({
      tag: "BUTTON", attrs: { "aria-label": "聊天操作" }, visible: true,
      rect: target ? TARGET_BTN_RECT : OTHER_BTN_RECT,
    });
    children.push(btn);
  }
  const row = makeNode({ tag: "DIV", children });
  return { row, link, btn };
}

function makeSidebarDocument({ initialHrefs, batches, renderDelayMs = 300, hiddenTarget = false, noTargetButton = false }) {
  const location = { pathname: TARGET_PATH };
  const rows = initialHrefs.map((href) => makeRow(href, { target: href === TARGET_PATH }));
  const nav = makeNode({ tag: "NAV", children: rows.map((r) => r.row) });
  const queue = batches.map((batch) => [...batch]);
  let scrollTopValue = 0;
  let renderTimer = null;
  nav.scrollsToBottom = 0;
  nav.scrollTopValues = [];
  nav.unmountedRows = 0;
  const FIRST_SCREEN_ROWS = 20;
  const renderNextBatch = () => {
    renderTimer = null;
    if (scrollTopValue < nav.scrollHeight - nav.clientHeight) return;
    const batch = queue.shift();
    if (!batch) return;
    for (const href of batch) {
      const isTarget = href === TARGET_PATH;
      const made = makeRow(href, {
        target: isTarget,
        hiddenLink: hiddenTarget && isTarget,
        noButton: noTargetButton && isTarget,
      });
      made.row.parentElement = nav;
      nav.children.push(made.row);
      rows.push(made);
    }
  };
  Object.defineProperties(nav, {
    clientHeight: { value: 983 },
    scrollHeight: { get() { return nav.children.length * 50; } },
    scrollTop: {
      get() { return scrollTopValue; },
      set(v) {
        scrollTopValue = v;
        nav.scrollTopValues.push(v);
        if (v >= nav.scrollHeight - nav.clientHeight) {
          nav.scrollsToBottom += 1;
          if (renderTimer) clearTimeout(renderTimer);
          renderTimer = setTimeout(renderNextBatch, renderDelayMs);
        } else if (v === 0) {
          const removed = nav.children.splice(FIRST_SCREEN_ROWS);
          nav.unmountedRows += removed.length;
          rows.splice(FIRST_SCREEN_ROWS);
        }
      },
    },
  });
  const body = makeNode({ tag: "BODY", text: "", children: [nav] });
  const doc = {
    title: "Reply Exactly R38 - ChatGPT",
    body,
    querySelectorAll: (selector) => findAll(body, selector),
    querySelector: (selector) => findAll(body, selector)[0] || null,
  };
  return {
    doc, location, nav, rows,
    dispose() { if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; } },
  };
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

const PHASE1_PLAIN = {
  success: true,
  rect: { x: 100, y: 50, width: 20, height: 10 },
  menuButton: { tag: "BUTTON", ariaLabel: "聊天操作", text: "" },
  preClickMenuToken: "wfa-test-token-1",
  visibilityState: "visible",
  hasFocus: true,
  readyState: "complete",
  hovered: false,
};

const PROBE_SCROLL = { scrolledSteps: 1, scrollerFound: true, linksSeen: 20, linksAtLastScroll: 20 };

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Scripted mock CDP (adapted from tests/r36-single-cleanup-diagnostics.test.js).
// The settle probe returns the R37 live shape: it scrolled to load the
// target, then failed its short wait with the snapshot nested under
// diagnostics.scroll. Phase 1 then succeeds WITHOUT any scroll.
function scriptedCdp({ phase1 = PHASE1_PLAIN } = {}, state = {}, events = null) {
  const cdp = {
    send: async (method, params = {}) => {
      if (method !== "Runtime.evaluate") return {};
      const expr = String(params?.expression || "");
      if (expr.includes("settle probe")) {
        if (events) events.push("settle");
        return { result: { value: { success: false, reason: "current_session_link_not_found", diagnostics: { scroll: PROBE_SCROLL } } } };
      }
      if (expr.includes("hover check: hover state")) {
        if (events) events.push("hovercheck");
        return { result: { value: { success: true, readyState: "complete", hovered: true } } };
      }
      if (expr.includes("click point: elementFromPoint")) {
        if (events) events.push("clickpoint");
        return { result: { value: { success: false, reason: "unexpected_script:clickpoint" } } };
      }
      let kind = "unknown";
      let value = null;
      if (expr.includes("delete_pre_click_token_missing")) {
        kind = "phase2";
        value = { success: true, verified: "route_changed", menuSeenAt: Date.now() };
      } else if (expr.includes("menuButton: {")) {
        kind = "phase1";
        value = phase1;
      } else if (expr.includes("clickButton(menuBtn)")) {
        kind = "legacy";
        value = { success: true, verified: "route_changed" };
      }
      if (events) events.push(kind);
      return { result: { value: value ?? { success: false, reason: "unexpected_script:" + kind } } };
    },
    close() {},
  };
  return cdp;
}

function recordingDriver(events, state) {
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
      return { x: 100, y: 50, method: "trusted-move", trajectory: "bezier" };
    },
    dispatchTrustedClick: async () => {
      events.push("click");
      state.clickAt = Date.now();
    },
  };
}

test("R38 del: a probe that scrolled then failed still lends its scroll to a no-scroll phase-1 success (R37 live shape)", async () => {
  const events = [];
  const state = {};
  const cdp = scriptedCdp({}, state, events);
  const driver = recordingDriver(events, state);
  const del = makeDeleteConversation({
    cdp,
    driver,
    adapters: { chatgpt: chatgptAdapter },
    sleep: async () => {},
    random: () => 0.5,
  });
  const outcome = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(outcome.success, true);
  // The probe did the scrolling; phase 1 found the link for free. The
  // probe's scroll must survive into the success diagnostics — the old
  // top-level-only capture dropped it (nested under diagnostics.scroll)
  // and the live JSON had no scroll fields at all.
  assert.deepEqual(outcome.diagnostics, { scroll: PROBE_SCROLL });
});

test("R38 del: a top-level probe scroll still wins over a nested one (fresh snapshot first)", async () => {
  const events = [];
  const state = {};
  const cdp = scriptedCdp({}, state, events);
  // Rewrite the probe to carry the scroll top-level instead of nested.
  const origSend = cdp.send;
  cdp.send = async (method, params = {}) => {
    const res = await origSend(method, params);
    if (String(params?.expression || "").includes("settle probe")) {
      return { result: { value: { success: false, reason: "current_session_link_not_found", scroll: { scrolledSteps: 2, scrollerFound: true, linksSeen: 21, linksAtLastScroll: 21 } } } };
    }
    return res;
  };
  const driver = recordingDriver(events, state);
  const del = makeDeleteConversation({
    cdp,
    driver,
    adapters: { chatgpt: chatgptAdapter },
    sleep: async () => {},
    random: () => 0.5,
  });
  const outcome = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(outcome.success, true);
  assert.deepEqual(outcome.diagnostics, { scroll: { scrolledSteps: 2, scrollerFound: true, linksSeen: 21, linksAtLastScroll: 21 } });
});

test("R38 adapter phase 1: button-not-found after a scrolled lookup carries diagnostics.scroll", async () => {
  const { doc, location, nav, dispose } = makeSidebarDocument({
    initialHrefs: firstScreenHrefs(20),
    batches: [
      [otherHref(20), otherHref(21), otherHref(22), otherHref(23), otherHref(24), TARGET_PATH],
    ],
    renderDelayMs: 300,
    noTargetButton: true,
  });
  try {
    const res = await runPageJs(
      chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL, FAST_PHASE1_SCROLL),
      doc, location, makeWindow(),
    );
    assert.equal(res.success, false);
    assert.equal(res.reason, "session_menu_button_not_found");
    // The lookup scrolled to load the target row; the failure must say
    // so — the old return carried no snapshot at all.
    assert.equal(nav.scrollsToBottom >= 1, true);
    assert.deepEqual(res.diagnostics.scroll, {
      scrolledSteps: 1,
      scrollerFound: true,
      linksSeen: 20,
      linksAtLastScroll: 20,
    });
  } finally {
    dispose();
  }
});

test("R38 adapter phase 1: scrolled lookup success carries linksAtLastScroll in the scroll snapshot", async () => {
  const { doc, location, nav, dispose } = makeSidebarDocument({
    initialHrefs: firstScreenHrefs(20),
    batches: [
      [otherHref(20), otherHref(21), otherHref(22), otherHref(23), otherHref(24), TARGET_PATH],
    ],
    renderDelayMs: 1200,
  });
  try {
    const res = await runPageJs(
      chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL, FAST_PHASE1_SCROLL),
      doc, location, makeWindow(),
    );
    assert.equal(res.success, true);
    assert.deepEqual(res.scroll, {
      scrolledSteps: 1,
      scrollerFound: true,
      linksSeen: 20,
      linksAtLastScroll: 20,
    });
    assert.equal(nav.scrollsToBottom, 1);
  } finally {
    dispose();
  }
});

test("R38 del legacy: a legacy success carrying scroll keeps diagnostics (was a bare { success: true })", async () => {
  const events = [];
  const state = {};
  const legacyValue = { success: true, verified: "route_changed", scroll: { scrolledSteps: 1, scrollerFound: true, linksSeen: 20, linksAtLastScroll: 20 } };
  const cdp = {
    send: async (method, params = {}) => {
      if (method !== "Runtime.evaluate") return {};
      events.push("legacy");
      return { result: { value: legacyValue } };
    },
    close() {},
  };
  // Legacy-only adapter (no two-phase functions) and a driver without
  // dispatchTrustedClick, so del takes the legacy path.
  const del = makeDeleteConversation({
    cdp,
    driver: { openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }) },
    adapters: { chatgpt: { buildDeleteConversationJs: () => "legacy-script" } },
    sleep: async () => {},
    random: () => 0.5,
  });
  const outcome = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(outcome.success, true);
  assert.deepEqual(outcome.diagnostics, { scroll: legacyValue.scroll });
});

test("R38 adapter legacy: button-not-found after a scrolled lookup carries diagnostics.scroll", async () => {
  const { doc, location, nav, dispose } = makeSidebarDocument({
    initialHrefs: firstScreenHrefs(20),
    batches: [
      [otherHref(20), otherHref(21), otherHref(22), otherHref(23), otherHref(24), TARGET_PATH],
    ],
    renderDelayMs: 300,
    noTargetButton: true,
  });
  try {
    const res = await runPageJs(
      chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
      doc, location, makeWindow(),
    );
    assert.equal(res.success, false);
    assert.equal(res.reason, "session_menu_button_not_found");
    assert.equal(nav.scrollsToBottom >= 1, true);
    assert.deepEqual(res.diagnostics.scroll, {
      scrolledSteps: 1,
      scrollerFound: true,
      linksSeen: 20,
      linksAtLastScroll: 20,
    });
  } finally {
    dispose();
  }
});

test("R38 del end-to-end: real adapter lookup scrolls the target in, success carries diagnostics.scroll", async () => {
  const { doc, location, nav, dispose } = makeSidebarDocument({
    initialHrefs: firstScreenHrefs(20),
    batches: [
      [otherHref(20), otherHref(21), otherHref(22), otherHref(23), otherHref(24), TARGET_PATH],
    ],
    renderDelayMs: 300,
  });
  try {
    const events = [];
    const state = {};
    // Mock CDP that really evaluates the probe / phase-1 scripts
    // against the fake DOM and scripts the rest (phase 2, hover
    // check, click-point probe) like the R36 harness. Phase 2 is
    // scripted: the mocked trusted click cannot open a real Radix
    // menu in the fake DOM, and the menu mechanics are covered by
    // the R19/R20/R28 tests — this test is about the lookup scroll
    // plumbing, not the menu. NOTE the key order: the phase-2 script
    // also contains a "menuButton: {" literal, so its marker must be
    // checked first.
    const cdp = {
      send: async (method, params = {}) => {
        if (method !== "Runtime.evaluate") return {};
        const expr = String(params?.expression || "");
        if (expr.includes("delete_pre_click_token_missing")) {
          events.push("phase2");
          return { result: { value: { success: true, verified: "route_changed", menuSeenAt: Date.now() } } };
        }
        if (expr.includes("settle probe")) {
          events.push("settle");
          return { result: { value: await runPageJs(expr, doc, location, makeWindow()) } };
        }
        if (expr.includes("menuButton: {")) {
          events.push("phase1");
          return { result: { value: await runPageJs(expr, doc, location, makeWindow()) } };
        }
        if (expr.includes("hover check: hover state")) {
          events.push("hovercheck");
          return { result: { value: { success: true, readyState: "complete", hovered: true } } };
        }
        if (expr.includes("click point: elementFromPoint")) {
          events.push("clickpoint");
          return { result: { value: { success: false, reason: "unexpected_script:clickpoint" } } };
        }
        events.push("unknown");
        return { result: { value: { success: false, reason: "unexpected_script" } } };
      },
      close() {},
    };
    const driver = recordingDriver(events, state);
    const del = makeDeleteConversation({
      cdp,
      driver,
      adapters: { chatgpt: chatgptAdapter },
      sleep: async () => {},
      random: () => 0.5,
    });
    const outcome = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
    assert.equal(outcome.success, true);
    assert.equal(typeof outcome.menuOpenMs, "number");
    // The lookup scrolled (probe and/or phase 1); whichever evaluate
    // did it, the scroll must be in the success diagnostics.
    assert.deepEqual(outcome.diagnostics, {
      scroll: { scrolledSteps: 1, scrollerFound: true, linksSeen: 20, linksAtLastScroll: 20 },
    });
    assert.equal(nav.scrollsToBottom >= 1, true);
  } finally {
    dispose();
  }
});
