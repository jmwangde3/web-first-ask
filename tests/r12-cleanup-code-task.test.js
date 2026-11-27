import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { runBrokerCommand } from "../src/broker/cli.js";
import {
  deleteOneOffConversation,
  makeDeleteConversation,
} from "../src/engines/cdp-cleanup.js";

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

async function withHome(run) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r12-cli-"));
  try {
    return await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const CHATGPT_ONE_OFF = "https://chatgpt.com/c/one-off-1";

// --- Item 6: auto-delete one-off sessions after a completed turn ---

function mockCdpAsk({ turn, deleteCalls }) {
  const record = { instanceId: "test", pid: 1, port: 1 };
  return {
    record,
    ensureBroker: async () => record,
    createTurn: async (_record, _payload) => ({ status: 202, json: { id: "turn-1", state: "queued" } }),
    waitForTurn: async () => turn,
    waitForSubmission: async () => ({ ...turn, sendCommittedAt: 123 }),
    maybeRepoFallback: async () => ({ attempted: false }),
    stageCdpResponse: async () => ({ stageRoot: "/tmp/stage", manifestPath: "/tmp/stage/m.json", files: [] }),
    deleteOneOffConversation: async (args) => {
      deleteCalls.push(args);
      return { status: "deleted", provider: args.provider, conversationUrl: args.conversationUrl };
    },
    requestId: "req-r12-6",
  };
}

const COMPLETED_ONE_OFF_TURN = {
  id: "turn-1",
  state: "completed",
  text: "the answer",
  reason: null,
  provider: "chatgpt",
  conversationId: null,
  conversationUrl: CHATGPT_ONE_OFF,
  sendCommittedAt: 123,
};

test("Item 6: cdp ask auto-deletes a completed one-off conversation and reports it", async () => {
  await withHome(async (home) => {
    const deleteCalls = [];
    const stdout = createMockStream();
    const stderr = createMockStream();
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hi", "--json"],
      { home, stdout, stderr, ...mockCdpAsk({ turn: COMPLETED_ONE_OFF_TURN, deleteCalls }) },
    );
    assert.equal(res.code, 0);
    assert.equal(deleteCalls.length, 1);
    assert.equal(deleteCalls[0].provider, "chatgpt");
    assert.equal(deleteCalls[0].conversationUrl, CHATGPT_ONE_OFF);
    assert.equal(res.result.cleanup.status, "deleted");
    assert.equal(res.result.cleanup.conversationUrl, CHATGPT_ONE_OFF);
    // Round 16, item 5: in --json mode the cleanup line is NOT emitted on
    // stderr — the outcome is in the JSON payload, and the line corrupted
    // a merged stdout/stderr capture in round 15 (REPORT-e586357d).
    // Human mode still logs it (see tests/r16-stdout-json-atomic.test.js).
    assert.doesNotMatch(stderr.output, /auto-deleted one-off conversation/);
    const parsed = JSON.parse(stdout.output);
    assert.equal(parsed.cleanup.status, "deleted");
  });
});

test("Item 6: cdp ask keeps a named (--conversation-id) session", async () => {
  await withHome(async (home) => {
    const deleteCalls = [];
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hi", "--conversation-id", "my-chat", "--json"],
      {
        home,
        stdout: createMockStream(),
        stderr: createMockStream(),
        ...mockCdpAsk({ turn: { ...COMPLETED_ONE_OFF_TURN, conversationId: "my-chat" }, deleteCalls }),
      },
    );
    assert.equal(res.code, 0);
    assert.equal(deleteCalls.length, 0);
    assert.equal(res.result.cleanup, undefined);
  });
});

test("Item 6: cdp ask --no-cleanup keeps the one-off conversation", async () => {
  await withHome(async (home) => {
    const deleteCalls = [];
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hi", "--no-cleanup", "--json"],
      {
        home,
        stdout: createMockStream(),
        stderr: createMockStream(),
        ...mockCdpAsk({ turn: COMPLETED_ONE_OFF_TURN, deleteCalls }),
      },
    );
    assert.equal(res.code, 0);
    assert.equal(deleteCalls.length, 0);
    assert.equal(res.result.cleanup, undefined);
  });
});

