import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { cdpProbe, launchChrome, DEFAULT_DEBUG_PORT } from "../src/browser/launch.js";
import { resolveChromeExecutable, terminateProcessAndWait } from "../src/browser/proc.js";

// Round 63 (D18) — cold start with a fixed debug port.
//
// Round-62 live verification (Windows, Chrome 158): cf40fb4 could not
// cold-start at all. launchChrome waited only for the DevToolsActivePort
// file, but Chrome 158 does not write that file for an explicit non-zero
// --remote-debugging-port (the port IS listening) — only port 0 writes
// it — so every launch timed out with CHROME_ACTIVE_PORT_TIMEOUT.
// The fix: wait on the live endpoint (GET /json/version for
// webSocketDebuggerUrl, the port already picked before spawn) as well as
// the file, and when the probe wins, write the DevToolsActivePort file
// ourselves so the file-based readers keep working. The fixed-port
// design is unchanged: never port 0.

function makeFakeChild(pid = 43210) {
  const child = new EventEmitter();
  child.pid = pid;
  child.unref = () => {};
  return child;
}

async function launchWithMocks(t, { pickPort, readPortResult, probeResult, probeImpl, timeoutMs } = {}) {
  const profileDir = await mkdtemp(path.join(tmpdir(), "wfa-r63-"));
  t.after(() => rm(profileDir, { recursive: true, force: true }));
  const child = makeFakeChild();
  const readCalls = [];
  const probeCalls = [];
  const terminateCalls = [];
  const launched = await launchChrome({
    profileDir,
    mode: "headless",
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    deps: {
      resolveChromeExecutable: async () => "/fake/chrome",
      spawn: (_executable, _args, _options) => {
        queueMicrotask(() => child.emit("spawn"));
        return child;
      },
      queryProcess: async () => ({
        creationDate: "2026-11-25T00:00:00.000Z",
        executablePath: "/fake/chrome",
      }),
      readDevToolsActivePort: async (...args) => {
        readCalls.push(args);
        return readPortResult ?? null;
      },
      cdpProbe: probeImpl ?? (async (port, options) => {
        probeCalls.push({ port, options });
        return probeResult ?? { ok: false, error: "CDP_UNREACHABLE" };
      }),
      terminateProcessAndWait: async (pid) => { terminateCalls.push(pid); },
      pickDebugPort: async () => pickPort,
    },
  });
  return { launched, profileDir, readCalls, probeCalls, terminateCalls };
}

test("r63: launchChrome succeeds via the CDP probe when Chrome never writes DevToolsActivePort", async (t) => {
  const pickPort = 19311;
  const { launched, profileDir, readCalls, probeCalls } = await launchWithMocks(t, {
    pickPort,
    readPortResult: null,
    probeResult: {
      ok: true,
      browser: "Chrome/158.0.0.0",
      webSocketDebuggerUrl: `ws://127.0.0.1:${pickPort}/devtools/browser/r63-probe`,
    },
  });
  assert.equal(launched.pid, 43210);
  assert.equal(launched.actualDebugPort, pickPort);
  assert.equal(launched.debugPort, pickPort);
  assert.equal(launched.wsPath, "/devtools/browser/r63-probe");
  assert.equal(launched.startupSignal, "cdp-probe");
  assert.ok(readCalls.length >= 1, "the port file must still be tried first");
  assert.equal(probeCalls.length, 1, "one probe answers the launch; no second probe is needed");
  assert.equal(probeCalls[0].port, pickPort);
  // The file is written by us so the file-based readers (recovery,
  // broker client, cdp.js findDevToolsPort) keep finding this browser.
  const written = await readFile(path.join(profileDir, "DevToolsActivePort"), "utf8");
  assert.equal(written, `${pickPort}\n/devtools/browser/r63-probe\n`);
});

test("r63: launchChrome still accepts the DevToolsActivePort file when Chrome writes it", async (t) => {
  const pickPort = 19422;
  const probeCalls = [];
  const { launched, profileDir, readCalls } = await launchWithMocks(t, {
    pickPort,
    readPortResult: { port: pickPort, wsPath: "/devtools/browser/r63-file" },
    probeImpl: async (port, options) => {
      probeCalls.push({ port, options });
      return {
        ok: true,
        browser: "Chrome/158.0.0.0",
        webSocketDebuggerUrl: `ws://127.0.0.1:${pickPort}/devtools/browser/r63-file`,
      };
    },
  });
  assert.equal(launched.pid, 43210);
  assert.equal(launched.actualDebugPort, pickPort);
  assert.equal(launched.wsPath, "/devtools/browser/r63-file");
  assert.equal(launched.startupSignal, "port-file");
  assert.ok(readCalls.length >= 1);
  // The file won, so the probe runs exactly once afterwards as the
  // liveness check against the file's port — and no file is written.
  assert.equal(probeCalls.length, 1);
  assert.equal(probeCalls[0].port, pickPort);
  await assert.rejects(readFile(path.join(profileDir, "DevToolsActivePort"), "utf8"),
    (error) => error?.code === "ENOENT");
});

