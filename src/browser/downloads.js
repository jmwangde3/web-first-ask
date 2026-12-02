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
// in a directory, and verify them by size and SHA-256.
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

function throwIfCancelled(signal) {
  if (signal?.aborted) throw Object.assign(new Error("Operation cancelled"), { code: "CANCELLED" });
}

function sameFileObservation(a, b) {
  return a != null && b != null && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

export async function sha256File(filePath, { signal } = {}) {
  throwIfCancelled(signal);
  const hash = createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = createReadStream(filePath, { signal });
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", resolve);
  }).catch((error) => {
    throwIfCancelled(signal);
    throw error;
  });
  throwIfCancelled(signal);
  return hash.digest("hex");
}

// Size/hash verification of a captured file. Expected values are optional:
// with neither given this only proves the file exists, is a file, and hashes.
export async function verifyDownloadedFile(filePath, {
  expectedSizeBytes = null,
  expectedSha256 = null,
  signal,
} = {}) {
  throwIfCancelled(signal);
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
  const sha256 = await sha256File(filePath, { signal });
  throwIfCancelled(signal);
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
  signal,
} = {}) {
  throwIfCancelled(signal);
  if (!cdp || typeof cdp.send !== "function") {
    throw new WfaError("DOWNLOAD_CAPTURE_FAILED", "A CDP client is required to enable downloads");
  }
  const absolute = path.resolve(downloadPath);
  await makeDir(absolute, { recursive: true });
  throwIfCancelled(signal);
  try {
    await cdp.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: absolute }, sessionId);
    throwIfCancelled(signal);
    return { downloadPath: absolute, method: "Page.setDownloadBehavior" };
  } catch (pageErr) {
    throwIfCancelled(signal);
    try {
      await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: absolute });
      throwIfCancelled(signal);
      return { downloadPath: absolute, method: "Browser.setDownloadBehavior" };
    } catch (browserErr) {
      throwIfCancelled(signal);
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
  } catch (error) {
    throw new WfaError("DOWNLOAD_CAPTURE_FAILED", `Cannot establish download baseline for ${downloadDir}: ${error?.message || String(error)}`);
  }
  for (const name of names) {
    try {
      const info = await statFile(path.join(downloadDir, name));
      if (info?.isFile?.()) snapshot.set(name, { size: info.size, mtimeMs: info.mtimeMs });
    } catch (error) {
      throw new WfaError("DOWNLOAD_CAPTURE_FAILED", `Cannot establish download baseline for ${name}: ${error?.message || String(error)}`);
    }
  }
  return snapshot;
}

// Wait for a file that was not in `before` (or changed since) to appear and
// stay the same size and mtime across two consecutive polls. In-progress Chrome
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
  signal,
} = {}) {
  const deadline = now() + timeoutMs;
  let stable = new Map();
  throwIfCancelled(signal);
  while (now() < deadline) {
    throwIfCancelled(signal);
    const current = new Map();
    let names;
    try {
      names = await readDir(downloadDir);
    } catch (err) {
      throw new WfaError("DOWNLOAD_CAPTURE_FAILED", `Cannot list download directory ${downloadDir}: ${err?.message || String(err)}`);
    }
    throwIfCancelled(signal);
    for (const name of [...names].sort()) {
      throwIfCancelled(signal);
      if (isTempDownloadName(name)) continue;
      let info;
      try {
        info = await statFile(path.join(downloadDir, name));
      } catch {
        continue;
      }
      throwIfCancelled(signal);
      if (!info?.isFile?.() || info.size <= 0) continue;
      const prev = before.get(name);
      if (sameFileObservation(prev, info)) continue;
      if (sameFileObservation(stable.get(name), info)) {
        return { fileName: name, path: path.join(downloadDir, name), sizeBytes: info.size };
      }
      current.set(name, { size: info.size, mtimeMs: info.mtimeMs });
    }
    stable = current;
    throwIfCancelled(signal);
    await sleep(pollIntervalMs);
  }
  throwIfCancelled(signal);
  throw new WfaError("DOWNLOAD_TIMEOUT", `No new download appeared in ${downloadDir} within ${timeoutMs}ms`);
}