test("Item 6: cdp ask never auto-deletes a non-completed turn", async () => {
  await withHome(async (home) => {
    const deleteCalls = [];
    const failedTurn = { ...COMPLETED_ONE_OFF_TURN, state: "failed", reason: "timeout", text: "" };
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hi", "--json"],
      {
        home,
        stdout: createMockStream(),
        stderr: createMockStream(),
        ...mockCdpAsk({ turn: failedTurn, deleteCalls }),
      },
    );
    assert.equal(res.code, 1);
    assert.equal(deleteCalls.length, 0);
  });
});

test("Item 6: cdp ask --no-wait never auto-deletes (result not in hand yet)", async () => {
  await withHome(async (home) => {
    const deleteCalls = [];
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hi", "--no-wait", "--json"],
      {
        home,
        stdout: createMockStream(),
        stderr: createMockStream(),
        ...mockCdpAsk({ turn: COMPLETED_ONE_OFF_TURN, deleteCalls }),
      },
    );
    assert.equal(res.code, 0);
    assert.equal(deleteCalls.length, 0);
  });
});

test("Item 6: a failed auto-delete never fails the ask", async () => {
  await withHome(async (home) => {
    const stdout = createMockStream();
    const stderr = createMockStream();
    const deps = mockCdpAsk({ turn: COMPLETED_ONE_OFF_TURN, deleteCalls: [] });
    deps.deleteOneOffConversation = async (args) => ({
      status: "failed", provider: args.provider, conversationUrl: args.conversationUrl, reason: "delete_eval_failed",
    });
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hi", "--json"],
      { home, stdout, stderr, ...deps },
    );
    assert.equal(res.code, 0);
    assert.equal(res.result.cleanup.status, "failed");
    // Round 16, item 5: in --json mode the cleanup line is NOT emitted on
    // stderr (the failure is in the JSON payload as cleanup.status/reason);
    // human mode still logs it.
    assert.doesNotMatch(stderr.output, /auto-delete failed/);
  });
});

test("Item 6: deleteOneOffConversation deletes by URL through the adapter and closes the tab", async () => {
  await withHome(async (home) => {
    const methods = [];
    const fakeCdp = {
      send: async (method, params) => {
        methods.push(method);
        if (method === "Runtime.evaluate") {
          assert.match(params.expression, /one-off-1/);
          return { result: { value: { success: true } } };
        }
        if (method === "Target.closeTarget") return {};
        throw new Error(`unexpected CDP ${method}`);
      },
      close: () => {},
    };
    const res = await deleteOneOffConversation({
      home,
      provider: "chatgpt",
      conversationUrl: CHATGPT_ONE_OFF,
      recover: async () => ({ chrome: { port: 9222 } }),
      connect: async (port) => {
        assert.equal(port, 9222);
        return fakeCdp;
      },
      driver: { openTab: async (_cdp, url) => ({ targetId: "tab-1", sessionId: "s1" }) },
      adapters: {
        chatgpt: { buildDeleteConversationJs: (url) => `delete(${JSON.stringify(url)})` },
      },
    });
    assert.equal(res.status, "deleted");
    assert.equal(res.conversationUrl, CHATGPT_ONE_OFF);
    assert.ok(methods.includes("Target.closeTarget"), "the delete tab is closed");
  });
});

test("Item 6: deleteOneOffConversation skips an invalid URL and never opens a browser", async () => {
  await withHome(async (home) => {
    const res = await deleteOneOffConversation({
      home,
      provider: "chatgpt",
      conversationUrl: "https://example.com/not-a-conversation",
      recover: async () => { throw new Error("browser must not launch"); },
    });
    assert.equal(res.status, "skipped");
    assert.equal(res.reason, "invalid_conversation_url");
  });
});

