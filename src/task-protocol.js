import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { WfaError } from "./errors.js";
import { getHomeDir } from "./paths.js";
import { hashRequestId } from "./broker/request-store.js";
import { retryTransientFs } from "./util.js";

// N1 (CODE-TASK-4D first batch) — multi-session task protocol, CLI side.
//
// One-line logic: persist to disk before sending, identity by target ID,
// not title/URL. An explicit --request-id gets a task record under
// <home>/tasks/<sha256(requestId)>.json BEFORE any broker call, so:
//   - same id + same payload -> replay the original turnId (never send
//     again; the page shows one user message);
//   - same id + different payload -> REQUEST_ID_CONFLICT here, no broker
//     call, no send;
//   - after completion the turn's target tab is bound to the record, so
//     a later read can prove it is reading the same tab.
// The broker's own request store (turns/requests/) is the backstop: it
// records requestId -> turnId on create and 409s a conflicting retry, so
// a lost CLI-side record degrades to broker-side replay, never to a
// double-send. Auto-generated request ids are single-use by construction
// and never touch this module (handleAsk only calls it for an explicit
// --request-id).

export const TASK_SCHEMA = 1;

export function getTasksDir(home) {
  return path.join(home || getHomeDir(), "tasks");
}

// The CLI-side payload fingerprint. It MUST agree with the broker's
// computeRequestHash (src/broker/server.js): same field order, same
// defaults (provider/conversationId/geminiMode/downloadDir null when
// absent, mode "background" when absent, files only when non-empty).
// A test pins the agreement against the exported broker function — if
// either side changes its field list, the test goes red.
export function hashTaskPayload({
  provider,
  prompt,
  conversationId,
  mode,
  settleMs,
  stallTimeoutMs,
  hardTimeoutMs,
  minIntervalMs,
  geminiMode,
  downloadDir,
  files,
} = {}) {
  const promptSha256 = createHash("sha256").update(String(prompt ?? "")).digest("hex");
  return createHash("sha256")
    .update(JSON.stringify([
      provider ?? null,
      promptSha256,
      conversationId ?? null,
      mode ?? "background",
      settleMs ?? null,
      stallTimeoutMs ?? null,
      hardTimeoutMs ?? null,
      minIntervalMs ?? null,
      geminiMode ?? null,
      downloadDir ?? null,
      ...(Array.isArray(files) && files.length > 0 ? [files] : []),
    ]))
    .digest("hex");
}

function isValidTaskRecord(record) {
  return Boolean(
    record &&
    typeof record === "object" &&
    record.schema === TASK_SCHEMA &&
    typeof record.requestId === "string" &&
    record.requestId.trim() &&
    typeof record.requestHash === "string" &&
    record.requestHash.trim()
  );
}

export async function readTaskRecord(home, requestId) {
  if (typeof requestId !== "string" || !requestId.trim()) return null;
  let raw;
  try { raw = await retryTransientFs(() => readFile(path.join(getTasksDir(home), `${hashRequestId(requestId)}.json`), "utf8")); }
  catch (error) { if (error?.code === "ENOENT") return null; throw error; }
  let record;
  try { record = JSON.parse(raw); } catch { return null; }
  return isValidTaskRecord(record) ? record : null;
}

async function writeTaskRecord(home, record) {
  const dir = getTasksDir(home);
  await retryTransientFs(() => mkdir(dir, { recursive: true }));
  const target = path.join(dir, `${hashRequestId(record.requestId)}.json`);
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await retryTransientFs(() => writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 }));
    await retryTransientFs(() => rename(temporary, target));
    return record;
  } finally {
    await retryTransientFs(() => rm(temporary, { force: true })).catch(() => {});
  }
}

// Pre-send persistence. Returns { replay, turnId, requestHash }:
// replay=false means "no record existed; one was just written, proceed
// to create the turn"; replay=true with a turnId means "this exact
// request already submitted — reuse that turnId, never create again";
// replay=true with turnId null means "prepared but never submitted
// (the process died between prepare and create) — proceed to create".
// Throws REQUEST_ID_CONFLICT when the id was used with a different
// payload. Nothing here touches the broker or the browser.
export async function prepareTaskSubmission({ home, requestId, payload } = {}) {
  if (typeof requestId !== "string" || !requestId.trim()) {
    throw new WfaError("INVALID_ARGUMENT", "Option --request-id must be a non-empty string.");
  }
  const requestHash = hashTaskPayload(payload);
  const existing = await readTaskRecord(home, requestId);
  if (existing) {
    if (existing.requestHash !== requestHash) {
      throw new WfaError(
        "REQUEST_ID_CONFLICT",
        `Request id ${requestId} was already used with a different payload; refusing to send. Use a new --request-id for a different prompt.`
      );
    }
    return { replay: true, turnId: existing.turnId ?? null, requestHash };
  }
  await writeTaskRecord(home, {
    schema: TASK_SCHEMA,
    requestId,
    requestHash,
    turnId: null,
    targetId: null,
    conversationUrl: null,
    createdAt: new Date().toISOString(),
    completedAt: null,
    boundAt: null,
  });
  return { replay: false, turnId: null, requestHash };
}

// Record the turn id once the broker accepted the turn. Idempotent: a
// replay that already knows its turnId writes the same value back.
export async function completeTaskSubmission({ home, requestId, turnId, requestHash } = {}) {
  if (typeof turnId !== "string" || !turnId.trim()) return null;
  const existing = await readTaskRecord(home, requestId);
  const record = {
    ...(existing ?? {
      schema: TASK_SCHEMA,
      requestId,
      requestHash: requestHash ?? null,
      targetId: null,
      conversationUrl: null,
      createdAt: new Date().toISOString(),
    }),
    turnId,
    completedAt: new Date().toISOString(),
  };
  if (!record.requestHash && requestHash) record.requestHash = requestHash;
  await writeTaskRecord(home, record);
  return record;
}

// Bind the completed turn's target tab (and session URL) to the task
// record. A later read proves it is reading the same tab instead of
// opening a new one by URL. Best-effort by the caller: a missing record
// (or a turnId that is not this record's turn) binds nothing.
export async function bindTaskTarget({ home, requestId, turnId, targetId, conversationUrl } = {}) {
  const existing = await readTaskRecord(home, requestId);
  if (!existing) return null;
  if (turnId && existing.turnId && existing.turnId !== turnId) return existing;
  const record = {
    ...existing,
    ...(turnId ? { turnId } : {}),
    ...(targetId ? { targetId } : {}),
    ...(conversationUrl ? { conversationUrl } : {}),
    boundAt: new Date().toISOString(),
  };
  await writeTaskRecord(home, record);
  return record;
}

// Pure check for the fail-closed read: the bound target tab must still
// be open. Throws SESSION_TAB_MISSING (never returns false) so callers
// cannot mistake "absent" for "read something else instead".
export function requireLiveTarget(targets, targetId) {
  if (!targetId) {
    throw new WfaError("SESSION_TAB_MISSING", "No target tab is bound to this task.");
  }
  const live = Array.isArray(targets) && targets.some((target) => target?.targetId === targetId);
  if (!live) {
    throw new WfaError(
      "SESSION_TAB_MISSING",
      `Target tab ${targetId} is no longer open; refusing to read a different tab or fabricate an answer.`
    );
  }
  return true;
}