// Full F4 flow: enable download behavior, click the provider's download
// control via the adapter hook, capture the landed file, verify it.
// Throws DOWNLOAD_NOT_SUPPORTED when the adapter has no download hook,
// DOWNLOAD_CONTROL_NOT_FOUND when nothing was clicked, DOWNLOAD_TIMEOUT
// when no file lands, and DOWNLOAD_VERIFY_FAILED on a size/hash mismatch.
// Never returns a record for a file that was not captured and verified.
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
  throwIfCancelled(signal);

  const { downloadPath } = await enableDownloadBehavior(cdp, sessionId, downloadDir, { signal });
  throwIfCancelled(signal);
  const before = await snapshotDownloadDir(downloadPath);
  throwIfCancelled(signal);

  const clickRes = await cdp.send("Runtime.evaluate", {
    expression: adapter.buildDownloadClickJs(fileName),
    returnByValue: true,
  }, sessionId);
  throwIfCancelled(signal);
  const clicked = clickRes?.result?.value;
  if (!clicked?.clicked) {
    throw new WfaError("DOWNLOAD_CONTROL_NOT_FOUND",
      `No download control${fileName ? ` for ${fileName}` : ""} found for ${adapter?.id || "unknown"}${clicked?.reason ? `: ${clicked.reason}` : ""}`, {
        details: { matchedCount: clicked?.matchedCount ?? 0, reason: clicked?.reason ?? null },
      });
  }

  const found = await waitForDownloadedFile(downloadPath, {
    before, timeoutMs, pollIntervalMs, sleep, now, signal,
  });
  const verified = await verifyDownloadedFile(found.path, { expectedSizeBytes, expectedSha256, signal });
  throwIfCancelled(signal);
  return buildDownloadRecord({ ...verified, provider: adapter?.id || null });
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
// downloadFromProvider when nothing was clicked or nothing landed. A
// partial capture (some files landed, fewer than clicked) throws
// DOWNLOAD_TIMEOUT with the verified records it did land in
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
  throwIfCancelled(signal);

  const { downloadPath } = await enableDownloadBehavior(cdp, sessionId, downloadDir, { signal });
  throwIfCancelled(signal);
  const before = await snapshotDownloadDir(downloadPath);
  throwIfCancelled(signal);

  const clickRes = await cdp.send("Runtime.evaluate", {
    expression: adapter.buildDownloadClickJs(null),
    returnByValue: true,
  }, sessionId);
  throwIfCancelled(signal);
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
  while (records.length < expectedCount) {
    throwIfCancelled(signal);
    const remaining = deadline - now();
    if (remaining <= 0) break;
    let found;
    try {
      found = await waitForDownloadedFile(downloadPath, {
        before: seen, timeoutMs: remaining, pollIntervalMs, sleep, now, signal,
      });
    } catch (err) {
      // No further file within the remaining budget. Zero records
      // means the whole capture failed (same DOWNLOAD_TIMEOUT the
      // single-file flow throws); a partial capture breaks out and is
      // reported below with the records it did land.
      if (err?.code === "DOWNLOAD_TIMEOUT" && records.length > 0) break;
      throw err;
    }
    const verified = await verifyDownloadedFile(found.path, { expectedSizeBytes, expectedSha256, signal });
    throwIfCancelled(signal);
    records.push(buildDownloadRecord({ ...verified, provider: adapter?.id || null }));
    try {
      const info = await stat(found.path);
      seen.set(found.fileName, { size: info.size, mtimeMs: info.mtimeMs });
    } catch {
      seen.set(found.fileName, { size: found.sizeBytes, mtimeMs: 0 });
    }
  }
  throwIfCancelled(signal);
  if (records.length === 0) {
    throw new WfaError("DOWNLOAD_TIMEOUT", `No download appeared in ${downloadPath} within ${timeoutMs}ms`);
  }
  if (records.length < expectedCount) {
    throw new WfaError("DOWNLOAD_TIMEOUT",
      `Only ${records.length} of ${expectedCount} downloads landed in ${downloadPath} within ${timeoutMs}ms`, {
        details: { records, expectedCount, capturedCount: records.length },
      });
  }
  return records;
}
