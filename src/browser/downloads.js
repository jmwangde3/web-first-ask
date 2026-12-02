import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { WfaError } from "../errors.js";

// F4 — download attachments produced by providers.
//
// Upload (D3) and download are separate paths; this module only handles the
// download side: enable the browser download behavior, click a provider
// download control (via the adapter hook), capture the file(s) that land
// in a directory, and verify them by size and SHA-256. Round 77, item 2:
// a browser-canceled download fails fast with DOWNLOAD_CANCELED via the
// Browser.downloadProgress event instead of burning the poll timeout as
// DOWNLOAD_TIMEOUT; directory polling stays the fallback. Round 83:
// `wfa cdp download` waits for the conversation to hydrate
// (waitForDownloadHydration) before looking the controls up — a fresh
// tab shows the composer early but renders markers/controls seconds
// later, and the old code failed DOWNLOAD_CONTROL_NOT_FOUND for a page
// that simply had not rendered yet.
//
// Turn-record shape: a captured download is one entry of the existing
// `downloads` field (an array, `null` when nothing was captured). One entry:
//   { fileName, path, sizeBytes, sha256, provider, downloadedAt }
// No parallel record is invented; see buildDownloadRecord().
// Wiring that is NOT in this module (owned by the engine/broker):
//   - `runCdpTurn` must accept a download directory, call
//     downloadFromProvider() after completion, and return `downloads`;
//   - the broker must copy `result.downloads` into the finished turn
//     (src/broker/server.js runTurn currently only copies text/reason/
//     evidence/conversationUrl/targetId/sendCommittedAt).
// Until that wiring lands, the helper below is usable standalone and the
// turn store already persists `downloads` when present.

export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60000;
export const DEFAULT_DOWNLOAD_POLL_MS = 250;

const DOWNLOAD_TEMP_SUFFIXES = [".crdownload", ".part", ".download", ".tmp"];

export function isTempDownloadName(fileName) {
  const lower = String(fileName).toLowerCase();
  return DOWNLOAD_TEMP_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

export function buildDownloadRecord({ fileName, path: filePath, sizeBytes, sha256, provider = null }) {
  return {
    fileName,
    path: filePath,
    sizeBytes,
    sha256,
    provider,
    downloadedAt: new Date().toISOString(),
  };
}

export async function sha256File(filePath) {
  const hash = createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", resolve);
  });
  return hash.digest("hex");
}

// Size/hash verification of a captured file. Expected values are optional:
// with neither given this only proves the file exists, is a file, and hashes.
export async function verifyDownloadedFile(filePath, {
  expectedSizeBytes = null,
  expectedSha256 = null,
} = {}) {
  let info;
  try {
    info = await stat(filePath);
  } catch (err) {
    throw new WfaError("DOWNLOAD_VERIFY_FAILED", `Downloaded file is not readable: ${filePath}`, {
      details: { message: err?.message || String(err) },
    });
  }
  if (!info?.isFile()) {
    throw new WfaError("DOWNLOAD_VERIFY_FAILED", `Downloaded path is not a file: ${filePath}`);
  }
  const sha256 = await sha256File(filePath);
  if (expectedSizeBytes != null && info.size !== expectedSizeBytes) {
    throw new WfaError("DOWNLOAD_VERIFY_FAILED",
      `Download size mismatch for ${path.basename(filePath)}: expected ${expectedSizeBytes} bytes, got ${info.size}`, {
        details: { fileName: path.basename(filePath), expectedSizeBytes, sizeBytes: info.size, sha256 },
      });
  }
  if (expectedSha256 != null && sha256 !== String(expectedSha256).toLowerCase()) {
    throw new WfaError("DOWNLOAD_VERIFY_FAILED",
      `Download hash mismatch for ${path.basename(filePath)}: expected ${expectedSha256}, got ${sha256}`, {
        details: { fileName: path.basename(filePath), expectedSha256, sizeBytes: info.size, sha256 },
      });
  }
  return {
    fileName: path.basename(filePath),
    path: path.resolve(filePath),
    sizeBytes: info.size,
    sha256,
  };
}

