import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCdpCleanup } from "../src/engines/cdp-cleanup.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import {
  findDeletedConversationUrl,
  markDeleted,
  saveSession,
} from "../src/browser/conversation-store.js";

// R45/item 12 — `cleanup --url` consults the local deleted/gone records
// before opening a browser: a named session already stamped deleted/gone
// in its conversation-store record (retired[].deletedAt) is reported gone
// without any browser contact, unless --force is given. URL-only /
// one-off sessions never write a store record, so there is nothing to
// consult for them and they always go to the browser. The real
// conversation store is used (temp home); the browser is a stub that
// records recover/connect calls and runs the real adapter delete flow.

const NAMED_URL = "https://chatgpt.com/c/named-1";
const URL_ONLY = "https://chatgpt.com/c/one-off-1";

async function withHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r45-cleanup-skip-"));
  try {
    return await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function saveNamedSession(home, url = NAMED_URL) {
  await saveSession(home, "chatgpt", "named-1", {
    conversationUrl: url,
    turnCount: 1,
    createdByRun: true,
    createdRunId: "run-1",
  });
}

function mockDeleteBrowser() {
  const calls = { recover: 0, connect: 0, openTab: 0, evaluate: 0 };
  const fakeCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        calls.evaluate += 1;
        return { result: { value: { success: true } } };
      }
      if (method === "Target.closeTarget") return {};
      throw new Error(`unexpected CDP ${method}`);
    },
    close: () => {},
  };
  return {
    calls,
    recover: async () => {
      calls.recover += 1;
      return { chrome: { port: 9222 } };
    },
    connect: async () => {
      calls.connect += 1;
      return fakeCdp;
    },
    driver: {
      openTab: async () => {
        calls.openTab += 1;
        return { targetId: "tab-1", sessionId: "sess-1" };
      },
    },
    adapters: {
      chatgpt: {
        buildDeleteConversationJs: (url) => `delete(${JSON.stringify(url)})`,
      },
    },
  };
}

// A browser that must never be touched: any contact throws.
function forbiddenBrowser() {
  return {
    recover: async () => { throw new Error("browser must not be contacted for a known-deleted URL"); },
    connect: async () => { throw new Error("browser must not be contacted for a known-deleted URL"); },
    driver: { openTab: async () => { throw new Error("browser must not be contacted"); } },
    adapters: {},
  };
}

test("R45/item 12 findDeletedConversationUrl: returns the record for a deleted named session, null otherwise", async () => {
  await withHome(async (home) => {
    await saveNamedSession(home);
    assert.equal(await findDeletedConversationUrl(home, "chatgpt", NAMED_URL), null);
    await markDeleted(home, "chatgpt", "named-1", NAMED_URL, "deleted");
    const found = await findDeletedConversationUrl(home, "chatgpt", NAMED_URL);
    assert.equal(found?.conversationId, "named-1");
    assert.equal(found?.cleanupStatus, "deleted");
    assert.equal(typeof found?.deletedAt, "string");
    // A different URL has no record.
    assert.equal(await findDeletedConversationUrl(home, "chatgpt", URL_ONLY), null);
    // A "failed" stamp leaves deletedAt null, so it is not a
    // known-deleted record either (fresh session: a "failed" mark on a
    // previously-deleted URL keeps the old deletedAt by design).
    const FAILED_URL = "https://chatgpt.com/c/named-2";
    await saveSession(home, "chatgpt", "named-2", {
      conversationUrl: FAILED_URL,
      turnCount: 1,
      createdByRun: true,
      createdRunId: "run-1",
    });
    await markDeleted(home, "chatgpt", "named-2", FAILED_URL, "failed");
    assert.equal(await findDeletedConversationUrl(home, "chatgpt", FAILED_URL), null);
  });
});

test("R45/item 12 cleanup --url: a known-deleted URL is reported gone with zero browser contact", async () => {
  await withHome(async (home) => {
    await saveNamedSession(home);
    await markDeleted(home, "chatgpt", "named-1", NAMED_URL, "deleted");
    const browser = forbiddenBrowser();

    const result = await runCdpCleanup({
      home, url: NAMED_URL, ...browser,
    });

    assert.equal(result.status, "done");
    assert.deepEqual(result.deleted, []);
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.wouldDelete, []);
    assert.equal(result.gone.length, 1);
    assert.equal(result.gone[0].conversationUrl, NAMED_URL);
    assert.equal(result.gone[0].reason, "conversation_gone");
    assert.equal(result.gone[0].source, "conversation_store");
  });
});

