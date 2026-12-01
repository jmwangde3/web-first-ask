// Round 71, item 2 (neon): prompt-size guard via `wfa cdp ask
// --max-prompt-bytes`, and item 6 (neon): --temp-chat validation +
// cleanup skip. Style follows tests/cdp-cli.test.js: runCdpCommand
// with the broker trio injected; the home is a temp dir so the
// tmp-prompts files land nowhere real.
import assert from "node:assert/strict";
import test from "node:test";
import { access, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCdpCommand } from "../src/engines/cdp-cli.js";

function createMockStream() {
  let content = "";
  return {
    write: (chunk) => { content += chunk; return true; },
    get output() { return content; },
  };
}

function mockBrokerDeps(turnResult) {
  const record = { instanceId: "mock-inst", pid: 5000, port: 9444, host: "127.0.0.1", token: "tok" };
  const created = { status: 202, json: { id: "mock-turn-1" } };
  const waitStates = Array.isArray(turnResult) ? turnResult.slice() : [turnResult];
  return {
    ensureBroker: async () => record,
    createTurn: async () => created,
    waitForTurn: async () => waitStates.shift() ?? waitStates[waitStates.length - 1] ?? {},
  };
}

function completedTurn(overrides = {}) {
  return {
    state: "completed",
    provider: "chatgpt",
    text: "answer text",
    reason: "completed",
    evidence: {},
    sendCommittedAt: Date.now(),
    startedAt: new Date(Date.now() - 2500).toISOString(),
    finishedAt: new Date().toISOString(),
    ...overrides,
  };
}

async function withTempHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r71-"));
  try {
    return await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("r71 prompt guard: an oversized prompt converts to an attached file and is deleted after the turn", async () => {
  await withTempHome(async (home) => {
    const stdout = createMockStream();
    const stderr = createMockStream();
    const bigPrompt = "x".repeat(500);
    let seenPayload;
    let convertedContent = null;
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", bigPrompt, "--max-prompt-bytes", "100", "--json"],
      {
        stdout,
        stderr,
        home,
        ...mockBrokerDeps(completedTurn()),
        createTurn: async (record, payload) => {
          seenPayload = payload;
          // The temp file must still exist while the turn is created.
          assert.equal(payload.files.length, 1);
          convertedContent = await readFile(payload.files[0], "utf8");
          return { status: 202, json: { id: "mock-turn-1" } };
        },
      },
    );
    assert.equal(res.code, 0);
    assert.equal(convertedContent, bigPrompt);
    assert.equal(seenPayload.prompt, "Read the full prompt in the attached file prompt-PLACEHOLDER and respond directly to all instructions inside it.".replace("prompt-PLACEHOLDER", path.basename(seenPayload.files[0])));
    assert.match(seenPayload.files[0].split(path.sep).join("/"), /tmp-prompts\/prompt-\d+-[0-9a-f]+\.txt$/);
    const parsed = JSON.parse(stdout.output);
    assert.equal(parsed.promptConvertedToFile.promptBytes, 500);
    assert.equal(parsed.promptConvertedToFile.maxPromptBytes, 100);
    assert.match(parsed.promptConvertedToFile.file, /^prompt-\d+-[0-9a-f]+\.txt$/);
    // Deleted once the turn reached its terminal state.
    await assert.rejects(() => access(seenPayload.files[0]));
    const remaining = await readdir(path.join(home, "tmp-prompts")).catch(() => []);
    assert.deepEqual(remaining, []);
  });
});

test("r71 prompt guard: a prompt under the limit is sent unchanged", async () => {
  await withTempHome(async (home) => {
    const stdout = createMockStream();
    const stderr = createMockStream();
    let seenPayload;
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "short prompt", "--max-prompt-bytes", "100", "--json"],
      {
        stdout,
        stderr,
        home,
        ...mockBrokerDeps(completedTurn()),
        createTurn: async (record, payload) => {
          seenPayload = payload;
          return { status: 202, json: { id: "mock-turn-1" } };
        },
      },
    );
    assert.equal(res.code, 0);
    assert.equal(seenPayload.prompt, "short prompt");
    assert.equal(seenPayload.files, undefined);
    const parsed = JSON.parse(stdout.output);
    assert.equal(parsed.promptConvertedToFile, undefined);
  });
});

test("r71 prompt guard: --max-prompt-bytes=0 disables the guard", async () => {
  await withTempHome(async (home) => {
    const stdout = createMockStream();
    const stderr = createMockStream();
    let seenPayload;
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "x".repeat(500), "--max-prompt-bytes", "0", "--json"],
      {
        stdout,
        stderr,
        home,
        ...mockBrokerDeps(completedTurn()),
        createTurn: async (record, payload) => {
          seenPayload = payload;
          return { status: 202, json: { id: "mock-turn-1" } };
        },
      },
    );
    assert.equal(res.code, 0);
    assert.equal(seenPayload.prompt, "x".repeat(500));
    const parsed = JSON.parse(stdout.output);
    assert.equal(parsed.promptConvertedToFile, undefined);
  });
});

