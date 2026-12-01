import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { decideBrowserRecovery, recoverBrowser } from "../src/browser/recovery.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";

function createMockStream() {
  let buf = "";
  return { write(s) { buf += String(s); }, get output() { return buf; } };
}

test("P40-1: recoverBrowser adopts a live profile-owned CDP Chrome when lock is missing or stale and writes fresh lock + DevToolsActivePort", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p40-adopt-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const profileDir = path.join(home, "chrome-profile");
  const owner = {
    pid: 55123,
    creationDate: "2026-12-01T01:00:00.000Z",
    executablePath: "/opt/chrome/chrome",
    commandLine: `chrome --user-data-dir="${profileDir}" --remote-debugging-port=24567`,
  };

  let writtenLock = null;
  const res = await recoverBrowser({
    home,
    mode: "background",
    probes: {
      readLock: async () => ({ status: "missing", lock: null }),
      writeLockAtomic: async (_p, data) => { writtenLock = data; },
      probeProfileLock: async () => "held",
      findProfileOwner: async () => owner,
      isPidAlive: async (pid) => pid === owner.pid,
      readDevToolsActivePort: async () => null,
      cdpProbe: async (port) => {
        assert.equal(port, 24567);
        return {
          ok: true,
          browser: "Chrome/158.0.0.0",
          webSocketDebuggerUrl: "ws://127.0.0.1:24567/devtools/browser/live-abc",
        };
      },
      getListeningPid: async () => owner.pid,
    },
  });

  assert.equal(res.action, "ADOPT");
  assert.equal(res.reason, "owner_cdp_verified");
  assert.equal(res.chrome?.pid, owner.pid);
  assert.equal(res.chrome?.port, 24567);
  assert.equal(writtenLock?.phase, "ready");
  assert.equal(writtenLock?.chromePid, owner.pid);
  assert.equal(writtenLock?.actualDebugPort, 24567);
});

test("P40-2: decideBrowserRecovery still returns RECOVERY_REQUIRED when profile owner has no reachable CDP or listening PID mismatch", async () => {
  const profileDir = "/tmp/wfa-p40-failclosed/chrome-profile";
  const owner = {
    pid: 66001,
    creationDate: "2026-12-01T01:00:00.000Z",
    executablePath: "/opt/chrome/chrome",
    commandLine: `chrome --user-data-dir="${profileDir}"`,
  };

  const noCdp = await decideBrowserRecovery({
    lock: { status: "missing", lock: null },
    profileDir,
    probes: {
      probeProfileLock: async () => "held",
      findProfileOwner: async () => owner,
      isPidAlive: async () => true,
      readDevToolsActivePort: async () => null,
      cdpProbe: async () => ({ ok: false, error: "CDP_UNREACHABLE" }),
      getListeningPid: async () => null,
    },
  });
  assert.equal(noCdp.action, "RECOVERY_REQUIRED");
  assert.equal(noCdp.reason, "no_lock_profile_held");

  const wrongPortOwner = await decideBrowserRecovery({
    lock: { status: "missing", lock: null },
    profileDir,
    probes: {
      probeProfileLock: async () => "held",
      findProfileOwner: async () => ({ ...owner, commandLine: `${owner.commandLine} --remote-debugging-port=24568` }),
      isPidAlive: async () => true,
      readDevToolsActivePort: async () => null,
      cdpProbe: async () => ({ ok: true, browser: "Chrome/158", webSocketDebuggerUrl: "ws://127.0.0.1:24568/devtools/browser/x" }),
      getListeningPid: async () => 99999,
    },
  });
  assert.equal(wrongPortOwner.action, "RECOVERY_REQUIRED");
  assert.equal(wrongPortOwner.reason, "port_owner_mismatch");
});

test("P40-3: wfa cdp login --keep-open leaves Chrome open without a running broker", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p40-login-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  let browserCloseCalled = 0;
  const stdout = createMockStream();
  const stderr = createMockStream();

  const res = await runCdpCommand(
    ["login", "--provider", "chatgpt", "--mode", "visible", "--keep-open", "--json"],
    {
      home,
      stdout,
      stderr,
      sleep: async () => {},
      readBrokerRecord: async () => null,
      recoverBrowser: async () => ({ action: "SAFE_START", reason: "no_lock_profile_free", chrome: { pid: 1234, port: 24569 } }),
      connectCdp: async () => ({
        send: async (method) => {
          if (method === "Browser.close") {
            browserCloseCalled += 1;
            return {};
          }
          if (method === "Runtime.evaluate") {
            return { result: { value: { loggedIn: true, user: "tester@example.com", title: "ChatGPT", offOrigin: false } } };
          }
          if (method === "Browser.getWindowForTarget") return { windowId: 1 };
          return {};
        },
        close() {},
      }),
      driver: {
        openTab: async () => ({ targetId: "t-1", sessionId: "s-1" }),
      },
    },
  );

  assert.equal(res.code, 0);
  assert.equal(browserCloseCalled, 0);
  assert.match(stderr.output, /--keep-open/);
});

test("P40-4: wfa cdp open brings managed Chrome into visible bounds without opening extra tabs or closing Chrome", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p40-open-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  let browserCloseCalled = 0;
  let openTabCalled = 0;
  let boundsSet = null;
  const stdout = createMockStream();

  const res = await runCdpCommand(
    ["open", "--mode", "visible", "--json"],
    {
      home,
      stdout,
      stderr: createMockStream(),
      recoverBrowser: async () => ({ action: "ADOPT", reason: "verified", chrome: { pid: 4321, port: 24570 } }),
      connectCdp: async () => ({
        send: async (method, params) => {
          if (method === "Browser.close") {
            browserCloseCalled += 1;
            return {};
          }
          if (method === "Target.getTargets") {
            return { targetInfos: [{ targetId: "page-1", type: "page", url: "https://chatgpt.com/" }] };
          }
          if (method === "Browser.getWindowForTarget") return { windowId: 7 };
          if (method === "Browser.setWindowBounds") {
            boundsSet = params;
            return {};
          }
          return {};
        },
        close() {},
      }),
      driver: {
        openTab: async () => {
          openTabCalled += 1;
          return { targetId: "t-new", sessionId: "s-new" };
        },
      },
    },
  );

  assert.equal(res.code, 0);
  assert.equal(browserCloseCalled, 0);
  assert.equal(openTabCalled, 0);
  assert.deepEqual(boundsSet, { windowId: 7, bounds: { left: 100, top: 100, windowState: "normal" } });
  const parsed = JSON.parse(stdout.output);
  assert.equal(parsed.status, "open");
  assert.equal(parsed.action, "ADOPT");
  assert.equal(parsed.port, 24570);
});

test("P41-1: wfa cdp open --mode background does not reposition window to 100,100", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p41-bg-open-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  let setBoundsCalled = 0;
  const stdout = createMockStream();
  const res = await runCdpCommand(
    ["open", "--mode", "background", "--json"],
    {
      home,
      stdout,
      stderr: createMockStream(),
      recoverBrowser: async () => ({ action: "ADOPT", reason: "verified", chrome: { pid: 4322, port: 24571 } }),
      connectCdp: async () => ({
        send: async (method) => {
          if (method === "Target.getTargets") return { targetInfos: [{ targetId: "page-1", type: "page" }] };
          if (method === "Browser.getWindowForTarget") return { windowId: 7 };
          if (method === "Browser.setWindowBounds") { setBoundsCalled += 1; return {}; }
          return {};
        },
        close() {},
      }),
    },
  );

  assert.equal(res.code, 0);
  assert.equal(setBoundsCalled, 0);
});
