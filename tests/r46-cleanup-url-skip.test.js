import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCdpCleanup } from "../src/engines/cdp-cleanup.js";
import {
  cleanupCreatedConversations,
  findDeletedConversationUrl,
  getConversationIdFromUrl,
  listCreatedConversations,
  loadSession,
  markDeleted,
  normalizeConversationUrl,
  recordDeletedConversationUrl,
  saveSession,
} from "../src/browser/conversation-store.js";

// R46/item 12 — Fail 2 of the round-45 live verification: re-running
// `cleanup --url` on a one-off session deleted via cleanup took ~7.8 s
// and went to the browser instead of skipping. Two gaps: (a)
// findDeletedConversationUrl only scans store records, and one-off
// sessions never write one; (b) the --url path never called markDeleted
// after a delete/gone, so no stamp existed to find. The fix stamps a
// tombstone (createdByRun:false, bulk-invisible) after every --url /
// auto-cleanup delete or browser-confirmed gone, deriving the id from
// the URL, and the lookup compares canonical URL forms.

const ONE_OFF_URL = "https://chatgpt.com/c/one-off-1";
const ONE_OFF_URL_SLASH = "https://chatgpt.com/c/one-off-1/";
const ONE_OFF_URL_QUERY = "https://chatgpt.com/c/one-off-1?ref=live";
const GEMINI_URL = "https://gemini.google.com/app/gem-1";
const CLAUDE_URL = "https://claude.ai/chat/cld-1";
const NAMED_URL = "https://chatgpt.com/c/named-1";

async function withHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r46-cleanup-skip-"));
  try {
    return await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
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

// A browser whose delete reports the session already gone (opening the
// URL landed on "/").
function mockGoneBrowser() {
  const browser = mockDeleteBrowser();
  const goneCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        browser.calls.evaluate += 1;
        return { result: { value: { success: false, reason: "target_url_mismatch", actual: "/", expected: "/c/one-off-1" } } };
      }
      if (method === "Target.closeTarget") return {};
      throw new Error(`unexpected CDP ${method}`);
    },
    close: () => {},
  };
  browser.connect = async () => {
    browser.calls.connect += 1;
    return goneCdp;
  };
  return browser;
}

test("R46/item 12 getConversationIdFromUrl: derives the id for all three providers", async () => {
  assert.equal(getConversationIdFromUrl("chatgpt", ONE_OFF_URL), "one-off-1");
  assert.equal(getConversationIdFromUrl("gemini", GEMINI_URL), "gem-1");
  assert.equal(getConversationIdFromUrl("claude", CLAUDE_URL), "cld-1");
  assert.equal(getConversationIdFromUrl("chatgpt", ONE_OFF_URL_SLASH), "one-off-1");
  assert.equal(getConversationIdFromUrl("chatgpt", ONE_OFF_URL_QUERY), "one-off-1");
  assert.equal(getConversationIdFromUrl("chatgpt", "https://chatgpt.com/"), null);
  assert.equal(getConversationIdFromUrl("chatgpt", "not a url"), null);
  // Documented limit: Gemini's /u/<n>/app/<id> form fails
  // isValidConversationUrl, so --url rejects it outright and no id is
  // derived for it — there is no URL-keyed fallback for that form.
  assert.equal(getConversationIdFromUrl("gemini", "https://gemini.google.com/u/1/app/gem-1"), null);
});

test("R46/item 12 normalizeConversationUrl: trailing slash and query collapse to one form", async () => {
  assert.equal(normalizeConversationUrl("chatgpt", ONE_OFF_URL), ONE_OFF_URL);
  assert.equal(normalizeConversationUrl("chatgpt", ONE_OFF_URL_SLASH), ONE_OFF_URL);
  assert.equal(normalizeConversationUrl("chatgpt", ONE_OFF_URL_QUERY), ONE_OFF_URL);
  assert.equal(normalizeConversationUrl("chatgpt", "not a url"), null);
});