test("Item 6: broker ask --wait auto-deletes a completed one-off turn; no --wait never deletes", async () => {
  await withHome(async (home) => {
    const deleteCalls = [];
    const record = { instanceId: "test", pid: 1, port: 1 };
    const deps = {
      stdout: createMockStream(),
      stderr: createMockStream(),
      ensureBroker: async () => record,
      createTurn: async (_record, _payload) => ({ status: 202, json: { id: "turn-1", state: "queued" } }),
      waitForTurn: async () => COMPLETED_ONE_OFF_TURN,
      deleteOneOffConversation: async (args) => {
        deleteCalls.push(args);
        return { status: "deleted", provider: args.provider, conversationUrl: args.conversationUrl };
      },
      requestId: "req-r12-6-broker",
    };
    const waited = await runBrokerCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hi", "--wait", "--json"],
      deps,
    );
    assert.equal(waited.code, 0);
    assert.equal(deleteCalls.length, 1);
    assert.equal(deleteCalls[0].conversationUrl, CHATGPT_ONE_OFF);
    assert.equal(waited.cleanup.status, "deleted");

    const noWait = await runBrokerCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hi", "--json"],
      { ...deps, stdout: createMockStream(), stderr: createMockStream(), requestId: "req-r12-6-broker-2" },
    );
    assert.equal(noWait.code, 0);
    assert.equal(deleteCalls.length, 1, "no --wait run must not delete");
    assert.equal(noWait.cleanup, undefined);
  });
});

test("Item 6: broker ask --wait --no-cleanup keeps the one-off conversation", async () => {
  await withHome(async (home) => {
    const deleteCalls = [];
    const record = { instanceId: "test", pid: 1, port: 1 };
    const res = await runBrokerCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hi", "--wait", "--no-cleanup", "--json"],
      {
        stdout: createMockStream(),
        stderr: createMockStream(),
        ensureBroker: async () => record,
        createTurn: async () => ({ status: 202, json: { id: "turn-1", state: "queued" } }),
        waitForTurn: async () => COMPLETED_ONE_OFF_TURN,
        deleteOneOffConversation: async (args) => {
          deleteCalls.push(args);
          return { status: "deleted", provider: args.provider, conversationUrl: args.conversationUrl };
        },
        requestId: "req-r12-6-broker-3",
      },
    );
    assert.equal(res.code, 0);
    assert.equal(deleteCalls.length, 0);
    assert.equal(res.cleanup, undefined);
  });
});

// --- Item 9: --code-task packages the code and instructs verification ---
// --- Item 11: the verification fallback, scoped per provider ---

import { buildCodeTaskInstructions, codeTaskVerification } from "../src/engines/cdp-engine.js";
import { writeFile } from "node:fs/promises";

const FAKE_ARCHIVE = {
  archiveFile: "/tmp/wfa-code-task-repo-abc.zip",
  archiveName: "repo-abc.zip",
  stats: { files: 3, listed: 3, sourceBytes: 100, archiveBytes: 50, ratio: 0.5, skipped: 0 },
};

function mockCdpAskCodeTask({ turn, prepareCalls = [] } = {}) {
  const record = { instanceId: "test", pid: 1, port: 1 };
  let captured = null;
  return {
    record,
    captured: () => captured,
    ensureBroker: async () => record,
    createTurn: async (_record, payload) => {
      captured = payload;
      return { status: 202, json: { id: "turn-1", state: "queued" } };
    },
    waitForTurn: async () => turn,
    maybeRepoFallback: async () => ({ attempted: false }),
    stageCdpResponse: async () => ({ stageRoot: "/tmp/stage", manifestPath: "/tmp/stage/m.json", files: [] }),
    deleteOneOffConversation: async (args) => ({ status: "deleted", provider: args.provider, conversationUrl: args.conversationUrl }),
    prepareCodeTask: async (args) => {
      prepareCalls.push(args);
      return FAKE_ARCHIVE;
    },
    requestId: "req-r12-9",
  };
}

test("Item 11 unit: ChatGPT is told to run git apply --check + full npm test itself", () => {
  const text = buildCodeTaskInstructions({ provider: "chatgpt", archiveName: "repo.zip" });
  assert.match(text, /git apply --check/);
  assert.match(text, /full `npm test`/);
  assert.match(text, /repo\.zip/);
  assert.doesNotMatch(text, /diff -u/);
  assert.equal(codeTaskVerification("chatgpt"), "provider");
});

