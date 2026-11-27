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
    assert.match(stderr.output, /auto-deleted one-off conversation/);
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
    assert.match(stderr.output, /auto-delete failed/);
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
