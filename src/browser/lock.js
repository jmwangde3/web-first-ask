
import { randomUUID } from "node:crypto";
// fs is imported as a namespace (same as src/broker/turn-lock.js) so the
// rename can be mocked at the fs.promises layer in tests.
import { promises as fs } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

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
    body = await fs.readFile(lockPath, "utf8");
  } catch (error) {
    return error?.code === "ENOENT"
      ? { status: "missing", lock: null }
      : { status: "corrupt", lock: null, error: error?.code ?? String(error) };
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
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const temporary = `${lockPath}.tmp-${process.pid}-${randomUUID()}`;
  await fs.writeFile(temporary, `${JSON.stringify(lock, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    await renameWithLockRetry(temporary, lockPath);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

export async function archiveLock(lockPath) {
  const archived = `${lockPath}.archive-${Date.now()}-${randomUUID()}`;
  try {
    await renameWithLockRetry(lockPath, archived);
    return archived;
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

// R45/item 10 — bounded retry for transient Windows holds on the browser
// lock. On Windows a rename onto a lock file that another process (an
// antivirus scan, a just-exited Chrome still releasing its handle) holds
// open fails with EPERM/EBUSY/EACCES, and the hold clears within a few
// hundred ms. Both lock renames go through this helper: the old code
// retried the write rename once after a flat 50 ms (EPERM/EBUSY only)
// and archiveLock not at all, so a transient hold failed recovery via
// the outer catch in recoverBrowser. The retry is bounded (at most
// LOCK_RETRY_ATTEMPTS renames, backoff 50 ms doubling to a 400 ms cap,
// ~750 ms worst case) and only for the transient codes: ENOENT and any
// other error still throw on the first attempt. This is the browser
// lock only — the broker turn-lock (turn-lock.js) is a different lock
// with its own retry and is untouched.
const LOCK_RETRYABLE_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const LOCK_RETRY_ATTEMPTS = 5;
const LOCK_RETRY_BASE_DELAY_MS = 50;
const LOCK_RETRY_MAX_DELAY_MS = 400;

function lockRetryDelayMs(retryIndex) {
  return Math.min(LOCK_RETRY_BASE_DELAY_MS * 2 ** retryIndex, LOCK_RETRY_MAX_DELAY_MS);
}

async function renameWithLockRetry(source, destination) {
  for (let attempt = 0; attempt < LOCK_RETRY_ATTEMPTS; attempt += 1) {
    try {
      await fs.rename(source, destination);
      return;
    } catch (error) {
      const retryable = LOCK_RETRYABLE_CODES.has(error?.code);
      if (!retryable || attempt === LOCK_RETRY_ATTEMPTS - 1) throw error;
      await sleep(lockRetryDelayMs(attempt));
    }
  }
}
