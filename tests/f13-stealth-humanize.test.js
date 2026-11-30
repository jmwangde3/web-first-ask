// F13 (2026-11-27, round 13): stealth & humanization hardening.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildChromeArgs } from "../src/browser/launch.js";
import { attachTab, submitTurn } from "../src/browser/driver.js";
import {
  clearIsolatedWorldCache,
  createSeededRandom,
  dispatchTrustedClick,
  ensureIsolatedWorld,
  evaluatePage,
  moveMouseTo,
  randomPointInRect,
  resolveHostTimezone,
  shouldOverrideTimezone,
} from "../src/browser/humanize.js";
import { makeDeleteConversation, runCdpCleanup } from "../src/engines/cdp-cleanup.js";

// --- Chrome launch flags ---
// R14 item 1 (2026-11-27, round 14): the four background anti-throttling
// switches are restored — round-13 live verification showed removing them
// lets Chrome throttle background tabs and swallow submits, so they are
// required in every mode. Their presence is asserted in
// tests/r14-item1-background-throttling.test.js; only --restore-last-session
// (D10) stays absent here.

test("F13 launch: --restore-last-session gone, kept switches stay", () => {
  for (const mode of ["background", "visible", "headless", "headful"]) {
    const args = buildChromeArgs({ userDataDir: "/tmp/profile", mode });
    for (const flag of [
      "--restore-last-session",
    ]) {
      assert.ok(!args.includes(flag), `${mode} must not include ${flag}`);
    }
    for (const flag of [
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-blink-features=AutomationControlled",
      "--disable-session-crashed-bubble",
      "--hide-crash-restore-bubble",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    ]) {
      assert.ok(args.includes(flag), `${mode} must include ${flag}`);
    }
  }
});

// --- Host timezone auto-detect ---

test("F13 timezone: resolve/shouldOverride skip the override only on Asia/Tokyo", () => {
  assert.equal(resolveHostTimezone("Asia/Tokyo"), "Asia/Tokyo");
  assert.equal(resolveHostTimezone("  America/New_York "), "America/New_York");
  assert.equal(typeof resolveHostTimezone(), "string");
  assert.equal(shouldOverrideTimezone("Asia/Tokyo"), false);
  assert.equal(shouldOverrideTimezone("America/New_York"), true);
  assert.equal(shouldOverrideTimezone(null), true);
  assert.equal(shouldOverrideTimezone(undefined), true);
});

function timezoneMockCdp() {
  const calls = [];
  return {
    calls,
    send: async (method, params, sessionId) => {
      calls.push({ method, params, sessionId });
      if (method === "Target.attachToTarget") return { sessionId: "sess-tz" };
      return {};
    },
  };
}

test("F13 timezone: attachTab skips the override when the host is already Asia/Tokyo", async () => {
  const cdp = timezoneMockCdp();
  const res = await attachTab(cdp, "target-tz", { hostTimezone: "Asia/Tokyo" });
  assert.equal(res.sessionId, "sess-tz");
  assert.equal(res.hostTimezone, "Asia/Tokyo");
  assert.equal(res.timezoneOverridden, false);
  assert.equal(cdp.calls.some((c) => c.method === "Emulation.setTimezoneOverride"), false);
});

test("F13 timezone: attachTab still overrides for any other host timezone", async () => {
  const cdp = timezoneMockCdp();
  const res = await attachTab(cdp, "target-tz", { hostTimezone: "America/New_York" });
  assert.equal(res.hostTimezone, "America/New_York");
  assert.equal(res.timezoneOverridden, true);
  const call = cdp.calls.find((c) => c.method === "Emulation.setTimezoneOverride");
  assert.ok(call);
  assert.deepEqual(call.params, { timezoneId: "Asia/Tokyo" });
  assert.equal(call.sessionId, "sess-tz");
});

// --- Randomized click point + trusted click ---

test("F13 click point: seeded random is deterministic and stays inside the inset rect", () => {
  const rect = { x: 100, y: 200, width: 60, height: 30 };
  const a = randomPointInRect(rect, createSeededRandom(42));
  const b = randomPointInRect(rect, createSeededRandom(42));
  assert.deepEqual(a, b);
  assert.ok(a.x >= 104 && a.x <= 156, `x ${a.x} inside inset rect`);
  assert.ok(a.y >= 204 && a.y <= 226, `y ${a.y} inside inset rect`);
  assert.equal(randomPointInRect({ x: 0, y: 0, width: 0, height: 10 }), null);
  assert.equal(randomPointInRect({ x: 0, y: 0, width: 10, height: -5 }), null);
  assert.equal(randomPointInRect(null), null);
});

