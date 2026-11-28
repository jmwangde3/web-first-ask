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

// Round 29, item 1: the --no-wait submission handle in handleAsk dropped
// the turn's conversationUrl. The engine already publishes it with the
// submission signal (onProgress carries conversationUrl in the same patch
// as sendCommittedAt; the broker merges it into the turn record), so
// waitForSubmission's turn already carries it — the handle just never
// copied it. These tests drive the full CLI path with a stub runner that
// mimics the real engine: publish conversationUrl + sendCommittedAt via
// onProgress, then keep "generating" for a while, so the CLI must return
// via --no-wait while the turn is still running — proving the URL came
// from the submission-time record, not from the finish-time merge.
async function runAskNoWait(t, home, argv, runner) {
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

// Stub runner shaped like the real engine: publish the submission signal
// (URL + sendCommittedAt in one patch), then delay completion so the
// --no-wait caller returns while the turn is still running.
function delayedRunner({ conversationUrl, delayMs = 800 }) {
  return async (_turn, _signal, { onProgress }) => {
    await onProgress({
      conversationUrl,
      targetId: "r29-work",
      sendCommittedAt: Date.now(),
    });
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return {
      status: "completed",
      text: "late answer",
      reason: "completed",
      ...(typeof conversationUrl === "string" && conversationUrl
        ? { conversationUrl }
        : {}),
    };
  };
}

test("r29 no-wait: named conversation handle records the real session URL", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r29-nowait-named-"));
  const sessionUrl = "https://chatgpt.com/c/r29-named";
  const { res, stdout } = await runAskNoWait(t, home, [
    "ask",
    "--provider", "chatgpt",
    "--prompt", "no-wait named probe",
    "--conversation-id", "r29-named",
    "--no-wait",
    "--no-stage",
    "--timeout", "30",
    "--min-interval", "0",
    "--request-id", "r29-nowait-named-1",
    "--json",
  ], delayedRunner({ conversationUrl: sessionUrl }));

  assert.equal(res.code, 0);
  const parsed = JSON.parse(stdout.output);
  assert.equal(parsed.conversationUrl, sessionUrl);
  // Returned while the turn was still running: the URL came from the
  // submission-time record, not from the finish-time merge.
  assert.equal(parsed.state, "running");
  assert.equal(parsed.poll, `wfa read --task-id ${parsed.id}`);
  assert.equal(parsed.provider, "chatgpt");
});

test("r29 no-wait: new conversation handle records the landing URL (the /c/ URL only lands after completion)", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r29-nowait-new-"));
  const { res, stdout } = await runAskNoWait(t, home, [
    "ask",
    "--provider", "chatgpt",
    "--prompt", "no-wait new conversation probe",
    "--no-wait",
    "--no-stage",
    "--timeout", "30",
    "--min-interval", "0",
    "--request-id", "r29-nowait-new-1",
    "--json",
  ], delayedRunner({ conversationUrl: "https://chatgpt.com/" }));

  assert.equal(res.code, 0);
  const parsed = JSON.parse(stdout.output);
  // At submit time the engine only knows the adapter landing URL; the
  // real /c/<id> URL is published after completion. The handle must
  // record what was actually known, not wait for or invent the /c/ URL.
  assert.equal(parsed.conversationUrl, "https://chatgpt.com/");
  assert.equal(parsed.state, "running");
});

test("r29 no-wait: unknown conversationUrl records null, never fabricated", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r29-nowait-unknown-"));
  const { res, stdout } = await runAskNoWait(t, home, [
    "ask",
    "--provider", "chatgpt",
    "--prompt", "no-wait unknown URL probe",
    "--no-wait",
    "--no-stage",
    "--timeout", "30",
    "--min-interval", "0",
    "--request-id", "r29-nowait-unknown-1",
    "--json",
  ], delayedRunner({ conversationUrl: "" }));

  assert.equal(res.code, 0);
  const parsed = JSON.parse(stdout.output);
  assert.equal(parsed.conversationUrl, null);
  assert.equal(parsed.state, "running");
});