test("r63: launchChrome still times out with CHROME_ACTIVE_PORT_TIMEOUT when neither signal appears", async (t) => {
  // The launch deadline floor is 15 s (Math.max(timeoutMs, 15000)), so
  // this test takes ~15 s by design; it guards the new polling loop
  // against looping forever instead of timing out. The explicit
  // timeoutMs: 15000 keeps the deadline at the floor (the default
  // timeoutMs is 20000, which would collide with the 20 s test timeout).
  const pickPort = 19533;
  await assert.rejects(
    launchWithMocks(t, {
      pickPort,
      timeoutMs: 15000,
      readPortResult: null,
      probeResult: { ok: false, error: "CDP_UNREACHABLE" },
    }).then(({ launched }) => launched),
    /Chrome startup failed: CHROME_ACTIVE_PORT_TIMEOUT/,
  );
});

// --- Real-Chrome smoke test -------------------------------------------------
// Runs only where a Chrome executable is resolvable (Windows live runs);
// skips on machines without one (this Linux VM has none on PATH).
// Temp profile, about:blank only, no external sites; the browser is
// killed afterwards. Never hardcodes 9222: launchChrome picks the first
// free fixed port itself.

test("r63: launchChrome cold-starts a real Chrome with a fixed port (smoke)", async (t) => {
  let chromePath;
  try {
    chromePath = await resolveChromeExecutable();
  } catch {
    t.skip("no Chrome executable on this machine");
    return;
  }
  const profileDir = await mkdtemp(path.join(tmpdir(), "wfa-r63-smoke-"));
  let pid = null;
  t.after(async () => {
    if (pid) await terminateProcessAndWait(pid).catch(() => {});
    await rm(profileDir, { recursive: true, force: true });
  });
  const launched = await launchChrome({
    profileDir,
    mode: "headless",
    chromePath,
    timeoutMs: 15000,
  });
  pid = launched.pid;
  assert.ok(Number.isSafeInteger(launched.pid) && launched.pid > 0);
  // Fixed port, never 0: the pick starts at DEFAULT_DEBUG_PORT and only
  // moves upward on collision.
  assert.ok(launched.actualDebugPort >= DEFAULT_DEBUG_PORT,
    `actual port must be a fixed port from ${DEFAULT_DEBUG_PORT} upward, got ${launched.actualDebugPort}`);
  assert.notEqual(launched.actualDebugPort, 0);
  assert.match(launched.wsPath, /^\/devtools\/browser\/[^/]+$/);
  assert.ok(["cdp-probe", "port-file"].includes(launched.startupSignal),
    `startup signal must be cdp-probe or port-file, got ${launched.startupSignal}`);
  // The debugger endpoint answers for the picked port.
  const probe = await cdpProbe(launched.actualDebugPort);
  assert.equal(probe.ok, true, `cdpProbe must succeed: ${probe.error ?? ""}`);
  assert.ok(probe.webSocketDebuggerUrl);
  // The fixed-port + no-flag launch leaves navigator.webdriver false:
  // open a fresh about:blank target and evaluate it over CDP.
  const targetRes = await fetch(`http://127.0.0.1:${launched.actualDebugPort}/json/new?about:blank`, { method: "PUT" });
  assert.equal(targetRes.ok, true, `creating a probe target must succeed (HTTP ${targetRes.status})`);
  const target = await targetRes.json();
  assert.ok(typeof target.webSocketDebuggerUrl === "string");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("websocket open timeout")), 10000);
      ws.onopen = () => { clearTimeout(timer); resolve(); };
      ws.onerror = () => { clearTimeout(timer); reject(new Error("websocket open failed")); };
    });
    const webdriver = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("webdriver read timeout")), 10000);
      ws.onmessage = (event) => {
        let msg;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (msg.id === 1) {
          clearTimeout(timer);
          resolve(msg.result?.result?.value);
        }
      };
      ws.onerror = () => { clearTimeout(timer); reject(new Error("websocket error")); };
      ws.send(JSON.stringify({
        id: 1,
        method: "Runtime.evaluate",
        params: { expression: "navigator.webdriver", returnByValue: true },
      }));
    });
    assert.equal(webdriver, false, "fixed port + no flag must leave navigator.webdriver false");
  } finally {
    try { ws.close(); } catch { /* already closed */ }
  }
});
