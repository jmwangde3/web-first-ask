import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { launchChrome } from "../src/browser/launch.js";

async function fixture(t) {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "wfa-launch-identity-"));
  t.after(() => rm(profileDir, { recursive: true, force: true }));
  const executablePath = path.resolve("fake-chrome.exe");
  const pid = 43210;
  const info = { pid, creationDate: "2026-12-02T00:00:00.000Z", executablePath,
    commandLine: `"${executablePath}" --user-data-dir="${profileDir}"` };
  const active = { port: 39123, wsPath: "/devtools/browser/fixture" };
  const endpoint = { ok: true, webSocketDebuggerUrl: `ws://127.0.0.1:${active.port}${active.wsPath}` };
  const kills = [];
  const deps = {
    resolveChromeExecutable: async () => executablePath,
    spawn: () => {
      const child = new EventEmitter();
      child.pid = pid;
      child.unref = () => {};
      queueMicrotask(() => child.emit("spawn"));
      return child;
    },
    queryProcess: async () => info,
    readDevToolsActivePort: async () => active,
    cdpProbe: async () => endpoint,
    getListeningPid: async () => pid,
    terminateProcessAndWait: async (...args) => { kills.push(args); },
  };
  return { deps, info, active, endpoint, pid, profileDir, kills,
    launch: () => launchChrome({ profileDir, mode: "background", deps }) };
}

async function rejected(f, reason) {
  await assert.rejects(f.launch(), (err) => err.code === "CHROME_START_FAILED" && err.cause?.message === reason);
  assert.deepEqual(f.kills, [], "identity conflict must preserve the process");
}

test("cold launch refuses a successful probe for a different browser endpoint", async (t) => {
  const f = await fixture(t);
  f.deps.cdpProbe = async () => ({ ...f.endpoint, webSocketDebuggerUrl: "ws://127.0.0.1:39123/devtools/browser/other" });
  await rejected(f, "CHROME_CDP_ENDPOINT_MISMATCH");
});

test("cold launch refuses unknown or conflicting listener ownership", async (t) => {
  for (const owner of [null, 43211]) {
    const f = await fixture(t);
    f.deps.getListeningPid = async () => owner;
    await rejected(f, "CHROME_PORT_OWNER_MISMATCH");
  }
});

test("cold launch refuses mismatching profile or executable metadata", async (t) => {
  for (const change of [{ commandLine: "chrome --user-data-dir=other" }, { executablePath: path.resolve("other.exe") }]) {
    const f = await fixture(t);
    f.deps.queryProcess = async () => ({ ...f.info, ...change });
    await rejected(f, "CHROME_PROCESS_IDENTITY_MISMATCH");
  }
});

test("cold launch refuses a changed process creation timestamp before accepting the endpoint", async (t) => {
  const f = await fixture(t);
  let queries = 0;
  f.deps.queryProcess = async () => ++queries === 1 ? f.info : { ...f.info, creationDate: "2026-12-02T00:01:00.000Z" };
  await rejected(f, "CHROME_PROCESS_IDENTITY_CHANGED");
});

test("cold launch ordinary failure uses identity-guarded termination", async (t) => {
  const f = await fixture(t);
  f.deps.cdpProbe = async () => ({ ok: false, error: "CDP_UNREACHABLE" });
  await assert.rejects(f.launch(), { code: "CHROME_START_FAILED" });
  assert.deepEqual(f.kills, [[f.pid, { expectedCreationDate: f.info.creationDate, profileDir: f.profileDir }]]);
});

test("cold launch accepts a matching process and endpoint", async (t) => {
  const f = await fixture(t);
  const launched = await f.launch();
  assert.deepEqual(launched, { pid: f.pid, creationDate: f.info.creationDate,
    executablePath: f.info.executablePath, actualDebugPort: f.active.port,
    wsPath: f.active.wsPath, userDataDir: f.profileDir });
  assert.deepEqual(f.kills, []);
});
