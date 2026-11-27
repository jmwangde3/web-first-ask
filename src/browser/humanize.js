// F13 (2026-11-27, round 13): stealth & humanization hardening helpers.
//
// Shared, dependency-free primitives so the behaviour stays testable:
// every source of randomness is an injectable `random` function (a
// seeded PRNG in tests, Math.random live), and no helper reads the real
// clock except through an injected `sleep`. Nothing in this module
// decides whether a send landed — the ACK / fail-closed rules in
// driver.js are untouched; these helpers only change *how* the browser
// is launched and *how* a click is delivered.

export const TARGET_TIMEZONE = "Asia/Tokyo";

// mulberry32: tiny deterministic PRNG. Tests pass
// `createSeededRandom(seed)` as the `random` option so a run that
// depends on a random point or delay is exactly reproducible.
export function createSeededRandom(seed) {
  let a = seed >>> 0;
  return function random() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Host timezone detection (F13, requirements §三.4). An explicit
// `hostTimezone` (tests, or a caller that already knows the host)
// wins; otherwise Intl reports the OS timezone. Returns null when it
// cannot be determined, which the caller treats as "unknown — override".
export function resolveHostTimezone(explicit) {
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === "string" && tz ? tz : null;
  } catch {
    return null;
  }
}

// Skip the override exactly when the host already runs the target
// timezone (requirements §三.4: "若本机系统时区已是 Asia/Tokyo，则无需
// 额外强制覆写"). Any other value — including an undetectable one —
// still overrides, so the page always sees Asia/Tokyo.
export function shouldOverrideTimezone(hostTimezone, target = TARGET_TIMEZONE) {
  return hostTimezone !== target;
}

// Random point inside a button rect, inset so the click never lands on
// the element's edge (F13: trusted CDP mouse clicks with randomized
// target points). Returns null for a degenerate rect so the caller can
// fall back to the JS .click() path instead of clicking blind.
export function randomPointInRect(rect, random = Math.random) {
  if (!rect || typeof rect !== "object") return null;
  const x = Number(rect.x);
  const y = Number(rect.y);
  const width = Number(rect.width);
  const height = Number(rect.height);
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  const insetX = Math.min(width * 0.15, 4);
  const insetY = Math.min(height * 0.15, 4);
  const px = x + insetX + random() * Math.max(0, width - 2 * insetX);
  const py = y + insetY + random() * Math.max(0, height - 2 * insetY);
  return { x: Math.round(px * 10) / 10, y: Math.round(py * 10) / 10 };
}

// Trusted mouse move (R24 item 1): the move half of dispatchTrustedClick,
// extracted so the delete hover can reuse the exact same Bezier/direct
// path without a second copy of the trajectory code. Moves the mouse to
// `point` (curved Bezier from `from` when trajectory is "bezier", else a
// single mouseMoved) and never presses or releases — the caller decides
// whether a click follows.
export async function moveMouseTo(cdp, sessionId, point, {
  from = null,
  trajectory = "direct",
  random = Math.random,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (!cdp || typeof cdp.send !== "function") throw new Error("CDP_REQUIRED");
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    throw new Error("CLICK_POINT_REQUIRED");
  }
  const { x, y } = point;
  if (trajectory === "bezier" && from && Number.isFinite(from.x) && Number.isFinite(from.y)) {
    const path = computeBezierPath(from, point, { random });
    const duration = fittsDuration(Math.hypot(x - from.x, y - from.y), 40);
    const stepMs = duration / path.length;
    for (const step of path) {
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: step.x, y: step.y, button: "none" }, sessionId);
      await sleep(stepMs);
    }
  } else {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" }, sessionId);
  }
  return { x, y, method: "trusted-move", trajectory: trajectory === "bezier" && from ? "bezier" : "direct" };
}