test("Item 11 unit: Gemini Chat is told it cannot verify and must hand over a diff -u patch", () => {
  const text = buildCodeTaskInstructions({ provider: "gemini", geminiMode: "chat", archiveName: "repo.zip" });
  assert.match(text, /no git, node, npm or patch/);
  assert.match(text, /cannot run `npm test`/);
  assert.match(text, /diff -u/);
  assert.match(text, /local agent will apply your patch/);
  assert.equal(codeTaskVerification("gemini"), "local-patch-handoff");
});

test("Item 11 unit: Gemini Task is told its Node 18 is below >=22.15 and must still hand over a patch", () => {
  const text = buildCodeTaskInstructions({ provider: "gemini", geminiMode: "task", archiveName: "repo.zip" });
  assert.match(text, /Node 18\.20\.4/);
  assert.match(text, /BELOW this repository's Node >= 22\.15\.0/);
  assert.match(text, /git apply --check/);
  assert.match(text, /diff -u/);
  assert.match(text, /local agent can apply it/);
});

test("Item 11 unit: Claude gets the patch handoff and no invented capability", () => {
  const text = buildCodeTaskInstructions({ provider: "claude", archiveName: "repo.zip" });
  assert.match(text, /no verified record/);
  assert.match(text, /diff -u/);
  assert.doesNotMatch(text, /run `git apply --check` on your patch and the full `npm test`/);
  assert.equal(codeTaskVerification("claude"), "local-patch-handoff");
});

test("Item 9: cdp ask --code-task attaches the archive and appends ChatGPT verification instructions", async () => {
  await withHome(async (home) => {
    const deps = mockCdpAskCodeTask({ turn: COMPLETED_ONE_OFF_TURN });
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "fix the bug", "--code-task", "--json"],
      { home, stdout: createMockStream(), stderr: createMockStream(), ...deps },
    );
    assert.equal(res.code, 0);
    const payload = deps.captured();
    assert.deepEqual(payload.files, [FAKE_ARCHIVE.archiveFile]);
    assert.match(payload.prompt, /fix the bug/);
    assert.match(payload.prompt, /CODE TASK/);
    assert.match(payload.prompt, /git apply --check/);
    assert.match(payload.prompt, /full `npm test`/);
    assert.equal(res.result.codeTask.archiveFile, FAKE_ARCHIVE.archiveFile);
    assert.equal(res.result.codeTask.provider, "chatgpt");
    assert.equal(res.result.codeTask.verification, "provider");
  });
});

test("Item 9: cdp ask --code-task on Gemini Chat appends the patch-handoff instructions", async () => {
  await withHome(async (home) => {
    const deps = mockCdpAskCodeTask({
      turn: { ...COMPLETED_ONE_OFF_TURN, provider: "gemini", conversationUrl: "https://gemini.google.com/app/abc123" },
    });
    const res = await runCdpCommand(
      ["ask", "--provider", "gemini", "--prompt", "fix the bug", "--code-task", "--gemini-mode", "chat", "--json"],
      { home, stdout: createMockStream(), stderr: createMockStream(), ...deps },
    );
    assert.equal(res.code, 0);
    const payload = deps.captured();
    assert.deepEqual(payload.files, [FAKE_ARCHIVE.archiveFile]);
    assert.match(payload.prompt, /cannot run `npm test`/);
    assert.match(payload.prompt, /diff -u/);
    assert.equal(res.result.codeTask.verification, "local-patch-handoff");
  });
});

test("Item 9: cdp ask --code-task on Gemini Task appends the Node 18 caveat + patch handoff", async () => {
  await withHome(async (home) => {
    const deps = mockCdpAskCodeTask({
      turn: { ...COMPLETED_ONE_OFF_TURN, provider: "gemini", conversationUrl: "https://gemini.google.com/app/abc123" },
    });
    const res = await runCdpCommand(
      ["ask", "--provider", "gemini", "--prompt", "fix the bug", "--code-task", "--gemini-mode", "task", "--json"],
      { home, stdout: createMockStream(), stderr: createMockStream(), ...deps },
    );
    assert.equal(res.code, 0);
    assert.match(deps.captured().prompt, /Node 18\.20\.4/);
    assert.match(deps.captured().prompt, /diff -u/);
    assert.equal(res.result.codeTask.geminiMode, "task");
  });
});

