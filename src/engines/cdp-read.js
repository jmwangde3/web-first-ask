import { getHomeDir } from "../paths.js";
import { WfaError } from "../errors.js";
import { recoverBrowser as defaultRecoverBrowser } from "../browser/recovery.js";
import { connectCdp as defaultConnectCdp } from "../browser/cdp.js";
import * as defaultDriver from "../browser/driver.js";
import * as chatgptAdapter from "../browser/adapters/chatgpt.js";
import * as geminiAdapter from "../browser/adapters/gemini.js";
import * as claudeAdapter from "../browser/adapters/claude.js";
import * as defaultResultStore from "../broker/result-store.js";
import * as defaultTurnStore from "../broker/turn-store.js";
import * as defaultJournal from "../broker/journal.js";
import { readGeminiQuarantine } from "../broker/gemini-quarantine-store.js";
import { directPageRestriction, reportDirectProviderRestriction } from "../broker/direct-provider-stop.js";
import { readProviderStop } from "../broker/provider-stop-store.js";
import {
  diagnoseBrokerUnreachable,
  discoverBroker as defaultDiscoverBroker,
  getTurn as defaultGetTurn,
  getStatus as getBrokerStatus,
} from "../broker/client.js";
import { readBrokerRecord } from "../broker/lifecycle.js";
import { sleep as defaultSleep } from "../util.js";
import { requireLiveTarget } from "../task-protocol.js";

// F5 (coordinator wiring): Claude registered here too — the read path
// rejected claude before this even though the CLI accepted it. Selectors
// remain UNVERIFIED against the live Claude DOM (adapters/claude.js).
const ADAPTERS = Object.freeze({ chatgpt: chatgptAdapter, gemini: geminiAdapter, claude: claudeAdapter });
const POLL_INTERVAL_MS = 500;
const STALL_AFTER_MS = 30000;
// D2: after (re)attaching to a tab the message list may not have rendered
// yet. Poll until answer text appears, or this bound, before deciding the
// read is empty. Driven by the injectable clock/timer (deps.now /
// deps.sleep), never a fixed sleep. Applies to both branches: a tab opened
// by this read (openTab) and a tab already in the target list (attachTab) —
// a restored-session shell tab is indistinguishable from a loaded one at
// attach time (REPORT-7b9e1ceb path A), so both must settle. The settle
// completes only on non-empty answerText, not on message nodes or the
// action bar: ChatGPT renders user turns, then the answer shell / action
// bar, then the body text (REPORT-7b9e1ceb path B).
const REOPEN_SETTLE_TIMEOUT_MS = 10000;

function isPidRunning(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}
// D4: a completed candidate must prove its text stable across two consecutive
// samples. The action bar can appear a beat before the final text lands, so a
// single sample can return only the first line(s) of a long answer as
// "completed". Bound the extra wait; a candidate still changing at the bound
// is returned as streaming with partial:true instead of completed.
const COMPLETION_SETTLE_MS = 2000;

function coded(code, message = code, cause) {
  const error = new WfaError(code, message, cause ? { cause } : undefined);
  return error;
}

function providerFromUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw coded("INVALID_ARGUMENT", `Invalid conversation URL: ${value}`);
  }
  if (parsed.protocol !== "https:") {
    throw coded("INVALID_ARGUMENT", "Conversation URL must use HTTPS");
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "chatgpt.com" || host === "www.chatgpt.com") return "chatgpt";
  if (host === "gemini.google.com") return "gemini";
  // F5 (coordinator wiring): claude.ai maps to the new Claude adapter.
  if (host === "claude.ai") return "claude";
  throw coded("INVALID_ARGUMENT", `Unsupported conversation URL host: ${host}`);
}

function normalizeConversationUrl(value, provider) {
  if (typeof value !== "string" || !value.trim()) return null;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  let actualProvider;
  try {
    actualProvider = providerFromUrl(value);
  } catch {
    return null;
  }
  if (provider && actualProvider !== provider) return null;
  const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
  return `${parsed.hostname.toLowerCase()}${pathname}${parsed.hash}`;
}

function directResult(record) {
  return {
    status: "completed",
    state: "completed",
    taskId: record.turnId ?? record.id ?? null,
    provider: record.provider ?? null,
    conversationId: record.conversationId ?? null,
    conversationUrl: record.conversationUrl ?? null,
    targetId: record.targetId ?? null,
    text: record.text,
    reason: record.reason ?? "completed",
    evidence: record.evidence ?? null,
    source: "result-store",
    partial: false,
  };
}

function turnStateResult(turn, taskId) {
  const turnState = turn?.state;
  // A broker/persisted turn that carries text without a terminal state is
  // still in flight: its text is a partial snapshot, not a final answer.
  const turnPartial = typeof turn?.text === "string" && turn.text.trim().length > 0;
  if (turnState === "queued") {
    return {
      status: "pending",
      state: "pending",
      taskId,
      provider: turn.provider ?? null,
      conversationUrl: turn.conversationUrl ?? null,
      targetId: turn.targetId ?? null,
      text: typeof turn.text === "string" ? turn.text : "",
      reason: turn.reason ?? "queued",
      evidence: turn.evidence ?? null,
      partial: turnPartial,
    };
  }
  if (turnState === "running") {
    return {
      status: "thinking",
      state: "thinking",
      taskId,
      provider: turn.provider ?? null,
      conversationUrl: turn.conversationUrl ?? null,
      targetId: turn.targetId ?? null,
      text: typeof turn.text === "string" ? turn.text : "",
      reason: turn.reason ?? "waiting_for_answer",
      evidence: turn.evidence ?? null,
      partial: turnPartial,
    };
  }
  if (turnState === "stalled") {
    return {
      status: "stalled",
      state: "stalled",
      taskId,
      provider: turn.provider ?? null,
      conversationUrl: turn.conversationUrl ?? null,
      targetId: turn.targetId ?? null,
      text: typeof turn.text === "string" ? turn.text : "",
      reason: turn.reason ?? "stalled",
      evidence: turn.evidence ?? null,
      partial: turnPartial,
    };
  }
  if (turnState === "needs_human" || turnState === "takeover") {
    return {
      status: "needs_user",
      state: "needs_user",
      taskId,
      provider: turn.provider ?? null,
      conversationUrl: turn.conversationUrl ?? null,
      targetId: turn.targetId ?? null,
      text: typeof turn.text === "string" ? turn.text : "",
      reason: turn.reason ?? turnState,
      evidence: turn.evidence ?? null,
      partial: turnPartial,
    };
  }
  if (turnState === "failed") {
    return {
      status: "unconfirmed",
      state: "unconfirmed",
      taskId,
      provider: turn.provider ?? null,
      conversationUrl: turn.conversationUrl ?? null,
      targetId: turn.targetId ?? null,
      text: typeof turn.text === "string" ? turn.text : "",
      reason: turn.reason ?? "turn_failed",
      evidence: turn.evidence ?? null,
      partial: turnPartial,
    };
  }
  return null;
}

