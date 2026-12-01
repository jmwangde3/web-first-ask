
import { WfaError } from "../errors.js";
import { createAliveStallPolicy, DEFAULT_CONTINUED_WAIT_BUDGET_MS } from "../stall-alive.js";
import {
  createDensityLimiter,
  dispatchTrustedClick,
  evaluatePage,
  randomApproachStart,
  randomPointInRect,
  resolveHostTimezone,
  shouldOverrideTimezone,
  TARGET_TIMEZONE,
  typeHumanizedKeys,
} from "./humanize.js";

// R20 item 2: re-exported so cdp-cleanup del can dispatch the trusted
// click through the injected driver — the same function submitTurn uses
// (same signature, same trajectory/randomisation parameters). driver.js
// previously only imported it for internal use, so the default driver
// did not expose it at all.
// R24 item 1: moveMouseTo rides along the same re-export so del can
// hover the button (move only, no press) over the identical path.
export { dispatchTrustedClick, moveMouseTo } from "./humanize.js";

// R14 item 5 (2026-11-27): per-provider operation-density upper-limit
// protection (requirements §三.5). One shared limiter for the driver:
// a submit is the highest-risk operation (a burst of submits is the
// high-density pulse the anti-risk-control rule forbids), so submitTurn
// acquires one slot per provider before touching the page. Default limit
// (10 ops / 10 s per provider) is far above the normal pace (one submit
// per 20–90 s turn), so ordinary submits are never delayed; only a
// pathological burst is smoothed. Injectable per call via the
// `densityLimiter` option (tests inject a low-threshold limiter).
const sharedDensityLimiter = createDensityLimiter();

function buildEvidence(state, lastProgressAgoMs) {
  return {
    userTurns: state?.userTurns ?? 0,
    answerTurns: state?.answerTurns ?? 0,
    answerChars: (state?.answerText || "").length,
    stopVisible: Boolean(state?.stopVisible),
    editorEmpty: Boolean(state?.editorEmpty),
    title: state?.title ?? "",
    pageError: state?.pageError ?? null,
    lastProgressAgoMs: Math.max(0, lastProgressAgoMs ?? 0),
  };
}

// D5 fix (2026-11-26): whether the page shows a positive completion
// signal. For providers that require one, the field must be literally
// true. For the rest, a missing field counts as "done" ONLY when nothing
// is pending: the real Gemini adapter reports null exactly when
// pendingCount is 0 and no actions element exists, so a null seen together
// with pending nodes in flight must not count as a completion signal. The
// old loop masked this because a present pendingCount also held `settled`
// false; with that presence refresh removed (see waitForCompletion), the
// null-with-pending shape would otherwise complete a still-streaming turn.
function isActionsDone(state, requiresActions) {
  if (requiresActions) return state?.answerActionsVisible === true;
  if (state?.answerActionsVisible === true) return true;
  if (state?.answerActionsVisible === null || state?.answerActionsVisible === undefined) {
    return !(Number.isInteger(state?.pendingCount) && state.pendingCount > 0);
  }
  return false;
}

const anchorTargetByBrowser = new Map();
const anchorCreationByBrowser = new Map();

// D7: the interstitial detector is the adapter's own pattern —
// turnChallengeTitlePattern first, then challengeTitlePattern. The literal
// below is only the fallback this file already used in waitForEditor and
// waitForCompletion; it is not a second detector.
const FALLBACK_CHALLENGE_PATTERN = /please wait|just a moment|checking your browser|verify you are human|security check|unusual traffic|cloudflare|请稍候|正在确认您是真人|人机验证/i;

export function challengePatternFor(adapter) {
  return adapter?.turnChallengeTitlePattern || adapter?.challengeTitlePattern || FALLBACK_CHALLENGE_PATTERN;
}

const FALLBACK_LIMITS_PATTERN = /查看服务使用限制|service usage limit/i;

// D15: same convention as challengePatternFor — the adapter may carry its own
// usage-limits title pattern; otherwise the observed Gemini title is the
// fallback. A limits page is provider-account state, not a transient: it has
// no composer editor, so waitForEditor must fail fast on it.
export function limitsPatternFor(adapter) {
  return adapter?.limitsTitlePattern || FALLBACK_LIMITS_PATTERN;
}

// D7: same challenged condition waitForCompletion already used: the adapter
// reports a challenge (password field or challenge title) and no composer
// is usable on the page. A page with a live editor is not challenged even
// if its title happens to match.
export function isChallengedState(state, adapter) {
  if (!state || typeof state !== "object") return false;
  const composerReady = (state.editorEmpty !== null && state.editorEmpty !== undefined) ||
    Boolean(state.hasProseMirror);
  return (Boolean(state.hasChallenge) || challengePatternFor(adapter).test(state.title || "")) &&
    !composerReady;
}

// D7: park a challenged tab on about:blank so a retry never inherits the
// interstitial page (the blank tab no longer matches the conversation URL,
// so the next read/ask opens a fresh tab). Best-effort: a failed navigate
// must not mask the human_verification_required report it accompanies.
export async function parkChallengedTab(cdp, sessionId) {
  if (!cdp || typeof cdp.send !== "function" || typeof sessionId !== "string" || !sessionId) {
    return { parked: false, reason: "invalid_args" };
  }
  try {
    await cdp.send("Page.navigate", { url: "about:blank" }, sessionId);
    return { parked: true, url: "about:blank" };
  } catch {
    return { parked: false, reason: "navigate_failed" };
  }
}

// D8: activate the TAB (Target.activateTarget) so a throttled/frozen
// background tab can be read. This deliberately does NOT call
// Page.bringToFront: per the chrome-devtools-mcp N2 semantics, tab
// activation and window focus are different things, and whether Chrome
// also raises the window when a tab is activated is UNVERIFIED on Windows
// (see the note in src/browser/launch.js) — do not claim background mode
// is preserved until that is checked live.
export async function activateTab(cdp, targetId, { timeoutMs = 15000 } = {}) {
  if (!cdp || typeof cdp.send !== "function") {
    throw new WfaError("CDP_REQUIRED", "A CDP client is required to activate a tab");
  }
  if (typeof targetId !== "string" || !targetId) {
    throw new WfaError("TARGET_ID_REQUIRED", "A targetId is required to activate a tab");
  }
  await cdp.send(
    "Target.activateTarget",
    { targetId },
    undefined,
    { timeoutMs },
  );
  return { targetId, activated: true };
}

export async function listPageTargets(cdp) {
  if (!cdp || typeof cdp.send !== "function") {
    throw new WfaError("CDP_REQUIRED", "A CDP client is required to list page targets");
  }
  const result = await cdp.send("Target.getTargets", {});
  if (!Array.isArray(result?.targetInfos)) {
    throw new WfaError("TARGET_LIST_FAILED", "Target.getTargets did not return targetInfos");
  }
  return result.targetInfos.filter((target) =>
    target && target.type === "page" && typeof target.targetId === "string"
  );
}

export async function ensureAnchorTab(cdp) {
  if (!cdp || typeof cdp.send !== "function") {
    throw new WfaError("CDP_REQUIRED", "A CDP client is required to ensure the anchor tab");
  }

  const browserKey = typeof cdp.wsUrl === "string" && cdp.wsUrl ? cdp.wsUrl : null;
  const ensure = async () => {
    const pageTargets = await listPageTargets(cdp);
    if (browserKey) {
      const knownTargetId = anchorTargetByBrowser.get(browserKey);
      if (knownTargetId && pageTargets.some((target) => target.targetId === knownTargetId)) {
        return { targetId: knownTargetId, created: false };
      }
      if (knownTargetId) anchorTargetByBrowser.delete(browserKey);
    }

    // An existing page is retained as the anchor; never navigate or activate it.
    // Only an empty page-target set causes creation of a new about:blank target.
    if (pageTargets.length > 0) {
      const targetId = pageTargets[0].targetId;
      if (browserKey) anchorTargetByBrowser.set(browserKey, targetId);
      return { targetId, created: false };
    }

    const created = await cdp.send(
      "Target.createTarget",
      { url: "about:blank", background: true },
      undefined,
      { timeoutMs: 15000 },
    );
    if (!created?.targetId) {
      throw new WfaError("ANCHOR_TARGET_CREATE_FAILED", "Target.createTarget did not return an anchor targetId");
    }
    if (browserKey) anchorTargetByBrowser.set(browserKey, created.targetId);
    return { targetId: created.targetId, created: true };
  };

  if (!browserKey) return ensure();
  const pending = anchorCreationByBrowser.get(browserKey);
  if (pending) return pending;

  const promise = ensure();
  anchorCreationByBrowser.set(browserKey, promise);
  try {
    return await promise;
  } finally {
    if (anchorCreationByBrowser.get(browserKey) === promise) {
      anchorCreationByBrowser.delete(browserKey);
    }
  }
}

export async function attachTab(cdp, targetId, { timeoutMs = 60000, hostTimezone } = {}) {
  if (!cdp || typeof cdp.send !== "function") {
    throw new WfaError("CDP_REQUIRED", "A CDP client is required to attach a tab");
  }
  if (typeof targetId !== "string" || !targetId) {
    throw new WfaError("TARGET_ID_REQUIRED", "A targetId is required to attach a tab");
  }

  const attachResult = await cdp.send(
    "Target.attachToTarget",
    { targetId, flatten: true },
    undefined,
    { timeoutMs },
  );
  if (!attachResult?.sessionId) {
    throw new WfaError("ATTACH_FAILED", `Target.attachToTarget failed to return sessionId for ${targetId}`);
  }
  const { sessionId } = attachResult;

  await cdp.send("Page.enable", {}, sessionId);
  // Runtime.evaluate works without subscribing to the Runtime event domain.
  // F13 (requirements §三.4): auto-detect the host timezone and skip the
  // override when the host already runs Asia/Tokyo — forcing it is one
  // more observable fingerprint on a host that already matches. Any
  // other host timezone still gets the override, so the page always
  // sees Asia/Tokyo. `hostTimezone` is injectable for tests; live it
  // comes from Intl (the OS timezone).
  const hostTz = resolveHostTimezone(hostTimezone);
  const timezoneOverridden = shouldOverrideTimezone(hostTz, TARGET_TIMEZONE);
  if (timezoneOverridden) {
    await cdp.send("Emulation.setTimezoneOverride", { timezoneId: TARGET_TIMEZONE }, sessionId);
  }
  // R15 item 1 (2026-11-27, D3 submit-ignored root cause): make the
  // page behave as focused from attach time. Tabs are created in the
  // default `background` mode (window parked off-screen, never the OS
  // foreground window), so without this the page runs unfocused — and
  // an unfocused page swallows both submit inputs: the trusted CDP
  // mouse click on the send button and the Enter key dispatch both
  // no-op (R14 REPORT-bbb13227.md: 3x send_unconfirmed, editor still
  // holding the prompt, clickMechanism=trusted, submitAttempts=[click,
  // enter-fallback]), while Runtime.evaluate probes, Input.insertText
  // and a JS .click() keep working on the same tab (the Gemini Task
  // switch applied via JS click in every one of those runs). The
  // discriminating variable is focus, not visibility: R14 C1/C2 had
  // visibilityState="visible" and still failed, and the same Chrome
  // process ran neon to `completed` twice — neon carries this exact
  // emulation on its attach path (D8, commit 8fdb215, an ancestor of
  // neon only; muse's lineage split before it and never got it).
  // Best-effort: an old Chrome without the domain method must not
  // fail the attach — the submit then degrades to the old behaviour
  // instead of breaking tab creation. Reported as `focusEmulation`
  // so the engine and the live verification can observe it.
  let focusEmulation = false;
  try {
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId);
    focusEmulation = true;
  } catch {
    focusEmulation = false;
  }
  return { targetId, sessionId, hostTimezone: hostTz, timezoneOverridden, focusEmulation };
}

export async function openTab(cdp, url, { timeoutMs = 60000, hostTimezone, onAttached } = {}) {
  const targetResult = await cdp.send(
    "Target.createTarget",
    { url: "about:blank", background: true },
    undefined,
    { timeoutMs },
  );
  if (!targetResult?.targetId) {
    throw new WfaError("TARGET_CREATE_FAILED", "Target.createTarget failed to return a targetId");
  }
  const { targetId } = targetResult;

  const tab = await attachTab(cdp, targetId, { timeoutMs, hostTimezone });
  // Round 71: optional attach hook — runs after the session exists and
  // before the first navigation, so a listener (e.g. the passive 429
  // monitor) sees the initial document request. Best-effort: a hook
  // failure never fails the tab open; the caller owns its own errors.
  if (typeof onAttached === "function") {
    try {
      await onAttached(tab);
    } catch {}
  }
  if (url) {
    await cdp.send("Page.navigate", { url }, tab.sessionId);
  }
  return tab;
}

// Round 65 (F10): opt-in input-event trace for the work tab.
//
// Rounds 56 and 64 never obtained event-level samples (per-char
// keydown, mouse trajectory) because the only listener anyone attached
// was the LOCAL VERIFIER's own probe script — it enumerated sessions
// before the work tab existed and attached to anchor/about:blank
// sessions, never the work tab. There was no product code that injected
// a listener at all (no Page.addScriptToEvaluateOnNewDocument and no
// __wfaInputLog anywhere in src/ or tests/).
//
// The fix: install the listener on the work tab's session right after
// openTab returns (the session exists before navigation), via
// Page.addScriptToEvaluateOnNewDocument (runs on every new document in
// this target, including the provider page after navigation) plus a
// Runtime.evaluate on the current document (covers the already-loaded
// page). The engine gates this on WFA_INPUT_TRACE=1 (or deps.inputTrace)
// and reads the log back after submit into the turn evidence; it is
// diagnostic only, best-effort, and zero-impact when off. It is NOT
// installed in attachTab — that serves every tab (anchor, cleanup,
// login, read) and injecting into all of them would be wrong.
const INPUT_TRACE_CAP = 500;
const INPUT_TRACE_SCRIPT = `(() => {
  if (window.__wfaInputLog) return "already-installed";
  const log = { keydown: [], mousemove: [], mousedown: [], mouseup: [], installedAt: Date.now() };
  window.__wfaInputLog = log;
  const push = (kind, entry) => { const arr = log[kind]; if (arr.length < ${INPUT_TRACE_CAP}) arr.push(entry); };
  let moveCount = 0;
  window.addEventListener("keydown", (event) => push("keydown", { t: Date.now(), key: event.key, code: event.code }), true);
  window.addEventListener("mousemove", (event) => {
    // Sampled 1-in-5: raw mousemove fires far more often than any
    // other event, and the 500-entry cap must span the whole turn,
    // not just the first mouse move.
    moveCount += 1;
    if (moveCount % 5 === 0) push("mousemove", { t: Date.now(), x: event.clientX, y: event.clientY });
  }, true);
  window.addEventListener("mousedown", (event) => push("mousedown", { t: Date.now(), x: event.clientX, y: event.clientY, button: event.button }), true);
  window.addEventListener("mouseup", (event) => push("mouseup", { t: Date.now(), x: event.clientX, y: event.clientY, button: event.button }), true);
  return "installed";
})()`;

export async function installInputTrace(cdp, sessionId) {
  let installed = false;
  try {
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: INPUT_TRACE_SCRIPT }, sessionId);
    installed = true;
  } catch {}
  try {
    await cdp.send("Runtime.evaluate", { expression: INPUT_TRACE_SCRIPT, returnByValue: true }, sessionId);
    installed = true;
  } catch {}
  return installed;
}

export async function readInputTrace(cdp, sessionId) {
  try {
    const res = await cdp.send("Runtime.evaluate", {
      expression: "window.__wfaInputLog ?? null",
      returnByValue: true,
    }, sessionId);
    const log = res?.result?.value;
    if (!log || typeof log !== "object") return null;
    const arrays = {
      keydown: Array.isArray(log.keydown) ? log.keydown : [],
      mousemove: Array.isArray(log.mousemove) ? log.mousemove : [],
      mousedown: Array.isArray(log.mousedown) ? log.mousedown : [],
      mouseup: Array.isArray(log.mouseup) ? log.mouseup : [],
    };
    // Evidence stays compact: the mouse path keeps its first and last
    // 100 samples (enough to see whether the trajectory moved), the
    // low-frequency kinds are kept whole.
    const moves = arrays.mousemove;
    const mousemove = moves.length > 200
      ? [...moves.slice(0, 100), ...moves.slice(-100)]
      : moves;
    return {
      counts: {
        keydown: arrays.keydown.length,
        mousemove: arrays.mousemove.length,
        mousedown: arrays.mousedown.length,
        mouseup: arrays.mouseup.length,
      },
      keydown: arrays.keydown,
      mousedown: arrays.mousedown,
      mouseup: arrays.mouseup,
      mousemove,
      ...(moves.length > 200 ? { mousemoveTruncated: true } : {}),
    };
  } catch {
    return null;
  }
}

// Round 71 (neon patches 35–39): enable provider-native Temporary Chat
// on the work tab — a one-shot turn that leaves no conversation behind.
// The adapter locates the toolbar button first; when it reports a
// visible rect, the button is pressed with a trusted click
// (dispatchTrustedClick, isTrusted: true — the same primitive the
// Gemini mode switch and upload trigger use), never with a synthetic
// in-page .click(). The in-page enable JS is only the fallback when
// no rect is available. Returns { applied, clickPath } where clickPath
// is "already_active" | "trusted" | "fallback_dom_click" (null when
// nothing applied). Best-effort like the other driver helpers: a
// missing button is { applied: false }, never a throw — the engine
// treats it as "temp chat not applied" and the turn proceeds normally.
// clickFn is injectable for tests; production always passes the
// trusted-click primitive.
export async function enableTempChat(cdp, sessionId, adapter, {
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  signal,
  clickFn = null,
} = {}) {
  if (signal?.aborted) {
    const err = new Error("Operation cancelled");
    err.code = "CANCELLED";
    throw err;
  }
  if (typeof adapter?.buildLocateTempChatButtonJs === "function") {
    try {
      const locRes = await cdp.send("Runtime.evaluate", {
        expression: adapter.buildLocateTempChatButtonJs(),
        returnByValue: true,
      }, sessionId);
      const loc = locRes?.result?.value;
      if (loc?.found && loc?.active) {
        return { applied: true, clickPath: "already_active" };
      }
      if (loc?.found && Number.isFinite(loc.x) && Number.isFinite(loc.y)) {
        const click = clickFn || dispatchTrustedClick;
        await click(cdp, sessionId, { x: loc.x, y: loc.y }, { sleep });
        await sleep(200);
        return { applied: true, clickPath: "trusted" };
      }
    } catch {}
  }
  if (typeof adapter?.buildEnableTempChatJs === "function") {
    try {
      const res = await cdp.send("Runtime.evaluate", {
        expression: adapter.buildEnableTempChatJs(),
        returnByValue: true,
      }, sessionId);
      const val = res?.result?.value;
      if (val?.applied) {
        return { applied: true, clickPath: val.alreadyActive ? "already_active" : "fallback_dom_click" };
      }
    } catch {}
  }
  return { applied: false, clickPath: null };
}

