import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { debugPortFromCommandLine } from "../src/browser/proc.js";
import { decideBrowserRecovery, recoverBrowser } from "../src/browser/recovery.js";
import { getWfaVersion } from "../src/browser/paths.js";

// Round 67 (D20): browser lifecycle + adoptability. (1) `wfa cdp login`
// never closes the browser (see tests/cdp-cli.test.js rewrites). (2) A
// Chrome the user opened manually — or one whose lock/file went stale —
// is discovered from the profile owner and adopted instead of demanding
// a human decision.

const profileDir = "/tmp/wfa-fake/chrome-profile";
const started = "2026-11-23T00:00:00.000Z";
const owner = {
  pid: 4001, creationDate: started, executablePath: "/opt/chrome/chrome",
  commandLine: `chrome --user-data-dir="${profileDir}" --remote-debugging-port=9223`,
};
const ready = {
  schema: 1, phase: "ready", brokerPid: 3000, brokerInstanceId: "old-broker",
  brokerStartedAt: started, chromeLaunchId: "old-launch", chromePid: 4001,
  chromeStartedAt: started, chromePath: owner.executablePath,
  userDataDir: profileDir, requestedDebugPort: 9223, actualDebugPort: 9223,
  wfaVersion: "0.3.0",
};
const probeOk = { ok: true, browser: "Chrome/158", webSocketDebuggerUrl: "ws://127.0.0.1:9223/devtools/browser/abc" };

test("debugPortFromCommandLine: =form, space form, and rejections", () => {
  assert.equal(debugPortFromCommandLine(`chrome --remote-debugging-port=9223`), 9223);
  assert.equal(debugPortFromCommandLine(`chrome --remote-debugging-port 9223`), 9223);
  assert.equal(debugPortFromCommandLine(`chrome --user-data-dir="C:\\My Dir\\profile" --remote-debugging-port=45304`), 45304);
  assert.equal(debugPortFromCommandLine(`chrome --remote-debugging-port=0`), null);
  assert.equal(debugPortFromCommandLine(`chrome --user-data-dir="${profileDir}"`), null);
  assert.equal(debugPortFromCommandLine(`chrome --remote-debugging-port=abc`), null);
  assert.equal(debugPortFromCommandLine(`chrome --remote-debugging-port=99999`), null);
  assert.equal(debugPortFromCommandLine(`chrome --remote-debugging-port=`), null);
  assert.equal(debugPortFromCommandLine(`chrome --user-data-dir="unbalanced --remote-debugging-port=9223`), null);
  assert.equal(debugPortFromCommandLine(null), null);
  assert.equal(debugPortFromCommandLine(9223), null);
  assert.equal(debugPortFromCommandLine(""), null);
});

function makeProbes(overrides = {}) {
  return {
    isPidAlive: () => true,
    queryProcess: () => owner,
    findProfileOwner: () => owner,
    probeProfileLock: () => "held",
    readDevToolsActivePort: () => ({ port: 9223, wsPath: "/devtools/browser/abc" }),
    cdpProbe: () => probeOk,
    getListeningPid: () => 4001,
    ...overrides,
  };
}

const discoveryCases = [
  ["missing lock + held + discoverable owner adopts",
    { status: "missing", lock: null }, {}, true, "ADOPT", "discovered_profile_owner"],
  ["missing lock + held + ambiguous owner stays recovery-required",
    { status: "missing", lock: null }, { findProfileOwner: () => ({ ...owner, ambiguous: true }) }, true,
    "RECOVERY_REQUIRED", "no_lock_profile_held"],
  ["missing lock + held + owner on port 0 stays recovery-required",
    { status: "missing", lock: null },
    { findProfileOwner: () => ({ ...owner, commandLine: `chrome --user-data-dir="${profileDir}" --remote-debugging-port=0` }) },
    true, "RECOVERY_REQUIRED", "no_lock_profile_held"],
  ["missing lock + held + owner without a debug port stays recovery-required",
    { status: "missing", lock: null },
    { findProfileOwner: () => ({ ...owner, commandLine: `chrome --user-data-dir="${profileDir}"` }) },
    true, "RECOVERY_REQUIRED", "no_lock_profile_held"],
  ["missing lock + held + owner port does not answer stays recovery-required",
    { status: "missing", lock: null }, { cdpProbe: () => ({ ok: false, error: "CDP_UNREACHABLE" }) }, true,
    "RECOVERY_REQUIRED", "no_lock_profile_held"],
  ["missing lock + held + listener pid differs stays recovery-required",
    { status: "missing", lock: null }, { getListeningPid: () => 9999 }, true,
    "RECOVERY_REQUIRED", "no_lock_profile_held"],
  ["ready pid dead + held + discoverable owner adopts",
    { status: "ok", lock: ready }, { isPidAlive: () => false }, true, "ADOPT", "discovered_profile_owner"],
  ["ready identity mismatch + held + discoverable owner adopts",
    { status: "ok", lock: ready },
    { queryProcess: () => ({ ...owner, creationDate: "2026-11-22T23:59:45.000Z" }) }, true,
    "ADOPT", "discovered_profile_owner"],
  ["ready identity valid + stale file port + owner port answers adopts",
    { status: "ok", lock: ready }, { readDevToolsActivePort: () => null }, true,
    "ADOPT", "discovered_profile_owner"],
  ["ready identity valid + stale file port + no owner stays recovery-required",
    { status: "ok", lock: ready },
    { readDevToolsActivePort: () => null, findProfileOwner: () => null }, true,
    "RECOVERY_REQUIRED", "cdp_unreachable_has_work"],
];

