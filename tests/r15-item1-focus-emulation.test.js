// R15 item 1 (2026-11-27): D3 submit-ignored root cause — missing focus
// emulation on attach.
//
// Evidence chain (REPORT-bbb13227.md + REPORT-a48b0b53.md): muse's
// attachTab never enabled Emulation.setFocusEmulationEnabled, so tabs
// created in the default off-screen `background` mode run with an
// unfocused page. On such a tab the trusted CDP mouse click and the
// Enter key dispatch both no-op (3x send_unconfirmed, editor still
// holding the prompt), while Runtime.evaluate probes, Input.insertText
// and a JS .click() keep working on the same tab. Visibility is not
// the discriminator (R14 C1/C2: visibilityState="visible", still
// failed); focus is. Neon carries this emulation on its attach path
// (D8, commit 8fdb215, an ancestor of neon only).
//
// These tests prove the wiring at mock level: the emulation call is
// sent on every attach, scoped to the new session, before navigation,
// and a Chrome without the method never fails the attach. The density
// limiter (R14 item 5) is exonerated alongside: a single submit
// against a fresh default limiter is admitted with zero wait.
import assert from "node:assert/strict";
import test from "node:test";
import { attachTab, openTab, submitTurn } from "../src/browser/driver.js";
import {
  createDensityLimiter,
  createSeededRandom,
} from "../src/browser/humanize.js";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";

function recordingCdp({ failFocusEmulation = false } = {}) {
  const calls = [];
  return {
    calls,
    send: async (method, params, sessionId) => {
      calls.push({ method, params, sessionId });
      if (method === "Target.createTarget") return { targetId: "target-1" };
      if (method === "Target.attachToTarget") return { sessionId: "session-1" };
      if (method === "Emulation.setFocusEmulationEnabled" && failFocusEmulation) {
        throw new Error("Method not found");
      }
      return {};
    },
  };
}

test("R15 item 1: attachTab enables focus emulation on the new session before navigation", async () => {
  const cdp = recordingCdp();
  const tab = await openTab(cdp, "https://gemini.google.com/app", {
    hostTimezone: "America/New_York",
  });
  assert.equal(tab.sessionId, "session-1");
  assert.equal(tab.focusEmulation, true);

  const emuCall = cdp.calls.find((c) => c.method === "Emulation.setFocusEmulationEnabled");
  assert.ok(emuCall, "Emulation.setFocusEmulationEnabled must be sent on attach");
  assert.deepEqual(emuCall.params, { enabled: true });
  assert.equal(emuCall.sessionId, tab.sessionId, "emulation must be scoped to the target session");
  const navigateCall = cdp.calls.find((c) => c.method === "Page.navigate");
  assert.ok(navigateCall, "Page.navigate must be sent");
  assert.ok(
    cdp.calls.indexOf(emuCall) < cdp.calls.indexOf(navigateCall),
    "focus emulation must be enabled before Page.navigate so the page loads focused"
  );
});

test("R15 item 1: attachTab still succeeds when focus emulation is unavailable", async () => {
  const cdp = recordingCdp({ failFocusEmulation: true });
  const tab = await attachTab(cdp, "target-1", { hostTimezone: "Asia/Tokyo" });
  assert.equal(tab.sessionId, "session-1");
  assert.equal(tab.focusEmulation, false);
  assert.ok(
    cdp.calls.some((c) => c.method === "Page.enable"),
    "Page.enable must still have been sent"
  );
});

test("R15 item 1: density limiter exonerated — a single submit against a fresh default limiter waits 0", async () => {
  // Fake clock + recording sleep: any density wait shows up here.
  const state = { now: 0, sleeps: [] };
  const limiter = createDensityLimiter({
    now: () => state.now,
    sleep: async (ms) => {
      state.sleeps.push(ms);
      state.now += ms;
    },
    random: createSeededRandom(7),
  });
  assert.deepEqual(limiter.limit, { windowMs: 10_000, maxOps: 10, jitterMs: 500 });

  // Mock CDP modelled on tests/r14-item5-density-wiring.test.js: the
  // send-button probe reports one enabled button, the JS .click() path
  // lands, and the post-click ACK read shows the user turn.
  let clickTriggered = false;
  const mockCdp = {
    send: async (method, params) => {
      if (method === "Runtime.evaluate") {
        if (params.expression.includes("btn.click()")) {
          clickTriggered = true;
          return { result: { value: { clicked: true } } };
        }
        if (params.expression.includes("userTurns")) {
          return {
            result: {
              value: JSON.stringify({
                userTurns: clickTriggered ? 1 : 0,
                answerTurns: 0,
                answerText: "",
                stopVisible: false,
                editorEmpty: clickTriggered,
              }),
            },
          };
        }
        return { result: { value: { exists: true, visible: true, disabled: false } } };
      }
      return {};
    },
  };

  const res = await submitTurn(mockCdp, "session-1", chatgptAdapter, {
    sendButtonTimeoutMs: 500,
    pollIntervalMs: 50,
    now: () => state.now,
    sleep: async () => {},
    random: createSeededRandom(7),
    densityLimiter: limiter,
  });
  assert.equal(res.method, "click");
  assert.deepEqual(
    state.sleeps,
    [],
    "a lone submit must not wait on the density limiter at all — the R13→R14 submit-path delta cannot explain the failures"
  );
});
