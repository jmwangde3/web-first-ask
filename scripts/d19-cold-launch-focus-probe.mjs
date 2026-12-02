import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { recoverBrowser } from "../src/browser/recovery.js";
import { connectCdp } from "../src/browser/cdp.js";
import { ensureAnchorTab } from "../src/browser/driver.js";
import {
  isPidAlive, matchCommandLineUserDataDir, queryProcess,
  terminateProcessAndWait, waitForProcessExit,
} from "../src/browser/proc.js";

const POWERSHELL_SAMPLER = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class WfaD19ForegroundProbe {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
}
'@
while ($true) {
  $hwnd = [WfaD19ForegroundProbe]::GetForegroundWindow()
  [uint32]$foregroundPid = 0
  if ($hwnd -ne [IntPtr]::Zero) {
    [void][WfaD19ForegroundProbe]::GetWindowThreadProcessId($hwnd, [ref]$foregroundPid)
  }
  [Console]::Out.WriteLine(('{0}|{1}' -f $hwnd.ToInt64(), $foregroundPid))
  [Console]::Out.Flush()
  Start-Sleep -Milliseconds 10
}
`;

function startForegroundSampler() {
  const child = spawn("powershell.exe", [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", POWERSHELL_SAMPLER,
  ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const samples = [];
  let pending = "";
  let stderr = "";
  let resolveFirst;
  let rejectFirst;
  const firstSample = new Promise((resolve, reject) => {
    resolveFirst = resolve;
    rejectFirst = reject;
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    pending += chunk;
    while (true) {
      const index = pending.indexOf("\n");
      if (index < 0) break;
      const line = pending.slice(0, index).trim();
      pending = pending.slice(index + 1);
      if (!line) continue;
      const [hwndText, pidText] = line.split("|");
      const hwnd = Number(hwndText);
      const pid = Number(pidText);
      if (!Number.isFinite(hwnd) || !Number.isSafeInteger(pid) || pid < 0) continue;
      const sample = { hwnd, pid, at: Date.now() };
      samples.push(sample);
      if (samples.length === 1) resolveFirst(sample);
    }
  });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.once("error", (error) => rejectFirst(error));
  child.once("exit", (code, signal) => {
    if (samples.length === 0) rejectFirst(new Error(`FOREGROUND_SAMPLER_EXIT:${code}:${signal}:${stderr}`));
  });
  return {
    child,
    samples,
    get stderr() { return stderr; },
    async ready() {
      let timer;
      try {
        return await Promise.race([
          firstSample,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`FOREGROUND_SAMPLER_TIMEOUT:${stderr}`)), 5000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await Promise.race([
          new Promise((resolve) => child.once("exit", resolve)),
          delay(1000),
        ]);
      }
    },
  };
}

async function main() {
  if (process.platform !== "win32") throw new Error("D19_FOCUS_PROBE_WINDOWS_ONLY");
  const root = path.resolve(process.env.D19_PROBE_ROOT || os.tmpdir());
  await mkdir(root, { recursive: true });
  const home = await mkdtemp(path.join(root, "wfa-d19-cold-focus-"));
  const profileDir = path.join(home, "chrome-profile");
  let sampler = null;
  let cdp = null;
  let recovery = null;
  let processInfo = null;
  let cleanup = "not-needed";
  let report = null;

  try {
    sampler = startForegroundSampler();
    const baseline = await sampler.ready();
    if (!Number.isSafeInteger(baseline.pid) || baseline.pid <= 0) {
      throw new Error("FOREGROUND_BASELINE_UNAVAILABLE");
    }

    recovery = await recoverBrowser({
      home,
      mode: "background",
      hasUncollectedWork: false,
      chromePath: process.env.WFA_CHROME_PATH || undefined,
    });
    if (recovery?.action !== "SAFE_START" || !recovery.chrome?.pid || !recovery.chrome?.port || !recovery.chrome?.wsPath) {
      throw new Error(`COLD_LAUNCH_NOT_STARTED:${recovery?.reason || recovery?.action || "unknown"}`);
    }

    processInfo = await queryProcess(recovery.chrome.pid);
    if (!processInfo || matchCommandLineUserDataDir(processInfo.commandLine, profileDir) !== "match" ||
        !String(processInfo.commandLine || "").toLowerCase().includes("--no-startup-window")) {
      throw new Error("COLD_LAUNCH_PROCESS_IDENTITY_OR_SWITCH_MISMATCH");
    }

    const wsUrl = `ws://127.0.0.1:${recovery.chrome.port}${recovery.chrome.wsPath}`;
    cdp = await connectCdp(wsUrl, { timeoutMs: 10000 });
    const anchor = await ensureAnchorTab(cdp);
    if (anchor.created !== true) throw new Error("COLD_LAUNCH_DID_NOT_CREATE_BACKGROUND_ANCHOR");
    const targets = await cdp.send("Target.getTargets", {});
    const target = Array.isArray(targets?.targetInfos)
      ? targets.targetInfos.find((item) => item?.targetId === anchor.targetId)
      : null;
    if (target?.url !== "about:blank") throw new Error("COLD_LAUNCH_ANCHOR_NOT_ABOUT_BLANK");
    const windowInfo = await cdp.send("Browser.getWindowForTarget", { targetId: anchor.targetId });
    if (!Number.isSafeInteger(windowInfo?.windowId)) throw new Error("BACKGROUND_WINDOW_UNAVAILABLE");
    const windowResult = await cdp.send("Browser.getWindowBounds", { windowId: windowInfo.windowId });
    const bounds = windowResult?.bounds || {};
    await delay(500);
    await sampler.stop();

    const foregroundPids = [...new Set(sampler.samples.map((sample) => sample.pid))];
    const foregroundStable = sampler.samples.length >= 2 && sampler.samples.every((sample) => sample.pid === baseline.pid);
    const normalOffscreenWindow = bounds.windowState === "normal" &&
      Number.isFinite(bounds.left) && Number.isFinite(bounds.top) &&
      bounds.left <= -1000 && bounds.top <= -1000 &&
      Number.isFinite(bounds.width) && bounds.width > 0 &&
      Number.isFinite(bounds.height) && bounds.height > 0;

    report = {
      verdict: foregroundStable && normalOffscreenWindow ? "PASS" : "FAIL",
      mode: "background",
      baselineForeground: baseline,
      foregroundSampleCount: sampler.samples.length,
      foregroundPids,
      foregroundStable,
      chrome: {
        pid: recovery.chrome.pid,
        port: recovery.chrome.port,
        profileDir,
        creationDate: processInfo.creationDate,
        noStartupWindow: true,
      },
      target: { targetId: anchor.targetId, created: anchor.created, url: target.url, navigated: false },
      window: bounds,
      providerRequests: 0,
      cleanup: "pending",
    };
    if (!foregroundStable || !normalOffscreenWindow) process.exitCode = 1;
  } catch (error) {
    if (sampler) await sampler.stop();
    report = {
      verdict: "FAIL",
      error: error?.message ?? String(error),
      foregroundSampleCount: sampler?.samples.length ?? 0,
      foregroundPids: sampler ? [...new Set(sampler.samples.map((sample) => sample.pid))] : [],
      providerRequests: 0,
      cleanup: "pending-or-preserved-for-identity-review",
    };
    process.exitCode = 1;
  } finally {
    if (sampler) await sampler.stop();
    if (cdp) {
      try { await cdp.send("Browser.close", {}); } catch {}
      try { cdp.close(); } catch {}
    }
    if (recovery?.chrome?.pid) {
      try {
        if (isPidAlive(recovery.chrome.pid)) {
          const current = await queryProcess(recovery.chrome.pid);
          if (current && processInfo && current.creationDate === processInfo.creationDate &&
              matchCommandLineUserDataDir(current.commandLine, profileDir) === "match") {
            await terminateProcessAndWait(recovery.chrome.pid, {
              expectedCreationDate: processInfo.creationDate,
              profileDir,
            });
          }
        }
        cleanup = !isPidAlive(recovery.chrome.pid) && await waitForProcessExit(recovery.chrome.pid, 1000)
          ? "owned-chrome-exited"
          : "owned-chrome-still-running";
      } catch (error) {
        cleanup = `cleanup-failed:${error?.code || error?.message || String(error)}`;
      }
    } else {
      cleanup = "no-verified-chrome-identity; profile-preserved";
    }
    if (cleanup === "owned-chrome-exited") await rm(home, { recursive: true, force: true }).catch(() => {});
    if (report) {
      report.cleanup = cleanup;
      if (cleanup !== "owned-chrome-exited") {
        report.verdict = "FAIL";
        process.exitCode = 1;
      }
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    }
  }
}

main().catch((error) => {
  process.stderr.write(`${error?.stack || error}\n`);
  process.exitCode = 1;
});
