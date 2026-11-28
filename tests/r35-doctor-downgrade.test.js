import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkAskBridge } from "../src/ask-bridge.js";

const bin = fileURLToPath(new URL("../bin/wfa.js", import.meta.url));

// ---------------------------------------------------------------------------
// R35/W7 — doctor downgrades an outdated ask-bridge exactly like a
// missing one (user decision 2026-11-29: downgrade, do NOT remove the
// check). NODE_VERSION still fails hard. The outdated line carries the
// probed version (checkAskBridge attaches it to the error) and never
// prints "Batch command: available".
//
// R35/item 4 — Windows spawn EINVAL: Node's spawn() cannot execute a
// .cmd / .bat file without a shell, so the r34 "installed" test's
// ask-bridge.cmd mock failed on Windows with spawn EINVAL. That is a
// real product gap (an npm-installed ask-bridge on Windows IS a .cmd
// shim), fixed in runProcess / spawnDetached by switching the shell on
// for .cmd / .bat commands on win32 only. The r34 installed test is the
// Windows regression test for it; it cannot be exercised on Linux
// (the shell branch is platform-gated), so there is no Linux test for
// the shell switch itself — only the behaviour it enables (outdated
// downgrade) is tested here with shell-script fakes.
// ---------------------------------------------------------------------------

function runDoctor(env) {
  return spawnSync(process.execPath, [bin, "doctor"], {
    env: { ...process.env, NODE_OPTIONS: "", ...env },
    encoding: "utf8",
    timeout: 60000,
  });
}

async function writeFake(t, dir, script) {
  const fakeName = process.platform === "win32" ? "ask-bridge.cmd" : "ask-bridge";
  const fake = path.join(dir, fakeName);
  await writeFile(fake, script, "utf8");
  if (process.platform !== "win32") await chmod(fake, 0o755);
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return fake;
}

function fakeScript({ version = "ask-bridge 9.9.9-test", help = "Usage: ask-bridge", batch = "batch --input --concurrency --output-dir" } = {}) {
  if (process.platform === "win32") {
    return "@echo off\r\n"
      + `if "%~1"=="--version" (echo ${version} & exit /b 0)\r\n`
      + `if "%~1"=="--help" (echo ${help} & exit /b 0)\r\n`
      + `echo ${batch}\r\n`
      + "exit /b 0\r\n";
  }
  return "#!/bin/sh\n"
    + `if [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\n`
    + `if [ "$1" = "--help" ]; then echo "${help}"; exit 0; fi\n`
    + `echo "${batch}"\n`
    + "exit 0\n";
}

test("R35/W7 checkAskBridge attaches the probed version to outdated errors", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r35-w7-version-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  // --help without --backend: BACKEND_UNAVAILABLE, version attached.
  const fake = await writeFake(t, home, fakeScript({ help: "Usage: ask-bridge (no backend flag)" }));
  await assert.rejects(
    () => checkAskBridge({ askBridgePath: fake }),
    (err) => {
      assert.equal(err?.code, "ASK_BRIDGE_BACKEND_UNAVAILABLE");
      assert.equal(err?.version, "ask-bridge 9.9.9-test");
      return true;
    },
  );
});

test("R35/W7 checkAskBridge attaches the probed version to batch-interface errors", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r35-w7-batch-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  // --help mentions --backend but the batch help lacks --output-dir.
  const fake = await writeFake(t, home, fakeScript({
    help: "Usage: ask-bridge [--backend browser]",
    batch: "batch --input --concurrency",
  }));
  await assert.rejects(
    () => checkAskBridge({ askBridgePath: fake }),
    (err) => {
      assert.equal(err?.code, "ASK_BRIDGE_BATCH_UNAVAILABLE");
      assert.equal(err?.version, "ask-bridge 9.9.9-test");
      return true;
    },
  );
});

test("R35/W7 doctor warns (exit 0) for an outdated ask-bridge missing --backend", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r35-w7-doctor-old-"));
  const configHome = await mkdtemp(path.join(os.tmpdir(), "wfa-r35-w7-config-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  t.after(() => rm(configHome, { recursive: true, force: true }));
  const fake = await writeFake(t, home, fakeScript({ help: "Usage: ask-bridge (no backend flag)" }));
  const run = runDoctor({
    WFA_HOME: home,
    XDG_CONFIG_HOME: configHome,
    ASK_BRIDGE_BIN: fake,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Node\.js: .* OK/);
  assert.match(run.stdout, /ask-bridge: ask-bridge 9\.9\.9-test \(outdated legacy binary; ignored by wfa cdp\)/);
  assert.match(run.stdout, /Warning: ask-bridge is outdated, so legacy `wfa ask` is unavailable/);
  assert.doesNotMatch(run.stdout, /Batch command: available/);
  assert.match(run.stdout, /Data directory: /);
  assert.match(run.stdout, /Store writes: .* overwrite, .* rename/);
  assert.match(run.stdout, /Chrome startup profile: /);
});

test("R35/W7 doctor warns (exit 0) for an outdated ask-bridge missing the batch interface", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r35-w7-doctor-batch-"));
  const configHome = await mkdtemp(path.join(os.tmpdir(), "wfa-r35-w7-config2-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  t.after(() => rm(configHome, { recursive: true, force: true }));
  const fake = await writeFake(t, home, fakeScript({
    help: "Usage: ask-bridge [--backend browser]",
    batch: "batch --input --concurrency",
  }));
  const run = runDoctor({
    WFA_HOME: home,
    XDG_CONFIG_HOME: configHome,
    ASK_BRIDGE_BIN: fake,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /ask-bridge: ask-bridge 9\.9\.9-test \(outdated legacy binary; ignored by wfa cdp\)/);
  assert.match(run.stdout, /Warning: ask-bridge is outdated, so legacy `wfa ask` is unavailable/);
  assert.doesNotMatch(run.stdout, /Batch command: available/);
});

test("R35/W7 doctor still reports a current ask-bridge with Batch command available", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r35-w7-doctor-ok-"));
  const configHome = await mkdtemp(path.join(os.tmpdir(), "wfa-r35-w7-config3-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  t.after(() => rm(configHome, { recursive: true, force: true }));
  const fake = await writeFake(t, home, fakeScript({
    help: "Usage: ask-bridge [--backend browser]",
  }));
  const run = runDoctor({
    WFA_HOME: home,
    XDG_CONFIG_HOME: configHome,
    ASK_BRIDGE_BIN: fake,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /ask-bridge: ask-bridge 9\.9\.9-test/);
  assert.match(run.stdout, /Batch command: available/);
  assert.doesNotMatch(run.stdout, /Warning: ask-bridge is/);
  assert.doesNotMatch(run.stdout, /outdated/);
});
