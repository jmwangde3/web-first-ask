import { buildScopeRootsJs, buildSharedDownloadTriggerJs, DEFAULT_DOWNLOAD_SELECTORS } from "./adapters/download-scope.js";

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { WfaError } from "../errors.js";
import { RESTRICTION_TITLE_PATTERN, RESTRICTION_URL_PATTERN } from "./risk-halt.js";
import {
  generateMousePath,
  getLastCursor,
  setLastCursor,
  humanTypeText,
  isHumanizeEnabled,
} from "./humanize.js";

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

const anchorTargetByBrowser = new Map();
const anchorCreationByBrowser = new Map();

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

export const DEFAULT_TARGET_TIMEZONE = "Asia/Tokyo";

export function getSystemTimezone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === "string" && tz.trim() ? tz.trim() : null;
  } catch {
    return null;
  }
}

export function pickHumanPoint(rect, random = Math.random) {
  const r1 = Math.max(0, Math.min(1, Number(random()) || 0));
  const r2 = Math.max(0, Math.min(1, Number(random()) || 0));
  const rx = 0.25 + r1 * 0.5;
  const ry = 0.25 + r2 * 0.5;
  return {
    x: Math.round((rect.left + rect.width * rx) * 100) / 100,
    y: Math.round((rect.top + rect.height * ry) * 100) / 100,
  };
}

export async function humanClickAt(cdp, sessionId, x, y, {
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  random = Math.random,
  curved = isHumanizeEnabled(),
  from,
  recheckPoint = null,
} = {}) {
  const hoverDelay = 40 + Math.floor(Math.max(0, Math.min(1, Number(random()) || 0)) * 61);
  const pressDelay = 80 + Math.floor(Math.max(0, Math.min(1, Number(random()) || 0)) * 61);
  if (curved) {
    const start = from || getLastCursor(sessionId, random);
    const points = generateMousePath(start, { x, y }, { random });
    for (const pt of points) {
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y }, sessionId);
      if (pt.delayMs > 0) await sleep(pt.delayMs);
    }
  } else {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sessionId);
  }
  await sleep(hoverDelay);
  if (typeof recheckPoint === "function") {
    try {
      const fresh = await recheckPoint();
      if (fresh && Number.isFinite(fresh.x) && Number.isFinite(fresh.y)) {
        const dx = fresh.x - x;
        const dy = fresh.y - y;
        if (Math.hypot(dx, dy) > 4) {
          x = fresh.x;
          y = fresh.y;
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sessionId);
        }
      }
    } catch {}
  }
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, sessionId);
  await sleep(pressDelay);
  const driftX = curved ? Math.round((Math.max(0, Math.min(1, Number(random()) || 0)) - 0.5) * 200) / 100 : 0;
  const driftY = curved ? Math.round((Math.max(0, Math.min(1, Number(random()) || 0)) - 0.5) * 200) / 100 : 0;
  const relX = Math.round((x + driftX) * 100) / 100;
  const relY = Math.round((y + driftY) * 100) / 100;
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: relX, y: relY, button: "left", clickCount: 1 }, sessionId);
  setLastCursor(sessionId, { x: relX, y: relY });
}

export async function evaluateInWorld(cdp, sessionId, expression, {
  awaitPromise = false,
  returnByValue = true,
  isolated = true,
} = {}) {
  if (isolated) {
    try {
      const tree = await cdp.send("Page.getFrameTree", {}, sessionId);
      const frameId = tree?.frameTree?.frame?.id;
      if (frameId) {
        const world = await cdp.send("Page.createIsolatedWorld", {
          frameId,
          worldName: "",
          grantUniveralAccess: true,
        }, sessionId);
        const contextId = world?.executionContextId;
        if (contextId != null) {
          return await cdp.send("Runtime.evaluate", {
            expression,
            contextId,
            awaitPromise,
            returnByValue,
          }, sessionId);
        }
      }
    } catch {
      // Fallback cleanly to default Runtime.evaluate when isolated world is unavailable.
    }
  }
  return await cdp.send("Runtime.evaluate", {
    expression,
    awaitPromise,
    returnByValue,
  }, sessionId);
}

export async function attachTab(cdp, targetId, {
  timeoutMs = 60000,
  targetTimezone = DEFAULT_TARGET_TIMEZONE,
  systemTimezone,
} = {}) {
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

  try {
    await cdp.send("Page.enable", {}, sessionId);
  } catch (err) {
    // D8: frozen/throttled background tab can stall CDP enable until activated once.
    const activated = await activateTarget(cdp, targetId);
    if (!activated) throw err;
    await cdp.send("Page.enable", {}, sessionId);
  }
  // Runtime.evaluate works without subscribing to the Runtime event domain.
  // Auto-detect host OS timezone: only override when it differs from targetTimezone (default Asia/Tokyo).
  const hostTz = systemTimezone !== undefined ? systemTimezone : getSystemTimezone();
  if (targetTimezone && hostTz !== targetTimezone) {
    await cdp.send("Emulation.setTimezoneOverride", { timezoneId: targetTimezone }, sessionId);
  }
  // D8: soft-enable focus emulation so background tabs stay composited without stealing focus.
  await enableFocusEmulation(cdp, sessionId);
  return { targetId, sessionId };
}

export async function enableFocusEmulation(cdp, sessionId) {
  if (!cdp || typeof cdp.send !== "function" || !sessionId) return false;
  try {
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId);
    return true;
  } catch {
    return false;
  }
}

export async function activateTarget(cdp, targetId) {
  if (!cdp || typeof cdp.send !== "function" || !targetId) return false;
  try {
    await cdp.send("Target.activateTarget", { targetId });
    return true;
  } catch {
    return false;
  }
}

export async function parkChallengedTab(cdp, sessionId) {
  if (!cdp || typeof cdp.send !== "function" || !sessionId) return false;
  try {
    await cdp.send("Page.navigate", { url: "about:blank" }, sessionId);
    return true;
  } catch {
    return false;
  }
}

export async function configureDownloadBehavior(cdp, downloadDir, sessionId = undefined) {
  if (!cdp || typeof cdp.send !== "function" || !downloadDir) {
    return { configured: false, method: null };
  }
  const absDir = path.resolve(downloadDir);
  await mkdir(absDir, { recursive: true });
  try {
    await cdp.send("Browser.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: absDir,
      eventsEnabled: true,
    });
    return { configured: true, method: "Browser.setDownloadBehavior", downloadDir: absDir };
  } catch {
    try {
      await cdp.send("Page.setDownloadBehavior", {
        behavior: "allow",
        downloadPath: absDir,
      }, sessionId);
      return { configured: true, method: "Page.setDownloadBehavior", downloadDir: absDir };
    } catch {
      return { configured: false, method: null, downloadDir: absDir };
    }
  }
}

function isDownloadEntryChanged(name, info, beforeFiles) {
  if (!beforeFiles) return true;
  if (beforeFiles instanceof Map) {
    const prev = beforeFiles.get(name);
    if (!prev) return true;
    return Boolean(info && (info.mtimeMs > prev.mtimeMs || info.size !== prev.size));
  }
  if (typeof beforeFiles.has === "function") {
    if (!beforeFiles.has(name)) return true;
    const prev = beforeFiles._stats instanceof Map ? beforeFiles._stats.get(name) : null;
    if (prev && info && (info.mtimeMs > prev.mtimeMs || info.size !== prev.size)) return true;
    return false;
  }
  return true;
}

export async function snapshotDownloadDir(downloadDir) {
  const snap = new Set();
  snap._stats = new Map();
  if (!downloadDir) return snap;
  try {
    const entries = await readdir(downloadDir);
    for (const name of entries) {
      snap.add(name);
      try {
        const info = await stat(path.join(downloadDir, name));
        if (info.isFile()) snap._stats.set(name, { mtimeMs: info.mtimeMs, size: info.size });
      } catch {}
    }
    return snap;
  } catch {
    return snap;
  }
}

export async function collectDownloads({ downloadDir, beforeFiles = new Set() } = {}) {
  if (!downloadDir) return null;
  let entries;
  try {
    entries = await readdir(downloadDir);
  } catch {
    return null;
  }
  const collected = [];
  for (const name of entries.sort()) {
    if (name.endsWith(".crdownload") || name.endsWith(".tmp") || name.endsWith(".part")) continue;
    const fullPath = path.join(downloadDir, name);
    try {
      const info = await stat(fullPath);
      if (!info.isFile()) continue;
      if (!isDownloadEntryChanged(name, info, beforeFiles)) continue;
      const buf = await readFile(fullPath);
      const digest = createHash("sha256").update(buf).digest("hex");
      collected.push({
        name,
        path: fullPath,
        bytes: info.size,
        sha256: digest,
      });
    } catch {}
  }
  return collected.length > 0 ? collected : null;
}

export function buildDefaultDownloadTriggerJs({ match = null, scope = "all", markerSelector = null } = {}) {
  return buildSharedDownloadTriggerJs({ match, scope, markerSelector });
}

