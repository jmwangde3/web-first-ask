import test from "node:test";
import assert from "node:assert/strict";
import { createCdpRunner } from "../src/broker/runner.js";
import { startBroker } from "../src/broker/server.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

function stream() {
  return { output: "", write(value) { this.output += value; return true; } };
}

test("runner.show restores the managed Chrome window without navigating, activating, or closing tabs", async () => {
  const calls = [];
  let recoveredMode = null;
  const cdp = {
    async send(method, params = {}) {
      calls.push({ method, params });
      if (method === "Target.getTargets") {
        return { targetInfos: [{ type: "page", targetId: "existing-tab", url: "https://chatgpt.com/c/current" }] };
      }
      if (method === "Browser.getWindowForTarget") return { windowId: 7 };
      if (method === "Browser.getWindowBounds") return { bounds: { left: -2000, top: -2000, width: 1200, height: 900, windowState: "minimized" } };
      return {};
    },
    close() { calls.push({ method: "CDP.close" }); },
  };
  const runner = createCdpRunner({
    home: "/tmp/wfa-show-browser",
    deps: {
      isPidAlive: () => true,
      fetch: async () => ({ ok: true, status: 200 }),
      recoverBrowser: async ({ mode }) => {
        recoveredMode = mode;
        return { action: "ADOPT", chrome: { pid: 1234, port: 39123, userDataDir: "/tmp/wfa-show-browser/chrome-profile" } };
      },
      connectCdp: async (port) => {
        assert.equal(port, 39123);
        return cdp;
      },
    },
  });

  const result = await runner.show();
  assert.equal(result.status, "shown");
  assert.equal(result.chrome.pid, 1234);
  assert.equal(result.targetId, "existing-tab");
  assert.equal(result.existingPageCount, 1);
  assert.equal(result.createdBlankTab, false);
  assert.equal(result.navigated, false);
  assert.equal(result.activatedTab, false);
  assert.equal(recoveredMode, "visible");
  assert.deepEqual(calls.map((item) => item.method), [
    "Target.getTargets",
    "Browser.getWindowForTarget",
    "Browser.getWindowBounds",
    "Browser.setWindowBounds",
    "CDP.close",
  ]);
  assert.deepEqual(calls[3].params, {
    windowId: 7,
    bounds: { left: 100, top: 100, width: 1200, height: 900, windowState: "normal" },
  });
  assert.equal(result.restoredWindow, true);
  assert.equal(runner.chrome.pid, 1234);
  assert.equal(runner.chrome.mode, "visible");
});

test("runner.show creates only an about:blank inspection tab when Chrome has no page targets", async () => {
  const calls = [];
  const runner = createCdpRunner({
    home: "/tmp/wfa-show-empty",
    deps: {
      isPidAlive: () => true,
      fetch: async () => ({ ok: true, status: 200 }),
      recoverBrowser: async () => ({ action: "ADOPT", chrome: { pid: 22, port: 9222 } }),
      connectCdp: async () => ({
        async send(method, params = {}) {
          calls.push({ method, params });
          if (method === "Target.getTargets") return { targetInfos: [] };
          if (method === "Target.createTarget") return { targetId: "new-blank" };
          if (method === "Browser.getWindowForTarget") return { windowId: 3 };
          if (method === "Browser.getWindowBounds") return { bounds: { left: -2000, top: -2000, windowState: "minimized" } };
          return {};
        },
        close() {},
      }),
    },
  });
  const result = await runner.show();
  assert.equal(result.status, "shown");
  assert.equal(result.createdBlankTab, true);
  assert.deepEqual(calls.map((item) => item.method), [
    "Target.getTargets", "Target.createTarget", "Browser.getWindowForTarget", "Browser.getWindowBounds", "Browser.setWindowBounds",
  ]);
  assert.deepEqual(calls[1].params, { url: "about:blank", background: true });
});

test("runner.show leaves an already-visible Chrome window's geometry unchanged", async () => {
  const calls = [];
  const runner = createCdpRunner({
    home: "/tmp/wfa-show-visible",
    deps: {
      isPidAlive: () => true,
      fetch: async () => ({ ok: true, status: 200 }),
      recoverBrowser: async () => ({ action: "ADOPT", chrome: { pid: 77, port: 9777 } }),
      connectCdp: async () => ({
        async send(method, params = {}) {
          calls.push({ method, params });
          if (method === "Target.getTargets") return { targetInfos: [{ type: "page", targetId: "visible-tab" }] };
          if (method === "Browser.getWindowForTarget") return { windowId: 9 };
          if (method === "Browser.getWindowBounds") return { bounds: { left: 40, top: 50, width: 1100, height: 800, windowState: "normal" } };
          return {};
        },
        close() {},
      }),
    },
  });
  const result = await runner.show();
  assert.equal(result.status, "shown");
  assert.equal(result.restoredWindow, false);
  assert.equal(calls.some((item) => item.method === "Browser.setWindowBounds"), false);
});