test("Item 9: cdp ask --code-task is rejected for fan-out runs", async () => {
  await withHome(async (home) => {
    const deps = mockCdpAskCodeTask({ turn: COMPLETED_ONE_OFF_TURN });
    const res = await runCdpCommand(
      ["ask", "--providers", "chatgpt,gemini", "--prompt", "fix the bug", "--code-task", "--json"],
      { home, stdout: createMockStream(), stderr: createMockStream(), ...deps },
    );
    assert.equal(res.code, 1);
    assert.equal(res.error?.code, "INVALID_ARGUMENT");
  });
});

test("Item 9: cdp ask --code-task outside a Git tree fails with a clear message, before creating a turn", async () => {
  await withHome(async (home) => {
    let created = 0;
    const deps = mockCdpAskCodeTask({ turn: COMPLETED_ONE_OFF_TURN });
    deps.prepareCodeTask = async () => {
      const error = new Error("--bundle-repo requires a Git working tree.");
      error.code = "BUNDLE_REPO_NOT_GIT";
      throw error;
    };
    deps.createTurn = async () => {
      created += 1;
      return { status: 202, json: { id: "turn-1", state: "queued" } };
    };
    const stderr = createMockStream();
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "fix the bug", "--code-task", "--json"],
      { home, stdout: createMockStream(), stderr, ...deps },
    );
    assert.equal(res.code, 1);
    assert.equal(created, 0);
    assert.match(stderr.output, /--code-task requires a Git working tree/);
  });
});