// Page.setDownloadBehavior is target-session scoped, which fits this
// codebase's CDP client (send(method, params, sessionId)); newer Chrome
// builds removed it, so fall back to the browser-level
// Browser.setDownloadBehavior (default browser context, no session).
export async function enableDownloadBehavior(cdp, sessionId, downloadPath, {
  mkdir: makeDir = mkdir,
} = {}) {
  if (!cdp || typeof cdp.send !== "function") {
    throw new WfaError("DOWNLOAD_CAPTURE_FAILED", "A CDP client is required to enable downloads");
  }
  const absolute = path.resolve(downloadPath);
  await makeDir(absolute, { recursive: true });
  try {
    await cdp.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: absolute }, sessionId);
    return { downloadPath: absolute, method: "Page.setDownloadBehavior" };
  } catch (pageErr) {
    try {
      await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: absolute });
      return { downloadPath: absolute, method: "Browser.setDownloadBehavior" };
    } catch (browserErr) {
      throw new WfaError("DOWNLOAD_CAPTURE_FAILED",
        `Could not enable downloads via Page or Browser.setDownloadBehavior: ${browserErr?.message || pageErr?.message || "unknown"}`, {
          details: {
            pageError: pageErr?.message || String(pageErr),
            browserError: browserErr?.message || String(browserErr),
          },
        });
    }
  }
}

export async function snapshotDownloadDir(downloadDir, {
  readdir: readDir = readdir,
  stat: statFile = stat,
} = {}) {
  const snapshot = new Map();
  let names;
  try {
    names = await readDir(downloadDir);
  } catch {
    return snapshot;
  }
  for (const name of names) {
    try {
      const info = await statFile(path.join(downloadDir, name));
      if (info?.isFile?.()) snapshot.set(name, { size: info.size, mtimeMs: info.mtimeMs });
    } catch {}
  }
  return snapshot;
}

// Round 77, item 2 (F4) — browser download-event cancel detection.
//
// Directory polling alone can never see a canceled download: Chrome
// removes the temp file and nothing lands, so the wait burns the whole
// timeout as DOWNLOAD_TIMEOUT (live case 2026-12-02: a .md file received
// its full 9145 bytes, then state:canceled, no file on disk). The
// browser emits Browser.downloadWillBegin / Browser.downloadProgress on
// the browser-level session; connectCdp routes those to onEvent
// listeners (messages with a method and no id). A `canceled` progress
// event for a guid this watcher saw begin (or progress) fails the wait
// fast with DOWNLOAD_CANCELED.
//
// Limits, by design: only guids seen here count, so a cancel in another
// tab cannot fail this wait; but a cancel whose willBegin/progress
// events never arrived (or a Chrome that never emits them) still
// degrades to the polling timeout — the watcher is a fast path, not a
// replacement for polling. The wait checks landed files before the
// cancel flag, so a file that landed before the cancel still wins.
// A client without onEvent (injected stub clients) yields a no-op
// watcher whose isCanceled never fires.

