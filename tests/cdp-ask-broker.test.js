import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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

test("D3 r3: cdp ask --file forwards an image classified into expanded.images", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-cdp-image-"));
  t.after(async () => { await rm(home, { recursive: true, force: true }); });
  const image = path.join(home, "probe.png");
  await writeFile(image, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  let captured = null;
  const stdout = createMockStream();
  const res = await runCdpCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "inspect image", "--file", image, "--json"],
    {
      home,
      stdout,
      stderr: createMockStream(),
      ensureBroker: async () => ({ instanceId: "mock", pid: 1, port: 5050, host: "127.0.0.1", token: "token" }),
      createTurn: async (_record, payload) => {
        captured = payload;
        return { status: 202, json: { id: "image-turn" } };
      },
      waitForTurn: async () => ({
        id: "image-turn", state: "completed", provider: "chatgpt", text: "image received",
        reason: "completed", evidence: null, sendCommittedAt: null,
        startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
      }),
    },
  );
  assert.equal(res.code, 0);
  assert.deepEqual(captured.files, [image]);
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

test("cdp ask allows same-provider parallel execution for different conversations while serializing same conversation", async (t) => {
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

  const [r1, r2] = await Promise.all([
    runCdpCommand(["ask", "--provider", "chatgpt", "--prompt", "p1", "--conversation-id", "c1", "--json"], {
      home,
      stdout: createMockStream(),
      stderr: createMockStream(),
    }),
    runCdpCommand(["ask", "--provider", "chatgpt", "--prompt", "p2", "--conversation-id", "c2", "--json"], {
      home,
      stdout: createMockStream(),
      stderr: createMockStream(),
    }),
  ]);

  assert.equal(r1.code, 0);
  assert.equal(r2.code, 0);
  assert.equal(maxObservedActive, 2, "two distinct chatgpt conversations should run in parallel");
});

test("cdp ask requires a fresh --code-task per code-changing turn and never auto-packages named follow-ups", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-cdp-code-task-freshness-"));
  t.after(async () => { await rm(home, { recursive: true, force: true }); });

  const heads = ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"];
  const prepared = [];
  const payloads = [];
  let turnNumber = 0;
  const prepareCodeTask = async () => {
    const head = heads[prepared.length];
    const archiveFile = path.join(home, `snapshot-${prepared.length + 1}.txt`);
    prepared.push({ head, archiveFile });
    return {
      archiveFile,
      archiveName: path.basename(archiveFile),
      format: "text",
      head,
      branch: "main",
      dirty: false,
      stats: { files: 3, textBytes: 120 },
    };
  };

  const invoke = async ({ codeTask = false, prompt }) => {
    const stdout = createMockStream();
    const stderr = createMockStream();
    const args = [
      "ask", "--provider", "chatgpt", "--prompt", prompt,
      "--conversation-id", "same-code-thread", "--no-stage",
    ];
    if (codeTask) args.push("--code-task");
    const result = await runCdpCommand(args, {
      home,
      stdout,
      stderr,
      ensureBroker: async () => ({ host: "127.0.0.1", port: 5050, token: "test-token" }),
      createTurn: async (_record, payload) => {
        payloads.push(payload);
        turnNumber += 1;
        return {
          status: 202,
          json: { id: `cdp-code-task-${turnNumber}`, state: "accepted", sendCommittedAt: 1700000000000 + turnNumber },
        };
      },
      waitForTurn: async ({ turnId }) => ({
        id: turnId,
        provider: "chatgpt",
        conversationId: "same-code-thread",
        state: "completed",
        text: "ok",
        sendCommittedAt: 1700000000000 + turnNumber,
      }),
      maybeRepoFallback: async () => ({ attempted: false, detected: false }),
      prepareCodeTask,
      buildCodeTaskInstructions: ({ head }) => `snapshot-head=${head}`,
      codeTaskVerification: () => "local-agent-verification",
    });
    return { result, stdout, stderr };
  };

  const first = await invoke({ codeTask: true, prompt: "Implement the first code change" });
  assert.equal(first.result.code, 0);
  assert.doesNotMatch(first.stderr.output, /code-task reminder/);

  const discussion = await invoke({ prompt: "Clarify the previous explanation; do not change code" });
  assert.equal(discussion.result.code, 0);
  assert.match(discussion.stderr.output, /no repository snapshot is attached to this turn/);
  assert.match(discussion.stderr.output, /after local HEAD changes/);

  const incremental = await invoke({ codeTask: true, prompt: "Apply the incremental repair after the local commit" });
  assert.equal(incremental.result.code, 0);
  assert.doesNotMatch(incremental.stderr.output, /code-task reminder/);

  assert.equal(prepared.length, 2, "only the two explicit code-task invocations package the repository");
  assert.notEqual(prepared[0].head, prepared[1].head, "the incremental repair receives a fresh snapshot for the new HEAD");
  assert.equal(payloads.length, 3);
  assert.deepEqual(payloads.map((payload) => payload.conversationId), [
    "same-code-thread", "same-code-thread", "same-code-thread",
  ]);
  assert.deepEqual(payloads[0].files, [prepared[0].archiveFile]);
  assert.equal(payloads[1].files, undefined, "pure discussion does not trigger an implicit upload");
  assert.deepEqual(payloads[2].files, [prepared[1].archiveFile]);
  assert.match(payloads[0].prompt, /snapshot-head=aaaaaaaaaaaa/);
  assert.doesNotMatch(payloads[1].prompt, /snapshot-head=/);
  assert.match(payloads[2].prompt, /snapshot-head=bbbbbbbbbbbb/);
});
