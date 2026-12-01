import { randomUUID } from "node:crypto";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { getHomeDir } from "../paths.js";
import { getBrowserPaths, getWfaVersion } from "./paths.js";
import { archiveLock, readLock, writeLockAtomic } from "./lock.js";
import { cdpProbe, launchChrome, readDevToolsActivePort } from "./launch.js";
import {
  debugPortFromCommandLine, findProfileOwner, getListeningPid, isPidAlive,
  matchCommandLineUserDataDir, normalizeFsPath, probeProfileLock, queryProcess,
  terminateProcessAndWait,
} from "./proc.js";

function newEvidence(lockResult, hasUncollectedWork) {
  return {
    lockStatus: lockResult?.status ?? "corrupt",
    phase: lockResult?.status === "ok" ? (lockResult.lock?.phase ?? null) : null,
    pidAlive: null,
    creationDiffMs: null,
    commandLineMatch: null,
    executablePathMatch: null,
    profileLock: null,
    profileOwnerPid: null,
    activePort: null,
    listeningPid: null,
    cdp: null,
    hasUncollectedWork: typeof hasUncollectedWork === "boolean" ? hasUncollectedWork : true,
    assumedUncollectedWork: typeof hasUncollectedWork !== "boolean",
    // Round 67 (D20): set only when the decision table adopts a browser
    // it discovered from the profile owner (stale/missing lock, or a
    // stale DevToolsActivePort file) instead of from the lock.
    discoveredPid: null,
    discoveredPort: null,
  };
}

function identity(processInfo, lock, profileDir) {
  const actual = Date.parse(processInfo?.creationDate);
  const recorded = Date.parse(lock?.chromeStartedAt);
  const creationDiffMs = Number.isFinite(actual) && Number.isFinite(recorded)
    ? Math.abs(actual - recorded) : null;
  const commandLineMatch = matchCommandLineUserDataDir(processInfo?.commandLine, profileDir);
  const executablePathMatch = normalizeFsPath(processInfo?.executablePath) != null &&
    normalizeFsPath(lock?.chromePath) != null
    ? normalizeFsPath(processInfo.executablePath) === normalizeFsPath(lock.chromePath) : null;
  return {
    creationDiffMs, commandLineMatch, executablePathMatch,
    valid: creationDiffMs !== null && creationDiffMs <= 2000 &&
      commandLineMatch === "match" && executablePathMatch === true,
  };
}

function result(action, reason, evidence, lock, killPid = null, owner = null) {
  return { action, reason, killPid, evidence, lock, owner };
}

