function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

// 需求6裁决：CDP session 层每 turn 独立（target/session/WebSocket），配合会话级互斥锁。
// Round 61 (D17): ONE in-flight turn per provider, at most TWO across
// providers — the repo AGENTS.md phase-one rule, and the same limits the
// fan-out already enforces (FANOUT_MAX_PER_PROVIDER = 1,
// FANOUT_MAX_TOTAL = 2). The old 4-per-provider / 8-total defaults are
// what let 4 Gemini Task sessions start in the same second on
// 2026-11-30, days before the account restriction. Turns past the limit
// stay queued (provider_busy) — never failed — and drain() starts them
// when a slot frees.
export const DEFAULT_MAX_PER_PROVIDER = 1;
export const DEFAULT_MAX_TOTAL = 2;

export function createScheduler({ maxPerProvider = DEFAULT_MAX_PER_PROVIDER, maxTotal = DEFAULT_MAX_TOTAL, now = () => Date.now() } = {}) {
  if (!Number.isInteger(maxPerProvider) || maxPerProvider < 1 ||
      !Number.isInteger(maxTotal) || maxTotal < 1 || typeof now !== "function") {
    throw invalid("Invalid scheduler limits");
  }
  return { maxPerProvider, maxTotal, now, running: new Map(), queued: new Map(), failClosed: new Map() };
}

// Round 61 (D17): fail closed after a provider-UI failure
// (GEMINI_MODE_FAILED / ATTACH_UPLOAD_FAILED — see isFailClosedReason in
// src/engines/cdp-engine.js). Queued turns for the provider must not
// start: the provider UI is broken for this account right now, and
// starting the next turn would hammer it. The flag is per broker
// process; restarting the broker clears it. info carries the triggering
// turn id + reason for the record.
export function markProviderFailClosed(scheduler, provider, info = {}) {
  if (!scheduler || typeof scheduler !== "object" || !(scheduler.failClosed instanceof Map)) return false;
  const key = String(provider || "").toLowerCase();
  if (!key) return false;
  if (scheduler.failClosed.has(key)) return false;
  scheduler.failClosed.set(key, {
    provider: key,
    triggerTurnId: info.triggerTurnId ?? null,
    triggerReason: info.triggerReason ?? null,
    at: info.at ?? new Date().toISOString(),
  });
  return true;
}

export function isProviderFailClosed(scheduler, provider) {
  return Boolean(scheduler?.failClosed?.has(String(provider || "").toLowerCase()));
}

export function schedule(scheduler, turn) {
  if (!turn || typeof turn.id !== "string" || !turn.id ||
      typeof turn.provider !== "string" || !turn.provider) {
    throw invalid("Invalid turn");
  }
  if (scheduler.running.has(turn.id)) {
    return { accepted: false, reason: "conversation_busy" };
  }
  const active = [...scheduler.running.values()];
  const conversationKey = turn.conversationId == null
    ? `anonymous:${turn.id}` : `named:${turn.provider}:${turn.conversationId}`;
  let reason = null;
  if (active.some(item => item.conversationKey === conversationKey)) {
    reason = "conversation_busy";
  } else if (scheduler.failClosed?.has(String(turn.provider).toLowerCase())) {
    // Round 61 (D17): fail closed — never start a queued turn for a
    // provider whose last turn ended with a provider-UI failure. The
    // caller (server drain) finishes the turn as failed instead of
    // leaving it queued forever.
    reason = "provider_fail_closed";
  } else if (active.filter(item => item.provider === turn.provider).length >= scheduler.maxPerProvider) {
    reason = "provider_busy";
  } else if (active.length >= scheduler.maxTotal) {
    reason = "global_busy";
  }
  if (reason) {
    if (!scheduler.queued.has(turn.id)) {
      scheduler.queued.set(turn.id, {
        id: turn.id, provider: turn.provider, conversationId: turn.conversationId ?? null,
        queuedAt: scheduler.now(),
      });
    }
    return { accepted: false, reason };
  }
  scheduler.queued.delete(turn.id);
  scheduler.running.set(turn.id, {
    id: turn.id, provider: turn.provider,
    conversationKey,
  });
  return { accepted: true };
}

export function release(scheduler, turn) {
  scheduler.running.delete(turn.id);
  scheduler.queued.delete(turn.id);
}

export function snapshot(scheduler) {
  const runningByProvider = {};
  for (const { provider } of scheduler.running.values()) {
    runningByProvider[provider] = (runningByProvider[provider] ?? 0) + 1;
  }
  return {
    runningByProvider,
    runningTotal: scheduler.running.size,
    // Round 65: the limits themselves, so pacing is verifiable from
    // the /status output alone — round 64 had to read the source
    // constants (DEFAULT_MAX_PER_PROVIDER / DEFAULT_MAX_TOTAL) to
    // confirm 1/2.
    maxPerProvider: scheduler.maxPerProvider,
    maxTotal: scheduler.maxTotal,
    queued: [...scheduler.queued.values()].map(item => ({ ...item })),
    // Round 61 (D17): providers fail-closed after a provider-UI failure.
    failClosed: [...(scheduler.failClosed?.values() ?? [])].map(item => ({ ...item })),
  };
}