test("F13 trusted click: dispatches move/press/release as trusted mouse events", async () => {
  const calls = [];
  const cdp = { send: async (method, params, sessionId) => { calls.push({ method, params, sessionId }); return {}; } };
  const res = await dispatchTrustedClick(cdp, "sess-click", { x: 120.5, y: 210 });
  assert.deepEqual(res, { x: 120.5, y: 210, method: "trusted-click", trajectory: "direct" });
  assert.deepEqual(calls.map((c) => c.method), [
    "Input.dispatchMouseEvent",
    "Input.dispatchMouseEvent",
    "Input.dispatchMouseEvent",
  ]);
  assert.deepEqual(calls[0].params, { type: "mouseMoved", x: 120.5, y: 210, button: "none" });
  assert.deepEqual(calls[1].params, { type: "mousePressed", x: 120.5, y: 210, button: "left", clickCount: 1 });
  assert.deepEqual(calls[2].params, { type: "mouseReleased", x: 120.5, y: 210, button: "left", clickCount: 1 });
  assert.ok(calls.every((c) => c.sessionId === "sess-click"));
  await assert.rejects(dispatchTrustedClick(cdp, "sess-click", null), /CLICK_POINT_REQUIRED/);
});

// --- Isolated-world evaluation ---

test("F13 isolated world: evaluatePage uses the world contextId when available", async () => {
  clearIsolatedWorldCache();
  const calls = [];
  const cdp = {
    send: async (method, params, sessionId) => {
      calls.push({ method, params, sessionId });
      if (method === "Page.createIsolatedWorld") return { contextId: 7 };
      return { result: { value: "probed" } };
    },
  };
  const res = await evaluatePage(cdp, "sess-iso-1", { expression: "1+1", returnByValue: true });
  assert.equal(res.result.value, "probed");
  const evalCall = calls.find((c) => c.method === "Runtime.evaluate");
  assert.equal(evalCall.params.contextId, 7);
  // Second call reuses the cached world: no second create.
  await evaluatePage(cdp, "sess-iso-1", { expression: "1+2", returnByValue: true });
  assert.equal(calls.filter((c) => c.method === "Page.createIsolatedWorld").length, 1);
  assert.equal(await ensureIsolatedWorld(cdp, "sess-iso-1"), 7);
});

test("F13 isolated world: unsupported browser falls back to main-world evaluate", async () => {
  clearIsolatedWorldCache();
  const calls = [];
  const cdp = {
    send: async (method, params) => {
      calls.push({ method, params });
      if (method === "Page.createIsolatedWorld") return {};
      return { result: { value: "main" } };
    },
  };
  assert.equal(await ensureIsolatedWorld(cdp, "sess-iso-2"), null);
  const res = await evaluatePage(cdp, "sess-iso-2", { expression: "1+1", returnByValue: true });
  assert.equal(res.result.value, "main");
  assert.equal(calls.find((c) => c.method === "Runtime.evaluate").params.contextId, undefined);
});

test("F13 isolated world: stale contextId is dropped and the probe retried in the main world", async () => {
  clearIsolatedWorldCache();
  let evalCalls = 0;
  const cdp = {
    send: async (method, params) => {
      if (method === "Page.createIsolatedWorld") return { contextId: 9 };
      if (method === "Runtime.evaluate") {
        evalCalls += 1;
        if (params.contextId === 9) throw new Error("No context with given id");
        return { result: { value: "recovered" } };
      }
      return {};
    },
  };
  const res = await evaluatePage(cdp, "sess-iso-3", { expression: "1+1", returnByValue: true });
  assert.equal(res.result.value, "recovered");
  assert.equal(evalCalls, 2);
});

// --- submitTurn: trusted click path ---

function submitMockCdp({ rect = { x: 100, y: 200, width: 60, height: 30 }, failTrustedClick = false } = {}) {
  const calls = [];
  let clicked = false;
  const cdp = {
    calls,
    send: async (method, params, sessionId) => {
      calls.push({ method, params, sessionId });
      if (method === "Page.createIsolatedWorld") return { contextId: 7 };
      if (method === "Input.dispatchMouseEvent") {
        if (failTrustedClick && params.type === "mousePressed") throw new Error("MOUSE_FAILED");
        clicked = params.type === "mouseReleased" ? true : clicked;
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr === "READ_STATE") {
          return { result: { value: JSON.stringify({ userTurns: clicked ? 1 : 0, answerTurns: 0, answerText: "", stopVisible: false, editorEmpty: clicked }) } };
        }
        if (expr.includes("visibleCount")) {
          return { result: { value: { exists: true, visibleCount: 1, enabledCount: 1, visible: true, disabled: false } } };
        }
        if (expr.includes("rect:")) {
          return rect
            ? { result: { value: { enabledCount: 1, rect } } }
            : { result: { value: { exists: true, visible: true, disabled: false } } };
        }
        if (expr.includes("btn.click()")) {
          clicked = true;
          return { result: { value: { clicked: true } } };
        }
        return { result: { value: {} } };
      }
      return {};
    },
  };
  return cdp;
}

