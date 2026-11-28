import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import { deleteOneOffConversation, makeDeleteConversation } from "../src/engines/cdp-cleanup.js";
import { cleanupCreatedConversations, saveSession } from "../src/browser/conversation-store.js";

// ---------------------------------------------------------------------------
// R28 item 2 — cleanup 结果加菜单打开耗时字段 menuOpenMs.
// R27 live (target f2b6e6c): the cleanup record had only status /
// provider / conversationUrl — no click-to-menu-open latency, although
// the task book has asked for it since r22. del now measures it in the
// two-phase flow: Date.now() just before the trusted click is dispatched
// (clickDispatchedAt) minus the first menu sighting the phase-2 poll
// reports (menuSeenAt, page clock — same machine wall clock), so the
// field is click dispatch -> menu visible ONLY: settle / hover / dwell
// time is excluded by construction (the clock starts at dispatch).
// Success and failure both carry it; a failure where the menu never
// opened carries menuOpenMs null, never fabricated. The one-off cleanup
// record and the bulk failed / onResult entries pass it through.
// No test here touches a live browser.
// ---------------------------------------------------------------------------

const TARGET_URL = "https://chatgpt.com/c/target-1";
const SETTLE_RECT = { x: 100, y: 50, width: 20, height: 10 };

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

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- Scripted mock CDP (adapted from tests/r26-chatgpt-delete-hover-retry.test.js) ---
//
// phase2 may be a value or a function of the shared state ({ clickAt });
// phase2DelayMs sleeps for real before answering phase 2, so the menu
// "opens" that long after the click; phase2Throws makes the phase-2
// evaluate throw. The shared state also carries the click timestamp the
// recording driver stamps in dispatchTrustedClick.
function scriptedCdp({ phase1 = null, phase2 = null, phase2DelayMs = 0, phase2Throws = null, settleRects = null, hoverCheck = null } = {}, state = {}, events = null) {
  const calls = [];
  let settleIdx = 0;
  const cdp = {
    calls,
    send: async (method, params = {}) => {
      if (method !== "Runtime.evaluate") return {};
      const expr = String(params?.expression || "");
      if (expr.includes("settle probe")) {
        calls.push("settle");
        if (events) events.push("settle");
        const list = settleRects ?? [SETTLE_RECT];
        const rect = list[Math.min(settleIdx, list.length - 1)];
        settleIdx += 1;
        const value = rect ? { success: true, rect } : { success: false, reason: "session_menu_button_not_found" };
        return { result: { value } };
      }
      if (expr.includes("hover check: hover state")) {
        calls.push("hovercheck");
        if (events) events.push("hovercheck");
        return { result: { value: hoverCheck ?? { success: false, reason: "unexpected_script:hovercheck" } } };
      }
      if (expr.includes("click point: elementFromPoint")) {
        calls.push("clickpoint");
        if (events) events.push("clickpoint");
        return { result: { value: { success: false, reason: "unexpected_script:clickpoint" } } };
      }
      let kind = "unknown";
      let value = null;
      if (expr.includes("delete_pre_click_token_missing")) {
        kind = "phase2";
        if (phase2Throws) throw new Error(phase2Throws);
        if (phase2DelayMs) await realSleep(phase2DelayMs);
        value = typeof phase2 === "function" ? phase2(state) : phase2;
      } else if (expr.includes("menuButton: {")) {
        kind = "phase1";
        value = phase1;
      } else if (expr.includes("clickButton(menuBtn)")) {
        kind = "legacy";
        value = { success: true, verified: "route_changed" };
      }
      calls.push(kind);
      if (events) events.push(kind);
      return { result: { value: value ?? { success: false, reason: "unexpected_script:" + kind } } };
    },
  };
  return cdp;
}

