import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import { acquireInstanceLock, clearBrokerRecord, writeBrokerRecord } from "./lifecycle.js";
import { createScheduler, DEFAULT_MAX_PER_PROVIDER, DEFAULT_MAX_TOTAL, release, schedule, snapshot } from "./queue.js";
import { createTurn, publicView, TERMINAL_STATES, transition, TURN_STATES } from "./turns.js";
import * as defaultJournal from "./journal.js";
import * as defaultResultStore from "./result-store.js";
import * as defaultRequestStore from "./request-store.js";
import * as defaultTurnStore from "./turn-store.js";
import * as defaultProviderStopStore from "./provider-stop-store.js";
import * as defaultGeminiQuarantineStore from "./gemini-quarantine-store.js";
import { classifyProviderRestriction, isGeminiAccountRestriction, providerRestrictionFromResult } from "../provider-restrictions.js";

function coded(code, message = code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

// R36/item 6 (N1): exported so the CLI-side fingerprint in
// src/task-protocol.js (hashTaskPayload) is pinned against it by test —
// the two must agree, or a CLI-side replay/conflict decision would
// disagree with the broker's 200/409.
export function computeRequestHash(turn, promptSha256) {
  return createHash("sha256")
    .update(JSON.stringify([
      turn.provider ?? null,
      promptSha256,
      turn.conversationId ?? null,
      turn.mode ?? "background",
      turn.settleMs ?? null,
      turn.stallTimeoutMs ?? null,
      turn.hardTimeoutMs ?? null,
      turn.minIntervalMs ?? null,
      // F1/F4: mode-affecting fields are part of the fingerprint, like
      // mode/settleMs above. A retry of the same requestId with a different
      // geminiMode or downloadDir is a different request (409), not a
      // silent idempotent replay of the old turn.
      turn.geminiMode ?? null,
      turn.downloadDir ?? null,
      // Neon hotfix alignment (D3): files are request-affecting too — a
      // retry with different attachments must 409, not replay the old turn.
      // Only non-empty file lists join the fingerprint, so a no-files turn
      // hashes exactly as before (stored request records keep replaying).
      ...(Array.isArray(turn.files) && turn.files.length > 0 ? [turn.files] : []),
    ]))
    .digest("hex");
}

function restoreTurnFromResult(record, fallbackCreatedAt) {
  return {
    id: record.turnId,
    requestId: record.requestId ?? null,
    provider: record.provider ?? null,
    conversationId: record.conversationId ?? null,
    conversationUrl: record.conversationUrl ?? null,
    targetId: record.targetId ?? null,
    mode: "background",
    settleMs: null,
    stallTimeoutMs: null,
    hardTimeoutMs: null,
    minIntervalMs: null,
    chromePath: null,
    geminiMode: record.geminiMode ?? null,
    downloadDir: record.downloadDir ?? null,
    createdAt: record.createdAt ?? record.finishedAt ?? fallbackCreatedAt,
    state: record.state,
    startedAt: record.startedAt ?? null,
    finishedAt: record.finishedAt ?? null,
    cooldownWaitMs: null,
    cooldownWaitAt: null,
    sendCommittedAt: record.sendCommittedAt ?? null,
    text: record.text ?? null,
    reason: record.reason ?? null,
    evidence: record.evidence ?? null,
    downloads: record.downloads ?? null,
    // R37/item 4 (N2): the effective mode + downgrade reason survive a
    // broker restart instead of falling back to the requested mode.
    browser: record.browser ?? null,
  };
}

function restoreTurnFromStore(record, fallbackCreatedAt) {
  return {
    id: record.turnId,
    requestId: record.requestId ?? null,
    provider: record.provider,
    conversationId: record.conversationId ?? null,
    conversationUrl: record.conversationUrl ?? null,
    targetId: record.targetId ?? null,
    mode: record.mode ?? "background",
    settleMs: null,
    stallTimeoutMs: null,
    hardTimeoutMs: null,
    minIntervalMs: null,
    chromePath: null,
    geminiMode: record.geminiMode ?? null,
    downloadDir: record.downloadDir ?? null,
    prompt: "",
    createdAt: record.createdAt ?? fallbackCreatedAt,
    state: record.state,
    startedAt: record.startedAt ?? null,
    finishedAt: record.finishedAt ?? null,
    cooldownWaitMs: record.cooldownWaitMs ?? null,
    cooldownWaitAt: record.cooldownWaitAt ?? null,
    sendCommittedAt: record.sendCommittedAt ?? null,
    text: null,
    reason: record.reason ?? null,
    evidence: record.evidence ?? null,
    downloads: record.downloads ?? null,
    // R37/item 4 (N2): the effective mode + downgrade reason survive a
    // broker restart instead of falling back to the requested mode.
    browser: record.browser ?? null,
  };
}

async function parseBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw coded("INVALID_ARGUMENT", "Request body too large");
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Error();
    return value;
  } catch {
    throw coded("INVALID_ARGUMENT", "Invalid JSON body");
  }
}

// R34/W8: a running turn restored from disk never re-enters the scheduler,
// so one whose record has not been updated for longer than this is dead,
// not in flight — startBroker sweeps it to stalled (see the restore loop
// below). One hour: long enough to cover a slow provider turn plus a
// broker restart, short enough that the 49 long-stuck running records in
// the 2026-11-28 user report do not sit for days.
export const RECOVERED_RUNNING_STALE_MS = 60 * 60 * 1000;