test("R46/item 12 recordDeletedConversationUrl: mints a bulk-invisible tombstone for a one-off URL", async () => {
  await withHome(async (home) => {
    assert.equal(await findDeletedConversationUrl(home, "chatgpt", ONE_OFF_URL), null);
    const record = await recordDeletedConversationUrl(home, "chatgpt", ONE_OFF_URL, "deleted");
    assert.equal(record?.conversationId, "one-off-1");
    // The minted record is createdByRun:false, so the bulk set never
    // sees it — neither the session nor its retired entry.
    assert.equal(record.createdByRun, false);
    assert.equal(record.createdRunId, null);
    assert.deepEqual(await listCreatedConversations(home, "chatgpt", "one-off-1"), []);
    const found = await findDeletedConversationUrl(home, "chatgpt", ONE_OFF_URL);
    assert.equal(found?.conversationId, "one-off-1");
    assert.equal(found?.cleanupStatus, "deleted");
    assert.equal(typeof found?.deletedAt, "string");
    // Re-stamping is idempotent and keeps the original deletedAt.
    await recordDeletedConversationUrl(home, "chatgpt", ONE_OFF_URL, "deleted");
    const again = await findDeletedConversationUrl(home, "chatgpt", ONE_OFF_URL);
    assert.equal(again?.deletedAt, found.deletedAt);
    // A "failed" stamp on a fresh URL leaves deletedAt null: retryable.
    const FAILED_URL = "https://chatgpt.com/c/one-off-2";
    await recordDeletedConversationUrl(home, "chatgpt", FAILED_URL, "failed");
    assert.equal(await findDeletedConversationUrl(home, "chatgpt", FAILED_URL), null);
    // ...but a "failed" stamp never clears an existing deletedAt.
    await recordDeletedConversationUrl(home, "chatgpt", ONE_OFF_URL, "failed");
    assert.equal((await findDeletedConversationUrl(home, "chatgpt", ONE_OFF_URL))?.deletedAt, found.deletedAt);
    // Invalid URLs stamp nothing.
    assert.equal(await recordDeletedConversationUrl(home, "chatgpt", "not a url", "deleted"), null);
  });
});

test("R46/item 12 recordDeletedConversationUrl: a named session keeps its createdByRun flag", async () => {
  await withHome(async (home) => {
    await saveSession(home, "chatgpt", "named-1", {
      conversationUrl: NAMED_URL,
      turnCount: 1,
      createdByRun: true,
      createdRunId: "run-1",
    });
    await recordDeletedConversationUrl(home, "chatgpt", NAMED_URL, "deleted");
    const session = await loadSession(home, "chatgpt", "named-1");
    assert.equal(session.createdByRun, true);
    // ...yet the deletedAt stamp still excludes it from the bulk set.
    assert.deepEqual(await listCreatedConversations(home, "chatgpt", "named-1"), []);
    assert.equal((await findDeletedConversationUrl(home, "chatgpt", NAMED_URL))?.cleanupStatus, "deleted");
  });
});

test("R46/item 12 cleanup --url: the exact live flow — delete a one-off session, second run skips with zero browser contact", async () => {
  await withHome(async (home) => {
    const browser = mockDeleteBrowser();

    const first = await runCdpCleanup({ home, url: ONE_OFF_URL, ...browser });
    assert.deepEqual(first.deleted, [ONE_OFF_URL]);
    assert.equal(browser.calls.recover, 1);
    assert.equal(browser.calls.evaluate, 1);

    // The delete left a tombstone the next run can consult.
    assert.notEqual(await findDeletedConversationUrl(home, "chatgpt", ONE_OFF_URL), null);

    const second = await runCdpCleanup({ home, url: ONE_OFF_URL, ...forbiddenBrowser() });
    assert.equal(second.status, "done");
    assert.deepEqual(second.deleted, []);
    assert.deepEqual(second.failed, []);
    assert.deepEqual(second.wouldDelete, []);
    assert.equal(second.gone.length, 1);
    assert.equal(second.gone[0].conversationUrl, ONE_OFF_URL);
    assert.equal(second.gone[0].reason, "conversation_gone");
    assert.equal(second.gone[0].source, "conversation_store");
    // The skip carries no browser-flow evidence (no menuOpenMs key).
    assert.equal("menuOpenMs" in second.sessions[0], false);
  });
});

test("R46/item 12 cleanup --url: a different normal form of the same URL still skips", async () => {
  await withHome(async (home) => {
    const browser = mockDeleteBrowser();
    const first = await runCdpCleanup({ home, url: ONE_OFF_URL_SLASH, ...browser });
    assert.deepEqual(first.deleted, [ONE_OFF_URL_SLASH]);

    // Trailing slash on the delete, query string on the re-run: the
    // canonical-form lookup must still find the tombstone.
    const second = await runCdpCleanup({ home, url: ONE_OFF_URL_QUERY, ...forbiddenBrowser() });
    assert.equal(second.status, "done");
    assert.equal(second.gone.length, 1);
    assert.equal(second.gone[0].source, "conversation_store");
  });
});

test("R46/item 12 cleanup --url: a browser-confirmed gone also stamps, and the next run skips", async () => {
  await withHome(async (home) => {
    const browser = mockGoneBrowser();

    const first = await runCdpCleanup({ home, url: ONE_OFF_URL, ...browser });
    assert.equal(first.status, "done");
    assert.deepEqual(first.deleted, []);
    assert.equal(first.gone.length, 1);
    assert.equal(first.gone[0].reason, "conversation_gone");
    // The browser-flow gone carries no store source.
    assert.equal(first.gone[0].source, undefined);

    const second = await runCdpCleanup({ home, url: ONE_OFF_URL, ...forbiddenBrowser() });
    assert.equal(second.status, "done");
    assert.equal(second.gone.length, 1);
    assert.equal(second.gone[0].source, "conversation_store");
  });
});