// Round 83 (F4) — hydration wait for `wfa cdp download`.
//
// A fresh tab on an existing conversation shows the composer early but
// hydrates the conversation content later: round 82's render-timing
// probe (render-timing.json) shows 3 s after open — markers 0,
// controls 0, body 56 — and 6 s — markers 4, controls 2, body 482.
// runCdpDownload used to look the controls up right after the editor
// wait (~3.4 s) and fail DOWNLOAD_CONTROL_NOT_FOUND for a page that
// simply had not rendered yet. The ask path never hit this: the turn
// itself takes ~27–35 s, so the page has long since hydrated by the
// time the capture runs. So the download command waits first, bounded
// by the caller's remaining --timeout budget. A page that never
// renders fails diagnosably as DOWNLOAD_HYDRATION_TIMEOUT with the
// last probe state, never as the misleading
// DOWNLOAD_CONTROL_NOT_FOUND.
//
// Round 85 (F4) — the round-83 readiness rule was "markers > 0 OR
// controls > 0", and markers render FIRST: round 84's
// render-timing-2turn.txt shows 3 s — markers 4, controls 0,
// body 276 — and 6 s — markers 4, controls 2, body 508. The wait saw
// markers 4 at 459 ms, judged hydrated, and looked the controls up
// immediately — controls 0. The warm-cache session succeeded only
// because controls were already 6 when the poll ran at 1,520 ms.
// So markers alone must NOT satisfy readiness. The corrected rule:
//   - controls > 0 → ready immediately (the click hook needs
//     controls; a warm cache lands here on the first probe);
//   - markers > 0 AND markers + bodyLength unchanged across
//     DOWNLOAD_HYDRATION_SETTLE_POLLS consecutive polls (2 s at the
//     250 ms default) with controls still 0 → settled: the page
//     rendered, there are no controls. The wait returns normally and
//     the click lookup then fails honestly as
//     DOWNLOAD_CONTROL_NOT_FOUND with the hydration evidence
//     attached — NOT a hydration timeout, and without burning the
//     whole budget.
//   - otherwise keep polling; a page that never renders still fails
//     as DOWNLOAD_HYDRATION_TIMEOUT.
// Why 8 polls / 2 s: the observed markers→controls gap is ~3 s and
// bodyLength was still growing across it (276 → 508), so a 2 s
// stability window requires the page to stop changing for two-thirds
// of the observed gap before we conclude "no controls". Residual
// risk, accepted: a mid-render plateau longer than 2 s with controls
// still pending would misreport DOWNLOAD_CONTROL_NOT_FOUND — the live
// evidence shows continuous growth across the gap, so this is
// unlikely. readyState is deliberately NOT part of the rule: the
// warm-cache session had controls 6 while readyState was still
// "interactive", so gating on "complete" would be wrong. A failed
// evaluate resets the stable run (an unobserved poll must not count
// toward settling) and counts as not-ready, as before. The return
// shape is unchanged ({...last, waitedMs}) — no new field; the error
// code distinguishes the cases (CONTROL_NOT_FOUND = rendered, no
// controls; HYDRATION_TIMEOUT = never rendered). The marker selector
// is the adapter's downloadTurnMarkerSelector, falling back to
// userMessageSelector (Claude has no downloadTurnMarkerSelector
// export); with neither, only controls count.
export const DOWNLOAD_HYDRATION_SETTLE_POLLS = 8;
export function buildDownloadHydrationProbeJs(adapter) {
  const markerSelector = adapter?.downloadTurnMarkerSelector
    || adapter?.userMessageSelector
    || null;
  const triggerSelector = adapter?.downloadTriggerSelector || null;
  return `(() => {
  const markerSel = ${JSON.stringify(markerSelector)};
  const triggerSel = ${JSON.stringify(triggerSelector)};
  const count = (sel) => {
    if (!sel) return 0;
    try { return document.querySelectorAll(sel).length; } catch { return 0; }
  };
  const isVisible = (el) => {
    if (!el) return false;
    const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
    return !r || (r.width > 0 && r.height > 0);
  };
  const visibleCount = (sel) => {
    if (!sel) return 0;
    try { return [...document.querySelectorAll(sel)].filter(isVisible).length; } catch { return 0; }
  };
  const bodyLength = (document.body && (document.body.innerText || document.body.textContent) || "").length;
  return {
    markers: count(markerSel),
    controls: visibleCount(triggerSel),
    bodyLength,
    readyState: (typeof document !== "undefined" && document.readyState) || "",
  };
})()`;
}