function recordingDriver(events, state, { hoverThrows = false } = {}) {
  return {
    openTab: async () => {
      events.push("openTab");
      return { targetId: "tab-1", sessionId: "s1" };
    },
    activateTab: async () => {
      events.push("activate");
      return { targetId: "tab-1", activated: true };
    },
    moveMouseTo: async (cdpArg, sessionId, point, opts) => {
      events.push("hover");
      if (hoverThrows) throw new Error("Input.dispatchMouseEvent failed");
      return { ...point, method: "trusted-move", trajectory: "bezier" };
    },
    dispatchTrustedClick: async (cdpArg, sessionId, point, opts) => {
      events.push("click");
      state.clickAt = Date.now();
    },
  };
}

function delDeps({ cdp, driver, sleep, random = () => 0.5 } = {}) {
  return makeDeleteConversation({
    cdp,
    driver: driver ?? { openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }) },
    adapters: { chatgpt: chatgptAdapter },
    sleep: sleep ?? (async () => {}),
    random,
  });
}

// ---------------------------------------------------------------------------
// del orchestration — menuOpenMs
// ---------------------------------------------------------------------------

test("R28 item 2 del: menu opening ~120 ms after the click reports menuOpenMs ~= 120, settle/hover excluded", async () => {
  const events = [];
  const sleeps = [];
  const state = {};
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    // The menu "opens" 120 ms after the click: the phase-2 evaluate
    // sleeps for real, then reports the sighting time.
    phase2: () => ({ success: true, verified: "route_changed", menuSeenAt: Date.now() }),
    phase2DelayMs: 120,
    hoverCheck: { success: true, readyState: "complete", hovered: true },
  }, state, events);
  const driver = recordingDriver(events, state);
  // REAL sleeps here, on purpose: the settle interval (500 ms) and the
  // hover dwell (500 ms) both run before the click, so a clock that
  // wrongly started at navigation / phase 1 would read ~1120 ms. The
  // field must read ~120 ms — click dispatch -> menu visible only.
  const del = delDeps({ cdp, driver, sleep: async (ms) => { sleeps.push(ms); await realSleep(ms); } });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, true);
  assert.deepEqual(sleeps, [500, 500]);
  assert.ok(res.menuOpenMs >= 100 && res.menuOpenMs < 400,
    `menuOpenMs ~= 120, got ${res.menuOpenMs} (settle/dwell must not be counted)`);
});

test("R28 item 2 del: menu never opens -> menuOpenMs is null, reason and diagnostics kept", async () => {
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2: {
      success: false,
      reason: "delete_menu_not_opened",
      menuSeenAt: null,
      diagnostics: { detail: "按钮已点击但无可见菜单", waitedMs: 5000 },
    },
    hoverCheck: { success: true, readyState: "complete", hovered: true },
  });
  const driver = recordingDriver([], {});
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_not_opened");
  assert.equal(res.menuOpenMs, null);
  assert.equal(res.diagnostics.waitedMs, 5000);
});

test("R28 item 2 del: menu opened but delete item missing -> menuOpenMs is still a number", async () => {
  const state = {};
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    // The menu was seen 80 ms after the click; only the delete item was
    // missing, so the latency is real and must be reported, not nulled.
    phase2: ({ clickAt }) => ({
      success: false,
      reason: "delete_menu_item_not_found",
      menuSeenAt: clickAt + 80,
      diagnostics: { menuItems: [["置顶 P", "重命名 R"]] },
    }),
    hoverCheck: { success: true, readyState: "complete", hovered: true },
  }, state);
  const driver = recordingDriver([], state);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_item_not_found");
  assert.ok(typeof res.menuOpenMs === "number" && res.menuOpenMs >= 75 && res.menuOpenMs < 200,
    `menuOpenMs ~= 80, got ${res.menuOpenMs}`);
});

test("R28 item 2 del: phase-1 failure -> no click dispatched, menuOpenMs is null", async () => {
  const state = {};
  const cdp = scriptedCdp({
    phase1: { success: false, reason: "session_menu_button_not_found" },
    settleRects: [null],
  }, state);
  const driver = recordingDriver([], state);
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.deepEqual(res, { success: false, reason: "session_menu_button_not_found", menuOpenMs: null });
  assert.equal(state.clickAt, undefined);
});

