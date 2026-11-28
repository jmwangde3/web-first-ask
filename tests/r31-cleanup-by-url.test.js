import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { runCdpCleanup } from "../src/engines/cdp-cleanup.js";
import { loadSession, saveSession } from "../src/browser/conversation-store.js";

// R31 defect A — `wfa cdp cleanup --url <url>` deletes one conversation by
// URL: the one-off sessions the conversation store never sees (runCdpTurn
// only saves a session when a conversationId exists), so a failed
// auto-cleanup used to leave them orphaned with no second chance.
// The deep session below is the real round-29+30 evidence case:
// https://chatgpt.com/c/6b09e4a1-cbe4-83ec-8e46-17ded7849f19 exists and is
// readable but sits off the first screen, and no cleanup entry could
// reach it before --url.

const DEEP_URL = "https://chatgpt.com/c/6b09e4a1-cbe4-83ec-8e46-17ded7849f19";
const GEMINI_URL = "https://gemini.google.com/app/created-1";
const NAMED_URL = "https://chatgpt.com/c/named-1";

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
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r31-cleanup-url-"));
  try {
    return await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

// Mock browser that runs the REAL delete flow: deleteOneOffConversation ->
// makeDeleteConversation -> del -> adapter.buildDeleteConversationJs
// evaluated over CDP. The adapter mock records the exact script it was
// asked to build, so the test proves --url goes through the existing
// delete path (with its target binding) instead of a new one.
function mockDeleteBrowser({ evaluateValue = { success: true } } = {}) {
  const calls = { openTab: [], evaluate: [], closeTarget: 0, recover: 0, connect: 0 };
  const adapterCalls = [];
  const fakeCdp = {
    send: async (method, params) => {
      if (method === "Runtime.evaluate") {
        calls.evaluate.push(params.expression);
        return { result: { value: evaluateValue } };
      }
      if (method === "Target.closeTarget") {
        calls.closeTarget += 1;
        return {};
      }
      throw new Error(`unexpected CDP ${method}`);
    },
    close: () => {},
  };
  return {
    calls,
    adapterCalls,
    recover: async () => {
      calls.recover += 1;
      return { chrome: { port: 9222 } };
    },
    connect: async (port) => {
      calls.connect += 1;
      assert.equal(port, 9222);
      return fakeCdp;
    },
    driver: {
      openTab: async (_cdp, url) => {
        calls.openTab.push(url);
        return { targetId: "tab-1", sessionId: "sess-1" };
      },
    },
    adapters: {
      chatgpt: {
        buildDeleteConversationJs: (url) => {
          adapterCalls.push({ provider: "chatgpt", url });
          return `delete(${JSON.stringify(url)})`;
        },
      },
      gemini: {
        buildDeleteConversationJs: (url) => {
          adapterCalls.push({ provider: "gemini", url });
          return `delete(${JSON.stringify(url)})`;
        },
      },
    },
  };
}

// A store that explodes on any read: the --url path must never touch it.
function throwingStore() {
  const fail = async () => {
    throw new Error("conversation store must not be read on the --url path");
  };
  return { listSessionIdentities: fail, cleanupCreatedConversations: fail };
}

test("R31 defect A: --url deletes an anonymous session through the existing adapter delete flow", async () => {
  await withHome(async (home) => {
    // A named (stored) session exists alongside; the --url delete must
    // leave it alone.
    await saveSession(home, "chatgpt", "named-1", {
      conversationUrl: NAMED_URL,
      turnCount: 1,
      createdByRun: true,
      createdRunId: "run-1",
    });
    const browser = mockDeleteBrowser();
    const aggregate = await runCdpCleanup({
      home,
      url: DEEP_URL,
      recover: browser.recover,
      connect: browser.connect,
      driver: browser.driver,
      adapters: browser.adapters,
      conversationStore: throwingStore(),
      cleanupFn: async () => {
        throw new Error("store cleanup must not run on the --url path");
      },
    });
    assert.equal(aggregate.status, "done");
    assert.deepEqual(aggregate.deleted, [DEEP_URL]);
    assert.deepEqual(aggregate.failed, []);
    assert.deepEqual(aggregate.wouldDelete, []);
    assert.equal(aggregate.sessions.length, 1);
    assert.equal(aggregate.sessions[0].provider, "chatgpt");
    assert.equal(aggregate.sessions[0].conversationId, null);
    // The provider is inferred from the URL host: no --provider needed.
    assert.equal(browser.calls.recover, 1);
    assert.equal(browser.calls.connect, 1);
    // The existing delete flow ran: the tab opened AT the target URL and
    // the adapter built its delete script for exactly that URL.
    assert.deepEqual(browser.calls.openTab, [DEEP_URL]);
    assert.deepEqual(browser.adapterCalls, [{ provider: "chatgpt", url: DEEP_URL }]);
    assert.equal(browser.calls.evaluate.length, 1);
    assert.match(browser.calls.evaluate[0], /6b09e4a1/);
    assert.equal(browser.calls.closeTarget, 1, "the delete tab is closed");
    // The named session is untouched: still in the store, unmodified.
    const kept = await loadSession(home, "chatgpt", "named-1");
    assert.equal(kept?.conversationUrl, NAMED_URL);
  });
});

test("R31 defect A: --url infers the provider from the URL host", async () => {
  await withHome(async (home) => {
    const browser = mockDeleteBrowser();
    const aggregate = await runCdpCleanup({
      home,
      url: GEMINI_URL,
      recover: browser.recover,
      connect: browser.connect,
      driver: browser.driver,
      adapters: browser.adapters,
      conversationStore: throwingStore(),
    });
    assert.equal(aggregate.status, "done");
    assert.deepEqual(aggregate.deleted, [GEMINI_URL]);
    assert.equal(aggregate.sessions[0].provider, "gemini");
    assert.deepEqual(browser.adapterCalls, [{ provider: "gemini", url: GEMINI_URL }]);
  });
});

test("R31 defect A: --url dry-run lists the URL and never opens a browser", async () => {
  await withHome(async (home) => {
    const aggregate = await runCdpCleanup({
      home,
      url: DEEP_URL,
      dryRun: true,
      recover: async () => {
        throw new Error("browser must not launch on a dry run");
      },
      conversationStore: throwingStore(),
    });
    assert.equal(aggregate.status, "done");
    assert.equal(aggregate.dryRun, true);
    assert.deepEqual(aggregate.wouldDelete, [DEEP_URL]);
    assert.deepEqual(aggregate.deleted, []);
  });
});

test("R31 defect A: --url delete failure is reported honestly (partial, reason kept)", async () => {
  await withHome(async (home) => {
    const browser = mockDeleteBrowser({ evaluateValue: { success: false, reason: "target_url_mismatch" } });
    const aggregate = await runCdpCleanup({
      home,
      url: DEEP_URL,
      recover: browser.recover,
      connect: browser.connect,
      driver: browser.driver,
      adapters: browser.adapters,
      conversationStore: throwingStore(),
    });
    assert.equal(aggregate.status, "partial");
    assert.deepEqual(aggregate.deleted, []);
    assert.equal(aggregate.failed.length, 1);
    assert.equal(aggregate.failed[0].conversationUrl, DEEP_URL);
    assert.equal(aggregate.failed[0].reason, "target_url_mismatch");
    assert.deepEqual(aggregate.wouldDelete, [DEEP_URL]);
  });
});

test("R31 defect A: illegal URLs are rejected with INVALID_ARGUMENT before any browser opens", async () => {
  const illegal = [
    "https://example.com/not-a-conversation",
    "https://chatgpt.com/",
    "https://chatgpt.com/c/",
    "http://chatgpt.com/c/abc",
    "https://chatgpt.com.evil.com/c/abc",
    "chatgpt.com/c/abc",
    "",
    "   ",
  ];
  for (const badUrl of illegal) {
    await withHome(async (home) => {
      let recoverCalls = 0;
      await assert.rejects(
        () => runCdpCleanup({
          home,
          url: badUrl,
          recover: async () => {
            recoverCalls += 1;
            return { chrome: { port: 9222 } };
          },
          conversationStore: throwingStore(),
        }),
        (error) => error?.code === "INVALID_ARGUMENT",
        `URL must be rejected: ${JSON.stringify(badUrl)}`,
      );
      assert.equal(recoverCalls, 0, `browser must not launch for ${JSON.stringify(badUrl)}`);
    });
  }
});

test("R31 defect A: --url with a disagreeing --provider is rejected", async () => {
  await withHome(async (home) => {
    let recoverCalls = 0;
    await assert.rejects(
      () => runCdpCleanup({
        home,
        provider: "gemini",
        url: DEEP_URL,
        recover: async () => {
          recoverCalls += 1;
          return { chrome: { port: 9222 } };
        },
        conversationStore: throwingStore(),
      }),
      (error) => error?.code === "INVALID_ARGUMENT",
    );
    assert.equal(recoverCalls, 0);
  });
});

test("R31 defect A: --url combined with --conversation-id / --run-id is rejected in the engine", async () => {
  await withHome(async (home) => {
    for (const extra of [{ conversationId: "named-1" }, { runId: "run-1" }]) {
      await assert.rejects(
        () => runCdpCleanup({
          home,
          provider: "chatgpt",
          url: DEEP_URL,
          ...extra,
          recover: async () => {
            throw new Error("browser must not launch");
          },
          conversationStore: throwingStore(),
        }),
        (error) => error?.code === "INVALID_ARGUMENT",
      );
    }
  });
});

test("R31 defect A (CLI): --url reaches runCdpCleanup; --url with --conversation-id / --run-id / --all is rejected", async () => {
  await withHome(async (home) => {
    const seen = [];
    const stdout = createMockStream();
    const res = await runCdpCommand(["cleanup", "--url", DEEP_URL, "--json"], {
      home,
      stdout,
      stderr: createMockStream(),
      runCdpCleanup: async (args) => {
        seen.push(args);
        return {
          status: "done", dryRun: false, sessions: [], deleted: [DEEP_URL],
          failed: [], skipped: [], wouldDelete: [], bulk: { tabsOpened: 0, navigations: 0, deletes: 0 },
        };
      },
    });
    assert.equal(res.code, 0);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, DEEP_URL);
    assert.equal(seen[0].conversationId, undefined);
    assert.deepEqual(JSON.parse(stdout.output).deleted, [DEEP_URL]);

    for (const extra of [
      ["--provider", "chatgpt", "--conversation-id", "named-1"],
      ["--run-id", "run-1"],
      ["--all"],
    ]) {
      let cleanupCalls = 0;
      const bad = await runCdpCommand(["cleanup", "--url", DEEP_URL, ...extra, "--json"], {
        home,
        stdout: createMockStream(),
        stderr: createMockStream(),
        runCdpCleanup: async () => {
          cleanupCalls += 1;
          return { status: "done", deleted: [], failed: [], skipped: [] };
        },
      });
      assert.equal(bad.code, 1, `--url with ${extra.join(" ")} must fail`);
      assert.equal(bad.error?.code, "INVALID_ARGUMENT");
      assert.equal(cleanupCalls, 0, "the cleanup engine must not run on a rejected combination");
    }
  });
});