export async function waitForDownloadHydration(cdp, sessionId, adapter, {
  timeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_DOWNLOAD_POLL_MS,
  settlePolls = DOWNLOAD_HYDRATION_SETTLE_POLLS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  signal,
} = {}) {
  if (!cdp || typeof cdp.send !== "function") {
    throw new WfaError("DOWNLOAD_CAPTURE_FAILED", "A CDP client is required to wait for conversation hydration");
  }
  const startTime = now();
  const expression = buildDownloadHydrationProbeJs(adapter);
  let last = { markers: 0, controls: 0, bodyLength: 0, readyState: "" };
  // Round 85: settle tracking for the "rendered, no controls" branch.
  // prev* hold the previous successful probe; stablePolls counts
  // consecutive polls where markers + bodyLength did not change.
  let prevMarkers = null;
  let prevBodyLength = null;
  let stablePolls = 0;
  for (;;) {
    if (signal?.aborted) {
      const err = new Error("Operation cancelled");
      err.code = "CANCELLED";
      throw err;
    }
    // probed is false when the evaluate failed or returned nothing
    // usable: the stale `last` must not count toward readiness or
    // settling on that iteration (round 85).
    let probed = false;
    try {
      const res = await cdp.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
      }, sessionId);
      const val = res?.result?.value;
      if (val && typeof val === "object") {
        last = {
          markers: Number.isSafeInteger(val.markers) ? val.markers : 0,
          controls: Number.isSafeInteger(val.controls) ? val.controls : 0,
          bodyLength: Number.isSafeInteger(val.bodyLength) ? val.bodyLength : 0,
          readyState: typeof val.readyState === "string" ? val.readyState : "",
        };
        probed = true;
      }
    } catch {
      // A transient probe failure is not-ready, never a failure — the
      // page may simply not have a main world yet. Keep polling. It
      // also breaks the stable run: an unobserved poll must not count
      // toward settling (round 85).
      stablePolls = 0;
    }
    if (probed) {
      // Round 85: controls are the readiness signal — markers alone
      // render ~3 s before the controls on a cold cache (round 84) and
      // must not satisfy the wait.
      if (last.controls > 0) {
        return { ...last, waitedMs: now() - startTime };
      }
      // Settled with no controls: markers present and markers +
      // bodyLength unchanged across settlePolls consecutive polls. The
      // page rendered; there is nothing to download. Return normally so
      // the click lookup fails honestly as DOWNLOAD_CONTROL_NOT_FOUND
      // with this probe state as evidence — never a hydration timeout.
      if (last.markers > 0 && last.markers === prevMarkers && last.bodyLength === prevBodyLength) {
        stablePolls += 1;
        if (stablePolls >= settlePolls) {
          return { ...last, waitedMs: now() - startTime };
        }
      } else {
        stablePolls = 0;
        prevMarkers = last.markers;
        prevBodyLength = last.bodyLength;
      }
    }
    if (now() - startTime >= timeoutMs) {
      throw new WfaError("DOWNLOAD_HYDRATION_TIMEOUT",
        `Conversation content did not render within ${timeoutMs}ms for ${adapter?.id || "unknown"} (markers: ${last.markers}, controls: ${last.controls}, bodyLength: ${last.bodyLength})`, {
          details: { ...last, waitedMs: now() - startTime },
        });
    }
    await sleep(pollIntervalMs);
  }
}
export function createDownloadCancelWatcher(cdp) {
  let canceled = false;
  let canceledGuid = null;
  const guids = new Set();
  let dispose = () => {};
  if (cdp && typeof cdp.onEvent === "function") {
    const handler = (msg) => {
      if (!msg || typeof msg.method !== "string") return;
      if (msg.method === "Browser.downloadWillBegin") {
        if (typeof msg.params?.guid === "string") guids.add(msg.params.guid);
      } else if (msg.method === "Browser.downloadProgress") {
        const guid = msg.params?.guid;
        const state = msg.params?.state;
        if (typeof guid !== "string") return;
        if (state === "inProgress") guids.add(guid);
        else if (state === "completed") guids.delete(guid);
        else if (state === "canceled" && guids.has(guid)) {
          canceled = true;
          canceledGuid = guid;
        }
      }
    };
    const off = cdp.onEvent(handler);
    dispose = () => {
      if (typeof off === "function") off();
      else if (typeof cdp.offEvent === "function") cdp.offEvent(handler);
    };
  }
  return {
    get canceled() { return canceled; },
    get canceledGuid() { return canceledGuid; },
    isCanceled: () => canceled,
    dispose,
  };
}

// Wait for a file that was not in `before` (or changed since) to appear and
// stay the same size across two consecutive polls. In-progress Chrome
// downloads live in `*.crdownload` and are ignored until the final file
// appears; a file that never stabilises is a timeout, not a success.
export async function waitForDownloadedFile(downloadDir, {
  before = new Map(),
  timeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_DOWNLOAD_POLL_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  readdir: readDir = readdir,
  stat: statFile = stat,
  // Round 77, item 2: cancel predicate (createDownloadCancelWatcher's
  // isCanceled), checked after each directory scan so a file that landed
  // before the cancel still wins. Throws DOWNLOAD_CANCELED instead of
  // burning the rest of the timeout.
  isCanceled = null,
} = {}) {
  const deadline = now() + timeoutMs;
  const stable = new Map();
  while (now() < deadline) {
    let names;
    try {
      names = await readDir(downloadDir);
    } catch (err) {
      throw new WfaError("DOWNLOAD_CAPTURE_FAILED", `Cannot list download directory ${downloadDir}: ${err?.message || String(err)}`);
    }
    for (const name of [...names].sort()) {
      if (isTempDownloadName(name)) continue;
      let info;
      try {
        info = await statFile(path.join(downloadDir, name));
      } catch {
        continue;
      }
      if (!info?.isFile?.() || info.size <= 0) continue;
      const prev = before.get(name);
      if (prev && prev.size === info.size && prev.mtimeMs === info.mtimeMs) continue;
      if (stable.get(name) === info.size) {
        return { fileName: name, path: path.join(downloadDir, name), sizeBytes: info.size };
      }
      stable.set(name, info.size);
    }
    if (typeof isCanceled === "function" && isCanceled()) {
      throw new WfaError("DOWNLOAD_CANCELED", `Download was canceled by the browser before a file landed in ${downloadDir}`);
    }
    await sleep(pollIntervalMs);
  }
  throw new WfaError("DOWNLOAD_TIMEOUT", `No new download appeared in ${downloadDir} within ${timeoutMs}ms`);
}