function mapPageState(page, turn, taskId, metadata) {
  const text = typeof page?.answerText === "string" ? page.answerText : "";
  const nonEmptyText = text.trim().length > 0;
  const pendingCount = Number.isInteger(page?.pendingCount) ? page.pendingCount : 0;
  // D4: Gemini reports pending nodes in the last model-response while the
  // answer is still streaming. An action bar seen while pending > 0 is not a
  // completion signal: the text sampled then is only the streamed prefix.
  // Gated on !requiresCompletionActions to match waitForCompletion: ChatGPT
  // never reports pendingCount and its stop/action signals are judged
  // differently, so its behaviour is unchanged.
  const requiresCompletionActions = metadata?.requiresCompletionActions === true;
  const base = {
    taskId: taskId ?? null,
    provider: metadata.provider,
    conversationUrl: metadata.conversationUrl ?? null,
    targetId: metadata.targetId ?? null,
    text,
    // partial marks a non-empty text that is not a confirmed final answer.
    // A short string returned with partial:true must not be read as complete.
    partial: nonEmptyText,
    evidence: {
      userTurns: page?.userTurns ?? 0,
      answerTurns: page?.answerTurns ?? 0,
      answerActionsVisible: page?.answerActionsVisible ?? null,
      pendingCount,
      stopVisible: Boolean(page?.stopVisible),
      title: page?.title ?? "",
      pageError: page?.pageError ?? null,
      ...(page?.providerRestriction ? { providerRestriction: page.providerRestriction } : {}),
      ...(page?.completionBlocked === true ? { completionBlocked: true, extensionConsent: Boolean(page.extensionConsent), waitingForInput: Boolean(page.waitingForInput) } : {}),
    },
  };

  if (page?.providerRestriction || page?.hasChallenge || page?.loggedOut || page?.pageError || page?.completionBlocked === true) {
    return {
      ...base,
      status: "needs_user",
      state: "needs_user",
      reason: page?.providerRestriction?.reason || page?.pageError?.reason ||
        (page?.hasChallenge ? "human_verification_required" : page?.loggedOut ? "login_required" :
          page?.completionBlocked ? (page?.extensionConsent ? "extension_consent_required" : "provider_waiting_for_input") :
            "provider_restriction_detected"),
    };
  }

  if (page?.readOk === false) {
    return { ...base, status: "unconfirmed", state: "unconfirmed", reason: "page_read_failed" };
  }

  if (nonEmptyText && page?.answerActionsVisible === true) {
    if (!requiresCompletionActions && pendingCount > 0) {
      return { ...base, status: "streaming", state: "streaming", reason: "streaming_pending" };
    }
    return { ...base, status: "completed", state: "completed", reason: "completed", partial: false };
  }

  if (nonEmptyText && page?.answerActionsVisible === false) {
    return { ...base, status: "streaming", state: "streaming", reason: "completion_signal_not_seen" };
  }

  if (nonEmptyText) {
    return { ...base, status: "unconfirmed", state: "unconfirmed", reason: "completion_signal_unknown" };
  }

  if (page?.stopVisible) {
    return { ...base, status: "thinking", state: "thinking", reason: "generation_in_progress" };
  }

  if (turn?.state === "queued") {
    return { ...base, status: "pending", state: "pending", reason: "queued" };
  }
  if (turn?.state === "running") {
    return { ...base, status: "thinking", state: "thinking", reason: "waiting_for_answer" };
  }
  return { ...base, status: "unconfirmed", state: "unconfirmed", reason: "no_positive_completion_signal" };
}

function findMatchingTarget(targets, targetId, conversationUrl, provider, strictTarget = false) {
  if (targetId) {
    const exact = targets.find((target) => target.targetId === targetId);
    if (exact) return exact;
    // R43/item 2 (N3 fan-out part): a task-bound read is bound to its own
    // tab. When the bound tab is gone, falling back to URL matching would
    // silently attach to a different tab showing the same conversation
    // and return another turn's answer — fail closed instead (the caller
    // reports SESSION_TAB_MISSING). URL reads and task reads with no
    // bound target keep the URL fallback: there is nothing to bind to.
    if (strictTarget) return null;
  }
  const expected = normalizeConversationUrl(conversationUrl, provider);
  if (!expected) return null;
  return targets.find((target) =>
    normalizeConversationUrl(target.url, provider) === expected
  ) || null;
}

// R45/item 11 — a URL-matched tab's DOM is cached from whenever that tab
// last loaded the conversation. A tab left behind after the session was
// deleted (round 31/42 live: `read --url` right after a delete returned
// `completed` with the old body while a fresh tab showed the redirect)
// still matches by URL and still renders the old answer, so a completed
// verdict from it must be re-validated against server state before it is
// returned — by opening a fresh tab to the same URL and watching where it
// lands / whether the conversation renders — instead of trusting the
// cached DOM. The matched tab itself is never reloaded, navigated, or
// closed: it may be a completed turn's work tab (R36 N2 keeps those), so
// the check runs in a throwaway tab that is closed afterwards. Task-bound
// reads never reach this: a bound target is matched by targetId, not URL,
// and stays strict/fail-closed since R43.
const STALE_TAB_VERIFY_TIMEOUT_MS = 10000;

function isProviderLandingUrl(value, provider) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  let actualProvider;
  try {
    actualProvider = providerFromUrl(value);
  } catch {
    return false;
  }
  if (actualProvider !== provider) return false;
  return parsed.pathname.replace(/\/+$/, "") === "";
}