// Trusted mouse click (F13): a real Input.dispatchMouseEvent sequence
// — move, press, release — so the page sees isTrusted input events
// instead of a synthetic .click() dispatched from JS. The caller has
// already resolved the point (randomPointInRect); this only delivers it.
//
// F10: with `trajectory: "bezier"` and a `from` point, the mouse first
// travels a curved cubic-Bezier path (Fitts' law duration) instead of
// jumping straight to the target. Default is "direct" — submitTurn
// opts into "bezier"; tests pass trajectory explicitly.
export async function dispatchTrustedClick(cdp, sessionId, point, {
  from = null,
  trajectory = "direct",
  random = Math.random,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (!cdp || typeof cdp.send !== "function") throw new Error("CDP_REQUIRED");
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    throw new Error("CLICK_POINT_REQUIRED");
  }
  const { x, y } = point;
  await moveMouseTo(cdp, sessionId, point, { from, trajectory, random, sleep });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed", x, y, button: "left", clickCount: 1,
  }, sessionId);
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased", x, y, button: "left", clickCount: 1,
  }, sessionId);
  return { x, y, method: "trusted-click", trajectory: trajectory === "bezier" && from ? "bezier" : "direct" };
}

// F10 — curved mouse trajectories (Fitts' law / Bezier path).
//
// A cubic Bezier from `from` to `to` with two control points placed
// off the straight line by randomized perpendicular offsets, so the
// path curves instead of cutting straight across. Deterministic under
// a seeded `random`.
export function computeBezierPath(from, to, { steps = 10, random = Math.random } = {}) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy) || 1;
  const nx = -dy / length;
  const ny = dx / length;
  const bend1 = (random() - 0.5) * length * 0.6;
  const bend2 = (random() - 0.5) * length * 0.6;
  const c1 = { x: from.x + dx * 0.33 + nx * bend1, y: from.y + dy * 0.33 + ny * bend1 };
  const c2 = { x: from.x + dx * 0.66 + nx * bend2, y: from.y + dy * 0.66 + ny * bend2 };
  const points = [];
  const n = Math.max(2, Math.floor(steps));
  for (let i = 1; i <= n; i += 1) {
    const t = i / n;
    const mt = 1 - t;
    points.push({
      x: Math.round((mt ** 3 * from.x + 3 * mt * mt * t * c1.x + 3 * mt * t * t * c2.x + t ** 3 * to.x) * 10) / 10,
      y: Math.round((mt ** 3 * from.y + 3 * mt * mt * t * c1.y + 3 * mt * t * t * c2.y + t ** 3 * to.y) * 10) / 10,
    });
  }
  return points;
}

// Fitts' law: movement time grows with distance and shrinks with
// target size. a/b are the usual human constants (ms); the result is
// clamped so a click never waits more than ~0.9 s on the approach.
export function fittsDuration(distancePx, targetWidthPx, { a = 60, b = 140 } = {}) {
  const distance = Math.max(0, Number(distancePx) || 0);
  const width = Math.max(1, Number(targetWidthPx) || 1);
  const ms = a + b * Math.log2(distance / width + 1);
  return Math.min(900, Math.max(80, Math.round(ms)));
}

// Random approach start for a Bezier click: 150–400 px away from the
// target at a random angle, clamped to the viewport origin (the real
// cursor position is not observable through CDP, so the approach
// starts from a plausible elsewhere point).
export function randomApproachStart(point, random = Math.random) {
  const angle = random() * Math.PI * 2;
  const distance = 150 + random() * 250;
  return {
    x: Math.max(0, Math.round((point.x + Math.cos(angle) * distance) * 10) / 10),
    y: Math.max(0, Math.round((point.y + Math.sin(angle) * distance) * 10) / 10),
  };
}

// F10 — humanized keystroke timing.
//
// Per-character plan: hold duration (key down → up, 50–140 ms),
// inter-key gap (30–160 ms), an occasional long pause (5%: +300–
// 700 ms, a thinking hesitation), and rollover (15%: the next key
// goes down before this one comes up, as in real fast typing).
// Pure function of (text, random): seeded runs are reproducible.
export function planKeystrokes(text, { random = Math.random } = {}) {
  return [...String(text ?? "")].map((char, i, chars) => ({
    char,
    holdMs: Math.round(50 + random() * 90),
    gapMs: Math.round(30 + random() * 130 + (random() < 0.05 ? 300 + random() * 400 : 0)),
    rollover: i + 1 < chars.length && random() < 0.15,
  }));
}