export async function waitForDownloadPageReady(cdp, sessionId, adapter, {
  timeoutMs = 15000,
  pollMs = 300,
  settleMs = 300,
  settlePolls = 6,
  scope = "all",
  markerSelector = adapter?.userMessageMarkerSelector || null,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  if (!cdp || typeof cdp.send !== "function" || !sessionId) {
    return { ready: true, readyState: "unknown", answerTurns: 0, userTurns: 0, controlCount: 0, waitedMs: 0 };
  }
  const start = Date.now();
  const deadline = start + Math.max(0, timeoutMs);
  const selList = DEFAULT_DOWNLOAD_SELECTORS.join(", ");
  const scopeExpr = scope === "current_turn"
    ? (typeof markerSelector === "string" && markerSelector.trim()
      ? buildScopeRootsJs(markerSelector, selList)
      : '({ roots: [], scoped: false, reason: "scope_unavailable", excludedMarkers: 0 })')
    : "({ roots: [document], scoped: false, excludedMarkers: 0 })";
  const probeExpr = `(() => {
    const isVis = (el) => {
      if (!el || !el.isConnected) return false;
      const st = typeof window !== "undefined" && typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;
      if (st && (st.display === "none" || st.visibility === "hidden" || st.opacity === "0")) return false;
      const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
      return !r || (r.width > 0 && r.height > 0);
    };
    const scopeInfo = ${scopeExpr};
    const roots = Array.isArray(scopeInfo?.roots) ? scopeInfo.roots : [];
    const seen = new Set();
    const controls = [];
    for (const root of roots) {
      if (!root || typeof root.querySelectorAll !== "function") continue;
      for (const el of root.querySelectorAll(${JSON.stringify(selList)})) {
        if (seen.has(el)) continue;
        seen.add(el);
        if (isVis(el) && !el.disabled) controls.push(el);
      }
    }
    const bodyLen = (document.body && (document.body.innerText || document.body.textContent) || "").trim().length;
    return { readyState: document.readyState || "loading", controlCount: controls.length, bodyLength: bodyLen };
  })()`;

  let lastReadyState = "loading";
  let lastAnswerTurns = 0;
  let lastUserTurns = 0;
  let lastControlCount = 0;
  let lastBodyLength = 0;
  let stableSignature = null;
  let stableStreak = 0;
  const requiredStablePolls = settleMs === 0 ? 1 : Math.max(1, Number(settlePolls) || 6);

  while (true) {
    try {
      const rsRes = await cdp.send("Runtime.evaluate", {
        expression: probeExpr,
        returnByValue: true,
      }, sessionId);
      const pv = rsRes?.result?.value;
      if (typeof pv === "string") {
        lastReadyState = pv;
      } else if (pv && typeof pv === "object") {
        if (typeof pv.readyState === "string") lastReadyState = pv.readyState;
        if (Number.isFinite(pv.controlCount)) lastControlCount = pv.controlCount;
        if (Number.isFinite(pv.bodyLength)) lastBodyLength = pv.bodyLength;
      }
    } catch {}

    let state = null;
    if (adapter && typeof adapter.buildReadStateJs === "function") {
      try {
        state = await readTurnState(cdp, sessionId, adapter);
      } catch {}
    }
    if (state) {
      lastAnswerTurns = Number(state.answerTurns) || 0;
      lastUserTurns = Number(state.userTurns) || 0;
      if (state.loggedOut) {
        return {
          ready: false,
          reason: "login_required",
          readyState: lastReadyState,
          answerTurns: lastAnswerTurns,
          userTurns: lastUserTurns,
          controlCount: lastControlCount,
          waitedMs: Date.now() - start,
        };
      }
      if (state.hasChallenge && !state.hasEditor && lastAnswerTurns === 0) {
        return {
          ready: false,
          reason: "human_verification_required",
          readyState: lastReadyState,
          answerTurns: lastAnswerTurns,
          userTurns: lastUserTurns,
          controlCount: lastControlCount,
          waitedMs: Date.now() - start,
        };
      }
    }

    // Muse R85 rule: visible download controls are the primary readiness signal.
    if (lastControlCount > 0) {
      return {
        ready: true,
        readyState: lastReadyState,
        answerTurns: lastAnswerTurns,
        userTurns: lastUserTurns,
        controlCount: lastControlCount,
        waitedMs: Date.now() - start,
      };
    }

    const hasMessages = lastReadyState !== "loading" && (lastAnswerTurns > 0 || lastUserTurns > 0);
    if (hasMessages) {
      const sig = `${lastAnswerTurns}:${lastUserTurns}:${lastBodyLength}`;
      if (sig === stableSignature) stableStreak += 1;
      else { stableSignature = sig; stableStreak = 1; }
      if (stableStreak >= requiredStablePolls) {
        return {
          ready: true,
          readyState: lastReadyState,
          answerTurns: lastAnswerTurns,
          userTurns: lastUserTurns,
          controlCount: 0,
          settledWithoutControls: true,
          waitedMs: Date.now() - start,
        };
      }
    } else {
      stableSignature = null;
      stableStreak = 0;
    }

    if (Date.now() >= deadline) {
      return {
        ready: false,
        reason: "page_hydration_timeout",
        readyState: lastReadyState,
        answerTurns: lastAnswerTurns,
        userTurns: lastUserTurns,
        controlCount: lastControlCount,
        waitedMs: Date.now() - start,
      };
    }
    await sleepFn(pollMs);
  }
}

export async function triggerAndWaitForDownloads(cdp, sessionId, adapter, {
  downloadDir = null,
  beforeFiles = new Set(),
  timeoutMs = 15000,
  pollMs = 250,
  buttonWaitMs = 0,
  match = null,
  scope = "all",
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  if (!cdp || typeof cdp.send !== "function" || !sessionId) {
    return { status: "no_buttons", reason: "download_button_not_found", clickedCount: 0, labels: [], waitedMs: 0, events: [] };
  }
  const expression = typeof adapter?.buildDownloadTriggerJs === "function"
    ? adapter.buildDownloadTriggerJs({ match, scope })
    : buildDefaultDownloadTriggerJs({ match, scope, markerSelector: adapter?.userMessageMarkerSelector || null });

  const tracked = new Map();
  let onWsMessage = null;
  if (cdp.ws && typeof cdp.ws.on === "function") {
    onWsMessage = (raw) => {
      try {
        const msg = typeof raw === "string" ? JSON.parse(raw) : JSON.parse(Buffer.from(raw).toString("utf8"));
        if (!msg || !msg.method) return;
        if (msg.method === "Browser.downloadWillBegin" || msg.method === "Page.downloadWillBegin") {
          const p = msg.params || {};
          if (!p.guid) return;
          tracked.set(p.guid, {
            guid: p.guid,
            url: p.url || null,
            suggestedFilename: p.suggestedFilename || null,
            state: "inProgress",
            totalBytes: 0,
            receivedBytes: 0,
          });
        } else if (msg.method === "Browser.downloadProgress" || msg.method === "Page.downloadProgress") {
          const p = msg.params || {};
          if (!p.guid) return;
          const prev = tracked.get(p.guid) || { guid: p.guid, url: null, suggestedFilename: null };
          tracked.set(p.guid, {
            ...prev,
            state: p.state || prev.state || "inProgress",
            totalBytes: Number.isFinite(p.totalBytes) ? p.totalBytes : (prev.totalBytes || 0),
            receivedBytes: Number.isFinite(p.receivedBytes) ? p.receivedBytes : (prev.receivedBytes || 0),
          });
        }
      } catch {}
    };
    cdp.ws.on("message", onWsMessage);
  }

  const detach = () => {
    if (onWsMessage && cdp.ws) {
      if (typeof cdp.ws.off === "function") cdp.ws.off("message", onWsMessage);
      else if (typeof cdp.ws.removeListener === "function") cdp.ws.removeListener("message", onWsMessage);
      onWsMessage = null;
    }
  };

  try {
    let clickedCount = 0;
    let labels = [];
    let scoped = false;
    let excludedMarkers = 0;
    let scopeReason = null;
    const buttonDeadline = Date.now() + Math.max(0, Number(buttonWaitMs) || 0);
    while (true) {
      try {
        const res = await cdp.send("Runtime.evaluate", {
          expression,
          returnByValue: true,
        }, sessionId);
        const val = res?.result?.value;
        if (val && typeof val === "object") {
          clickedCount = Number(val.clickedCount) || 0;
          labels = Array.isArray(val.labels) ? val.labels : [];
          scoped = Boolean(val.scoped);
          excludedMarkers = Number(val.excludedMarkers) || 0;
          scopeReason = typeof val.reason === "string" ? val.reason : null;
        }
      } catch {
        return { status: "failed", reason: "download_trigger_eval_failed", clickedCount: 0, labels: [], waitedMs: 0, events: [...tracked.values()] };
      }
      if (clickedCount > 0 || Date.now() >= buttonDeadline) break;
      await sleepFn(pollMs);
    }
    if (clickedCount <= 0) {
      const noButtonReason = scopeReason === "scope_unavailable"
        ? "download_scope_unavailable"
        : "download_button_not_found";
      return { status: "no_buttons", reason: noButtonReason, clickedCount: 0, labels, scoped, excludedMarkers, waitedMs: 0, events: [...tracked.values()] };
    }
    if (!downloadDir) {
      return { status: "triggered", reason: null, clickedCount, labels, scoped, excludedMarkers, waitedMs: 0, events: [...tracked.values()] };
    }
    const start = Date.now();
    const deadline = start + timeoutMs;
    let sawAnyNew = false;
    while (Date.now() < deadline) {
      let entries = [];
      try {
        entries = await readdir(downloadDir);
      } catch {}
      const added = [];
      for (const name of entries) {
        if (!beforeFiles || typeof beforeFiles.has !== "function" || !beforeFiles.has(name)) {
          added.push(name);
          continue;
        }
        if (beforeFiles._stats instanceof Map && beforeFiles._stats.has(name)) {
          try {
            const info = await stat(path.join(downloadDir, name));
            if (isDownloadEntryChanged(name, info, beforeFiles)) added.push(name);
          } catch {}
        }
      }
      const pending = added.filter((name) => name.endsWith(".crdownload") || name.endsWith(".tmp") || name.endsWith(".part"));
      const finalized = added.filter((name) => !name.endsWith(".crdownload") && !name.endsWith(".tmp") && !name.endsWith(".part"));
      if (added.length > 0) sawAnyNew = true;

      const evList = [...tracked.values()];
      if (evList.length > 0) {
        const allTerminal = evList.every((e) => e.state === "completed" || e.state === "canceled");
        const canceledCount = evList.filter((e) => e.state === "canceled").length;
        const completedCount = evList.filter((e) => e.state === "completed").length;
        if (allTerminal && canceledCount > 0 && completedCount === 0 && finalized.length === 0) {
          return {
            status: "canceled",
            reason: "download_canceled_by_browser",
            clickedCount,
            labels,
        scoped,
        excludedMarkers,
            waitedMs: Date.now() - start,
            events: evList,
          };
        }
        if (allTerminal && canceledCount > 0 && finalized.length > 0 && pending.length === 0) {
          return {
            status: "partial_canceled",
            reason: "download_canceled_by_browser",
            clickedCount,
            labels,
        scoped,
        excludedMarkers,
            waitedMs: Date.now() - start,
            events: evList,
          };
        }
      }

      if (finalized.length >= clickedCount && pending.length === 0) {
        return { status: "completed", reason: null, clickedCount, labels, scoped, excludedMarkers, waitedMs: Date.now() - start, events: evList };
      }
      if (sawAnyNew && finalized.length > 0 && pending.length === 0) {
        await sleepFn(pollMs);
        return { status: "completed", reason: null, clickedCount, labels, scoped, excludedMarkers, waitedMs: Date.now() - start, events: [...tracked.values()] };
      }
      await sleepFn(pollMs);
    }
    const finalEvents = [...tracked.values()];
    if (finalEvents.some((e) => e.state === "canceled")) {
      return {
        status: "canceled",
        reason: "download_canceled_by_browser",
        clickedCount,
        labels,
        scoped,
        excludedMarkers,
        waitedMs: Date.now() - start,
        events: finalEvents,
      };
    }
    return {
      status: "timeout",
      reason: "download_timeout",
      clickedCount,
      labels,
      scoped,
      excludedMarkers,
      waitedMs: Date.now() - start,
      events: finalEvents,
    };
  } finally {
    detach();
  }
}


export async function enableTempChat(cdp, sessionId, adapter, {
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  signal,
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
        await humanClickAt(cdp, sessionId, loc.x, loc.y, { sleep, curved: true });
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

export async function ensureProviderMode(cdp, sessionId, adapter, targetMode, {
  timeoutMs = 10000,
  pollIntervalMs = 250,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  signal,
} = {}) {
  if (!targetMode || typeof adapter?.buildEnsureModeJs !== "function") {
    return { ok: true, skipped: true };
  }
  const expression = adapter.buildEnsureModeJs(targetMode);
  const locateExpression = typeof adapter?.buildLocateModeButtonJs === "function"
    ? adapter.buildLocateModeButtonJs(targetMode)
    : null;
  const deadline = now() + timeoutMs;
  let last = null;
  let trustedAttempted = false;
  while (now() < deadline) {
    if (signal?.aborted) {
      const err = new Error("Operation cancelled");
      err.code = "CANCELLED";
      throw err;
    }
    if (locateExpression && !trustedAttempted) {
      try {
        const locRes = await cdp.send("Runtime.evaluate", {
          expression: locateExpression,
          returnByValue: true,
        }, sessionId);
        const loc = locRes?.result?.value || null;
        if (loc?.found && loc?.active) {
          return { ok: true, active: true, switched: false, mode: loc.mode, placeholder: loc.placeholder || "", reason: "mode_active", clickPath: "already_active" };
        }
        if (loc?.found && Number.isFinite(loc.x) && Number.isFinite(loc.y)) {
          trustedAttempted = true;
          await humanClickAt(cdp, sessionId, loc.x, loc.y, { sleep, curved: true });
          await sleep(Math.min(180, Math.max(0, deadline - now())));
          const verifyRes = await cdp.send("Runtime.evaluate", {
            expression: locateExpression,
            returnByValue: true,
          }, sessionId);
          const verified = verifyRes?.result?.value || null;
          if (verified?.found && verified?.active) {
            return { ok: true, active: true, switched: true, mode: verified.mode, placeholder: verified.placeholder || "", reason: "mode_active", clickPath: "trusted" };
          }
        }
      } catch {}
    }
    const res = await cdp.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
    }, sessionId);
    const val = res?.result?.value || null;
    last = val;
    if (val?.ok && val?.active) {
      return { ...val, clickPath: val.switched ? "fallback_dom_click" : "already_active" };
    }
    if (val?.reason === "mode_button_not_found") {
      // Allow brief SPA hydration before failing.
    }
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await sleep(Math.min(pollIntervalMs, remaining));
  }
  throw new WfaError(
    "PROVIDER_MODE_SWITCH_FAILED",
    `Failed to switch ${adapter?.id || "provider"} to mode "${targetMode}" (${last?.reason || "timeout"})`,
    { details: { provider: adapter?.id || null, targetMode, last } },
  );
}

export async function openTab(cdp, url, { timeoutMs = 60000, targetTimezone = DEFAULT_TARGET_TIMEZONE, systemTimezone } = {}) {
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

  const tab = await attachTab(cdp, targetId, { timeoutMs, targetTimezone, systemTimezone });
  if (url) {
    await cdp.send("Page.navigate", { url }, tab.sessionId);
  }
  return tab;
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
  let consecutiveLoggedOut = 0;
  let lastLoggedOut = false;

  const challengePattern = adapter.turnChallengeTitlePattern || adapter.challengeTitlePattern || /please wait|just a moment|checking your browser|verify you are human|security check|unusual traffic|cloudflare|请稍候|正在确认您是真人|人机验证/i;
  const sorryUrlPattern = /\/sorry(?:\/|$|\?)/i;
  const loginUrlPattern = /accounts\.google\.com|auth0\.com|\/(?:auth\/)?login(?:\/|$|\?)/i;

  while (now() - startTime < timeoutMs) {
    if (signal?.aborted) {
      const err = new Error("Operation cancelled");
      err.code = "CANCELLED";
      throw err;
    }
    try {
      const res = await cdp.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
      }, sessionId);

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

        const isRestrictedPage = RESTRICTION_URL_PATTERN.test(val.url || "") || RESTRICTION_TITLE_PATTERN.test(val.title || "");
        if (isRestrictedPage) {
          const parked = await parkChallengedTab(cdp, sessionId);
          const err = new WfaError(
            "ACCOUNT_RESTRICTED",
            `Account/service restriction detected for ${adapter.id} (title: "${lastTitle}", url: "${lastUrl}")`,
            {
              details: {
                title: lastTitle,
                url: lastUrl,
                adapter: adapter.id,
                restricted: true,
                riskControlDetected: true,
                stopImmediately: true,
                bodyLength: lastBodyLength,
                parked,
              },
            }
          );
          err.title = lastTitle;
          err.url = lastUrl;
          throw err;
        }

        const titleMatches = challengePattern.test(val.title || "");
        const urlMatches = sorryUrlPattern.test(val.url || "");
        const hasPassword = Boolean(val.hasPassword);

        lastHasPassword = hasPassword;

        const isPollChallenged = hasPassword || titleMatches || urlMatches;
        if (isPollChallenged) {
          consecutiveChallenged += 1;
          if (consecutiveChallenged >= 2) {
            const parked = await parkChallengedTab(cdp, sessionId);
            const err = new WfaError(
              "HUMAN_VERIFICATION_REQUIRED",
              `Human verification required for ${adapter.id} (title: "${lastTitle}")`,
              { details: { title: lastTitle, adapter: adapter.id, challenge: true, bodyLength: lastBodyLength, parked } }
            );
            err.title = lastTitle;
            throw err;
          }
        } else {
          consecutiveChallenged = 0;
        }

        if (!isPollChallenged && (now() - startTime) >= loginSettleMs) {
          let isPollLoggedOut = false;
          if (typeof adapter.buildReadStateJs === "function") {
            try {
              const st = await readTurnState(cdp, sessionId, adapter);
              isPollLoggedOut = Boolean(st?.loggedOut === true && st?.hasChallenge !== true);
            } catch {}
          } else {
            isPollLoggedOut = loginUrlPattern.test(val.url || "");
          }
          lastLoggedOut = isPollLoggedOut;
          if (isPollLoggedOut) {
            consecutiveLoggedOut += 1;
            if (consecutiveLoggedOut >= 2) {
              const err = new WfaError(
                "LOGIN_REQUIRED",
                `Login required for ${adapter.id} (title: "${lastTitle}", url: "${lastUrl}")`,
                { details: { title: lastTitle, url: lastUrl, adapter: adapter.id, loggedOut: true } },
              );
              err.title = lastTitle;
              err.url = lastUrl;
              throw err;
            }
          } else {
            consecutiveLoggedOut = 0;
          }
        } else {
          lastLoggedOut = false;
          consecutiveLoggedOut = 0;
        }
      }
    } catch (err) {
      if (err?.code === "CDP_CLOSED" || err?.code === "CANCELLED" || err?.code === "HUMAN_VERIFICATION_REQUIRED" || err?.code === "ACCOUNT_RESTRICTED" || err?.code === "LOGIN_REQUIRED") throw err;
    }
    await sleep(pollIntervalMs);
  }

  const isChallenge = Boolean(lastHasPassword || challengePattern.test(lastTitle) || sorryUrlPattern.test(lastUrl));

  if (isChallenge) {
    const parked = await parkChallengedTab(cdp, sessionId);
    const err = new WfaError(
      "HUMAN_VERIFICATION_REQUIRED",
      `Human verification required for ${adapter.id} (title: "${lastTitle}")`,
      { details: { title: lastTitle, adapter: adapter.id, challenge: true, bodyLength: lastBodyLength, parked } }
    );
    err.title = lastTitle;
    throw err;
  }

  if (lastLoggedOut) {
    const err = new WfaError(
      "LOGIN_REQUIRED",
      `Login required for ${adapter.id} (title: "${lastTitle}", url: "${lastUrl}")`,
      { details: { title: lastTitle, url: lastUrl, adapter: adapter.id, loggedOut: true } },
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
    const inspectStop = (el) => {
      if (!el) return null;
      const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
      const visible = !rect || (rect.width > 0 && rect.height > 0);
      const disabled = Boolean(el.disabled);
      const ariaDisabled = typeof el.getAttribute === "function" ? el.getAttribute("aria-disabled") : null;
      const active = !disabled && ariaDisabled !== "true";
      return {
        tag: String(el.tagName || "").toLowerCase(),
        ariaLabel: typeof el.getAttribute === "function" ? (el.getAttribute("aria-label") || "") : "",
        disabled,
        ariaDisabled,
        visible,
        width: rect ? rect.width : null,
        height: rect ? rect.height : null,
        active,
        html: typeof el.outerHTML === "string" ? el.outerHTML.slice(0, 160) : "",
      };
    };
    const stopDiagnostics = stopEls.map(inspectStop).filter(Boolean);
    const stopActive = stopDiagnostics.some((d) => d.active);
    const ready = Boolean(editorEditable && editorVisible && !stopActive);
    return {
      ready,
      editorFound: Boolean(editor),
      editorEditable,
      editorVisible,
      editorChars,
      stopActive,
      stopMatched: stopActive,
      stopDiagnostics,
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
      const res = await cdp.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
      }, sessionId, { timeoutMs: Math.max(1, remainingBefore) });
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
    .trim();
}