test("r71 prompt guard: the default limit is 120000 and the env var overrides it", async () => {
  await withTempHome(async (home) => {
    const stdout = createMockStream();
    const stderr = createMockStream();
    const prompt = "y".repeat(200);
    let seenPayload;
    const prev = process.env.WFA_MAX_PROMPT_BYTES;
    process.env.WFA_MAX_PROMPT_BYTES = "100";
    try {
      const res = await runCdpCommand(
        ["ask", "--provider", "chatgpt", "--prompt", prompt, "--json"],
        {
          stdout,
          stderr,
          home,
          ...mockBrokerDeps(completedTurn()),
          createTurn: async (record, payload) => {
            seenPayload = payload;
            return { status: 202, json: { id: "mock-turn-1" } };
          },
        },
      );
      assert.equal(res.code, 0);
      assert.match(seenPayload.prompt, /^Read the full prompt in the attached file /);
      const parsed = JSON.parse(stdout.output);
      assert.equal(parsed.promptConvertedToFile.maxPromptBytes, 100);
    } finally {
      if (prev === undefined) delete process.env.WFA_MAX_PROMPT_BYTES;
      else process.env.WFA_MAX_PROMPT_BYTES = prev;
    }
  });
});

test("r71 prompt guard: an invalid --max-prompt-bytes fails closed", async () => {
  await withTempHome(async (home) => {
    const stdout = createMockStream();
    const stderr = createMockStream();
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hello", "--max-prompt-bytes", "abc", "--json"],
      { stdout, stderr, home, ...mockBrokerDeps(completedTurn()) },
    );
    assert.equal(res.code, 1);
    assert.equal(res.error?.code, "INVALID_ARGUMENT");
  });
});

test("r71 prompt guard: the converted file is deleted when turn creation fails", async () => {
  await withTempHome(async (home) => {
    const stdout = createMockStream();
    const stderr = createMockStream();
    let convertedFile = null;
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "z".repeat(500), "--max-prompt-bytes", "100", "--json"],
      {
        stdout,
        stderr,
        home,
        ...mockBrokerDeps(completedTurn()),
        createTurn: async (record, payload) => {
          convertedFile = payload.files[0];
          return { status: 400, json: { error: "INVALID_ARGUMENT" } };
        },
      },
    );
    assert.equal(res.code, 1);
    assert.ok(convertedFile);
    await assert.rejects(() => access(convertedFile));
  });
});

test("r71 temp chat: --temp-chat forwards to the turn and is rejected with --conversation-id", async () => {
  await withTempHome(async (home) => {
    const stdout = createMockStream();
    const stderr = createMockStream();
    let seenPayload;
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hello", "--temp-chat", "--json"],
      {
        stdout,
        stderr,
        home,
        ...mockBrokerDeps(completedTurn()),
        createTurn: async (record, payload) => {
          seenPayload = payload;
          return { status: 202, json: { id: "mock-turn-1" } };
        },
      },
    );
    assert.equal(res.code, 0);
    assert.equal(seenPayload.tempChat, true);

    const stdout2 = createMockStream();
    const stderr2 = createMockStream();
    const res2 = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hello", "--temp-chat", "--conversation-id", "conv-1", "--json"],
      { stdout: stdout2, stderr: stderr2, home, ...mockBrokerDeps(completedTurn()) },
    );
    assert.equal(res2.code, 1);
    assert.equal(res2.error?.code, "INVALID_ARGUMENT");
  });
});

test("r71 temp chat: a turn that ran in temp chat skips the one-off cleanup", async () => {
  await withTempHome(async (home) => {
    const stdout = createMockStream();
    const stderr = createMockStream();
    let deleteCalls = 0;
    const turn = completedTurn({
      conversationUrl: "https://chatgpt.com/?temporary-chat=true",
      evidence: { tempChatApplied: true },
    });
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hello", "--temp-chat", "--json"],
      {
        stdout,
        stderr,
        home,
        ...mockBrokerDeps(turn),
        deleteOneOffConversation: async () => {
          deleteCalls += 1;
          return { status: "deleted" };
        },
      },
    );
    assert.equal(res.code, 0);
    assert.equal(deleteCalls, 0, "the ephemeral temp-chat session must not be deleted");
    const parsed = JSON.parse(stdout.output);
    assert.equal(parsed.cleanup.status, "skipped");
    assert.equal(parsed.cleanup.reason, "temporary_chat_ephemeral");
  });
});

test("r71 temp chat: a normal one-off turn still runs the cleanup", async () => {
  await withTempHome(async (home) => {
    const stdout = createMockStream();
    const stderr = createMockStream();
    let deleteCalls = 0;
    const turn = completedTurn({
      conversationUrl: "https://chatgpt.com/c/abc-123",
      evidence: {},
    });
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hello", "--json"],
      {
        stdout,
        stderr,
        home,
        ...mockBrokerDeps(turn),
        deleteOneOffConversation: async () => {
          deleteCalls += 1;
          return { status: "deleted", conversationUrl: "https://chatgpt.com/c/abc-123" };
        },
      },
    );
    assert.equal(res.code, 0);
    assert.equal(deleteCalls, 1);
    const parsed = JSON.parse(stdout.output);
    assert.equal(parsed.cleanup.status, "deleted");
  });
});