const sendAdapter = {
  id: "test-send",
  sendSelector: "button.send",
  buildReadStateJs: () => "READ_STATE",
};

test("F13 submitTurn: trusted click at a seeded random point, ACK unchanged", async () => {
  clearIsolatedWorldCache();
  const cdp = submitMockCdp();
  const expected = randomPointInRect({ x: 100, y: 200, width: 60, height: 30 }, createSeededRandom(42));
  const res = await submitTurn(cdp, "sess-submit-1", sendAdapter, {
    sendButtonTimeoutMs: 500,
    pollIntervalMs: 50,
    submitAckTimeoutMs: 2000,
    submitAckPollIntervalMs: 50,
    sleep: async () => {},
    random: createSeededRandom(42),
    mouseTrajectory: "direct", // F10 remains opt-in; F13 uses a direct trusted move by default.
  });
  assert.equal(res.method, "click");
  assert.equal(res.clickMechanism, "trusted");
  assert.ok(typeof res.submittedAt === "number");
  const mouse = cdp.calls.filter((c) => c.method === "Input.dispatchMouseEvent");
  assert.deepEqual(mouse.map((c) => c.params.type), ["mouseMoved", "mousePressed", "mouseReleased"]);
  assert.equal(mouse[0].params.x, expected.x);
  assert.equal(mouse[0].params.y, expected.y);
  assert.equal(cdp.calls.some((c) => c.method === "Runtime.evaluate" && (c.params.expression || "").includes("btn.click()")), false);
  // Probes ran in the isolated world.
  assert.ok(cdp.calls.some((c) => c.method === "Runtime.evaluate" && c.params.contextId === 7));
});

test("F13 submitTurn: no usable rect falls back to the JS .click() path", async () => {
  clearIsolatedWorldCache();
  const cdp = submitMockCdp({ rect: null });
  const res = await submitTurn(cdp, "sess-submit-2", sendAdapter, {
    sendButtonTimeoutMs: 500,
    pollIntervalMs: 50,
    submitAckTimeoutMs: 2000,
    submitAckPollIntervalMs: 50,
    sleep: async () => {},
    random: createSeededRandom(1),
  });
  assert.equal(res.method, "click");
  assert.equal(res.clickMechanism, "js-fallback");
  assert.equal(cdp.calls.some((c) => c.method === "Input.dispatchMouseEvent"), false);
  assert.ok(cdp.calls.some((c) => c.method === "Runtime.evaluate" && (c.params.expression || "").includes("btn.click()")));
});

test("F13 submitTurn: a trusted click that throws mid-sequence never falls back to JS .click()", async () => {
  clearIsolatedWorldCache();
  const cdp = submitMockCdp({ failTrustedClick: true });
  await assert.rejects(
    submitTurn(cdp, "sess-submit-3", sendAdapter, {
      sendButtonTimeoutMs: 500,
      pollIntervalMs: 50,
      submitAckTimeoutMs: 2000,
      submitAckPollIntervalMs: 50,
      sleep: async () => {},
      random: createSeededRandom(1),
    }),
    (err) => err.code === "SEND_UNCONFIRMED",
  );
  assert.equal(cdp.calls.some((c) => c.method === "Runtime.evaluate" && (c.params.expression || "").includes("btn.click()")), false);
});

// --- Inter-batch long pause (already implemented in runCdpCleanup; F13 adds the missing regression test) ---