test("R46/item 12 cleanup --url --force: goes to the browser and its output differs from the skip in output alone", async () => {
  await withHome(async (home) => {
    const browser = mockDeleteBrowser();
    await runCdpCleanup({ home, url: ONE_OFF_URL, ...browser });

    const skipped = await runCdpCleanup({ home, url: ONE_OFF_URL, ...forbiddenBrowser() });
    assert.equal(skipped.gone[0].source, "conversation_store");

    const forced = await runCdpCleanup({ home, url: ONE_OFF_URL, force: true, ...browser });
    assert.deepEqual(forced.deleted, [ONE_OFF_URL]);
    assert.deepEqual(forced.gone, []);
    assert.equal(browser.calls.recover, 2);
    // Output-only difference: the forced run is a browser delete (deleted
    // list + menuOpenMs evidence), the skip is a store gone with a source.
    assert.equal("menuOpenMs" in forced.sessions[0], true);
    assert.equal("menuOpenMs" in skipped.sessions[0], false);
    assert.notDeepEqual(
      { deleted: forced.deleted, gone: forced.gone },
      { deleted: skipped.deleted, gone: skipped.gone.map((g) => g.conversationUrl) },
    );
  });
});

test("R46/item 12 cleanup --url: a named session deleted via the bulk path still skips", async () => {
  await withHome(async (home) => {
    await saveSession(home, "chatgpt", "named-1", {
      conversationUrl: NAMED_URL,
      turnCount: 1,
      createdByRun: true,
      createdRunId: "run-1",
    });
    const bulk = await cleanupCreatedConversations(home, "chatgpt", "named-1", {
      deleteConversation: async () => ({ success: true }),
    });
    assert.deepEqual(bulk.deleted, [NAMED_URL]);

    const result = await runCdpCleanup({ home, url: NAMED_URL, ...forbiddenBrowser() });
    assert.equal(result.status, "done");
    assert.equal(result.gone.length, 1);
    assert.equal(result.gone[0].source, "conversation_store");
    assert.deepEqual(result.deleted, []);
  });
});

test("R46/item 12 cleanup --url: a failed entry stays retryable and goes to the browser", async () => {
  await withHome(async (home) => {
    await saveSession(home, "chatgpt", "named-1", {
      conversationUrl: NAMED_URL,
      turnCount: 1,
      createdByRun: true,
      createdRunId: "run-1",
    });
    await markDeleted(home, "chatgpt", "named-1", NAMED_URL, "failed");
    const browser = mockDeleteBrowser();

    const result = await runCdpCleanup({ home, url: NAMED_URL, ...browser });
    assert.deepEqual(result.deleted, [NAMED_URL]);
    assert.equal(browser.calls.recover, 1);
    // The retry's success now stamps the tombstone, so a third run skips.
    const third = await runCdpCleanup({ home, url: NAMED_URL, ...forbiddenBrowser() });
    assert.equal(third.gone[0].source, "conversation_store");
  });
});

test("R46/item 12 cleanup --url --dry-run: lists would-be-deleted and stamps nothing", async () => {
  await withHome(async (home) => {
    const preview = await runCdpCleanup({ home, url: ONE_OFF_URL, dryRun: true, ...forbiddenBrowser() });
    assert.equal(preview.dryRun, true);
    assert.deepEqual(preview.wouldDelete, [ONE_OFF_URL]);
    assert.deepEqual(preview.deleted, []);
    assert.deepEqual(preview.gone, []);
    // A dry run never writes a tombstone: a later real run still goes
    // to the browser.
    assert.equal(await findDeletedConversationUrl(home, "chatgpt", ONE_OFF_URL), null);
    const browser = mockDeleteBrowser();
    const real = await runCdpCleanup({ home, url: ONE_OFF_URL, ...browser });
    assert.deepEqual(real.deleted, [ONE_OFF_URL]);
    assert.equal(browser.calls.recover, 1);
  });
});

test("R46/item 12 bulk --all: a tombstone record is never in the bulk delete set", async () => {
  await withHome(async (home) => {
    // A one-off session deleted via --url leaves only a tombstone.
    await recordDeletedConversationUrl(home, "chatgpt", ONE_OFF_URL, "deleted");
    // Plus a genuinely created session the bulk path must still delete.
    await saveSession(home, "chatgpt", "named-1", {
      conversationUrl: NAMED_URL,
      turnCount: 1,
      createdByRun: true,
      createdRunId: "run-1",
    });
    const browser = mockDeleteBrowser();

    const result = await runCdpCleanup({ home, ...browser });
    assert.deepEqual(result.deleted, [NAMED_URL]);
    assert.deepEqual(result.wouldDelete, []);
    assert.ok(!result.deleted.includes(ONE_OFF_URL));
    // The tombstone identity is enumerated (it is a stored record) but
    // carries nothing deletable: empty wouldDelete and deleted.
    const tombstone = result.sessions.find((s) => s.conversationId === "one-off-1");
    assert.deepEqual(tombstone?.wouldDelete, []);
    assert.deepEqual(tombstone?.deleted, []);
    assert.equal(browser.calls.evaluate, 1);
  });
});
