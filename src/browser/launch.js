
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createServer as createNetServer } from "node:net";
import {
  getForegroundWindowHwnd,
  queryProcess,
  resolveChromeExecutable,
  sinkChromeWindowToBottom,
  terminateProcessAndWait,
} from "./proc.js";

// Round 61 (2026-12-01): Chrome's DevTools port is FIXED, never 0.
// Port 0 itself makes Blink treat the browser as automation-controlled
// (navigator.webdriver becomes true — MDN; Evomi's navigator.cc quote),
// so the old `--remote-debugging-port=0` was the reason the
// AutomationControlled flag was load-bearing at all. With a fixed port
// the native webdriver value is already false without the flag
// (RESONEO Oct 2026 BotGuard 2x2: outcomes follow the NATIVE webdriver
// value; "ordinary Chrome with a debugging port open: results"; live
// verified on Windows 2026-12-01: fixed port 23498, no flag, no
// --enable-automation -> webdriver false). Pick the first free port
// from 9222 upward; NEVER fall back to 0.
export const DEFAULT_DEBUG_PORT = 9222;
export const MAX_DEBUG_PORT_ATTEMPTS = 32;

export async function pickDebugPort({ start = DEFAULT_DEBUG_PORT, attempts = MAX_DEBUG_PORT_ATTEMPTS, createServer = createNetServer } = {}) {
  const first = Number.isInteger(start) && start >= 1 && start <= 65535 ? start : DEFAULT_DEBUG_PORT;
  const tries = Number.isInteger(attempts) && attempts >= 1 ? attempts : MAX_DEBUG_PORT_ATTEMPTS;
  for (let i = 0; i < tries; i += 1) {
    const port = first + i;
    if (port > 65535) break;
    const free = await new Promise((resolve) => {
      let server;
      try {
        server = createServer();
      } catch {
        resolve(false);
        return;
      }
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => {
        server.close(() => resolve(true));
      });
    });
    if (free) return port;
  }
  const exhausted = new Error(`No free fixed debug port in ${first}..${first + tries - 1}`);
  exhausted.code = "PORT_EXHAUSTED";
  throw exhausted;
}

export async function readDevToolsActivePort(profileDir, { timeoutMs = 20000 } = {}) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    try {
      const content = await readFile(path.join(profileDir, "DevToolsActivePort"), "utf8");
      const lines = content.trim().split(/\r?\n/);
      const port = Number(lines[0]);
      const wsPath = lines[1]?.trim();
      if (Number.isInteger(port) && port > 0 && port <= 65535 && /^\/devtools\/browser\/[^\s]+$/.test(wsPath ?? "")) {
        return { port, wsPath };
      }
    } catch (error) {
      if (!["ENOENT", "EBUSY", "EPERM", "EACCES"].includes(error?.code)) throw error;
    }
    if (Date.now() >= deadline) return null;
    await sleep(Math.min(100, deadline - Date.now()));
  }
}

