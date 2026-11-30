import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { startBroker } from "../src/broker/server.js";
import { recordCommit, hashPrompt } from "../src/broker/journal.js";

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

test("cdp ask routes through ensureBroker -> createTurn -> waitForTurn with real broker and preserves flags", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-cdp-broker-"));
  let server;
  t.after(async () => {
    await server?.close();
    await rm(home, { recursive: true, force: true });
  });

  const seenTurns = [];
  const stdout = createMockStream();
  const stderr = createMockStream();

  const res = await runCdpCommand(
    [
      "ask",
      "--provider", "chatgpt",
      "--prompt", "hello broker",
      "--conversation-id", "conv-alpha",
      "--mode", "visible",
      "--timeout", "45",
      "--settle", "1500",
      "--min-interval", "0",
      "--request-id", "cdp-req-1",
      "--json",
    ],
    {
      home,
      stdout,
      stderr,
      spawnBroker: async () => {
        server = await startBroker({
          home,
          mode: "off",
          idleTimeoutMs: 5000,
          runner: {
            run: async (turn) => {
              seenTurns.push(turn);
              return { status: "completed", text: "brokered answer", reason: "completed" };
            },
          },
        });
      },
    },
  );

  assert.equal(res.code, 0);
  assert.equal(seenTurns.length, 1);
  assert.equal(seenTurns[0].provider, "chatgpt");
  assert.equal(seenTurns[0].conversationId, "conv-alpha");
  assert.equal(seenTurns[0].mode, "visible");
  assert.equal(seenTurns[0].requestId, "cdp-req-1");
  assert.equal(seenTurns[0].settleMs, 1500);
  assert.equal(seenTurns[0].hardTimeoutMs, 45000);
  assert.equal(seenTurns[0].stallTimeoutMs, 45000);
  assert.equal(seenTurns[0].minIntervalMs, 0);

  const parsed = JSON.parse(stdout.output);
  assert.equal(parsed.status, "completed");
  assert.equal(parsed.text, "brokered answer");
  assert.equal(parsed.conversationId, "conv-alpha");
});

test("cdp ask with existing orphan returns 409 previously_submitted_uncertain without running and enforces requestId idempotency/conflict", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-cdp-idem-"));
  let runnerCalls = 0;
  const server = await startBroker({
    home,
    mode: "tray",
    runner: {
      run: async () => {
        runnerCalls += 1;
        return { status: "completed", text: `answer-${runnerCalls}` };
      },
    },
  });
  t.after(async () => {
    await server.close();
    await rm(home, { recursive: true, force: true });
  });

  await recordCommit(home, {
    turnId: "orphan-1",
    provider: "gemini",
    promptSha256: hashPrompt("duplicate risky prompt"),
  });

  // Same prompt with unresolved orphan journal -> 409 previously_submitted_uncertain
  const orphanOut = createMockStream();
  const r0 = await runCdpCommand(
    ["ask", "--provider", "gemini", "--prompt", "duplicate risky prompt", "--json"],
    { home, stdout: orphanOut, stderr: createMockStream() },
  );
  assert.equal(r0.code, 1);
  const parsedOrphan = JSON.parse(orphanOut.output);
  assert.equal(parsedOrphan.error, "previously_submitted_uncertain");
  assert.equal(parsedOrphan.status, 409);
  assert.equal(runnerCalls, 0);

  // Explicit --request-id replays idempotently
  const r1 = await runCdpCommand(
    ["ask", "--provider", "gemini", "--prompt", "idem prompt", "--request-id", "cdp-idem-1", "--json"],
    { home, stdout: createMockStream(), stderr: createMockStream() },
  );
  const r2 = await runCdpCommand(
    ["ask", "--provider", "gemini", "--prompt", "idem prompt", "--request-id", "cdp-idem-1", "--json"],
    { home, stdout: createMockStream(), stderr: createMockStream() },
  );
  assert.equal(r1.code, 0);
  assert.equal(r2.code, 0);
  assert.equal(r1.result.id, r2.result.id);
  assert.equal(runnerCalls, 1);

  // Same --request-id with different prompt -> 409 REQUEST_ID_CONFLICT
  const conflictOut = createMockStream();
  const r3 = await runCdpCommand(
    ["ask", "--provider", "gemini", "--prompt", "other prompt", "--request-id", "cdp-idem-1", "--json"],
    { home, stdout: conflictOut, stderr: createMockStream() },
  );
  assert.equal(r3.code, 1);
  const parsedConflict = JSON.parse(conflictOut.output);
  assert.equal(parsedConflict.error, "REQUEST_ID_CONFLICT");
  assert.equal(parsedConflict.status, 409);
  assert.equal(runnerCalls, 1);
});

test("cdp ask serializes same-provider turns (round 61, D17) while running different providers in parallel", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-cdp-parallel-"));
  let currentActive = 0;
  let maxObservedActive = 0;

  const server = await startBroker({
    home,
    mode: "tray",
    runner: {
      run: async (turn) => {
        currentActive += 1;
        maxObservedActive = Math.max(maxObservedActive, currentActive);
        await new Promise((r) => setTimeout(r, 40));
        currentActive -= 1;
        return { status: "completed", text: `ok:${turn.conversationId}` };
      },
    },
  });
  t.after(async () => {
    await server.close();
    await rm(home, { recursive: true, force: true });
  });

  const ask = (provider, prompt, conversationId) => runCdpCommand(
    ["ask", "--provider", provider, "--prompt", prompt, "--conversation-id", conversationId, "--json"],
    { home, stdout: createMockStream(), stderr: createMockStream() },
  );

  // Round 61 (D17): at most ONE in-flight turn per provider (the repo
  // AGENTS.md phase-one rule, now enforced by the scheduler defaults).
  // Two distinct chatgpt conversations no longer run in parallel — the
  // second queues and drains after the first — but both still complete.
  const [r1, r2] = await Promise.all([
    ask("chatgpt", "p1", "c1"),
    ask("chatgpt", "p2", "c2"),
  ]);

  assert.equal(r1.code, 0);
  assert.equal(r2.code, 0);
  assert.equal(maxObservedActive, 1, "same-provider turns must serialize (round 61, D17)");

  // Different providers still run in parallel (at most two across providers).
  maxObservedActive = 0;
  const [r3, r4] = await Promise.all([
    ask("chatgpt", "p3", "c3"),
    ask("gemini", "p4", "g1"),
  ]);
  assert.equal(r3.code, 0);
  assert.equal(r4.code, 0);
  assert.equal(maxObservedActive, 2, "different providers should run in parallel");
});