test("F13 inter-batch pause: cleanup waits 10-20s between sessions and 4-6s between deletes", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-f13-cleanup-"));
  try {
    const slept = [];
    const cdp = {
      send: async (method) => {
        if (method === "Runtime.evaluate") return { result: { value: { success: true } } };
        return {};
      },
      close: () => {},
    };
    const aggregate = await runCdpCleanup({
      home,
      sleep: async (ms) => { slept.push(ms); },
      random: () => 0,
      recover: async () => ({ chrome: { port: 9222 } }),
      connect: async () => cdp,
      driver: { openTab: async () => ({ targetId: "tab-1", sessionId: "sess-1" }) },
      adapters: { chatgpt: { buildDeleteConversationJs: () => "DELETE_JS" } },
      conversationStore: {
        listSessionIdentities: async () => [
          { provider: "chatgpt", conversationId: "c1" },
          { provider: "chatgpt", conversationId: "c2" },
        ],
      },
      cleanupFn: async (_home, provider, _id, opts) => {
        if (opts?.dryRun) return { wouldDelete: ["https://chatgpt.com/c/created-1"] };
        // Mirror the real store cleanup: it deletes each URL through
        // the injected hook and reports what the hook did.
        const deleted = [];
        const failed = [];
        for (const url of ["https://chatgpt.com/c/created-1"]) {
          const outcome = await opts.deleteConversation({ provider, conversationUrl: url });
          if (outcome?.success) deleted.push(url);
          else failed.push({ conversationUrl: url, reason: outcome?.reason || "delete_failed" });
        }
        return { deleted, failed, skipped: [], status: failed.length ? "partial" : "done" };
      },
    });
    assert.equal(aggregate.status, "done");
    assert.equal(aggregate.deleted.length, 2);
    // random() === 0: inter-batch pause is the 10s floor, between-delete
    // spacing the 4s floor; order is batch pause first, then delete spacing.
    assert.deepEqual(slept, [10000, 4000]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

async function runTwoPhaseDelete({ activateTabForDelete = false } = {}) {
  const calls = [];
  const rect = { x: 100, y: 200, width: 60, height: 30 };
  const cdp = {
    send: async (method, params, sessionId) => {
      calls.push({ method, params, sessionId });
      if (method !== "Runtime.evaluate") return {};

      let value = { success: true };
      if (params.expression === "RECT") {
        value = { success: true, rect };
      } else if (params.expression === "PHASE1") {
        value = {
          success: true,
          rect,
          preClickMenuToken: "menu-token",
          menuButton: { tag: "button" },
          visibilityState: "visible",
          hasFocus: true,
          readyState: "complete",
        };
      } else if (params.expression === "HOVER") {
        value = { success: true, readyState: "complete", hovered: true };
      } else if (params.expression === "PHASE2") {
        value = { success: true, menuSeenAt: Date.now() };
      }
      return { result: { value } };
    },
  };
  const driver = {
    openTab: async () => ({
      targetId: "delete-target",
      sessionId: "delete-session",
    }),
    activateTab: async (_cdp, targetId) => {
      calls.push({ method: "Target.activateTarget", params: { targetId } });
    },
    moveMouseTo,
    dispatchTrustedClick,
  };
  const adapter = {
    buildDeleteButtonRectJs: () => "RECT",
    buildDeleteMenuButtonJs: () => "PHASE1",
    buildDeleteHoverCheckJs: () => "HOVER",
    buildDeleteMenuPollJs: () => "PHASE2",
    buildDeleteConversationJs: () => "LEGACY",
  };
  const del = makeDeleteConversation({
    cdp,
    driver,
    adapters: { chatgpt: adapter },
    sleep: async () => {},
    random: () => 0,
    activateTabForDelete,
  });
  const result = await del({
    provider: "chatgpt",
    conversationUrl: "https://chatgpt.com/c/test",
  });
  await del.close();
  return { result, calls };
}

test("P2 background cleanup: trusted deletion does not activate or foreground Chrome", async () => {
  const { result, calls } = await runTwoPhaseDelete();
  assert.equal(result.success, true);
  assert.equal(calls.some((c) => c.method === "Target.activateTarget"), false);
  assert.equal(calls.some((c) => c.method === "Page.bringToFront"), false);

  const focusIndex = calls.findIndex((c) => c.method === "Emulation.setFocusEmulationEnabled");
  const inputIndex = calls.findIndex((c) => c.method === "Input.dispatchMouseEvent");
  assert.ok(focusIndex >= 0 && inputIndex > focusIndex);
  assert.ok(calls.some((c) =>
    c.method === "Input.dispatchMouseEvent" && c.params.type === "mousePressed"
  ));
  assert.ok(calls.some((c) =>
    c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseReleased"
  ));
});

test("P2 visible cleanup: existing target activation remains enabled", async () => {
  const { result, calls } = await runTwoPhaseDelete({ activateTabForDelete: true });
  assert.equal(result.success, true);

  const activateIndex = calls.findIndex((c) => c.method === "Target.activateTarget");
  const inputIndex = calls.findIndex((c) => c.method === "Input.dispatchMouseEvent");
  assert.ok(activateIndex >= 0 && inputIndex > activateIndex);
  assert.equal(calls.some((c) => c.method === "Emulation.setFocusEmulationEnabled"), false);
});
