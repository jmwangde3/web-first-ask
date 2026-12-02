import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readConversation } from "../src/engines/cdp-read.js";
import { writeProviderStop } from "../src/broker/provider-stop-store.js";

const url = "https://chatgpt.com/c/d4-fixture";
const complete = { userTurns: 1, answerTurns: 1, answerText: "cached answer", answerActionsVisible: true, stopVisible: false, readOk: true };

async function fixture(t, { cached = () => complete, fresh = () => complete, freshUrl = url, openFails = false, signal, expectedError } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-d4-read-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  let time = 0;
  const calls = { cached: 0, fresh: 0, opened: 0, closed: [], disconnected: false };
  const cdp = {
    async send(method, params) {
      assert.equal(method, "Target.closeTarget");
      calls.closed.push(params.targetId);
      return { success: true };
    },
    close() { calls.disconnected = true; },
  };
  const pending = readConversation({ home, url, signal, deps: {
    now: () => time,
    sleep: async (ms) => { assert.ok(ms > 0 && ms <= 500); time += ms; },
    recoverBrowser: async () => ({ chrome: { port: 9222 } }),
    connectCdp: async () => cdp,
    driver: {
      listPageTargets: async () => [
        { targetId: "cached", url },
        ...(calls.opened && !openFails ? [{ targetId: "fresh", url: freshUrl }] : []),
      ],
      attachTab: async (_cdp, id) => { assert.equal(id, "cached"); return { sessionId: "cached" }; },
      openTab: async (_cdp, requested) => {
        assert.equal(requested, url);
        calls.opened++;
        if (openFails) throw new Error("fixture open failure");
        return { targetId: "fresh", sessionId: "fresh" };
      },
      readTurnState: async (_cdp, session) => {
        assert.ok(["cached", "fresh"].includes(session));
        calls[session]++;
        return (session === "cached" ? cached : fresh)(calls[session], time, home);
      },
    },
  } });
  const result = expectedError ? await assert.rejects(pending, { code: expectedError }) : await pending;
  assert.equal(calls.disconnected, true);
  return { result, calls, time };
}

test("D4 fresh URL sample must corroborate cached text and turn counts", async (t) => {
  for (const fresh of [
    () => ({ ...complete, answerText: "newer answer" }),
    () => ({ ...complete, userTurns: 2, answerTurns: 2 }),
  ]) {
    const { result, calls, time } = await fixture(t, { fresh });
    assert.equal(result.status, "unconfirmed");
    assert.equal(result.reason, "cached_answer_unconfirmed");
    assert.equal(result.text, "");
    assert.equal(result.partial, false);
    assert.equal(time, 10500);
    assert.deepEqual(calls.closed, ["fresh"]);
  }
});

test("D4 fresh URL sample must have positive completion and successful read", async (t) => {
  for (const override of [{ answerActionsVisible: false }, { answerActionsVisible: null }, { readOk: false }]) {
    const { result, calls } = await fixture(t, { fresh: () => ({ ...complete, ...override }) });
    assert.equal(result.status, "unconfirmed");
    assert.equal(result.reason, "cached_answer_unconfirmed");
    assert.equal(result.text, "");
    assert.deepEqual(calls.closed, ["fresh"]);
  }
});

test("D4 unknown fresh verification never promotes cached text", async (t) => {
  for (const options of [{ openFails: true }, { fresh: () => ({ ...complete, answerText: "" }) }, { freshUrl: "https://chatgpt.com/c/other" }]) {
    const { result, calls } = await fixture(t, options);
    assert.equal(result.status, "unconfirmed");
    assert.equal(result.reason, "cached_answer_unconfirmed");
    assert.equal(result.text, "");
    assert.deepEqual(calls.closed, options.openFails ? [] : ["fresh"]);
  }
});

test("D4 fresh restriction returns intervention immediately and preserves both tabs", async (t) => {
  for (const override of [
    { hasChallenge: true },
    { pageError: { reason: "provider_rate_limited", message: "fixture" } },
    { providerRestriction: { reason: "account_restricted", category: "account" } },
    { completionBlocked: true, waitingForInput: true },
    { loggedOut: true },
  ]) {
    const { result, calls, time } = await fixture(t, { fresh: () => ({ ...complete, ...override }) });
    assert.equal(result.status, "needs_user");
    assert.equal(result.targetId, "fresh");
    assert.equal(result.partial, true);
    assert.equal(calls.fresh, 1);
    assert.equal(time, 500);
    assert.deepEqual(calls.closed, []);
  }
});