// Full F4 flow: enable download behavior, click the provider's download
// control via the adapter hook, capture the landed file, verify it.
// Throws DOWNLOAD_NOT_SUPPORTED when the adapter has no download hook,
// DOWNLOAD_CONTROL_NOT_FOUND when nothing was clicked, DOWNLOAD_TIMEOUT
// when no file lands, DOWNLOAD_CANCELED when the browser cancels the
// download (round 77, item 2), and DOWNLOAD_VERIFY_FAILED on a size/hash
// mismatch. Never returns a record for a file that was not captured and
// verified.
export async function downloadFromProvider(cdp, sessionId, adapter, {
  downloadDir,
  fileName = null,
  timeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_DOWNLOAD_POLL_MS,
  expectedSizeBytes = null,
  expectedSha256 = null,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  signal,
} = {}) {
  if (!cdp || typeof cdp.send !== "function") {
    throw new WfaError("DOWNLOAD_CAPTURE_FAILED", "A CDP client is required to download a provider attachment");
  }
  if (typeof adapter?.buildDownloadClickJs !== "function") {
    throw new WfaError("DOWNLOAD_NOT_SUPPORTED", `Provider ${adapter?.id || "unknown"} does not expose a download control hook`);
  }
  if (!downloadDir || typeof downloadDir !== "string") {
    throw new WfaError("DOWNLOAD_CAPTURE_FAILED", "A download directory is required to capture a provider attachment");
  }
  if (signal?.aborted) {
    const err = new Error("Operation cancelled");
    err.code = "CANCELLED";
    throw err;
  }

  // Round 77, item 2: the cancel watcher must exist BEFORE the click,
  // so the downloadWillBegin event the click triggers is observed.
  const watcher = createDownloadCancelWatcher(cdp);
  try {
    const { downloadPath } = await enableDownloadBehavior(cdp, sessionId, downloadDir);
    const before = await snapshotDownloadDir(downloadPath);

    const clickRes = await cdp.send("Runtime.evaluate", {
      expression: adapter.buildDownloadClickJs(fileName),
      returnByValue: true,
    }, sessionId);
    const clicked = clickRes?.result?.value;
    if (!clicked?.clicked) {
      throw new WfaError("DOWNLOAD_CONTROL_NOT_FOUND",
        `No download control${fileName ? ` for ${fileName}` : ""} found for ${adapter?.id || "unknown"}${clicked?.reason ? `: ${clicked.reason}` : ""}`, {
          details: { matchedCount: clicked?.matchedCount ?? 0, reason: clicked?.reason ?? null },
        });
    }

    const found = await waitForDownloadedFile(downloadPath, {
      before, timeoutMs, pollIntervalMs, sleep, now,
      isCanceled: () => watcher.canceled,
    });
    const verified = await verifyDownloadedFile(found.path, { expectedSizeBytes, expectedSha256 });
    return buildDownloadRecord({ ...verified, provider: adapter?.id || null });
  } finally {
    watcher.dispose();
  }
}