export async function waitForEditor(cdp, sessionId, adapter, {
  timeoutMs = 60000,
  pollIntervalMs = 200,
  loginSettleMs = 2000,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  signal,
} = {}) {
  const startTime = now();
  const expression = `(() => {
    const el = document.querySelector(${JSON.stringify(adapter.editorSelector)});
    const bodyText = (document.body && (document.body.innerText || document.body.textContent) || "").trim();
    const hasPassword = Boolean(document.querySelector('input[type="password"]'));
    return {
      found: Boolean(el),
      title: document.title || "",
      url: typeof location !== "undefined" && typeof location.href === "string" ? location.href : "",
      hasPassword,
      bodyLength: bodyText.length,
      emptyBody: bodyText.length === 0,
    };
  })()`;

  let lastTitle = "";
  let lastUrl = "";
  let lastBodyLength = 0;
  let lastHasPassword = false;
  let consecutiveChallenged = 0;
  let consecutiveLimits = 0;
  let consecutiveRestricted = 0;
  let consecutiveLoggedOut = 0;
  let lastLoggedOut = false;

  const challengePattern = challengePatternFor(adapter);
  // D15: the provider usage-limits page (observed: Gemini "查看服务使用限制").
  // Same 2-consecutive-poll threshold as the D7 challenge check.
  const limitsPattern = limitsPatternFor(adapter);
  // Neon hotfix alignment (D7): a Google /sorry redirect carries no
  // challenge title, so the title pattern alone never fires on it — the
  // URL is the signal. Same park, same HUMAN_VERIFICATION_REQUIRED error.
  const sorryUrlPattern = /\/sorry(?:\/|$|\?)/i;
  // F14 (round 59): an account-restriction redirect (observed live: Gemini
  // app → myaccount.google.com/restrictions/280, round-56 D9 probe).
  // Same convention as the /sorry pattern — the URL is the signal.
  const restrictionUrlPattern = /myaccount\.google\.com\/restrictions(?:\/|$|\?)/i;

  while (now() - startTime < timeoutMs) {
    if (signal?.aborted) {
      const err = new Error("Operation cancelled");
      err.code = "CANCELLED";
      throw err;
    }
    try {
      // F13: DOM probes run in an isolated world where possible
      // (evaluatePage falls back to the main world transparently).
      const res = await evaluatePage(cdp, sessionId, {
        expression,
        returnByValue: true,
      });

      const val = res?.result?.value;
      if (val) {
        if (typeof val.title === "string") {
          lastTitle = val.title;
        }
        if (typeof val.url === "string") {
          lastUrl = val.url;
        }
        if (typeof val.bodyLength === "number") {
          lastBodyLength = val.bodyLength;
        }
        if (val.found) {
          return true;
        }

        const titleMatches = challengePattern.test(val.title || "");
        const urlMatches = sorryUrlPattern.test(val.url || "");
        const hasPassword = Boolean(val.hasPassword);

        lastHasPassword = hasPassword;

        const isPollChallenged = hasPassword || titleMatches || urlMatches;
        if (isPollChallenged) {
          consecutiveChallenged += 1;
          if (consecutiveChallenged >= 2) {
            // D7: park the challenged tab before reporting, so a retry
            // opens a fresh tab instead of inheriting the interstitial.
            const park = await parkChallengedTab(cdp, sessionId);
            const err = new WfaError(
              "HUMAN_VERIFICATION_REQUIRED",
              `Human verification required for ${adapter.id} (title: "${lastTitle}")`,
              { details: { title: lastTitle, url: lastUrl, adapter: adapter.id, challenge: true, bodyLength: lastBodyLength, parked: park.parked } }
            );
            err.title = lastTitle;
            err.url = lastUrl;
            throw err;
          }
        } else {
          consecutiveChallenged = 0;
        }

        // F14 (round 59): an account-restriction redirect (observed live:
        // Gemini app → myaccount.google.com/restrictions/280, round-56 D9
        // probe). The URL is the signal — the restrictions page title ALSO
        // matches the limits pattern ("查看服务使用限制"), so this check
        // must run BEFORE the limits check or the redirect would be
        // misreported as a usage-limits page. Same 2-consecutive-poll +
        // non-empty-body discipline as D15; a page with a live editor
        // already returned above. Persistent account state, not something
        // a retry should re-inherit — provider_restricted is deliberately
        // absent from FANOUT_RETRYABLE_REASONS, like provider_limits_page.
        if (restrictionUrlPattern.test(val.url || "") && lastBodyLength > 0) {
          consecutiveRestricted += 1;
          if (consecutiveRestricted >= 2) {
            const err = new WfaError(
              "PROVIDER_RESTRICTED",
              `Provider account restricted for ${adapter.id} (title: "${lastTitle}", url: "${lastUrl}")`,
              { details: { title: lastTitle, url: lastUrl, adapter: adapter.id, signal: "account_restriction", bodyLength: lastBodyLength } }
            );
            err.title = lastTitle;
            err.url = lastUrl;
            throw err;
          }
        } else {
          consecutiveRestricted = 0;
        }

        // D15: a settled usage-limits page has no composer editor and never
        // gains one — fail fast instead of burning the whole timeout. The
        // title must match on consecutive polls AND the body must be
        // non-empty, so a page still loading (blank body, transient title)
        // never triggers; a page with a live editor already returned above.
        // No park: the turn never reached submit, so runCdpTurn's finally
        // closes this work tab; and a limits page is persistent account
        // state, not something a retry should re-inherit — the reason is
        // deliberately absent from FANOUT_RETRYABLE_REASONS.
        if (limitsPattern.test(val.title || "") && lastBodyLength > 0) {
          consecutiveLimits += 1;
          if (consecutiveLimits >= 2) {
            const err = new WfaError(
              "PROVIDER_LIMITS_PAGE",
              `Provider usage-limits page for ${adapter.id} (title: "${lastTitle}")`,
              { details: { title: lastTitle, url: lastUrl, adapter: adapter.id, signal: "usage_limits", limitsPage: true, bodyLength: lastBodyLength } }
            );
            err.title = lastTitle;
            err.url = lastUrl;
            throw err;
          }
        } else {
          consecutiveLimits = 0;
        }

        // Round 75: login-wall fast-fail. The engine's loggedOut check
        // (cdp-engine.js) only runs after the editor is found, so on a
        // logged-out page waitForEditor burns the whole hardTimeoutMs
        // (900 s, round-74 report §4.2) and fails EDITOR_NOT_FOUND —
        // the loggedOut check is never reached. Reuse the adapter's own
        // loggedOut computation — evaluate its buildReadStateJs
        // expression and read the loggedOut field — not a second
        // detector. Deliberately NOT readTurnState: that helper parks
        // a challenged tab as a side effect, and parking inside this
        // loop would blank the page before the challenge check above
        // reaches its 2-poll threshold. Runs AFTER the
        // challenge/restriction/limits checks so those keep their
        // existing reasons, and only on a poll that matched none of
        // them; armed only after loginSettleMs so a slow-mounting
        // editor never false-positives on a transient loggedOut
        // reading. Adapters without buildReadStateJs (test legacy
        // adapters) keep the old behaviour — no login probe, no
        // fast-fail.
        if (
          !isPollChallenged &&
          !restrictionUrlPattern.test(val.url || "") &&
          !limitsPattern.test(val.title || "") &&
          now() - startTime >= loginSettleMs &&
          typeof adapter?.buildReadStateJs === "function"
        ) {
          let isLoggedOut = false;
          try {
            const stateRes = await evaluatePage(cdp, sessionId, {
              expression: adapter.buildReadStateJs(),
              returnByValue: true,
            });
            const rawState = stateRes?.result?.value;
            const parsedState = typeof rawState === "string" ? JSON.parse(rawState) : rawState;
            isLoggedOut = parsedState?.loggedOut === true && parsedState?.hasChallenge !== true;
          } catch {}
          if (isLoggedOut) {
            consecutiveLoggedOut += 1;
            lastLoggedOut = true;
            if (consecutiveLoggedOut >= 2) {
              const err = new WfaError(
                "LOGIN_REQUIRED",
                `Login required for ${adapter.id} (title: "${lastTitle}")`,
                { details: { title: lastTitle, url: lastUrl, adapter: adapter.id, loggedOut: true, bodyLength: lastBodyLength } }
              );
              err.title = lastTitle;
              err.url = lastUrl;
              throw err;
            }
          } else {
            consecutiveLoggedOut = 0;
            lastLoggedOut = false;
          }
        }
      }
    } catch (err) {
      if (err?.code === "CDP_CLOSED" || err?.code === "CANCELLED" || err?.code === "HUMAN_VERIFICATION_REQUIRED" || err?.code === "PROVIDER_LIMITS_PAGE" || err?.code === "PROVIDER_RESTRICTED" || err?.code === "LOGIN_REQUIRED") throw err;
    }
    await sleep(pollIntervalMs);
  }

  const isChallenge = Boolean(lastHasPassword || challengePattern.test(lastTitle) || sorryUrlPattern.test(lastUrl));

  if (isChallenge) {
    // D7: park the challenged tab before reporting, so a retry opens a
    // fresh tab instead of inheriting the interstitial.
    const park = await parkChallengedTab(cdp, sessionId);
    const err = new WfaError(
      "HUMAN_VERIFICATION_REQUIRED",
      `Human verification required for ${adapter.id} (title: "${lastTitle}")`,
      { details: { title: lastTitle, url: lastUrl, adapter: adapter.id, challenge: true, bodyLength: lastBodyLength, parked: park.parked } }
    );
    err.title = lastTitle;
    err.url = lastUrl;
    throw err;
  }

  // F14: same D7 precedent as the challenge check above — a restrictions URL
  // observed when the loop ends is a navigation fact, not a transient
  // title, so it is reported as a restriction rather than EDITOR_NOT_FOUND.
  // (The limits title deliberately has no timeout-path check: D15 requires
  // a settled non-empty body, and an unsettled page must stay EDITOR_NOT_FOUND.)
  if (restrictionUrlPattern.test(lastUrl)) {
    const err = new WfaError(
      "PROVIDER_RESTRICTED",
      `Provider account restricted for ${adapter.id} (title: "${lastTitle}", url: "${lastUrl}")`,
      { details: { title: lastTitle, url: lastUrl, adapter: adapter.id, signal: "account_restriction", bodyLength: lastBodyLength } }
    );
    err.title = lastTitle;
    err.url = lastUrl;
    throw err;
  }

  // Round 75: same backstop as the restriction check above — a page
  // that reported loggedOut on a settled poll when the loop ended is
  // a login wall, not a missing editor. Only reachable when the
  // in-loop counter never reached 2 (a flapping loggedOut signal);
  // the common path throws from inside the loop long before the
  // timeout.
  if (lastLoggedOut) {
    const err = new WfaError(
      "LOGIN_REQUIRED",
      `Login required for ${adapter.id} (title: "${lastTitle}")`,
      { details: { title: lastTitle, url: lastUrl, adapter: adapter.id, loggedOut: true, bodyLength: lastBodyLength } }
    );
    err.title = lastTitle;
    err.url = lastUrl;
    throw err;
  }

  const err = new WfaError(
    "EDITOR_NOT_FOUND",
    `Editor not found within ${timeoutMs}ms for ${adapter.id} (title: "${lastTitle}")`,
    { details: { title: lastTitle, adapter: adapter.id } }
  );
  err.title = lastTitle;
  throw err;
}

export async function waitForComposerReady(cdp, sessionId, adapter, {
  timeoutMs = 15000,
  pollIntervalMs = 200,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  signal,
} = {}) {
  const startTime = now();
  const expression = `(() => {
    const editor = document.querySelector(${JSON.stringify(adapter.editorSelector)});
    const tagName = String((editor && editor.tagName) || "").toLowerCase();
    const isFormControl = tagName === "textarea" || tagName === "input";
    const editorEditable = Boolean(editor && !editor.disabled && !editor.readOnly && (
      editor.isContentEditable || (typeof editor.getAttribute === "function" && editor.getAttribute("contenteditable") === "true") || isFormControl
    ));
    const isVisible = (el) => {
      if (!el || !el.isConnected) return false;
      const style = window.getComputedStyle(el);
      if (!style || style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
      const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
      return Boolean(rect && rect.width > 0 && rect.height > 0);
    };
    const editorVisible = isVisible(editor);
    const editorRaw = !editor
      ? null
      : (typeof editor.value === "string"
        ? editor.value
        : (typeof editor.innerText === "string"
          ? editor.innerText
          : (typeof editor.textContent === "string" ? editor.textContent : null)));
    const editorChars = typeof editorRaw === "string" ? editorRaw.trim().length : -1;
    const stopSelector = ${JSON.stringify(adapter.stopSelector || "")};
    const stopEls = stopSelector ? [...document.querySelectorAll(stopSelector)] : [];
    const stopActive = stopEls.some((el) =>
      Boolean(el) && !el.disabled && (typeof el.getAttribute !== "function" || el.getAttribute("aria-disabled") !== "true")
    );
    const ready = Boolean(editorEditable && editorVisible && !stopActive);
    return {
      ready,
      editorFound: Boolean(editor),
      editorEditable,
      editorVisible,
      editorChars,
      stopActive,
      stopMatched: stopActive,
    };
  })()`;

  let lastState = null;
  while (now() - startTime < timeoutMs) {
    if (signal?.aborted) {
      const err = new Error("Operation cancelled");
      err.code = "CANCELLED";
      throw err;
    }
    try {
      const remainingBefore = timeoutMs - (now() - startTime);
      const res = await evaluatePage(cdp, sessionId, {
        expression,
        returnByValue: true,
      }, { timeoutMs: Math.max(1, remainingBefore) });
      const value = res?.result?.value;
      if (value && typeof value === "object") {
        lastState = value;
        if (value.ready === true) {
          if (now() - startTime < timeoutMs) {
            return { ...value, ok: true, status: "ready", elapsedMs: now() - startTime };
          }
          break;
        }
      }
    } catch (err) {
      if (err?.code === "CDP_CLOSED" || err?.code === "CANCELLED") throw err;
    }
    const remainingMs = timeoutMs - (now() - startTime);
    if (remainingMs <= 0) break;
    await sleep(Math.min(pollIntervalMs, remainingMs));
  }

  return {
    ...(lastState || {}),
    ok: false,
    status: "needs_human",
    reason: lastState?.stopActive ? "composer_stop_state" : "composer_not_ready_timeout",
    elapsedMs: now() - startTime,
  };
}

export function normalizePromptText(str) {
  return String(str ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\u00a0/g, " ")
    .replace(/\u200b/g, "")
    // R45/item 1 — per-line trailing whitespace is typing noise: a
    // trailing run of spaces/tabs (including a space-only "blank" line)
    // never survives a round-trip through the composer, so strip it
    // per line. Leading whitespace is untouched — code indentation
    // still has to match exactly (see the W1 tests).
    .replace(/[ \t]+$/gm, "")
    // R45/item 1 — linkification: ProseMirror may insert a line break
    // immediately before a pasted/typed URL when it linkifies it, so a
    // run of line breaks (and surrounding spaces) before http(s):// is
    // the same text as a single space there. Collapse the whole run so
    // both shapes canonicalise identically; a URL on its own line at
    // the very start has nothing before it and is unaffected.
    .replace(/(?:[ \t]*\n)+[ \t]*(?=https?:\/\/)/gi, " ")
    .trim();
}

