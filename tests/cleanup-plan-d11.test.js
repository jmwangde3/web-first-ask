import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { saveSession, loadSession, listCreatedConversations, cleanupCreatedConversations } from "../src/browser/conversation-store.js";
import { runCdpCleanup } from "../src/engines/cdp-cleanup.js";

const oldUrl = "https://chatgpt.com/c/planned-old";
const newUrl = "https://chatgpt.com/c/unplanned-new";
const key = "cleanup-plan";
const owned = { createdByRun: true, createdRunId: "run-1" };
async function homeFor(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-d11-plan-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return home;
}
const retired = (url, extra = {}) => ({ conversationUrl: url, invalidatedReason: null,
  deletedAt: null, cleanupStatus: null, cleanupAttemptedAt: null, ...owned, ...extra });

function offlineCleanup(home, onRecover, calls, runId) {
  return runCdpCleanup({ home, provider: "chatgpt", conversationId: key, runId,
    recover: async () => { await onRecover(); return { chrome: { port: 9222 } }; },
    connect: async () => ({ send: async (method, params) => {
      if (method === "Runtime.evaluate") { calls.push(JSON.parse(params.expression)); return { result: { value: { success: true } } }; }
      if (method === "Page.navigate" || method === "Target.closeTarget") return {};
      throw new Error(`Unexpected CDP method: ${method}`);
    }, close() {} }),
    driver: { openTab: async () => ({ targetId: "fixture-tab", sessionId: "fixture-session" }) },
    adapters: { chatgpt: { buildDeleteConversationJs: (url) => JSON.stringify(url) } },
    sleep: async () => {}, random: () => 0,
  });
}

test("D11 bulk cleanup never expands the initial plan after browser recovery", async (t) => {
  const home = await homeFor(t);
  await saveSession(home, "chatgpt", key, { conversationUrl: oldUrl, ...owned });
  const calls = [];
  const result = await offlineCleanup(home, async () => {
    await saveSession(home, "chatgpt", key, { conversationUrl: newUrl, ...owned });
  }, calls);
  assert.deepEqual(calls, [oldUrl]);
  assert.deepEqual(result.deleted, [oldUrl]);
  assert.deepEqual(result.failed, []);
  assert.deepEqual((await listCreatedConversations(home, "chatgpt", key)).map(x => x.conversationUrl), [newUrl]);
});

test("D11 a planned URL that is no longer eligible is reported as skipped", async (t) => {
  const home = await homeFor(t);
  await saveSession(home, "chatgpt", key, { conversationUrl: oldUrl, ...owned });
  const calls = [];
  const result = await offlineCleanup(home, async () => {
    await saveSession(home, "chatgpt", key, { createdByRun: false, createdRunId: null });
  }, calls);
  assert.deepEqual(calls, []);
  assert.deepEqual(result.deleted, []);
  assert.deepEqual(result.skipped, [{ conversationUrl: oldUrl, reason: "no_longer_eligible" }]);
  assert.deepEqual(result.sessions[0].skipped, result.skipped);
  assert.equal((await loadSession(home, "chatgpt", key)).createdByRun, false);
});

test("D11 canonical URL aliases are one cleanup target within a session", async (t) => {
  const home = await homeFor(t);
  await saveSession(home, "chatgpt", key, { conversationUrl: oldUrl, ...owned,
    retired: [retired(`${oldUrl}/?model=auto`), retired(`${oldUrl}#fragment`)] });
  const calls = [];
  const result = await cleanupCreatedConversations(home, "chatgpt", key, {
    deleteConversation: async ({ conversationUrl }) => { calls.push(conversationUrl); return { success: true }; },
  });
  assert.deepEqual(calls, [oldUrl]);
  assert.deepEqual(result.deleted, [oldUrl]);
  assert.deepEqual(await listCreatedConversations(home, "chatgpt", key), []);
});

test("D11 a canonical tombstone excludes current and retired aliases", async (t) => {
  const home = await homeFor(t);
  await saveSession(home, "chatgpt", key, { conversationUrl: oldUrl, ...owned,
    retired: [retired(`${oldUrl}/?model=auto`, { deletedAt: "2026-12-02T00:00:00.000Z", cleanupStatus: "deleted" }), retired(`${oldUrl}#fragment`)] });
  assert.deepEqual(await listCreatedConversations(home, "chatgpt", key), []);
  const result = await cleanupCreatedConversations(home, "chatgpt", key, { dryRun: true });
  assert.deepEqual(result.wouldDelete, []);
});


