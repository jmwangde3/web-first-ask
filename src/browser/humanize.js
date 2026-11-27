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

// Trusted mouse click (F13): a real Input.dispatchMouseEvent sequence
// — move, press, release — so the page sees isTrusted input events
// instead of a synthetic .click() dispatched from JS. The caller has
// already resolved the point (randomPointInRect); this only delivers it.
export async function dispatchTrustedClick(cdp, sessionId, point) {
  if (!cdp || typeof cdp.send !== "function") throw new Error("CDP_REQUIRED");
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    throw new Error("CLICK_POINT_REQUIRED");
  }
  const { x, y } = point;
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" }, sessionId);
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed", x, y, button: "left", clickCount: 1,
  }, sessionId);
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased", x, y, button: "left", clickCount: 1,
  }, sessionId);
  return { x, y, method: "trusted-click" };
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
