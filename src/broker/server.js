import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import { acquireInstanceLock, clearBrokerRecord, writeBrokerRecord } from "./lifecycle.js";
import { createScheduler, DEFAULT_MAX_PER_PROVIDER, DEFAULT_MAX_TOTAL, release, schedule, snapshot } from "./queue.js";
import { createTurn, publicView, TERMINAL_STATES, transition, TURN_STATES } from "./turns.js";
import * as defaultJournal from "./journal.js";
import * as defaultResultStore from "./result-store.js";
import * as defaultRequestStore from "./request-store.js";
import * as defaultTurnStore from "./turn-store.js";
import { clearRiskHalt, isRiskControlReason, readRiskHaltOrFailClosed, writeRiskHalt } from "../browser/risk-halt.js";
import { clearGeminiQuarantine, readGeminiQuarantineOrFailClosed, writeGeminiQuarantine } from "./gemini-quarantine-store.js";

function coded(code, message = code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function computeRequestHash(turn, promptSha256) {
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
      ...(turn.geminiMode != null ? [turn.geminiMode] : []),
      ...(Array.isArray(turn.files) && turn.files.length > 0 ? [turn.files] : []),
      ...(turn.downloadDir != null ? [{ downloadDir: turn.downloadDir }] : []),
      ...(turn.chromePath != null ? [{ chromePath: turn.chromePath }] : []),
      ...(turn.tempChat ? [{ tempChat: true }] : []),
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
    promptPreview: record.promptPreview ?? "",
    downloads: record.downloads ?? null,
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
    prompt: "",
    promptPreview: record.promptPreview ?? "",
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

export async function startBroker({ home, mode = "off", runner, idleTimeoutMs = 60000,
  maxPerProvider = DEFAULT_MAX_PER_PROVIDER, maxTotal = DEFAULT_MAX_TOTAL,
  onIdle = async () => {}, log = () => {}, deps = {} } = {}) {
  if (!["off", "tray"].includes(mode) || !runner || typeof runner.run !== "function" ||
      !Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 1 ||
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
  if (typeof turnStore.reconcileStaleActiveTurns === "function") {
    const orphans = typeof journal.listOrphans === "function"
      ? await journal.listOrphans(home).catch(() => [])
      : [];
    const excludeTurnIds = new Set(orphans.map((o) => o?.turnId).filter(Boolean));
    await turnStore.reconcileStaleActiveTurns(home, { excludeTurnIds }).catch(() => {});
  }
  const instanceId = lock.instanceId;
  const token = randomUUID();
  const startedAt = new Date().toISOString();
  const turns = new Map();
  const requests = new Map();
  const controllers = new Map();
  const active = new Map();
  const writeRiskHaltFn = deps.writeRiskHalt || writeRiskHalt;
  const clearRiskHaltFn = deps.clearRiskHalt || clearRiskHalt;
  const writeGeminiQuarantineFn = deps.writeGeminiQuarantine || writeGeminiQuarantine;
  const clearGeminiQuarantineFn = deps.clearGeminiQuarantine || clearGeminiQuarantine;
  const pendingPersists = new Set();

  function trackPersist(promise) {
    const tracked = Promise.resolve(promise);
    pendingPersists.add(tracked);
    tracked.finally(() => { pendingPersists.delete(tracked); });
    return tracked;
  }

  // D17 (from gpt): safety-critical latch writes/clears retain broker ownership
  // across graceful shutdown until settled (never cut short by the 5s turn drain).
  const pendingSafetyWrites = new Set();
  function trackSafetyWrite(promise) {
    const tracked = Promise.resolve(promise);
    const guard = tracked.catch(() => {});
    pendingSafetyWrites.add(guard);
    guard.finally(() => { pendingSafetyWrites.delete(guard); });
    return tracked;
  }
  let server;
  let idleTimer;
  let closePromise;
  let closing = false;
  let riskHalt = await readRiskHaltOrFailClosed(home);
  let riskHaltGeneration = riskHalt ? 1 : 0;
  let activeHaltPersistPromise = null;
  let geminiQuarantine = await readGeminiQuarantineOrFailClosed(home);
  let geminiQuarantineGeneration = geminiQuarantine ? 1 : 0;
  let safetyMutationChain = Promise.resolve();

  // Serializes all safety-critical disk mutations (global risk-halt + Gemini quarantine
  // writes and clears) so overlapping trips/clears can never race or clobber newer latches.
  function runSafetyMutation(fn) {
    const next = safetyMutationChain.then(fn, fn);
    safetyMutationChain = next.then(() => {}, () => {});
    return trackSafetyWrite(next);
  }

  function sendAdmissionBlock(res, provider, deleteTurnId = null) {
    if (closing) {
      if (deleteTurnId) turns.delete(deleteTurnId);
      send(res, 503, { code: "BROKER_UNREACHABLE" });
      return true;
    }
    if (riskHalt) {
      if (deleteTurnId) turns.delete(deleteTurnId);
      send(res, 423, {
        code: "RISK_CONTROL_HALTED",
        error: "RISK_CONTROL_HALTED",
        riskControlDetected: true,
        stopImmediately: true,
        riskHalt,
        hint: "Risk control or service restriction was detected. Stop all wfa operations, report to the user, and run `wfa cdp reset-risk-halt` only after the user explicitly confirms recovery.",
      });
      return true;
    }
    if (provider && String(provider).toLowerCase() === "gemini" && geminiQuarantine) {
      if (deleteTurnId) turns.delete(deleteTurnId);
      send(res, 423, {
        code: "GEMINI_QUARANTINED",
        error: "GEMINI_QUARANTINED",
        riskControlDetected: true,
        stopImmediately: true,
        geminiQuarantine,
        hint: "Gemini is independently quarantined after an account/service restriction (survives global risk-halt release). Run `wfa cdp reset-gemini-quarantine` only after you confirm Gemini has recovered.",
      });
      return true;
    }
    return false;
  }
  let idleSince = Date.now();
  let idleTriggered = false;
  let boundPort = null;
  let resolveClosed;
  const closed = new Promise((resolve) => { resolveClosed = resolve; });

  function hasWork() {
    if (active.size > 0) return true;
    const state = snapshot(scheduler);
    if (state.runningTotal > 0 || state.queued.length > 0) return true;
    for (const turn of turns.values()) {
      if (turn && !TERMINAL_STATES.includes(turn.state) &&
          turn.state !== "needs_human" && turn.state !== "takeover") {
        return true;
      }
    }
    return false;
  }

  function trackIdle() {
    if (hasWork()) { idleSince = null; idleTriggered = false; }
    else idleSince ??= Date.now();
  }

  function persistTurnSnapshot(turn) {
    if (!turn || typeof turnStore.recordTurn !== "function") return Promise.resolve();
    return trackPersist((async () => {
      try {
        await turnStore.recordTurn(home, turn);
      } catch (error) {
        log("turn_persist_failed", {
          turnId: turn.id,
          code: String(error?.code ?? "TURN_WRITE_FAILED"),
        });
      }
    })());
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
    turns.set(id, transition(current, state, {
      cooldownWaitMs: null,
      cooldownWaitAt: null,
      ...patch,
      ...((TERMINAL_STATES.includes(state)) ? { finishedAt: new Date().toISOString() } : {}),
    }));
  }

  function persistTurnResult(turn) {
    if (!turn || (!TERMINAL_STATES.includes(turn.state) &&
        turn.state !== "needs_human" && turn.state !== "takeover")) {
      return Promise.resolve();
    }
    return trackPersist((async () => {
      try {
        await resultStore.recordResult(home, turn);
      } catch (error) {
        log("result_persist_failed", { turnId: turn.id, code: String(error?.code ?? "RESULT_WRITE_FAILED") });
        return;
      }
      await journal.clearCommit(home, turn.id).catch((error) => {
        log("journal_clear_failed", { turnId: turn.id, code: String(error?.code ?? "JOURNAL_CLEAR_FAILED") });
      });
    })());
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
        finish(turn.id, next, {
          text: result?.text ?? null,
          reason: next === "failed" && status !== "failed" ? "unknown_runner_status" : (result?.reason ?? null),
          evidence: result?.evidence ?? null,
          ...(result?.conversationUrl != null
            ? { conversationUrl: result.conversationUrl }
            : (turns.get(turn.id)?.conversationUrl != null ? { conversationUrl: turns.get(turn.id).conversationUrl } : {})),
          ...(result?.targetId != null
            ? { targetId: result.targetId }
            : (turns.get(turn.id)?.targetId != null ? { targetId: turns.get(turn.id).targetId } : {})),
          ...(result?.sendCommittedAt != null ? { sendCommittedAt: result.sendCommittedAt } : {}),
          ...(result?.downloads != null ? { downloads: result.downloads } : {}),
          ...(typeof result?.createdByWfa === "boolean" ? { createdByWfa: result.createdByWfa } : {}),
          ...(result?.createdCleanup != null ? { createdCleanup: result.createdCleanup } : {}),
        });
        const current = turns.get(turn.id);
        if (current && current.state === "failed" && current.sendCommittedAt == null &&
            result?.sendCommittedAt != null) {
          turns.set(turn.id, { ...current, sendCommittedAt: result.sendCommittedAt });
        }
        const settledTurn = turns.get(turn.id);
        if (settledTurn && (isRiskControlReason(settledTurn.reason) || Boolean(settledTurn.evidence?.riskControlDetected))) {
          const tripRes = await tripRiskHalt(settledTurn);
          if (tripRes && !tripRes.persisted) {
            log("risk_control_halt_turn_persist_failed", {
              turnId: settledTurn.id,
              reason: settledTurn.reason,
              error: tripRes.error?.code || tripRes.error?.message || "write_failed",
            });
          }
        }
      } catch (error) {
        finish(turn.id, "failed", { reason: String(error?.code ?? "runner_error") });
        log("runner_failed", { turnId: turn.id, code: String(error?.code ?? "runner_error") });
      } finally {
        // Release the scheduler slot as soon as the runner settles, before the
        // async result persistence, so /status never reports a stale runningTotal.
        release(scheduler, turn);
        controllers.delete(turn.id);
        active.delete(turn.id);
        await trackPersist((async () => {
          await persistTurnSnapshot(turns.get(turn.id));
          await persistTurnResult(turns.get(turn.id));
        })());
        if (!closing) drain();
        trackIdle();
      }
    })();
    active.set(turn.id, task);
  }

  async function tripRiskHalt(sourceTurn) {
    // Synchronously latch in-memory pending stop and bump generation BEFORE any await
    // so concurrent /turns, /risk-halt/clear, and drain() cannot slip through while disk I/O runs.
    let persisted = true;
    let persistError = null;
    let geminiQuarantinePersisted = null;
    let geminiQuarantineError = null;
    const needsNewLatch = !riskHalt || riskHalt.persistenceError === true || Boolean(sourceTurn?._forceNewEvent);
    let pendingPayload = null;
    let gen = riskHaltGeneration;
    let eventId = riskHalt?.eventId || null;

    if (needsNewLatch) {
      riskHaltGeneration += 1;
      gen = riskHaltGeneration;
      eventId = randomUUID();
      pendingPayload = {
        schema: 1,
        active: true,
        pending: true,
        eventId,
        generation: gen,
        trippedAt: new Date().toISOString(),
        provider: sourceTurn?.provider || null,
        reason: sourceTurn?.reason || "risk_control_detected",
        turnId: sourceTurn?.id || null,
        url: sourceTurn?.evidence?.url || sourceTurn?.conversationUrl || null,
        title: sourceTurn?.evidence?.title || null,
        message: sourceTurn?.evidence?.userAlert || sourceTurn?.evidence?.message || null,
      };
      riskHalt = pendingPayload;
    }

    const srcProv = String(sourceTurn?.provider || riskHalt?.provider || "").toLowerCase();
    const srcReason = String(sourceTurn?.reason || riskHalt?.reason || "").toLowerCase();
    const needsGeminiQuarantine = srcProv === "gemini" && ["account_restricted", "service_usage_limit", "provider_limits_page", "human_verification_required"].includes(srcReason);
    let qGen = geminiQuarantineGeneration;
    let qPayload = null;
    if (needsGeminiQuarantine) {
      geminiQuarantineGeneration += 1;
      qGen = geminiQuarantineGeneration;
      const qEventId = randomUUID();
      qPayload = {
        eventId: qEventId,
        triggerTurnId: sourceTurn?.id || riskHalt?.turnId || "unknown",
        reason: srcReason,
        url: sourceTurn?.evidence?.url || sourceTurn?.conversationUrl || riskHalt?.url || null,
        title: sourceTurn?.evidence?.title || riskHalt?.title || null,
        message: sourceTurn?.evidence?.userAlert || sourceTurn?.evidence?.message || riskHalt?.message || null,
      };
      geminiQuarantine = {
        schema: 1,
        active: true,
        pending: true,
        generation: qGen,
        trippedAt: new Date().toISOString(),
        ...qPayload,
      };
    }

    // Immediately abort OTHER active running turns before awaiting disk I/O
    // (queued turns cannot start while riskHalt is latched because drain() checks riskHalt).
    for (const [activeId, controller] of controllers) {
      if (sourceTurn?.id && activeId === sourceTurn.id) continue;
      controller.abort();
      if (typeof runner.cancel === "function") {
        void trackPersist(Promise.resolve().then(() => runner.cancel(activeId)).catch(() => {}));
      }
    }

    if (needsNewLatch && pendingPayload) {
      const persistOp = runSafetyMutation(async () => {
        try {
          const written = await writeRiskHaltFn(home, {
            eventId,
            provider: pendingPayload.provider,
            reason: pendingPayload.reason,
            turnId: pendingPayload.turnId,
            url: pendingPayload.url,
            title: pendingPayload.title,
            message: pendingPayload.message,
          });
          if (riskHaltGeneration === gen) {
            riskHalt = { ...written, eventId: written?.eventId || eventId, generation: gen, pending: false, persistenceError: false };
          }
          return { persisted: true, error: null };
        } catch (err) {
          if (riskHaltGeneration === gen) {
            riskHalt = {
              ...pendingPayload,
              pending: false,
              persistenceError: true,
              persistenceErrorCode: err?.code || err?.message || "RISK_HALT_WRITE_FAILED",
            };
          }
          log("risk_control_halt_persist_failed", { eventId, error: err?.code || err?.message || "write_failed" });
          return { persisted: false, error: err };
        }
      });
      activeHaltPersistPromise = persistOp;
      try {
        const outcome = await persistOp;
        persisted = outcome.persisted;
        persistError = outcome.error;
      } finally {
        if (activeHaltPersistPromise === persistOp) activeHaltPersistPromise = null;
      }
    } else if (activeHaltPersistPromise) {
      // Share the exact outcome of the in-flight persist so concurrent trips never
      // report 200/persisted=true when the underlying write fails.
      const outcome = await activeHaltPersistPromise;
      persisted = outcome.persisted;
      persistError = outcome.error;
    }

    if (needsGeminiQuarantine && qPayload) {
      const qOutcome = await runSafetyMutation(async () => {
        try {
          const written = await writeGeminiQuarantineFn(home, qPayload);
          if (geminiQuarantineGeneration === qGen) {
            geminiQuarantine = { ...written, generation: qGen, pending: false, persistenceError: false };
          }
          log("gemini_quarantine_tripped", { reason: srcReason, turnId: sourceTurn?.id || null });
          return { persisted: true, error: null };
        } catch (err) {
          if (geminiQuarantineGeneration === qGen) {
            geminiQuarantine = {
              schema: 1,
              active: true,
              pending: false,
              generation: qGen,
              trippedAt: new Date().toISOString(),
              ...qPayload,
              persistenceError: true,
              persistenceErrorCode: err?.code || err?.message || "GEMINI_QUARANTINE_WRITE_FAILED",
            };
          }
          log("gemini_quarantine_persist_failed", {
            reason: srcReason,
            turnId: sourceTurn?.id || null,
            error: err?.code || err?.message || "write_failed",
          });
          return { persisted: false, error: err };
        }
      });
      geminiQuarantinePersisted = qOutcome.persisted;
      geminiQuarantineError = qOutcome.error;
    }
    log("risk_control_halt_tripped", { provider: riskHalt.provider, reason: riskHalt.reason, turnId: riskHalt.turnId, persisted });

    // Transition queued turns after safety-state persistence settles so callers observing
    // queued->failed see the persisted risk-control-halt.json on disk.
    for (const { id } of snapshot(scheduler).queued) {
      const queuedTurn = turns.get(id);
      if (queuedTurn && queuedTurn.state === "queued") {
        const halted = transition(queuedTurn, "failed", {
          reason: "risk_control_halted",
          evidence: {
            riskControlDetected: true,
            stopImmediately: true,
            trippedBy: riskHalt,
          },
          finishedAt: new Date().toISOString(),
        });
        turns.set(id, halted);
        release(scheduler, queuedTurn);
        void trackPersist((async () => {
          await persistTurnSnapshot(halted);
          await persistTurnResult(halted);
        })());
      }
    }
    return {
      persisted,
      error: persistError,
      riskHalt,
      geminiQuarantinePersisted,
      geminiQuarantineError,
      geminiQuarantine,
    };
  }

  function drain() {
    if (closing || riskHalt) return;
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
      if (!riskHalt) {
        riskHalt = await readRiskHaltOrFailClosed(home);
      }
      if (!geminiQuarantine) {
        geminiQuarantine = await readGeminiQuarantineOrFailClosed(home);
      }
      const state = snapshot(scheduler);
      const orphanedTurns = await journal.listOrphans(home).catch(() => []);
      send(res, 200, {
        instanceId, pid: process.pid, port: boundPort, url: boundPort ? `http://127.0.0.1:${boundPort}` : null,
        startedAt, mode, chrome: runner.chrome ?? null,
        providers: { chatgpt: state.runningByProvider.chatgpt ?? 0, gemini: state.runningByProvider.gemini ?? 0 },
        turns: [...turns.values()].map(publicView), scheduler: state,
        orphanedTurns,
        ...(riskHalt ? { riskControlDetected: true, stopImmediately: true, riskHalt } : {}),
        ...(geminiQuarantine ? { geminiQuarantine } : {}),
      });
      return;
    }
    if (req.method === "POST" && pathname === "/risk-halt/clear") {
      const expectedGen = riskHaltGeneration;
      const wasPending = Boolean(riskHalt?.pending);
      const body = await parseBody(req).catch(() => ({}));
      const expectedEventId = typeof body?.expectedEventId === "string" && body.expectedEventId.trim()
        ? body.expectedEventId.trim()
        : null;
      const outcome = await runSafetyMutation(async () => {
        if (
          wasPending ||
          riskHalt?.pending ||
          riskHaltGeneration !== expectedGen ||
          (expectedEventId && riskHalt?.eventId && riskHalt.eventId !== expectedEventId)
        ) {
          log("risk_control_halt_clear_stale", { expectedGen, currentGen: riskHaltGeneration, wasPending, expectedEventId, currentEventId: riskHalt?.eventId || null });
          return {
            status: 409,
            body: {
              cleared: false,
              code: "STALE_RISK_HALT_CLEAR",
              error: "A newer or pending risk-control halt is active; halt was not cleared.",
              riskHalt,
            },
          };
        }
        if (geminiQuarantine?.persistenceError === true) {
          log("risk_control_halt_clear_blocked_by_unpersisted_quarantine", { reason: geminiQuarantine.reason || null });
          return {
            status: 409,
            body: {
              cleared: false,
              code: "GEMINI_QUARANTINE_NOT_PERSISTED",
              error: "Cannot clear global risk-control halt while Gemini quarantine failed to persist to disk.",
              riskHalt,
              geminiQuarantine,
            },
          };
        }
        try {
          await clearRiskHaltFn(home);
        } catch (err) {
          log("risk_control_halt_clear_failed", { error: err?.code || err?.message || "clear_failed" });
          return {
            status: 500,
            body: {
              cleared: false,
              code: err?.code || "RISK_HALT_CLEAR_FAILED",
              error: err?.message || "Failed to clear risk-control halt file.",
              riskHalt,
            },
          };
        }
        // If a newer trip arrived while clearRiskHaltFn was running, its write is queued
        // immediately after this mutation in runSafetyMutation; keep memory halted and return 409.
        if (riskHaltGeneration !== expectedGen) {
          log("risk_control_halt_clear_stale", { expectedGen, currentGen: riskHaltGeneration });
          return {
            status: 409,
            body: {
              cleared: false,
              code: "STALE_RISK_HALT_CLEAR",
              error: "A newer risk-control halt arrived while clearing the previous halt.",
              riskHalt,
            },
          };
        }
        riskHalt = null;
        log("risk_control_halt_cleared", { geminiQuarantineStillActive: Boolean(geminiQuarantine) });
        return {
          status: 200,
          body: { cleared: true, geminiQuarantineActive: Boolean(geminiQuarantine) },
        };
      });
      send(res, outcome.status, outcome.body);
      return;
    }
    if (req.method === "POST" && pathname === "/gemini-quarantine/clear") {
      const expectedGen = geminiQuarantineGeneration;
      const wasPending = Boolean(geminiQuarantine?.pending);
      const body = await parseBody(req).catch(() => ({}));
      const expectedEventId = typeof body?.expectedEventId === "string" && body.expectedEventId.trim()
        ? body.expectedEventId.trim()
        : null;
      const outcome = await runSafetyMutation(async () => {
        if (
          wasPending ||
          geminiQuarantine?.pending ||
          geminiQuarantineGeneration !== expectedGen ||
          (expectedEventId && geminiQuarantine?.eventId && geminiQuarantine.eventId !== expectedEventId)
        ) {
          log("gemini_quarantine_clear_stale", { expectedGen, currentGen: geminiQuarantineGeneration, wasPending, expectedEventId, currentEventId: geminiQuarantine?.eventId || null });
          return {
            status: 409,
            body: {
              cleared: false,
              code: "STALE_GEMINI_QUARANTINE_CLEAR",
              error: "A newer or pending Gemini quarantine is active; quarantine was not cleared.",
              geminiQuarantine,
            },
          };
        }
        try {
          await clearGeminiQuarantineFn(home);
        } catch (err) {
          log("gemini_quarantine_clear_failed", { error: err?.code || err?.message || "clear_failed" });
          return {
            status: 500,
            body: {
              cleared: false,
              code: err?.code || "GEMINI_QUARANTINE_CLEAR_FAILED",
              error: err?.message || "Failed to clear Gemini quarantine file.",
              geminiQuarantine,
            },
          };
        }
        if (geminiQuarantineGeneration !== expectedGen) {
          log("gemini_quarantine_clear_stale", { expectedGen, currentGen: geminiQuarantineGeneration });
          return {
            status: 409,
            body: {
              cleared: false,
              code: "STALE_GEMINI_QUARANTINE_CLEAR",
              error: "A newer Gemini quarantine arrived while clearing the previous quarantine.",
              geminiQuarantine,
            },
          };
        }
        geminiQuarantine = null;
        log("gemini_quarantine_cleared", {});
        return { status: 200, body: { cleared: true } };
      });
      send(res, outcome.status, outcome.body);
      return;
    }
    if (req.method === "POST" && pathname === "/risk-halt/trip") {
      const body = await parseBody(req).catch(() => ({}));
      const tripRes = await tripRiskHalt({
        provider: body?.provider || null,
        reason: body?.reason || "risk_control_detected",
        id: body?.turnId || null,
        conversationUrl: body?.url || null,
        evidence: { url: body?.url || null, title: body?.title || null, message: body?.message || null },
        _forceNewEvent: Boolean(body?.forceNewEvent),
      });
      if (!tripRes.persisted) {
        send(res, 507, {
          tripped: false,
          code: "RISK_HALT_PERSISTENCE_FAILED",
          error: tripRes.error?.message || "Failed to persist risk-control halt; broker remains fail-closed.",
          riskHalt: tripRes.riskHalt,
        });
        return;
      }
      send(res, 200, {
        tripped: true,
        riskHalt: tripRes.riskHalt,
        ...(tripRes.geminiQuarantinePersisted !== null ? {
          geminiQuarantinePersisted: tripRes.geminiQuarantinePersisted,
          geminiQuarantine: tripRes.geminiQuarantine,
        } : {}),
      });
      return;
    }
    if (req.method === "POST" && pathname === "/turns") {
      if (!riskHalt) {
        riskHalt = await readRiskHaltOrFailClosed(home);
      }
      if (sendAdmissionBlock(res, null)) return;
      const body = await parseBody(req);
      if (String(body?.provider || "").toLowerCase() === "gemini" && !geminiQuarantine) {
        geminiQuarantine = await readGeminiQuarantineOrFailClosed(home);
      }
      if (sendAdmissionBlock(res, body?.provider)) return;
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
        ...(body.geminiMode !== undefined ? { geminiMode: body.geminiMode } : {}),
        ...(body.files !== undefined ? { files: body.files } : {}),
        ...(body.downloadDir !== undefined ? { downloadDir: body.downloadDir } : {}),
        ...(body.cleanupCreated !== undefined ? { cleanupCreated: Boolean(body.cleanupCreated) } : {}),
        ...(body.tempChat !== undefined ? { tempChat: Boolean(body.tempChat) } : {}),
        ...(body.expectedModel !== undefined ? { expectedModel: body.expectedModel } : {}),
        ...(body.strictModel !== undefined ? { strictModel: Boolean(body.strictModel) } : {}),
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
      }).catch(() => null);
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
      if (sendAdmissionBlock(res, turn.provider)) return;
      turns.set(turn.id, turn);
      await persistTurnSnapshot(turn);
      // Final synchronous admission gate: ZERO awaits between this check and schedule()/runTurn().
      if (sendAdmissionBlock(res, turn.provider, turn.id)) return;
      const decision = schedule(scheduler, turn);
      if (decision.accepted) runTurn(turn);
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
        await persistTurnSnapshot(cancelled);
        if (turn.state === "running") {
          controllers.get(id)?.abort();
          if (typeof runner.cancel === "function") {
            Promise.resolve().then(() => runner.cancel(id)).catch(() => {});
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
              Promise.resolve().then(() => runner.cancel(id)).catch(() => {});
            }
          }
        }
        // Wait for any in-flight turn/result/journal persistence started during active shutdown.
        while (pendingPersists.size && Date.now() < deadline) {
          await boundedWait(Promise.allSettled([...pendingPersists]), Math.max(1, deadline - Date.now()));
        }
        // D17: retain broker.lock & broker.json until all safety-critical latch writes/clears settle (bounded at 15s).
        const safetyDeadline = Date.now() + 15000;
        while (pendingSafetyWrites.size && Date.now() < safetyDeadline) {
          await boundedWait(Promise.allSettled([...pendingSafetyWrites]), Math.max(1, safetyDeadline - Date.now()));
        }
        if (pendingSafetyWrites.size > 0) {
          log("broker_shutdown_safety_write_timeout", { remaining: pendingSafetyWrites.size });
        }
      } finally {
        try {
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
    const persistedTurns = typeof turnStore.readTurns === "function"
      ? await turnStore.readTurns(home).catch((error) => {
          log("turn_load_failed", { code: String(error?.code ?? "TURN_LOAD_FAILED") });
          return [];
        })
      : [];

    for (const record of persistedTurns) {
      if (!record?.turnId || !TURN_STATES.includes(record.state)) continue;
      turns.set(record.turnId, restoreTurnFromStore(record, startedAt));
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
    if (typeof runner.recover === "function") {
      await runner.recover({ home });
    }
    server = http.createServer((req, res) => {
      void handle(req, res).catch(error => {
        if (!res.headersSent) send(res, error?.code === "INVALID_ARGUMENT" ? 400 : 500,
          { code: String(error?.code ?? "BROKER_ERROR") });
        else res.destroy();
      });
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
    void Promise.all([
      typeof resultStore.pruneResults === "function" ? resultStore.pruneResults(home).catch(() => {}) : Promise.resolve(),
      typeof requestStore.pruneRequests === "function" ? requestStore.pruneRequests(home).catch(() => {}) : Promise.resolve(),
      typeof turnStore.pruneTurns === "function" ? turnStore.pruneTurns(home).catch(() => {}) : Promise.resolve(),
    ]);
    idleTimer = setInterval(() => {
      if (hasWork()) {
        idleSince = null;
        idleTriggered = false;
        return;
      }
      if (mode === "off" && !closing && !idleTriggered && idleSince !== null &&
          Date.now() - idleSince >= idleTimeoutMs) {
        void (async () => {
          if (!hasWork() && !closing) {
            idleTriggered = true;
            try {
              await onIdle();
              if (!hasWork()) await close();
            } finally {
              if (!closing) idleTriggered = false;
            }
          }
        })().catch(error => log("idle_error", { code: String(error?.code ?? "idle_error") }));
      }
    }, Math.min(idleTimeoutMs, 1000));
    idleTimer.unref();
    return { port, token, instanceId, close, closed, url: `http://127.0.0.1:${port}` };
  } catch (error) {
    closing = true;
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await clearBrokerRecord(home, instanceId);
    await lock.release();
    resolveClosed();
    throw error;
  }
}
