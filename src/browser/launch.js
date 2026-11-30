
import { spawn } from "node:child_process";
import net from "node:net";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { queryProcess, resolveChromeExecutable, sinkWindowToBottom, terminateProcessAndWait } from "./proc.js";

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


export async function pickFreePort(host = "127.0.0.1") {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, host, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else if (Number.isInteger(port) && port > 0 && port <= 65535) resolve(port);
        else reject(new Error("FAILED_TO_PICK_FREE_PORT"));
      });
    });
  });
}

export const DEFAULT_BACKGROUND_WINDOW_POSITION = Object.freeze({ x: 100, y: 80 });

export function pickOnScreenWindowPosition() {
  return { ...DEFAULT_BACKGROUND_WINDOW_POSITION };
}

export function buildChromeArgs({ userDataDir, mode = "headless", debugPort = 0, windowPosition = null, random = Math.random } = {}) {
  const effectivePort = Number.isInteger(debugPort) && debugPort > 0 && debugPort <= 65535 ? debugPort : 0;
  const args = [
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${effectivePort}`,
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    // D10 (2026-11-26): do NOT pass --restore-last-session. Both ChatGPT
    // (__Secure-next-auth.session-token.*) and Google (SID/HSID/SSID/APISID/SAPISID/
    // __Secure-1PSID/__Secure-3PSID) use persistent cookies that survive normal close
    // and hard kill without restoring historical tabs (which can trigger Google /sorry).
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    // Suppress the "Chrome didn't shut down correctly" crash-restore bubble.
    // Both switches are kept: Chrome silently ignores unknown/inapplicable ones,
    // so this is a zero-risk fallback across builds (verified on this machine).
    "--disable-session-crashed-bubble",
    "--hide-crash-restore-bubble",
    // WebRTC must not leak the real/local IP via non-proxied UDP candidates.
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  ];
  // Headful/background/visible modes omit --enable-automation, so navigator.webdriver
  // is already false natively without passing the anti-detection flag. Only headless
  // needs it to prevent --headless=new from flipping navigator.webdriver to true.
  if (mode === "headless") args.push("--headless=new", "--disable-blink-features=AutomationControlled");
  if (mode === "background" || mode === "headful") {
    const pos = windowPosition && Number.isFinite(windowPosition.x) && Number.isFinite(windowPosition.y)
      ? { x: Math.max(0, Math.round(windowPosition.x)), y: Math.max(0, Math.round(windowPosition.y)) }
      : pickOnScreenWindowPosition(random);
    args.push("--window-size=1440,1200", `--window-position=${pos.x},${pos.y}`);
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
  const executable = await resolveExecutable(chromePath);
  const userDataDir = path.resolve(profileDir);
  await mkdir(userDataDir, { recursive: true });
  // Avoid accepting an old port file from a previously terminated Chrome.
  await rm(path.join(userDataDir, "DevToolsActivePort"), { force: true });
  const pickFreePortFn = deps.pickFreePort || pickFreePort;
  const debugPort = await pickFreePortFn();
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
    let active = null;
    let cdp = null;
    if (deps.readDevToolsActivePort || debugPort === 0) {
      active = await readActivePortFn(userDataDir, { timeoutMs: Math.max(0, deadline - Date.now()) });
      if (!active) throw new Error("CHROME_ACTIVE_PORT_TIMEOUT");
      cdp = await cdpProbeFn(active.port);
      if (!cdp.ok) throw new Error(`CHROME_CDP_FAILED:${cdp.error}`);
    } else {
      // Chrome 158+ does not write DevToolsActivePort when launched with an explicit
      // non-zero --remote-debugging-port=<N>; probe /json/version on debugPort directly
      // and materialize DevToolsActivePort so downstream recovery/ADOPT still finds it.
      let lastErr = "CDP_UNREACHABLE";
      while (Date.now() < deadline) {
        const probe = await cdpProbeFn(debugPort, { timeoutMs: 1000, attempts: 1 });
        if (probe?.ok && typeof probe.webSocketDebuggerUrl === "string") {
          const wsUrl = new URL(probe.webSocketDebuggerUrl);
          active = { port: debugPort, wsPath: wsUrl.pathname };
          cdp = probe;
          break;
        }
        lastErr = probe?.error || lastErr;
        if (Date.now() >= deadline) break;
        await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
      }
      if (!active || !cdp?.ok) {
        throw new Error(`CHROME_CDP_FAILED:${lastErr}`);
      }
      await writeFile(
        path.join(userDataDir, "DevToolsActivePort"),
        `${active.port}\n${active.wsPath}\n`,
        { encoding: "utf8", mode: 0o600 },
      ).catch(() => {});
    }
    let windowSink = null;
    if (mode === "background" || mode === "headful") {
      const sinkFn = deps.sinkWindowToBottom || sinkWindowToBottom;
      // Best-effort Z-order bottom sink on Windows; never fall back to negative offscreen coords.
      windowSink = await sinkFn(pid).catch((err) => ({ sunk: false, reason: err?.message || "sink_failed" }));
    }
    return {
      pid,
      creationDate: info.creationDate,
      executablePath: info.executablePath,
      actualDebugPort: active.port,
      wsPath: active.wsPath,
      userDataDir,
      ...(windowSink ? { windowSink } : {}),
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