test("R28 item 2 del: phase-2 evaluate throwing -> menuOpenMs is null, never fabricated", async () => {
  const cdp = scriptedCdp({
    phase1: PHASE1_OK,
    phase2Throws: "session_detached",
    hoverCheck: { success: true, readyState: "complete", hovered: true },
  });
  const driver = recordingDriver([], {});
  const del = delDeps({ cdp, driver });
  const res = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "session_detached");
  // The click went out and the menu may have opened — but del never
  // observed it, so the field is null, not a guess.
  assert.equal(res.menuOpenMs, null);
});

// ---------------------------------------------------------------------------
// Adapter — buildDeleteMenuPollJs reports menuSeenAt
// ---------------------------------------------------------------------------
// Compact fake DOM (subset of tests/r20-chatgpt-delete-trusted-click.test.js):
// sidebar link + one visible menu with a delete item + confirm dialog.
// The delete item's click reveals the dialog; the confirm click navigates.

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
        if (!n.visible) return { left: 0, top: 0, width: 0, height: 0 };
        n = n.parentElement;
      }
      return { left: 0, top: 0, width: 12, height: 12 };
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

function runPageJs(js, doc, location, window) {
  return new Function("document", "location", "window", `"use strict"; return (${js});`)(doc, location, window);
}

function makeMenuDocument({ menuVisible = true } = {}) {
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
  const items = ["置顶 P", "重命名 R", "分享", "锁定", "移至项目", "归档 A", "删除"].map((text) => {
    const node = makeNode({ tag: "BUTTON", attrs: { role: "button" }, text });
    if (text === "删除") {
      node.click = () => { node.clicked = true; confirmDialog.visible = true; };
    }
    return node;
  });
  const menu = makeNode({
    tag: "DIV", attrs: { role: "menu" }, visible: menuVisible, children: items,
  });
  const link = makeNode({
    tag: "A", attrs: { href: "/c/target-1", "aria-current": "page" }, text: "Current chat",
  });
  const nav = makeNode({ tag: "NAV", children: [makeNode({ tag: "DIV", children: [link] })] });
  const body = makeNode({ tag: "BODY", text: "", children: [nav, menu, confirmDialog] });
  const doc = {
    title: "Current chat - ChatGPT",
    body,
    querySelectorAll: (selector) => findAll(body, selector),
    querySelector: (selector) => findAll(body, selector)[0] || null,
  };
  return { doc, location, refs: { menu, confirmDialog, items } };
}

test("R28 item 2 adapter: menu already open -> success carries menuSeenAt", async () => {
  const { doc, location, refs } = makeMenuDocument({ menuVisible: true });
  const before = Date.now();
  const res = await runPageJs(
    chatgptAdapter.buildDeleteMenuPollJs(TARGET_URL, "wfa-test-token-1"),
    doc, location, makeWindow(),
  );
  const after = Date.now();
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(refs.items[6].clicked, true);
  assert.equal(typeof res.menuSeenAt, "number");
  assert.ok(res.menuSeenAt >= before && res.menuSeenAt <= after);
});