test("Item 9: cdp ask --code-task refuses when --file already fills the 20-attachment cap", async () => {
  await withHome(async (home) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-r12-9-files-"));
    try {
      const argv = ["ask", "--provider", "chatgpt", "--prompt", "fix the bug", "--code-task", "--json"];
      for (let i = 0; i < 20; i++) {
        const file = path.join(dir, `f${i}.txt`);
        await writeFile(file, "x\n", "utf8");
        argv.push("--file", file);
      }
      let created = 0;
      const deps = mockCdpAskCodeTask({ turn: COMPLETED_ONE_OFF_TURN });
      deps.createTurn = async () => {
        created += 1;
        return { status: 202, json: { id: "turn-1", state: "queued" } };
      };
      const res = await runCdpCommand(argv, {
        home, stdout: createMockStream(), stderr: createMockStream(), ...deps,
      });
      assert.equal(res.code, 1);
      assert.equal(res.error?.code, "INVALID_ARGUMENT");
      assert.equal(created, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("Item 9: broker ask --code-task attaches the archive and records the handoff", async () => {
  await withHome(async (home) => {
    let captured = null;
    const record = { instanceId: "test", pid: 1, port: 1 };
    const res = await runBrokerCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "fix the bug", "--code-task", "--json"],
      {
        stdout: createMockStream(),
        stderr: createMockStream(),
        ensureBroker: async () => record,
        createTurn: async (_record, payload) => {
          captured = payload;
          return { status: 202, json: { id: "turn-1", state: "queued" } };
        },
        prepareCodeTask: async () => FAKE_ARCHIVE,
        requestId: "req-r12-9-broker",
      },
    );
    assert.equal(res.code, 0);
    assert.deepEqual(captured.files, [FAKE_ARCHIVE.archiveFile]);
    assert.match(captured.prompt, /CODE TASK/);
    assert.match(captured.prompt, /git apply --check/);
    assert.equal(res.codeTask.archiveFile, FAKE_ARCHIVE.archiveFile);
    assert.equal(res.codeTask.verification, "provider");
  });
});

// --- Item 10: new Gemini sessions default to Task mode ---

const GEMINI_COMPLETED_TURN = {
  ...COMPLETED_ONE_OFF_TURN,
  provider: "gemini",
  conversationUrl: "https://gemini.google.com/app/abc123",
};

test("Item 10: cdp ask on Gemini without --gemini-mode forwards task (new default)", async () => {
  await withHome(async (home) => {
    const deps = mockCdpAskCodeTask({ turn: GEMINI_COMPLETED_TURN });
    const res = await runCdpCommand(
      ["ask", "--provider", "gemini", "--prompt", "hi", "--json"],
      { home, stdout: createMockStream(), stderr: createMockStream(), ...deps },
    );
    assert.equal(res.code, 0);
    assert.equal(deps.captured().geminiMode, "task");
  });
});

test("Item 10: cdp ask --gemini-mode chat is the opt-out", async () => {
  await withHome(async (home) => {
    const deps = mockCdpAskCodeTask({ turn: GEMINI_COMPLETED_TURN });
    const res = await runCdpCommand(
      ["ask", "--provider", "gemini", "--prompt", "hi", "--gemini-mode", "chat", "--json"],
      { home, stdout: createMockStream(), stderr: createMockStream(), ...deps },
    );
    assert.equal(res.code, 0);
    assert.equal(deps.captured().geminiMode, "chat");
  });
});

test("Item 10: the Task default never breaks ChatGPT runs (no geminiMode forwarded)", async () => {
  await withHome(async (home) => {
    const deps = mockCdpAskCodeTask({ turn: COMPLETED_ONE_OFF_TURN });
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hi", "--json"],
      { home, stdout: createMockStream(), stderr: createMockStream(), ...deps },
    );
    assert.equal(res.code, 0);
    assert.equal(Object.hasOwn(deps.captured(), "geminiMode"), false);
  });
});

test("Item 10: the Task default never breaks fan-out runs (task stays unsupported there)", async () => {
  await withHome(async (home) => {
    const stdout = createMockStream();
    const res = await runCdpCommand(
      ["ask", "--providers", "chatgpt,gemini", "--prompt", "hi", "--json"],
      {
        home,
        stdout,
        stderr: createMockStream(),
        runCdpFanout: async () => ({
          runId: "fan-1", runDir: "/tmp/fan-1", state: "completed", promptSha256: "x", results: [],
        }),
        requestId: "req-r12-10-fanout",
      },
    );
    assert.equal(res.code, 0);
  });
});

test("Item 10: broker ask on Gemini without --gemini-mode forwards task; ChatGPT forwards none", async () => {
  await withHome(async (home) => {
    const record = { instanceId: "test", pid: 1, port: 1 };
    let captured = null;
    const base = {
      stdout: createMockStream(),
      stderr: createMockStream(),
      ensureBroker: async () => record,
      createTurn: async (_record, payload) => {
        captured = payload;
        return { status: 202, json: { id: "turn-1", state: "queued" } };
      },
    };
    const gemini = await runBrokerCommand(
      ["ask", "--provider", "gemini", "--prompt", "hi", "--json"],
      { ...base, requestId: "req-r12-10-g" },
    );
    assert.equal(gemini.code, 0);
    assert.equal(captured.geminiMode, "task");

    captured = null;
    const chatgpt = await runBrokerCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "hi", "--json"],
      { ...base, stdout: createMockStream(), stderr: createMockStream(), requestId: "req-r12-10-c" },
    );
    assert.equal(chatgpt.code, 0);
    assert.equal(Object.hasOwn(captured, "geminiMode"), false);

    captured = null;
    const chatOptOut = await runBrokerCommand(
      ["ask", "--provider", "gemini", "--prompt", "hi", "--gemini-mode", "chat", "--json"],
      { ...base, stdout: createMockStream(), stderr: createMockStream(), requestId: "req-r12-10-o" },
    );
    assert.equal(chatOptOut.code, 0);
    assert.equal(captured.geminiMode, "chat");
  });
});

test("Item 10: --code-task on Gemini without --gemini-mode uses the Task instructions", async () => {
  await withHome(async (home) => {
    const deps = mockCdpAskCodeTask({ turn: GEMINI_COMPLETED_TURN });
    const res = await runCdpCommand(
      ["ask", "--provider", "gemini", "--prompt", "fix the bug", "--code-task", "--json"],
      { home, stdout: createMockStream(), stderr: createMockStream(), ...deps },
    );
    assert.equal(res.code, 0);
    assert.equal(res.result.codeTask.geminiMode, "task");
    assert.match(deps.captured().prompt, /Node 18\.20\.4/);
    assert.match(deps.captured().prompt, /diff -u/);
  });
});