for (const [name, lock, overrides, work, action, reason] of discoveryCases) {
  test(name, async () => {
    const decision = await decideBrowserRecovery({ lock, profileDir, hasUncollectedWork: work,
      probes: makeProbes(overrides) });
    assert.equal(decision.action, action);
    assert.equal(decision.reason, reason);
    if (action === "ADOPT") {
      assert.equal(decision.owner?.pid, 4001);
      assert.equal(decision.owner?.port, 9223);
      assert.equal(decision.owner?.wsPath, "/devtools/browser/abc");
      assert.equal(decision.evidence.discoveredPid, 4001);
      assert.equal(decision.evidence.discoveredPort, 9223);
    } else {
      assert.equal(decision.owner, null);
    }
  });
}

function injectedRecovery(lock, extra = {}) {
  const writes = [];
  const calls = { launches: 0, kills: 0, archives: 0 };
  const probes = {
    ...makeProbes(), readLock: async () => lock,
    writeLockAtomic: async (_, value) => { writes.push(structuredClone(value)); },
    archiveLock: async () => { calls.archives += 1; return "archive"; },
    launchChrome: async () => { calls.launches += 1; throw new Error("must not launch"); },
    terminateProcessAndWait: async () => { calls.kills += 1; },
    ...extra,
  };
  return { probes, calls, writes };
}

test("recoverBrowser: missing lock + held profile + discoverable owner adopts and repairs the lock", async () => {
  const ctx = injectedRecovery({ status: "missing", lock: null });
  const output = await recoverBrowser({ home: "/tmp/wfa-fake", probes: ctx.probes });
  assert.equal(output.action, "ADOPT");
  assert.equal(output.reason, "discovered_profile_owner");
  assert.equal(output.chrome?.pid, 4001);
  assert.equal(output.chrome?.port, 9223);
  assert.equal(output.chrome?.wsPath, "/devtools/browser/abc");
  assert.equal(ctx.calls.launches, 0);
  assert.equal(ctx.calls.kills, 0);
  assert.equal(ctx.calls.archives, 0);
  assert.equal(ctx.writes.length, 1);
  assert.equal(ctx.writes[0].phase, "ready");
  assert.equal(ctx.writes[0].chromePid, 4001);
  assert.equal(ctx.writes[0].chromeStartedAt, started);
  assert.equal(ctx.writes[0].chromePath, owner.executablePath);
  assert.equal(ctx.writes[0].requestedDebugPort, 9223);
  assert.equal(ctx.writes[0].actualDebugPort, 9223);
  // Round 69: the repaired lock stores the RESOLVED profile dir
  // (recovery.js writes path.resolve(paths.profileDir)). On POSIX the
  // resolved form equals the literal; on Windows it gains the drive
  // letter (round 68: 'H:\tmp\wfa-fake\chrome-profile'), so assert
  // against path.resolve(profileDir), not the raw fixture literal.
  assert.equal(ctx.writes[0].userDataDir, path.resolve(profileDir));
  assert.equal(ctx.writes[0].wfaVersion, getWfaVersion());
});

test("recoverBrowser: discovery ADOPT re-verifies the owner and fails closed when it changed", async () => {
  const ctx = injectedRecovery({ status: "missing", lock: null }, {
    // The decision table sees the owner; by the time the ADOPT branch
    // re-queries it, the process has been replaced (different start).
    queryProcess: () => ({ ...owner, creationDate: "2026-11-23T00:05:00.000Z" }),
  });
  const output = await recoverBrowser({ home: "/tmp/wfa-fake", probes: ctx.probes });
  assert.equal(output.action, "RECOVERY_REQUIRED");
  assert.equal(output.reason, "adopt_owner_lost");
  assert.equal(output.chrome, null);
  assert.equal(ctx.writes.length, 0);
  assert.equal(ctx.calls.launches, 0);
});

test("recoverBrowser: discovery ADOPT fails closed when the owner port stops answering", async () => {
  let probes = 0;
  const ctx = injectedRecovery({ status: "missing", lock: null }, {
    cdpProbe: () => {
      probes += 1;
      // First call (decision table) answers; the ADOPT branch re-probe does not.
      return probes === 1 ? probeOk : { ok: false, error: "CDP_UNREACHABLE" };
    },
  });
  const output = await recoverBrowser({ home: "/tmp/wfa-fake", probes: ctx.probes });
  assert.equal(output.action, "RECOVERY_REQUIRED");
  assert.equal(output.reason, "adopt_missing_active_port");
  assert.equal(ctx.writes.length, 0);
});