test("D4 cached completion requires two consecutive samples of the same text and turn counts", async (t) => {
  const { result, calls, time } = await fixture(t, {
    cached: (count) => ({ ...complete, userTurns: count === 1 ? 1 : 2, answerTurns: count === 1 ? 1 : 2 }),
    fresh: () => ({ ...complete, userTurns: 2, answerTurns: 2 }),
  });
  assert.equal(result.status, "completed");
  assert.equal(calls.cached, 3);
  assert.equal(time, 1000);
  assert.deepEqual(calls.closed, ["fresh"]);
});

test("D4 fresh verification waits for actual corroboration and keeps exact long text", async (t) => {
  const text = "first line\n" + "界".repeat(6000) + "\nlast line";
  const expected = { ...complete, answerText: text };
  const { result, calls, time } = await fixture(t, {
    cached: () => expected,
    fresh: (count) => count < 3 ? { ...expected, answerText: "first line", answerActionsVisible: false } : expected,
  });
  assert.equal(result.status, "completed");
  assert.equal(result.partial, false);
  assert.equal(result.text, text);
  assert.equal(calls.fresh, 3);
  assert.equal(time, 1500);
  assert.deepEqual(calls.closed, ["fresh"]);
  t.diagnostic(JSON.stringify({ answerChars: text.length, cachedSamples: calls.cached, freshSamples: calls.fresh, elapsedMs: time }));
});

test("D4 unchanged short answer and confirmed landing redirect retain their existing outcomes", async (t) => {
  const normal = await fixture(t);
  assert.equal(normal.result.status, "completed");
  assert.equal(normal.result.text, complete.answerText);
  assert.deepEqual(normal.calls.closed, ["fresh"]);
  const gone = await fixture(t, { freshUrl: "https://chatgpt.com/", fresh: () => ({ ...complete, answerText: "" }) });
  assert.equal(gone.result.status, "unconfirmed");
  assert.equal(gone.result.reason, "conversation_gone");
  assert.deepEqual(gone.calls.closed, ["fresh"]);
});


test("D4 a persisted global stop during fresh verification prevents success and preserves the verification tab", async (t) => {
  const { calls, time } = await fixture(t, {
    expectedError: "PROVIDER_RESTRICTION_HALT",
    fresh: async (_count, _time, home) => {
      await writeProviderStop(home, { provider: "chatgpt", triggerTurnId: "fixture-risk", reason: "provider_rate_limited",
        category: "rate_limit", signal: "network_http_429", detectedAt: new Date().toISOString() });
      return complete;
    },
  });
  assert.equal(calls.fresh, 1);
  assert.equal(time, 500);
  assert.deepEqual(calls.closed, []);
});

test("D4 cancellation in a fresh or primary sample prevents a completed read", async (t) => {
  for (const phase of ["cached", "fresh"]) {
    const controller = new AbortController();
    const { calls } = await fixture(t, {
      signal: controller.signal, expectedError: "CANCELLED",
      [phase]: () => { controller.abort(); return complete; },
    });
    assert.equal(calls.fresh, phase === "fresh" ? 1 : 0);
    assert.equal(calls.cached, phase === "fresh" ? 2 : 1);
    assert.deepEqual(calls.closed, []);
  }
});

test("D4 primary intervention or failed page read is not a completed candidate", async (t) => {
  for (const override of [
    { completionBlocked: true, extensionConsent: true },
    { providerRestriction: { reason: "account_restricted", category: "account" } },
    { readOk: false },
  ]) {
    const { result, calls } = await fixture(t, { cached: () => ({ ...complete, ...override }) });
    assert.equal(result.status, override.readOk === false ? "unconfirmed" : "needs_user");
    assert.equal(result.partial, true);
    assert.equal(calls.opened, 0);
    assert.deepEqual(calls.closed, []);
  }
});


test("D17 primary sample cannot return partial or completed text after a global stop appears", async (t) => {
  for (const sample of [
    { ...complete, stopVisible: true, answerActionsVisible: false },
    complete,
  ]) {
    const { calls, time } = await fixture(t, {
      expectedError: "PROVIDER_RESTRICTION_HALT",
      cached: async (_count, _time, home) => {
        await writeProviderStop(home, { provider: "claude", triggerTurnId: "fixture-risk",
          reason: "provider_rate_limited", category: "rate_limit", signal: "network_http_429",
          detectedAt: new Date().toISOString() });
        return sample;
      },
    });
    assert.equal(calls.cached, 1);
    assert.equal(calls.fresh, 0);
    assert.equal(calls.opened, 0);
    assert.equal(time, 0);
    assert.deepEqual(calls.closed, []);
  }
});
