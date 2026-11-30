import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { waitForEditor, classifyRunError } from "../src/browser/driver.js";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import { FANOUT_RETRYABLE_REASONS } from "../src/engines/cdp-engine.js";
import { ensureBroker } from "../src/broker/client.js";

// ---------------------------------------------------------------------------
// D15: a settled provider usage-limits page must fail fast instead of
// burning the whole turn timeout (round-52 live: Gemini Task turn waited
// 902,701 ms on the "查看服务使用限制" page before TIMEOUT).
// ---------------------------------------------------------------------------

function limitsPageCdp({ title = "查看服务使用限制", bodyLength = 120, foundAtCall = Infinity } = {}) {
  let evalCalls = 0;
  return {
    evalCalls: () => evalCalls,
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        evalCalls += 1;
        return {
          result: {
            value: {
              found: evalCalls >= foundAtCall,
              title,
              url: "https://gemini.google.com/app",
              hasPassword: false,
              bodyLength,
              emptyBody: bodyLength === 0,
            },
          },
        };
      }
      return {};
    },
  };
}

test("D15: waitForEditor fast-fails a settled limits page with PROVIDER_LIMITS_PAGE", async () => {
  const mockCdp = limitsPageCdp();
  let virtualTime = 0;
  await assert.rejects(
    waitForEditor(mockCdp, "session-1", geminiAdapter, {
      timeoutMs: 900000,
      pollIntervalMs: 200,
      now: () => virtualTime,
      sleep: async (ms) => {
        virtualTime += ms;
      },
    }),
    (err) => {
      assert.equal(err.code, "PROVIDER_LIMITS_PAGE");
      assert.equal(err.title, "查看服务使用限制");
      assert.equal(err.details?.limitsPage, true);
      assert.equal(err.details?.bodyLength, 120);
      assert.equal(err.details?.adapter, "gemini");
      return true;
    },
  );
  // Two consecutive polls with the settled limits title — not the 900 s
  // timeout the round-52 turn burned.
  assert.equal(mockCdp.evalCalls(), 2);
});

test("D15: a transient limits title does not fast-fail once the editor appears", async () => {
  const mockCdp = limitsPageCdp({ foundAtCall: 2 });
  const ok = await waitForEditor(mockCdp, "session-1", geminiAdapter, {
    timeoutMs: 900000,
    pollIntervalMs: 200,
    sleep: async () => {},
  });
  assert.equal(ok, true);
  assert.equal(mockCdp.evalCalls(), 2);
});

test("D15: a limits title with an empty body does not fast-fail (page still loading)", async () => {
  const mockCdp = limitsPageCdp({ bodyLength: 0 });
  let virtualTime = 0;
  await assert.rejects(
    waitForEditor(mockCdp, "session-1", geminiAdapter, {
      timeoutMs: 1000,
      pollIntervalMs: 200,
      now: () => virtualTime,
      sleep: async (ms) => {
        virtualTime += ms;
      },
    }),
    (err) => {
      assert.equal(err.code, "EDITOR_NOT_FOUND");
      return true;
    },
  );
  // Polled past the 2-poll threshold without fast-failing.
  assert.ok(mockCdp.evalCalls() > 2);
});

test("D15: a normal editor page still proceeds", async () => {
  const mockCdp = limitsPageCdp({ title: "Gemini", foundAtCall: 1 });
  const ok = await waitForEditor(mockCdp, "session-1", geminiAdapter, {
    timeoutMs: 900000,
    pollIntervalMs: 200,
    sleep: async () => {},
  });
  assert.equal(ok, true);
});

test("D15: PROVIDER_LIMITS_PAGE classifies as failed, and is not fan-out retryable", () => {
  const error = Object.assign(new Error("Provider usage-limits page"), { code: "PROVIDER_LIMITS_PAGE" });
  const classified = classifyRunError(error);
  assert.equal(classified.state, "failed");
  assert.equal(classified.code, "PROVIDER_LIMITS_PAGE");
  // A limits page is persistent account state — a retry would burn another
  // turn against the same page, so the reason stays out of the retry set
  // (unlike editor_not_found, which is a definite pre-submit failure).
  assert.equal(FANOUT_RETRYABLE_REASONS.has("provider_limits_page"), false);
  assert.equal(FANOUT_RETRYABLE_REASONS.has("editor_not_found"), true);
});

// ---------------------------------------------------------------------------
// D16: a spawn-time instance-lock conflict must surface as BROKER_LOCKED
// instead of being masked as BROKER_TIMEOUT (round-52 live: the client
// waited 30,467 ms after the exit-window race and reported BROKER_TIMEOUT).
// ---------------------------------------------------------------------------

const tempHome = () => mkdtemp(path.join(os.tmpdir(), "wfa-r53-broker-test-"));

function lockError() {
  return Object.assign(new Error("Another broker owns the instance lock"), { code: "BROKER_LOCKED" });
}

test("D16: a spawn-time BROKER_LOCKED surfaces as BROKER_LOCKED with a retry hint", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const started = Date.now();
  await assert.rejects(
    () => ensureBroker({
      home,
      timeoutMs: 250,
      spawnBroker: async () => {
        throw lockError();
      },
    }),
    (err) => {
      assert.equal(err.code, "BROKER_LOCKED");
      assert.match(err.message, /retry in a few seconds/);
      return true;
    },
  );
  // Bounded by the ensure timeout — no 30 s wait for a lock that is gone.
  assert.ok(Date.now() - started < 5000);
});

test("D16: a plain spawn timeout with no lock conflict still reports BROKER_TIMEOUT", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  await assert.rejects(
    () => ensureBroker({
      home,
      timeoutMs: 250,
      spawnBroker: async () => {},
    }),
    (err) => err?.code === "BROKER_TIMEOUT",
  );
});

test("D16: a non-lock spawn failure is still rethrown as-is", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  await assert.rejects(
    () => ensureBroker({
      home,
      timeoutMs: 250,
      spawnBroker: async () => {
        throw Object.assign(new Error("spawn exploded"), { code: "SPAWN_FAILED" });
      },
    }),
    (err) => err?.code === "SPAWN_FAILED",
  );
});
