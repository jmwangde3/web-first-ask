import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { getBrokerPaths } from "./lifecycle.js";
import { retryTransientFs } from "../util.js";

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // A permission or unexpected probe error is not proof of death.
    return error?.code !== "ESRCH";
  }
}

function coded(code, message) {
  return Object.assign(new Error(message), { code });
}

// All transient filesystem operations use the same bounded retry policy:
// EPERM/EBUSY/EACCES may be a short Windows delete-pending/share violation,
// but persistent errors must surface rather than being treated as absence.
const retryFs = (operation, sleep) => retryTransientFs(operation, { sleep });

async function removeClaimFiles(lockPath, sleep) {
  for (const target of [lockPath, `${lockPath}.ready`]) {
    try {
      await retryFs(() => fs.rm(target, { force: true }), sleep);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
}

// Each contender owns a unique file for its entire lifetime. The `.ready`
// file is the choosing marker: it is visible to contenders from creation,
// the complete record is written into it, and publication renames it onto
// a `.lock` pathname that does not exist. Renaming onto a nonexistent
// target is atomic on Windows and cannot fail with EPERM for overwriting
// a file another contender (or scanner) has open for reading — the
// failure mode of the old empty-`.lock`-placeholder + overwrite-rename.
// Visibility is continuous (`.ready` -> `.lock`, no invisible window) and
// the `.ready` file is never parsed, so filling it in place cannot tear
// a read. This is a filesystem-backed bakery lock on a local filesystem.
// No contender ever deletes a reusable shared pathname based on a stale read.
async function readClaim(dir, name, pid, sleep) {
  const file = path.join(dir, name);
  const readyFile = `${file}.ready`;
  if (!pidAlive(pid)) {
    await removeClaimFiles(file, sleep);
    return null;
  }

  // Probe the choosing marker first. A claim moves .ready -> .lock exactly
  // once; observing .ready means the owner has not published its ticket yet.
  let choosing;
  try {
    await retryFs(() => fs.access(readyFile), sleep);
    choosing = true;
  } catch (error) {
    if (error?.code === "ENOENT") choosing = false;
    else throw error;
  }
  if (choosing) return { choosing: true };

  let raw;
  try {
    raw = await retryFs(() => fs.readFile(file, "utf8"), sleep);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (!raw.trim()) return { choosing: true };
  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    throw coded("TURN_LOCK_CORRUPT", `Invalid lock claim ${name}`);
  }
  if (record.pid !== pid || !Number.isSafeInteger(record.ticket) || record.ticket < 1) {
    throw coded("TURN_LOCK_CORRUPT", `Invalid lock claim ${name}`);
  }
  return record;
}

export async function acquireTurnLock(home, provider = "default", {
  timeoutMs = 900000,
  pollIntervalMs = 200,
  turnId = null,
  conversationId = null,
  signal,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => performance.now(),
} = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 ||
      !Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw coded("INVALID_ARGUMENT", "Invalid turn lock timing");
  }
  const providerKey = String(provider).toLowerCase();
  const convId = typeof conversationId === "string" && conversationId.trim()
    ? conversationId : null;
  const lockId = randomUUID();
  const identity = convId === null
    ? [providerKey, "anonymous", lockId]
    : [providerKey, "named", convId];
  const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  const dir = path.join(getBrokerPaths(home).home, "cdp-turn-locks-v2");
  const prefix = `${key}-`;
  const ownName = `${prefix}${process.pid}-${lockId}.lock`;
  const lockPath = path.join(dir, ownName);
  const readyPath = `${lockPath}.ready`;
  const deadline = now() + timeoutMs;
  let created = false;
  let acquired = false;

  function check() {
    if (signal?.aborted) throw coded("CANCELLED", "Operation cancelled while acquiring turn lock");
    if (now() >= deadline) {
      throw coded("CONCURRENT_TURN_BUSY", `Conversation ${convId || "new"} on provider ${providerKey} is busy executing another turn`);
    }
  }

  async function contenders({ reapOtherKeys = false } = {}) {
    const names = await retryFs(() => fs.readdir(dir), sleep);
    const claims = [];
    const seen = new Set();
    for (const name of names) {
      // The own claim is visible as `.ready` while choosing and as `.lock`
      // once published; never treat either form as a competitor.
      if (name === ownName || name === `${ownName}.ready`) continue;
      // A claim is either a published `.lock` or a choosing `.lock.ready`.
      // Canonicalize to the `.lock` name so the (ticket, name) tie-break
      // compares the same name every contender sees; a claim is never
      // listed twice if both forms exist (crash leftover).
      const match = /^([0-9a-f]{64})-(\d+)-[0-9a-f-]{36}\.lock(\.ready)?$/i.exec(name);
      if (!match) continue;
      const canonical = match[3] ? name.slice(0, -".ready".length) : name;
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      const pid = Number(match[2]);
      if (canonical.startsWith(prefix)) claims.push({ name: canonical, pid });
      else if (reapOtherKeys && !pidAlive(pid)) {
        // Also reap dead anonymous/retired keys that may never recur.
        const file = path.join(dir, canonical);
        await removeClaimFiles(file, sleep);
      }
    }
    return claims;
  }

  try {
    check();
    await retryFs(() => fs.mkdir(dir, { recursive: true }), sleep);
    // Publish choosing before taking a ticket: the `.ready` file itself is
    // the choosing marker. Ties are broken by the immutable contender name,
    // not clock time or filesystem timestamps. No `.lock` file exists until
    // the record is complete, so the publication rename below never
    // overwrites a target another contender has open for reading.
    const handle = await retryFs(() => fs.open(readyPath, "wx", 0o600), sleep);
    created = true;
    await handle.close();

    let highest = 0;
    for (const { name, pid } of await contenders({ reapOtherKeys: true })) {
      check();
      const claim = await readClaim(dir, name, pid, sleep);
      if (claim && !claim.choosing) highest = Math.max(highest, claim.ticket);
    }
    if (highest >= Number.MAX_SAFE_INTEGER) {
      throw coded("TURN_LOCK_CORRUPT", "Turn lock ticket exhausted");
    }
    const ticket = highest + 1;
    // Fill in the choosing marker in place: no contender ever parses the
    // `.ready` file, so this cannot tear a read. The rename then publishes
    // the complete record atomically onto a pathname that does not exist.
    await retryFs(() => fs.writeFile(readyPath, JSON.stringify({
      pid: process.pid, lockId, turnId, conversationId: convId,
      provider: providerKey, ticket, acquiredAt: Date.now(),
    }) + "\n", { mode: 0o600 }), sleep);
    await retryFs(() => fs.rename(readyPath, lockPath), sleep);

    for (;;) {
      check();
      let blocked = false;
      for (const { name, pid } of await contenders()) {
        check();
        const claim = await readClaim(dir, name, pid, sleep);
        if (!claim) continue;
        if (claim.choosing || claim.ticket < ticket ||
            (claim.ticket === ticket && name < ownName)) {
          blocked = true;
          break;
        }
      }
      if (!blocked) break;
      await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - now())));
    }
    check();
    acquired = true;
    let released = false;
    return {
      lockId,
      lockPath,
      async release() {
        if (released) return;
        // The pathname is unique to this acquisition, even after release.
        await removeClaimFiles(lockPath, sleep);
        released = true;
      },
    };
  } finally {
    if (created && !acquired) {
      await removeClaimFiles(lockPath, sleep).catch(() => {});
    }
  }
}
