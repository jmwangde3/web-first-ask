import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

const providerQueues = new Map();
const startQueues = new Map();
const MIN_MS = 3000;
const MAX_MS = 5000;
const DEFAULT_START_MIN_MS = 5000;
const DEFAULT_START_MAX_MS = 8000;

function isStartStaggerEnabled(enabled) {
  if (enabled === false) return false;
  if (enabled === true) return true;
  if (process.env.WFA_NO_PACE === "1") return false;
  if (process.env.NODE_ENV === "test") return false;
  if (Boolean(process.env.NODE_TEST_CONTEXT) || (Array.isArray(process.execArgv) && process.execArgv.includes("--test"))) {
    return false;
  }
  return true;
}

export function computeStaggerDelay(minMs = MIN_MS, maxMs = MAX_MS, random = Math.random) {
  // 入参防御（Gemini 复核补充）：非有限值的边界回退到默认，避免 NaN 延迟。
  const safeMinInput = Number.isFinite(minMs) ? minMs : MIN_MS;
  const safeMaxInput = Number.isFinite(maxMs) ? maxMs : MAX_MS;
  const min = Math.max(0, Math.min(safeMinInput, safeMaxInput));
  const max = Math.max(min, Math.max(safeMinInput, safeMaxInput));
  const value = random();
  const r = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
  return Math.min(max, min + Math.floor(r * (max - min + 1)));
}

function cancelled() {
  return Object.assign(new Error("Operation cancelled before submit"), { code: "CANCELLED" });
}

function checkAbort(signal) {
  if (signal?.aborted) throw cancelled();
}

async function abortable(promise, signal) {
  if (!signal) return await promise;
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {});
    throw cancelled();
  }
  let onAbort;
  const abort = new Promise((_, reject) => {
    onAbort = () => reject(cancelled());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abort]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function defaultSleep(ms, signal) {
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (signal?.aborted) throw cancelled();
    throw error;
  }
}

// Serialize only the submission attempt, never the generation itself.
// No future send slots are reserved. The next deadline is measured after the
// previous attempt settles (including unknown outcomes). Queue insertion is
// synchronous; no file lock or global mutex is held during the delay.
export async function withSendSlot(provider, submit, {
  isNewConversation = true,
  now = () => performance.now(),
  sleep = defaultSleep,
  random = Math.random,
  signal,
} = {}) {
  checkAbort(signal);
  if (typeof submit !== "function") throw new TypeError("submit must be a function");
  // D20 (from gpt): every actual provider submission (new or restored) passes through the submit gate.

  const key = String(provider).toLowerCase();
  let state = providerQueues.get(key);
  if (!state) {
    state = { tail: Promise.resolve(), nextEligibleAt: -Infinity };
    providerQueues.set(key, state);
  }

  const previous = state.tail;
  let release;
  const own = new Promise((resolve) => { release = resolve; });
  // A cancelled middle ticket must not let its successor overtake an
  // earlier in-flight submission.
  state.tail = previous.then(() => own);

  try {
    await abortable(previous, signal);
    for (;;) {
      checkAbort(signal);
      const remaining = state.nextEligibleAt - now();
      if (remaining <= 0) break;
      await abortable(sleep(Math.ceil(remaining), signal), signal);
    }
    checkAbort(signal);
    const spacing = computeStaggerDelay(MIN_MS, MAX_MS, random);
    try {
      // Never race a running submit against abort: its outcome might be
      // unknown. A successor must wait until the attempt actually settles.
      return await submit();
    } finally {
      state.nextEligibleAt = now() + spacing;
    }
  } finally {
    release();
  }
}

// Serialize per-provider turn starts (tab open) so multiple concurrent turns on
// the same provider never open tabs in the same millisecond burst.
export async function withStartSlot(provider, startFn, {
  minMs,
  maxMs,
  enabled,
  now = () => performance.now(),
  sleep = defaultSleep,
  random = Math.random,
  signal,
} = {}) {
  checkAbort(signal);
  if (typeof startFn !== "function") throw new TypeError("startFn must be a function");
  if (!isStartStaggerEnabled(enabled)) return await startFn();

  const parsePositiveOrDefault = (raw, fallback) => {
    if (raw === undefined || raw === null || raw === "") return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  const effMin = parsePositiveOrDefault(minMs !== undefined ? minMs : process.env.WFA_START_STAGGER_MIN_MS, DEFAULT_START_MIN_MS);
  const effMax = parsePositiveOrDefault(maxMs !== undefined ? maxMs : process.env.WFA_START_STAGGER_MAX_MS, DEFAULT_START_MAX_MS);

  const key = String(provider).toLowerCase();
  let state = startQueues.get(key);
  if (!state) {
    state = { tail: Promise.resolve(), nextEligibleAt: -Infinity };
    startQueues.set(key, state);
  }

  const previous = state.tail;
  let release;
  const own = new Promise((resolve) => { release = resolve; });
  state.tail = previous.then(() => own);

  try {
    await abortable(previous, signal);
    for (;;) {
      checkAbort(signal);
      const remaining = state.nextEligibleAt - now();
      if (remaining <= 0) break;
      await abortable(sleep(Math.ceil(remaining), signal), signal);
    }
    checkAbort(signal);
    const spacing = computeStaggerDelay(effMin, effMax, random);
    try {
      return await startFn();
    } finally {
      state.nextEligibleAt = now() + spacing;
    }
  } finally {
    release();
  }
}

// Test isolation only. Never reset with active submissions in production.
export function resetStaggerQueues() {
  providerQueues.clear();
  startQueues.clear();
}
