import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCdpCommand } from "../src/engines/cdp-cli.js";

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
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r13-7-"));
  try {
    return await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const URLS = {
  chatgpt: "https://chatgpt.com/c/one-off-1",
  gemini: "https://gemini.google.com/app/abc123",
};

function fanoutResult(provider, overrides = {}) {
  return {
    provider,
    requestId: `req-r13-7:${provider}`,
    conversationId: null,
    turnId: `turn-${provider}`,
    status: "completed",
    reason: null,
    error: null,
    text: `Answer from ${provider}`,
    conversationUrl: URLS[provider],
    sendCommittedAt: 123,
    elapsedMs: 1000,
    resultPath: null,
    attempts: [],
    ...overrides,
  };
}

// Stub the engine fan-out: the CLI wiring under test only sees the returned
// envelopes (status / conversationId / conversationUrl per provider).
function mockFanoutDeps({ results, order = [], deleteCalls = [], deleteImpl } = {}) {
  const state = results.every((r) => r.status === "completed")
    ? "completed"
    : results.some((r) => r.status === "completed") ? "partial" : "failed";
  return {
    order,
    deleteCalls,
    runCdpFanout: async () => ({
      runId: "fan-r13-7",
      runDir: "/tmp/fan-r13-7",
      state,
      promptSha256: "x",
      results,
    }),
    stageCdpResponse: async ({ provider }) => {
      order.push(`stage:${provider}`);
      return { stageRoot: "/tmp/stage", manifestPath: "/tmp/stage/m.json", files: [] };
    },
    deleteOneOffConversation: async (args) => {
      deleteCalls.push(args);
      order.push(`delete:${args.provider}`);
      if (deleteImpl) return deleteImpl(args);
      return { status: "deleted", provider: args.provider, conversationUrl: args.conversationUrl };
    },
    requestId: "req-r13-7",
  };
}

// --- Item 7 (r13): fan-out auto-delete, same Item 6 rule per provider ---

test("Item 7: fan-out auto-deletes each completed one-off session after staging", async () => {
  await withHome(async (home) => {
    const order = [];
    const deleteCalls = [];
    const stdout = createMockStream();
    const stderr = createMockStream();
    const deps = mockFanoutDeps({
      results: [fanoutResult("chatgpt"), fanoutResult("gemini")],
      order, deleteCalls,
    });
    const res = await runCdpCommand(
      ["ask", "--providers", "chatgpt,gemini", "--prompt", "hi", "--json"],
      { home, stdout, stderr, ...deps },
    );
    assert.equal(res.code, 0);
    assert.equal(deleteCalls.length, 2);
    assert.deepEqual(deleteCalls.map((c) => c.provider), ["chatgpt", "gemini"]);
    assert.deepEqual(deleteCalls.map((c) => c.conversationUrl), [URLS.chatgpt, URLS.gemini]);
    for (const result of res.result.results) {
      assert.equal(result.cleanup.status, "deleted");
      assert.equal(result.cleanup.conversationUrl, URLS[result.provider]);
      // Staging (answer in hand) happens before the delete for each provider.
      assert.ok(order.indexOf(`stage:${result.provider}`) < order.indexOf(`delete:${result.provider}`));
    }
    // Round 16, item 5: in --json mode the cleanup line is NOT emitted on
    // stderr — the outcome is in the JSON payload, and the line corrupted
    // a merged stdout/stderr capture in round 15 (REPORT-e586357d).
    assert.doesNotMatch(stderr.output, /auto-deleted one-off conversation/);
    const parsed = JSON.parse(stdout.output);
    assert.deepEqual(parsed.results.map((r) => r.cleanup.status), ["deleted", "deleted"]);
  });
});

test("Item 7: fan-out deletes only the completed provider; a failed one is kept", async () => {
  await withHome(async (home) => {
    const deleteCalls = [];
    const deps = mockFanoutDeps({
      results: [
        fanoutResult("chatgpt"),
        fanoutResult("gemini", { status: "failed", reason: "login_required", text: "", conversationUrl: "" }),
      ],
      deleteCalls,
    });
    const res = await runCdpCommand(
      ["ask", "--providers", "chatgpt,gemini", "--prompt", "hi", "--json"],
      { home, stdout: createMockStream(), stderr: createMockStream(), ...deps },
    );
    assert.equal(res.code, 1, "partial fan-out still exits non-zero");
    assert.equal(deleteCalls.length, 1);
    assert.equal(deleteCalls[0].provider, "chatgpt");
    const gemini = res.result.results.find((r) => r.provider === "gemini");
    assert.equal(gemini.cleanup, undefined);
  });
});

test("Item 7: fan-out --no-cleanup keeps the one-off conversations", async () => {
  await withHome(async (home) => {
    const deleteCalls = [];
    const deps = mockFanoutDeps({
      results: [fanoutResult("chatgpt"), fanoutResult("gemini")],
      deleteCalls,
    });
    const res = await runCdpCommand(
      ["ask", "--providers", "chatgpt,gemini", "--prompt", "hi", "--no-cleanup", "--json"],
      { home, stdout: createMockStream(), stderr: createMockStream(), ...deps },
    );
    assert.equal(res.code, 0);
    assert.equal(deleteCalls.length, 0);
    for (const result of res.result.results) assert.equal(result.cleanup, undefined);
  });
});

test("Item 7: fan-out keeps named (--conversation-id) sessions", async () => {
  await withHome(async (home) => {
    const deleteCalls = [];
    // The engine names a fan-out session <conversation-id>:<provider>.
    const deps = mockFanoutDeps({
      results: [
        fanoutResult("chatgpt", { conversationId: "my-chat:chatgpt" }),
        fanoutResult("gemini", { conversationId: "my-chat:gemini" }),
      ],
      deleteCalls,
    });
    const res = await runCdpCommand(
      ["ask", "--providers", "chatgpt,gemini", "--prompt", "hi", "--conversation-id", "my-chat", "--json"],
      { home, stdout: createMockStream(), stderr: createMockStream(), ...deps },
    );
    assert.equal(res.code, 0);
    assert.equal(deleteCalls.length, 0);
    for (const result of res.result.results) assert.equal(result.cleanup, undefined);
  });
});

test("Item 7: a failed fan-out auto-delete never fails the ask", async () => {
  await withHome(async (home) => {
    const stdout = createMockStream();
    const stderr = createMockStream();
    const deps = mockFanoutDeps({
      results: [fanoutResult("chatgpt"), fanoutResult("gemini")],
      deleteImpl: async (args) => ({
        status: "failed", provider: args.provider, conversationUrl: args.conversationUrl, reason: "delete_eval_failed",
      }),
    });
    const res = await runCdpCommand(
      ["ask", "--providers", "chatgpt,gemini", "--prompt", "hi", "--json"],
      { home, stdout, stderr, ...deps },
    );
    assert.equal(res.code, 0);
    for (const result of res.result.results) assert.equal(result.cleanup.status, "failed");
    // Round 16, item 5: in --json mode the cleanup line is NOT emitted on
    // stderr (the failure is in the JSON payload as cleanup.status/reason);
    // human mode still logs it.
    assert.doesNotMatch(stderr.output, /auto-delete failed/);
  });
});

test("Item 7: a throwing fan-out auto-delete never fails the ask", async () => {
  await withHome(async (home) => {
    const stdout = createMockStream();
    const stderr = createMockStream();
    const deps = mockFanoutDeps({
      results: [fanoutResult("chatgpt")],
      deleteImpl: async () => { throw new Error("chrome gone"); },
    });
    const res = await runCdpCommand(
      ["ask", "--providers", "chatgpt", "--prompt", "hi", "--json"],
      { home, stdout, stderr, ...deps },
    );
    assert.equal(res.code, 0);
    assert.equal(res.result.results[0].cleanup.status, "failed");
    assert.equal(res.result.results[0].cleanup.reason, "chrome gone");
    // Round 16, item 5: in --json mode the cleanup line is NOT emitted on
    // stderr (the failure is in the JSON payload as cleanup.status/reason);
    // human mode still logs it.
    assert.doesNotMatch(stderr.output, /auto-delete failed/);
  });
});

// --- Item 7 (r13): the same rule on a --retry-provider run ---

function mockRetryDeps({ result, deleteCalls = [], deleteImpl } = {}) {
  return {
    deleteCalls,
    retryFanoutProvider: async () => ({
      record: { runId: "fan-r13-7", state: "completed", promptSha256: "x" },
      result,
      runDir: "/tmp/fan-r13-7",
    }),
    stageCdpResponse: async () => ({ stageRoot: "/tmp/stage", manifestPath: "/tmp/stage/m.json", files: [] }),
    deleteOneOffConversation: async (args) => {
      deleteCalls.push(args);
      if (deleteImpl) return deleteImpl(args);
      return { status: "deleted", provider: args.provider, conversationUrl: args.conversationUrl };
    },
  };
}

test("Item 7: --retry-provider auto-deletes a completed one-off retry; --no-cleanup keeps it", async () => {
  await withHome(async (home) => {
    const deleteCalls = [];
    const deps = mockRetryDeps({ result: fanoutResult("chatgpt"), deleteCalls });
    const res = await runCdpCommand(
      ["ask", "--retry-provider", "chatgpt", "--run-dir", "/tmp/fan-r13-7", "--prompt", "hi", "--json"],
      { home, stdout: createMockStream(), stderr: createMockStream(), ...deps },
    );
    assert.equal(res.code, 0);
    assert.equal(deleteCalls.length, 1);
    assert.equal(deleteCalls[0].provider, "chatgpt");
    assert.equal(deleteCalls[0].conversationUrl, URLS.chatgpt);
    assert.equal(res.result.cleanup.status, "deleted");

    const keptCalls = [];
    const keptDeps = mockRetryDeps({ result: fanoutResult("chatgpt"), deleteCalls: keptCalls });
    const kept = await runCdpCommand(
      ["ask", "--retry-provider", "chatgpt", "--run-dir", "/tmp/fan-r13-7", "--prompt", "hi", "--no-cleanup", "--json"],
      { home, stdout: createMockStream(), stderr: createMockStream(), ...keptDeps },
    );
    assert.equal(kept.code, 0);
    assert.equal(keptCalls.length, 0);
    assert.equal(kept.result.cleanup, undefined);
  });
});
