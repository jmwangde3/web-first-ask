import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../bin/wfa.js", import.meta.url));

function runDoctor(env) {
  return spawnSync(process.execPath, [bin, "doctor"], {
    env: { ...process.env, NODE_OPTIONS: "", ...env },
    encoding: "utf8",
    timeout: 60000,
  });
}

// R34/W7: `wfa doctor` must warn — not fail — when ask-bridge is missing;
// only legacy `wfa ask` needs it, `wfa cdp` / `wfa broker` do not.
test("doctor warns instead of failing when ask-bridge is missing", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r34-doctor-missing-"));
  const configHome = await mkdtemp(path.join(os.tmpdir(), "wfa-r34-doctor-config-"));
  try {
    const run = runDoctor({
      WFA_HOME: home,
      XDG_CONFIG_HOME: configHome,
      ASK_BRIDGE_BIN: path.join(home, "no-such-ask-bridge"),
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Node\.js: .* OK/);
    // R35/W7: the missing-binary line was reworded (downgrade wording
    // now matches the outdated line: optional, not required by wfa cdp).
    assert.match(run.stdout, /ask-bridge: not installed \(optional; not required by wfa cdp\)/);
    assert.match(run.stdout, /Warning: ask-bridge is not installed, so legacy `wfa ask` is unavailable/);
    // The other checks still report: data dir, store probe, Chrome profile.
    assert.match(run.stdout, /Data directory: /);
    assert.match(run.stdout, /Store writes: .* overwrite, .* rename/);
    assert.match(run.stdout, /Chrome startup profile: /);
    assert.doesNotMatch(run.stderr, /ASK_BRIDGE_NOT_FOUND/);
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(configHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// R34/W7: when ask-bridge exists, doctor behaves exactly as before.
test("doctor reports the ask-bridge version when it is installed", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r34-doctor-present-"));
  const configHome = await mkdtemp(path.join(os.tmpdir(), "wfa-r34-doctor-config-"));
  try {
    const fakeName = process.platform === "win32" ? "ask-bridge.cmd" : "ask-bridge";
    const fake = path.join(home, fakeName);
    // Answers the three probes checkAskBridge makes: --version, --help
    // (must mention --backend), and --backend browser batch --help (must
    // mention batch plus --input/--concurrency/--output-dir).
    const script = process.platform === "win32"
      ? "@echo off\r\n"
        + "if \"%~1\"==\"--version\" (echo ask-bridge 9.9.9-test & exit /b 0)\r\n"
        + "if \"%~1\"==\"--help\" (echo Usage: ask-bridge [--backend browser] & exit /b 0)\r\n"
        + "echo batch --input --concurrency --output-dir\r\n"
        + "exit /b 0\r\n"
      : "#!/bin/sh\n"
        + "if [ \"$1\" = \"--version\" ]; then echo \"ask-bridge 9.9.9-test\"; exit 0; fi\n"
        + "if [ \"$1\" = \"--help\" ]; then echo \"Usage: ask-bridge [--backend browser]\"; exit 0; fi\n"
        + "echo \"batch --input --concurrency --output-dir\"\n"
        + "exit 0\n";
    await writeFile(fake, script, "utf8");
    if (process.platform !== "win32") await chmod(fake, 0o755);
    const run = runDoctor({
      WFA_HOME: home,
      XDG_CONFIG_HOME: configHome,
      ASK_BRIDGE_BIN: fake,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /ask-bridge: ask-bridge 9\.9\.9-test/);
    assert.match(run.stdout, /Batch command: available/);
    assert.doesNotMatch(run.stdout, /not installed/);
    assert.match(run.stdout, /Store writes: .* overwrite, .* rename/);
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(configHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
