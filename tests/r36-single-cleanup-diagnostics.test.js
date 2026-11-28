import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import {
  deleteOneOffConversation,
  makeDeleteConversation,
  runCdpCleanup,
} from "../src/engines/cdp-cleanup.js";

// ---------------------------------------------------------------------------
// R36/item 3 — single `--url` cleanup output carries menuOpenMs + scroll
// diagnostics.
//
// R35 live (target 1cb10c4, REPORT-914e85f9.md item 7): the deep session
// 6b09e4a1 WAS deleted, but the single cleanup JSON carried NO menuOpenMs
// and NO scroll fields — the scrollIntoView mechanism was proved only by
// outcome (failed twice in r34, deleted now), never by a diagnostic
// field. Root cause, three drops in a row: (1) del's two-phase success
// return carried only { success, menuOpenMs } — failResult merged the
// scroll diagnostics into failures only; (2) deleteOneOffConversation's
// success return dropped outcome.diagnostics; (3) runCdpCleanup's --url
// path attached menuOpenMs/diagnostics to failed entries only, never to
// the deleted session. Fix: each layer passes the diagnostics through
// when real (r18/r21 only-when-real rule — a delete that never scrolled
// keeps the bare shape). The aggregate `deleted` stays bare URL strings
// (Q1 = B: no breaking change); the fields land on the session object.
// No test here touches a live browser.
// ---------------------------------------------------------------------------

const TARGET_URL = "https://chatgpt.com/c/target-1";
const SETTLE_RECT = { x: 100, y: 50, width: 20, height: 10 };

const PHASE1_SCROLLED = {
  success: true,
  rect: { x: 100, y: 50, width: 20, height: 10 },
  menuButton: { tag: "BUTTON", ariaLabel: "聊天操作", text: "" },
  preClickMenuToken: "wfa-test-token-1",
  visibilityState: "visible",
  hasFocus: true,
  readyState: "complete",
  hovered: false,
  scroll: { scrolledSteps: 2, scrollerFound: true, linksSeen: 21 },
  scrolledIntoView: true,
};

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

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Scripted mock CDP (adapted from tests/r28-chatgpt-delete-menu-open-ms.test.js).
function scriptedCdp({ phase1 = null, phase2 = null, phase2DelayMs = 0, settleRects = null, hoverCheck = null } = {}, state = {}, events = null) {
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

function delDeps({ cdp, driver, sleep, random = () => 0.5 } = {}) {
  return makeDeleteConversation({
    cdp,
    driver: driver ?? { openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }) },
    adapters: { chatgpt: chatgptAdapter },
    sleep: sleep ?? (async () => {}),
    random,
  });
}

function mockBrowser({ phase1, phase2DelayMs = 10 } = {}) {
  const events = [];
  const state = {};
  const cdp = scriptedCdp({
    phase1,
    phase2: () => ({ success: true, verified: "route_changed", menuSeenAt: Date.now() }),
    phase2DelayMs,
    hoverCheck: { success: true, readyState: "complete", hovered: true },
  }, state, events);
  const driver = recordingDriver(events, state);
  const recover = async () => ({ action: "ADOPT", chrome: { pid: 123, port: 9222 } });
  const connect = async () => cdp;
  return { events, state, cdp, driver, recover, connect };
}

test("R36/item 3 del: a scrolled-into-view success carries diagnostics.scroll + scrolledIntoView", async () => {
  const { cdp, driver } = mockBrowser({ phase1: PHASE1_SCROLLED });
  const del = delDeps({ cdp, driver });
  const outcome = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(outcome.success, true);
  assert.equal(typeof outcome.menuOpenMs, "number");
  assert.ok(outcome.menuOpenMs >= 0);
  assert.deepEqual(outcome.diagnostics, {
    scroll: { scrolledSteps: 2, scrollerFound: true, linksSeen: 21 },
    scrolledIntoView: true,
  });
});

test("R36/item 3 del: a no-scroll success keeps the bare shape (no diagnostics key)", async () => {
  const { cdp, driver } = mockBrowser({ phase1: PHASE1_PLAIN });
  const del = delDeps({ cdp, driver });
  const outcome = await del({ provider: "chatgpt", conversationUrl: TARGET_URL });
  assert.equal(outcome.success, true);
  assert.equal(typeof outcome.menuOpenMs, "number");
  assert.equal("diagnostics" in outcome, false);
});

test("R36/item 3 deleteOneOffConversation: deleted carries menuOpenMs + diagnostics", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r36-cleanup-"));
  try {
    const { driver, recover, connect } = mockBrowser({ phase1: PHASE1_SCROLLED });
    const result = await deleteOneOffConversation({
      home,
      provider: "chatgpt",
      conversationUrl: TARGET_URL,
      recover,
      connect,
      driver,
      adapters: { chatgpt: chatgptAdapter },
    });
    assert.equal(result.status, "deleted");
    assert.equal(typeof result.menuOpenMs, "number");
    assert.deepEqual(result.diagnostics, {
      scroll: { scrolledSteps: 2, scrollerFound: true, linksSeen: 21 },
      scrolledIntoView: true,
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("R36/item 3 runCdpCleanup --url: session carries menuOpenMs + diagnostics, aggregate.deleted stays bare strings", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r36-cleanup-url-"));
  try {
    const { driver, recover, connect } = mockBrowser({ phase1: PHASE1_SCROLLED });
    const aggregate = await runCdpCleanup({
      home,
      url: TARGET_URL,
      recover,
      connect,
      driver,
      adapters: { chatgpt: chatgptAdapter },
    });
    assert.equal(aggregate.status, "done");
    assert.deepEqual(aggregate.deleted, [TARGET_URL]);
    assert.equal(aggregate.menuOpenMs, undefined);
    assert.equal(aggregate.diagnostics, undefined);
    assert.equal(aggregate.sessions.length, 1);
    const session = aggregate.sessions[0];
    assert.deepEqual(session.deleted, [TARGET_URL]);
    assert.equal(typeof session.menuOpenMs, "number");
    assert.deepEqual(session.diagnostics, {
      scroll: { scrolledSteps: 2, scrollerFound: true, linksSeen: 21 },
      scrolledIntoView: true,
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
