import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { startBroker } from "../src/broker/server.js";

function createMockStream() {
  let content = "";
  return {
    write: (chunk) => {
      content += chunk;
      return true;
    },
    get output() {
      return content;
    },
  };
}

// Round 27, item 2: the ask result assembly in handleAsk dropped the
// turn's conversationUrl, so --no-cleanup / --conversation-id results
// came back with conversationUrl null even though the engine knew the
// session URL. The broker chain (runner -> server finish -> turn
// record -> waitForTurn) already carries it; these tests drive the full
// CLI path with a stub runner and assert the JSON result records it.
async function runAskWithRunner(t, home, argv, runner) {
  let server;
  t.after(async () => {
    await server?.close();
    await rm(home, { recursive: true, force: true });
  });
  const stdout = createMockStream();
  const stderr = createMockStream();
  const res = await runCdpCommand(argv, {
    home,
    stdout,
    stderr,
    spawnBroker: async () => {
      server = await startBroker({
        home,
        mode: "off",
        idleTimeoutMs: 5000,
        runner: { run: runner },
      });
    },
  });
  return { res, stdout, stderr };
}

test("r27 retention: --no-cleanup ask result records conversationUrl", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r27-nocleanup-"));
  const sessionUrl = "https://chatgpt.com/c/6b0a2e66-1111-2222-3333-444455556666";
  const { res, stdout } = await runAskWithRunner(t, home, [
    "ask",
    "--provider", "chatgpt",
    "--prompt", "retention probe",
    "--no-cleanup",
    "--no-stage",
    "--timeout", "30",
    "--min-interval", "0",
    "--request-id", "r27-nocleanup-1",
    "--json",
  ], async () => ({
    status: "completed",
    text: "retained answer",
    reason: "completed",
    conversationUrl: sessionUrl,
  }));

  assert.equal(res.code, 0);
  const parsed = JSON.parse(stdout.output);
  assert.equal(parsed.status, "completed");
  assert.equal(parsed.conversationUrl, sessionUrl);
  // --no-cleanup keeps the session: no auto-delete outcome is recorded.
  assert.equal(parsed.cleanup, undefined);
});

test("r27 retention: --conversation-id ask result records conversationUrl matching the named conversation", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r27-named-"));
  const { res, stdout } = await runAskWithRunner(t, home, [
    "ask",
    "--provider", "chatgpt",
    "--prompt", "named retention probe",
    "--conversation-id", "r27-named",
    "--no-stage",
    "--timeout", "30",
    "--min-interval", "0",
    "--request-id", "r27-named-1",
    "--json",
  ], async (turn) => ({
    status: "completed",
    text: "named answer",
    reason: "completed",
    conversationUrl: `https://chatgpt.com/c/${turn.conversationId}`,
  }));

  assert.equal(res.code, 0);
  const parsed = JSON.parse(stdout.output);
  assert.equal(parsed.status, "completed");
  assert.equal(parsed.conversationId, "r27-named");
  assert.equal(parsed.conversationUrl, "https://chatgpt.com/c/r27-named");
  assert.ok(parsed.conversationUrl.endsWith(parsed.conversationId),
    "conversationUrl must be the URL of the named conversation");
  // Named sessions are always kept: no auto-delete outcome is recorded.
  assert.equal(parsed.cleanup, undefined);
});

test("r27 retention: ask that never submitted records conversationUrl null, never fabricated", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r27-unsubmitted-"));
  const { res, stdout } = await runAskWithRunner(t, home, [
    "ask",
    "--provider", "chatgpt",
    "--prompt", "unsubmitted probe",
    "--no-stage",
    "--timeout", "30",
    "--min-interval", "0",
    "--request-id", "r27-unsubmitted-1",
    "--json",
  ], async () => ({
    status: "failed",
    text: "",
    reason: "login_required",
    // No conversationUrl: the session URL was never established.
  }));

  assert.equal(res.code, 1);
  const parsed = JSON.parse(stdout.output);
  assert.equal(parsed.status, "failed");
  assert.equal(parsed.conversationUrl, null);
});