test("R31 defect A (CLI): illegal --url is rejected with INVALID_ARGUMENT and no browser launch", async () => {
  await withHome(async (home) => {
    let recoverCalls = 0;
    const stderr = createMockStream();
    const res = await runCdpCommand(["cleanup", "--url", "https://example.com/not-a-conversation", "--json"], {
      home,
      stdout: createMockStream(),
      stderr,
      recoverBrowser: async () => {
        recoverCalls += 1;
        return { chrome: { port: 9222 } };
      },
    });
    assert.equal(res.code, 1);
    assert.equal(res.error?.code, "INVALID_ARGUMENT");
    assert.match(stderr.output, /INVALID_ARGUMENT/);
    assert.equal(recoverCalls, 0);
  });
});

test("R31 defect B (integration): --url on an already-gone session reports conversation_gone, not failed", async () => {
  await withHome(async (home) => {
    const browser = mockDeleteBrowser({
      evaluateValue: {
        success: false,
        reason: "target_url_mismatch",
        expected: "/c/6b09e4a1-cbe4-83ec-8e46-17ded7849f19",
        actual: "/",
      },
    });
    const aggregate = await runCdpCleanup({
      home,
      url: DEEP_URL,
      recover: browser.recover,
      connect: browser.connect,
      driver: browser.driver,
      adapters: browser.adapters,
      conversationStore: throwingStore(),
    });
    assert.equal(aggregate.status, "done");
    assert.deepEqual(aggregate.deleted, []);
    assert.deepEqual(aggregate.failed, []);
    assert.deepEqual(aggregate.gone, [{ conversationUrl: DEEP_URL, reason: "conversation_gone" }]);
    assert.deepEqual(aggregate.wouldDelete, []);
    assert.deepEqual(aggregate.sessions[0].gone, [{ conversationUrl: DEEP_URL, reason: "conversation_gone" }]);
  });
});

test("R31 defect B (integration, CLI): --url on a gone session exits 0 with a gone entry", async () => {
  await withHome(async (home) => {
    const browser = mockDeleteBrowser({
      evaluateValue: {
        success: false,
        reason: "target_url_mismatch",
        expected: "/c/6b09e4a1-cbe4-83ec-8e46-17ded7849f19",
        actual: "/",
      },
    });
    const stdout = createMockStream();
    const stderr = createMockStream();
    const res = await runCdpCommand(["cleanup", "--url", DEEP_URL, "--json"], {
      home,
      stdout,
      stderr,
      recoverBrowser: browser.recover,
      connectCdp: browser.connect,
      driver: browser.driver,
      adapters: browser.adapters,
    });
    assert.equal(res.code, 0);
    const payload = JSON.parse(stdout.output);
    assert.equal(payload.status, "done");
    assert.deepEqual(payload.gone, [{ conversationUrl: DEEP_URL, reason: "conversation_gone" }]);
    assert.deepEqual(payload.failed, []);
    assert.deepEqual(payload.deleted, []);
    assert.equal(stderr.output, "");
  });
});