test("wfa cdp open ensures the broker and invokes its non-navigating show endpoint", async () => {
  const stdout = stream();
  const stderr = stream();
  const record = { host: "127.0.0.1", port: 4555, token: "local-token" };
  const calls = [];
  const result = await runCdpCommand(["open"], {
    home: "/tmp/wfa-cdp-open-cli",
    stdout,
    stderr,
    ensureBroker: async (args) => {
      calls.push({ type: "ensure", args });
      return record;
    },
    spawnBroker: async () => { throw new Error("must not spawn when broker is already available"); },
    request: async (...args) => {
      calls.push({ type: "request", args });
      return { status: 200, json: {
        status: "shown",
        chrome: { pid: 123, port: 4567, mode: "visible" },
        navigated: false,
        activatedTab: false,
      } };
    },
  });
  assert.equal(result.code, 0);
  assert.equal(calls[0].type, "ensure");
  assert.equal(calls[1].type, "request");
  assert.equal(calls[1].args[0], record);
  assert.equal(calls[1].args[1], "POST");
  assert.equal(calls[1].args[2], "/browser/show");
  assert.match(stdout.output, /Existing tabs were preserved/);
  assert.equal(stderr.output, "");
});

test("broker /browser/show delegates to the existing runner without blocking on provider stop", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-cdp-open-route-"));
  let server;
  let showCalls = 0;
  t.after(async () => {
    await server?.close().catch(() => {});
    await rm(home, { recursive: true, force: true });
  });
  server = await startBroker({
    home,
    mode: "tray",
    deps: {
      providerStopStore: {
        readProviderStop: async () => ({
          provider: "gemini", triggerTurnId: "fixture-stop", reason: "account_restricted",
          category: "account_restriction", signal: "fixture", detectedAt: new Date().toISOString(),
        }),
      },
    },
    runner: {
      run: async () => ({ status: "completed", text: "unused" }),
      show: async () => {
        showCalls += 1;
        return { status: "shown", chrome: { pid: 10, port: 9222 }, navigated: false, activatedTab: false };
      },
    },
  });
  const response = await fetch(`${server.url}/browser/show`, {
    method: "POST",
    headers: { "x-wfa-token": server.token },
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status, "shown");
  assert.equal(showCalls, 1);
});

test("a later WFA turn reuses the same managed Chrome process after manual inspection", async () => {
  const recoveryModes = [];
  const chrome = {
    pid: 4242,
    port: 49222,
    userDataDir: "/tmp/wfa-show-reuse/chrome-profile",
  };
  const cdp = {
    async send(method, params = {}) {
      if (method === "Target.getTargets") {
        return { targetInfos: [{ type: "page", targetId: "existing-tab", url: "https://chatgpt.com/c/current" }] };
      }
      if (method === "Browser.getWindowForTarget") return { windowId: 11 };
      if (method === "Browser.getWindowBounds") {
        return { bounds: { left: 100, top: 100, width: 1440, height: 1000, windowState: "normal" } };
      }
      return {};
    },
    close() {},
  };
  const runner = createCdpRunner({
    home: "/tmp/wfa-show-reuse",
    mode: "background",
    deps: {
      isPidAlive: () => true,
      fetch: async () => ({ ok: true, status: 200 }),
      recoverBrowser: async ({ mode }) => {
        recoveryModes.push(mode);
        return { action: "ADOPT", reason: "verified", chrome };
      },
      connectCdp: async (port) => {
        assert.equal(port, chrome.port);
        return cdp;
      },
      runCdpTurn: async () => ({ status: "completed", text: "reused existing Chrome" }),
    },
  });

  const shown = await runner.show();
  assert.equal(shown.status, "shown");
  assert.equal(shown.chrome.pid, chrome.pid);
  assert.equal(shown.chrome.port, chrome.port);

  const result = await runner.run(
    { id: "turn-after-inspection", provider: "chatgpt", mode: "background" },
    new AbortController().signal,
  );
  assert.equal(result.status, "completed");
  assert.deepEqual(recoveryModes, ["visible", "background"]);
  assert.equal(runner.chrome.pid, chrome.pid);
  assert.equal(runner.chrome.port, chrome.port);
});