export function foldEditorLines(str) {
  return String(str ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .replace(/^\n+|\n+$/g, "");
}

export function isPromptTextMatch(expected, observed) {
  const a = foldEditorLines(normalizePromptText(expected));
  const b = foldEditorLines(normalizePromptText(observed));
  return a === b;
}

// R45/item 1 — describe a prompt read-back mismatch on the FOLDED
// (canonical) forms, so a real truncation is distinguishable from the
// whitespace/linkification differences the match now tolerates: the
// folded lengths, the offset of the first differing character (the
// length of the shorter side when one is a prefix of the other), and a
// short fragment around the diff on each side. Fragments are bounded
// (20 chars either side) so the error never carries the whole prompt.
export function describePromptMismatch(expected, observed) {
  const foldedExpected = foldEditorLines(normalizePromptText(expected));
  const foldedObserved = foldEditorLines(normalizePromptText(observed));
  const minLen = Math.min(foldedExpected.length, foldedObserved.length);
  let firstDiffOffset = 0;
  while (firstDiffOffset < minLen && foldedExpected[firstDiffOffset] === foldedObserved[firstDiffOffset]) {
    firstDiffOffset += 1;
  }
  const fragment = (s) => s.slice(Math.max(0, firstDiffOffset - 20), firstDiffOffset + 20);
  return {
    foldedExpectedLength: foldedExpected.length,
    foldedObservedLength: foldedObserved.length,
    firstDiffOffset,
    expectedFragment: fragment(foldedExpected),
    observedFragment: fragment(foldedObserved),
  };
}

function promptMismatchError(adapter, expected, observed) {
  const normObserved = normalizePromptText(observed);
  const normExpected = normalizePromptText(expected);
  const d = describePromptMismatch(expected, observed);
  return new WfaError(
    "PROMPT_NOT_TYPED",
    `Prompt text mismatch in editor for ${adapter.id} (observed length ${normObserved.length}, expected ${normExpected.length}; folded observed length ${d.foldedObservedLength}, folded expected length ${d.foldedExpectedLength}, first diff at offset ${d.firstDiffOffset}: expected ${JSON.stringify(d.expectedFragment)} vs observed ${JSON.stringify(d.observedFragment)})`,
    { details: {
      foldedObservedLength: d.foldedObservedLength,
      foldedExpectedLength: d.foldedExpectedLength,
      firstDiffOffset: d.firstDiffOffset,
      expectedFragment: d.expectedFragment,
      observedFragment: d.observedFragment,
    } }
  );
}

// R45/item 1 — page JS that empties the composer after a failed type:
// editable editors get select-all + execCommand("delete") (the
// ProseMirror-safe way to clear), with a plain textContent/innerText
// clear as fallback when the command is unavailable or leaves text;
// value editors get the native setter to "" plus an `input` event, the
// same mechanism typePrompt's value branch uses to set text.
export function buildClearEditorJs(adapter, kind) {
  const selector = JSON.stringify(adapter?.editorSelector);
  if (kind === "value") {
    return `(() => {
  // __wfaClearEditor__
  const el = document.querySelector(${selector});
  if (!el) return false;
  try {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    setter.call(el, "");
  } catch { try { el.value = ""; } catch {} }
  try { el.dispatchEvent(new Event("input", { bubbles: true })); } catch {}
  return (el.value || "") === "";
})()`;
  }
  return `(() => {
  // __wfaClearEditor__
  const el = document.querySelector(${selector});
  if (!el) return false;
  try { el.focus(); } catch {}
  try {
    const r = document.createRange();
    r.selectNodeContents(el);
    const s = getSelection();
    s.removeAllRanges();
    s.addRange(r);
    if (typeof document.execCommand === "function" && document.execCommand("delete")) {
      const left = el.innerText || el.textContent || "";
      if (left.replace(/[\\s\\u00a0\\u200b]/g, "").length === 0) return true;
    }
  } catch {}
  try { el.textContent = ""; } catch {}
  try { el.innerText = ""; } catch {}
  const left = el.innerText || el.textContent || "";
  return left.replace(/[\\s\\u00a0\\u200b]/g, "").length === 0;
})()`;
}

// R45/item 1 — clear the editor after a failed type, best-effort only:
// a clear failure never replaces (or masks) the original
// PROMPT_NOT_TYPED error, and an unknown editor kind is not cleared.
async function clearEditorBestEffort(cdp, sessionId, adapter, kind) {
  if (kind !== "editable" && kind !== "value") return false;
  try {
    const res = await cdp.send("Runtime.evaluate", {
      expression: buildClearEditorJs(adapter, kind),
      returnByValue: true,
    }, sessionId);
    return res?.result?.value === true;
  } catch {
    return false;
  }
}

export async function typePrompt(cdp, sessionId, adapter, text, {
  // F10: humanized per-keystroke typing is OPT-IN (backlog: "optional")
  // and SHORT inputs only — a long prompt at ~100 ms/char would take
  // minutes. Enable per call (`humanizedTyping: true`) or for the whole
  // process (`WFA_HUMANIZED_TYPING=1`); anything longer than
  // `humanizedTypingMaxChars` silently uses the bulk path below.
  // Default off: the bulk Input.insertText / native-setter paths are
  // the proven ones (D3 input registration), and humanized typing is
  // a stealth option, not the verified default.
  humanizedTyping,
  humanizedTypingMaxChars = 200,
  random = Math.random,
  sleep,
} = {}) {
  if (typeof text !== "string" || text.length === 0) {
    const err = new WfaError("PROMPT_NOT_TYPED", "Prompt text is empty or invalid");
    throw err;
  }
  const humanized = (humanizedTyping === true || process.env.WFA_HUMANIZED_TYPING === "1") &&
    text.length <= humanizedTypingMaxChars;
  const attemptOpts = { humanized, humanizedTypingMaxChars, random, sleep };
  try {
    return await typePromptOnce(cdp, sessionId, adapter, text, attemptOpts);
  } catch (err) {
    // R39/item 2 — one safe pre-submit retry on PROMPT_NOT_TYPED: the
    // prompt provably never reached the page (read-back mismatch before
    // any submit), so a retry cannot double-send (prompt_not_typed is in
    // FANOUT_RETRYABLE_REASONS for exactly this reason). The retry
    // re-runs the focus step, which selects all editor contents first,
    // so partial text from the failed attempt is replaced, not appended.
    // A second failure rethrows unchanged.
    if (err?.code === "PROMPT_NOT_TYPED") {
      return await typePromptOnce(cdp, sessionId, adapter, text, attemptOpts);
    }
    throw err;
  }
}

// R39/item 2 — a single typing attempt: focus (+ click-to-focus
// fallback), insert/setter, read-back. Split out of typePrompt so the
// wrapper above can retry it once on PROMPT_NOT_TYPED.
async function typePromptOnce(cdp, sessionId, adapter, text, {
  humanized,
  humanizedTypingMaxChars = 200,
  random = Math.random,
  sleep,
} = {}) {
  const focusExpr = `(() => {
    const el = document.querySelector(${JSON.stringify(adapter.editorSelector)});
    if (!el) return { kind: "none" };
    el.focus();
    // R39/item 2 — verify the focus actually landed: Input.insertText
    // inserts into the FOCUSED element, and a bare el.focus() that does
    // not land (ProseMirror after a re-render, a competing focus target)
    // makes insertText silently go nowhere — the R38 live
    // prompt_not_typed (observed 0, expected 33). Report focused + the
    // editor centre so the driver can click-to-focus as a fallback.
    const focused = document.activeElement === el;
    let rect = null;
    try {
      const r = el.getBoundingClientRect();
      if (r && r.width > 0 && r.height > 0) rect = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    } catch (e) {}
    const kind = ("value" in el) ? "value" : "editable";
    let replacedChars = 0;
    if (kind === "editable") {
      const rawText = el.innerText || el.textContent || "";
      const cleaned = rawText.replace(/[\\s\\u00a0\\u200b]/g, "");
      if (cleaned.length > 0) {
        replacedChars = rawText.length;
      }
      const r = document.createRange();
      r.selectNodeContents(el);
      const s = getSelection();
      s.removeAllRanges();
      s.addRange(r);
    } else if (kind === "value") {
      const val = el.value || "";
      const cleaned = val.replace(/[\\s\\u00a0\\u200b]/g, "");
      if (cleaned.length > 0) {
        replacedChars = val.length;
      }
    }
    return { kind, replacedChars, focused, rect };
  })()`;

  const focusRes = await cdp.send("Runtime.evaluate", {
    expression: focusExpr,
    returnByValue: true,
  }, sessionId);

  const val = focusRes?.result?.value;
  let kind = "none";
  let replacedChars = 0;
  if (val === true) {
    kind = "editable";
  } else if (val && typeof val === "object" && typeof val.kind === "string") {
    kind = val.kind;
    replacedChars = Number.isInteger(val.replacedChars) && val.replacedChars >= 0 ? val.replacedChars : 0;
  }

  if (!kind || kind === "none") {
    const err = new WfaError("EDITOR_NOT_FOUND", `Editor element not found for ${adapter.id}`);
    throw err;
  }

  // R39/item 2 — click-to-focus fallback: the page reported that
  // el.focus() did not land (focused === false; a missing field means an
  // older mock/page that does not report it — assume focused, no
  // behaviour change). A trusted click on the editor centre focuses
  // ProseMirror reliably where a bare focus() does not; focus is
  // re-checked afterwards. If focus still has not landed, fall through
  // — the insert + read-back below still decide with PROMPT_NOT_TYPED,
  // and the wrapper retries once.
  const focusReported = val && typeof val === "object" && typeof val.focused === "boolean";
  if (focusReported && val.focused === false) {
    const center = val.rect && Number.isFinite(val.rect.x) && Number.isFinite(val.rect.y) ? val.rect : null;
    if (center) {
      try {
        await dispatchTrustedClick(cdp, sessionId, center, { trajectory: "direct", random, ...(sleep ? { sleep } : {}) });
        const recheckRes = await cdp.send("Runtime.evaluate", {
          expression: `(() => {
            const el = document.querySelector(${JSON.stringify(adapter.editorSelector)});
            if (!el) return { focused: false };
            return { focused: document.activeElement === el };
          })()`,
          returnByValue: true,
        }, sessionId);
        const recheck = recheckRes?.result?.value;
        if (recheck && typeof recheck === "object" && recheck.focused === true) {
          // Focus landed via the click — insert below proceeds.
        }
      } catch {
        // Click failure is not fatal — insert + read-back still decide.
      }
    }
  }

  if (kind === "editable") {
    // F10: humanized key events instead of one bulk insertText.
    // The focus expression above already selected the old contents,
    // so the first keystroke replaces them like real typing. The
    // read-back comparison below is unchanged.
    if (humanized) {
      await typeHumanizedKeys(cdp, sessionId, text, { random, ...(sleep ? { sleep } : {}) });
    } else {
      await cdp.send("Input.insertText", { text }, sessionId);
    }

    // Read back and compare normalized text
    const readBackExpr = `(() => {
      const el = document.querySelector(${JSON.stringify(adapter.editorSelector)});
      if (!el) return null;
      return el.innerText || el.textContent || "";
    })()`;

    const readRes = await cdp.send("Runtime.evaluate", {
      expression: readBackExpr,
      returnByValue: true,
    }, sessionId);

    const observedText = readRes?.result?.value;
    if (!isPromptTextMatch(text, observedText)) {
      // R45/item 1 — clear the failed text so no residue pollutes the
      // next request; the clear is best-effort and never replaces this
      // error.
      await clearEditorBestEffort(cdp, sessionId, adapter, "editable");
      throw promptMismatchError(adapter, text, observedText);
    }

    return { typedChars: text.length, replacedChars, humanized };
  }

  if (kind === "value") {
    if (humanized) {
      // F10: same key-event path for textarea/input editors. The
      // focus expression only measured the old value, so select it
      // first — the first keystroke then replaces it. Read-back
      // compares the value the same normalized way as the editable
      // branch, instead of the setter's exact-equality check.
      const selectExpr = `(() => {
        const el = document.querySelector(${JSON.stringify(adapter.editorSelector)});
        if (!el) return false;
        el.focus();
        if (typeof el.setSelectionRange === "function") el.setSelectionRange(0, (el.value || "").length);
        return true;
      })()`;
      await cdp.send("Runtime.evaluate", {
        expression: selectExpr,
        returnByValue: true,
      }, sessionId);
      await typeHumanizedKeys(cdp, sessionId, text, { random, ...(sleep ? { sleep } : {}) });
      const valueReadBackExpr = `(() => {
        const el = document.querySelector(${JSON.stringify(adapter.editorSelector)});
        if (!el) return null;
        return el.value || "";
      })()`;
      const valueReadRes = await cdp.send("Runtime.evaluate", {
        expression: valueReadBackExpr,
        returnByValue: true,
      }, sessionId);
      if (!isPromptTextMatch(text, valueReadRes?.result?.value)) {
        await clearEditorBestEffort(cdp, sessionId, adapter, "value");
        throw promptMismatchError(adapter, text, valueReadRes?.result?.value);
      }
      return { typedChars: text.length, replacedChars, humanized };
    }
    const valueExpr = `(() => {
      const el = document.querySelector(${JSON.stringify(adapter.editorSelector)});
      if (!el) return false;
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
      setter.call(el, ${JSON.stringify(text)});
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return el.value === ${JSON.stringify(text)};
    })()`;

    const valRes = await cdp.send("Runtime.evaluate", {
      expression: valueExpr,
      returnByValue: true,
    }, sessionId);

    if (!valRes?.result?.value) {
      // R45/item 1 — the setter reported failure; read back whatever
      // value stuck so the error can carry the same folded lengths +
      // first-diff diagnosis as the mismatch branches, then clear the
      // editor so no residue pollutes the next request.
      let stuckValue = null;
      try {
        const stuckRes = await cdp.send("Runtime.evaluate", {
          expression: `(() => { const el = document.querySelector(${JSON.stringify(adapter.editorSelector)}); if (!el) return null; return el.value || ""; })()`,
          returnByValue: true,
        }, sessionId);
        if (typeof stuckRes?.result?.value === "string") stuckValue = stuckRes.result.value;
      } catch {}
      await clearEditorBestEffort(cdp, sessionId, adapter, "value");
      if (stuckValue !== null) throw promptMismatchError(adapter, text, stuckValue);
      throw new WfaError("PROMPT_NOT_TYPED", `Failed to set value on editor for ${adapter.id}`);
    }

    return { typedChars: text.length, replacedChars, humanized };
  }

  throw new WfaError("PROMPT_NOT_TYPED", `Unknown editor kind "${kind}" for ${adapter.id}`);
}

/**
 * R18 (2026-11-28): describe every `input[type="file"]` on the page, for
 * ATTACH_UPLOAD_FAILED diagnostics. The setter's protocol success says
 * nothing about whether the files landed in the page's upload state, and
 * the r17 live failure (`setterInputFound=true`, `setterInputFiles=[]`,
 * `chipCount=0` on ChatGPT) cannot distinguish "setter hit a dead input",
 * "React consumed and rejected the file" and "chip rendered under a
 * different class". This snapshot is taken BEFORE the setter (the exact
 * node the setter will target) and again at failure time (is it still in
 * the DOM, did its files change). It reports, per input: tag/type/accept/
 * multiple/disabled, visibility + rect, whether it lives inside an open
 * shadow root (and its host tag — `document.querySelector` cannot see
 * there, while the CDP DOM domain may return such a node), and
 * `files.length` at capture time. `matchedCount` counts inputs matching
 * the adapter selector (via `el.matches`, so shadow-DOM matches count
 * too); `totalFileInputs` counts all file inputs, so a wrong-first-match
 * shows up as `matchedCount > 1` or as a target whose description does
 * not look like the composer's input. Iframes are censused (same-origin
 * only; cross-origin frames report `iframeFileInputs: null`). The
 * evaluate is best-effort: any failure returns null and never changes
 * the attach outcome.
 */
export function buildFileInputDescribeJs(selector) {
  return `(() => {
  // __wfaFileInputDescribe__
  const sel = ${JSON.stringify(selector)};
  const describeOne = (el, inShadow, shadowHost) => {
    let rect = null;
    try { const r = el.getBoundingClientRect(); rect = { width: Math.round(r.width), height: Math.round(r.height) }; } catch {}
    let visible = false;
    try {
      const cs = (typeof window.getComputedStyle === "function") ? window.getComputedStyle(el) : null;
      visible = Boolean(rect && rect.width > 0 && rect.height > 0) && (!cs || (cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0"));
    } catch {}
    let filesCount = null;
    let filesNames = [];
    try { if (el.files) { filesCount = el.files.length; filesNames = [...el.files].map((f) => f.name).slice(0, 3); } } catch {}
    return {
      tag: el.tagName || null,
      type: (typeof el.getAttribute === "function") ? el.getAttribute("type") : null,
      accept: (typeof el.getAttribute === "function") ? el.getAttribute("accept") : null,
      multiple: Boolean(el.multiple),
      disabled: Boolean(el.disabled),
      visible,
      rect,
      inShadowRoot: Boolean(inShadow),
      shadowHost: shadowHost || null,
      filesCount,
      filesNames,
    };
  };
  const els = [];
  const seen = new Set();
  const collect = (root, inShadow, host) => {
    if (!root || typeof root.querySelectorAll !== "function") return;
    for (const el of root.querySelectorAll('input[type="file"]')) {
      if (!seen.has(el)) { seen.add(el); els.push({ el, inShadow, host }); }
    }
    for (const el of root.querySelectorAll("*")) {
      try { if (el.shadowRoot) collect(el.shadowRoot, true, el.tagName || null); } catch {}
    }
  };
  try { collect(document, false, null); } catch (e) { return { error: "collect_failed:" + String((e && e.message) || e) }; }
  let matchedCount = 0;
  let target = null;
  for (const item of els) {
    let hit = false;
    try { hit = (typeof item.el.matches === "function") && item.el.matches(sel); } catch {}
    if (hit) {
      matchedCount += 1;
      if (!target) target = describeOne(item.el, item.inShadow, item.host);
    }
  }
  let iframeCount = 0;
  let iframeFileInputs = null;
  try {
    const frames = [...document.querySelectorAll("iframe")];
    iframeCount = frames.length;
    let accessible = false;
    let n = 0;
    for (const f of frames) {
      try { const d = f.contentDocument; if (d) { accessible = true; n += d.querySelectorAll('input[type="file"]').length; } } catch {}
    }
    iframeFileInputs = iframeCount === 0 ? 0 : (accessible ? n : null);
  } catch {}
  return {
    selector: sel,
    matchedCount,
    totalFileInputs: els.length,
    target,
    inputs: els.slice(0, 5).map((item) => describeOne(item.el, item.inShadow, item.host)),
    iframeCount,
    iframeFileInputs,
  };
})()`;
}

export async function describeFileInputs(cdp, sessionId, adapter) {
  const selector = adapter?.fileInputSelector || 'input[type="file"]';
  try {
    const res = await cdp.send("Runtime.evaluate", {
      expression: buildFileInputDescribeJs(selector),
      returnByValue: true,
    }, sessionId);
    const result = res?.result;
    if (!result || result.exceptionDetails || !("value" in result)) return null;
    const v = result.value;
    if (!v || typeof v !== "object" || !("matchedCount" in v)) return null;
    return v;
  } catch {
    return null;
  }
}

/**
 * R18 (2026-11-28): one-shot page-state snapshot taken AFTER the chip
 * verify loop fails, so the next live run can tell "page rejected the
 * file" from "chip rendered where the verify selector does not look".
 * Reports: whether the file basename appears anywhere in the page text
 * (a chip under a different class still shows the name), how many
 * `*attachment*`-class nodes exist and their classes, whether any
 * uploading/processing indicator text is visible (a slow server-side
 * upload still in flight when the 7 s verify window expired), and the
 * file inputs' `files.length` at failure time. Best-effort only; a
 * failed snapshot returns null and never changes the outcome.
 */
export function buildAttachPageStateJs(fileNames) {
  const bases = fileNames.map((fp) => String(fp).split(/[\\/]/).pop());
  return `(() => {
  // __wfaAttachPageState__
  const bases = ${JSON.stringify(bases)};
  let fileNameSeenCount = 0;
  const fileNameSeenTexts = [];
  try {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const seenSnippets = new Set();
    let node;
    while ((node = walker.nextNode())) {
      const t = node.nodeValue || "";
      for (const b of bases) {
        if (b && t.indexOf(b) !== -1) {
          fileNameSeenCount += 1;
          const snippet = t.trim().slice(0, 120);
          if (snippet && !seenSnippets.has(snippet) && fileNameSeenTexts.length < 3) { seenSnippets.add(snippet); fileNameSeenTexts.push(snippet); }
        }
      }
      if (fileNameSeenCount > 50) break;
    }
  } catch {}
  let attachmentLikeCount = 0;
  const attachmentLikeClasses = [];
  try {
    const like = [...document.querySelectorAll('[class*="attachment"], [class*="Attachment"]')];
    attachmentLikeCount = like.length;
    const seenCls = new Set();
    for (const el of like.slice(0, 8)) {
      const rawCls = (el && el.className && el.className.baseVal !== undefined) ? el.className.baseVal : el.className;
      const c = String(rawCls || "").slice(0, 100);
      if (c && !seenCls.has(c)) { seenCls.add(c); attachmentLikeClasses.push(c); }
      if (attachmentLikeClasses.length >= 5) break;
    }
  } catch {}
  let uploadIndicators = [];
  try {
    const bodyText = (document.body && (document.body.innerText || document.body.textContent || "")) || "";
    const pats = ["Uploading", "uploading", "正在上传", "上传中", "处理中", "Processing"];
    uploadIndicators = pats.filter((p) => bodyText.indexOf(p) !== -1);
  } catch {}
  let fileInputs = [];
  try {
    fileInputs = [...document.querySelectorAll('input[type="file"]')].map((el) => ({ filesCount: (el.files ? el.files.length : null) }));
  } catch {}
  return {
    fileNameSeenCount,
    fileNameSeenTexts,
    attachmentLikeCount,
    attachmentLikeClasses,
    uploadIndicators,
    fileInputs,
    inputStillPresent: fileInputs.length > 0,
  };
})()`;
}

export async function snapshotAttachPageState(cdp, sessionId, fileNames) {
  try {
    const res = await cdp.send("Runtime.evaluate", {
      expression: buildAttachPageStateJs(fileNames),
      returnByValue: true,
    }, sessionId);
    const result = res?.result;
    if (!result || result.exceptionDetails || !("value" in result)) return null;
    const v = result.value;
    if (!v || typeof v !== "object" || !("fileNameSeenCount" in v)) return null;
    return v;
  } catch {
    return null;
  }
}

// R45/item 7 — resolve the file input's node fresh on every call: the
// nodeId the setter targets can go stale when the page re-renders
// between resolution and injection, so a retry must re-resolve rather
// than reuse the dead node. DOM.querySelector first, backendNodeId via
// Runtime.evaluate + DOM.describeNode as fallback — the same two paths
// attachFiles used inline before.
async function resolveFileInputNode(cdp, sessionId, selector) {
  let fileNodeId = null;
  let backendNodeId = null;
  try {
    const doc = await cdp.send("DOM.getDocument", { depth: 0 }, sessionId);
    if (doc?.root?.nodeId) {
      const queryRes = await cdp.send("DOM.querySelector", {
        nodeId: doc.root.nodeId,
        selector,
      }, sessionId);
      if (queryRes?.nodeId) {
        fileNodeId = queryRes.nodeId;
      }
    }
  } catch {}

  if (!fileNodeId) {
    const evalNode = await cdp.send("Runtime.evaluate", {
      expression: `document.querySelector(${JSON.stringify(selector)})`,
    }, sessionId);
    const objectId = evalNode?.result?.objectId;
    if (objectId) {
      try {
        const desc = await cdp.send("DOM.describeNode", { objectId }, sessionId);
        backendNodeId = desc?.node?.backendNodeId;
      } catch {}
    }
  }
  return { fileNodeId, backendNodeId };
}

/**
 * 批次 D 新增：为 native CDP 附加文件到 Provider 界面
 * @param {object} cdp CDP 客户端连接
 * @param {string} sessionId 当前页面的 Target Session ID
 * @param {object} adapter Provider 适配器定义
 * @param {string[]} filePaths 需要附加的绝对文件路径数组
 * @param {object} options
 */
export async function attachFiles(cdp, sessionId, adapter, filePaths = [], {
  signal,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  attachmentVerifyTimeoutMs = 7000,
  attachmentVerifyIntervalMs = 200,
  // R29 — bounded extra wait for the send gate ONLY, once the chip half
  // is already satisfied (see verifyAttachments). Total attach wait is
  // at most attachmentVerifyTimeoutMs + attachmentSendReadyGraceMs.
  attachmentSendReadyGraceMs = 8000,
  // R40/item 1a — bounded wait for a matching file input to appear
  // before the setter runs (R39 live: the probe saw 0 inputs at attach
  // time and 4 seconds later on an ADOPT-reused tab, so the attach
  // failed before the page had registered its inputs). Polls the
  // describe census; a probe that fails outright does not spin.
  attachmentInputWaitMs = 10000,
  attachmentInputPollIntervalMs = 500,
  // R45/item 7 — fresh-nodeId retries of the setter when it reports
  // protocol success but no chip ever appears (chipCount=0: the setter
  // likely hit a nodeId staled by a re-render). Bounded: at most this
  // many re-injections after the first attempt. A protocol error from
  // the setter itself, or a chip that renders but does not verify,
  // never retries.
  attachmentStaleNodeRetryAttempts = 2,
} = {}) {
  if (signal?.aborted) {
    const err = new Error("Operation cancelled");
    err.code = "CANCELLED";
    throw err;
  }

  if (!filePaths || !filePaths.length) {
    return { attached: [], provider: adapter?.id || "unknown", skipped: [] };
  }

  // 1. 严格校验绝对路径
  const absolutePaths = filePaths.map((fp) => String(fp).trim());
  for (const fp of absolutePaths) {
    const isAbs = /^[a-zA-Z]:[\\/]/.test(fp) || fp.startsWith("/") || fp.startsWith("\\\\");
    if (!isAbs) {
      throw new WfaError("ATTACHMENT_NOT_FOUND", `Attachment path must be absolute: ${fp}`);
    }
  }

  // 2. 若 adapter 需要触发前端上传前置动作（例如 Gemini 展开菜单），先执行 buildUploadJs
  // Round 61 (D17): trusted-first trigger. When the adapter offers
  // buildUploadRectJs, the trigger is pressed with a real
  // Input.dispatchMouseEvent (isTrusted: true) and the in-page JS runs
  // with skipTriggerClick — clicking the trigger again would toggle the
  // menu closed. The .click() path stays as the fallback: if the rect
  // probe finds nothing, or the trusted path fails to prepare the UI,
  // the plain buildUploadJs() runs once. The mechanism is recorded on
  // the attach result and on the ATTACH_UPLOAD_FAILED diagnostics, so
  // live verification can tell them apart. Trajectory is "direct": the
  // attach step holds no prior mouse position to curve from.
  let uploadClickMechanism = "none";
  if (typeof adapter.buildUploadJs === "function") {
    const runUploadJs = async (skipTriggerClick) => {
      const uploadJs = adapter.buildUploadJs({ skipTriggerClick });
      if (!uploadJs) return null;
      const evalRes = await cdp.send("Runtime.evaluate", {
        expression: uploadJs,
        returnByValue: true,
        awaitPromise: true,
      }, sessionId);

      if (signal?.aborted) {
        const err = new Error("Operation cancelled");
        err.code = "CANCELLED";
        throw err;
      }
      return evalRes?.result?.value ?? null;
    };
    const failUpload = (resVal) => {
      throw new WfaError("ATTACH_UPLOAD_FAILED", `Failed to prepare upload UI: ${resVal?.reason || "unknown"}` +
        (resVal?.diagnostics ? ` diagnostics=${JSON.stringify(resVal.diagnostics)}` : "") +
        ` uploadClickMechanism=${uploadClickMechanism}`);
    };
    let triedTrusted = false;
    if (typeof adapter.buildUploadRectJs === "function") {
      try {
        const rectRes = await cdp.send("Runtime.evaluate", {
          expression: adapter.buildUploadRectJs(),
          returnByValue: true,
        }, sessionId);
        const rect = rectRes?.result?.value;
        if (rect?.center && Number.isFinite(rect.center.x) && Number.isFinite(rect.center.y)) {
          await dispatchTrustedClick(cdp, sessionId, rect.center, { trajectory: "direct" });
          triedTrusted = true;
          uploadClickMechanism = "trusted";
        }
      } catch {
        // Probe or click failed: fall through to the .click() path.
      }
    }
    if (triedTrusted) {
      const resVal = await runUploadJs(true);
      if (resVal && resVal.success === false) {
        // Trusted path did not prepare the UI (stale rect, menu never
        // opened): one retry with the plain .click() path. The waits
        // inside runUploadJs already expired, so the menu is closed in
        // this state and the retry's trigger click opens it instead of
        // toggling it.
        uploadClickMechanism = "trusted_then_js_fallback";
        const retryVal = await runUploadJs(false);
        if (retryVal && retryVal.success === false) failUpload(retryVal);
      }
    } else {
      if (typeof adapter.buildUploadRectJs === "function") uploadClickMechanism = "js-fallback";
      const resVal = await runUploadJs(false);
      if (resVal && resVal.success === false) failUpload(resVal);
    }
  }

  const selector = adapter.fileInputSelector || 'input[type="file"]';

  // R40/item 1a — wait for the input to exist before resolving the
  // node: on an ADOPT-reused tab the composer may not have registered
  // its file inputs yet when the attach runs (R39 live:
  // inputDesc.matchedCount=0 at probe, 4 inputs seconds later). Poll
  // the describe census (bounded, default 10 s); only an explicit
  // matchedCount of 0 keeps waiting — an unrecognizable census or a
  // failed probe proceeds to the old path immediately. The loop is
  // bounded by time AND by poll count, so a frozen clock (a mock whose
  // now() never advances) cannot spin forever: at most
  // ceil(attachmentInputWaitMs / attachmentInputPollIntervalMs) polls.
  // inputWaitMs is carried into the failure diagnostics and the
  // success return, so the next round can see whether the wait was
  // needed.
  let inputDesc = null;
  let inputWaitMs = 0;
  const inputWaitStart = now();
  const maxInputPolls = Math.max(1, Math.ceil(attachmentInputWaitMs / attachmentInputPollIntervalMs));
  let inputPolls = 0;
  try {
    inputDesc = await describeFileInputs(cdp, sessionId, adapter);
  } catch {
    inputDesc = null;
  }
  while (inputDesc && inputDesc.matchedCount === 0
    && now() - inputWaitStart < attachmentInputWaitMs
    && inputPolls < maxInputPolls) {
    if (signal?.aborted) {
      const err = new Error("Operation cancelled");
      err.code = "CANCELLED";
      throw err;
    }
    await sleep(attachmentInputPollIntervalMs);
    inputPolls += 1;
    try {
      inputDesc = await describeFileInputs(cdp, sessionId, adapter);
    } catch {
      inputDesc = null;
    }
  }
  inputWaitMs = now() - inputWaitStart;

  // R45/item 7 — the setter + verify below run inside a bounded retry
  // loop: when the setter reports protocol success but the verify
  // window ends with chipCount=0, the loop re-resolves a FRESH nodeId
  // and re-injects, instead of failing straight to
  // ATTACH_UPLOAD_FAILED. At most attachmentStaleNodeRetryAttempts
  // re-injections; the per-attempt diagnostics below always describe
  // the latest attempt, and setterRetries records how many retries
  // actually ran (0 on the first attempt, in the success return and
  // in the failure diagnostics).
  const maxStaleNodeRetries = Number.isInteger(attachmentStaleNodeRetryAttempts) && attachmentStaleNodeRetryAttempts >= 0
    ? attachmentStaleNodeRetryAttempts
    : 2;
  let setterRetries = 0;
  let diag = null;
  let setterInputFiles = null;
  let setterInputFound = null;
  let changeEventDispatched = null;

  for (let attempt = 0; ; attempt += 1) {
    // 3. 核心机制：CDP DOM 查找与 DOM.setFileInputFiles
    // 先通过 DOM.getDocument 拿 root nodeId，再用 DOM.querySelector 查询 input 元素
    // （每次尝试都重新解析：重渲染会让上一轮的 nodeId 失效）
    const { fileNodeId, backendNodeId } = await resolveFileInputNode(cdp, sessionId, selector);

    // R18: describe the input(s) before the setter runs, so a failure can
    // say which node the setter targeted (tag/type/accept/visibility,
    // shadow-DOM/iframe, files already held). Best-effort only.
    // R40/item 1a — the input-wait above already censused the inputs;
    // reuse it and only re-describe when the probe failed outright.
    // R45/item 7 — a retry refreshes the census before continuing, so
    // the next attempt's diagnostics describe the re-rendered page.
    if (!inputDesc) {
      try {
        inputDesc = await describeFileInputs(cdp, sessionId, adapter);
      } catch {
        inputDesc = null;
      }
    }

    if (!fileNodeId && !backendNodeId) {
      throw new WfaError(
        "ATTACH_UPLOAD_FAILED",
        `File input element not found for selector: ${selector}` +
          ` diagnostics=${JSON.stringify({ inputDesc, inputWaitMs, setterRetries })}`
      );
    }

    if (signal?.aborted) {
      const err = new Error("Operation cancelled");
      err.code = "CANCELLED";
      throw err;
    }

    // 选择理由：优先采用 CDP DOM.setFileInputFiles 配合 nodeId 或 backendNodeId 注入，
    // 避免使用 Page.setInterceptFileChooserDialog（其需要真实触发用户点击并捕获原生文件选择对话框，在隐藏式 input 或不同 OS 平台下时序不可靠）。
    try {
      if (fileNodeId) {
        await cdp.send("DOM.setFileInputFiles", {
          files: absolutePaths,
          nodeId: fileNodeId,
        }, sessionId);
      } else {
        await cdp.send("DOM.setFileInputFiles", {
          files: absolutePaths,
          backendNodeId,
        }, sessionId);
      }
    } catch (err) {
      throw new WfaError(
        "ATTACH_UPLOAD_FAILED",
        `CDP DOM.setFileInputFiles failed: ${err.message || String(err)}` +
          (inputDesc ? ` diagnostics=${JSON.stringify({ inputDesc, inputWaitMs, setterRetries })}` : "")
      );
    }

    // D3（2026-11-26，r3 排查）：setter 自身的成败在此之前是不可观测的——
    // DOM.setFileInputFiles 只在协议层报错时才抛错，成功返回不证明文件落进
    // 了 input；而 verify 轮询里读到的 input.files 是“setter 返回后最长
    // 7s 之后”的值，React 读走文件进 state 后会清空 input.files（见下文
    // 注释），所以失败诊断里的 inputFiles: [] 无法区分“setter 没落下”和
    // “React 已消费”。因此在 setter 刚返回时立即读一次 input.files，只作
    // 诊断记录，绝不参与成功判定（React 可能在毫秒内清空，空读数不是失败
    // 证据）。读数失败（求值异常 / 非数组）时记 null，不掩盖 verify 结果。
    // D3（2026-11-26，r7，真机 REPORT-c7ec2e6f.md）：真机读回是 null 而不是
    // []。按本段表达式的语义，null 只在一种情况下出现——求值时
    // `document.querySelector` 已找不到 input 元素（找到时即使 files 为空
    // 也返回 `[]`，求值异常则走下面的 catch）。setter 与读回用的是同一个
    // 选择器（`adapter.fileInputSelector`），setter 本身在协议层成功且 chip
    // 随后出现并带有文件名，证明文件已进 React state；所以 null 的含义是
    // React 在 setter 返回后的毫秒内消费了文件并卸载了这个瞬态 input，而
    // 不是 setter 失败。对 Gemini 来说这个读回永远只能证明“input 还在不在”，
    // 不能证明“文件落没落下”——chip 才是成功信号。为让诊断说清这一点，
    // 这里同时记录 `setterInputFound`：true = 读到数组（input 在，files
    // 可能是空）；false = 表达式跑完但 input 已不在 DOM；null = 求值本身
    // 失败（异常 / 无结果），读回不可信。
    // R45/item 7 — reset per attempt; the outer lets always describe the
    // latest attempt for the failure diagnostics below.
    setterInputFiles = null;
    setterInputFound = null;
    try {
      const inputSelector = adapter.fileInputSelector || 'input[type="file"]';
      const readRes = await cdp.send("Runtime.evaluate", {
        expression: `(() => { const input = document.querySelector(${JSON.stringify(inputSelector)}); return input && input.files ? [...input.files].map((f) => f.name) : null; })()`,
        returnByValue: true,
      }, sessionId);
      const result = readRes?.result;
      if (result && !result.exceptionDetails && "value" in result) {
        const names = result.value;
        if (Array.isArray(names)) {
          setterInputFiles = names;
          setterInputFound = true;
        } else if (names === null) {
          setterInputFound = false;
        }
        // 其他非数组、非 null 的值同样不可信，setterInputFound 保持 null。
      }
      // 有 exceptionDetails 或根本没有 result 时读回不可信，setterInputFound 保持 null。
    } catch {
      setterInputFound = null;
    }

    if (signal?.aborted) {
      const err = new Error("Operation cancelled");
      err.code = "CANCELLED";
      throw err;
    }

    // D3（2026-11-26，r9，真机 REPORT-28118e56.md）：setter 之后 wfa 从未派发
    // 过任何 DOM 事件。真实用户选文件时，浏览器会在 input 上按 `input` →
    // `change` 的顺序各派发一个冒泡事件；而框架的 change 处理函数正是把文件
    // 登记进应用内上传状态、打开提交门禁的那一步。真机签名与之完全吻合：
    // chip 渲染且匹配（有另一条路径读到了 input.files）、按钮可用、无处理
    // 中指示，但受信 Enter 与受信鼠标点击都被页面静默忽略——应用从未听说
    // 这次上传。所以在这里补派发，与真实选文件的事件序列一致；与
    // typePrompt 的 value 分支（原生 setter + 合成 `input` 事件）同理。
    // 目标用通用选择器而不是 adapter 选择器：真机读回已证明 setter 之后
    // adapter 选择器找不到 input（setterInputFiles=null），可能是瞬态 input
    // 被卸载，也可能是 class/accept 变了导致选择器失效；只对当前持有文件
    // 的 file input 派发，两者都覆盖得到。仅作诊断记录
    //（changeEventDispatched：true = 已派发；false = 求值跑完但没有持有
    // 文件的 input；null = 求值本身失败），绝不参与成功判定、不抛错、不
    // 改变无附件路径（本函数只在 filePaths 非空时走到这里）。
    // 诚实说明：本次提交无法在无浏览器的虚拟机上验证 CDP 的 setter 本身
    // 是否已派发过事件；若它已派发，本次派发就是一次重复（同一文件、同一
    // 处理函数），由真机复验的 chipCount 与提交结果裁决。下轮真机若报
    // changeEventDispatched=false，说明派发没落上（input 已不在），届时
    // 再看 d3-live-probe 的 changeEvents 判定 change 是否根本没触发过。
    // R45/item 7 — reset per attempt; the outer let always describes the
    // latest attempt for the failure diagnostics below.
    changeEventDispatched = null;
    try {
      const dispatchRes = await cdp.send("Runtime.evaluate", {
        expression: `(() => { const inputs = [...document.querySelectorAll('input[type="file"]')].filter((el) => el.files && el.files.length > 0); if (!inputs.length) return { dispatched: 0, files: [] }; const names = []; for (const el of inputs) { names.push(...[...el.files].map((f) => f.name)); el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); } return { dispatched: inputs.length, files: names }; })()`,
        returnByValue: true,
      }, sessionId);
      const dResult = dispatchRes?.result;
      if (dResult && !dResult.exceptionDetails && "value" in dResult) {
        const v = dResult.value;
        if (v && Number.isInteger(v.dispatched)) changeEventDispatched = v.dispatched > 0;
      }
      // 无 value / 异常 / 形状不对时 changeEventDispatched 保持 null（不可信）。
    } catch {
      changeEventDispatched = null;
    }

    // 4. 等待并验证附件 chip 出现（2026-11-24 真机证据）：
    // React 读文件进 state 后清空 input.files，chip 才是真实成功标志；
    // 它出现前就提交 prompt 会导致 "I don't see an attached file"。
    // input.files 仅作诊断，绝不参与成功判定。
    // R29：verifyAttachments 在 chip 已可见、仅 send 未就绪时，另有最多
    // attachmentSendReadyGraceMs 的宽限（总计不超过 15 s）；chip 不可见
    // 时仍只等 attachmentVerifyTimeoutMs，窗口不无条件拉长。
    diag = await verifyAttachments(cdp, sessionId, adapter, absolutePaths, {
      signal, sleep, now,
      timeoutMs: attachmentVerifyTimeoutMs,
      intervalMs: attachmentVerifyIntervalMs,
      sendReadyGraceMs: attachmentSendReadyGraceMs,
    });
    // R45/item 7 — the setter reported protocol success but no chip
    // ever appeared: the nodeId it targeted was likely staled by a
    // re-render. Re-resolve a fresh nodeId and re-inject (bounded by
    // maxStaleNodeRetries). Any chip at all (chipCount > 0) means the
    // setter reached a live input, so a chip that renders but does not
    // verify is a different failure and never retries — the existing
    // failure reasons below still name it.
    if (diag && !diag.present && (diag.chipCount ?? 0) === 0 && attempt < maxStaleNodeRetries) {
      setterRetries = attempt + 1;
      try {
        inputDesc = await describeFileInputs(cdp, sessionId, adapter);
      } catch {
        inputDesc = null;
      }
      continue;
    }
    break;
  }
  if (diag && !diag.present) {
    // R18: re-describe the input(s) and snapshot the page at failure time,
    // so the next live run can distinguish "setter hit a dead/wrong input"
    // (inputDesc.target vs inputDescAfter.target, filesCount), "page
    // rejected the file" (no filename anywhere, no attachment-like node)
    // and "chip rendered where the verify selector does not look"
    // (pollState.fileNameSeenCount > 0 or attachmentLikeCount > 0 while
    // chipCount stayed 0). Both snapshots are best-effort; a null only
    // means that snapshot itself failed, never a pass/fail signal.
    let inputDescAfter = null;
    let pollState = null;
    try {
      inputDescAfter = await describeFileInputs(cdp, sessionId, adapter);
    } catch {
      inputDescAfter = null;
    }
    try {
      pollState = await snapshotAttachPageState(cdp, sessionId, absolutePaths);
    } catch {
      pollState = null;
    }
    // R27 item 1 — the failure reason is now told apart instead of
    // blaming the chip for every shape (r26 live: chipCount=4,
    // matched=[true], sendReady=false was reported as "chip not
    // visible"). visibleMatched is absent on pre-R27 / canned diags, so
    // an unknown visibility half keeps the old generic wording rather
    // than guessing a new one.
    const allMatched = Array.isArray(diag?.matched) && diag.matched.length > 0 && diag.matched.every(Boolean);
    const hasVisibleInfo = Array.isArray(diag?.visibleMatched);
    const allVisibleMatched = hasVisibleInfo && diag.visibleMatched.length > 0 && diag.visibleMatched.every(Boolean);
    let attachFailureReason = "chip_not_matched_or_absent";
    let failureHead = `Attachment chip not visible within ${attachmentVerifyTimeoutMs}ms for ${adapter?.id || "unknown"}.`;
    if (allMatched && hasVisibleInfo && !allVisibleMatched) {
      attachFailureReason = "chip_matched_not_visible";
      failureHead = `Attachment chip matched but not visible within ${attachmentVerifyTimeoutMs}ms for ${adapter?.id || "unknown"} (filename present in the DOM, no visible chip).`;
    } else if (allMatched && (!hasVisibleInfo || allVisibleMatched) && diag?.sendReady === false) {
      attachFailureReason = "send_button_not_ready";
      // R29: when the send-ready grace ran, the window actually waited
      // is the nominal total (7 s + 8 s grace); the exact waitedMs is
      // in the diagnostics below, so the next live run can tell "slow
      // but inside the grace" from "never ready".
      const waitedWindowMs = diag?.sendReadyGraceUsed
        ? attachmentVerifyTimeoutMs + attachmentSendReadyGraceMs
        : attachmentVerifyTimeoutMs;
      failureHead = `Attachment chip visible but send button not ready within ${waitedWindowMs}ms for ${adapter?.id || "unknown"}.`;
    }
    // R27 item 3 — the failed attach's chip stays in the composer
    // otherwise (r26 live: the verifier removed it by hand). Remove
    // only this attach's chips, after the failure snapshots above, so
    // the diagnostics still describe the pre-cleanup page. Cleanup is
    // best-effort and silent: a null only means the cleanup itself
    // failed or the adapter has no remover, never a new failure.
    const leftoverCleanup = await removeLeftoverAttachmentChips(cdp, sessionId, adapter, absolutePaths);
    // D3（2026-11-26，r3 排查）：旧消息只带 inputFiles / chipCount，丢掉了
    // 恰好能区分失败原因的字段——matched（chip 里有无文件名）、chipTexts
    // （命中的 chip 是不是空壳）、sendReady（chip 对了但发送按钮未就绪）。
    // 真机 `chipCount=1, inputFiles=[]` 曾因此无法定位。失败诊断现在全量
    // 带出，成功判定不变（仍 fail-closed，不提交）。
    throw new WfaError(
      "ATTACH_UPLOAD_FAILED",
      failureHead + " " +
        `diagnostics=${JSON.stringify({
          attachFailureReason,
          inputFiles: diag?.inputFiles ?? null,
          chipCount: diag?.chipCount ?? 0,
          chipVisibleCount: diag?.chipVisibleCount ?? null,
          matched: diag?.matched ?? null,
          visibleMatched: diag?.visibleMatched ?? null,
          chipTexts: diag?.chipTexts ?? null,
          chipVisibility: diag?.chipVisibility ?? null,
          sendReady: diag?.sendReady ?? null,
          setterInputFiles,
          setterInputFound,
          changeEventDispatched,
          pollCount: diag?.pollCount ?? null,
          waitedMs: diag?.waitedMs ?? null,
          sendReadyGraceUsed: diag?.sendReadyGraceUsed ?? null,
          maxChipCount: diag?.maxChipCount ?? null,
          setterRetries,
          inputDesc,
          inputDescAfter,
          pollState,
          leftoverCleanup,
        })}`
    );
  }

  // 5. 不在此处重复 waitForEditor：调用方 engine 已在 openTab 后等待过 editor，
  // 这里再等一次在 mock/慢渲染下会额外卡 15s，且上传本身不改变 editor 可用性。

  return {
    attached: absolutePaths,
    provider: adapter?.id || "unknown",
    skipped: [],
    // Round 61 (D17): which path pressed the upload trigger ("trusted"
    // | "js-fallback" | "trusted_then_js_fallback" | "none" — "none"
    // when the adapter has no trigger to press).
    uploadClickMechanism,
    // R40/item 1a — how long the attach waited for a matching file
    // input (0 when one was already present).
    inputWaitMs,
    // R45/item 7 — how many fresh-nodeId re-injections ran (0 when
    // the first setter's chip verified).
    setterRetries,
  };
}

// D3（2026-11-26）：附件 chip 校验的单次评估 + 有界轮询，供 attachFiles
//（上传后校验）与 engine 提交前复核共用。adapter 没有
// buildAttachmentVerifyJs 时返回 null，调用方按“无法校验”处理，绝不伪造
// present。返回的 diag 与原内联实现同形（present / matched / chipCount /
// chipTexts / sendReady / inputFiles）。
export async function verifyAttachments(cdp, sessionId, adapter, filePaths = [], {
  signal,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  timeoutMs = 2000,
  intervalMs = 200,
  // R29 — extra wait, ONLY when the chip half is already satisfied at
  // the timeoutMs deadline (chip present + filename visibly matched) but
  // sendReady is still false. The 7 s attach window was calibrated at
  // the observed send-ready latency itself (ec3b8b1, 2026-11-24: "the
  // send button stays disabled until ~T+7s"), i.e. with no margin — and
  // 2 of the 4 live ChatGPT attaches of a ~3 MB archive (r26 + r28
  // attempt 1) hit exactly this shape: chip visible, sendReady=false
  // for all 34 polls, then the same file succeeding on retry. The
  // window therefore sits inside the send-ready latency distribution
  // rather than above it. The grace is bounded (total wait at most
  // timeoutMs + sendReadyGraceMs) and never applies to the chip half:
  // a chip that is absent or invisible still fails at timeoutMs. The
  // returned waitedMs / sendReadyGraceUsed let the next live run tell
  // "slow but ready inside the grace" from "never ready" (a stuck
  // state the grace cannot fix). Callers that do not pass the option
  // (e.g. the engine pre-submit re-verify) keep the old behaviour.
  sendReadyGraceMs = 0,
} = {}) {
  const verifyJs = typeof adapter?.buildAttachmentVerifyJs === "function"
    ? adapter.buildAttachmentVerifyJs(filePaths)
    : null;
  if (!verifyJs) return null;
  let diag = null;
  // R18: how many polls ran and the highest chipCount ever seen — a chip
  // that flickered and vanished (maxChipCount > 0 with a final 0) is a
  // different failure from one that never rendered at all.
  let pollCount = 0;
  let maxChipCount = 0;
  let sendReadyGraceUsed = false;
  const startedAt = now();
  // The chip half of `present`: at least one chip, and every filename
  // visibly matched. Adapters without visibleMatched (pre-R27 diags)
  // fall back to matched + chipCount, the same leniency the attach
  // failure branch uses when it names the reason.
  const chipHalfSatisfied = (d) => {
    if (!d || !Number.isFinite(d.chipCount) || d.chipCount <= 0) return false;
    if (Array.isArray(d.visibleMatched)) {
      return d.visibleMatched.length > 0 && d.visibleMatched.every(Boolean);
    }
    return Array.isArray(d.matched) && d.matched.length > 0 && d.matched.every(Boolean);
  };
  const pollOnce = async () => {
    if (signal?.aborted) {
      const err = new Error("Operation cancelled");
      err.code = "CANCELLED";
      throw err;
    }
    const res = await cdp.send("Runtime.evaluate", {
      expression: verifyJs,
      returnByValue: true,
    }, sessionId);
    pollCount += 1;
    diag = res?.result?.value || null;
    if (diag && Number.isFinite(diag.chipCount)) {
      maxChipCount = Math.max(maxChipCount, diag.chipCount);
    }
    return Boolean(diag?.present);
  };
  const deadline = startedAt + timeoutMs;
  while (now() < deadline) {
    if (await pollOnce()) break;
    await sleep(intervalMs);
  }
  if (!diag?.present && sendReadyGraceMs > 0 && chipHalfSatisfied(diag) && diag?.sendReady === false) {
    sendReadyGraceUsed = true;
    const graceDeadline = now() + sendReadyGraceMs;
    while (now() < graceDeadline) {
      if (await pollOnce()) break;
      await sleep(intervalMs);
    }
  }
  if (!diag) return null;
  return { ...diag, pollCount, maxChipCount, waitedMs: now() - startedAt, sendReadyGraceUsed };
}

// R27 item 3 — remove the leftover chips of a failed attach (see
// adapter buildRemoveAttachmentChipsJs). Best-effort only: no remover on
// the adapter, an evaluate failure, or a malformed return all yield
// null, and the caller must never turn that into a new failure. Only
// chips matching this attach's filenames are ever touched — the page JS
// decides the scope, this function only runs it.
export async function removeLeftoverAttachmentChips(cdp, sessionId, adapter, filePaths = []) {
  if (!filePaths || !filePaths.length) return null;
  if (typeof adapter?.buildRemoveAttachmentChipsJs !== "function") return null;
  try {
    const res = await cdp.send("Runtime.evaluate", {
      expression: adapter.buildRemoveAttachmentChipsJs(filePaths),
      returnByValue: true,
    }, sessionId);
    const result = res?.result;
    if (!result || result.exceptionDetails || !("value" in result)) return null;
    const v = result.value;
    if (!v || typeof v !== "object" || !("removed" in v)) return null;
    return v;
  } catch {
    return null;
  }
}

// D3 提交后确认（2026-11-26 真机复现）：prompt 发出后，在会话里按文件名
// 复核附件是否仍在——提交前基线之后的新 turn 里，资源卡与文本合起来必须
// 包含每个文件名（R41/item 1：只看最新 turn 是错的——R40 真机里卡片在
// turn 0、提示词在 turn 1，最新 turn 只有 42 字；确认查全部新 turn 的
// 并集，证据里带每 turn 的卡片数 turnCardCounts 与单 turn 匹配的
// matchedTurnIndex），且 userTurns 必须超过提交前基线（否则拿到的可能
// 是旧 turn）。确认失败返回
// { confirmed: false, reason }，绝不抛错：prompt 已提交，调用方要的是
// 一条明确的失败记录，而不是一次异常。adapter 没有
// buildAttachmentPostSubmitVerifyJs 时返回 { confirmed: null, supported:
// false }，调用方跳过确认（不伪造通过）。timeoutMs 有界（默认 30s，
// R39/item 1：与 submit ACK 的附件注册时限一致；失败原因区分“turn
// 沉稳但无文件名”（attachment_not_in_user_turn）与“预算内 turn 还在
// 变”（user_turn_still_rendering），不烧满预算也不错怪匹配器），确认
// 失败不进入 completion 轮询——CLI 绝不能在已提交的无附件 prompt 上
// 静默等满超时。R40/item 1b：卡片本身可能晚于 30s 出现（R39 真机：30s
// 末 resourceCards=[]、turnTextLength=112，数分钟后 6 张卡片都在 DOM
// 里），所以基准预算之后、有新 turn 已渲染且卡片仍缺失时，进入卡片等待
// （cardWaitTimeoutMs，自轮询起），等的是卡片本身而不是 turn 文本稳
// 定；卡片齐全但不匹配仍在 30s 失败（匹配器结论，等再久也不变）。
// R41/item 1：卡片数按全部新 turn 的并集算——卡片在哪个 turn 里出现
// 都算出现，resource_cards_not_rendered 只在全部新 turn 都没卡片时才报。
// 默认不延长（cardWaitTimeoutMs 缺省等于 timeoutMs），延长是调用方
// 的策略：生产调用（cdp-engine）传 120000。卡片出现时间线
// （cardsFirstSeenAtMs / cardsTimeline）随成功与失败一并返回，供下一
// 轮用数据定预算；进入卡片等待后卡片仍从未出现时，原因改为
// resource_cards_not_rendered，优先于 user_turn_still_rendering——
// “等了卡片也没来”比“turn 还在变”更精确。
export async function confirmAttachmentsPostSubmit(cdp, sessionId, adapter, filePaths = [], {
  signal,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  baselineUserTurns = 0,
  timeoutMs = 30000,
  cardWaitTimeoutMs = timeoutMs,
  intervalMs = 500,
} = {}) {
  if (!filePaths || !filePaths.length) {
    return { confirmed: true, skipped: true, userTurns: null, matched: [] };
  }
  if (typeof adapter?.buildAttachmentPostSubmitVerifyJs !== "function") {
    return { confirmed: null, supported: false, userTurns: null, matched: [] };
  }
  // R39/item 1: the baseline goes INTO the verify JS, so only turns
  // beyond the pre-submit count are candidates (no stale-turn judging
  // or false-positives in a continued session).
  const js = adapter.buildAttachmentPostSubmitVerifyJs(filePaths, baselineUserTurns);
  let diag = null;
  // R39/item 1 — the old fixed 10 s budget could not tell "the turn
  // settled without the names" from "the resource cards have not
  // rendered yet" (R38 live: matched all false, no turnTextPreview
  // quoted, matcher already correct). The budget is now 30 s — the same
  // horizon the submit ACK already allows for attachment registration.
  // There is deliberately NO early failure on a merely unchanged turn:
  // a turn that is quiet for seconds can still gain its cards later,
  // and no page signal proves finality before the completion wait, so
  // any stability window would be a guess that reintroduces the exact
  // failure being fixed. Instead the poll records whether the turn
  // CHANGED at all during the budget: a present-but-unchanged turn
  // reports attachment_not_in_user_turn, a turn that was still changing
  // reports user_turn_still_rendering — a distinct reason, instead of
  // blaming the matcher.
  // R40/item 1b — the R39 live failure proved the cards themselves can
  // arrive after the 30 s budget (resourceCards=[] at 30 s, all 6 in
  // the DOM minutes later), so the poll waits for the cards: past the
  // base deadline it continues while the turn is rendered and cards
  // are still missing, up to cardWaitTimeoutMs from poll start, and
  // returns the moment all files match. The card-appearance timeline
  // is recorded so the next round can set the budget from data.
  let lastSnapshot = null;
  let changedDuringPoll = false;
  let lastChangeAtMs = null;
  let cardsFirstSeenAtMs = null;
  let cardsTimeline = [];
  let lastCardsCount = null;
  let cardsReported = false;
  let enteredCardWait = false;
  const snapshotOf = (d) => [
    d?.userTurns ?? 0,
    d?.turnTextLength ?? "",
    Array.isArray(d?.resourceCards) ? d.resourceCards.join(",") : "",
    Array.isArray(d?.matched) ? d.matched.join(",") : "",
  ].join("|");
  const pollStart = now();
  const deadline = pollStart + timeoutMs;
  const cardDeadline = pollStart + cardWaitTimeoutMs;
  while (now() < cardDeadline) {
    if (signal?.aborted) {
      const err = new Error("Operation cancelled");
      err.code = "CANCELLED";
      throw err;
    }
    const res = await cdp.send("Runtime.evaluate", {
      expression: js,
      returnByValue: true,
    }, sessionId);
    diag = res?.result?.value || null;
    const snapshot = snapshotOf(diag);
    if (lastSnapshot !== null && snapshot !== lastSnapshot) {
      changedDuringPoll = true;
      lastChangeAtMs = now() - pollStart;
    }
    lastSnapshot = snapshot;
    const cardCount = Array.isArray(diag?.resourceCards) ? diag.resourceCards.length : 0;
    if (Array.isArray(diag?.resourceCards)) cardsReported = true;
    if (lastCardsCount !== cardCount) {
      if (cardCount > 0 && cardsFirstSeenAtMs === null) {
        cardsFirstSeenAtMs = now() - pollStart;
      }
      cardsTimeline.push({ atMs: now() - pollStart, count: cardCount });
      lastCardsCount = cardCount;
    }
    const rendered = (diag?.userTurns ?? 0) > baselineUserTurns;
    if (
      diag &&
      rendered &&
      Array.isArray(diag.matched) &&
      diag.matched.every(Boolean)
    ) {
      return {
        confirmed: true,
        userTurns: diag.userTurns,
        newTurns: diag.newTurns ?? null,
        turnIndex: diag.turnIndex ?? null,
        matched: diag.matched,
        // R37/item 5: per-file match source ("text" | "download" |
        // "href" | "alt" | null) and link-candidate count pass through
        // into the engine's attachmentPostSubmit evidence, so a later
        // verification round can audit HOW each file was confirmed.
        matchedVia: diag.matchedVia ?? null,
        linkCount: diag.linkCount ?? null,
        fileNames: diag.fileNames ?? [],
        // R20 item 1: the latest user turn's text preview (adapter
        // supplied, ChatGPT) passes through into the engine's
        // attachmentPostSubmit evidence, so a later verification round
        // can tell truncation apart from a genuinely missing file.
        turnTextPreview: diag.turnTextPreview ?? null,
        // R39/item 1: resource-card summary + full turn text length
        // pass through as well — the preview alone is truncated to 300
        // chars and cannot show a late-rendering card.
        turnTextLength: diag.turnTextLength ?? null,
        resourceCards: diag.resourceCards ?? null,
        // R40/item 1b: card-appearance timeline + poll duration, so the
        // next round can set the card budget from data instead of
        // guessing; candidateTurnTexts shows every candidate turn's
        // opening text (the R39 live userTurns=2 case: whether the two
        // turns are identical or different).
        cardsFirstSeenAtMs,
        cardsTimeline,
        lastChangeAtMs,
        pollMs: now() - pollStart,
        candidateTurnTexts: diag.candidateTurnTexts ?? null,
        // R41/item 1 — per-turn card counts + the turn that matched on
        // its own, so the next round can tell which turn carried the
        // cards (the R40 live shape: all 6 in turn 0, prompt alone in
        // turn 1).
        turnCardCounts: diag.turnCardCounts ?? null,
        matchedTurnIndex: diag.matchedTurnIndex ?? null,
      };
    }
    // Past the base budget, stop unless the turn is rendered AND its
    // cards are still missing — that is the only case where waiting
    // longer can change the outcome. A missing turn, or a full card
    // set that does not match, is a verdict at the base budget.
    if (now() >= deadline) {
      const cardsMissing = cardCount < filePaths.length;
      if (!rendered || !cardsMissing) break;
      enteredCardWait = true;
    }
    await sleep(intervalMs);
  }
  const rendered = (diag?.userTurns ?? 0) > baselineUserTurns;
  const cardEvidence = {
    cardsFirstSeenAtMs,
    cardsTimeline,
    lastChangeAtMs,
    pollMs: now() - pollStart,
    candidateTurnTexts: diag?.candidateTurnTexts ?? null,
    turnCardCounts: diag?.turnCardCounts ?? null,
    matchedTurnIndex: diag?.matchedTurnIndex ?? null,
  };
  if (!rendered) {
    return failureResult(diag, baselineUserTurns, "user_turn_not_rendered", cardEvidence);
  }
  // Budget spent with the turn present, the poll having entered the
  // card-wait phase (a larger cardWaitTimeoutMs than the base budget)
  // and the adapter reporting cards that never appeared at all: the
  // precise diagnosis is that the cards never rendered, which takes
  // precedence over "still rendering" (the R39 live case had both).
  // When the poll never entered the card-wait, or the adapter does not
  // report cards at all, fall through to the old mapping.
  if (enteredCardWait && cardsReported && cardsFirstSeenAtMs === null) {
    return failureResult(diag, baselineUserTurns, "resource_cards_not_rendered", cardEvidence);
  }
  // Budget spent with the turn present: if its content changed at any
  // point during the poll it was still rendering, and the names may
  // have arrived after the budget — report that distinctly instead of
  // blaming the matcher. If it never changed, the turn settled without
  // the names.
  return failureResult(
    diag,
    baselineUserTurns,
    changedDuringPoll ? "user_turn_still_rendering" : "attachment_not_in_user_turn",
    cardEvidence,
  );
}

function failureResult(diag, baselineUserTurns, reason, extras = {}) {
  return {
    confirmed: false,
    reason,
    userTurns: diag?.userTurns ?? 0,
    newTurns: diag?.newTurns ?? null,
    turnIndex: diag?.turnIndex ?? null,
    baselineUserTurns,
    matched: diag?.matched ?? null,
    // R37/item 5: same pass-through on the failure path — this is the
    // case that needs it (which files matched via which source, and how
    // many link candidates the turn carried at all).
    matchedVia: diag?.matchedVia ?? null,
    linkCount: diag?.linkCount ?? null,
    fileNames: diag?.fileNames ?? [],
    // R20 item 1: same preview on the failure path — this is the case
    // that needs it ("truncated" vs "never rendered" vs "really lost").
    turnTextPreview: diag?.turnTextPreview ?? null,
    // R39/item 1: resource-card summary + full turn text length on the
    // failure path — a later round settles matcher vs timing from these
    // (cards present in resourceCards but matched=false means matcher;
    // cards absent means rendering).
    turnTextLength: diag?.turnTextLength ?? null,
    resourceCards: diag?.resourceCards ?? null,
    // R40/item 1b: card-appearance timeline + poll duration + candidate
    // turn texts (same fields as the success path).
    ...extras,
  };
}

export async function submitTurn(cdp, sessionId, adapter, {
  sendButtonTimeoutMs = 2000,
  pollIntervalMs = 100,
  // F1 (2026-11-26, live REPORT-5b3e91ee.md): a dispatched .click() is not
  // proof the prompt was sent — in Gemini Task mode the click returned
  // clicked:true while the editor still held the prompt and no user turn
  // appeared, yet the old code returned success and the engine stamped
  // sendCommittedAt. After a click, poll the same ACK the completion wait
  // uses (editor emptied or a new user turn) for at most this long.
  // D3 (2026-11-26, fix round 11, live REPORT-7ca35df0.md /
  // REPORT-fc684681.md): with an attachment the submission registers
  // more than 10 s after the click — both b1e1e4a rounds failed at
  // ~23–24 s with the ACK windows exhausted, yet the prompt had landed
  // (round 2: userTurns=1, editor empty, stop button visible, generation
  // already started; round 1: the same tab later produced the completed
  // conversation). The old 5 s bound was below the observed floor, so a
  // landed send was reported send_unconfirmed. 30 s matches the
  // completion wait's own ACK horizon (ackTimeoutMs in waitForCompletion,
  // below); the worst case for a genuinely dead send is 30 s + Enter +
  // 30 s inside a 900 s turn budget.
  submitAckTimeoutMs = 30000,
  submitAckPollIntervalMs = 200,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  // F13: source of randomness for the trusted-click target point.
  // Injectable so tests can seed it (humanize.createSeededRandom).
  random = Math.random,
  // F10: curved mouse approach before the trusted click. Default
  // "bezier" (the backlog lists curved trajectories without the
  // "optional" qualifier the keystroke timing carries); "direct"
  // restores the straight F13 move. Kill-switch:
  // WFA_MOUSE_TRAJECTORY=direct, or pass mouseTrajectory explicitly.
  mouseTrajectory = process.env.WFA_MOUSE_TRAJECTORY === "direct" ? "direct" : "bezier",
  // R14 item 5: per-provider density limiter (requirements §三.5).
  // Injectable so tests can use a low threshold + fake clock.
  densityLimiter = sharedDensityLimiter,
} = {}) {
  // R14 item 5: gate the submit on the per-provider density limiter
  // before any page interaction. A submit is the operation that must
  // never fire as a high-density pulse; the limiter only delays when
  // the provider's short-window op count is over the cap, never drops
  // the submit and never throws.
  const density = await densityLimiter.acquire(adapter?.id ?? "unknown");
  // Post-submit ACK, via the adapter's page-state read when it has one.
  // Adapters without buildReadStateJs (e.g. test legacy adapters) cannot
  // be verified: submitTurn keeps the old return-on-dispatch behaviour
  // for them. A failed read is treated as "cannot verify", never as an
  // ACK and never as proof of a landing.
  const canVerifyAck = typeof adapter?.buildReadStateJs === "function";
  const readAckState = async () => {
    if (!canVerifyAck) return null;
    try {
      return await readTurnState(cdp, sessionId, adapter);
    } catch {
      return null;
    }
  };
  // D3 (2026-11-26, fix round 11): a visible stop button is also proof
  // the prompt landed — it only appears while a generation is in flight,
  // and turns in one conversation run strictly serially, so it cannot be
  // left over from an earlier turn. The read already carries it
  // (adapter buildReadStateJs → readTurnState normalises stopVisible);
  // the ACK just never used it. It covers the window where generation
  // started but the user-turn render has not landed in the read yet
  // (REPORT-fc684681.md round 2: stopVisible=true alongside userTurns=1).
  const isAcked = (state, baselineUserTurns) =>
    Boolean(state) &&
    (state.editorEmpty === true ||
      (state.userTurns ?? 0) > baselineUserTurns ||
      state.stopVisible === true);
  // R12 item 3 (2026-11-27, D3-VERIFY-2026-11-27-muse-4f6577c.md §3.3):
  // the 4f6577c FAIL left the ACK false-negative root cause unestablished
  // because no per-poll sampling existed during the ACK wait — the wait
  // discarded every read. Record what each poll sees so the next fix
  // round (or a three-party adjudication) can tell whether the reads
  // started erroring, went stale, or never saw the landing (e.g. the
  // tab navigated to /app/<convId> and the poll could not read the new
  // state). Diagnostics ONLY: isAcked, the 30 s bound and the fail-closed
  // behaviour are unchanged. A sample is one poll: timestamp, the ACK
  // signals, whether the read itself succeeded (readOk false covers both
  // a thrown read — readAckState returns null — and a read that returned
  // no parseable state), and the conversation/tab URL if the read state
  // carries one (it does not today: readTurnState normalises to a fixed
  // key set with no URL, and neither adapter's read-state JS returns
  // one — so url/conversationUrl are null until a read-state change
  // lands; the fields are recorded so that change flows through
  // without touching this sampler).
  // Bounded: a 30 s wait at 200 ms is ~150 polls, two waits ~300. Keep
  // at most SUBMIT_ACK_SAMPLE_CAP samples: the first 10 (right after
  // the click, where a navigation would first show) plus the most
  // recent 50 (the tail that decides the timeout). Older middle samples
  // are dropped, never compacted into lossy aggregates.
  const SUBMIT_ACK_SAMPLE_CAP = 60;
  const SUBMIT_ACK_SAMPLE_HEAD = 10;
  const ackSamples = [];
  const pushAckSample = (state) => {
    const sample = {
      t: now(),
      userTurns: state?.userTurns ?? null,
      editorEmpty: state?.editorEmpty ?? null,
      stopVisible: state?.stopVisible ?? null,
      readOk: state?.readOk ?? false,
      conversationUrl: state?.conversationUrl ?? null,
      url: state?.url ?? null,
    };
    ackSamples.push(sample);
    if (ackSamples.length > SUBMIT_ACK_SAMPLE_CAP) {
      // Drop the oldest sample past the pinned head, keeping the head
      // and the newest tail.
      ackSamples.splice(SUBMIT_ACK_SAMPLE_HEAD, 1);
    }
  };
  const waitForAck = async (baselineUserTurns) => {
    const deadline = now() + submitAckTimeoutMs;
    while (now() < deadline) {
      const state = await readAckState();
      pushAckSample(state);
      if (isAcked(state, baselineUserTurns)) return true;
      await sleep(submitAckPollIntervalMs);
    }
    return false;
  };
  const dispatchEnter = async () => {
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      windowsVirtualKeyCode: 13,
      key: "Enter",
      code: "Enter",
      text: "\r",
    }, sessionId);
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      windowsVirtualKeyCode: 13,
      key: "Enter",
      code: "Enter",
    }, sessionId);
  };

  if (adapter.sendSelector) {
    const startTime = now();
    let lastProbe = null;

    while (now() - startTime < sendButtonTimeoutMs) {
      const probeExpr = `(() => {
        const all = [...document.querySelectorAll(${JSON.stringify(adapter.sendSelector)})];
        const isVisible = (el) => {
          if (!el) return false;
          const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
          if (style && (style.display === "none" || style.visibility === "hidden")) return false;
          if (typeof el.getBoundingClientRect === "function") {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          }
          return true;
        };
        const isEnabled = (el) => Boolean(el && !el.disabled && el.getAttribute("aria-disabled") !== "true");

        const visible = all.filter(isVisible);
        const enabled = visible.filter(isEnabled);

        return {
          exists: all.length > 0,
          visibleCount: visible.length,
          enabledCount: enabled.length,
          visible: visible.length > 0,
          disabled: visible.length > 0 && enabled.length === 0,
        };
      })()`;

      const probeRes = await evaluatePage(cdp, sessionId, {
        expression: probeExpr,
        returnByValue: true,
      }).catch(() => null);

      const val = probeRes?.result?.value;
      lastProbe = val;

      if (val?.exists && val.visible && !val.disabled) {
        // Baseline for the post-click ACK: read before the click so a
        // pre-existing user turn cannot be mistaken for this send.
        const baseline = await readAckState();
        const baselineUserTurns = baseline?.userTurns ?? 0;
        // F13: deliver the click as trusted CDP mouse events at a
        // randomized point inside the button rect, instead of a
        // synthetic .click() dispatched from page JS. The rect probe
        // re-checks the enabled set under the same single-enabled
        // rule as the old click expression; when it yields no usable
        // rect (degenerate geometry, or a probe shape that carries no
        // rect), fall back to the old JS .click() evaluate so the
        // submit still has a path. A trusted click that throws
        // mid-sequence leaves the outcome unknown, so it reports
        // SEND_UNCONFIRMED exactly like a failed click evaluation —
        // the JS fallback never runs after a partial dispatch.
        // ACK verification, the Enter fallback and every error code
        // below are unchanged.
        const rectExpr = `(() => {
          const all = [...document.querySelectorAll(${JSON.stringify(adapter.sendSelector)})];
          const isVisible = (el) => {
            if (!el) return false;
            const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
            if (style && (style.display === "none" || style.visibility === "hidden")) return false;
            if (typeof el.getBoundingClientRect === "function") {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            }
            return true;
          };
          const isEnabled = (el) => Boolean(el && !el.disabled && el.getAttribute("aria-disabled") !== "true");

          const visible = all.filter(isVisible);
          const enabled = visible.filter(isEnabled);

          if (enabled.length === 1) {
            const r = enabled[0].getBoundingClientRect();
            return { enabledCount: 1, rect: { x: r.x, y: r.y, width: r.width, height: r.height } };
          }
          if (enabled.length === 0) {
            return { enabledCount: 0, reason: visible.length ? "disabled" : "missing" };
          }
          return { enabledCount: enabled.length, reason: "ambiguous" };
        })()`;

        const clickExpr = `(() => {
          const all = [...document.querySelectorAll(${JSON.stringify(adapter.sendSelector)})];
          const isVisible = (el) => {
            if (!el) return false;
            const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
            if (style && (style.display === "none" || style.visibility === "hidden")) return false;
            if (typeof el.getBoundingClientRect === "function") {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            }
            return true;
          };
          const isEnabled = (el) => Boolean(el && !el.disabled && el.getAttribute("aria-disabled") !== "true");

          const visible = all.filter(isVisible);
          const enabled = visible.filter(isEnabled);

          if (enabled.length === 1) {
            const btn = enabled[0];
            btn.click();
            return { clicked: true };
          }
          if (enabled.length === 0) {
            return { clicked: false, reason: visible.length ? "disabled" : "missing" };
          }
          return { clicked: false, reason: "ambiguous" };
        })()`;

        let clickRes;
        let clickMechanism = "trusted";
        let trustedAttempted = false;
        try {
          const rectRes = await evaluatePage(cdp, sessionId, {
            expression: rectExpr,
            returnByValue: true,
          });
          const rectVal = rectRes && !rectRes.exceptionDetails ? rectRes.result?.value : null;
          if (rectVal && Number.isInteger(rectVal.enabledCount)) {
            if (rectVal.enabledCount === 1) {
              const point = randomPointInRect(rectVal.rect, random);
              if (point) {
                trustedAttempted = true;
                // F10: approach along a curved Bezier path (Fitts' law
                // duration) instead of jumping straight to the point.
                await dispatchTrustedClick(cdp, sessionId, point, {
                  from: mouseTrajectory === "bezier" ? randomApproachStart(point, random) : null,
                  trajectory: mouseTrajectory,
                  random,
                  sleep,
                });
                clickRes = { result: { value: { clicked: true } } };
              }
              // Degenerate rect (no point): fall through to the JS
              // .click() path below.
            } else {
              clickRes = { result: { value: { clicked: false, reason: rectVal.reason || "missing" } } };
            }
          }
          // A rect probe that returns no usable shape (legacy mocks,
          // adapters without geometry) also falls through to JS .click().
        } catch (cause) {
          if (trustedAttempted) {
            const err = new WfaError("SEND_UNCONFIRMED", "CDP trusted click outcome unknown; automatic retry forbidden");
            err.cause = cause;
            throw err;
          }
          // Probe failed before any dispatch: JS fallback below.
        }
        if (!clickRes) {
          clickMechanism = "js-fallback";
          try {
            clickRes = await evaluatePage(cdp, sessionId, {
              expression: clickExpr,
              returnByValue: true,
            });
          } catch (cause) {
            const err = new WfaError("SEND_UNCONFIRMED", "CDP click outcome unknown; automatic retry forbidden");
            err.cause = cause;
            throw err;
          }
        }

        if (!clickRes || clickRes.exceptionDetails) {
          const err = new WfaError("SEND_UNCONFIRMED", "Click evaluation raised an exception or returned empty; outcome unknown");
          throw err;
        }

        const outcome = clickRes.result?.value;
        if (outcome?.clicked === true) {
          // A dispatched click is not a landed send (see the header
          // comment): verify the ACK, and only then report success.
          // When the page state cannot be read at all, keep the old
          // return-on-dispatch behaviour rather than failing a send
          // that may have landed.
          if (!canVerifyAck || baseline == null) {
            return { submittedAt: now(), method: "click", ackSamples, clickMechanism };
          }
          if (await waitForAck(baselineUserTurns)) {
            return { submittedAt: now(), method: "click", ackSamples, clickMechanism };
          }
          // R12 item 4 (2026-11-27, verification report §4.2): the Enter
          // fallback used to fire unconditionally after the first ACK
          // wait failed — after a click that had already landed, Enter
          // was still dispatched at 30 s (submitAttempts=[click,
          // enter-fallback], userTurns=1, no duplicate that round, but
          // the path itself has double-submit risk). The fallback must
          // only fire when the prompt is provably still unsent, so
          // re-check immediately before firing it. This is a guard on
          // the fallback, not a change to the ACK detection logic:
          // isAcked is exactly "editor empty OR a new user turn OR
          // stop visible", and its negation is the still-unsent
          // condition below. Exception (user decision 2026-11-27):
          // when the re-check read itself fails, the landing is
          // unknown, but Enter still fires — the prompt was typed
          // once, so if the click sent it the editor is empty and
          // Enter is a no-op, and if the editor still holds it the
          // click did not send it and Enter sends it once. The root
          // fix is (1) ensuring the send succeeds and (2) an accurate
          // confirmation; until those land, Enter on an unknown
          // landing cannot duplicate the prompt.
          const recheckState = await readAckState();
          pushAckSample(recheckState);
          if (recheckState != null && isAcked(recheckState, baselineUserTurns)) {
            // The click landed; the ACK poll just missed it. Return
            // success on the click and never dispatch Enter.
            return { submittedAt: now(), method: "click", ackSamples, clickMechanism };
          }
          // recheckState == null means the re-check read itself
          // failed, so the landing is unknown. Fall through to the
          // Enter fallback (user decision 2026-11-27, see above):
          // the samples record the failed read, and the Enter is
          // safe because the prompt was typed once.
          // The click dispatched but the page shows no landing: the
          // editor still holds the prompt and no new user turn
          // appeared within the bound. That is positive evidence of a
          // no-op click under the completion wait's own ACK standard,
          // so — and only so — one Enter attempt is a new first
          // submit, not a retry. This never runs when the click
          // outcome itself was unknown (throw/empty/invalid result):
          // those paths throw SEND_UNCONFIRMED below with no Enter,
          // per the T4 invariant.
          await dispatchEnter();
          if (await waitForAck(baselineUserTurns)) {
            return { submittedAt: now(), method: "enter-fallback", ackSamples, clickMechanism };
          }
          // D3 (2026-11-26, live REPORT-568eea8e.md): the terminal
          // evidence hardcodes method "click" (cdp-engine.js), so a live
          // report cannot tell whether the Enter fallback ran at all.
          // Record the attempts on the error so the next live round can
          // distinguish "click only" from "click + Enter, both no-op".
          // R12 item 3: also attach the bounded per-poll samples.
          const err = new WfaError(
            "SEND_UNCONFIRMED",
            "Send button clicked but no user turn appeared, the editor still holds the prompt, and no generation started; Enter fallback also did not submit; automatic retry forbidden"
          );
          err.submitAttempts = ["click", "enter-fallback"];
          err.ackSamples = ackSamples;
          err.clickMechanism = clickMechanism;
          throw err;
        }

        if (outcome?.clicked === false) {
          if (outcome.reason === "ambiguous") {
            const err = new WfaError("SEND_BUTTON_AMBIGUOUS", "Multiple eligible send buttons; no click performed");
            throw err;
          }
          if (outcome.reason === "missing" || outcome.reason === "disabled") {
            await sleep(pollIntervalMs);
            continue; // proven no click happened
          }
        }

        const err = new WfaError("SEND_UNCONFIRMED", "Invalid CDP click result; automatic retry forbidden");
        throw err;
      }

      await sleep(pollIntervalMs);
    }

    if (!lastProbe?.exists || !lastProbe.visible) {
      throw new WfaError("SEND_BUTTON_MISSING", `Send button not found or not visible for ${adapter.id}`);
    }
    if (lastProbe?.disabled) {
      throw new WfaError("SEND_BUTTON_DISABLED", `Send button remained disabled after prompt input for ${adapter.id}`);
    }
    throw new WfaError("SEND_BUTTON_MISSING", `Send button could not be clicked for ${adapter.id}`);
  }

  // Fallback path ONLY for adapters lacking sendSelector. Same ACK
  // verification as the click path when the adapter can report page
  // state; adapters that cannot are unchanged (return on dispatch).
  const enterBaseline = await readAckState();
  const enterBaselineUserTurns = enterBaseline?.userTurns ?? 0;
  await dispatchEnter();

  if (canVerifyAck && enterBaseline != null) {
    if (await waitForAck(enterBaselineUserTurns)) {
      return { submittedAt: now(), method: "enter", ackSamples };
    }
    // R12 item 3: same per-poll diagnostics as the click path.
    const err = new WfaError(
      "SEND_UNCONFIRMED",
      "Enter dispatched but no user turn appeared and the editor still holds the prompt; automatic retry forbidden"
    );
    err.ackSamples = ackSamples;
    throw err;
  }

  return { submittedAt: now(), method: "enter", ackSamples };
}