test("D11 offline large session keeps exact scoped counts and one reusable tab", async (t) => {
  const home = await homeFor(t);
  const urls = Array.from({ length: 120 }, (_, i) => `https://chatgpt.com/c/batch-${i}`);
  const otherRun = "https://chatgpt.com/c/other-run";
  const preexisting = "https://chatgpt.com/c/preexisting";
  const gone = "https://chatgpt.com/c/gone";
  await saveSession(home, "chatgpt", key, { conversationUrl: urls[0], ...owned,
    retired: [...urls.slice(1).map(url => retired(url)), ...urls.filter((_, i) => i % 3 === 0).map(url => retired(`${url}/?model=auto`)),
      retired(otherRun, { createdRunId: "run-2" }), retired(preexisting, { createdByRun: false, createdRunId: null }),
      retired(gone, { deletedAt: "2026-12-02T00:00:00.000Z", cleanupStatus: "gone" }), retired(`${gone}/`)] });
  const calls = [];
  const result = await offlineCleanup(home, async () => {}, calls, "run-1");
  assert.deepEqual(calls, urls);
  assert.deepEqual(result.deleted, urls);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.wouldDelete, []);
  assert.deepEqual(result.bulk, { tabsOpened: 1, navigations: 119, deletes: 120 });
  assert.deepEqual(await listCreatedConversations(home, "chatgpt", key, { runId: "run-1" }), []);
  assert.deepEqual((await listCreatedConversations(home, "chatgpt", key)).map(x => x.conversationUrl), [otherRun]);
  t.diagnostic(JSON.stringify(result.bulk));
});

test("D11 cross-key current alias vetoes a named and run-scoped cleanup", async (t) => {
  const home = await homeFor(t);
  await saveSession(home, "chatgpt", key, { conversationUrl: oldUrl, ...owned });
  await saveSession(home, "chatgpt", "other-key", { conversationUrl: `${oldUrl}/?model=auto` });
  assert.deepEqual(await listCreatedConversations(home, "chatgpt", key, { runId: "run-1" }), []);
  const result = await runCdpCleanup({ home, provider: "chatgpt", conversationId: key, runId: "run-1", dryRun: true });
  assert.deepEqual(result.wouldDelete, []);
  assert.deepEqual(result.skipped, [{ conversationUrl: oldUrl, reason: "cross_key_ownership_conflict" }]);
  const calls = [];
  const actual = await offlineCleanup(home, async () => { assert.fail("no browser recovery for a fully vetoed plan"); }, calls, "run-1");
  assert.deepEqual(actual.skipped, result.skipped);
  assert.deepEqual(calls, []);
});

test("D11 cross-key retired claims including tombstones veto cleanup even with matching run provenance", async (t) => {
  const home = await homeFor(t);
  await saveSession(home, "chatgpt", key, { conversationUrl: oldUrl, ...owned,
    retired: [retired(newUrl)] });
  await saveSession(home, "chatgpt", "other-key", { conversationUrl: "https://chatgpt.com/c/other", ...owned,
    retired: [retired(`${oldUrl}#alias`), retired(`${newUrl}/`, { deletedAt: "2026-12-02T00:00:00.000Z", cleanupStatus: "gone" })] });
  const calls = [];
  const result = await cleanupCreatedConversations(home, "chatgpt", key, { runId: "run-1",
    deleteConversation: async ({ conversationUrl }) => { calls.push(conversationUrl); return { success: true }; } });
  assert.deepEqual(calls, []);
  assert.deepEqual(result.skipped, [oldUrl, newUrl].map(conversationUrl => ({ conversationUrl, reason: "cross_key_ownership_conflict" })));
  assert.deepEqual(result.deleted, []);
  assert.equal((await loadSession(home, "chatgpt", key)).retired[0].deletedAt, null);
});

test("D11 a cross-key claim arising after preview vetoes the planned deletion", async (t) => {
  const home = await homeFor(t);
  await saveSession(home, "chatgpt", key, { conversationUrl: oldUrl, ...owned });
  const calls = [];
  const result = await offlineCleanup(home, async () => {
    await saveSession(home, "chatgpt", "other-key", { conversationUrl: `${oldUrl}/`, ...owned });
  }, calls, "run-1");
  assert.deepEqual(calls, []);
  assert.deepEqual(result.deleted, []);
  assert.deepEqual(result.skipped, [{ conversationUrl: oldUrl, reason: "cross_key_ownership_conflict" }]);
  assert.deepEqual(result.sessions[0].skipped, result.skipped);
});

test("D11 mixed plan keeps preview conflict diagnostics and deletes only unique claims", async (t) => {
  const home = await homeFor(t);
  await saveSession(home, "chatgpt", key, { conversationUrl: oldUrl, ...owned, retired: [retired(newUrl)] });
  await saveSession(home, "chatgpt", "other-key", { conversationUrl: `${oldUrl}/`, ...owned });
  const calls = [];
  const result = await offlineCleanup(home, async () => {}, calls, "run-1");
  assert.deepEqual(calls, [newUrl]);
  assert.deepEqual(result.deleted, [newUrl]);
  assert.deepEqual(result.skipped, [{ conversationUrl: oldUrl, reason: "cross_key_ownership_conflict" }]);
  assert.deepEqual(result.sessions[0].skipped, result.skipped);
  assert.deepEqual(result.wouldDelete, []);
  assert.equal((await loadSession(home, "chatgpt", "other-key")).conversationUrl, `${oldUrl}/`);
});

