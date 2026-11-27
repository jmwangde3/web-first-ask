import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { getBrokerPaths } from "./lifecycle.js";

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

// Windows delete-pending (REPORT-98994776 §2): after the holder's
// `fs.rm`, a `.lock` (or `.lock.ready`) still listed in the directory
// opens with EPERM instead of ENOENT until the last open handle closes.
// That window is transient — the owner has already released — so a read
// that hits it is retried a bounded number of times until it settles
// (record present, or ENOENT for a gone file). Only EPERM is retried,
// and only a fixed number of attempts: a genuine permission error still
// surfaces as EPERM after the retries are exhausted, so exclusivity is
// never decided by swallowing an error. The bound is attempt-counted,
// not time-based, so it terminates even with a fake `sleep`.
const DELETE_PENDING_MAX_ATTEMPTS = 10;
const DELETE_PENDING_RETRY_DELAY_MS = 20;

async function retryDeletePending(sleep, attempt) {
  if (attempt < DELETE_PENDING_MAX_ATTEMPTS) {
    await sleep(DELETE_PENDING_RETRY_DELAY_MS);
    return true;
  }
  return false;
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
    await fs.rm(file, { force: true });
    await fs.rm(readyFile, { force: true });
    return null;
  }
  // Probe the choosing marker FIRST: a claim moves `.ready` -> `.lock`
  // exactly once, so observing `.ready` absent means the published record
  // (if any) is already in `.lock`. Probing in the other order could miss
  // a claim whose rename lands between the two probes. A `.ready` file is
  // choosing regardless of its content — the ticket inside it is not
  // published yet, and contenders must wait for the owner to finish
  // choosing before comparing tickets.
  let choosing;
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.access(readyFile);
      choosing = true;
      break;
    } catch (error) {
      if (error?.code === "ENOENT") { choosing = false; break; }
      // A `.ready` in delete-pending (owner published via rename or was
      // reaped via `rm`) probes as EPERM; retry until it settles, then
      // let a persistent EPERM surface as a real permission error.
      if (error?.code === "EPERM" && await retryDeletePending(sleep, attempt)) continue;
      throw error;
    }
  }
  if (choosing) return { choosing: true };
  let raw;
  for (let attempt = 1; ; attempt++) {
    try {
      raw = await fs.readFile(file, "utf8");
      break;
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      // Same delete-pending window as the `.ready` probe: the holder
      // already released, the open just landed before the file vanished.
      if (error?.code === "EPERM" && await retryDeletePending(sleep, attempt)) continue;
      throw error;
    }
  }
  if (!raw.trim()) return { choosing: true };
  const record = JSON.parse(raw);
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
    const names = await fs.readdir(dir);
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
        await fs.rm(file, { force: true });
        await fs.rm(`${file}.ready`, { force: true });
      }
    }
    return claims;
  }

  try {
    check();
    await fs.mkdir(dir, { recursive: true });
    // Publish choosing before taking a ticket: the `.ready` file itself is
    // the choosing marker. Ties are broken by the immutable contender name,
    // not clock time or filesystem timestamps. No `.lock` file exists until
    // the record is complete, so the publication rename below never
    // overwrites a target another contender has open for reading.
    const handle = await fs.open(readyPath, "wx", 0o600);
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
    await fs.writeFile(readyPath, JSON.stringify({
      pid: process.pid, lockId, turnId, conversationId: convId,
      provider: providerKey, ticket, acquiredAt: Date.now(),
    }) + "\n", { mode: 0o600 });
    await fs.rename(readyPath, lockPath);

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
        await fs.rm(lockPath, { force: true });
        released = true;
      },
    };
  } finally {
    if (created && !acquired) {
      await fs.rm(readyPath, { force: true }).finally(() => fs.rm(lockPath, { force: true }));
    }
  }
}