export async function readTurnState(cdp, sessionId, adapter, { targetId } = {}) {
  // D8: activate the tab before reading so a throttled/frozen background
  // tab does not hang or return stale state. Best-effort: a failed
  // activation must not fail the read — the evaluate below still reports
  // whatever the page shows. No activation happens when the caller does
  // not know the targetId.
  if (targetId) {
    try { await activateTab(cdp, targetId); } catch {}
  }

  const expression = adapter.buildReadStateJs();
  const res = await evaluatePage(cdp, sessionId, {
    expression,
    returnByValue: true,
  });

  const raw = res?.result?.value;
  if (!raw) {
    return {
      userTurns: 0,
      answerTurns: 0,
      answerText: "",
      answerActionsVisible: null,
      pendingCount: 0,
      modelTextChars: 0,
      answerTextFull: "",
      stopVisible: false,
      editorEmpty: false,
      title: "",
      hasChallenge: false,
      loggedOut: false,
      hasProseMirror: false,
      hasMobileComposer: false,
      signedIn: false,
      signedOut: false,
      pageError: null,
      // D7: no page state was read, so nothing was parked.
      // D5: no value came back from the page, so the read did not succeed —
      // the alive/dead classifier must see this as unresponsive, not as a
      // genuinely empty page.
      readOk: false,
      parked: false,
    };
  }

  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    let pageError = null;
    if (parsed.pageError && typeof parsed.pageError === "object") {
      pageError = {
        reason: parsed.pageError.reason === "provider_rate_limited" || parsed.pageError.reason === "conversation_invalidated"
          ? parsed.pageError.reason
          : "provider_error",
        message: typeof parsed.pageError.message === "string" ? parsed.pageError.message : "",
      };
    }

    const state = {
      userTurns: Number(parsed.userTurns) || 0,
      answerTurns: Number(parsed.answerTurns) || 0,
      answerText: typeof parsed.answerText === "string" ? parsed.answerText : "",
      answerActionsVisible: parsed.answerActionsVisible === null || parsed.answerActionsVisible === undefined
        ? null
        : Boolean(parsed.answerActionsVisible),
      pendingCount: Number.isInteger(parsed.pendingCount) ? parsed.pendingCount : 0,
      // D5 fix: page-level full-text signals from the Gemini adapter
      // (textContent-based; absent — e.g. older mocks or other providers —
      // means "no full-text signal", never a claim of text).
      modelTextChars: Number.isInteger(parsed.modelTextChars) ? parsed.modelTextChars : 0,
      answerTextFull: typeof parsed.answerTextFull === "string" ? parsed.answerTextFull : "",
      stopVisible: Boolean(parsed.stopVisible),
      editorEmpty: parsed.editorEmpty !== null && parsed.editorEmpty !== undefined ? Boolean(parsed.editorEmpty) : null,
      title: typeof parsed.title === "string" ? parsed.title : "",
      hasChallenge: Boolean(parsed.hasChallenge),
      loggedOut: Boolean(parsed.loggedOut),
      hasProseMirror: Boolean(parsed.hasProseMirror),
      hasMobileComposer: Boolean(parsed.hasMobileComposer),
      signedIn: Boolean(parsed.signedIn),
      signedOut: Boolean(parsed.signedOut),
      pageError,
      // D5: the evaluate returned a parseable page state, so the page
      // answered this read. The alive/dead classifier uses this to tell a
      // responsive-but-paused page from an unresponsive one.
      readOk: true,
      parked: false,
    };

    // D7: a challenged tab is parked on about:blank immediately, while the
    // state returned here is still the challenged one — so callers report
    // human_verification_required and a retry opens a fresh tab instead
    // of inheriting the interstitial. Detection is the adapter's own
    // (isChallengedState), not a second detector.
    if (isChallengedState(state, adapter)) {
      const park = await parkChallengedTab(cdp, sessionId);
      state.parked = park.parked;
    }
    return state;
  } catch {
    return {
      userTurns: 0,
      answerTurns: 0,
      answerText: "",
      answerActionsVisible: null,
      pendingCount: 0,
      modelTextChars: 0,
      answerTextFull: "",
      stopVisible: false,
      editorEmpty: null,
      title: "",
      hasChallenge: false,
      loggedOut: false,
      hasProseMirror: false,
      hasMobileComposer: false,
      signedIn: false,
      signedOut: false,
      pageError: null,
      // D5: the page state could not be parsed, so the read did not succeed.
      readOk: false,
      parked: false,
    };
  }
}

