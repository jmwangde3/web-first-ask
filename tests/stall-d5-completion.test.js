import test from "node:test";
import assert from "node:assert/strict";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import { readTurnState, waitForCompletion } from "../src/browser/driver.js";

function virtualClock() {
  let now = 0;
  return {
    now: () => now,
    sleep: async (ms) => { now += ms; },
  };
}

function stateCdp(getState) {
  return {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        return { result: { value: JSON.stringify(getState()) } };
      }
      return {};
    },
  };
}

function geminiState(overrides = {}) {
  return {
    userTurns: 1,
    answerTurns: 1,
    answerText: "x".repeat(43),
    modelTextChars: 29970,
    answerActionsVisible: false,
    pendingCount: 666,
    stopVisible: false,
    editorEmpty: true,
    title: "Google Gemini",
    ...overrides,
  };
}

test("D5: readTurnState preserves text-length progress and pending signals without treating them as completion", async () => {
  const cdp = stateCdp(() => geminiState());
  const state = await readTurnState(cdp, "session-1", geminiAdapter);
  assert.equal(state.answerText.length, 43);
  assert.equal(state.modelTextChars, 29970);
  assert.equal(state.pendingCount, 666);
  assert.equal(state.answerActionsVisible, false);
});

test("D5: a frozen positive pending count never completes, even when page text is long", async () => {
  const clock = virtualClock();
  const result = await waitForCompletion(stateCdp(() => geminiState()), "session-1", geminiAdapter, {
    baselineUserTurns: 0,
    baselineAnswerTurns: 0,
    settleMs: 1000,
    stallTimeoutMs: 2000,
    continuedWaitBudgetMs: 3000,
    hardTimeoutMs: 10000,
    pollIntervalMs: 500,
    now: clock.now,
    sleep: clock.sleep,
  });
  assert.equal(result.status, "stalled");
  assert.equal(result.reason, "no_progress");
  assert.equal(result.evidence.stallDecision.type, "stall_continued_wait_exhausted");
  assert.equal(result.text.length, 43);
  assert.ok(result.elapsedMs >= 5000 && result.elapsedMs < 10000);
});

test("D5: Gemini completes only after pending reaches zero and the answer settles", async () => {
  const clock = virtualClock();
  const result = await waitForCompletion(
    stateCdp(() => clock.now() >= 3000
      ? geminiState({ answerText: "complete answer", modelTextChars: 15, pendingCount: 0, answerActionsVisible: null })
      : geminiState()),
    "session-1",
    geminiAdapter,
    {
      baselineUserTurns: 0,
      baselineAnswerTurns: 0,
      settleMs: 1000,
      stallTimeoutMs: 5000,
      continuedWaitBudgetMs: 3000,
      hardTimeoutMs: 10000,
      pollIntervalMs: 500,
      now: clock.now,
      sleep: clock.sleep,
    },
  );
  assert.equal(result.status, "completed");
  assert.equal(result.text, "complete answer");
  assert.ok(result.elapsedMs >= 4000 && result.elapsedMs < 5000);
});
