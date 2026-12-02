
import { spawn } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { getListeningPid, matchCommandLineUserDataDir, normalizeFsPath, queryProcess, resolveChromeExecutable, terminateProcessAndWait } from "./proc.js";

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

// The active-port file and the live endpoint must identify the same browser.
// A successful /json/version response alone is not proof of this identity.
export function endpointMatches(active, cdp) {
  if (!cdp?.ok || typeof cdp.webSocketDebuggerUrl !== "string") return false;
  try {
    const url = new URL(cdp.webSocketDebuggerUrl);
    return url.protocol === "ws:" && ["127.0.0.1", "localhost"].includes(url.hostname) &&
      Number(url.port) === active.port && /^\/devtools\/browser\/[^/\s]+$/.test(active.wsPath) &&
      url.pathname === active.wsPath && !url.search && !url.hash && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function buildChromeArgs({ userDataDir, mode = "headless" } = {}) {
  const args = [
    `--user-data-dir=${userDataDir}`,
    // WFA needs CDP for its current browser driver. This is an explicit
    // automation/debugging session, not a stealth mode: do not spoof
    // navigator.webdriver or browser fingerprints to conceal it.
    "--remote-debugging-port=0",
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
    // Do not disable Chrome's normal background throttling or automation
    // indicators. Background mode is best-effort; use visible mode when a
    // provider requires an active foreground session. Never compensate by
    // spoofing browser signals or bypassing a provider challenge.
    // Suppress the "Chrome didn't shut down correctly" crash-restore bubble.
    // Both switches are kept: Chrome silently ignores unknown/inapplicable ones,
    // so this is a zero-risk fallback across builds (verified on this machine).
    "--disable-session-crashed-bubble",
    "--hide-crash-restore-bubble",
    // WebRTC must not leak the real/local IP via non-proxied UDP candidates.
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  ];
  if (mode === "headless") args.push("--headless=new");
  // D19: suppress Chrome's automatic startup window in off-screen modes.
  // WFA creates its first page through CDP with background:true, so Chrome's
  // startup UI cannot take the foreground before the background target exists.
  // This does not disable normal background throttling or hide automation.
  if (mode === "background" || mode === "headful") args.push("--no-startup-window");
  // Background mode remains a normal, non-minimized window. The review
  // fixture showed that both minimized and off-screen windows can report
  // document.visibilityState="hidden"; it did not reproduce a 0x0 control.
  // A prior live ChatGPT observation correlated minimization with a failed
  // photo-menu interaction, so WFA no longer minimizes the window. Keeping
  // it off-screen does NOT make the page visibilityState="visible".
  if (mode === "background") args.push("--window-size=1440,1200", "--window-position=-2000,-2000");
  if (mode === "headful") args.push("--window-size=1440,1200", "--window-position=-2000,-2000");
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
  const getListeningPidFn = deps.getListeningPid || getListeningPid;
  const terminateProcessFn = deps.terminateProcessAndWait || terminateProcessAndWait;
  const executable = await resolveExecutable(chromePath);
  const userDataDir = path.resolve(profileDir);
  await mkdir(userDataDir, { recursive: true });
  // Avoid accepting an old port file from a previously terminated Chrome.
  await rm(path.join(userDataDir, "DevToolsActivePort"), { force: true });
  const args = buildChromeArgs({ userDataDir, mode });

  let child;
  let pid = null;
  let verifiedProcess = null;
  const processMatches = (info) => Number.isFinite(Date.parse(info?.creationDate)) &&
    normalizeFsPath(info?.executablePath) === normalizeFsPath(executable) &&
    matchCommandLineUserDataDir(info?.commandLine, userDataDir) === "match";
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
    if (!processMatches(info)) throw new Error("CHROME_PROCESS_IDENTITY_MISMATCH");
    verifiedProcess = info;
    const active = await readActivePortFn(userDataDir, { timeoutMs: Math.max(0, deadline - Date.now()) });
    if (!active) throw new Error("CHROME_ACTIVE_PORT_TIMEOUT");
    const cdp = await cdpProbeFn(active.port);
    if (!cdp.ok) throw new Error(`CHROME_CDP_FAILED:${cdp.error}`);
    // Conflicting ownership is not an ordinary startup failure. Preserve
    // the browser and launching lock for explicit recovery rather than kill.
    if (!endpointMatches(active, cdp)) {
      verifiedProcess = null;
      throw new Error("CHROME_CDP_ENDPOINT_MISMATCH");
    }
    // An unavailable or contradictory ownership probe is not permission to
    // terminate. Disarm cleanup before checking listener/process identity.
    verifiedProcess = null;
    if (await getListeningPidFn(active.port) !== pid) throw new Error("CHROME_PORT_OWNER_MISMATCH");
    const current = await queryProcessFn(pid);
    if (!processMatches(current) || current.creationDate !== info.creationDate) {
      throw new Error("CHROME_PROCESS_IDENTITY_CHANGED");
    }
    return {
      pid,
      creationDate: info.creationDate,
      executablePath: info.executablePath,
      actualDebugPort: active.port,
      wsPath: active.wsPath,
      userDataDir,
    };
  } catch (cause) {
    if (verifiedProcess && Number.isSafeInteger(pid) && pid > 0) {
      await terminateProcessFn(pid, { expectedCreationDate: verifiedProcess.creationDate, profileDir: userDataDir }).catch(() => {});
    }
    const error = new Error(`Chrome startup failed: ${cause?.message ?? String(cause)}`, { cause });
    error.code = "CHROME_START_FAILED";
    throw error;
  }
}
