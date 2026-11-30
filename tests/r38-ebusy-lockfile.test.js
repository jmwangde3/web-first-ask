import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, open, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { recoverBrowser } from "../src/browser/recovery.js";
import { readConversation } from "../src/engines/cdp-read.js";
import { recordTurn } from "../src/broker/turn-store.js";

// R38/item 1: the broker-no-wait restart test failed on Windows with
// `EBUSY: resource busy or locked, unlink chrome-profile/lockfile` because
// the bound-tab probe in readConversation called the real recoverBrowser,
// which SAFE_STARTed a real Chrome (detached, never terminated) just to
// check whether the bound tab was gone. Chrome held the temp profile's
// lockfile open, so the test's `rm(home, { recursive: true })` failed.
// Linux allows unlinking an open file, so the leak never surfaced there.
// These tests therefore assert the holder is never started — not merely
// that rm succeeds — so they are meaningful on Linux too.

// Fake Windows Chrome: creates the profile dir and holds its lockfile open
// exactly the way a real Chrome would, then reports a live CDP port.
function makeFakeChromeLaunch(profileDir, state) {
  return async () => {
    state.launchCalls += 1;
    await mkdir(profileDir, { recursive: true });
    state.lockHandle = await open(path.join(profileDir, "lockfile"), "w");
    return {
      pid: 4242,
      creationDate: new Date().toISOString(),
      executablePath: "/fake/chrome",
      actualDebugPort: 39999,
      wsPath: "/devtools/browser/fake",
      userDataDir: profileDir,
    };
  };
}

async function pathExists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

test("recoverBrowser with allowLaunch:false never starts Chrome when none is running", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r38-nolaunch-"));
  const profileDir = path.join(home, "chrome-profile");
  const state = { launchCalls: 0, lockHandle: null };
  try {
    const result = await recoverBrowser({
      home,
      allowLaunch: false,
      probes: {
        probeProfileLock: () => "free",
        findProfileOwner: () => null,
        launchChrome: makeFakeChromeLaunch(profileDir, state),
      },
    });
    // SAFE_START is the decision (no lock, profile free) — but no browser
    // may be started to satisfy it, so chrome stays null.
    assert.equal(result.action, "SAFE_START");
    assert.equal(result.reason, "browser_not_running");
    assert.equal(result.chrome, null);
    assert.equal(state.launchCalls, 0);
    // Nothing was written: no launching lock, no profile dir, no lockfile.
    assert.equal(await pathExists(path.join(home, "browser.lock")), false);
    assert.equal(await pathExists(profileDir), false);
  } finally {
    if (state.lockHandle) await state.lockHandle.close().catch(() => {});
    await rm(home, { recursive: true, force: true });
  }
});

test("recoverBrowser without allowLaunch still starts Chrome (default unchanged)", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r38-launch-default-"));
  const profileDir = path.join(home, "chrome-profile");
  const state = { launchCalls: 0, lockHandle: null };
  try {
    const result = await recoverBrowser({
      home,
      probes: {
        probeProfileLock: () => "free",
        findProfileOwner: () => null,
        launchChrome: makeFakeChromeLaunch(profileDir, state),
      },
    });
    assert.equal(result.action, "SAFE_START");
    assert.equal(result.chrome.pid, 4242);
    assert.equal(state.launchCalls, 1);
    assert.equal(await pathExists(path.join(profileDir, "lockfile")), true);
  } finally {
    if (state.lockHandle) await state.lockHandle.close().catch(() => {});
    await rm(home, { recursive: true, force: true });
  }
});

test("recoverBrowser with allowLaunch:false still adopts a running browser", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r38-nolaunch-adopt-"));
  const profileDir = path.join(home, "chrome-profile");
  const state = { launchCalls: 0, lockHandle: null };
  const started = "2026-11-23T00:00:00.000Z";
  const processInfo = {
    pid: 4001,
    creationDate: started,
    executablePath: "/fake/chrome",
    commandLine: `chrome --user-data-dir="${profileDir}" --remote-debugging-port=0`,
  };
  const readyLock = {
    schema: 1, phase: "ready", brokerPid: 3000, brokerInstanceId: "old-broker",
    brokerStartedAt: started, chromeLaunchId: "old-launch", chromePid: 4001,
    chromeStartedAt: started, chromePath: processInfo.executablePath,
    userDataDir: profileDir, requestedDebugPort: 0, actualDebugPort: 39123,
    wfaVersion: "0.3.0",
  };
  try {
    const result = await recoverBrowser({
      home,
      allowLaunch: false,
      probes: {
        readLock: async () => ({ status: "ok", lock: readyLock }),
        isPidAlive: () => true,
        queryProcess: () => processInfo,
        findProfileOwner: () => null,
        probeProfileLock: () => "held",
        readDevToolsActivePort: () => ({ port: 39123, wsPath: "/devtools/browser/abc" }),
        cdpProbe: () => ({ ok: true, browser: "Chrome/158", webSocketDebuggerUrl: "ws://127.0.0.1:39123/devtools/browser/abc" }),
        getListeningPid: () => 4001,
        launchChrome: makeFakeChromeLaunch(profileDir, state),
      },
    });
    assert.equal(result.action, "ADOPT");
    assert.equal(result.chrome.pid, 4001);
    assert.equal(result.chrome.port, 39123);
    assert.equal(state.launchCalls, 0);
  } finally {
    if (state.lockHandle) await state.lockHandle.close().catch(() => {});
    await rm(home, { recursive: true, force: true });
  }
});

test("read --task-id with broker down and a bound tab does not launch Chrome", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r38-read-probe-"));
  const profileDir = path.join(home, "chrome-profile");
  const state = { launchCalls: 0, lockHandle: null };
  const turnId = "11111111-1111-4111-8111-111111111111";
  try {
    await recordTurn(home, {
      id: turnId,
      provider: "chatgpt",
      state: "failed",
      mode: "background",
      conversationUrl: "https://chatgpt.com/c/persisted-turn",
      targetId: "persisted-target",
      reason: "test_terminal_state",
      sendCommittedAt: 123456789,
    });

    // No broker is running for this home, so the read must report
    // BROKER_UNREACHABLE — and the bound-tab probe must reach that answer
    // without starting a browser to check the tab.
    await assert.rejects(
      () => readConversation({
        home,
        taskId: turnId,
        deps: {
          probes: {
            probeProfileLock: () => "free",
            findProfileOwner: () => null,
            launchChrome: makeFakeChromeLaunch(profileDir, state),
          },
        },
      }),
      (error) => {
        assert.equal(error.code, "BROKER_UNREACHABLE");
        return true;
      }
    );

    assert.equal(state.launchCalls, 0);
    assert.equal(await pathExists(profileDir), false);
    assert.equal(await pathExists(path.join(home, "browser.lock")), false);
    // The temp home is cleanable — the exact step that failed with EBUSY
    // on Windows while a stray Chrome held chrome-profile/lockfile.
    await rm(home, { recursive: true, force: true });
  } finally {
    if (state.lockHandle) await state.lockHandle.close().catch(() => {});
    await rm(home, { recursive: true, force: true });
  }
});
