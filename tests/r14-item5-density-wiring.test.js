// R14 item 5 (2026-11-27): wiring test — submitTurn consults the
// per-provider density limiter (requirements §三.5) before touching the
// page. The limiter itself is unit-tested in
// tests/humanize-density-limit.test.js; these tests prove the wiring:
// an over-cap submit waits (and still succeeds), an under-cap submit
// does not wait. Fake clock + recording sleep: no real waiting.
import assert from "node:assert/strict";
import test from "node:test";
import { submitTurn } from "../src/browser/driver.js";
import {
  createDensityLimiter,
  createSeededRandom,
} from "../src/browser/humanize.js";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";

function fakeClock(startMs = 0) {
  const state = { now: startMs, sleeps: [] };
  return {
    state,
    now: () => state.now,
    sleep: async (ms) => {
      state.sleeps.push(ms);
      state.now += ms;
    },
  };
}

// Mock CDP modelled on the submitTurn tests in browser-driver.test.js:
// the send-button probe reports one enabled button, the JS .click()
// path lands, and the post-click ACK read shows the user turn.
function mockCdpForSubmit() {
  let clickTriggered = false;
  return {
    send: async (method, params) => {
      if (method === "Runtime.evaluate") {
        if (params.expression.includes("btn.click()")) {
          clickTriggered = true;
          return { result: { value: { clicked: true } } };
        }
        if (params.expression.includes("userTurns")) {
          return { result: { value: JSON.stringify({ userTurns: clickTriggered ? 1 : 0, answerTurns: 0, answerText: "", stopVisible: false, editorEmpty: clickTriggered }) } };
        }
        return { result: { value: { exists: true, visible: true, disabled: false } } };
      }
      return {};
    },
  };
}

test("R14 item 5 wiring: over-cap submit waits for the density limiter and still succeeds", async () => {
  const clock = fakeClock(0);
  const limiter = createDensityLimiter({
    windowMs: 60_000,
    maxOps: 1,
    jitterMs: 0,
    now: clock.now,
    sleep: clock.sleep,
    random: createSeededRandom(7),
  });
  // Fill the provider's window: one op at t=0, cap is 1 per 60 s.
  await limiter.acquire("chatgpt");

  const res = await submitTurn(mockCdpForSubmit(), "session-1", chatgptAdapter, {
    sendButtonTimeoutMs: 500,
    pollIntervalMs: 50,
    now: clock.now,
    sleep: async () => {},
    random: createSeededRandom(7),
    densityLimiter: limiter,
  });
  assert.equal(res.method, "click");
  // The submit waited exactly until the oldest op expired (60 s window).
  assert.deepEqual(clock.state.sleeps, [60_000]);
});

test("R14 item 5 wiring: under-cap submit is not delayed by the limiter", async () => {
  const clock = fakeClock(0);
  const limiter = createDensityLimiter({
    windowMs: 60_000,
    maxOps: 1,
    jitterMs: 0,
    now: clock.now,
    sleep: clock.sleep,
    random: createSeededRandom(7),
  });

  const res = await submitTurn(mockCdpForSubmit(), "session-1", chatgptAdapter, {
    sendButtonTimeoutMs: 500,
    pollIntervalMs: 50,
    now: clock.now,
    sleep: async () => {},
    random: createSeededRandom(7),
    densityLimiter: limiter,
  });
  assert.equal(res.method, "click");
  assert.deepEqual(clock.state.sleeps, []);
});
