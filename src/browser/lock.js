
import { randomUUID } from "node:crypto";
// fs is imported as a namespace (same as src/broker/turn-lock.js) so the
// rename can be mocked at the fs.promises layer in tests.
import { promises as fs } from "node:fs";
import path from "node:path";
import { retryTransientFs } from "../util.js";

function validLock(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.schema !== 1) return false;
  if (value.phase !== "launching" && value.phase !== "ready") return false;
  if (!Number.isSafeInteger(value.brokerPid) || value.brokerPid <= 0) return false;
  if (typeof value.brokerInstanceId !== "string" || !value.brokerInstanceId) return false;
  if (!Number.isFinite(Date.parse(value.brokerStartedAt))) return false;
  if (typeof value.userDataDir !== "string" || !value.userDataDir) return false;
  if (value.chromePath != null && typeof value.chromePath !== "string") return false;
  if (value.phase === "launching") {
    if (value.chromePid !== null || value.chromeStartedAt !== null || value.actualDebugPort !== null) return false;
  } else if (!Number.isSafeInteger(value.chromePid) || value.chromePid <= 0) {
    return false;
  }
  if (value.chromeStartedAt != null && !Number.isFinite(Date.parse(value.chromeStartedAt))) return false;
  if (value.actualDebugPort != null && (!Number.isInteger(value.actualDebugPort) || value.actualDebugPort < 1 || value.actualDebugPort > 65535)) return false;
  return true;
}

export async function readLock(lockPath) {
  let body;
  try {
    body = await retryTransientFs(() => fs.readFile(lockPath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "missing", lock: null };
    throw error;
  }
  try {
    const lock = JSON.parse(body);
    if (!validLock(lock)) throw new Error("INVALID_LOCK_SCHEMA");
    return { status: "ok", lock };
  } catch (error) {
    return { status: "corrupt", lock: null, error: error?.message ?? String(error) };
  }
}

export async function writeLockAtomic(lockPath, lock) {
  if (!validLock(lock)) throw new Error("INVALID_LOCK_SCHEMA");
  await retryTransientFs(() => fs.mkdir(path.dirname(lockPath), { recursive: true }));
  const temporary = `${lockPath}.tmp-${process.pid}-${randomUUID()}`;
  await retryTransientFs(() => fs.writeFile(temporary, `${JSON.stringify(lock, null, 2)}\n`, { encoding: "utf8", mode: 0o600 }));
  try {
    await retryTransientFs(() => fs.rename(temporary, lockPath));
  } finally {
    await retryTransientFs(() => fs.rm(temporary, { force: true })).catch(() => {});
  }
}

export async function archiveLock(lockPath) {
  const archived = `${lockPath}.archive-${Date.now()}-${randomUUID()}`;
  try {
    await retryTransientFs(() => fs.rename(lockPath, archived));
    return archived;
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}