export function foldEditorLines(str) {
  return String(str ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .filter((line) => line.length > 0)
    .join("\n");
}

function normalizeProseMirrorUrlBreaks(str) {
  // ChatGPT ProseMirror linkifies http(s):// URLs and may insert a line break immediately before a URL chip.
  return String(str ?? "").replace(/[ \t]*\n+[ \t]*(?=https?:\/\/)/gi, " ");
}

export function isPromptTextMatch(expected, observed) {
  const a = foldEditorLines(normalizePromptText(expected));
  const b = foldEditorLines(normalizePromptText(observed));
  if (a === b) return true;
  return normalizeProseMirrorUrlBreaks(a) === normalizeProseMirrorUrlBreaks(b);
}

export async function typePrompt(cdp, sessionId, adapter, text) {
  if (typeof text !== "string" || text.length === 0) {
    const err = new WfaError("PROMPT_NOT_TYPED", "Prompt text is empty or invalid");
    throw err;
  }

  const focusExpr = `(() => {
    const el = document.querySelector(${JSON.stringify(adapter.editorSelector)});
    if (!el) return { kind: "none" };
    el.focus();
    if (typeof document.activeElement !== "undefined" && document.activeElement !== el &&
        !(typeof el.contains === "function" && el.contains(document.activeElement))) {
      try { if (typeof el.click === "function") el.click(); } catch {}
      el.focus();
    }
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
    return { kind, replacedChars };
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

  if (kind === "editable") {
    await humanTypeText(cdp, sessionId, text);

    // Read back and compare normalized text
    const readBackExpr = `(() => {
      const el = document.querySelector(${JSON.stringify(adapter.editorSelector)});
      if (!el) return null;
      return el.innerText || el.textContent || "";
    })()`;

    let readRes = await cdp.send("Runtime.evaluate", {
      expression: readBackExpr,
      returnByValue: true,
    }, sessionId);

    let observedText = readRes?.result?.value;
    if (!isPromptTextMatch(text, observedText)) {
      // Single read-only settle re-check in case ProseMirror has not finished flushing a large paste.
      await new Promise((r) => setTimeout(r, 80));
      readRes = await cdp.send("Runtime.evaluate", {
        expression: readBackExpr,
        returnByValue: true,
      }, sessionId);
      observedText = readRes?.result?.value;
    }

    if (!isPromptTextMatch(text, observedText)) {
      const normObserved = normalizePromptText(observedText);
      const normExpected = normalizePromptText(text);
      const foldedObserved = foldEditorLines(normObserved);
      const foldedExpected = foldEditorLines(normExpected);
      let firstDiffOffset = 0;
      const minLen = Math.min(foldedObserved.length, foldedExpected.length);
      while (firstDiffOffset < minLen && foldedObserved[firstDiffOffset] === foldedExpected[firstDiffOffset]) {
        firstDiffOffset += 1;
      }
      // Clear leftover editor text so it does not pollute the next request.
      const clearExpr = `(() => {
        const el = document.querySelector(${JSON.stringify(adapter.editorSelector)});
        if (!el) return false;
        el.focus();
        const r = document.createRange();
        r.selectNodeContents(el);
        const s = getSelection();
        s.removeAllRanges();
        s.addRange(r);
        try { document.execCommand("delete", false, null); } catch {}
        return true;
      })()`;
      try {
        await cdp.send("Runtime.evaluate", { expression: clearExpr, returnByValue: true }, sessionId);
      } catch {}
      const err = new WfaError(
        "PROMPT_NOT_TYPED",
        `Prompt text mismatch in editor for ${adapter.id} (observed length ${normObserved.length}, expected ${normExpected.length}, folded ${foldedObserved.length}/${foldedExpected.length}, diff@${firstDiffOffset})`
      );
      err.details = {
        observedLength: normObserved.length,
        expectedLength: normExpected.length,
        foldedObservedLength: foldedObserved.length,
        foldedExpectedLength: foldedExpected.length,
        firstDiffOffset,
        expectedSnippet: foldedExpected.slice(Math.max(0, firstDiffOffset - 16), firstDiffOffset + 32),
        observedSnippet: foldedObserved.slice(Math.max(0, firstDiffOffset - 16), firstDiffOffset + 32),
      };
      throw err;
    }

    return { typedChars: text.length, replacedChars };
  }

  if (kind === "value") {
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
      throw new WfaError("PROMPT_NOT_TYPED", `Failed to set value on editor for ${adapter.id}`);
    }

    return { typedChars: text.length, replacedChars };
  }

  throw new WfaError("PROMPT_NOT_TYPED", `Unknown editor kind "${kind}" for ${adapter.id}`);
}

/**
 * 批次 D 新增：为 native CDP 附加文件到 Provider 界面
 * @param {object} cdp CDP 客户端连接
 * @param {string} sessionId 当前页面的 Target Session ID
 * @param {object} adapter Provider 适配器定义
 * @param {string[]} filePaths 需要附加的绝对文件路径数组
 * @param {object} options
 */

const IMAGE_EXTENSION_PATTERN = /\.(?:png|jpe?g|webp|gif|bmp)$/i;

export function createCdpEventWaiter(cdp, method, sessionId, timeoutMs = 5000) {
  const ws = cdp?.ws;
  if (!ws || (typeof ws.addEventListener !== "function" && typeof ws.on !== "function")) {
    throw new WfaError("ATTACH_UPLOAD_FAILED", `CDP WebSocket cannot subscribe to ${method}`);
  }
  let settled = false;
  let eventValue = null;
  let timer = null;
  let unsubscribe = () => {};
  let resolvePromise;
  const promise = new Promise((resolve) => { resolvePromise = resolve; });
  const finish = (value) => {
    if (settled) return;
    settled = true;
    eventValue = value;
    if (timer) clearTimeout(timer);
    unsubscribe();
    resolvePromise(value);
  };
  const onMessage = (event) => {
    const raw = event && typeof event === "object" && "data" in event ? event.data : event;
    let message;
    try {
      const text = typeof raw === "string" ? raw : raw?.toString?.();
      if (!text) return;
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message?.method !== method || message?.sessionId !== sessionId) return;
    finish(message.params || {});
  };
  if (typeof ws.addEventListener === "function") {
    ws.addEventListener("message", onMessage);
    unsubscribe = () => ws.removeEventListener?.("message", onMessage);
  } else {
    ws.on("message", onMessage);
    unsubscribe = () => {
      if (typeof ws.off === "function") ws.off("message", onMessage);
      else ws.removeListener?.("message", onMessage);
    };
  }
  timer = setTimeout(() => finish(null), timeoutMs);
  return {
    promise,
    cancel: () => finish(null),
    get settled() { return settled; },
    get value() { return eventValue; },
  };
}

export function buildChatgptPhotoMenuProbeJs() {
  return `(() => {
  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const accepted = new Set([
    "添加照片", "上传照片", "选择照片", "照片", "添加照片和文件", "添加照片与文件",
    "add photo", "add photos", "upload photo", "upload photos", "choose photo", "choose photos",
    "add photos & files", "add photos and files"
  ]);
  const labelOf = (el) => [el.innerText, el.textContent, el.getAttribute("aria-label"), el.getAttribute("title")]
    .map((v) => String(v || "").replace(/\\s+/g, " ").trim())
    .find(Boolean) || "";
  const nodes = [...document.querySelectorAll('button, [role="menuitem"], [role="button"]')].filter(visible);
  const matches = nodes.map((el) => {
    const r = el.getBoundingClientRect();
    return { label: labelOf(el), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }).filter((item) => {
    const norm = item.label.toLowerCase();
    return [...accepted].some((c) => norm === c || norm.startsWith(c + " "));
  });
  return { matchCount: matches.length, match: matches.length === 1 ? matches[0] : null };
})()`;
}

export async function prepareChatgptImageFileInput(cdp, sessionId, adapter, filePaths, {
  targetId = null,
  signal,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  chooserTimeoutMs = 5000,
  menuWaitMs = 1500,
  menuPollIntervalMs = 100,
} = {}) {
  let waiter = null;
  let interceptEnabled = false;
  let primaryError = null;
  let result = null;
  const diagnostics = { trigger: null, menu: null, chooser: null, setFiles: false };
  try {
    waiter = createCdpEventWaiter(cdp, "Page.fileChooserOpened", sessionId, chooserTimeoutMs);
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Page.setInterceptFileChooserDialog", { enabled: true }, sessionId);
    interceptEnabled = true;

    const triggerSelector = adapter?.uploadTriggerSelector;
    if (typeof triggerSelector !== "string" || !triggerSelector) {
      throw new WfaError("ATTACH_UPLOAD_FAILED", "ChatGPT photo upload trigger selector is missing");
    }
    const trigRes = await cdp.send("Runtime.evaluate", {
      expression: `(() => {
        const els = [...document.querySelectorAll(${JSON.stringify(triggerSelector)})].filter((el) => {
          if (!el || !el.isConnected) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        if (els.length !== 1) return { count: els.length, x: null, y: null };
        const r = els[0].getBoundingClientRect();
        return { count: 1, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })()`,
      returnByValue: true,
    }, sessionId);
    if (targetId) {
      // Activate the tab inside the (sunk) Chrome window first so Radix trigger
      // clicks work on background-created tabs without stealing OS foreground focus.
      await cdp.send("Target.activateTarget", { targetId }).catch(() => {});
    }
    diagnostics.trigger = trigRes?.result?.value || null;
    if (diagnostics.trigger?.count !== 1 || !Number.isFinite(diagnostics.trigger.x)) {
      throw new WfaError("ATTACH_UPLOAD_FAILED", "ChatGPT photo upload trigger is missing or ambiguous");
    }
    await humanClickAt(cdp, sessionId, diagnostics.trigger.x, diagnostics.trigger.y, { sleep, curved: true });

    const pollPhotoMenu = async () => {
      const maxPolls = Math.max(1, Math.ceil(menuWaitMs / Math.max(1, menuPollIntervalMs)));
      for (let i = 0; i < maxPolls; i += 1) {
        const mRes = await cdp.send("Runtime.evaluate", {
          expression: buildChatgptPhotoMenuProbeJs(),
          returnByValue: true,
        }, sessionId);
        diagnostics.menu = mRes?.result?.value || null;
        if ((diagnostics.menu?.matchCount || 0) > 0) break;
        if (i + 1 < maxPolls) await sleep(menuPollIntervalMs);
      }
    };

    let chooser = await Promise.race([
      waiter.promise,
      sleep(Math.min(300, chooserTimeoutMs)).then(() => null),
    ]);
    if (!chooser) {
      await pollPhotoMenu();
      if (waiter.settled) chooser = waiter.value;
      // Fallback: if tab was still hidden/unfocused and Radix menu did not open,
      // bring the page to front and retry clicking the trigger once.
      if (!chooser && !(diagnostics.menu?.matchCount > 0)) {
        diagnostics.bringToFrontRetried = true;
        await cdp.send("Page.bringToFront", {}, sessionId).catch(() => {});
        await sleep(120);
        await humanClickAt(cdp, sessionId, diagnostics.trigger.x, diagnostics.trigger.y, { sleep, curved: true });
        chooser = await Promise.race([
          waiter.promise,
          sleep(Math.min(300, chooserTimeoutMs)).then(() => null),
        ]);
        if (!chooser) {
          await pollPhotoMenu();
          if (waiter.settled) chooser = waiter.value;
        }
      }
      if (!chooser && diagnostics.menu?.matchCount > 1) {
        throw new WfaError("ATTACH_UPLOAD_FAILED", "ChatGPT photo menu has multiple matching actions");
      }
      if (!chooser && diagnostics.menu?.matchCount === 1 && Number.isFinite(diagnostics.menu.match?.x)) {
        await humanClickAt(cdp, sessionId, diagnostics.menu.match.x, diagnostics.menu.match.y, { sleep, curved: true });
      }
      if (!chooser) chooser = await waiter.promise;
    }

    diagnostics.chooser = chooser ? {
      frameId: chooser.frameId ?? null,
      mode: chooser.mode ?? null,
      backendNodeId: chooser.backendNodeId ?? null,
    } : null;
    if (!chooser || !Number.isInteger(chooser.backendNodeId) || chooser.backendNodeId <= 0) {
      throw new WfaError("ATTACH_UPLOAD_FAILED", "ChatGPT did not open a file chooser for the photo action");
    }
    if (filePaths.length > 1 && chooser.mode !== "selectMultiple") {
      throw new WfaError("ATTACH_UPLOAD_FAILED", `ChatGPT photo chooser does not support multiple files (mode=${chooser.mode || "unknown"})`);
    }
    if (signal?.aborted) {
      const err = new Error("Operation cancelled");
      err.code = "CANCELLED";
      throw err;
    }
    await cdp.send("DOM.setFileInputFiles", {
      files: filePaths,
      backendNodeId: chooser.backendNodeId,
    }, sessionId);
    diagnostics.setFiles = true;
    result = {
      method: "Page.fileChooserOpened",
      backendNodeId: chooser.backendNodeId,
      mode: chooser.mode ?? null,
      frameId: chooser.frameId ?? null,
      diagnostics,
    };
  } catch (error) {
    primaryError = error?.code === "CANCELLED"
      ? error
      : (error instanceof WfaError ? error : new WfaError("ATTACH_UPLOAD_FAILED", `ChatGPT photo chooser failed: ${error?.message || String(error)}`, { cause: error }));
  } finally {
    waiter?.cancel();
    if (interceptEnabled) {
      try {
        await cdp.send("Page.setInterceptFileChooserDialog", { enabled: false }, sessionId);
      } catch {}
    }
  }
  if (primaryError) throw primaryError;
  return result;
}

export async function attachFiles(cdp, sessionId, adapter, filePaths, {
  attachmentVerifyTimeoutMs = 7000,
  attachmentVerifyIntervalMs = 200,
  retryAfterMs = 1200,
  maxInjectAttempts = 2,
  targetId = null,
  signal,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    return { attached: [], provider: adapter?.id || "unknown", skipped: [] };
  }

  // 1. 路径安全校验：只允许绝对路径，拒绝相对路径
  const absolutePaths = filePaths.map((fp) => String(fp).trim());
  for (const fp of absolutePaths) {
    const isAbs = /^[a-zA-Z]:[\\/]/.test(fp) || fp.startsWith("/") || fp.startsWith("\\\\");
    if (!isAbs) {
      throw new WfaError("ATTACHMENT_NOT_FOUND", `Attachment path must be absolute: ${fp}`);
    }
  }

  const selector = adapter.fileInputSelector || 'input[type="file"]';
  const chipSelector = adapter.attachmentChipSelector || "";
  const verifyJs = typeof adapter.buildAttachmentVerifyJs === "function"
    ? adapter.buildAttachmentVerifyJs(absolutePaths)
    : null;

  const sampleTabState = async () => {
    try {
      const res = await cdp.send("Runtime.evaluate", {
        expression: `(() => ({
          url: String(location.href || ""),
          readyState: String(document.readyState || ""),
          chipCount: ${JSON.stringify(chipSelector)} ? document.querySelectorAll(${JSON.stringify(chipSelector)}).length : null,
        }))()`,
        returnByValue: true,
      }, sessionId);
      return res?.result?.value || null;
    } catch {
      return null;
    }
  };

  const describeAttrsPreview = (desc) => {
    const raw = desc?.node?.attributes;
    if (!Array.isArray(raw)) return null;
    const preview = {};
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const k = String(raw[i]);
      if (["type", "aria-label", "accept", "multiple", "id", "name", "class"].includes(k)) {
        preview[k] = String(raw[i + 1]).slice(0, 120);
      }
    }
    return { nodeName: desc?.node?.nodeName || null, attrs: preview };
  };

  const runUploadAndInjectAttempt = async (attemptNum) => {
    const trace = {
      attempt: attemptNum,
      beforeUrl: null,
      beforeReadyState: null,
      beforeChipCount: null,
      nodeId: null,
      backendNodeId: null,
      describeNode: null,
      setFileReturn: null,
      afterUrl: null,
      afterChipCount: null,
      filesAfterSet: null,
      changeDispatched: null,
      inputDesc: null,
    };

    let pathsForDomInject = absolutePaths;
    const before = await sampleTabState();
    trace.beforeUrl = before?.url ?? null;
    trace.beforeReadyState = before?.readyState ?? null;
    trace.beforeChipCount = before?.chipCount ?? null;

    const imagePaths = absolutePaths.filter((fp) => IMAGE_EXTENSION_PATTERN.test(fp));
    const docPaths = absolutePaths.filter((fp) => !IMAGE_EXTENSION_PATTERN.test(fp));
    const useChatgptPhotoChooser = Boolean(
      adapter?.id === "chatgpt"
      && imagePaths.length > 0
      && cdp?.ws
      && (typeof cdp.ws.addEventListener === "function" || typeof cdp.ws.on === "function")
    );
    if (useChatgptPhotoChooser) {
      const chooserEvidence = await prepareChatgptImageFileInput(cdp, sessionId, adapter, imagePaths, { targetId, signal, sleep });
      trace.uploadClickPath = docPaths.length > 0 ? "file_chooser_opened+doc_input" : "file_chooser_opened";
      trace.fileChooserEvidence = chooserEvidence;
      trace.backendNodeId = chooserEvidence.backendNodeId;
      if (docPaths.length === 0) {
        return trace;
      }
      // For mixed TXT+PNG batches, continue below to inject docPaths only.
      pathsForDomInject = docPaths;
    }

    // 2. 若 adapter 需要触发前端上传前置动作（例如 Gemini / ChatGPT 展开菜单），
    // 优先走可信曲线点击（humanClickAt），未就绪再回退到 buildUploadJs（.click() 兜底）并记录路径。
    trace.uploadClickPath = null;
    if (adapter.uploadTriggerSelector) {
      try {
        const probeRes = await cdp.send("Runtime.evaluate", {
          expression: `(() => {
            if (document.querySelector(${JSON.stringify(selector)})) return { inputReady: true };
            const el = document.querySelector(${JSON.stringify(adapter.uploadTriggerSelector)});
            if (!el) return { found: false };
            const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
            if (!r || r.width <= 0 || r.height <= 0) return { found: false };
            return { found: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()`,
          returnByValue: true,
        }, sessionId);
        const pv = probeRes?.result?.value;
        if (pv?.found && Number.isFinite(pv.x) && Number.isFinite(pv.y)) {
          await humanClickAt(cdp, sessionId, pv.x, pv.y, { sleep, curved: true });
          await sleep(180);
          if (adapter.uploadMenuItemSelector) {
            const menuProbe = await cdp.send("Runtime.evaluate", {
              expression: `(() => {
                if (document.querySelector(${JSON.stringify(selector)})) return { inputReady: true };
                const el = document.querySelector(${JSON.stringify(adapter.uploadMenuItemSelector)});
                if (!el) return { found: false };
                const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
                if (!r || r.width <= 0 || r.height <= 0) return { found: false };
                return { found: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
              })()`,
              returnByValue: true,
            }, sessionId);
            const mv = menuProbe?.result?.value;
            if (mv?.found && Number.isFinite(mv.x) && Number.isFinite(mv.y)) {
              await humanClickAt(cdp, sessionId, mv.x, mv.y, { sleep, curved: true });
              await sleep(180);
            }
          }
          const readyCheck = await cdp.send("Runtime.evaluate", {
            expression: `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
            returnByValue: true,
          }, sessionId);
          if (readyCheck?.result?.value === true) {
            trace.uploadClickPath = "trusted";
          }
        }
      } catch {}
    }
    if (trace.uploadClickPath !== "trusted" && typeof adapter.buildUploadJs === "function") {
      trace.uploadClickPath = "fallback_dom_click";
      const uploadJs = adapter.buildUploadJs();
      if (uploadJs) {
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

        const resVal = evalRes?.result?.value;
        if (resVal && resVal.success === false) {
          throw new WfaError("ATTACH_UPLOAD_FAILED", `Failed to prepare upload UI: ${resVal.reason || "unknown"}`);
        }
      }
    }

    // 3. 每次注入前重新取最新 nodeId / backendNodeId，防止 SPA hydration 导致旧节点失效
    let fileNodeId = null;
    let backendNodeId = null;
    let described = null;

    try {
      const doc = await cdp.send("DOM.getDocument", { depth: 0 }, sessionId);
      if (doc?.root?.nodeId) {
        const queryRes = await cdp.send("DOM.querySelector", {
          nodeId: doc.root.nodeId,
          selector,
        }, sessionId);
        if (queryRes?.nodeId) {
          fileNodeId = queryRes.nodeId;
          try {
            described = await cdp.send("DOM.describeNode", { nodeId: fileNodeId }, sessionId);
          } catch {}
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
          described = await cdp.send("DOM.describeNode", { objectId }, sessionId);
          backendNodeId = described?.node?.backendNodeId ?? null;
        } catch {}
      }
    }

    trace.nodeId = fileNodeId;
    trace.backendNodeId = backendNodeId;
    trace.describeNode = describeAttrsPreview(described);

    if (!fileNodeId && !backendNodeId) {
      throw new WfaError("ATTACH_UPLOAD_FAILED", `File input element not found for selector: ${selector}`);
    }

    if (signal?.aborted) {
      const err = new Error("Operation cancelled");
      err.code = "CANCELLED";
      throw err;
    }

    try {
      if (fileNodeId) {
        trace.setFileReturn = await cdp.send("DOM.setFileInputFiles", {
          files: pathsForDomInject,
          nodeId: fileNodeId,
        }, sessionId);
      } else {
        trace.setFileReturn = await cdp.send("DOM.setFileInputFiles", {
          files: absolutePaths,
          backendNodeId,
        }, sessionId);
      }
    } catch (err) {
      throw new WfaError("ATTACH_UPLOAD_FAILED", `CDP DOM.setFileInputFiles failed: ${err.message || String(err)}`);
    }

    // Best-effort: if CDP setFileInputFiles populated input.files without triggering
    // framework onChange, dispatch bubbling input/change events and capture inputDesc.
    try {
      const postRes = await cdp.send("Runtime.evaluate", {
        expression: `(() => {
          const input = document.querySelector(${JSON.stringify(selector)});
          if (!input) return { found: false, url: String(location.href || "") };
          const count = input.files ? input.files.length : 0;
          let dispatched = false;
          if (count > 0 && typeof input.dispatchEvent === "function") {
            try {
              input.dispatchEvent(new Event("input", { bubbles: true }));
              input.dispatchEvent(new Event("change", { bubbles: true }));
              dispatched = true;
            } catch {}
          }
          return {
            found: true,
            url: String(location.href || ""),
            chipCount: ${JSON.stringify(chipSelector)} ? document.querySelectorAll(${JSON.stringify(chipSelector)}).length : null,
            filesAfterSet: count,
            changeDispatched: dispatched,
            inputDesc: {
              ariaLabel: typeof input.getAttribute === "function" ? input.getAttribute("aria-label") : null,
              accept: typeof input.getAttribute === "function" ? input.getAttribute("accept") : null,
              multiple: Boolean(input.multiple),
              id: input.id || null,
              inForm: Boolean(typeof input.closest === "function" && input.closest("form")),
            },
          };
        })()`,
        returnByValue: true,
      }, sessionId);
      const val = postRes?.result?.value || null;
      trace.afterUrl = val?.url ?? null;
      trace.afterChipCount = val?.chipCount ?? null;
      trace.filesAfterSet = val?.filesAfterSet ?? null;
      trace.changeDispatched = val?.changeDispatched ?? null;
      trace.inputDesc = val?.inputDesc ?? null;
    } catch {}

    if (signal?.aborted) {
      const err = new Error("Operation cancelled");
      err.code = "CANCELLED";
      throw err;
    }
    return trace;
  };

  const attempts = [];
  const firstTrace = await runUploadAndInjectAttempt(1);
  attempts.push(firstTrace);

  // 4. 等待并验证附件 chip 出现；若首次注入后 1 秒仍无 chip（如新标签页 React 刚完成 hydration），
  // 自动重新取 nodeId 再注入一次，随后跑完剩余验证窗口。
  if (verifyJs) {
    let diag = null;
    let verifyPolls = 0;
    const allowRetry = maxInjectAttempts > 1 && attachmentVerifyTimeoutMs >= retryAfterMs;
    const pollUntil = async (windowMs) => {
      const deadline = now() + windowMs;
      while (now() < deadline) {
        if (signal?.aborted) {
          const err = new Error("Operation cancelled");
          err.code = "CANCELLED";
          throw err;
        }
        verifyPolls += 1;
        const res = await cdp.send("Runtime.evaluate", {
          expression: verifyJs,
          returnByValue: true,
        }, sessionId);
        diag = res?.result?.value || null;
        if (diag?.present) return true;
        await sleep(attachmentVerifyIntervalMs);
      }
      return false;
    };

    let verified = false;
    if (allowRetry) {
      verified = await pollUntil(retryAfterMs);
      if (!verified && (diag?.chipCount ?? 0) === 0) {
        const retryTrace = await runUploadAndInjectAttempt(2);
        attempts.push(retryTrace);
        verified = await pollUntil(attachmentVerifyTimeoutMs);
      } else if (!verified) {
        verified = await pollUntil(Math.max(0, attachmentVerifyTimeoutMs - retryAfterMs));
      }
    } else {
      verified = await pollUntil(attachmentVerifyTimeoutMs);
    }

    if (!verified) {
      const lastTrace = attempts[attempts.length - 1] || null;
      const diagnostics = {
        provider: adapter?.id || "unknown",
        targetId: targetId ?? null,
        sessionId: sessionId ?? null,
        expectedFiles: absolutePaths.map((fp) => path.basename(fp)),
        verifyPolls,
        inputFiles: diag?.inputFiles ?? null,
        inputDesc: diag?.inputDesc ?? lastTrace?.inputDesc ?? null,
        changeDispatched: lastTrace?.changeDispatched ?? null,
        chipCount: diag?.chipCount ?? 0,
        chipTexts: diag?.chipTexts ?? [],
        matched: diag?.matched ?? [],
        sendReady: diag?.sendReady ?? null,
        attempts,
      };
      throw new WfaError(
        "ATTACH_UPLOAD_FAILED",
        `Attachment chip not visible within ${attachmentVerifyTimeoutMs}ms for ${adapter?.id || "unknown"}. ` +
          `diagnostics=${JSON.stringify(diagnostics)}`,
        { details: diagnostics },
      );
    }
  }

  const lastChooserEvidence = attempts.map((t) => t?.fileChooserEvidence).filter(Boolean).pop() || null;
  return {
    attached: absolutePaths,
    provider: adapter?.id || "unknown",
    skipped: [],
    attempts,
    ...(lastChooserEvidence ? { uploadEvidence: lastChooserEvidence } : {}),
  };
}

export async function submitTurn(cdp, sessionId, adapter, {
  sendButtonTimeoutMs = 2000,
  pollIntervalMs = 100,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  if (adapter.sendSelector) {
    const startTime = now();
    let lastProbe = null;
    let everSeen = false;
    let lastSig = null;
    let stateTransitions = 0;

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

      const probeRes = await evaluateInWorld(cdp, sessionId, probeExpr, {
        returnByValue: true,
      }).catch(() => null);

      const val = probeRes?.result?.value;
      lastProbe = val;
      if (val) {
        if (val.exists && val.visible) everSeen = true;
        const sig = `${Boolean(val.exists)}:${Boolean(val.visible)}:${Boolean(val.disabled)}`;
        if (lastSig !== null && sig !== lastSig) stateTransitions += 1;
        lastSig = sig;
      }

      if (val?.exists && val.visible && !val.disabled) {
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
            if (typeof btn.scrollIntoView === "function") {
              try { btn.scrollIntoView({ block: "center", inline: "center" }); } catch {}
            }
            if (typeof btn.getBoundingClientRect === "function") {
              const r = btn.getBoundingClientRect();
              if (r && r.width > 0 && r.height > 0) {
                return { readyToClick: true, rect: { left: r.left, top: r.top, width: r.width, height: r.height } };
              }
            }
            btn.click();
            return { clicked: true };
          }
          if (enabled.length === 0) {
            return { clicked: false, reason: visible.length ? "disabled" : "missing" };
          }
          return { clicked: false, reason: "ambiguous" };
        })()`;

        let clickRes;
        try {
          clickRes = await evaluateInWorld(cdp, sessionId, clickExpr, {
            returnByValue: true,
          });
        } catch (cause) {
          const err = new WfaError("SEND_UNCONFIRMED", "CDP click outcome unknown; automatic retry forbidden");
          err.cause = cause;
          throw err;
        }

        if (!clickRes || clickRes.exceptionDetails) {
          const err = new WfaError("SEND_UNCONFIRMED", "Click evaluation raised an exception or returned empty; outcome unknown");
          throw err;
        }

        const outcome = clickRes.result?.value;
        if (outcome?.readyToClick === true && outcome?.rect) {
          const pt = pickHumanPoint(outcome.rect);
          const curvedClick = isHumanizeEnabled();
          const recheckPoint = curvedClick
            ? async () => {
                const reRes = await evaluateInWorld(cdp, sessionId, clickExpr, { returnByValue: true });
                const reOut = reRes?.result?.value;
                return reOut?.readyToClick === true && reOut?.rect ? pickHumanPoint(reOut.rect) : null;
              }
            : null;
          try {
            await humanClickAt(cdp, sessionId, pt.x, pt.y, { sleep, curved: curvedClick, recheckPoint });
          } catch (cause) {
            const err = new WfaError("SEND_UNCONFIRMED", "CDP mouse click outcome unknown; automatic retry forbidden");
            err.cause = cause;
            throw err;
          }
          return { submittedAt: now(), method: "click" };
        }
        if (outcome?.clicked === true) {
          return { submittedAt: now(), method: "click" };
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

    const diagnosis = stateTransitions > 0 ? "slow" : "stuck";
    const sendDetails = { diagnosis, everSeen, stateTransitions, waitedMs: now() - startTime };
    if (!lastProbe?.exists || !lastProbe.visible) {
      const err = new WfaError("SEND_BUTTON_MISSING", `Send button not found or not visible for ${adapter.id} (${diagnosis})`);
      err.details = sendDetails;
      throw err;
    }
    if (lastProbe?.disabled) {
      const err = new WfaError("SEND_BUTTON_DISABLED", `Send button remained disabled after prompt input for ${adapter.id} (${diagnosis})`);
      err.details = sendDetails;
      throw err;
    }
    const err = new WfaError("SEND_BUTTON_MISSING", `Send button could not be clicked for ${adapter.id} (${diagnosis})`);
    err.details = sendDetails;
    throw err;
  }

  // Fallback path ONLY for adapters lacking sendSelector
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

  return { submittedAt: now(), method: "enter" };
}

export async function readTurnState(cdp, sessionId, adapter) {
  const expression = adapter.buildReadStateJs();
  const res = await cdp.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
  }, sessionId);

  const raw = res?.result?.value;
  if (!raw) {
    return {
      userTurns: 0,
      answerTurns: 0,
      answerText: "",
      answerActionsVisible: null,
      pendingCount: 0,
      collapsed: false,
      stopVisible: false,
      editorEmpty: false,
      title: "",
      url: "",
      hasChallenge: false,
      loggedOut: false,
      hasProseMirror: false,
      hasMobileComposer: false,
      signedIn: false,
      signedOut: false,
      pageError: null,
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

    return {
      userTurns: Number(parsed.userTurns) || 0,
      answerTurns: Number(parsed.answerTurns) || 0,
      answerText: typeof parsed.answerText === "string" ? parsed.answerText : "",
      answerActionsVisible: parsed.answerActionsVisible === null || parsed.answerActionsVisible === undefined
        ? null
        : Boolean(parsed.answerActionsVisible),
      pendingCount: Number.isInteger(parsed.pendingCount) ? parsed.pendingCount : 0,
      collapsed: Boolean(parsed.collapsed),
      stopVisible: Boolean(parsed.stopVisible),
      editorEmpty: parsed.editorEmpty !== null && parsed.editorEmpty !== undefined ? Boolean(parsed.editorEmpty) : null,
      title: typeof parsed.title === "string" ? parsed.title : "",
      url: typeof parsed.url === "string" ? parsed.url : "",
      hasChallenge: Boolean(parsed.hasChallenge),
      loggedOut: Boolean(parsed.loggedOut),
      hasProseMirror: Boolean(parsed.hasProseMirror),
      hasMobileComposer: Boolean(parsed.hasMobileComposer),
      signedIn: Boolean(parsed.signedIn),
      signedOut: Boolean(parsed.signedOut),
      pageError,
    };
  } catch {
    return {
      userTurns: 0,
      answerTurns: 0,
      answerText: "",
      answerActionsVisible: null,
      pendingCount: 0,
      collapsed: false,
      stopVisible: false,
      editorEmpty: null,
      title: "",
      url: "",
      hasChallenge: false,
      loggedOut: false,
      hasProseMirror: false,
      hasMobileComposer: false,
      signedIn: false,
      signedOut: false,
      pageError: null,
    };
  }
}

export async function waitForCompletion(cdp, sessionId, adapter, {
  baselineAnswerTurns = 0,
  baselineUserTurns = 0,
  baselineAnswerText = "",
  baselineUrl = "",
  settleMs = 4000,
  unresolvedGraceMs = 6000,
  stopGraceMs = 60000,
  stalePendingMs = 60000,
  hardTimeoutMs = 900000,
  stallTimeoutMs = 420000,
  ackTimeoutMs = 30000,
  pollIntervalMs = 500,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  signal,
} = {}) {
  const startTime = now();
  let lastProgressAt = startTime;
  let lastActivityAt = startTime;
  let lastPendingCount = 0;
  let lastPendingChangedAt = startTime;
  let sawStopVisible = false;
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

  const challengePattern = adapter.turnChallengeTitlePattern || adapter.challengeTitlePattern || /please wait|just a moment|checking your browser|verify you are human|security check|unusual traffic|cloudflare|请稍候|正在确认您是真人|人机验证/i;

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
      sawStopVisible = true;
      if (stopVisibleSince === null) stopVisibleSince = now();
      unresolvedSince = null;
    } else {
      stopVisibleSince = null;
    }

    const composerReady = (state.editorEmpty !== null && state.editorEmpty !== undefined) || Boolean(state.hasProseMirror);
    const challenged = (state.hasChallenge || challengePattern.test(state.title || "")) && !composerReady;

    if (challenged) {
      const parked = await parkChallengedTab(cdp, sessionId);
      return {
        status: "needs_human",
        reason: "human_verification_required",
        text: belongs ? (state.answerText || "") : "",
        elapsedMs: now() - startTime,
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
      const urlAdvanced = Boolean(baselineUrl && state.url && state.url !== baselineUrl);
      const ackConfirmed =
        (state.userTurns > baselineUserTurns) ||
        (state.editorEmpty === true) ||
        (state.answerTurns > baselineAnswerTurns) ||
        Boolean(state.stopVisible) ||
        urlAdvanced;
      if (ackConfirmed) {
        hasAcked = true;
        lastProgressAt = now();
        lastActivityAt = now();
        lastPendingCount = Number.isInteger(state.pendingCount) ? state.pendingCount : 0;
        lastPendingChangedAt = now();
        lastAnswerText = state.answerText || "";
        lastAnswerChars = lastAnswerText.length;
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
    const rawPendingCount = !requiresActions && Number.isInteger(state.pendingCount)
      ? state.pendingCount
      : 0;
    if (rawPendingCount !== lastPendingCount) {
      lastPendingChangedAt = now();
    }
    const collapsedPendingFrozen = Boolean(state.collapsed) && !state.stopVisible && currentAnswerText.length > 0;
    const stalePendingFallback =
      !requiresActions &&
      rawPendingCount > 0 &&
      !state.stopVisible &&
      belongs &&
      currentAnswerText.length > 0 &&
      state.answerActionsVisible === true &&
      (now() - lastPendingChangedAt) >= stalePendingMs;
    const currentPendingCount = (collapsedPendingFrozen || stalePendingFallback) ? 0 : rawPendingCount;
    const textProgressed = currentChars > lastAnswerChars || (currentText && currentText !== lastAnswerText);
    const pendingProgressed = !requiresActions && currentPendingCount > 0 && currentPendingCount !== lastPendingCount;
    if (textProgressed || pendingProgressed) {
      lastProgressAt = now();
      lastActivityAt = now();
      if (textProgressed) {
        lastAnswerChars = currentChars;
        lastAnswerText = currentText;
      }
      unresolvedSince = null;
    }
    lastPendingCount = rawPendingCount;

    const stopVisibleForMs = stopVisibleSince === null ? 0 : now() - stopVisibleSince;
    const stopGone = !state.stopVisible;
    const stopDegraded = state.stopVisible && stopVisibleForMs >= stopGraceMs;
    if (!requiresActions && (currentPendingCount > 0 || (state.stopVisible && !stopDegraded))) {
      lastActivityAt = now();
    }

    const hasAnswer = currentAnswerText.length > 0;
    const settled = requiresActions
      ? (now() - lastProgressAt) >= settleMs
      : (now() - lastActivityAt) >= settleMs;
    // 若 adapter 提供回答完成标记（如 Gemini 的 message-actions / ChatGPT 的动作栏），
    // 它必须为 true 才算完成。对声明 requiresCompletionActions 的 provider，字段缺失
    // 一律视为"无正面信号"（不得当作 true，否则等于没有门禁）。
    // 真机证据（2026-11-24）：Gemini 长思考暂停时停止按钮会消失，仅靠 stopGone 会把
    // 只输出了 18 字符的回答判为完成，而完整回答（20575 字符）要几十秒后才继续生成。
    const actionsDone = requiresActions
      ? state.answerActionsVisible === true
      : (state.answerActionsVisible === null || state.answerActionsVisible === undefined
        ? true
        : state.answerActionsVisible === true);
    // 停止按钮只对未声明 requiresCompletionActions 的 provider 参与完成判定。
    // ChatGPT 实测（2026-11-25，三次 400ms 逐帧）：生成期该按钮 getBoundingClientRect 为 0x0；
    // 回答结束后 45 秒仍未翻回发送箭头。它既不能判完成，也不能做活动否决。
    const stopGateSatisfied = requiresActions ? true : (stopGone || stopDegraded);

    if (now() - lastProgressAt >= stallTimeoutMs) {
      if (!requiresActions) {
        return {
          status: "stalled",
          reason: "no_progress",
          text: belongs ? (state.answerText || "") : "",
          elapsedMs: now() - startTime,
          evidence: buildEvidence(state, now() - lastProgressAt),
        };
      }
      // ChatGPT（三方裁决 B@180，2026-11-25 3:0）：正文为空说明仍在思考，等到 hardTimeout；
      // 正文非空且已归属本轮、却连续 stallTimeoutMs 仍拿不到正面信号 → 缺信号退出（非成功）。
      // 绝不因超时把缺信号的正文标成 completed。
      if (belongs && hasAnswer && !actionsDone) {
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
    const effectiveActionsDone = actionsDone || stalePendingFallback;
    if (belongs && hasAnswer && settled && stopGateSatisfied && effectiveActionsDone) {
      return {
        status: "completed",
        reason: stalePendingFallback
          ? "completed_stale_pending_fallback"
          : (!requiresActions && stopDegraded ? "completed_stop_signal_unreliable" : "completed"),
        text: state.answerText,
        elapsedMs: now() - startTime,
        evidence: {
          ...buildEvidence(state, now() - lastProgressAt),
          stopVisibleForMs,
          stopSignalDegraded: stopDegraded,
          ...(stalePendingFallback ? { stalePendingFallback: true } : {}),
        },
      };
    }

    // ChatGPT（三方 3:0）：无正面信号的空正文不得靠 settle+grace 判 MESSAGE_SELECTOR_UNRESOLVED，
    // 只有已取得本轮动作栏证据、正文仍提取不到时才走该分支。
    const unresolvedCandidate = requiresActions
      ? (state.answerTurns > baselineAnswerTurns && actionsDone && settled && !hasAnswer)
      : (state.answerTurns > baselineAnswerTurns && stopGone && settled && !hasAnswer);
    if (unresolvedCandidate) {
      if (unresolvedSince === null) {
        unresolvedSince = now();
      } else if (now() - unresolvedSince >= unresolvedGraceMs) {
        const confirm = await readTurnState(cdp, sessionId, adapter);
        lastState = confirm;
        const confirmHasAnswer = (confirm.answerText || "").trim().length > 0;
        const confirmStopGone = !confirm.stopVisible;
        const confirmActionsDone = requiresActions
          ? confirm.answerActionsVisible === true
          : (confirm.answerActionsVisible === null || confirm.answerActionsVisible === undefined
            ? true
            : confirm.answerActionsVisible === true);
        const confirmCandidate = requiresActions
          ? (confirm.answerTurns > baselineAnswerTurns && confirmActionsDone && confirmHasAnswer === false)
          : (confirm.answerTurns > baselineAnswerTurns && confirmStopGone && confirmHasAnswer === false);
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


export async function executeDeleteConversation(cdp, sessionId, adapter, targetUrl, {
  targetId = null,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const expr = adapter.buildDeleteConversationJs(targetUrl);
  const evalRes = await cdp.send("Runtime.evaluate", {
    expression: expr,
    awaitPromise: true,
    returnByValue: true,
  }, sessionId);
  const val = evalRes?.result?.value;
  if (val && (val.success === true || val.deleted === true)) {
    return evalRes;
  }
  const retryableReason = val && val.success === false
    && (val.reason === "delete_menu_item_not_found" || val.reason === "current_session_link_not_found");
  if (!retryableReason) {
    return evalRes;
  }
  if (targetId) {
    await activateTarget(cdp, targetId).catch(() => {});
  }
  await cdp.send("Page.bringToFront", {}, sessionId).catch(() => {});
  await sleep(250);
  if (
    val.reason === "delete_menu_item_not_found"
    && val.menuBtnCoords
    && Number.isFinite(val.menuBtnCoords.x)
    && Number.isFinite(val.menuBtnCoords.y)
  ) {
    await humanClickAt(cdp, sessionId, val.menuBtnCoords.x, val.menuBtnCoords.y, { curved: false }).catch(() => {});
    await sleep(250);
  }
  const retryExpr = adapter.buildDeleteConversationJs(targetUrl);
  return cdp.send("Runtime.evaluate", {
    expression: retryExpr,
    awaitPromise: true,
    returnByValue: true,
  }, sessionId);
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
    code === "ACCOUNT_RESTRICTED" ||
    code === "SERVICE_USAGE_LIMIT" ||
    code === "PROVIDER_RATE_LIMITED" ||
    code === "RISK_CONTROL_DETECTED" ||
    code === "RISK_CONTROL_HALTED" ||
    RESTRICTION_URL_PATTERN.test(message) ||
    RESTRICTION_TITLE_PATTERN.test(message)
  ) {
    return {
      state: "needs_human",
      code: code === "UNKNOWN_ERROR" ? "ACCOUNT_RESTRICTED" : code,
      detail: message,
    };
  }

  if (
    code === "LOGIN_REQUIRED" ||
    code === "HUMAN_VERIFICATION_REQUIRED" ||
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