test("D11 provider-wide dry run rejects both keys claiming the same canonical URL", async (t) => {
  const home = await homeFor(t);
  await saveSession(home, "chatgpt", key, { conversationUrl: oldUrl, ...owned });
  await saveSession(home, "chatgpt", "other-key", { conversationUrl: `${oldUrl}/`, ...owned });
  const result = await runCdpCleanup({ home, provider: "chatgpt", dryRun: true });
  assert.deepEqual(result.wouldDelete, []);
  assert.equal(result.skipped.length, 2);
  assert.ok(result.skipped.every(x => x.reason === "cross_key_ownership_conflict"));
});

test("D11 same-key pre-existing retired alias vetoes an owned current URL", async (t) => {
  const home = await homeFor(t);
  await saveSession(home, "chatgpt", key, { conversationUrl: oldUrl, ...owned,
    retired: [retired(`${oldUrl}/?alias=1`, { createdByRun: false, createdRunId: null })] });
  const calls = [];
  const result = await offlineCleanup(home, async () => { assert.fail("no recovery for a fully vetoed plan"); }, calls, "run-1");
  assert.deepEqual(calls, []);
  assert.deepEqual(result.deleted, []);
  assert.deepEqual(result.skipped, [{ conversationUrl: oldUrl, reason: "same_key_ownership_conflict" }]);
  assert.deepEqual(await listCreatedConversations(home, "chatgpt", key), []);
});

test("D11 same-key pre-existing current URL vetoes an owned retired alias", async (t) => {
  const home = await homeFor(t);
  const alias = `${oldUrl}#retired`;
  await saveSession(home, "chatgpt", key, { conversationUrl: oldUrl, retired: [retired(alias)] });
  const result = await cleanupCreatedConversations(home, "chatgpt", key, { dryRun: true });
  assert.deepEqual(result.wouldDelete, []);
  assert.deepEqual(result.skipped, [{ conversationUrl: alias, reason: "same_key_ownership_conflict" }]);
});

test("D11 inconsistent run provenance vetoes same-key aliases regardless of run filter", async (t) => {
  const home = await homeFor(t);
  await saveSession(home, "chatgpt", key, { conversationUrl: oldUrl, ...owned,
    retired: [retired(`${oldUrl}/`, { createdRunId: "run-2" }), retired(newUrl)] });
  for (const runId of [undefined, "run-1", "run-2"]) {
    const result = await cleanupCreatedConversations(home, "chatgpt", key, { dryRun: true, runId });
    assert.deepEqual(result.wouldDelete, runId === "run-2" ? [] : [newUrl]);
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0].reason, "same_key_ownership_conflict");
  }
});

test("D11 same-key conflict introduced during recovery vetoes only the affected planned URL", async (t) => {
  const home = await homeFor(t);
  await saveSession(home, "chatgpt", key, { conversationUrl: oldUrl, ...owned, retired: [retired(newUrl)] });
  const calls = [];
  const result = await offlineCleanup(home, async () => {
    await saveSession(home, "chatgpt", key, { retired: [retired(newUrl), retired(`${oldUrl}/`, { createdByRun: undefined, createdRunId: undefined })] });
  }, calls, "run-1");
  assert.deepEqual(calls, [newUrl]);
  assert.deepEqual(result.deleted, [newUrl]);
  assert.deepEqual(result.skipped, [{ conversationUrl: oldUrl, reason: "same_key_ownership_conflict" }]);
  assert.deepEqual(result.sessions[0].skipped, result.skipped);
  assert.equal((await loadSession(home, "chatgpt", key)).retired[1].deletedAt, null);
});

test("D11 consistent same-key aliases retain deduplication and tombstone precedence", async (t) => {
  const home = await homeFor(t);
  await saveSession(home, "chatgpt", key, { conversationUrl: oldUrl, ...owned,
    retired: [retired(`${oldUrl}/`), retired(newUrl), retired(`${newUrl}#gone`, {
      createdByRun: false, createdRunId: null, deletedAt: "2026-12-02T00:00:00.000Z", cleanupStatus: "gone" })] });
  const result = await cleanupCreatedConversations(home, "chatgpt", key, { dryRun: true });
  assert.deepEqual(result.wouldDelete, [oldUrl]);
  assert.deepEqual(result.skipped, []);
});