export async function waitForCompletion(cdp, sessionId, adapter, {
  baselineAnswerTurns = 0,
  baselineUserTurns = 0,
  baselineAnswerText = "",
  settleMs = 4000,
  unresolvedGraceMs = 6000,
  stopGraceMs = 60000,
  hardTimeoutMs = 900000,
  stallTimeoutMs = 420000,
  ackTimeoutMs = 30000,
  pollIntervalMs = 500,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  signal,
  // D8: targetId of the tab being read, when the caller knows it. The tab
  // is activated once before the first read so a throttled background tab
  // does not hang the wait. Callers that do not know the targetId omit it
  // and behaviour is unchanged.
  targetId = null,
  // D5 (coordinator wiring): pause tracker from stall-measurement.js.
  // Sampled once per poll; a throwing tracker must never break the wait.
  pauseTracker = null,
  // D5 fix: continued-wait budget for a paused-but-alive turn (see
  // src/stall-alive.js). Bounded by this AND by hardTimeoutMs. Not a CLI
  // flag: the default applies to every CDP turn; the hard timeout stays
  // the operator's control (--timeout).
  continuedWaitBudgetMs = DEFAULT_CONTINUED_WAIT_BUDGET_MS,
  // D5 fix: extra sink for stall decisions, in addition to the pause
  // tracker. Best-effort; a throwing sink must never break the wait.
  onStallDecision = null,
  // D5 fix (2026-11-26, REPORT-02360b8c run1): stale-pending completion.
  // A completed Gemini reply can sit unfinalised in a background tab with
  // pendingCount stuck > 0 and no stop button while the page already holds
  // the full answer. `stalePendingMs` is how long the pending count AND
  // the page-level full text must both stay frozen before that state
  // counts as completion; it defaults to the stall boundary
  // (stallTimeoutMs, 420 s — NOT raised as the fix). `stalePendingMinChars`
  // is the floor for "full answer text present": observed genuine thinking
  // pauses all stuck at 18-25 chars of emitted text, so a frozen full
  // text below this floor never completes through this path.
  stalePendingMs = stallTimeoutMs,
  stalePendingMinChars = 1000,
} = {}) {
  const startTime = now();
  let lastProgressAt = startTime;
  let lastActivityAt = startTime;
  let lastPendingCount = 0;
  let lastModelTextChars = 0;
  // D5 fix: when each in-flight signal last changed. A merely present
  // pendingCount is not activity (see the deleted refresh below); only a
  // change restarts these clocks.
  let pendingStableSince = startTime;
  let modelTextStableSince = startTime;
  let stalePendingConfirmDone = false;
  let hasAcked = false;
  let lastBelongsToCurrentTurn = false;
  let lastAnswerChars = 0;
  let lastAnswerText = "";
  let lastState = null;
  let stopVisibleSince = null;
  let unresolvedSince = null;
  // 三方裁决（2026-11-25 第七轮 3:0）：ChatGPT 的完成一律要求正面信号，
  // 停止按钮不参与完成判定（实测 0x0 且回答结束后长期不翻转）。
  const requiresActions = adapter.requiresCompletionActions === true;

  if (!Number.isFinite(stalePendingMs) || stalePendingMs <= 0) {
    throw new Error("INVALID_STALE_PENDING_MS");
  }
  if (!Number.isFinite(stalePendingMinChars) || stalePendingMinChars < 0) {
    throw new Error("INVALID_STALE_PENDING_MIN_CHARS");
  }

  // D5 fix: alive/dead stall policy. Decisions flow into the pause tracker
  // (recordDecision) so they land in the same opt-in pause-event log, and
  // to the caller's onStallDecision sink. Both are best-effort.
  const aliveStallPolicy = createAliveStallPolicy({
    stallTimeoutMs,
    continuedWaitBudgetMs,
    now,
    onDecision: (decision) => {
      try {
        pauseTracker?.recordDecision?.(decision);
      } catch {}
      try {
        onStallDecision?.(decision);
      } catch {}
    },
  });

  // D8: activate the tab once, before the first read — not on every poll,
  // so the window is not repeatedly disturbed while the turn runs.
  // Best-effort: a failed activation must not fail the completion wait;
  // the reads that follow still report whatever the page shows.
  if (targetId) {
    try { await activateTab(cdp, targetId); } catch {}
  }

  while (true) {
    if (signal?.aborted) {
      const err = new Error("Operation cancelled");
      err.code = "CANCELLED";
      throw err;
    }
    const elapsedMs = now() - startTime;
    if (elapsedMs >= hardTimeoutMs) {
      return {
        status: "needs_human",
        reason: "hard_timeout",
        text: lastBelongsToCurrentTurn ? (lastState?.answerText || "") : "",
        elapsedMs,
        evidence: buildEvidence(lastState, now() - lastProgressAt),
      };
    }

    const state = await readTurnState(cdp, sessionId, adapter);
    lastState = state;

    // D5: one pause-tracker sample per poll (pending count, answer
    // length, answer turns). Best-effort: never breaks the wait.
    if (pauseTracker && typeof pauseTracker.sample === "function") {
      try {
        pauseTracker.sample({
          pendingCount: Number.isInteger(state.pendingCount) ? state.pendingCount : null,
          answerChars: typeof state.answerText === "string" ? state.answerText.length : null,
          answerTurns: Number.isInteger(state.answerTurns) ? state.answerTurns : null,
        });
      } catch {}
    }

    // 真机证据（2026-11-24）：续聊时 userTurns 已+1 但 answerTurns 未增，页面唯一文本是上一轮
    // 旧答案（smoke-actions2: answerTurns=1, 20575 字符旧答案却返回 completed）。
    // 本轮新答案判定：轮次增加，或（原地覆写时）文本相对基线发生变化。文本必须非空。
    // 三方 3:0（2026-11-25）：改为每轮采样即时重算，不用粘滞标志；轮次回退或归属不明时
    // 立即失去候选资格，终态分支不得回退到历史正文。
    const currentAnswerText = (state.answerText || "").trim();
    const baseText = String(baselineAnswerText || "").trim();
    const isNewTurn = state.answerTurns > baselineAnswerTurns;
    // 仅在显式提供基线文本时才用文本变化判定（覆盖原地覆写）；未提供时不可凭任意非空历史文本判新，
    // 否则会破坏 pre-ACK 的 rate-limit 快速失败等既有语义。
    const textChanged = baseText ? currentAnswerText !== baseText : false;
    const belongs = Boolean(currentAnswerText) && (isNewTurn || textChanged);
    lastBelongsToCurrentTurn = belongs;

    if (state.stopVisible) {
      if (stopVisibleSince === null) stopVisibleSince = now();
      unresolvedSince = null;
    } else {
      stopVisibleSince = null;
    }

    const challenged = isChallengedState(state, adapter);

    if (challenged) {
      // D7: readTurnState already parks a challenged tab; retry the park
      // once here only if that park did not succeed, so the challenged
      // page is not left in place for a retry to inherit.
      const parked = state.parked === true
        ? true
        : (await parkChallengedTab(cdp, sessionId)).parked;
      return {
        status: "needs_human",
        reason: "human_verification_required",
        text: belongs ? (state.answerText || "") : "",
        elapsedMs: now() - startTime,
        parked,
        evidence: { ...buildEvidence(state, now() - lastProgressAt), parked },
      };
    }

    // Tier 1 (pre-ACK): only fatal rate-limit fast-fails, to avoid 30s send_unconfirmed dead-wait
    if (state.pageError?.reason === "provider_rate_limited" && !belongs) {
      return {
        status: "needs_human",
        reason: "provider_rate_limited",
        text: belongs ? (state.answerText || "") : "",
        elapsedMs: now() - startTime,
        evidence: buildEvidence(state, now() - lastProgressAt),
      };
    }

    if (!hasAcked) {
      const ackConfirmed = (state.userTurns > baselineUserTurns) || (state.editorEmpty === true);
      if (ackConfirmed) {
        hasAcked = true;
        lastProgressAt = now();
        lastActivityAt = now();
        lastPendingCount = Number.isInteger(state.pendingCount) ? state.pendingCount : 0;
        lastAnswerText = state.answerText || "";
        lastAnswerChars = lastAnswerText.length;
        // D5 fix: ACK establishes the baselines for the stale-pending
        // clocks too — pre-ACK silence must not count as a frozen page.
        lastModelTextChars = Number.isInteger(state.modelTextChars) ? state.modelTextChars : 0;
        pendingStableSince = now();
        modelTextStableSince = now();
      } else {
        if (now() - startTime >= ackTimeoutMs) {
          return {
            status: "stalled",
        reason: "send_unconfirmed",
        text: belongs ? (state.answerText || "") : "",
            elapsedMs: now() - startTime,
            evidence: buildEvidence(state, now() - lastProgressAt),
          };
        }
        await sleep(pollIntervalMs);
        continue;
      }
    }

    // Tier 2 (post-ACK): all page errors, still protecting a current-turn answer
    if (state.pageError && !belongs) {
      return {
        status: "needs_human",
        reason: state.pageError.reason,
        text: belongs ? (state.answerText || "") : "",
        elapsedMs: now() - startTime,
        evidence: buildEvidence(state, now() - lastProgressAt),
      };
    }

    const currentText = state.answerText || "";
    const currentChars = currentText.length;
    const currentPendingCount = !requiresActions && Number.isInteger(state.pendingCount)
      ? state.pendingCount
      : 0;
    const currentModelTextChars = Number.isInteger(state.modelTextChars) ? state.modelTextChars : 0;
    const textProgressed = currentChars > lastAnswerChars || (currentText && currentText !== lastAnswerText);
    const pendingProgressed = !requiresActions && currentPendingCount > 0 && currentPendingCount !== lastPendingCount;
    // D5 fix: the page-level full text (textContent) growing is progress
    // too — during run1's early phase text streamed into pending spans
    // while the extractor's innerText stayed frozen at 43 chars. Any
    // change counts: growth, or a shrink from a replaced response.
    const modelTextProgressed = currentModelTextChars !== lastModelTextChars;
    const pendingChanged = currentPendingCount !== lastPendingCount;
    if (textProgressed || pendingProgressed || modelTextProgressed) {
      lastProgressAt = now();
      lastActivityAt = now();
      // D5 fix: progress ends the silence episode, so a later silence gets
      // a fresh continued-wait budget instead of reusing a spent one.
      aliveStallPolicy.noteProgress();
      if (textProgressed) {
        lastAnswerChars = currentChars;
        lastAnswerText = currentText;
      }
      unresolvedSince = null;
    }
    // D5 fix: the stability clocks restart only when the value actually
    // changes — a frozen count is not activity, however large it is.
    if (pendingChanged) pendingStableSince = now();
    if (modelTextProgressed) {
      modelTextStableSince = now();
      lastModelTextChars = currentModelTextChars;
    }
    lastPendingCount = currentPendingCount;

    const stopVisibleForMs = stopVisibleSince === null ? 0 : now() - stopVisibleSince;
    const stopGone = !state.stopVisible;
    const stopDegraded = state.stopVisible && stopVisibleForMs >= stopGraceMs;
    // D5 fix (2026-11-26, REPORT-02360b8c run1): the old refresh below
    // treated a merely present pendingCount as activity, so with pending
    // stuck at 666 `lastActivityAt` was refreshed on every poll and
    // `settled` could never become true — the turn sat "paused" for 13.8
    // min until the hard timeout even though nothing had changed. Removed:
    // activity now means a change (text, pending count, or page-level full
    // text — see the progress branch above). The stop button keeps its own
    // gate: `stopGateSatisfied` still requires it gone, or visible for
    // >= stopGraceMs. ChatGPT is unaffected: this block never ran when
    // requiresActions is true.

    const hasAnswer = currentAnswerText.length > 0;
    const settled = requiresActions
      ? (now() - lastProgressAt) >= settleMs
      : (now() - lastActivityAt) >= settleMs;
    // 若 adapter 提供回答完成标记（如 Gemini 的 message-actions / ChatGPT 的动作栏），
    // 它必须为 true 才算完成。对声明 requiresCompletionActions 的 provider，字段缺失
    // 一律视为"无正面信号"（不得当作 true，否则等于没有门禁）。
    // 真机证据（2026-11-24）：Gemini 长思考暂停时停止按钮会消失，仅靠 stopGone 会把
    // 只输出了 18 字符的回答判为完成，而完整回答（20575 字符）要几十秒后才继续生成。
    const actionsDone = isActionsDone(state, requiresActions);
    // 停止按钮只对未声明 requiresCompletionActions 的 provider 参与完成判定。
    // ChatGPT 实测（2026-11-25，三次 400ms 逐帧）：生成期该按钮 getBoundingClientRect 为 0x0；
    // 回答结束后 45 秒仍未翻回发送箭头。它既不能判完成，也不能做活动否决。
    const stopGateSatisfied = requiresActions ? true : (stopGone || stopDegraded);

    // D5 fix (2026-11-26, REPORT-02360b8c run1): stale-pending
    // completion. A page that proves completion is not a stall, so this
    // runs before the stall classification below. All of these must hold
    // for the whole stale window, and the candidate is confirmed with one
    // fresh read (which also re-activates the tab, D8 — a throttled
    // background tab can unfreeze its finalisation pass on activation)
    // before the turn completes:
    //   - no stop control (stopGone);
    //   - pendingCount frozen above zero (no streaming activity);
    //   - the full answer text present and frozen (modelTextChars, the
    //     textContent length of the last model-response, at or above
    //     stalePendingMinChars);
    //   - no positive completion signal yet (otherwise the normal
    //     completion below fires with reason "completed").
    // The returned text is the page-level full text (answerTextFull), not
    // the extractor's frozen innerText — run1 would otherwise "complete"
    // with 43 chars while the page holds 29,970.
    // Residual risk, recorded not hidden: a genuine long thinking pause
    // after a long partial answer, with the stop button already gone,
    // would also satisfy this after stalePendingMs of silence. The
    // observed genuine pauses all stuck at 18-25 chars of emitted text
    // (2026-11-25: pending 378, chars 18-25, then completed at 7,803),
    // i.e. below stalePendingMinChars, and the window defaults to the
    // 420 s stall boundary — but a pause past 420 s with a long partial
    // answer cannot be told apart from a completed-but-unfinalised one
    // from this data, so a completion through this path is labelled
    // `completed_stale_pending` with the counts in evidence.
    const stalePendingCandidate = !requiresActions
      && belongs && hasAnswer && stopGone && !actionsDone
      && currentPendingCount > 0
      && (now() - pendingStableSince) >= stalePendingMs
      && (now() - modelTextStableSince) >= stalePendingMs
      && currentModelTextChars >= stalePendingMinChars;
    if (stalePendingCandidate) {
      if (!stalePendingConfirmDone) {
        stalePendingConfirmDone = true;
        let confirmed = null;
        try {
          if (targetId) {
            try { await activateTab(cdp, targetId); } catch {}
          }
          confirmed = await readTurnState(cdp, sessionId, adapter, targetId ? { targetId } : {});
        } catch {}
        if (confirmed) {
          lastState = confirmed;
          const confirmText = (confirmed.answerText || "").trim();
          const confirmBelongs = Boolean(confirmText)
            && (confirmed.answerTurns > baselineAnswerTurns || (baseText ? confirmText !== baseText : false));
          const confirmModelTextChars = Number.isInteger(confirmed.modelTextChars) ? confirmed.modelTextChars : 0;
          const confirmPendingCount = !requiresActions && Number.isInteger(confirmed.pendingCount)
            ? confirmed.pendingCount
            : 0;
          const confirmActionsDone = isActionsDone(confirmed, requiresActions);
          if (confirmBelongs && !confirmed.stopVisible && !confirmActionsDone
              && confirmPendingCount > 0 && confirmPendingCount === currentPendingCount
              && confirmModelTextChars === currentModelTextChars
              && confirmModelTextChars >= stalePendingMinChars) {
            const fullText = (confirmed.answerTextFull || "").trim();
            return {
              status: "completed",
              reason: "completed_stale_pending",
              text: fullText || confirmed.answerText || "",
              elapsedMs: now() - startTime,
              evidence: {
                ...buildEvidence(confirmed, now() - lastProgressAt),
                stopVisibleForMs,
                stopSignalDegraded: stopDegraded,
                stalePending: true,
                answerTextFullUsed: fullText.length > 0,
                // The gap that diagnosed run1: extractor chars (43) vs the
                // full text present on the page (29,970), with pending stuck.
                modelTextChars: confirmModelTextChars,
                pendingCount: confirmPendingCount,
                pendingStableMs: now() - pendingStableSince,
                modelTextStableMs: now() - modelTextStableSince,
                ...(aliveStallPolicy.decisions().length
                  ? { stallDecisions: aliveStallPolicy.decisions() }
                  : {}),
              },
            };
          }
          // Confirm did not hold (or the fresh read showed progress or a
          // signal): keep polling on the current data. A later progress
          // resets the confirm flag via the candidate going false below.
        }
      }
    } else {
      stalePendingConfirmDone = false;
    }

    if (now() - lastProgressAt >= stallTimeoutMs) {
      if (!requiresActions) {
        // D5 fix: 420 s is a classification boundary, not a stall
        // declaration. A paused-but-alive turn (page responsive,
        // pendingCount > 0) keeps waiting under the continued-wait budget
        // and is re-classified on every poll; a dead turn is declared
        // stalled exactly as before. The decision is recorded in the pause
        // log via the policy's onDecision sink and in evidence below.
        // stopVisible is deliberately NOT an alive signal: Gemini's stop
        // button disappears during a long-thinking pause (see the completed
        // branch comment below), so only pendingCount counts as in-flight.
        const outcome = aliveStallPolicy.evaluate({
          silentMs: now() - lastProgressAt,
          pendingCount: Number.isInteger(state.pendingCount) ? state.pendingCount : 0,
          // A state object without readOk (e.g. older mocks) came from a
          // read that returned a value, so it counts as responsive.
          readOk: state.readOk !== false,
          completionSignal: state.answerActionsVisible === true,
          answerChars: currentChars,
          answerTurns: Number.isInteger(state.answerTurns) ? state.answerTurns : null,
        });
        if (outcome.action === "stalled") {
          return {
            status: "stalled",
            reason: "no_progress",
            text: belongs ? (state.answerText || "") : "",
            elapsedMs: now() - startTime,
            evidence: {
              ...buildEvidence(state, now() - lastProgressAt),
              stallDecision: outcome.decision,
            },
          };
        }
        // Alive: fall through to the completion checks below, then keep
        // polling until progress resumes, the page goes dead, the
        // continued-wait budget runs out, or hardTimeoutMs hits.
      } else if (belongs && hasAnswer && !actionsDone) {
        // ChatGPT（三方裁决 B@180，2026-11-25 3:0）：正文为空说明仍在思考，等到 hardTimeout；
        // 正文非空且已归属本轮、却连续 stallTimeoutMs 仍拿不到正面信号 → 缺信号退出（非成功）。
        // 绝不因超时把缺信号的正文标成 completed。
        return {
          status: "stalled",
          reason: "no_completion_signal",
          text: state.answerText || "",
          elapsedMs: now() - startTime,
          evidence: {
            ...buildEvidence(state, now() - lastProgressAt),
            completionSignalMissing: true,
          },
        };
      }
    }

    // 必须确认本轮产生了新答案，才允许 completed；否则旧答案会从各终态分支泄漏（裁决见 wfa-resume-bug-verdict.md）。
    if (belongs && hasAnswer && settled && stopGateSatisfied && actionsDone) {
      return {
        status: "completed",
        reason: !requiresActions && stopDegraded ? "completed_stop_signal_unreliable" : "completed",
        text: state.answerText,
        elapsedMs: now() - startTime,
        evidence: {
          ...buildEvidence(state, now() - lastProgressAt),
          stopVisibleForMs,
          stopSignalDegraded: stopDegraded,
          // D5 fix: a run that kept waiting past 420 s because it was
          // paused-but-alive records that here (and in the pause log),
          // so a later read can tell throttling from a freeze.
          ...(aliveStallPolicy.decisions().length
            ? { stallDecisions: aliveStallPolicy.decisions() }
            : {}),
        },
      };
    }

    // ChatGPT（三方 3:0）：无正面信号的空正文不得靠 settle+grace 判 MESSAGE_SELECTOR_UNRESOLVED，
    // 只有已取得本轮动作栏证据、正文仍提取不到时才走该分支。
    // D5 fix: the Gemini branch additionally requires pendingCount 0. The
    // old `settled` was false while pending nodes were reported (the
    // presence refresh kept lastActivityAt fresh), so a stuck-pending page
    // could never reach this branch; with that refresh removed, `settled`
    // alone no longer proves the provider finished — a pending count still
    // in flight means generation (or a stale-pending completion) is the
    // question, not an unresolved selector. The stall / stale-pending
    // paths above own the pending > 0 shape.
    const unresolvedCandidate = requiresActions
      ? (state.answerTurns > baselineAnswerTurns && actionsDone && settled && !hasAnswer)
      : (state.answerTurns > baselineAnswerTurns && stopGone && settled && !hasAnswer && currentPendingCount === 0);
    if (unresolvedCandidate) {
      if (unresolvedSince === null) {
        unresolvedSince = now();
      } else if (now() - unresolvedSince >= unresolvedGraceMs) {
        const confirm = await readTurnState(cdp, sessionId, adapter);
        lastState = confirm;
        const confirmHasAnswer = (confirm.answerText || "").trim().length > 0;
        const confirmStopGone = !confirm.stopVisible;
        const confirmActionsDone = isActionsDone(confirm, requiresActions);
        const confirmPendingCount = !requiresActions && Number.isInteger(confirm.pendingCount)
          ? confirm.pendingCount
          : 0;
        const confirmCandidate = requiresActions
          ? (confirm.answerTurns > baselineAnswerTurns && confirmActionsDone && confirmHasAnswer === false)
          : (confirm.answerTurns > baselineAnswerTurns && confirmStopGone && confirmHasAnswer === false && confirmPendingCount === 0);
        if (confirmCandidate) {
          return {
            status: "failed",
            reason: "MESSAGE_SELECTOR_UNRESOLVED",
            text: "",
            elapsedMs: now() - startTime,
            evidence: buildEvidence(confirm, now() - lastProgressAt),
          };
        }
        unresolvedSince = null;
      }
    } else {
      unresolvedSince = null;
    }

    await sleep(pollIntervalMs);
  }
}