// Probes are awaited in decision-table order. No time, file or random inputs are read here.
export async function decideBrowserRecovery(input = {}) {
  const lockResult = input.lock ?? { status: "corrupt", lock: null };
  const lock = lockResult.lock ?? null;
  const evidence = newEvidence(lockResult, input.hasUncollectedWork);
  const probes = input.probes ?? {};
  const call = async (name, ...args) => {
    try {
      if (typeof probes[name] !== "function") throw new TypeError(`Missing probe: ${name}`);
      return { value: await probes[name](...args) };
    } catch (error) {
      return { failure: result("RECOVERY_REQUIRED", `probe_${name}_failed`, {
        ...evidence, probeError: error?.message ?? String(error),
      }, lock) };
    }
  };
  const profile = async () => {
    const state = await call("probeProfileLock", input.profileDir);
    if (state.failure) return state;
    evidence.profileLock = state.value;
    const found = await call("findProfileOwner", input.profileDir);
    if (found.failure) return found;
    evidence.profileOwnerPid = found.value?.pid ?? null;
    evidence.profileOwnerAmbiguous = found.value?.ambiguous === true;
    return { owner: found.value };
  };
  const free = (owner) => !owner && (evidence.profileLock === "free" || evidence.profileLock === "unknown");
  const inspectCdp = async () => {
    const found = await call("readDevToolsActivePort", input.profileDir, { timeoutMs: 3000 });
    if (found.failure) return found;
    const active = found.value;
    evidence.activePort = active?.port ?? null;
    if (!active) {
      evidence.cdp = { ok: false, error: "ACTIVE_PORT_MISSING" };
      return { connected: false };
    }
    const checked = await call("cdpProbe", active.port, { timeoutMs: 1500, attempts: 3 });
    if (checked.failure) return checked;
    evidence.cdp = checked.value;
    return { connected: evidence.cdp?.ok === true };
  };

  // Round 67 (D20): discover a live browser from the profile owner when
  // the lock cannot vouch for it (missing/stale lock) or the
  // DevToolsActivePort file is stale. The owner is found by
  // findProfileOwner, which already filters on --user-data-dir, so the
  // command line is the managed profile's by construction; the debug
  // port comes from that same command line. Only an UNAMBIGUOUS owner
  // whose port answers cdpProbe with a valid Chrome response — with the
  // listener pid matching the owner — is adoptable. Anything else
  // returns { owner: null } and the caller keeps its original
  // RECOVERY_REQUIRED reason; a probe failure is returned as { failure }
  // like every other probe step. A known owner (already fetched by
  // profile()) can be passed in to avoid a second probe call.
  const discoverOwner = async (knownOwner = undefined) => {
    const found = knownOwner !== undefined
      ? { value: knownOwner }
      : await call("findProfileOwner", input.profileDir);
    if (found.failure) return found;
    const owner = found.value;
    if (!owner || owner.ambiguous === true) return { owner: null };
    const port = debugPortFromCommandLine(owner.commandLine);
    if (!port) return { owner: null };
    const checked = await call("cdpProbe", port, { timeoutMs: 1500, attempts: 3 });
    if (checked.failure) return checked;
    if (!checked.value?.ok) return { owner: null };
    const listening = await call("getListeningPid", port);
    if (listening.failure) return listening;
    if (listening.value != null && listening.value !== owner.pid) return { owner: null };
    let wsPath = null;
    try {
      wsPath = new URL(checked.value.webSocketDebuggerUrl).pathname;
    } catch {
      return { owner: null };
    }
    if (!wsPath) return { owner: null };
    evidence.discoveredPid = owner.pid;
    evidence.discoveredPort = port;
    evidence.profileOwnerPid = owner.pid;
    evidence.cdp = checked.value;
    evidence.activePort = port;
    return { owner: {
      pid: owner.pid, creationDate: owner.creationDate,
      executablePath: owner.executablePath, commandLine: owner.commandLine,
      port, wsPath,
    } };
  };

  if (lockResult.status === "corrupt" || !["ok", "missing"].includes(lockResult.status)) {
    return result("RECOVERY_REQUIRED", "lock_corrupt", evidence, lock);
  }
  if (lockResult.status === "missing") {
    const found = await profile();
    if (found.failure) return found.failure;
    if (free(found.owner)) return result("SAFE_START", "no_lock_profile_free", evidence, lock);
    // Round 67 (D20): a missing lock with a live profile owner is not
    // a human decision anymore — discover the owner and adopt it.
    const discovered = await discoverOwner(found.owner);
    if (discovered.failure) return discovered.failure;
    if (discovered.owner) return result("ADOPT", "discovered_profile_owner", evidence, lock, null, discovered.owner);
    return result("RECOVERY_REQUIRED", "no_lock_profile_held", evidence, lock);
  }
  if (!lock || !["launching", "ready"].includes(evidence.phase)) {
    return result("RECOVERY_REQUIRED", "lock_corrupt", evidence, lock);
  }
  if (evidence.phase === "launching") {
    const found = await profile();
    if (found.failure) return found.failure;
    const owner = found.owner;
    if (free(owner)) return result("SAFE_START", "launch_abandoned_profile_free", evidence, lock);
    if (owner) {
      const alive = await call("isPidAlive", owner.pid);
      if (alive.failure) return alive.failure;
      evidence.pidAlive = alive.value;
      evidence.commandLineMatch = matchCommandLineUserDataDir(owner.commandLine, input.profileDir);
      const created = Date.parse(owner.creationDate);
      const brokerStart = Date.parse(lock.brokerStartedAt);
      evidence.creationDiffMs = Number.isFinite(created) && Number.isFinite(brokerStart)
        ? created - brokerStart : null;
      if (evidence.pidAlive && evidence.commandLineMatch === "match" &&
          evidence.creationDiffMs !== null && evidence.creationDiffMs >= -2000) {
        const cdp = await inspectCdp();
        if (cdp.failure) return cdp.failure;
        if (cdp.connected) {
          const listening = await call("getListeningPid", evidence.activePort);
          if (listening.failure) return listening.failure;
          evidence.listeningPid = listening.value;
          if (evidence.listeningPid != null && evidence.listeningPid !== owner.pid) {
            return result("RECOVERY_REQUIRED", "port_owner_mismatch", evidence, lock);
          }
          return result("ADOPT", "launch_phase_verified", evidence, lock);
        }
      }
    }
    return result("RECOVERY_REQUIRED", "launch_phase_unverified", evidence, lock);
  }

  const alive = await call("isPidAlive", lock.chromePid);
  if (alive.failure) return alive.failure;
  evidence.pidAlive = alive.value;
  if (!evidence.pidAlive) {
    const found = await profile();
    if (found.failure) return found.failure;
    if (free(found.owner)) return result("SAFE_START", "lock_pid_dead_profile_free", evidence, lock);
    // Round 67 (D20): the lock's pid is dead but another Chrome holds
    // the profile — discover it instead of demanding a human decision.
    const discovered = await discoverOwner(found.owner);
    if (discovered.failure) return discovered.failure;
    if (discovered.owner) return result("ADOPT", "discovered_profile_owner", evidence, lock, null, discovered.owner);
    return result("RECOVERY_REQUIRED", "lock_pid_dead_profile_held", evidence, lock);
  }
  const queried = await call("queryProcess", lock.chromePid);
  if (queried.failure) return queried.failure;
  const processInfo = queried.value;
  if (!processInfo) return result("RECOVERY_REQUIRED", "process_query_failed", evidence, lock);
  const checked = identity(processInfo, lock, input.profileDir);
  evidence.creationDiffMs = checked.creationDiffMs;
  evidence.commandLineMatch = checked.commandLineMatch;
  evidence.executablePathMatch = checked.executablePathMatch;
  if (!checked.valid) {
    const found = await profile();
    if (found.failure) return found.failure;
    if (free(found.owner)) return result("SAFE_START", "identity_mismatch_profile_free", evidence, lock);
    // Round 67 (D20): the lock's identity no longer matches, but a live
    // Chrome holds the profile — discover it instead of failing closed.
    const discovered = await discoverOwner(found.owner);
    if (discovered.failure) return discovered.failure;
    if (discovered.owner) return result("ADOPT", "discovered_profile_owner", evidence, lock, null, discovered.owner);
    return result("RECOVERY_REQUIRED", "identity_mismatch_profile_held", evidence, lock);
  }
  const cdp = await inspectCdp();
  if (cdp.failure) return cdp.failure;
  if (!cdp.connected) {
    // Round 67 (D20): the DevToolsActivePort file may be stale (the D19
    // supplementary verification had to archive one by hand) while the
    // browser itself is alive on another port — try the profile owner's
    // command-line port before concluding the browser is gone.
    const discovered = await discoverOwner();
    if (discovered.failure) return discovered.failure;
    if (discovered.owner) return result("ADOPT", "discovered_profile_owner", evidence, lock, null, discovered.owner);
    return evidence.hasUncollectedWork
      ? result("RECOVERY_REQUIRED", "cdp_unreachable_has_work", evidence, lock)
      : result("SAFE_START", "cdp_unreachable_no_work", evidence, lock, lock.chromePid);
  }
  const listening = await call("getListeningPid", evidence.activePort);
  if (listening.failure) return listening.failure;
  evidence.listeningPid = listening.value;
  if (evidence.listeningPid != null && evidence.listeningPid !== lock.chromePid) {
    return result("RECOVERY_REQUIRED", "port_owner_mismatch", evidence, lock);
  }
  return result("ADOPT", "verified", evidence, lock);
}