test("R45/item 12 cleanup --url: a known-gone URL is likewise skipped without browser contact", async () => {
  await withHome(async (home) => {
    await saveNamedSession(home);
    await markDeleted(home, "chatgpt", "named-1", NAMED_URL, "gone");

    const result = await runCdpCleanup({
      home, url: NAMED_URL, ...forbiddenBrowser(),
    });

    assert.equal(result.status, "done");
    assert.equal(result.gone.length, 1);
    assert.equal(result.gone[0].reason, "conversation_gone");
    assert.deepEqual(result.deleted, []);
  });
});

test("R45/item 12 cleanup --url: a stored-but-not-deleted session still goes to the browser", async () => {
  await withHome(async (home) => {
    await saveNamedSession(home);
    const browser = mockDeleteBrowser();

    const result = await runCdpCleanup({
      home, url: NAMED_URL, ...browser,
    });

    assert.deepEqual(result.deleted, [NAMED_URL]);
    assert.equal(browser.calls.recover, 1);
    assert.equal(browser.calls.connect, 1);
    assert.equal(browser.calls.evaluate, 1);
  });
});

test("R45/item 12 cleanup --url: a URL-only session has no record, so it always goes to the browser", async () => {
  await withHome(async (home) => {
    const browser = mockDeleteBrowser();

    const result = await runCdpCleanup({
      home, url: URL_ONLY, ...browser,
    });

    assert.deepEqual(result.deleted, [URL_ONLY]);
    assert.equal(browser.calls.recover, 1);
    assert.equal(browser.calls.evaluate, 1);
  });
});

test("R45/item 12 cleanup --url --force: a known-deleted URL is deleted again, not skipped", async () => {
  await withHome(async (home) => {
    await saveNamedSession(home);
    await markDeleted(home, "chatgpt", "named-1", NAMED_URL, "deleted");
    const browser = mockDeleteBrowser();

    const result = await runCdpCleanup({
      home, url: NAMED_URL, force: true, ...browser,
    });

    assert.deepEqual(result.deleted, [NAMED_URL]);
    assert.deepEqual(result.gone, []);
    assert.equal(browser.calls.recover, 1);
  });
});

test("R45/item 12 cleanup --url --dry-run: a known-deleted URL is reported gone, never would-be-deleted", async () => {
  await withHome(async (home) => {
    await saveNamedSession(home);
    await markDeleted(home, "chatgpt", "named-1", NAMED_URL, "deleted");

    const result = await runCdpCleanup({
      home, url: NAMED_URL, dryRun: true, ...forbiddenBrowser(),
    });

    assert.equal(result.dryRun, true);
    assert.deepEqual(result.wouldDelete, []);
    assert.equal(result.gone.length, 1);
    assert.equal(result.gone[0].source, "conversation_store");
  });
});

test("R45/item 12 cleanup --url: a failed record stays retryable and goes to the browser", async () => {
  await withHome(async (home) => {
    await saveNamedSession(home);
    await markDeleted(home, "chatgpt", "named-1", NAMED_URL, "failed");
    const browser = mockDeleteBrowser();

    const result = await runCdpCleanup({
      home, url: NAMED_URL, ...browser,
    });

    assert.deepEqual(result.deleted, [NAMED_URL]);
    assert.equal(browser.calls.recover, 1);
  });
});

function createMockStream() {
  let content = "";
  return {
    write: (chunk) => { content += chunk; return true; },
    get output() { return content; },
  };
}

test("R45/item 12 CLI: --force reaches runCdpCleanup on the --url path, and is rejected without --url", async () => {
  await withHome(async (home) => {
    let seenArgs = null;
    const stubCleanup = async (args) => {
      seenArgs = args;
      return {
        status: "done", dryRun: false, sessions: [], deleted: [NAMED_URL],
        failed: [], gone: [], skipped: [], wouldDelete: [],
        bulk: { tabsOpened: 0, navigations: 0, deletes: 0 },
      };
    };
    const deps = {
      home,
      stdout: createMockStream(),
      stderr: createMockStream(),
      runCdpCleanup: stubCleanup,
    };
    const forced = await runCdpCommand(["cleanup", "--url", NAMED_URL, "--force"], deps);
    assert.equal(forced.code, 0);
    assert.equal(seenArgs?.force, true);
    assert.equal(seenArgs?.url, NAMED_URL);

    // runCdpCommand catches WfaError into { code: 1, error }.
    const rejected = await runCdpCommand(["cleanup", "--force"], deps);
    assert.equal(rejected.code, 1);
    assert.equal(rejected.error?.code, "INVALID_ARGUMENT");
    assert.match(rejected.error?.message, /--force only applies with --url/);
  });
});