export function classifyRunError(error) {
  const code = error?.code || "UNKNOWN_ERROR";
  const message = error?.message || String(error);
  const conversationInvalidatedPattern =
    /conversation not found|chat not found|context length|maximum context|对话不存在|上下文过长|会话已失效/i;

  if (
    code === "CONVERSATION_INVALIDATED" ||
    conversationInvalidatedPattern.test(message) ||
    conversationInvalidatedPattern.test(code)
  ) {
    return {
      state: "failed",
      code: "CONVERSATION_INVALIDATED",
      detail: message,
    };
  }

  if (
    code === "HUMAN_VERIFICATION_REQUIRED" ||
    code === "LOGIN_REQUIRED" ||
    code === "SEND_BUTTON_MISSING" ||
    code === "SEND_BUTTON_DISABLED" ||
    code === "SEND_BUTTON_AMBIGUOUS" ||
    code === "PROMPT_NOT_TYPED" ||
    /cloudflare|human_verification|challenges\.cloudflare|captcha|just a moment|security check|sign in|log in/i.test(message) ||
    /cloudflare|human_verification|challenges\.cloudflare|captcha|just a moment|security check|sign in|log in/i.test(code)
  ) {
    return {
      state: "needs_human",
      code: code === "UNKNOWN_ERROR" ? "HUMAN_VERIFICATION_REQUIRED" : code,
      detail: message,
    };
  }

  return {
    state: "failed",
    code,
    detail: message,
  };
}
