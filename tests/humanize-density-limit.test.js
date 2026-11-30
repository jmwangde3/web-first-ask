// R14 (2026-11-27): per-provider short-window operation-density cap
// (requirements §三.5). Fake clock + recording sleep: no real waiting,
// every wait is exactly reproducible.
import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_DENSITY_LIMIT,
  createDensityLimiter,
  createSeededRandom,
  densityWaitMs,
  normalizeDensityLimit,
} from "../src/browser/humanize.js";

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

function limiterWithClock(options = {}, startMs = 0) {
  const clock = fakeClock(startMs);
  const limiter = createDensityLimiter({
    windowMs: 10_000,
    maxOps: 3,
    jitterMs: 0,
    now: clock.now,
    sleep: clock.sleep,
    random: createSeededRandom(7),
    ...options,
  });
  return { clock, limiter };
}

// --- Pure core: densityWaitMs ---

test("densityWaitMs: under the cap waits 0, expired ops do not count", () => {
  assert.equal(densityWaitMs([0, 1000], 2000, { windowMs: 10_000, maxOps: 3, jitterMs: 0 }), 0);
  // All three ops are older than the window at t=10_000: no wait.
  assert.equal(densityWaitMs([0, 1000, 2000], 10_000, { windowMs: 10_000, maxOps: 3, jitterMs: 0 }), 0);
  // Unsorted input still finds the oldest in-window op.
  assert.equal(densityWaitMs([2000, 0, 1000], 2000, { windowMs: 10_000, maxOps: 3, jitterMs: 0 }), 8000);
});

test("densityWaitMs: over the cap waits until the oldest op expires, plus bounded jitter", () => {
  const opts = { windowMs: 10_000, maxOps: 3, jitterMs: 500 };
  const seeded = () => createSeededRandom(7);
  const first = densityWaitMs([0, 0, 0], 0, { ...opts, random: seeded() });
  assert.ok(first >= 10_000 && first < 10_500, `wait ${first} must be in [10000, 10500)`);
  // Same seed, same wait: deterministic.
  assert.equal(densityWaitMs([0, 0, 0], 0, { ...opts, random: seeded() }), first);
  // Disabled limit (maxOps 0 / windowMs 0) never waits.
  assert.equal(densityWaitMs([0, 0, 0], 0, { windowMs: 10_000, maxOps: 0 }), 0);
  assert.equal(densityWaitMs([0, 0, 0], 0, { windowMs: 0, maxOps: 3 }), 0);
});

test("normalizeDensityLimit: defaults fill gaps, bad values clamp to 0 (disabled)", () => {
  assert.deepEqual(normalizeDensityLimit(), DEFAULT_DENSITY_LIMIT);
  assert.deepEqual(
    normalizeDensityLimit({ windowMs: 5000 }),
    { windowMs: 5000, maxOps: 10, jitterMs: 500 },
  );
  assert.deepEqual(
    normalizeDensityLimit({ windowMs: -5, maxOps: NaN, jitterMs: -1 }),
    { windowMs: 0, maxOps: 10, jitterMs: 0 },
  );
});

// --- Limiter behaviour ---

test("density limiter: under the cap nothing is delayed", async () => {
  const { clock, limiter } = limiterWithClock();
  for (let i = 0; i < 3; i += 1) {
    const res = await limiter.acquire("chatgpt");
    assert.deepEqual(res, { provider: "chatgpt", waitedMs: 0, delayed: false });
  }
  assert.deepEqual(clock.state.sleeps, []);
  assert.equal(limiter.opCount("chatgpt"), 3);
});

test("density limiter: over the cap the op is delayed, not dropped or failed", async () => {
  const { clock, limiter } = limiterWithClock();
  for (let i = 0; i < 3; i += 1) await limiter.acquire("chatgpt");
  const res = await limiter.acquire("chatgpt");
  assert.deepEqual(res, { provider: "chatgpt", waitedMs: 10_000, delayed: true });
  assert.deepEqual(clock.state.sleeps, [10_000]);
  // The delayed op was admitted and counted, at the new clock time.
  assert.equal(clock.state.now, 10_000);
  assert.equal(limiter.opCount("chatgpt"), 1);
});

test("density limiter: providers are isolated — one hitting its cap never slows another", async () => {
  const { clock, limiter } = limiterWithClock();
  for (let i = 0; i < 3; i += 1) await limiter.acquire("chatgpt");
  // chatgpt is at its cap; gemini must still go through immediately.
  const gemini = await limiter.acquire("gemini");
  assert.deepEqual(gemini, { provider: "gemini", waitedMs: 0, delayed: false });
  assert.deepEqual(clock.state.sleeps, []);
  assert.equal(limiter.opCount("gemini"), 1);
  assert.equal(limiter.opCount("chatgpt"), 3);
  // And chatgpt is still capped afterwards.
  const late = await limiter.acquire("chatgpt");
  assert.equal(late.delayed, true);
  assert.equal(late.waitedMs, 10_000);
});

test("density limiter: a burst spreads across freed slots, no single giant sleep", async () => {
  const { clock, limiter } = limiterWithClock();
  // Three ops spread over the window: t=0, 1000, 2000.
  await limiter.acquire("chatgpt");
  clock.state.now = 1000;
  await limiter.acquire("chatgpt");
  clock.state.now = 2000;
  await limiter.acquire("chatgpt");
  // 4th op at t=2000 waits only until the t=0 op expires (8000 ms).
  const fourth = await limiter.acquire("chatgpt");
  assert.equal(fourth.waitedMs, 8000);
  assert.equal(clock.state.now, 10_000);
  // 5th op at t=10000: the t=1000 op is now the oldest, so it waits
  // just 1000 ms more — the burst amortizes slot by slot.
  const fifth = await limiter.acquire("chatgpt");
  assert.equal(fifth.waitedMs, 1000);
  assert.equal(clock.state.now, 11_000);
  assert.deepEqual(clock.state.sleeps, [8000, 1000]);
  for (const nap of clock.state.sleeps) assert.ok(nap < 10_000, "no single sleep spans the whole window");
});

test("density limiter: default limit never delays normal 1–2 s cadence", async () => {
  const clock = fakeClock(0);
  const limiter = createDensityLimiter({
    now: clock.now,
    sleep: clock.sleep,
    random: createSeededRandom(7),
  });
  assert.deepEqual(limiter.limit, DEFAULT_DENSITY_LIMIT);
  // Ten turns at a normal 1.5 s cadence: well under 10 ops / 10 s.
  for (let i = 0; i < 10; i += 1) {
    const res = await limiter.acquire("chatgpt");
    assert.equal(res.delayed, false);
    clock.state.now += 1500;
  }
  assert.deepEqual(clock.state.sleeps, []);
});

test("density limiter: a disabled limit (maxOps 0) never delays", async () => {
  const { clock, limiter } = limiterWithClock({ maxOps: 0 });
  for (let i = 0; i < 5; i += 1) {
    const res = await limiter.acquire("chatgpt");
    assert.equal(res.delayed, false);
  }
  assert.deepEqual(clock.state.sleeps, []);
  assert.equal(limiter.opCount("chatgpt"), 0);
});
