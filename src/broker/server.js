import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import { acquireInstanceLock, clearBrokerRecord, writeBrokerRecord } from "./lifecycle.js";
import { createScheduler, DEFAULT_MAX_PER_PROVIDER, DEFAULT_MAX_TOTAL, markProviderFailClosed, release, schedule, snapshot } from "./queue.js";
import { createTurn, publicView, TERMINAL_STATES, transition, TURN_STATES } from "./turns.js";
// Round 61 (D17): the fail-closed reason set lives in the engine; the
// engine does not import the server, so this is not a cycle.
import { isFailClosedReason } from "../engines/cdp-engine.js";
import * as defaultJournal from "./journal.js";
import * as defaultResultStore from "./result-store.js";
import * as defaultRequestStore from "./request-store.js";
import * as defaultTurnStore from "./turn-store.js";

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
      // Round 71: tempChat is turn-affecting too — a retry of the same
      // requestId with tempChat true is a different request (409), not
      // a silent replay of the old turn. Only a true value joins the
      // fingerprint, so a default/missing tempChat hashes exactly as
      // before (stored request records keep replaying) — the same
      // shape-preserving rule as the files list below.
      ...(turn.tempChat === true ? [true] : []),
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
    promptPreview: record.promptPreview ?? "",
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
    tempChat: record.tempChat ?? null,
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
  let idleSince = Date.now();
  let idleTriggered = false;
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
    return state.runningTotal > 0 || state.queued.length > 0 || hasNonTerminalTurn();
  }

  function idleGraceElapsed() {
    return lastTerminalAt === null || Date.now() - lastTerminalAt >= idleGraceMs;
  }

  function trackIdle() {
    if (hasWork()) { idleSince = null; idleTriggered = false; }
    else idleSince ??= Date.now();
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

  // Round 61 (D17): fail a QUEUED turn without starting it. finish()
  // only acts on running turns, so the fail-closed path needs its own
  // transition (queued -> failed is a valid edge in turns.js) plus the
  // same snapshot/result persistence a finished turn gets. Returns false
  // when the turn is no longer queued.
  async function failQueuedTurn(turn, reason, evidence) {
    const current = turns.get(turn.id);
    if (!current || current.state !== "queued") return false;
    turns.set(turn.id, transition(current, "failed", {
      text: null,
      reason,
      evidence: evidence ?? null,
      finishedAt: new Date().toISOString(),
    }));
    lastTerminalAt = Date.now();
    await persistTurnSnapshot(turns.get(turn.id));
    await persistTurnResult(turns.get(turn.id));
    return true;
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

  function runTurn(turn) {
    const controller = new AbortController();
    const running = transition(turns.get(turn.id), "running", { startedAt: new Date().toISOString() });
    turns.set(turn.id, running);
    controllers.set(turn.id, controller);
    const task = (async () => {
      await Promise.resolve();
      // Round 61 (D17): the reason that fail-closes the provider, if
      // this turn ended with a provider-UI failure (mode toggle /
      // upload preparation). Set in the try/catch below, acted on in
      // the finally before drain() runs.
      let failClosedReason = null;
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
        });
        const current = turns.get(turn.id);
        if (current && current.state === "failed" && current.sendCommittedAt == null &&
            result?.sendCommittedAt != null) {
          turns.set(turn.id, { ...current, sendCommittedAt: result.sendCommittedAt });
        }
        // Round 61 (D17): a failed turn whose reason is a provider-UI
        // failure fail-closes the provider — the next turn would hammer
        // the same broken UI. The flag is set in the finally below.
        if (next === "failed" && isFailClosedReason(result?.reason)) {
          failClosedReason = String(result.reason).toLowerCase();
        }
      } catch (error) {
        finish(turn.id, "failed", { reason: String(error?.code ?? "runner_error") });
        log("runner_failed", { turnId: turn.id, code: String(error?.code ?? "runner_error") });
        if (isFailClosedReason(error?.code)) {
          failClosedReason = String(error.code).toLowerCase();
        }
      } finally {
        // Round 61 (D17): fail closed BEFORE releasing this turn's slot
        // and draining. Marking first makes schedule() refuse any later
        // turn for this provider while the flag stands; the queued
        // same-provider turns are failed here, in FIFO order, instead
        // of starting against the broken provider UI. Other providers
        // are unaffected. The flag is per broker process; restarting
        // the broker clears it.
        if (failClosedReason) {
          markProviderFailClosed(scheduler, running.provider, {
            triggerTurnId: turn.id,
            triggerReason: failClosedReason,
          });
          log("provider_fail_closed", { turnId: turn.id, provider: running.provider, reason: failClosedReason });
          for (const { id: queuedId } of snapshot(scheduler).queued) {
            const queuedTurn = turns.get(queuedId);
            if (!queuedTurn || queuedTurn.state !== "queued") continue;
            if (String(queuedTurn.provider).toLowerCase() !== String(running.provider).toLowerCase()) continue;
            release(scheduler, queuedTurn);
            await failQueuedTurn(queuedTurn, "provider_fail_closed", {
              failClosedBy: turn.id,
              failClosedReason,
            });
          }
        }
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
    if (closing) return;
    // Retain FIFO order for contenders; skip blocked entries to use other providers.
    for (const { id } of snapshot(scheduler).queued) {
      const turn = turns.get(id);
      if (!turn || turn.state !== "queued") {
        if (turn) release(scheduler, turn);
        continue;
      }
      const decision = schedule(scheduler, turn);
      if (decision.accepted) {
        runTurn(turn);
        continue;
      }
      // Round 61 (D17): the provider fail-closed while this turn was
      // queued — fail it now instead of leaving it queued forever
      // (schedule() will never accept it while the flag stands).
      if (decision.reason === "provider_fail_closed") {
        release(scheduler, turn);
        const entry = scheduler.failClosed?.get(String(turn.provider).toLowerCase());
        failQueuedTurn(turn, "provider_fail_closed", {
          failClosedBy: entry?.triggerTurnId ?? null,
          failClosedReason: entry?.triggerReason ?? null,
        }).catch(() => {});
      }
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
        providers: { chatgpt: state.runningByProvider.chatgpt ?? 0, gemini: state.runningByProvider.gemini ?? 0 },
        turns: [...turns.values()].map(publicView), scheduler: state,
        orphanedTurns,
      });
      return;
    }
    if (req.method === "POST" && pathname === "/turns") {
      const body = await parseBody(req);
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
        // Round 71 (neon): tempChat is forwarded like geminiMode —
        // createTurn validates it (invalid values -> INVALID_ARGUMENT
        // -> 400), never defaults it.
        ...(body.tempChat !== undefined ? { tempChat: body.tempChat } : {}),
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
      turns.set(turn.id, turn);
      await persistTurnSnapshot(turn);
      const decision = schedule(scheduler, turn);
      if (decision.accepted) {
        runTurn(turn);
      } else if (decision.reason === "provider_fail_closed") {
        // Round 61 (D17): the provider fail-closed — answer 202 with
        // the failed state instead of leaving the turn queued until
        // some later drain. schedule() already queued it, so release
        // and fail it here; the 202 below reports the failed state.
        release(scheduler, turn);
        const entry = scheduler.failClosed?.get(String(turn.provider).toLowerCase());
        await failQueuedTurn(turn, "provider_fail_closed", {
          failClosedBy: entry?.triggerTurnId ?? null,
          failClosedReason: entry?.triggerReason ?? null,
        });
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
        // store keeps only promptPreview, not the prompt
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
      if (mode === "off" && !closing && !idleTriggered && idleSince !== null &&
          Date.now() - idleSince >= idleTimeoutMs && idleGraceElapsed()) {
        void (async () => {
          if (!hasWork() && !closing && idleGraceElapsed()) {
            idleTriggered = true;
            try {
              await onIdle();
              if (!hasWork() && idleGraceElapsed()) await close();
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