export async function cdpProbe(port, { timeoutMs = 1500, attempts = 3 } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: "INVALID_CDP_PORT" };
  let error = "CDP_UNREACHABLE";
  for (let i = 0; i < Math.max(1, attempts); i += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP_${response.status}`);
      const result = await response.json();
      const socketUrl = typeof result.webSocketDebuggerUrl === "string"
        ? new URL(result.webSocketDebuggerUrl) : null;
      if (typeof result.Browser !== "string" || !/^(?:Headless)?Chrome\//i.test(result.Browser) ||
          socketUrl?.protocol !== "ws:" ||
          !["127.0.0.1", "localhost"].includes(socketUrl.hostname) ||
          Number(socketUrl.port) !== port ||
          !/^\/devtools\/browser\/[^/]+$/.test(socketUrl.pathname)) {
        throw new Error("INVALID_CDP_RESPONSE");
      }
      return { ok: true, browser: result.Browser, webSocketDebuggerUrl: result.webSocketDebuggerUrl };
    } catch (cause) {
      error = cause?.message ?? String(cause);
    } finally {
      clearTimeout(timer);
    }
    if (i + 1 < attempts) await sleep(100);
  }
  return { ok: false, error };
}

export function windowPositionForProfile(userDataDir) {
  const digest = createHash("sha256").update(path.resolve(userDataDir ?? "")).digest();
  return { x: 60 + (digest[0] % 81), y: 40 + (digest[1] % 61) };
}

export function buildChromeArgs({ userDataDir, mode = "headless", debugPort = DEFAULT_DEBUG_PORT } = {}) {
  if (!Number.isInteger(debugPort) || debugPort < 1 || debugPort > 65535) {
    const error = new Error("INVALID_DEBUG_PORT");
    error.code = "INVALID_DEBUG_PORT";
    throw error;
  }
  const args = [
    `--user-data-dir=${userDataDir}`,
    // Round 61: a FIXED debug port, never 0 (see pickDebugPort above).
    `--remote-debugging-port=${debugPort}`,
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    // D10 (2026-11-26): `--restore-last-session` was removed. It was kept on the
    // claim that ChatGPT login depends on the non-persistent `oai-asli` cookie, which
    // only survives a restart with this switch. Verified live 2026-11-26: a manually
    // launched Chrome WITHOUT the switch, with the startup setting NOT "Continue where
    // you left off" and NO `oai-asli` cookie in the profile, still shows chatgpt.com
    // logged in — `oai-asli` is not the login carrier. Restoring every historical tab
    // on launch (one launch restored 19 tabs, 9 Gemini) can trigger Google `/sorry`.
    "--no-default-browser-check",
    // R14 item 1 (2026-11-27, round 14, P1): the four anti-throttling
    // switches below are REQUIRED, not optional. F13 (round 13) removed
    // them on the premise that background-tab liveness is already handled
    // by Target.activateTarget (D8) and that matching a normal browser's
    // throttling behaviour is the point. Round-13 live verification
    // (REPORT-a48b0b53.md) refuted that premise: a tab in the background
    // stayed throttled and the submit never executed within the 60 s
    // window (3x `send_unconfirmed`, `userTurns` stuck at 0, editor still
    // holding the text), while the same tab activated to the foreground
    // completed in 35.8 s. Activation is not visibility — the default
    // `background` mode sinks the window to the bottom of the Z-order
    // (round 61), so the tab is occluded and backgrounded, and no tab
    // activation inside that window makes Chrome treat it as visible.
    // Without these switches the default mode is intermittently unusable,
    // so do NOT remove them again without live evidence that background
    // submits still execute.
    // Each switch covers a distinct throttling vector, so all four stay:
    // - --disable-renderer-backgrounding: the background tab's renderer
    //   process is not deprioritised/suspended, so its JS keeps running.
    // - --disable-background-timer-throttling: timers in the background
    //   tab fire on schedule (the submit flow and ACK polling depend on
    //   timers); throttled timers are what swallowed the submit.
    // - --disable-backgrounding-occluded-windows: the background-mode
    //   window is off-screen, i.e. occluded by definition — without this
    //   Chrome backgrounds the whole window and the tab with it.
    // - --disable-background-networking: the provider page's network
    //   (submit request, streaming answer) is not throttled/paused while
    //   the tab is in the background.
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-background-networking",
    // Round 61: the AutomationControlled flag is GONE (removed
    // 2026-12-01). It existed only to hide navigator.webdriver, and its
    // sole purpose — suppressing a spec-mandated automation disclosure —
    // is the behaviour class the Gemini account restriction of
    // 2026-11-30 cites ("attempts to bypass or circumvent abuse
    // prevention measures"). RESONEO Oct 2026 BotGuard 2x2 (Chrome 153):
    // outcomes follow the NATIVE webdriver value, the flag itself does
    // not distinguish; and with the fixed debug port above the native
    // value is already false without the flag (live verified on Windows
    // 2026-12-01: fixed port 23498, no flag -> webdriver false). Do NOT
    // re-add it, and do NOT compensate with stealth plugins, JS
    // webdriver patches, or patched drivers.
    // Suppress the "Chrome didn't shut down correctly" crash-restore bubble.
    // Both switches are kept: Chrome silently ignores unknown/inapplicable ones,
    // so this is a zero-risk fallback across builds (verified on this machine).
    "--disable-session-crashed-bubble",
    "--hide-crash-restore-bubble",
    // WebRTC must not leak the real/local IP via non-proxied UDP candidates.
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  ];
  if (mode === "headless") args.push("--headless=new");
  // Round 63 (2026-12-01, user decision 2026-12-01 02:44 JST: "这轮先做完，
  // 下轮再改"): the window position is picked ONCE per profile and kept
  // fixed. Round 61 used a per-launch jitter (x 60-140, y 40-100
  // re-rolled every launch), but a real user's window position is stable
  // — Chrome restores the last position and it only changes when the user
  // moves the window — so per-launch jitter is itself abnormal. Derive
  // the position deterministically from the resolved profile path
  // (SHA-256, first two bytes mapped into the same 60-140 / 40-100
  // range): the same profile on the same machine gets the same position
  // on every launch, different profiles/machines get different
  // positions — cross-machine diversity without cross-visit variance.
  // No state file, no race: the position is a pure function of the path.
  if (mode === "background" || mode === "headful") {
    const { x, y } = windowPositionForProfile(userDataDir);
    args.push("--window-size=1440,1200", `--window-position=${x},${y}`);
  }
  if (mode === "visible") args.push("--window-size=1440,1200", "--window-position=100,100");
  return args;
}

export async function launchChrome({ profileDir, mode = "headless", chromePath, timeoutMs = 20000, deps = {} } = {}) {
  if (!profileDir) throw new Error("PROFILE_DIR_REQUIRED");
  if (!["headless", "headful", "background", "visible"].includes(mode)) throw new Error("INVALID_BROWSER_MODE");
  const resolveExecutable = deps.resolveChromeExecutable || resolveChromeExecutable;
  const queryProcessFn = deps.queryProcess || queryProcess;
  const readActivePortFn = deps.readDevToolsActivePort || readDevToolsActivePort;
  const cdpProbeFn = deps.cdpProbe || cdpProbe;
  const terminateProcessFn = deps.terminateProcessAndWait || terminateProcessAndWait;
  const pickDebugPortFn = deps.pickDebugPort || pickDebugPort;
  const getForegroundWindowHwndFn = deps.getForegroundWindowHwnd || getForegroundWindowHwnd;
  const sinkChromeWindowToBottomFn = deps.sinkChromeWindowToBottom || sinkChromeWindowToBottom;
  const executable = await resolveExecutable(chromePath);
  const userDataDir = path.resolve(profileDir);
  await mkdir(userDataDir, { recursive: true });
  // Avoid accepting an old port file from a previously terminated Chrome.
  await rm(path.join(userDataDir, "DevToolsActivePort"), { force: true });
  // Round 61: fixed debug port (never 0), picked before spawn.
  const debugPort = await pickDebugPortFn();
  // Round 61 (D17): capture the foreground window BEFORE Chrome starts,
  // so the background-mode sink below can hand focus back to it.
  let foregroundHwnd = null;
  if (mode === "background") {
    try {
      foregroundHwnd = await getForegroundWindowHwndFn();
    } catch {
      foregroundHwnd = null;
    }
  }
  const args = buildChromeArgs({ userDataDir, mode, debugPort });

  let child;
  let pid = null;
  const spawnFn = deps.spawn || spawn;
  try {
    child = spawnFn(executable, args, { detached: true, stdio: "ignore", windowsHide: mode === "headless" });
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    pid = child.pid;
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("CHROME_NO_PID");
    child.unref();
    const deadline = Date.now() + Math.max(timeoutMs, 15000);
    let info = null;
    while (Date.now() < deadline && !info) {
      info = await queryProcessFn(pid);
      if (!info?.creationDate || !info?.executablePath) {
        info = null;
        await sleep(100);
      }
    }
    if (!info) throw new Error("CHROME_PROCESS_METADATA_UNAVAILABLE");
    // Round 63 (D18): Chrome 158 does not write DevToolsActivePort for an
    // explicit non-zero --remote-debugging-port (round-62 live
    // verification 2026-12-01: the port IS listening, the file never
    // appears, launch timed out after 16.2 s with
    // CHROME_ACTIVE_PORT_TIMEOUT). The debug port is already known — it
    // was picked before spawn — so wait on the live endpoint, not on the
    // file: poll http://127.0.0.1:<debugPort>/json/version for
    // webSocketDebuggerUrl (cdpProbe), and keep the file as a fallback
    // signal for Chrome builds that do write it. Whichever signal wins,
    // the ws path is known; when the probe wins, write the
    // DevToolsActivePort file ourselves (port + ws path) so the existing
    // file readers (recovery, broker client, cdp.js findDevToolsPort)
    // keep finding this browser. The fixed-port design is unchanged:
    // never port 0, collision fallback to the next fixed port.
    let active = null;
    let probe = null;
    while (Date.now() < deadline && !active && !probe?.ok) {
      active = await readActivePortFn(userDataDir, { timeoutMs: 0 });
      if (active) break;
      const attempt = await cdpProbeFn(debugPort, { timeoutMs: 500, attempts: 1 });
      if (attempt.ok) probe = attempt;
      if (!active && !probe) await sleep(Math.min(100, Math.max(0, deadline - Date.now())));
    }
    if (!active && !probe) throw new Error("CHROME_ACTIVE_PORT_TIMEOUT");
    let actualDebugPort;
    let wsPath;
    let startupSignal;
    if (active) {
      actualDebugPort = active.port;
      wsPath = active.wsPath;
      startupSignal = "port-file";
    } else {
      actualDebugPort = debugPort;
      wsPath = new URL(probe.webSocketDebuggerUrl).pathname;
      startupSignal = "cdp-probe";
      try {
        await writeFile(path.join(userDataDir, "DevToolsActivePort"), `${actualDebugPort}\n${wsPath}\n`, "utf8");
      } catch {
        // Best-effort: the launch already succeeded; the file only helps
        // the file-based readers find this browser later.
      }
    }
    const cdp = probe ?? await cdpProbeFn(active.port);
    if (!cdp.ok) throw new Error(`CHROME_CDP_FAILED:${cdp.error}`);
    // Round 61 (D17): one-time sink, background mode only, after a
    // successful launch. Best-effort by design: a failed sink is logged
    // in the result and the launch still succeeds with the window
    // visible — NEVER silently fall back to the off-screen position.
    // Live verified on Windows 2026-12-01: the sink keeps the
    // pre-launch foreground window in front, and Target.activateTarget
    // does not raise the sunk window or steal focus.
    let windowSunk = false;
    let sinkError = null;
    if (mode === "background") {
      try {
        const sink = await sinkChromeWindowToBottomFn(pid, foregroundHwnd);
        windowSunk = sink?.sunk === true;
        if (!windowSunk) sinkError = sink?.reason ?? "sink_unavailable";
      } catch (error) {
        sinkError = error?.message ?? String(error);
      }
    }
    return {
      pid,
      creationDate: info.creationDate,
      executablePath: info.executablePath,
      actualDebugPort,
      debugPort,
      wsPath,
      startupSignal,
      userDataDir,
      windowSunk,
      ...(sinkError ? { sinkError } : {}),
    };
  } catch (cause) {
    if (Number.isSafeInteger(pid) && pid > 0) {
      await terminateProcessFn(pid).catch(() => {});
    }
    const error = new Error(`Chrome startup failed: ${cause?.message ?? String(cause)}`, { cause });
    error.code = "CHROME_START_FAILED";
    throw error;
  }
}