export async function startBroker({ home, mode = "off", runner, idleTimeoutMs = 60000,
  idleGraceMs = 5000,
  maxPerProvider = DEFAULT_MAX_PER_PROVIDER, maxTotal = DEFAULT_MAX_TOTAL,
  onIdle = async () => {}, log = () => {}, deps = {} } = {}) {
  if (!["off", "tray"].includes(mode) || !runner || typeof runner.run !== "function" ||
      !Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 1 ||
      !Number.isFinite(idleGraceMs) || idleGraceMs < 0 ||
      typeof onIdle !== "function" || typeof log !== "function") {
    throw coded("INVALID_ARGUMENT", "Invalid broker options");
  }
  // Validate scheduler configuration before acquiring the broker instance lock.
  const scheduler = createScheduler({ maxPerProvider, maxTotal, now: deps?.now || Date.now });
  const lock = await acquireInstanceLock(home);
  if (!lock) throw coded("BROKER_LOCKED", "Another broker owns the instance lock");

  const journal = deps?.journal || defaultJournal;
  const resultStore = deps?.resultStore || defaultResultStore;
  const requestStore = deps?.requestStore || defaultRequestStore;
  const turnStore = deps?.turnStore || defaultTurnStore;
  const providerStopStore = deps?.providerStopStore || defaultProviderStopStore;
  const geminiQuarantineStore = deps?.geminiQuarantineStore || defaultGeminiQuarantineStore;
  const instanceId = lock.instanceId;
  const token = randomUUID();
  const startedAt = new Date().toISOString();
  const turns = new Map();
  const requests = new Map();
  const controllers = new Map();
  const active = new Map();
  let server;
  let idleTimer;
  let closePromise;
  let closing = false;
  let providerStop = null;
  let providerStopPending = null;
  let providerStopPromise = null;
  let acknowledgingProviderStop = false;
  let deferredStopReport = null;
  const mutationHandlers = new Set();
  const detachedCallbacks = new Set();
  // Keep the last event identity even after acknowledgement: an admission
  // interrupted by a stop must not become new work after that acknowledgement.
  let lastProviderStopEvent = null;
  let geminiQuarantine = null;
  let idleSince = null;
  let idleTriggered = false;
  let pendingMutations = 0;
  // D1: wall-clock time the most recent turn reached a terminal state, or
  // null when no turn owned by this broker has terminalized yet. Idle-out
  // must wait idleGraceMs past this point, never kill the broker the moment
  // the last turn finishes.
  let lastTerminalAt = null;
  let boundPort = null;
  let resolveClosed;
  const closed = new Promise((resolve) => { resolveClosed = resolve; });

  // D1: the scheduler alone cannot tell whether the broker still owns work.
  // A turn that left the scheduler is still owned while it is non-terminal:
  // needs_human / takeover wait for a human or a takeover, and a queued or
  // running turn restored from disk never re-enters the scheduler. Only a
  // terminal turn (completed / failed / stalled) releases the broker.
  function hasNonTerminalTurn() {
    for (const turn of turns.values()) {
      if (!TERMINAL_STATES.includes(turn.state)) return true;
    }
    return false;
  }

  function hasWork() {
    const state = snapshot(scheduler);
    // Admission may await the journal before registering a turn. A terminal
    // turn may still have an active result/journal persistence task. Neither
    // window is idle, even when the scheduler has no occupied slots.
    return pendingMutations > 0 || active.size > 0 || state.runningTotal > 0 ||
      state.queued.length > 0 || hasNonTerminalTurn();
  }

  function idleGraceElapsed() {
    return lastTerminalAt === null || Date.now() - lastTerminalAt >= idleGraceMs;
  }

  function trackIdle() {
    // Only the owner of an in-flight idle callback may release its latch.
    if (hasWork()) idleSince = null;
    else idleSince ??= Date.now();
  }

  // Some runner callbacks are deliberately detached from their HTTP handler:
  // cancellation must be requested immediately, but the callback can continue
  // mutating browser state after runner.run or the request has settled. Keep
  // the promise owned until it settles so close() cannot release the instance
  // lock while that work is still in flight.
  function trackDetachedCallback(callback) {
    const task = Promise.resolve().then(callback);
    detachedCallbacks.add(task);
    task.finally(() => detachedCallbacks.delete(task)).catch(() => {});
    return task;
  }

  async function persistTurnSnapshot(turn) {
    if (!turn || typeof turnStore.recordTurn !== "function") return;
    try {
      await turnStore.recordTurn(home, turn);
    } catch (error) {
      log("turn_persist_failed", {
        turnId: turn.id,
        code: String(error?.code ?? "TURN_WRITE_FAILED"),
      });
    }
  }

  async function updateProgress(id, patch) {
    const current = turns.get(id);
    if (current?.state !== "running" || !patch || typeof patch !== "object" || Array.isArray(patch)) return;
    const { id: _id, state: _state, provider: _provider, prompt: _prompt,
      conversationId: _conversationId, requestId: _requestId, ...fields } = patch;
    const updated = { ...current, ...fields };
    turns.set(id, updated);
    await persistTurnSnapshot(updated);
  }

  function finish(id, state, patch = {}) {
    const current = turns.get(id);
    if (current?.state !== "running") return;
    if (TERMINAL_STATES.includes(state)) lastTerminalAt = Date.now();
    turns.set(id, transition(current, state, {
      cooldownWaitMs: null,
      cooldownWaitAt: null,
      ...patch,
      ...((TERMINAL_STATES.includes(state)) ? { finishedAt: new Date().toISOString() } : {}),
    }));
  }

  async function persistTurnResult(turn) {
    if (!turn || (!TERMINAL_STATES.includes(turn.state) &&
        turn.state !== "needs_human" && turn.state !== "takeover")) {
      return;
    }
    try {
      await resultStore.recordResult(home, turn);
    } catch (error) {
      log("result_persist_failed", { turnId: turn.id, code: String(error?.code ?? "RESULT_WRITE_FAILED") });
      return;
    }
    await journal.clearCommit(home, turn.id).catch((error) => {
      log("journal_clear_failed", { turnId: turn.id, code: String(error?.code ?? "JOURNAL_CLEAR_FAILED") });
    });
  }

  async function haltForProviderRestriction(triggerTurn, result, restriction) {
    if (providerStop) return providerStop;
    if (providerStopPromise) return providerStopPromise;

    const detectedAt = new Date().toISOString();
    const evidence = result?.evidence && typeof result.evidence === "object" ? result.evidence : {};
    const stopEvent = {
      provider: triggerTurn?.provider || "unknown",
      triggerTurnId: triggerTurn?.id || "unknown",
      reason: restriction?.reason || String(result?.reason || "provider_restriction_detected"),
      category: restriction?.category || "provider_restriction",
      signal: restriction?.signal || "turn_result",
      detectedAt,
      message: typeof evidence.message === "string" ? evidence.message.slice(0, 300) : null,
    };
    // The pending latch is synchronous: no new turn can enter the scheduler
    // while the durable stop record is being committed. The public
    // `providerStop` field is published only after the stop file rename has
    // completed, so observing it in /status guarantees restart persistence.
    providerStopPending = stopEvent;
    lastProviderStopEvent = stopEvent;

    const quarantineForEvent = isGeminiAccountRestriction(triggerTurn?.provider, restriction)
      ? geminiQuarantineStore.makeGeminiQuarantine({
          triggerTurnId: triggerTurn?.id || "unknown",
          reason: restriction.reason,
          category: restriction.category,
          signal: restriction.signal,
          detectedAt,
          message: typeof evidence.message === "string" ? evidence.message : "",
          globalStopPending: true,
        })
      : null;
    if (quarantineForEvent) geminiQuarantine = quarantineForEvent;

    // Abort every other running provider immediately, before any persistence
    // awaits. The current turn is retained as the trigger/evidence source.
    const turnWrites = [];
    for (const [id, current] of turns) {
      if (id === triggerTurn?.id) continue;
      if (current.state === "running") {
        const halted = transition(current, "needs_human", {
          finishedAt: detectedAt,
          reason: "provider_restriction_halt",
          evidence: { providerStop: stopEvent },
        });
        turns.set(id, halted);
        controllers.get(id)?.abort();
        if (typeof runner.cancel === "function") {
          void trackDetachedCallback(() => runner.cancel(id)).catch(() => {});
        }
        turnWrites.push(persistTurnSnapshot(halted));
      } else if (current.state === "queued") {
        const halted = transition(current, "failed", {
          finishedAt: detectedAt,
          reason: "provider_restriction_halt",
          evidence: { providerStop: stopEvent, submitted: false },
        });
        turns.set(id, halted);
        release(scheduler, current);
        turnWrites.push((async () => {
          await persistTurnSnapshot(halted);
          await persistTurnResult(halted);
        })());
      }
    }

    providerStopPromise = (async () => {
      const persistenceResults = await Promise.allSettled([
        providerStopStore.writeProviderStop(home, stopEvent),
        ...(quarantineForEvent ? [geminiQuarantineStore.writeGeminiQuarantine(home, quarantineForEvent)] : []),
        ...turnWrites,
      ]);
      providerStop = stopEvent;
      if (persistenceResults[0]?.status === "rejected") {
        const error = persistenceResults[0].reason;
        providerStop = {
          ...stopEvent,
          persistenceError: String(error?.code ?? error?.message ?? "PROVIDER_STOP_PERSIST_FAILED"),
        };
        log("provider_stop_persist_failed", { code: providerStop.persistenceError });
      }
      if (quarantineForEvent && persistenceResults[1]?.status === "rejected") {
        const error = persistenceResults[1].reason;
        geminiQuarantine = {
          ...quarantineForEvent,
          persistenceError: String(error?.code ?? error?.message ?? "GEMINI_QUARANTINE_PERSIST_FAILED"),
        };
        log("gemini_quarantine_persist_failed", { code: geminiQuarantine.persistenceError });
      }
      providerStopPending = null;
      log("provider_restriction_stop", {
        provider: providerStop.provider,
        turnId: providerStop.triggerTurnId,
        reason: providerStop.reason,
        category: providerStop.category,
      });
      return providerStop;
    })();
    return providerStopPromise;
  }

  function reportRestriction(trigger, result, restriction, source = null) {
    // A runner may finish with fresh restriction evidence even after the old
    // stop aborted it. Do not let an in-flight acknowledgement consume that
    // evidence as part of the old event. A propagated halt is not a new
    // observation and must not veto acknowledgement by itself.
    const fresh = source !== null || (restriction.reason !== "provider_restriction_halt" && restriction.signal !== "global_stop_latch");
    if (acknowledgingProviderStop && (providerStop || providerStopPending) && fresh) {
      if (!deferredStopReport) {
        let resolve, reject;
        const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
        deferredStopReport = { trigger, result, restriction, promise, resolve, reject };
        log(source ? "direct_provider_stop_deferred" : "runner_provider_stop_deferred", { provider: trigger.provider, source });
      }
      return deferredStopReport.promise;
    }
    return haltForProviderRestriction(trigger, result, restriction);
  }

  function publishDeferredStopReport() {
    const report = deferredStopReport;
    if (!report) return null;
    deferredStopReport = null;
    const publication = haltForProviderRestriction(report.trigger, report.result, report.restriction);
    publication.then(report.resolve, report.reject);
    return publication;
  }

  function runTurn(turn) {
    const controller = new AbortController();
    const running = transition(turns.get(turn.id), "running", { startedAt: new Date().toISOString() });
    turns.set(turn.id, running);
    controllers.set(turn.id, controller);
    const task = (async () => {
      await Promise.resolve();
      try {
        const result = await runner.run(running, controller.signal, {
          onProgress: (patch) => updateProgress(turn.id, patch),
        });
        const status = result?.status;
        const next = ["completed", "needs_human", "stalled", "failed"].includes(status)
          ? status : "failed";
        const restriction = providerRestrictionFromResult(result);
        const stopPromise = restriction ? reportRestriction(turn, result, restriction) : null;
        const finishPatch = {
          text: result?.text ?? null,
          reason: restriction ? (result?.reason || restriction.reason) : (next === "failed" && status !== "failed" ? "unknown_runner_status" : (result?.reason ?? null)),
          evidence: restriction
            ? { ...(result?.evidence && typeof result.evidence === "object" ? result.evidence : {}), providerStop: providerStop || providerStopPending }
            : (result?.evidence ?? null),
          ...(result?.conversationUrl != null
            ? { conversationUrl: result.conversationUrl }
            : (turns.get(turn.id)?.conversationUrl != null ? { conversationUrl: turns.get(turn.id).conversationUrl } : {})),
          ...(result?.targetId != null
            ? { targetId: result.targetId }
            : (turns.get(turn.id)?.targetId != null ? { targetId: turns.get(turn.id).targetId } : {})),
          ...(result?.sendCommittedAt != null ? { sendCommittedAt: result.sendCommittedAt } : {}),
          // F4/F1 (coordinator wiring): the runner result used to lose
          // downloads and geminiMode here, so turn records stayed null
          // even when the engine captured them.
          ...(result?.downloads != null ? { downloads: result.downloads } : {}),
          ...(result?.geminiMode != null ? { geminiMode: result.geminiMode } : {}),
          // R37/item 4 (N2): the engine result's browser block carries
          // the effective mode + downgrade reason; dropping it here is
          // why `wfa cdp ask --mode headless` still reported
          // mode=headless with no modeRequested/modeDowngradeReason.
          // The broker ask --wait --json path prints the turn record
          // itself, so it picks this up with no further change.
          ...(result?.browser != null ? { browser: result.browser } : {}),
        };
        finish(turn.id, restriction ? "needs_human" : next, finishPatch);
        if (stopPromise) await stopPromise;
        const current = turns.get(turn.id);
        if (current && current.state === "failed" && current.sendCommittedAt == null &&
            result?.sendCommittedAt != null) {
          turns.set(turn.id, { ...current, sendCommittedAt: result.sendCommittedAt });
        }
      } catch (error) {
        const restriction = providerRestrictionFromResult({
          reason: error?.code,
          evidence: error?.details && typeof error.details === "object" ? error.details : { message: error?.message || String(error) },
        });
        if (restriction) {
          const stopPromise = reportRestriction(turn, { reason: restriction.reason, evidence: error?.details ?? { message: error?.message || String(error) } }, restriction);
          finish(turn.id, "needs_human", {
            reason: restriction.reason,
            evidence: { ...(error?.details && typeof error.details === "object" ? error.details : { message: error?.message || String(error) }), providerStop: providerStop || providerStopPending },
          });
          await stopPromise;
        } else {
          finish(turn.id, "failed", { reason: String(error?.code ?? "runner_error") });
          log("runner_failed", { turnId: turn.id, code: String(error?.code ?? "runner_error") });
        }
      } finally {
        // Release the scheduler slot as soon as the runner settles, so
        // /status never reports a stale runningTotal — but keep this task in
        // `active` (and its controller registered) until the persistence
        // awaits below have landed. close() only waits for tasks still in
        // `active`; deleting here first let close() resolve while persistence
        // was still in flight, so a restarted broker restored the POST-time
        // snapshot (queued) and the completed result was silently lost.
        release(scheduler, turn);
        await persistTurnSnapshot(turns.get(turn.id));
        await persistTurnResult(turns.get(turn.id));
        controllers.delete(turn.id);
        active.delete(turn.id);
        if (!closing) drain();
        trackIdle();
      }
    })();
    active.set(turn.id, task);
  }

  function drain() {
    if (closing || providerStop || providerStopPending) return;
    // Retain FIFO order for contenders; skip blocked entries to use other providers.
    for (const { id } of snapshot(scheduler).queued) {
      const turn = turns.get(id);
      if (!turn || turn.state !== "queued") {
        if (turn) release(scheduler, turn);
        continue;
      }
      if (schedule(scheduler, turn).accepted) runTurn(turn);
    }
    trackIdle();
  }

  const handle = async (req, res) => {
    if (req.headers["x-wfa-token"] !== token) {
      send(res, 401, { code: "UNAUTHORIZED" });
      return;
    }
    if (closing) {
      send(res, 503, { code: "BROKER_UNREACHABLE" });
      return;
    }
    const url = new URL(req.url, "http://127.0.0.1");
    const pathname = url.pathname;
    if (req.method === "GET" && pathname === "/status") {
      const state = snapshot(scheduler);
      const orphanedTurns = await journal.listOrphans(home).catch(() => []);
      send(res, 200, {
        instanceId, pid: process.pid, port: boundPort, url: boundPort ? `http://127.0.0.1:${boundPort}` : null,
        startedAt, mode, chrome: runner.chrome ?? null,
        providers: {
          chatgpt: state.runningByProvider.chatgpt ?? 0,
          gemini: state.runningByProvider.gemini ?? 0,
          claude: state.runningByProvider.claude ?? 0,
        },
        turns: [...turns.values()].map(publicView), scheduler: state,
        providerStop,
        providerStopPending,
        providerStopAcknowledgementBinding: true,
        directProviderStopPublication: true,
        geminiQuarantine,
        orphanedTurns,
      });
      return;
    }
    if (req.method === "POST" && pathname === "/turns") {
      const initialStopEvent = lastProviderStopEvent;
      const admissionStop = () => providerStop || providerStopPending ||
        (lastProviderStopEvent !== initialStopEvent ? lastProviderStopEvent : null);
      const rejectInterruptedAdmission = () => {
        const stop = admissionStop();
        if (!stop) {
          if (!closing) return false;
          send(res, 503, { code: "BROKER_UNREACHABLE", hint: "Broker is shutting down. Interrupted requests are not replayed." });
          return true;
        }
        send(res, 423, {
          code: "PROVIDER_RESTRICTION_HALT",
          providerStop: stop,
          hint: "WFA admission was blocked or interrupted by a provider restriction. Inspect the provider page and existing turns, then run `wfa broker acknowledge-restriction` only after you decide it is safe to resume. Interrupted requests are not replayed.",
        });
        return true;
      };
      if (rejectInterruptedAdmission()) return;
      const body = await parseBody(req);
      if (rejectInterruptedAdmission()) return;
      if (String(body.provider || "").toLowerCase() === "gemini" && geminiQuarantine) {
        send(res, 423, {
          code: "GEMINI_QUARANTINED",
          geminiQuarantine,
          hint: "Gemini is quarantined after an account-level service restriction. Do not probe it. Release only after the user explicitly decides the account is ready: `wfa broker release-gemini-quarantine`.",
        });
        return;
      }
      const turn = createTurn({
        provider: body.provider,
        prompt: body.prompt,
        conversationId: body.conversationId,
        mode: body.mode,
        ...(body.requestId !== undefined ? { requestId: body.requestId } : {}),
        ...(body.settleMs !== undefined ? { settleMs: body.settleMs } : {}),
        ...(body.stallTimeoutMs !== undefined ? { stallTimeoutMs: body.stallTimeoutMs } : {}),
        ...(body.hardTimeoutMs !== undefined ? { hardTimeoutMs: body.hardTimeoutMs } : {}),
        ...(body.minIntervalMs !== undefined ? { minIntervalMs: body.minIntervalMs } : {}),
        ...(body.chromePath !== undefined ? { chromePath: body.chromePath } : {}),
        // F1/F4: geminiMode and downloadDir used to be dropped here even
        // though turns.js, runner.js and the engine all support them, so
        // `--gemini-mode task` silently ran as Chat and `--download-dir`
        // never reached the download capture. createTurn validates both
        // (invalid values -> INVALID_ARGUMENT -> 400), never defaults them.
        ...(body.geminiMode !== undefined ? { geminiMode: body.geminiMode } : {}),
        ...(body.downloadDir !== undefined ? { downloadDir: body.downloadDir } : {}),
        // F8: forward attachment paths so a broker-routed turn can carry
        // files (the F8 zip fallback attaches the repo archive).
        ...(Array.isArray(body.files) && body.files.length ? { files: body.files } : {}),
      });
      const promptSha256 = journal.hashPrompt(turn.prompt);
      let requestHash = null;
      let existingReq = null;
      if (turn.requestId !== null) {
        requestHash = computeRequestHash(turn, promptSha256);
        existingReq = requests.get(turn.requestId) ?? null;
        if (existingReq) {
          if (existingReq.requestHash !== requestHash) {
            send(res, 409, {
              code: "REQUEST_ID_CONFLICT",
              error: "REQUEST_ID_CONFLICT",
              requestId: turn.requestId,
              turnId: existingReq.turnId,
            });
            return;
          }
          const existingTurn = turns.get(existingReq.turnId);
          if (existingTurn) {
            send(res, 200, publicView(existingTurn));
            return;
          }
        }
      }
      const unresolved = await journal.findCommitted(home, {
        provider: turn.provider,
        promptSha256,
        conversationId: turn.conversationId,
      }).catch(() => null);
      if (rejectInterruptedAdmission()) return;
      if (unresolved) {
        send(res, 409, {
          code: "PREVIOUSLY_SUBMITTED_UNCERTAIN",
          error: "previously_submitted_uncertain",
          orphan: unresolved,
          turnId: unresolved.turnId,
          hint: `This prompt was submitted before a result was recorded (turn ${unresolved.turnId}). Inspect the provider tab or run \`wfa broker clear-orphan ${unresolved.turnId}\` before resending.`,
        });
        return;
      }
      if (existingReq) {
        send(res, 200, {
          id: existingReq.turnId,
          requestId: turn.requestId,
          state: "failed",
          reason: "turn_result_unavailable",
        });
        return;
      }
      if (turn.requestId !== null) {
        const reqRecord = {
          schema: 1,
          requestId: turn.requestId,
          requestHash,
          turnId: turn.id,
          createdAt: turn.createdAt,
        };
        requests.set(turn.requestId, reqRecord);
        await requestStore.recordRequest(home, reqRecord).catch((error) => {
          log("request_persist_failed", { requestId: turn.requestId, code: String(error?.code ?? "REQUEST_WRITE_FAILED") });
        });
      }
      // Once a request ID may have been persisted, keep its turn record
      // rather than dropping it on a stop or shutdown. It must be terminal and never run.
      const stopBeforeSnapshot = admissionStop();
      const admitted = (stopBeforeSnapshot || closing) ? transition(turn, "failed", {
        finishedAt: new Date().toISOString(), reason: stopBeforeSnapshot ? "provider_restriction_halt" : "broker_shutdown",
        evidence: { ...(stopBeforeSnapshot ? { providerStop: stopBeforeSnapshot } : {}), submitted: false },
      }) : turn;
      turns.set(turn.id, admitted);
      await persistTurnSnapshot(admitted);
      let current = turns.get(turn.id);
      const stopAfterSnapshot = admissionStop();
      if (current.state === "queued" && (stopAfterSnapshot || closing)) {
        current = transition(current, "failed", {
          finishedAt: new Date().toISOString(), reason: stopAfterSnapshot ? "provider_restriction_halt" : "broker_shutdown",
          evidence: { ...(stopAfterSnapshot ? { providerStop: stopAfterSnapshot } : {}), submitted: false },
        });
        turns.set(turn.id, current);
      }
      if (current.state !== "queued") {
        // A stop/cancel can persist a terminal snapshot while our earlier
        // queued write is in flight. Re-publish the terminal state after
        // that write finishes, and never pass the obsolete turn to schedule.
        if (current !== admitted) await persistTurnSnapshot(current);
        await persistTurnResult(current);
      } else {
        const decision = schedule(scheduler, current);
        if (decision.accepted) runTurn(current);
      }
      trackIdle();
      send(res, 202, { id: turn.id, state: turns.get(turn.id).state, ...(turn.requestId !== null ? { requestId: turn.requestId } : {}) });
      return;
    }
    if (req.method === "GET" && pathname === "/turns") {
      const state = url.searchParams.get("state");
      if (state && !TURN_STATES.includes(state)) throw coded("INVALID_ARGUMENT", "Unknown turn state");
      send(res, 200, [...turns.values()].filter(t => !state || t.state === state).map(publicView));
      return;
    }
    const match = /^\/turns\/([0-9a-f-]{36})(\/cancel)?$/i.exec(pathname);
    if (match) {
      const id = match[1];
      const turn = turns.get(id);
      if (!turn) { send(res, 404, { code: "NOT_FOUND" }); return; }
      if (req.method === "GET" && !match[2]) {
        send(res, 200, publicView(turn));
        return;
      }
      if (req.method === "POST" && match[2]) {
        if (TERMINAL_STATES.includes(turn.state)) {
          send(res, 409, { code: "INVALID_TRANSITION" });
          return;
        }
        const cancelled = transition(turn, "failed", { reason: "cancelled", finishedAt: new Date().toISOString() });
        turns.set(id, cancelled);
        lastTerminalAt = Date.now();
        await persistTurnSnapshot(cancelled);
        if (turn.state === "running") {
          controllers.get(id)?.abort();
          if (typeof runner.cancel === "function") {
            void trackDetachedCallback(() => runner.cancel(id)).catch(() => {});
          }
          // Keep the lease until runner.run settles; otherwise Chrome could overlap.
        } else {
          await persistTurnResult(cancelled);
          release(scheduler, turn);
          drain();
        }
        trackIdle();
        send(res, 200, publicView(cancelled));
        return;
      }
    }
    if (req.method === "POST" && pathname === "/provider-stop/report") {
      const { provider, restriction, source } = await parseBody(req);
      if (!["chatgpt", "claude", "gemini"].includes(provider) || !["read", "login"].includes(source) ||
          !restriction || !classifyProviderRestriction({ reason: restriction.reason }) ||
          !["reason", "category", "signal"].every(key => typeof restriction[key] === "string" &&
            restriction[key].trim() && restriction[key].length <= 160)) {
        send(res, 400, { code: "INVALID_ARGUMENT", message: "Invalid direct restriction report" });
        return;
      }
      if (closing) { send(res, 503, { code: "BROKER_UNREACHABLE" }); return; }
      const trigger = { provider, id: `direct-${source}-${randomUUID()}` };
      const stop = await reportRestriction(trigger, {}, restriction, source);
      send(res, stop.persistenceError ? 507 : 200, { providerStop: stop });
      return;
    }
    if (req.method === "POST" && pathname === "/provider-stop/acknowledge") {
      // A delayed duplicate clear must never remove a newer stop after
      // another acknowledgement has admitted new work.
      if (acknowledgingProviderStop) {
        send(res, 409, { code: "PROVIDER_STOP_ACKNOWLEDGE_IN_PROGRESS" });
        return;
      }
      acknowledgingProviderStop = true;
      try {
        const { expectedStop } = await parseBody(req);
        const identityFields = ["provider", "triggerTurnId", "detectedAt"];
        if (expectedStop !== null && (!expectedStop || typeof expectedStop !== "object" ||
            Array.isArray(expectedStop) || !identityFields.every(key =>
              typeof expectedStop[key] === "string" && expectedStop[key].trim()))) {
          send(res, 400, { code: "INVALID_ARGUMENT", message: "Expected provider-stop event identity or explicit null" });
          return;
        }
        if (providerStopPromise) await providerStopPromise;
        const previous = providerStop;
        const matches = expectedStop === null ? previous === null :
          previous !== null && identityFields.every(key => previous[key] === expectedStop[key]);
        if (!matches) {
          send(res, 409, { code: "PROVIDER_STOP_EVENT_CHANGED", providerStop: previous,
            hint: "Inspect the current stop before explicitly acknowledging again. Do not retry automatically." });
          return;
        }
        if (!previous) {
          send(res, 200, { cleared: false, providerStop: null });
          return;
        }
        if (geminiQuarantine) {
          const retainedQuarantine = geminiQuarantineStore.makeGeminiQuarantine({
            ...geminiQuarantine,
            triggerTurnId: geminiQuarantine.triggerTurnId || previous.triggerTurnId || "unknown",
            reason: geminiQuarantine.reason || previous.reason || "account_restricted",
            category: geminiQuarantine.category || previous.category || "account_restriction",
            signal: geminiQuarantine.signal || previous.signal || "account_restriction_text",
            detectedAt: geminiQuarantine.detectedAt || previous.detectedAt,
            globalStopPending: false,
          });
          // Persist the separate Gemini quarantine before clearing the global
          // latch. If this write fails, the global stop remains active.
          await geminiQuarantineStore.writeGeminiQuarantine(home, retainedQuarantine);
          geminiQuarantine = retainedQuarantine;
        }
        // If a new report was admitted before the actual deletion, retain
        // the old durable latch until the replacement's atomic rename. The
        // store checks the predicate immediately before each unlink attempt.
        await providerStopStore.clearProviderStop(home, {
          shouldClear: () => deferredStopReport === null,
        });
        providerStop = null;
        providerStopPending = null;
        providerStopPromise = null;
        log("provider_restriction_acknowledged", {
          provider: previous.provider,
          turnId: previous.triggerTurnId,
        });
        const replacement = publishDeferredStopReport();
        if (replacement) {
          const stop = await replacement;
          send(res, 409, { code: "PROVIDER_STOP_EVENT_CHANGED", providerStop: stop,
            hint: "A new restriction was reported during acknowledgement. Inspect it manually." });
          return;
        }
        drain();
        send(res, 200, { cleared: true, previous, geminiQuarantine });
      } finally {
        acknowledgingProviderStop = false;
        publishDeferredStopReport();
      }
      return;
    }
    if (req.method === "POST" && pathname === "/gemini-quarantine/activate") {
      if (geminiQuarantine) {
        send(res, geminiQuarantine.persistenceError ? 507 : 200, {
          ...(geminiQuarantine.persistenceError ? { code: "GEMINI_QUARANTINE_PERSIST_FAILED" } : {}),
          created: false,
          geminiQuarantine,
        });
        return;
      }
      const quarantine = geminiQuarantineStore.makeGeminiQuarantine({
        triggerTurnId: "manual-user-quarantine",
        reason: "account_restricted",
        category: "account_restriction",
        signal: "user_declared_quarantine",
        detectedAt: new Date().toISOString(),
        globalStopPending: false,
      });
      geminiQuarantine = quarantine;
      try {
        geminiQuarantine = await geminiQuarantineStore.writeGeminiQuarantine(home, quarantine);
      } catch (error) {
        geminiQuarantine = {
          ...quarantine,
          persistenceError: String(error?.code ?? error?.message ?? "GEMINI_QUARANTINE_WRITE_FAILED").slice(0, 160),
        };
        send(res, 507, { code: "GEMINI_QUARANTINE_PERSIST_FAILED", geminiQuarantine });
        return;
      }
      send(res, 201, { created: true, geminiQuarantine });
      return;
    }
    if (req.method === "POST" && pathname === "/gemini-quarantine/release") {
      if (providerStop || providerStopPending) {
        send(res, 409, {
          code: "PROVIDER_RESTRICTION_HALT_ACTIVE",
          providerStop: providerStop || providerStopPending,
          hint: "Acknowledge the global provider stop first. Gemini quarantine is a separate latch and remains active after that acknowledgement.",
        });
        return;
      }
      if (!geminiQuarantine) {
        send(res, 200, { cleared: false, geminiQuarantine: null });
        return;
      }
      const previous = geminiQuarantine;
      await geminiQuarantineStore.clearGeminiQuarantine(home);
      geminiQuarantine = null;
      log("gemini_quarantine_released", {
        triggerTurnId: previous.triggerTurnId || null,
        reason: previous.reason || null,
      });
      send(res, 200, { cleared: true, previous });
      return;
    }
    if (req.method === "POST" && pathname === "/browser/show") {
      if (typeof runner.show !== "function") {
        send(res, 501, { code: "BROWSER_SHOW_UNSUPPORTED" });
        return;
      }
      const shown = await runner.show();
      if (shown?.status !== "shown") {
        send(res, 409, {
          code: shown?.reason || "BROWSER_SHOW_FAILED",
          evidence: shown?.evidence ?? null,
          hint: "The existing WFA-managed Chrome could not be shown safely. No browser was closed or replaced.",
        });
        return;
      }
      send(res, 200, shown);
      return;
    }
    if (req.method === "POST" && pathname === "/shutdown") {
      send(res, 202, { state: "shutting_down" });
      setImmediate(() => { void close().catch(() => {}); });
      return;
    }
    send(res, 404, { code: "NOT_FOUND" });
  };

  async function boundedWait(promise, ms) {
    let timer;
    try {
      await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, ms); })]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function waitForOwnedWork() {
    // A disconnected HTTP client does not cancel its admitted handler. Every
    // authenticated POST may still be persisting shared state or performing a
    // browser mutation (turn cancellation, quarantine, show, or stop changes).
    // A detached runner.cancel callback can outlive both its handler and
    // runner.run; retain instance ownership until those callbacks also settle.
    await Promise.allSettled([...mutationHandlers, ...active.values()]);
    if (providerStopPromise) await Promise.allSettled([providerStopPromise]);
    while (detachedCallbacks.size) {
      await Promise.allSettled([...detachedCallbacks]);
    }
  }

  async function close() {
    if (closePromise) return closePromise;
    closing = true;
    clearInterval(idleTimer);
    closePromise = (async () => {
      const deadline = Date.now() + 5000;
      try {
        if (server?.listening) {
          const listenerClosed = new Promise(resolve => server.close(resolve));
          server.closeIdleConnections?.();
          await boundedWait(listenerClosed, Math.max(1, deadline - Date.now()));
        }
        if (active.size) {
          await boundedWait(Promise.allSettled([...active.values()]), Math.max(1, deadline - Date.now()));
        }
        if (active.size) {
          for (const [id, controller] of controllers) {
            controller.abort();
            if (typeof runner.cancel === "function") {
              void trackDetachedCallback(() => runner.cancel(id)).catch(() => {});
            }
          }
        }
      } finally {
        try {
          await waitForOwnedWork();
          await clearBrokerRecord(home, instanceId);
          await lock.release();
        } finally {
          resolveClosed();
        }
      }
    })();
    return closePromise;
  }

  try {
    try {
      providerStop = await providerStopStore.readProviderStop(home);
    } catch (error) {
      // A corrupt/unreadable stop latch must fail closed. Only an explicit
      // user acknowledgement may clear it; do not silently resume work.
      providerStop = {
        provider: "unknown",
        triggerTurnId: "startup",
        reason: "provider_stop_state_unreadable",
        category: "state_integrity",
        signal: "stop_state_read_failed",
        detectedAt: new Date().toISOString(),
        message: String(error?.code ?? error?.message ?? "PROVIDER_STOP_STATE_INVALID").slice(0, 300),
      };
      log("provider_stop_state_unreadable", { code: String(error?.code ?? "PROVIDER_STOP_STATE_INVALID") });
    }

    try {
      geminiQuarantine = await geminiQuarantineStore.readGeminiQuarantine(home);
    } catch (error) {
      // Corrupt/unreadable quarantine state blocks Gemini only. Other
      // providers remain usable unless the global provider-stop latch is set.
      geminiQuarantine = geminiQuarantineStore.makeGeminiQuarantine({
        triggerTurnId: "quarantine-state-unreadable",
        reason: "gemini_quarantine_state_unreadable",
        category: "state_integrity",
        signal: "quarantine_state_read_failed",
        detectedAt: new Date().toISOString(),
        message: String(error?.code ?? error?.message ?? "GEMINI_QUARANTINE_STATE_INVALID"),
        globalStopPending: false,
      });
      log("gemini_quarantine_state_unreadable", { code: String(error?.code ?? "GEMINI_QUARANTINE_STATE_INVALID") });
    }

    // Recover the two latches independently. The quarantine's pending bit
    // records whether the global stop still needs explicit acknowledgement.
    if (!geminiQuarantine && providerStop?.provider === "gemini" && providerStop.category === "account_restriction") {
      geminiQuarantine = geminiQuarantineStore.makeGeminiQuarantine({
        triggerTurnId: providerStop.triggerTurnId,
        reason: providerStop.reason,
        category: providerStop.category,
        signal: providerStop.signal,
        detectedAt: providerStop.detectedAt,
        message: providerStop.message,
        globalStopPending: true,
      });
      await geminiQuarantineStore.writeGeminiQuarantine(home, geminiQuarantine).catch((error) => {
        geminiQuarantine = { ...geminiQuarantine, persistenceError: String(error?.code ?? error?.message ?? "GEMINI_QUARANTINE_PERSIST_FAILED") };
      });
    }
    if (!providerStop && geminiQuarantine?.globalStopPending === true) {
      providerStop = {
        provider: "gemini",
        triggerTurnId: geminiQuarantine.triggerTurnId,
        reason: geminiQuarantine.reason,
        category: geminiQuarantine.category,
        signal: "gemini_quarantine_recovered_global_stop",
        detectedAt: geminiQuarantine.detectedAt,
        message: geminiQuarantine.message ?? null,
      };
      await providerStopStore.writeProviderStop(home, providerStop).catch((error) => {
        providerStop = { ...providerStop, persistenceError: String(error?.code ?? error?.message ?? "PROVIDER_STOP_PERSIST_FAILED") };
      });
    }

    const persistedTurns = typeof turnStore.readTurns === "function"
      ? await turnStore.readTurns(home).catch((error) => {
          log("turn_load_failed", { code: String(error?.code ?? "TURN_LOAD_FAILED") });
          return [];
        })
      : [];

    // R45/item 9: which restored turns already have submission evidence.
    // A journal commit means the runner reached send intent for that turn
    // (runner.js onSendIntent) — the prompt may be live on the provider
    // page, so the turn is an orphan, not dead. When the journal cannot
    // be read (or a test journal has no listOrphans) the evidence is
    // unknown (null) and the new handling below is skipped, failing closed
    // to the pre-R45 behaviour instead of terminalising a turn whose
    // submission may be uncertain.
    let committedTurnIds = null;
    if (typeof journal.listOrphans === "function") {
      try {
        const orphans = await journal.listOrphans(home);
        committedTurnIds = new Set(orphans.map((o) => o?.turnId).filter(Boolean));
      } catch {
        committedTurnIds = null;
      }
    }

    for (const record of persistedTurns) {
      if (!record?.turnId || !TURN_STATES.includes(record.state)) continue;
      const restored = restoreTurnFromStore(record, startedAt);
      turns.set(record.turnId, restored);
      if (providerStop && record.state === "running") {
        const halted = transition(restored, "needs_human", {
          finishedAt: new Date().toISOString(),
          reason: "provider_restriction_halt",
          evidence: { providerStop, recoveredAfterStop: true },
        });
        turns.set(record.turnId, halted);
        await persistTurnSnapshot(halted);
        continue;
      }
      if (providerStop && record.state === "queued") {
        const halted = transition(restored, "failed", {
          finishedAt: new Date().toISOString(),
          reason: "provider_restriction_halt",
          evidence: { providerStop, submitted: false, recoveredAfterStop: true },
        });
        turns.set(record.turnId, halted);
        await persistTurnSnapshot(halted);
        continue;
      }
      // Whether this turn's prompt was (possibly) submitted. Either signal
      // suffices: the journal commit is written at send intent, and the
      // snapshot's sendCommittedAt is set once the submit lands. A turn
      // with neither never reached send intent, so nothing is live on the
      // provider page and there is nothing to recover.
      const submitted = committedTurnIds?.has(record.turnId) || restored.sendCommittedAt != null;
      // R34/W8: sweep stale recovered running turns to stalled. running ->
      // stalled is a legal edge in turns.js; the change is persisted via
      // persistTurnSnapshot (recordTurn rewrites the record with a fresh
      // updatedAt), so the next restart sees the terminal state. Only
      // recovered running turns older than RECOVERED_RUNNING_STALE_MS are
      // swept — other states and fresh running turns are untouched, and an
      // unparseable updatedAt fails closed (kept running). pruneTurns is
      // deliberately not touched: its 7-day / 500-record deletion still
      // applies afterwards, now to a stalled record instead of a running one.
      if (record.state === "running") {
        const updatedAtMs = Date.parse(record.updatedAt ?? "");
        if (Number.isFinite(updatedAtMs) &&
            Date.now() - updatedAtMs > RECOVERED_RUNNING_STALE_MS) {
          const stalled = transition(restored, "stalled", {
            finishedAt: new Date().toISOString(),
            reason: "recovered_running_stale",
          });
          turns.set(record.turnId, stalled);
          log("turn_recovered_stale", { turnId: record.turnId });
          await persistTurnSnapshot(stalled);
        } else if (committedTurnIds !== null && Number.isFinite(updatedAtMs) && !submitted) {
          // R45/item 9: a fresh recovered running turn has no live
          // executor — runTurn is never called for restored turns — so
          // reporting it `running` is only honest while its submission is
          // uncertain. With no journal commit and no sendCommittedAt the
          // runner never reached send intent: terminalise it as stalled
          // instead of reporting it live until the next restart ages it
          // past the 60-minute sweep. A committed turn (orphan) keeps
          // `running` — POST replay must still answer 200 + running
          // (broker.test.js orphan-replay pin) and `read --task-id` must
          // still be able to re-read the live page. This never resends:
          // stalling is terminal and no runner runs. An unparseable
          // updatedAt keeps the R34 fail-closed behaviour (kept running).
          const stalled = transition(restored, "stalled", {
            finishedAt: new Date().toISOString(),
            reason: "recovered_running_no_executor",
          });
          turns.set(record.turnId, stalled);
          log("turn_recovered_no_executor", { turnId: record.turnId });
          await persistTurnSnapshot(stalled);
        }
      } else if (record.state === "queued") {
        // R45/item 9: a restored queued turn can never run — the turn
        // store keeps no prompt content
        // (restoreTurnFromStore sets prompt: ""), so there is nothing to
        // submit — and it never re-enters the scheduler, so drain() will
        // never pick it up. Leaving it queued reports it live forever and
        // blocks idle shutdown (hasNonTerminalTurn). Terminalise it as
        // failed (queued -> failed is a legal edge; queued -> stalled is
        // not). Exception: a queued record with submission evidence
        // (journal commit or sendCommittedAt — possible when the broker
        // crashed after send intent but before the running state was
        // persisted) is an orphan, not dead: report it running so POST
        // replay still answers 200 + running and the live page can still
        // be re-read, and so a retry with a new requestId cannot duplicate
        // the send. When the evidence is unknown the turn is left queued,
        // failing closed like the running case above.
        if (committedTurnIds === null) {
          // Evidence unknown: leave the turn queued (fail closed).
        } else if (submitted) {
          const orphan = transition(restored, "running", {
            ...(restored.startedAt == null ? { startedAt: new Date().toISOString() } : {}),
          });
          turns.set(record.turnId, orphan);
          log("turn_recovered_queued_orphan", { turnId: record.turnId });
          await persistTurnSnapshot(orphan);
        } else {
          const failed = transition(restored, "failed", {
            finishedAt: new Date().toISOString(),
            reason: "recovered_queued_no_executor",
          });
          turns.set(record.turnId, failed);
          log("turn_recovered_queued_failed", { turnId: record.turnId });
          await persistTurnSnapshot(failed);
        }
      }
    }

    const persistedResults = await resultStore.readResults(home).catch((error) => {
      log("result_load_failed", { code: String(error?.code ?? "RESULT_LOAD_FAILED") });
      return [];
    });
    for (const record of persistedResults) {
      if (!record?.turnId || !TURN_STATES.includes(record.state)) continue;
      turns.set(record.turnId, restoreTurnFromResult(record, startedAt));
    }

    const persistedRequests = await requestStore.readRequests(home).catch((error) => {
      log("request_load_failed", { code: String(error?.code ?? "REQUEST_LOAD_FAILED") });
      return [];
    });
    for (const reqRecord of persistedRequests) {
      if (reqRecord?.requestId && reqRecord?.requestHash && reqRecord?.turnId) {
        requests.set(reqRecord.requestId, reqRecord);
      }
    }

    // The injected runner owns CDP recovery. Do NOT inject a real recoverBrowser
    // here: that would override a runner's mocked recoverBrowser in tests and
    // could launch a real Chrome against a temp profile (file locks / EBUSY).
    // A restored global stop is a status-only startup: recovery may launch
    // or replace Chrome. Leave the browser untouched until the user acts.
    // The next authorized turn performs its own recovery after acknowledgement.
    if (!providerStop && typeof runner.recover === "function") {
      await runner.recover({ home });
    }
    server = http.createServer((req, res) => {
      // Pin authorized mutations from admission through handler completion,
      // including body/journal reads and cancellation persistence. Status
      // polling and unauthorized requests must not extend the idle interval.
      const mutation = !closing && req.method === "POST" && req.headers["x-wfa-token"] === token;
      if (mutation) { pendingMutations++; trackIdle(); }
      // /shutdown schedules close only after its own handler returns; do not
      // make the shutdown request wait for itself. All other authenticated
      // POST handlers are owned mutations until their async work settles.
      const shutdownRequest = mutation && URL.canParse(req.url, "http://127.0.0.1") &&
        new URL(req.url, "http://127.0.0.1").pathname === "/shutdown";
      const ownedMutation = mutation && !shutdownRequest;
      const task = handle(req, res).catch(error => {
        if (!res.headersSent) send(res, error?.code === "INVALID_ARGUMENT" ? 400 : 500,
          { code: String(error?.code ?? "BROKER_ERROR") });
        else res.destroy();
      }).finally(() => {
        if (ownedMutation) mutationHandlers.delete(task);
        if (mutation) { pendingMutations--; trackIdle(); }
      });
      if (ownedMutation) mutationHandlers.add(task);
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
    });
    const port = server.address().port;
    boundPort = port;
    await writeBrokerRecord(home, {
      schema: 1, instanceId, pid: process.pid, host: "127.0.0.1", port,
      token, startedAt, mode, chrome: runner.chrome ?? null,
    });
    void trackDetachedCallback(() => Promise.all([
      typeof resultStore.pruneResults === "function" ? resultStore.pruneResults(home).catch(() => {}) : Promise.resolve(),
      typeof requestStore.pruneRequests === "function" ? requestStore.pruneRequests(home).catch(() => {}) : Promise.resolve(),
      typeof turnStore.pruneTurns === "function" ? turnStore.pruneTurns(home).catch(() => {}) : Promise.resolve(),
    ])).catch(() => {});
    trackIdle();
    idleTimer = setInterval(() => {
      if (mode === "off" && !closing && !idleTriggered && idleSince !== null &&
          Date.now() - idleSince >= idleTimeoutMs && idleGraceElapsed()) {
        void (async () => {
          if (!hasWork() && !closing && idleGraceElapsed()) {
            idleTriggered = true;
            const idleCandidate = idleSince;
            // The idle hook is detached from the timer event. Track the hook
            // itself, then invoke close only after its promise has settled so
            // close() never waits on the callback that is waiting on close().
            void trackDetachedCallback(onIdle).then(async () => {
              // New work invalidates this callback's idle interval, even if
              // the work already finished by the time the hook returns.
              if (!closing && idleSince === idleCandidate && !hasWork() && idleGraceElapsed()) await close();
            }).catch(error => log("idle_error", { code: String(error?.code ?? "idle_error") }))
              .finally(() => { if (!closing) idleTriggered = false; });
          }
        })().catch(error => log("idle_error", { code: String(error?.code ?? "idle_error") }));
      }
    }, Math.min(idleTimeoutMs, 1000));
    idleTimer.unref();
    return { port, token, instanceId, close, closed, url: `http://127.0.0.1:${port}` };
  } catch (error) {
    closing = true;
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await waitForOwnedWork();
    await clearBrokerRecord(home, instanceId);
    await lock.release();
    resolveClosed();
    throw error;
  }
}