// A repeated completed sample must refer to the same turn structure as
// well as the same text. An identical short answer can occur in two turns.
function completionIdentity(result) {
  return JSON.stringify([result.text, result.evidence?.userTurns, result.evidence?.answerTurns]);
}

async function verifyUrlMatchedTab({
  cdp, conversationUrl, provider, adapter, cachedResult,
  listTargetsFn, openTabFn, readStateFn, sleepFn, nowFn, timeoutMs, signal, assertProviderReadAllowed, reportPageRestriction,
}) {
  // A fresh tab must corroborate the cached completion, not merely render
  // some nonempty text. Unknown or conflicting evidence cannot confirm it.
  let verifyTab = null;
  let preserveTab = false;
  const checkCancelled = () => {
    if (signal?.aborted) throw coded("CANCELLED", "Read operation cancelled");
  };
  const checkAllowed = async () => {
    checkCancelled();
    try { await assertProviderReadAllowed(); }
    catch (error) { preserveTab = true; throw error; }
    checkCancelled();
  };
  try {
    await checkAllowed();
    verifyTab = await openTabFn(cdp, conversationUrl, { timeoutMs });
    checkCancelled();
    const verifyTargetId = verifyTab?.targetId;
    const verifySessionId = verifyTab?.sessionId;
    if (!verifyTargetId || !verifySessionId) return { verdict: "unknown" };
    const expectedUrl = normalizeConversationUrl(conversationUrl, provider);
    const expectedIdentity = completionIdentity(cachedResult);
    const deadline = nowFn() + STALE_TAB_VERIFY_TIMEOUT_MS;
    while (true) {
      await checkAllowed();
      let current = null;
      try {
        const targets = await listTargetsFn(cdp);
        current = targets.find((target) => target.targetId === verifyTargetId);
      } catch {}
      checkCancelled();
      let page = null;
      try { page = await readStateFn(cdp, verifySessionId, adapter); } catch {}
      const result = mapPageState(page, null, cachedResult.taskId, {
        provider, conversationUrl, targetId: verifyTargetId,
        requiresCompletionActions: adapter.requiresCompletionActions === true,
      });
      if (result.status === "needs_user") {
        // Do not hide a restriction or intervention page by closing it.
        preserveTab = true;
        const stop = await reportPageRestriction(page);
        if (stop) result.evidence.providerStop = stop;
        checkCancelled();
        return { verdict: "needs_user", result };
      }
      await checkAllowed();
      if (current && isProviderLandingUrl(current.url, provider)) return { verdict: "gone" };
      // The page's own URL, when provided, must agree with the target URL.
      const pageMatches = !page?.url || normalizeConversationUrl(page.url, provider) === expectedUrl;
      if (expectedUrl && current && normalizeConversationUrl(current.url, provider) === expectedUrl &&
          pageMatches && result.status === "completed" && completionIdentity(result) === expectedIdentity) {
        return { verdict: "confirmed" };
      }
      if (nowFn() >= deadline) return { verdict: "unknown" };
      await sleepFn(Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - nowFn())));
    }
  } catch (error) {
    if (preserveTab || signal?.aborted || error?.code === "CANCELLED") throw error;
    return { verdict: "unknown" };
  } finally {
    if (!preserveTab && !signal?.aborted && verifyTab?.targetId) {
      try {
        await cdp.send("Target.closeTarget", { targetId: verifyTab.targetId });
      } catch {}
    }
  }
}