function keyDownParams(char) {
  if (char === "\n") {
    return { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" };
  }
  return { type: "keyDown", key: char, text: char };
}

function keyUpParams(char) {
  if (char === "\n") {
    return { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
  }
  return { type: "keyUp", key: char };
}

// Dispatch the keystroke plan as real Input.dispatchKeyEvent pairs.
// A rollover step defers its keyUp until after the next keyDown, so
// the event stream overlaps the way real typing does. Returns the
// typed character count; the caller still read-backs the editor.
export async function typeHumanizedKeys(cdp, sessionId, text, {
  random = Math.random,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (!cdp || typeof cdp.send !== "function") throw new Error("CDP_REQUIRED");
  const plan = planKeystrokes(text, { random });
  let pendingUp = null;
  for (let i = 0; i < plan.length; i += 1) {
    const step = plan[i];
    await cdp.send("Input.dispatchKeyEvent", keyDownParams(step.char), sessionId);
    if (pendingUp) {
      await cdp.send("Input.dispatchKeyEvent", keyUpParams(pendingUp.char), sessionId);
      pendingUp = null;
    }
    await sleep(step.holdMs);
    if (step.rollover) {
      pendingUp = step;
    } else {
      await cdp.send("Input.dispatchKeyEvent", keyUpParams(step.char), sessionId);
    }
    if (i + 1 < plan.length) await sleep(step.gapMs);
  }
  if (pendingUp) {
    await cdp.send("Input.dispatchKeyEvent", keyUpParams(pendingUp.char), sessionId);
  }
  return { typedChars: plan.length };
}

// Isolated-world DOM probes (F13): evaluate page JS in a fresh
// isolated world (Page.createIsolatedWorld) so provider page scripts
// cannot observe or interfere with the probe, and the probe cannot
// collide with page globals. Where the browser does not support it —
// or the world went stale after a navigation — evaluatePage falls back
// to a plain main-world Runtime.evaluate, so a probe never fails for
// the isolation mechanism alone. The contextId is cached per session;
// a stale id is dropped on first failure and the call retried once in
// the main world.
const isolatedWorldBySession = new Map();

export function clearIsolatedWorldCache() {
  isolatedWorldBySession.clear();
}

export async function ensureIsolatedWorld(cdp, sessionId) {
  if (!cdp || typeof cdp.send !== "function" || typeof sessionId !== "string" || !sessionId) return null;
  if (isolatedWorldBySession.has(sessionId)) return isolatedWorldBySession.get(sessionId);
  let contextId = null;
  try {
    const created = await cdp.send("Page.createIsolatedWorld", {
      worldName: "wfa-probe",
    }, sessionId);
    if (Number.isInteger(created?.contextId)) contextId = created.contextId;
  } catch {
    contextId = null;
  }
  // Bound the cache: sessions are short-lived, but a long-running broker
  // must not accumulate entries forever.
  if (isolatedWorldBySession.size >= 512) isolatedWorldBySession.clear();
  isolatedWorldBySession.set(sessionId, contextId);
  return contextId;
}

export async function evaluatePage(cdp, sessionId, params, sendOptions) {
  const contextId = await ensureIsolatedWorld(cdp, sessionId);
  if (contextId !== null && contextId !== undefined) {
    try {
      return await cdp.send("Runtime.evaluate", { ...params, contextId }, sessionId, sendOptions);
    } catch (error) {
      // The world is gone (navigation, target reload): drop the stale id
      // and retry once in the main world rather than failing the probe.
      isolatedWorldBySession.delete(sessionId);
    }
  }
  return cdp.send("Runtime.evaluate", params, sessionId, sendOptions);
}

// R14 (2026-11-27): per-provider short-window operation-density cap
// (requirements §三.5: "对单 provider 的短时间窗口操作密度做平滑上限
// 保护").
//
// The pacer (src/browser/pacer.js) spaces individual operations by a
// random 1–2 s / 4–6 s; this is the layer above it: a sliding-window
// cap on how many operations one provider may see in a short window.
// When the cap is hit the operation is *delayed*, never dropped or
// failed — the wait is exactly the time until the oldest operation in
// the window expires, plus a small random jitter, so a burst is spread
// across the freed slots instead of sleeping one fixed lump. Each
// provider keeps its own window, so one provider hitting its cap never
// slows another.
//
// Defaults (10 ops / 10 s per provider) sit well above normal use — a
// turn is a few operations spaced 1–2 s apart — so ordinary work is
// never delayed; only a machine-speed burst trips the cap. Time,
// sleep and randomness are injectable (`now`, `sleep`, `random`), so
// tests drive a fake clock and never really wait. Callers must pass a
// `sleep` that lets `now()` advance (a real timer does); a frozen
// clock with a no-op sleep would wait forever, by design — the cap
// never silently drops an operation.

export const DEFAULT_DENSITY_LIMIT = {
  windowMs: 10_000,
  maxOps: 10,
  jitterMs: 500,
};

export function normalizeDensityLimit(input = {}) {
  const windowMs = Number.isFinite(input.windowMs)
    ? Math.max(0, Math.floor(input.windowMs))
    : DEFAULT_DENSITY_LIMIT.windowMs;
  const maxOps = Number.isFinite(input.maxOps)
    ? Math.max(0, Math.floor(input.maxOps))
    : DEFAULT_DENSITY_LIMIT.maxOps;
  const jitterMs = Number.isFinite(input.jitterMs)
    ? Math.max(0, Math.floor(input.jitterMs))
    : DEFAULT_DENSITY_LIMIT.jitterMs;
  return { windowMs, maxOps, jitterMs };
}

// Pure core: how long to wait before admitting one more operation,
// given the timestamps (ms) of recent operations for this provider.
// Returns 0 when under the cap or when the limit is disabled
// (windowMs/maxOps <= 0). The wait is the time until the oldest
// in-window operation expires, plus jitter in [0, jitterMs) — the
// minimal wait, spread, never a fixed lump sum.
export function densityWaitMs(timestamps, nowMs, {
  windowMs = DEFAULT_DENSITY_LIMIT.windowMs,
  maxOps = DEFAULT_DENSITY_LIMIT.maxOps,
  jitterMs = DEFAULT_DENSITY_LIMIT.jitterMs,
  random = Math.random,
} = {}) {
  if (!(windowMs > 0) || !(maxOps > 0)) return 0;
  const now = Number(nowMs);
  if (!Number.isFinite(now)) return 0;
  const cutoff = now - windowMs;
  let oldest = Infinity;
  let count = 0;
  for (const ts of timestamps ?? []) {
    if (typeof ts !== "number" || !Number.isFinite(ts)) continue;
    if (ts <= cutoff) continue;
    count += 1;
    if (ts < oldest) oldest = ts;
  }
  if (count < maxOps) return 0;
  const base = oldest + windowMs - now;
  const jitter = jitterMs > 0 ? random() * jitterMs : 0;
  return Math.max(0, base + jitter);
}

function normalizeProvider(provider) {
  const key = typeof provider === "string" ? provider.trim() : "";
  return key || "default";
}

// Per-provider density limiter. `acquire(provider)` resolves once the
// operation may proceed: immediately under the cap, after a smoothed
// wait over it. The operation is always admitted eventually —
// `acquire` never throws for density reasons and never drops the call.
export function createDensityLimiter({
  windowMs,
  maxOps,
  jitterMs,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random = Math.random,
} = {}) {
  const limit = normalizeDensityLimit({ windowMs, maxOps, jitterMs });
  const recentByProvider = new Map();
  const disabled = !(limit.windowMs > 0) || !(limit.maxOps > 0);

  function prune(key, nowMs) {
    const list = recentByProvider.get(key);
    if (!list) return [];
    const cutoff = nowMs - limit.windowMs;
    const kept = list.filter((ts) => ts > cutoff);
    if (kept.length === 0) recentByProvider.delete(key);
    else recentByProvider.set(key, kept);
    return kept;
  }

  return {
    limit: { ...limit },
    async acquire(provider) {
      const key = normalizeProvider(provider);
      if (disabled) return { provider: key, waitedMs: 0, delayed: false };
      let waitedMs = 0;
      for (;;) {
        const nowMs = now();
        const recent = prune(key, nowMs);
        const wait = densityWaitMs(recent, nowMs, { ...limit, random });
        if (wait <= 0) {
          recent.push(nowMs);
          recentByProvider.set(key, recent);
          return { provider: key, waitedMs, delayed: waitedMs > 0 };
        }
        await sleep(wait);
        waitedMs += wait;
      }
    },
    // Introspection for tests / diagnostics: in-window op count.
    opCount(provider) {
      if (disabled) return 0;
      return prune(normalizeProvider(provider), now()).length;
    },
    reset(provider) {
      if (provider === undefined) recentByProvider.clear();
      else recentByProvider.delete(normalizeProvider(provider));
    },
  };
}