function invalidArgument(message) {
  const error = new TypeError(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

export async function recoverBrowser(options = {}) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw invalidArgument("Browser recovery options must be an object");
  }
  const {
    home = getHomeDir(), hasUncollectedWork, mode = "headless", chromePath, probes = {},
    // R38/item 1: a read-only probe (the bound-tab check in cdp-read.js)
    // must never start — or kill — a browser to answer its question. When
    // false, recovery only ADOPTs a browser that is already running; any
    // other decision returns with chrome: null instead of launching one.
    allowLaunch = true,
  } = options;
  if (typeof home !== "string" || !home || !["headless", "headful", "background", "visible"].includes(mode) ||
      (chromePath != null && typeof chromePath !== "string") ||
      (allowLaunch != null && typeof allowLaunch !== "boolean") ||
      !probes || typeof probes !== "object" || Array.isArray(probes)) {
    throw invalidArgument("Invalid browser recovery arguments");
  }
  const paths = getBrowserPaths(home);
  const tools = {
    readLock, writeLockAtomic, archiveLock, isPidAlive, queryProcess, findProfileOwner,
    probeProfileLock, getListeningPid, readDevToolsActivePort, cdpProbe, launchChrome,
    terminateProcessAndWait,
    ...probes,
  };
  let current = { status: "corrupt", lock: null };
  let evidence = newEvidence(current, hasUncollectedWork);
  const required = (reason, extra = {}) => ({ action: "RECOVERY_REQUIRED", reason,
    evidence: { ...evidence, ...extra }, paths, chrome: null });
  try {
    current = await tools.readLock(paths.lock);
    evidence = newEvidence(current, hasUncollectedWork);
    const decision = await decideBrowserRecovery({
      lock: current, profileDir: paths.profileDir, hasUncollectedWork,
      probes: tools,
    });
    evidence = decision.evidence;
    if (decision.action === "RECOVERY_REQUIRED") return required(decision.reason);

    // R38/item 1: a no-launch caller only ever adopts a running browser.
    // Any other decision means there is no browser to adopt — report that
    // instead of killing a stale Chrome or launching a new one, neither of
    // which a read-only probe may do. The caller checks chrome?.port, so a
    // null chrome is the whole signal.
    if (allowLaunch === false && decision.action !== "ADOPT") {
      return { action: decision.action, reason: "browser_not_running",
        evidence, paths, chrome: null };
    }

    const broker = {
      brokerPid: process.pid, brokerInstanceId: randomUUID(), brokerStartedAt: new Date().toISOString(),
    };
    if (decision.action === "ADOPT") {
      // Round 67 (D20): a discovery ADOPT carries the verified owner
      // (decision.owner) instead of relying on the lock or the
      // DevToolsActivePort file — the lock may be missing and the file
      // stale. Re-verify the owner before writing the lock: same pid,
      // same creation date, still alive, command line still matching
      // the managed profile. The fresh cdpProbe also supplies the ws
      // path (the file may not have it).
      if (decision.owner) {
        const claimed = decision.owner;
        const fresh = await tools.queryProcess(claimed.pid);
        const alive = fresh != null && await tools.isPidAlive(claimed.pid);
        const sameCreation = fresh != null &&
          Math.abs(Date.parse(fresh.creationDate) - Date.parse(claimed.creationDate)) <= 2000;
        const cmdMatch = fresh != null &&
          matchCommandLineUserDataDir(fresh.commandLine, paths.profileDir) === "match";
        if (!alive || !sameCreation || !cmdMatch || !fresh.executablePath) {
          return required("adopt_owner_lost");
        }
        const probe = await tools.cdpProbe(claimed.port, { timeoutMs: 1500, attempts: 3 });
        if (!probe?.ok) return required("adopt_missing_active_port");
        let wsPath;
        try {
          wsPath = new URL(probe.webSocketDebuggerUrl).pathname;
        } catch {
          return required("adopt_missing_active_port");
        }
        const repaired = {
          schema: 1, phase: "ready", ...broker, chromeLaunchId: randomUUID(),
          chromePid: claimed.pid, chromeStartedAt: claimed.creationDate,
          chromePath: fresh.executablePath, userDataDir: path.resolve(paths.profileDir),
          requestedDebugPort: claimed.port, actualDebugPort: claimed.port,
          wfaVersion: getWfaVersion(),
        };
        await tools.writeLockAtomic(paths.lock, repaired);
        return { action: "ADOPT", reason: decision.reason, evidence, paths,
          chrome: { pid: claimed.pid, port: claimed.port, wsPath, userDataDir: paths.profileDir } };
      }
      const active = await tools.readDevToolsActivePort(paths.profileDir, { timeoutMs: 3000 });
      if (!active) return required("adopt_missing_active_port");
      let owner = null;
      if (evidence.phase === "launching") {
        owner = await tools.findProfileOwner(paths.profileDir);
        if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 ||
            !owner.creationDate || !owner.executablePath ||
            owner.pid !== evidence.profileOwnerPid ||
            matchCommandLineUserDataDir(owner.commandLine, paths.profileDir) !== "match" ||
            !(await tools.isPidAlive(owner.pid))) return required("adopt_owner_lost");
      }
      const updated = {
        ...current.lock, ...broker, phase: "ready",
        chromePid: owner?.pid ?? current.lock.chromePid,
        chromeStartedAt: owner?.creationDate ?? current.lock.chromeStartedAt,
        chromePath: owner?.executablePath ?? current.lock.chromePath,
        // Round 65: same hygiene as the SAFE_START ready write — a
        // lock whose requestedDebugPort was left at 0 (launching-phase
        // write, or an older wfa) must not keep misleading readers
        // after the browser is adopted; fall back to the actual port.
        requestedDebugPort: current.lock.requestedDebugPort || active.port,
        actualDebugPort: active.port,
      };
      if (!Number.isSafeInteger(updated.chromePid) || updated.chromePid <= 0 ||
          !updated.chromeStartedAt || !updated.chromePath) return required("adopt_owner_lost");
      await tools.writeLockAtomic(paths.lock, updated);
      return { action: "ADOPT", reason: decision.reason, evidence, paths,
        chrome: { pid: updated.chromePid, port: active.port, wsPath: active.wsPath, userDataDir: paths.profileDir } };
    }

    if (decision.killPid != null) {
      const second = await tools.queryProcess(decision.killPid);
      const verified = second && identity(second, current.lock, paths.profileDir).valid;
      if (!verified) return required("kill_reverify_failed");
      try {
        await tools.terminateProcessAndWait(decision.killPid, {
          expectedCreationDate: current.lock.chromeStartedAt, profileDir: paths.profileDir,
        });
      } catch (error) {
        return required(error?.message === "KILL_REVERIFY_FAILED" || error?.code === "KILL_REVERIFY_FAILED"
          ? "kill_reverify_failed" : "kill_failed", { killError: error?.message ?? String(error) });
      }

      // Profile lockfile release has its own 3-second window after the process exits.
      const deadline = performance.now() + 3000;
      while (true) {
        let status;
        try {
          if (typeof tools.probeProfileLock !== "function") throw new TypeError("Missing probe: probeProfileLock");
          status = await tools.probeProfileLock(paths.profileDir);
        } catch (error) {
          return required("probe_probeProfileLock_failed", { probeError: error?.message ?? String(error) });
        }
        evidence.profileLock = status;
        if (status === "free") break;
        if (status !== "held") return required("profile_lock_unknown");
        const remaining = deadline - performance.now();
        if (remaining <= 0) return required("profile_lock_timeout");
        await sleep(Math.min(100, remaining));
      }
    }
    if (current.status === "ok") await tools.archiveLock(paths.lock);
    const launching = {
      schema: 1, phase: "launching", ...broker, chromeLaunchId: randomUUID(),
      chromePid: null, chromeStartedAt: null, chromePath: chromePath ?? process.env.WFA_CHROME_PATH ?? null,
      // Round 65: requestedDebugPort is 0 here ONLY because the port is
      // picked inside launchChrome, after this lock is written — it
      // means "not yet picked", not "port 0". The ready write below
      // replaces it with the port launchChrome actually picked.
      userDataDir: path.resolve(paths.profileDir), requestedDebugPort: 0,
      actualDebugPort: null, wfaVersion: getWfaVersion(),
    };
    await tools.writeLockAtomic(paths.lock, launching);
    const started = await tools.launchChrome({ profileDir: paths.profileDir, mode, chromePath, timeoutMs: 20000 });
    const ready = {
      ...launching, phase: "ready", chromePid: started.pid,
      chromeStartedAt: started.creationDate, chromePath: started.executablePath,
      // Round 65 (evidence hygiene): the old code spread ...launching
      // and never overwrote requestedDebugPort, so the persisted lock
      // always showed 0 while actualDebugPort held the real port —
      // round 64 live: anyone checking "port is not 0" was misled.
      // launchChrome returns the picked port as debugPort (= the
      // requested port); fall back to actualDebugPort for callers that
      // only report the latter.
      requestedDebugPort: started.debugPort ?? started.actualDebugPort,
      actualDebugPort: started.actualDebugPort,
    };
    await tools.writeLockAtomic(paths.lock, ready);
    return { action: "SAFE_START", reason: decision.reason, evidence, paths,
      chrome: { pid: started.pid, port: started.actualDebugPort, wsPath: started.wsPath,
        userDataDir: started.userDataDir } };
  } catch (error) {
    return required(error?.code ?? "browser_recovery_failed", {
      error: error?.message ?? String(error),
      ...(error?.probeError ? { probeError: error.probeError } : {}),
    });
  }
}