export async function readConversation({
  home,
  provider,
  url,
  taskId,
  mode = "background",
  timeoutMs = 15000,
  wait = 0,
  noReopen = false,
  signal,
  deps = {},
} = {}) {
  const hasUrl = typeof url === "string" && url.trim().length > 0;
  const hasTaskId = typeof taskId === "string" && taskId.trim().length > 0;
  if (hasUrl === hasTaskId) {
    throw coded("INVALID_ARGUMENT", "Specify exactly one of url or taskId");
  }
  if (!["background", "visible", "headless"].includes(mode)) {
    throw coded("INVALID_ARGUMENT", `Invalid mode: ${mode}`);
  }
  if (provider !== undefined && !ADAPTERS[String(provider).toLowerCase()]) {
    throw coded("INVALID_ARGUMENT", `Unsupported provider: ${provider}`);
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw coded("INVALID_ARGUMENT", "timeoutMs must be a positive number");
  }
  const waitMs = wait === true ? 30000 : Number(wait || 0);
  if (!Number.isFinite(waitMs) || waitMs < 0) {
    throw coded("INVALID_ARGUMENT", "wait must be a non-negative number of milliseconds");
  }
  if (hasTaskId && (taskId.includes("/") || taskId.includes("\\") || taskId.includes(".."))) {
    throw coded("INVALID_ARGUMENT", "Invalid taskId");
  }

  const effectiveHome = home || getHomeDir();
  const readResultFn = deps.resultStore?.readResult || deps.readResult || defaultResultStore.readResult;
  const readTurnRecordFn = deps.turnStore?.readTurn || deps.readTurn || defaultTurnStore.readTurn;
  const readCommitFn = deps.readCommit || deps.journal?.readCommit || defaultJournal.readCommit;
  const discoverBrokerFn = deps.discoverBroker || defaultDiscoverBroker;
  const getTurnFn = deps.getTurn || defaultGetTurn;
  const recoverFn = deps.recoverBrowser || defaultRecoverBrowser;
  const connectFn = deps.connectCdp || defaultConnectCdp;
  const driver = deps.driver || defaultDriver;
  const listTargetsFn = driver.listPageTargets || defaultDriver.listPageTargets;
  const attachTabFn = driver.attachTab || defaultDriver.attachTab;
  const openTabFn = driver.openTab || defaultDriver.openTab;
  const readStateFn = driver.readTurnState || defaultDriver.readTurnState;
  const sleepFn = deps.sleep || defaultSleep;
  const nowFn = deps.now || (() => Date.now());
  const reportPageRestriction = async (page) => {
    const restriction = directPageRestriction(page);
    return restriction ? reportDirectProviderRestriction({ home: effectiveHome,
      provider: resolvedProvider, restriction, source: "read" }) : null;
  };

  let resultRecord = null;
  let persistedTurnRecord = null;
  let journalRecord = null;
  let turn = null;
  let brokerRecord = null;
  let resolvedProvider = provider ? String(provider).toLowerCase() : null;
  let conversationUrl = hasUrl ? url : null;
  let targetId = null;
  let initialTurnLookupDone = false;

  if (hasUrl) {
    const fromUrl = providerFromUrl(url);
    if (resolvedProvider && resolvedProvider !== fromUrl) {
      throw coded("INVALID_ARGUMENT", `URL belongs to ${fromUrl}, not ${resolvedProvider}`);
    }
    resolvedProvider = fromUrl;
  } else {
    resultRecord = await readResultFn(effectiveHome, taskId);
    persistedTurnRecord = await readTurnRecordFn(effectiveHome, taskId);
    journalRecord = await Promise.resolve().then(() => readCommitFn(effectiveHome, taskId)).catch(() => null);

    if (resolvedProvider && resultRecord?.provider &&
        resolvedProvider !== String(resultRecord.provider).toLowerCase()) {
      throw coded("INVALID_ARGUMENT", `Task ${taskId} belongs to ${resultRecord.provider}, not ${resolvedProvider}`);
    }

    if (resolvedProvider && persistedTurnRecord?.provider &&
        resolvedProvider !== String(persistedTurnRecord.provider).toLowerCase()) {
      throw coded("INVALID_ARGUMENT", `Task ${taskId} belongs to ${persistedTurnRecord.provider}, not ${resolvedProvider}`);
    }

    const recordProvider = resolvedProvider || resultRecord?.provider || persistedTurnRecord?.provider || journalRecord?.provider;
    const hasCompletedLocalAnswer = resultRecord?.state === "completed" &&
      typeof resultRecord.text === "string" && resultRecord.text.trim();
    if (String(recordProvider || "").toLowerCase() === "gemini" && !hasCompletedLocalAnswer) {
      let quarantine;
      try { quarantine = await readGeminiQuarantine(effectiveHome); } catch (error) {
        throw coded("GEMINI_QUARANTINE_STATE_UNREADABLE", `Gemini read is blocked because quarantine state is unreadable: ${error?.code || error?.message || "unknown error"}`);
      }
      if (quarantine) {
        throw coded("GEMINI_QUARANTINED", `Gemini is quarantined since ${quarantine.detectedAt || "unknown"}; provider-page reads are blocked until explicit release.`);
      }
    }

    if (resultRecord?.state === "completed" &&
        typeof resultRecord.text === "string" && resultRecord.text.trim()) {
      return directResult(resultRecord);
    }

    // R37/item 3 (N1): the broker-mediated read must not report
    // BROKER_UNREACHABLE when the real fact is that the bound tab is
    // gone. The direct-CDP fail-closed check below (requireLiveTarget)
    // only runs after the broker lookup, and a throwing getTurn — or a
    // broker that is not running at all — pre-empts it (R36 live: a
    // no-wait turn's tab was closed, read --task-id came back
    // BROKER_UNREACHABLE with submissionState=committed). When local
    // records already bind this task to a tab, probe that tab's liveness
    // first (best-effort): a provably-gone tab returns tab_missing here;
    // anything unprovable (no bound tab, browser unreachable, probe
    // error) returns null and the caller keeps the existing
    // BROKER_UNREACHABLE behavior. The probe never opens a new tab.
    // (startTime is declared below this block, so the probe keeps its
    // own start timestamp for elapsedMs.)
    const probeStartMs = nowFn();
    const probeBoundTabMissing = async () => {
      const bound = turn?.targetId || persistedTurnRecord?.targetId || resultRecord?.targetId || null;
      if (!hasTaskId || !bound) return null;
      let probeCdp = null;
      try {
        // R38/item 1: this probe is read-only — it checks whether the bound
        // tab of a broker-down turn is gone. It must never launch a browser
        // to answer that: recoverBrowser used to SAFE_START a real Chrome
        // here (detached, never terminated), which held the temp profile's
        // lockfile open and broke the restart test's cleanup with EBUSY on
        // Windows. allowLaunch:false makes the probe return null (unprovable)
        // when no browser is already running, keeping BROKER_UNREACHABLE.
        const recovery = await recoverFn({
          home: effectiveHome,
          mode,
          allowLaunch: false,
          ...(deps.chromePath ? { chromePath: deps.chromePath } : {}),
          probes: deps.probes,
        });
        if (!recovery?.chrome?.port) return null;
        probeCdp = await connectFn(recovery.chrome.port);
        const targets = await listTargetsFn(probeCdp);
        try {
          requireLiveTarget(targets, bound);
        } catch (error) {
          if (error?.code === "SESSION_TAB_MISSING") {
            return {
              status: "tab_missing",
              state: "tab_missing",
              taskId,
              provider: turn?.provider || persistedTurnRecord?.provider || resultRecord?.provider || journalRecord?.provider || resolvedProvider,
              conversationUrl: turn?.conversationUrl || persistedTurnRecord?.conversationUrl || resultRecord?.conversationUrl || conversationUrl,
              targetId: bound,
              text: "",
              reason: "SESSION_TAB_MISSING",
              evidence: null,
              elapsedMs: nowFn() - probeStartMs,
              partial: false,
            };
          }
          return null;
        }
        return null;
      } catch {
        return null;
      } finally {
        if (probeCdp) {
          try { probeCdp.close(); } catch {}
        }
      }
    };

    try {
      brokerRecord = await discoverBrokerFn(effectiveHome);
      if (brokerRecord) {
        // R35/W6: the single, non-polling getTurn — pass home + turnId so
        // a BROKER_TIMEOUT from it carries the submission diagnosis.
        // The poll-loop getTurn below (initialTurnLookupDone branch) must
        // NOT pass them: its errors are swallowed, so a diagnosis there
        // would run on every swallowed transient timeout with no final
        // throw to carry it.
        const response = await getTurnFn(brokerRecord, taskId, { home: effectiveHome, turnId: taskId, deps });
        initialTurnLookupDone = true;

        if (response?.status === 200 && response.json && typeof response.json === "object") {
          turn = response.json;
        } else if (response?.status === 404 && persistedTurnRecord) {
          // The durable record is authoritative for a known task even if a
          // broker instance has not yet restored it into its in-memory map.
          turn = persistedTurnRecord;
        } else if (response?.status === 401 || response?.status >= 500) {
          throw coded("BROKER_UNREACHABLE", `Broker cannot serve persisted turn ${taskId}`);
        }
      }
    } catch (error) {
      brokerRecord = null;
      if (persistedTurnRecord || journalRecord) {
        // R37/item 3 (N1): before reporting the broker unreachable,
        // check whether the bound tab is simply gone — that is the
        // more specific fact, and the direct-CDP check below never
        // runs once this throw fires.
        const missing = await probeBoundTabMissing();
        if (missing) return missing;
        // R35/W6: the first getTurn above already attaches a diagnosis
        // to a BROKER_TIMEOUT it throws; reuse it instead of diagnosing
        // a second time on the same error path.
        let diag;
        if (typeof error?.safeToResend === "boolean" && typeof error?.submissionState === "string") {
          diag = { submissionState: error.submissionState, safeToResend: error.safeToResend, livePage: error.livePage ?? null };
        } else {
          diag = await diagnoseBrokerUnreachable({
            home: effectiveHome,
            turnId: taskId,
            lastTurn: persistedTurnRecord,
            deps,
          });
        }
        const unreachable = coded(
          "BROKER_UNREACHABLE",
          `Persisted turn ${taskId} exists, but its broker is unreachable (submissionState=${diag.submissionState}, safeToResend=${diag.safeToResend})`,
          error
        );
        unreachable.turnId = taskId;
        unreachable.submissionState = diag.submissionState;
        unreachable.safeToResend = diag.safeToResend;
        unreachable.livePage = diag.livePage;
        unreachable.details = diag;
        throw unreachable;
      }
    }

    if (!brokerRecord && (persistedTurnRecord || journalRecord)) {
      // R37/item 3 (N1): same bound-tab probe as in the getTurn catch
      // above — a broker that is not running must not mask a gone tab.
      const missing = await probeBoundTabMissing();
      if (missing) return missing;
      const diag = await diagnoseBrokerUnreachable({
        home: effectiveHome,
        turnId: taskId,
        lastTurn: persistedTurnRecord,
        deps,
      });
      const unreachable = coded(
        "BROKER_UNREACHABLE",
        `Persisted turn ${taskId} exists, but its broker is not running (submissionState=${diag.submissionState}, safeToResend=${diag.safeToResend})`
      );
      unreachable.turnId = taskId;
      unreachable.submissionState = diag.submissionState;
      unreachable.safeToResend = diag.safeToResend;
      unreachable.livePage = diag.livePage;
      unreachable.details = diag;
      throw unreachable;
    }

    if (!turn && persistedTurnRecord && brokerRecord) {
      turn = persistedTurnRecord;
    }

    if (!turn && !resultRecord && !persistedTurnRecord && !journalRecord) {
      throw coded("TURN_NOT_FOUND", `No broker turn or persisted result exists for ${taskId}`);
    }

    const taskProvider = turn?.provider || persistedTurnRecord?.provider || resultRecord?.provider || journalRecord?.provider;
    if (resolvedProvider && taskProvider &&
        resolvedProvider !== String(taskProvider).toLowerCase()) {
      throw coded("INVALID_ARGUMENT", `Task ${taskId} belongs to ${taskProvider}, not ${resolvedProvider}`);
    }
    resolvedProvider = resolvedProvider || taskProvider || null;
    conversationUrl =
      turn?.conversationUrl ||
      persistedTurnRecord?.conversationUrl ||
      resultRecord?.conversationUrl ||
      null;
    targetId =
      turn?.targetId ||
      persistedTurnRecord?.targetId ||
      resultRecord?.targetId ||
      null;

    if (!resolvedProvider && conversationUrl) {
      resolvedProvider = providerFromUrl(conversationUrl);
    }
    if (resolvedProvider && !ADAPTERS[resolvedProvider]) {
      throw coded("INVALID_ARGUMENT", `Unsupported provider: ${resolvedProvider}`);
    }
  }

  if (!resolvedProvider || !ADAPTERS[resolvedProvider]) {
    throw coded("INVALID_ARGUMENT", "Provider could not be resolved; supply --provider or a supported URL");
  }
  const hasCompletedLocalAnswer = resultRecord?.state === "completed" &&
    typeof resultRecord.text === "string" && resultRecord.text.trim();
  if (resolvedProvider === "gemini" && !hasCompletedLocalAnswer) {
    let quarantine;
    try { quarantine = await readGeminiQuarantine(effectiveHome); } catch (error) {
      throw coded("GEMINI_QUARANTINE_STATE_UNREADABLE", `Gemini read is blocked because quarantine state is unreadable: ${error?.code || error?.message || "unknown error"}`);
    }
    if (quarantine) {
      throw coded("GEMINI_QUARANTINED", `Gemini is quarantined since ${quarantine.detectedAt || "unknown"}; provider-page reads are blocked until explicit release.`);
    }
  }
  const adapter = ADAPTERS[resolvedProvider];
  if (conversationUrl && !normalizeConversationUrl(conversationUrl, resolvedProvider)) {
    throw coded("INVALID_ARGUMENT", "Conversation URL does not match the selected provider");
  }

  const deadline = nowFn() + waitMs;
  const startTime = nowFn();
  let cdp = null;
  let sessionId = null;
  let selectedTargetId = targetId;
  // R36/item 6 (N3): the record-derived target is this task's tab. A
  // task-bound read may attach to it and to nothing else — when it is
  // gone the read fails closed instead of opening a new tab by URL.
  // URL reads leave this null and keep the open-by-URL path.
  let boundTargetId = targetId;
  let openedOnce = false;
  // R45/item 11: true when the attached tab was found by URL matching
  // (not by targetId, and never for a task-bound read) — only such a
  // tab's completed verdict needs re-validation (see the D4
  // confirmation below). A tab opened fresh by URL is server-true by
  // construction; a bound tab is strict/fail-closed since R43.
  let attachedViaUrlMatch = false;
  // D2: deadline (via nowFn) until which an attached or freshly opened tab
  // is polled for answer text; null when no tab was (re)attached in this read.
  let reopenSettleDeadline = null;
  let reopenSettled = false;
  // D4: identity of a completed candidate awaiting a confirming second sample,
  // and the bound for that confirmation.
  let completedCandidateIdentity = null;
  let completedCandidateDeadline = null;
  let lastPageState = null;
  let lastResult = null;
  let lastProgressAt = startTime;
  let lastProgressSignature = "";
  let lastTurnState = turn || persistedTurnRecord || resultRecord;

  async function assertProviderReadAllowed() {
    let providerStop;
    try {
      providerStop = await readProviderStop(effectiveHome);
    } catch (error) {
      throw coded("PROVIDER_STOP_STATE_UNREADABLE", `Provider-page read is blocked because the global stop state is unreadable: ${error?.code || error?.message || "unknown error"}`);
    }
    let brokerRecordForStop;
    try {
      brokerRecordForStop = await readBrokerRecord(effectiveHome);
    } catch (error) {
      throw coded("BROKER_STATUS_UNAVAILABLE", `Provider-page read is blocked because the broker record cannot be read: ${error?.code || error?.message || "unknown error"}`);
    }
    if (!providerStop && brokerRecordForStop && isPidRunning(brokerRecordForStop.pid)) {
      let brokerStatus;
      try { brokerStatus = await getBrokerStatus(brokerRecordForStop); }
      catch (error) {
        throw coded("BROKER_STATUS_UNAVAILABLE", `Provider-page read is blocked because live broker status cannot be verified: ${error?.code || error?.message || "unknown error"}`);
      }
      if (brokerStatus?.status !== 200 || !brokerStatus.json || typeof brokerStatus.json !== "object") {
        throw coded("BROKER_STATUS_UNAVAILABLE", `Provider-page read is blocked because live broker status is invalid (${brokerStatus?.status ?? "no status"}).`);
      }
      providerStop ||= brokerStatus.json.providerStop || brokerStatus.json.providerStopPending || null;
      if (!providerStop && brokerStatus.json.geminiQuarantine?.globalStopPending === true) {
        const quarantine = brokerStatus.json.geminiQuarantine;
        providerStop = { provider: "gemini", reason: quarantine.reason, detectedAt: quarantine.detectedAt };
      }
    }
    if (!providerStop) {
      try {
        const quarantine = await readGeminiQuarantine(effectiveHome);
        if (quarantine?.globalStopPending === true) {
          providerStop = { provider: "gemini", reason: quarantine.reason, detectedAt: quarantine.detectedAt };
        }
      } catch {
        // Gemini-specific unreadable quarantine is enforced by the
        // provider guard above; it does not imply a global stop.
      }
    }
    if (providerStop) {
      throw coded("PROVIDER_RESTRICTION_HALT", `Provider-page read is blocked: ${providerStop.provider || "unknown"} reported ${providerStop.reason || "a restriction"} at ${providerStop.detectedAt || "an unknown time"}. Inspect manually and acknowledge only after review.`);
    }
  }

  try {
    while (true) {
      if (signal?.aborted) {
        throw coded("CANCELLED", "Read operation cancelled");
      }

      if (hasTaskId) {
        const latestRecord = await readResultFn(effectiveHome, taskId);
        if (latestRecord?.state === "completed" &&
            typeof latestRecord.text === "string" && latestRecord.text.trim()) {
          // R44/item 2 (N3, contract A — N1 idempotent replay wins over
          // fail-closed for a COMPLETED task: the store check at the top
          // of readConversation returns before any browser logic, and
          // every fail-closed pin uses a non-completed task): a
          // store-served read leaves no new tab behind. If this read
          // opened a tab to observe the conversation before the result
          // landed, close that tab now — the store is authoritative and
          // the tab was this read's own observation vehicle, not a tab
          // to retain (contrast R36 N2, which retains work tabs a turn
          // created for the user). Best-effort: a failing close never
          // fails the read. Tabs this read attached to are never closed.
          if (openedOnce && cdp && selectedTargetId !== latestRecord.targetId && selectedTargetId !== boundTargetId) {
            try {
              await cdp.send("Target.closeTarget", { targetId: selectedTargetId });
            } catch {}
          }
          return directResult(latestRecord);
        }
        if (latestRecord) {
          resultRecord = latestRecord;
          if (!turn) lastTurnState = latestRecord;
          conversationUrl = conversationUrl || latestRecord.conversationUrl || null;
          targetId = targetId || latestRecord.targetId || null;
          selectedTargetId = selectedTargetId || targetId;
        }

        if (initialTurnLookupDone) {
          initialTurnLookupDone = false;
        } else {
          try {
            brokerRecord = brokerRecord || await discoverBrokerFn(effectiveHome);
            if (brokerRecord) {
              const response = await getTurnFn(brokerRecord, taskId);
              if (response?.status === 200 && response.json && typeof response.json === "object") {
                lastTurnState = turn = response.json;
                conversationUrl = turn.conversationUrl || conversationUrl;
                targetId = turn.targetId || targetId;
                selectedTargetId = selectedTargetId || targetId;
              }
            }
          } catch {
            // Re-discover on the next observation interval if the broker restarts.
            brokerRecord = null;
          }
        }
      }

      // A queued/running task may acquire its target after the first lookup.
      // Once a target is known, never substitute a same-URL tab or confirm
      // a completion candidate sampled before the binding was established.
      if (hasTaskId && targetId) {
        if ((boundTargetId && boundTargetId !== targetId) ||
            (sessionId && selectedTargetId !== targetId)) {
          return {
            status: "unconfirmed", state: "unconfirmed", taskId,
            provider: resolvedProvider, conversationUrl, targetId,
            text: "", reason: "task_target_changed", evidence: null,
            elapsedMs: nowFn() - startTime, partial: false,
          };
        }
        if (!boundTargetId) {
          boundTargetId = targetId;
          selectedTargetId = targetId;
          if (sessionId) {
            // The observation tab is now identified as the task's tab.
            // Retain it and require two new samples under that binding.
            openedOnce = false;
            attachedViaUrlMatch = false;
            completedCandidateIdentity = null;
            completedCandidateDeadline = null;
            lastProgressSignature = "";
            lastProgressAt = nowFn();
          }
        }
      }

      const terminalTurnResult = turnStateResult(lastTurnState, taskId);
      if (terminalTurnResult && terminalTurnResult.status !== "unconfirmed") {
        if (terminalTurnResult.status === "needs_user" ||
            (terminalTurnResult.status === "stalled" && !conversationUrl && !selectedTargetId)) {
          return { ...terminalTurnResult, elapsedMs: nowFn() - startTime };
        }
      }

      if (conversationUrl || selectedTargetId) await assertProviderReadAllowed();

      if (!cdp && (conversationUrl || selectedTargetId)) {
        const recovery = await recoverFn({
          home: effectiveHome,
          mode,
          ...(deps.chromePath ? { chromePath: deps.chromePath } : {}),
          probes: deps.probes,
        });
        if (!recovery?.chrome?.port) {
          return {
            status: "needs_user",
            state: "needs_user",
            taskId: hasTaskId ? taskId : null,
            provider: resolvedProvider,
            conversationUrl,
            targetId: selectedTargetId,
            text: "",
            reason: recovery?.reason || "browser_unavailable",
            evidence: recovery?.evidence ?? null,
            elapsedMs: nowFn() - startTime,
            partial: false,
          };
        }
        cdp = await connectFn(recovery.chrome.port);
      }

      if (cdp && !sessionId) {
        const targets = await listTargetsFn(cdp);
        // R43/item 2: a task-bound read matches by target ID only; a
        // same-URL tab is a different tab, never a substitute.
        const target = findMatchingTarget(targets, selectedTargetId, conversationUrl, resolvedProvider, Boolean(hasTaskId && boundTargetId));
        const effectiveNoReopen = noReopen || terminalTurnResult?.status === "stalled";
        if (target) {
          // R45/item 11: remember how this tab was found. A URL match
          // (never a targetId match, and never for a task-bound read)
          // may be a stale tab left behind after the session was deleted;
          // the completed verdict from it is re-validated against server
          // state before it is returned (see the D4 confirmation below).
          attachedViaUrlMatch = !boundTargetId &&
            (!selectedTargetId || target.targetId !== selectedTargetId);
          selectedTargetId = target.targetId;
          conversationUrl = conversationUrl || (normalizeConversationUrl(target.url, resolvedProvider) ? target.url : null);
          const attached = await attachTabFn(cdp, target.targetId, { timeoutMs });
          sessionId = attached.sessionId;
          // D2 (fix, REPORT-7b9e1ceb path A): a target already in the list
          // may be a restored-session shell whose page has not loaded yet.
          // It cannot be told apart from a loaded tab here, so it enters
          // the same settle as a freshly opened tab. A loaded tab settles
          // on the first sample (answerText already present), so this
          // costs a rendered tab nothing.
          reopenSettleDeadline = nowFn() + REOPEN_SETTLE_TIMEOUT_MS;
          reopenSettled = false;
        } else if (!openedOnce && conversationUrl && !effectiveNoReopen) {
          // R36/item 6 (N3): a task-bound read never opens a new tab
          // when the bound target is gone — the task's tab is the only
          // tab this read may attach to. URL reads keep the open-by-URL
          // path below; task reads with no bound target keep the old
          // behavior too (there is nothing to bind to).
          if (hasTaskId && boundTargetId) {
            try {
              requireLiveTarget(targets, boundTargetId);
            } catch (error) {
              if (error?.code === "SESSION_TAB_MISSING") {
                return {
                  status: "tab_missing",
                  state: "tab_missing",
                  taskId: hasTaskId ? taskId : null,
                  provider: resolvedProvider,
                  conversationUrl,
                  targetId: selectedTargetId,
                  text: "",
                  reason: "SESSION_TAB_MISSING",
                  evidence: null,
                  elapsedMs: nowFn() - startTime,
                  partial: false,
                };
              }
              throw error;
            }
            // The bound tab is live but findMatchingTarget missed it
            // (the selected id moved on) — attach to the bound tab,
            // never open a second one.
            const bound = targets.find((target) => target.targetId === boundTargetId);
            selectedTargetId = bound.targetId;
            const attached = await attachTabFn(cdp, bound.targetId, { timeoutMs });
            sessionId = attached.sessionId;
            reopenSettleDeadline = nowFn() + REOPEN_SETTLE_TIMEOUT_MS;
            reopenSettled = false;
          } else {
            openedOnce = true;
            const opened = await openTabFn(cdp, conversationUrl, { timeoutMs });
            selectedTargetId = opened.targetId;
            sessionId = opened.sessionId;
            // D2: the page has just started loading; do not decide the read is
            // empty until the message list has had a chance to render.
            reopenSettleDeadline = nowFn() + REOPEN_SETTLE_TIMEOUT_MS;
            reopenSettled = false;
          }
        } else if (effectiveNoReopen || !conversationUrl) {
          return {
            status: "tab_missing",
            state: "tab_missing",
            taskId: hasTaskId ? taskId : null,
            provider: resolvedProvider,
            conversationUrl,
            targetId: selectedTargetId,
            text: "",
            reason: "SESSION_TAB_MISSING",
            evidence: null,
            elapsedMs: nowFn() - startTime,
            partial: false,
          };
        }
      }

      if (cdp && sessionId) {
        try {
          lastPageState = await readStateFn(cdp, sessionId, adapter);
          const signature = JSON.stringify([
            lastPageState?.userTurns ?? 0,
            lastPageState?.answerTurns ?? 0,
            lastPageState?.answerText ?? "",
            lastPageState?.answerActionsVisible ?? null,
            lastPageState?.pendingCount ?? 0,
            Boolean(lastPageState?.stopVisible),
          ]);
          if (signature !== lastProgressSignature) {
            lastProgressSignature = signature;
            lastProgressAt = nowFn();
          }
          lastResult = mapPageState(lastPageState, lastTurnState, hasTaskId ? taskId : null, {
            provider: resolvedProvider,
            conversationUrl,
            targetId: selectedTargetId,
            requiresCompletionActions: adapter.requiresCompletionActions === true,
          });
          // D2 (fix, REPORT-7b9e1ceb path B): a reopened tab counts as
          // settled only once non-empty answer text has rendered. Message
          // nodes and the action bar render before the body text, so
          // userTurns/answerTurns/actionsVisible alone must not end the
          // settle — until then the read keeps polling instead of
          // reporting an empty conversation. A genuinely empty
          // conversation never produces text, so it still returns
          // unconfirmed when the bounded settle expires.
          if (reopenSettleDeadline !== null && !reopenSettled) {
            const hasAnswerText = (lastPageState?.answerText ?? "").trim().length > 0;
            if (hasAnswerText) reopenSettled = true;
          }
        } catch (error) {
          lastResult = {
            status: "unconfirmed",
            state: "unconfirmed",
            taskId: hasTaskId ? taskId : null,
            provider: resolvedProvider,
            conversationUrl,
            targetId: selectedTargetId,
            text: lastPageState?.answerText || "",
            reason: error?.code || "page_read_failed",
            evidence: null,
            partial: Boolean((lastPageState?.answerText || "").trim()),
          };
        }
      } else {
        lastResult = turnStateResult(lastTurnState, taskId) || {
          status: "unconfirmed",
          state: "unconfirmed",
          taskId: hasTaskId ? taskId : null,
          provider: resolvedProvider,
          conversationUrl,
          targetId: selectedTargetId,
          text: "",
          reason: "conversation_locator_pending",
          evidence: null,
          partial: false,
        };
      }

      if (cdp && sessionId && lastResult?.status === "needs_user") {
        const stop = await reportPageRestriction(lastPageState);
        if (stop) lastResult.evidence.providerStop = stop;
      }
      if (signal?.aborted) throw coded("CANCELLED", "Read operation cancelled");
      // A stop can arrive while the primary page probe is in flight. Do
      // not return even partial page text as a successful read after it.
      // Preserve an explicit intervention result, as in fresh verification.
      if (cdp && sessionId && lastResult?.status !== "needs_user") {
        await assertProviderReadAllowed();
        if (signal?.aborted) throw coded("CANCELLED", "Read operation cancelled");
      }

      // D4: a completed result is only returned once its identity has been seen
      // unchanged on two consecutive samples. The first sighting arms a
      // bounded confirmation window anchored at that sighting; text changes
      // inside the window update the candidate but do not extend it, so a
      // still-growing answer cannot hold the read open indefinitely.
      if (lastResult?.status === "completed") {
        const identity = completionIdentity(lastResult);
        if (completedCandidateIdentity !== null && identity === completedCandidateIdentity) {
          // R45/item 11: only a completed verdict can be a lie from a
          // stale tab — every other verdict (empty, streaming, thinking,
          // needs_user) is returned exactly as before, so the check costs
          // non-completed reads nothing. A URL-matched tab's DOM is
          // cached from whenever that tab last loaded the conversation;
          // after the session is deleted the tab still matches by URL and
          // still renders the old answer (round 31/42 live: `read --url`
          // right after a delete returned `completed` with the old body
          // while a fresh tab showed the redirect). Re-validate the
          // completed verdict against server state in a throwaway tab
          // before returning it; a positively-gone session is reported
          // instead. A fresh tab must corroborate the completed text and
          // turn counts; unknown/conflicting evidence fails closed. The
          // original matched tab is never reloaded, navigated or closed.
          if (attachedViaUrlMatch && conversationUrl) {
            const verification = await verifyUrlMatchedTab({
              cdp, conversationUrl, provider: resolvedProvider, adapter, cachedResult: lastResult,
              listTargetsFn, openTabFn, readStateFn, sleepFn, nowFn, timeoutMs, signal, assertProviderReadAllowed, reportPageRestriction,
            });
            if (verification.verdict === "needs_user") {
              return { ...verification.result, elapsedMs: nowFn() - startTime };
            }
            if (verification.verdict !== "confirmed") {
              return {
                status: "unconfirmed",
                state: "unconfirmed",
                taskId: hasTaskId ? taskId : null,
                provider: resolvedProvider,
                conversationUrl,
                targetId: selectedTargetId,
                text: "",
                reason: verification.verdict === "gone" ? "conversation_gone" : "cached_answer_unconfirmed",
                evidence: null,
                elapsedMs: nowFn() - startTime,
                partial: false,
              };
            }
          }
          return { ...lastResult, elapsedMs: nowFn() - startTime };
        }
        if (completedCandidateIdentity === null) {
          completedCandidateDeadline = nowFn() + COMPLETION_SETTLE_MS;
        }
        completedCandidateIdentity = identity;
      } else if (lastResult?.status === "needs_user") {
        return { ...lastResult, elapsedMs: nowFn() - startTime };
      } else {
        completedCandidateIdentity = null;
        completedCandidateDeadline = null;
      }

      if (["thinking", "streaming"].includes(lastResult?.status) &&
          nowFn() - lastProgressAt >= STALL_AFTER_MS) {
        return {
          ...lastResult,
          status: "stalled",
          state: "stalled",
          reason: "no_read_progress",
          elapsedMs: nowFn() - startTime,
        };
      }

      // The observation window is extended while a (re)attached tab has not
      // rendered answer text yet (D2) or a completed candidate is awaiting
      // its confirming sample (D4); both extensions are bounded.
      const effectiveDeadline = Math.max(
        deadline,
        reopenSettleDeadline !== null && !reopenSettled ? reopenSettleDeadline : -Infinity,
        completedCandidateDeadline !== null ? completedCandidateDeadline : -Infinity,
      );
      if (nowFn() >= effectiveDeadline) {
        let result = lastResult || {
          status: "unconfirmed",
          state: "unconfirmed",
          taskId: hasTaskId ? taskId : null,
          provider: resolvedProvider,
          conversationUrl,
          targetId: selectedTargetId,
          text: "",
          reason: "observation_window_elapsed",
          evidence: null,
          partial: false,
        };
        // D4: a completed candidate whose text was still changing when the
        // window closed is a partial stream, not a completed answer.
        if (completedCandidateIdentity !== null && result?.status === "completed") {
          result = {
            ...result,
            status: "streaming",
            state: "streaming",
            reason: "completion_unsettled",
            partial: true,
          };
        }
        return {
          ...result,
          elapsedMs: nowFn() - startTime,
        };
      }

      await sleepFn(Math.min(POLL_INTERVAL_MS, Math.max(0, effectiveDeadline - nowFn())));
    }
  } finally {
    if (cdp) {
      try { cdp.close(); } catch {}
    }
  }
}