test("R28 item 2 adapter: menu never opens -> delete_menu_not_opened carries menuSeenAt null", async () => {
  const { doc, location } = makeMenuDocument({ menuVisible: false });
  const res = await runPageJs(
    chatgptAdapter.buildDeleteMenuPollJs(TARGET_URL, "wfa-test-token-1", { tag: "BUTTON", ariaLabel: "聊天操作", text: "" }),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_not_opened");
  assert.equal(res.menuSeenAt, null);
  assert.equal(res.diagnostics.waitedMs, 5000);
});

// ---------------------------------------------------------------------------
// Plumbing — one-off record and bulk entries
// ---------------------------------------------------------------------------

async function withHome(run) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r28-menu-open-ms-"));
  try {
    return await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("R28 item 2 plumbing: deleteOneOffConversation record carries menuOpenMs", async () => {
  await withHome(async (home) => {
    const state = {};
    const events = [];
    const cdp = scriptedCdp({
      phase1: PHASE1_OK,
      phase2: ({ clickAt }) => ({ success: true, verified: "route_changed", menuSeenAt: clickAt + 60 }),
      hoverCheck: { success: true, readyState: "complete", hovered: true },
    }, state, events);
    cdp.close = () => {};
    const driver = {
      openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }),
      dispatchTrustedClick: async () => { state.clickAt = Date.now(); },
    };
    const res = await deleteOneOffConversation({
      home,
      provider: "chatgpt",
      conversationUrl: TARGET_URL,
      recover: async () => ({ chrome: { port: 9222 } }),
      connect: async () => cdp,
      driver,
      adapters: { chatgpt: chatgptAdapter },
    });
    assert.equal(res.status, "deleted");
    assert.equal(res.provider, "chatgpt");
    assert.equal(res.conversationUrl, TARGET_URL);
    assert.ok(typeof res.menuOpenMs === "number" && res.menuOpenMs >= 55 && res.menuOpenMs < 200,
      `menuOpenMs ~= 60, got ${res.menuOpenMs}`);
  });
});

test("R28 item 2 plumbing: deleteOneOffConversation without a measured latency records null, never fabricated", async () => {
  await withHome(async (home) => {
    const fakeCdp = {
      send: async (method, params) => {
        if (method === "Runtime.evaluate") return { result: { value: { success: true } } };
        if (method === "Target.closeTarget") return {};
        throw new Error(`unexpected CDP ${method}`);
      },
      close: () => {},
    };
    const res = await deleteOneOffConversation({
      home,
      provider: "chatgpt",
      conversationUrl: TARGET_URL,
      recover: async () => ({ chrome: { port: 9222 } }),
      connect: async () => fakeCdp,
      driver: { openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }) },
      adapters: {
        // Legacy-only adapter: no two-phase flow, no trusted-click
        // timestamp, so there is nothing to measure.
        chatgpt: { buildDeleteConversationJs: (url) => `delete(${JSON.stringify(url)})` },
      },
    });
    assert.equal(res.status, "deleted");
    assert.equal(res.menuOpenMs, null);
  });
});

test("R28 item 2 plumbing: bulk cleanup passes menuOpenMs through on failed and onResult entries", async () => {
  await withHome(async (home) => {
    await saveSession(home, "chatgpt", "r28-a", {
      conversationUrl: "https://chatgpt.com/c/created-1",
      turnCount: 1,
      createdByRun: true,
      createdRunId: "run-a",
    });
    await saveSession(home, "chatgpt", "r28-b", {
      conversationUrl: "https://chatgpt.com/c/created-2",
      turnCount: 1,
      createdByRun: true,
      createdRunId: "run-b",
    });
    const seen = [];
    const result = await cleanupCreatedConversations(home, "chatgpt", "r28-a", {
      runId: "run-a",
      deleteConversation: async () => ({ success: false, reason: "delete_menu_not_opened", menuOpenMs: null }),
      onResult: async (entry) => { seen.push(entry); },
    });
    assert.deepEqual(result.failed, [{ conversationUrl: "https://chatgpt.com/c/created-1", reason: "delete_menu_not_opened", menuOpenMs: null }]);
    assert.deepEqual(seen, [{ conversationUrl: "https://chatgpt.com/c/created-1", status: "failed", reason: "delete_menu_not_opened", menuOpenMs: null }]);

    const seen2 = [];
    const result2 = await cleanupCreatedConversations(home, "chatgpt", "r28-b", {
      runId: "run-b",
      deleteConversation: async () => ({ success: true, menuOpenMs: 137 }),
      onResult: async (entry) => { seen2.push(entry); },
    });
    // The bulk deleted list stays bare URL strings by design; the
    // per-URL onResult entry is what carries the latency.
    assert.deepEqual(result2.deleted, ["https://chatgpt.com/c/created-2"]);
    assert.deepEqual(seen2, [{ conversationUrl: "https://chatgpt.com/c/created-2", status: "deleted", menuOpenMs: 137 }]);
  });
});