// R45/item 3 (F4) — multi-file capture: one answer can produce several
// downloadable files, and the adapter click hook now clicks EVERY match
// in one evaluate. This loops the per-file capture (wait + verify) once
// per clicked control instead of stopping after the first file.
//
// The click happens exactly once: looping downloadFromProvider would
// re-evaluate the click-all on every iteration and re-download the same
// files. expectedCount comes from the click result (clickedCount); an
// adapter that does not report it falls back to a single file, the
// pre-R45 behaviour. Throws DOWNLOAD_NOT_SUPPORTED /
// DOWNLOAD_CONTROL_NOT_FOUND / DOWNLOAD_TIMEOUT with the same codes as
// downloadFromProvider when nothing was clicked or nothing landed, and
// DOWNLOAD_CANCELED when the browser cancels a download (round 77,
// item 2). A partial capture (some files landed, fewer than clicked)
// throws DOWNLOAD_TIMEOUT — or DOWNLOAD_CANCELED when the shortfall was
// a cancel — with the verified records it did land in
// error.details.records, so the caller can keep them and flag the
// shortfall instead of dropping everything.
export async function downloadAllFromProvider(cdp, sessionId, adapter, {
  downloadDir,
  timeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_DOWNLOAD_POLL_MS,
  expectedSizeBytes = null,
  expectedSha256 = null,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  signal,
} = {}) {
  if (!cdp || typeof cdp.send !== "function") {
    throw new WfaError("DOWNLOAD_CAPTURE_FAILED", "A CDP client is required to download a provider attachment");
  }
  if (typeof adapter?.buildDownloadClickJs !== "function") {
    throw new WfaError("DOWNLOAD_NOT_SUPPORTED", `Provider ${adapter?.id || "unknown"} does not expose a download control hook`);
  }
  if (!downloadDir || typeof downloadDir !== "string") {
    throw new WfaError("DOWNLOAD_CAPTURE_FAILED", "A download directory is required to capture a provider attachment");
  }
  if (signal?.aborted) {
    const err = new Error("Operation cancelled");
    err.code = "CANCELLED";
    throw err;
  }

  // Round 77, item 2: the cancel watcher must exist BEFORE the click,
  // so the downloadWillBegin event the click triggers is observed.
  const watcher = createDownloadCancelWatcher(cdp);
  try {
    const { downloadPath } = await enableDownloadBehavior(cdp, sessionId, downloadDir);
    const before = await snapshotDownloadDir(downloadPath);

    const clickRes = await cdp.send("Runtime.evaluate", {
      expression: adapter.buildDownloadClickJs(null),
      returnByValue: true,
    }, sessionId);
    const clicked = clickRes?.result?.value;
    if (!clicked?.clicked) {
      throw new WfaError("DOWNLOAD_CONTROL_NOT_FOUND",
        `No download control found for ${adapter?.id || "unknown"}${clicked?.reason ? `: ${clicked.reason}` : ""}`, {
          details: { matchedCount: clicked?.matchedCount ?? 0, reason: clicked?.reason ?? null },
        });
    }
    const expectedCount = Number.isSafeInteger(clicked.clickedCount) && clicked.clickedCount > 0
      ? clicked.clickedCount
      : 1;

    const deadline = now() + timeoutMs;
    const records = [];
    const seen = new Map(before);
    let lastWaitError = null;
    while (records.length < expectedCount) {
      const remaining = deadline - now();
      if (remaining <= 0) break;
      let found;
      try {
        found = await waitForDownloadedFile(downloadPath, {
          before: seen, timeoutMs: remaining, pollIntervalMs, sleep, now,
          isCanceled: () => watcher.canceled,
        });
      } catch (err) {
        // No further file within the remaining budget, or the browser
        // canceled a download (round 77, item 2). Zero records means
        // the whole capture failed (same code the single-file flow
        // throws); a partial capture breaks out and is reported below
        // with the records it did land.
        if ((err?.code === "DOWNLOAD_TIMEOUT" || err?.code === "DOWNLOAD_CANCELED") && records.length > 0) {
          lastWaitError = err;
          break;
        }
        throw err;
      }
      const verified = await verifyDownloadedFile(found.path, { expectedSizeBytes, expectedSha256 });
      records.push(buildDownloadRecord({ ...verified, provider: adapter?.id || null }));
      try {
        const info = await stat(found.path);
        seen.set(found.fileName, { size: info.size, mtimeMs: info.mtimeMs });
      } catch {
        seen.set(found.fileName, { size: found.sizeBytes, mtimeMs: 0 });
      }
    }
    if (records.length === 0) {
      throw new WfaError("DOWNLOAD_TIMEOUT", `No download appeared in ${downloadPath} within ${timeoutMs}ms`);
    }
    if (records.length < expectedCount) {
      // Round 77, item 2: a canceled download keeps its own code in the
      // partial report so the caller can tell it apart from a timeout.
      if (lastWaitError?.code === "DOWNLOAD_CANCELED") {
        throw new WfaError("DOWNLOAD_CANCELED",
          `Download canceled by the browser after ${records.length} of ${expectedCount} downloads landed in ${downloadPath}`, {
            details: { records, expectedCount, capturedCount: records.length },
          });
      }
      throw new WfaError("DOWNLOAD_TIMEOUT",
        `Only ${records.length} of ${expectedCount} downloads landed in ${downloadPath} within ${timeoutMs}ms`, {
          details: { records, expectedCount, capturedCount: records.length },
        });
    }
    return records;
  } finally {
    watcher.dispose();
  }
}
