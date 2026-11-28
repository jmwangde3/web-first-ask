import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  cleanupCreatedConversations,
  getConversationSessionPath,
  listCreatedConversations,
  loadSession,
  saveSession,
} from "../src/browser/conversation-store.js";

const execFileAsync = promisify(execFile);
const STORE_URL = new URL("../src/browser/conversation-store.js", import.meta.url);

const GONE_URL = "https://chatgpt.com/c/gone-1";
const GONE_URL_2 = "https://chatgpt.com/c/gone-2";
const LIVE_URL = "https://chatgpt.com/c/created-1";
const OTHER_URL = "https://chatgpt.com/c/other-9";

// R32 item 2 — the round-31 live verification (target 072342d, item 8)
// confirmed the gone behaviour (second `cleanup --all` run retried
// nothing) but could NOT confirm where the gone state is persisted:
// the verifier looked in `cleanup-deleted.json` (3 real deletion
// records, no gone records) and in the turns directory (no marker).
// This file proves the actual landing spot by reading the bytes on
// disk, bypassing loadSession, and by re-listing from a fresh process.
//
// Expected landing spot (conversation-store.js):
//   <home>/conversations/<provider>/sha256(conversationId).json
//   -> retired[] entry matching the URL:
//      { conversationUrl, deletedAt: <ISO timestamp>,
//        cleanupStatus: "gone", cleanupAttemptedAt: <ISO timestamp> }
// `cleanup-deleted.json` is never written or read by this codebase
// (full-repo grep: zero hits outside the round-31 verification record
// itself), so it cannot hold gone state.

async function withHome(run) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r32-gone-"));
  try {
    return await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

// Raw on-disk read: no loadSession, no validation, no defaults —
// exactly what a fresh process (or a verifier) finds in the file.
async function readRawSessionFile(home, provider, conversationId) {
  const key = createHash("sha256").update(conversationId).digest("hex");
  const expected = path.join(home, "conversations", provider, `${key}.json`);
  assert.equal(
    getConversationSessionPath(home, provider, conversationId),
    expected,
    "getConversationSessionPath must resolve to <home>/conversations/<provider>/sha256(conversationId).json",
  );
  return { file: expected, record: JSON.parse(await readFile(expected, "utf8")) };
}

function retiredEntryFor(record, url) {
  const entry = (record.retired || []).find((r) => r.conversationUrl === url);
  assert.ok(entry, `retired[] must contain an entry for ${url} on disk`);
  return entry;
}

// A genuinely fresh process: a new node instance imports the store
// module and lists from disk. The store keeps no in-memory cache
// (every call re-reads the file), so this is the "new process" case
// the round-31 verifier could not confirm.
async function listInFreshProcess(home, provider, conversationId) {
  const script = [
    `import { listCreatedConversations } from ${JSON.stringify(STORE_URL.href)};`,
    "const [home, provider, conversationId] = process.argv.slice(1); // node -e: argv[1] is the first user arg",
    "const targets = await listCreatedConversations(home, provider, conversationId);",
    "console.log(JSON.stringify(targets.map((t) => t.conversationUrl)));",
  ].join("\n");
  // Windows ESM rejects bare drive-letter paths
  // (ERR_UNSUPPORTED_ESM_URL_SCHEME): the specifier must stay a file://
  // URL on every platform — this is what failed all 4 tests on Windows.
  assert.ok(script.includes("file://"), "subprocess import specifier must be a file:// URL");
  const { stdout } = await execFileAsync(
    process.execPath,
    ["--input-type=module", "-e", script, home, provider, conversationId],
    { timeout: 30000 },
  );
  return JSON.parse(stdout.trim());
}

// The adapter's target-binding refusal for a session that no longer
// exists: opening the URL lands on "/" (no session content).
const mismatchToLanding = (url) => ({
  success: false,
  reason: "target_url_mismatch",
  expected: new URL(url).pathname,
  actual: "/",
});

test("R32 gone persistence: gone mark lands on disk (deletedAt + cleanupStatus gone) and a fresh process no longer lists it", async () => {
  await withHome(async (home) => {
    await saveSession(home, "chatgpt", "gone-key", {
      conversationUrl: GONE_URL,
      turnCount: 1,
      createdByRun: true,
      createdRunId: "run-g",
    });

    // Dry run first: nothing may be written to disk.
    const before = await readRawSessionFile(home, "chatgpt", "gone-key");
    const dry = await cleanupCreatedConversations(home, "chatgpt", "gone-key", { dryRun: true });
    assert.deepEqual(dry.gone, []);
    assert.deepEqual(dry.wouldDelete, [GONE_URL]);
    const afterDry = await readRawSessionFile(home, "chatgpt", "gone-key");
    assert.deepEqual(afterDry.record, before.record, "dry-run must not touch the session file on disk");
    assert.deepEqual(
      (await listCreatedConversations(home, "chatgpt", "gone-key")).map((t) => t.conversationUrl),
      [GONE_URL],
    );

    const result = await cleanupCreatedConversations(home, "chatgpt", "gone-key", {
      deleteConversation: async ({ conversationUrl }) => {
        assert.equal(conversationUrl, GONE_URL);
        return mismatchToLanding(conversationUrl);
      },
    });
    assert.equal(result.status, "done");
    assert.deepEqual(result.gone, [{ conversationUrl: GONE_URL, reason: "conversation_gone" }]);
    assert.deepEqual(result.failed, []);

    // On-disk evidence, read raw: the retired[] entry for this URL
    // carries deletedAt + cleanupStatus "gone".
    const { file, record } = await readRawSessionFile(home, "chatgpt", "gone-key");
    assert.ok(file.endsWith(path.join("conversations", "chatgpt", `${createHash("sha256").update("gone-key").digest("hex")}.json`)));
    const entry = retiredEntryFor(record, GONE_URL);
    assert.equal(entry.cleanupStatus, "gone");
    assert.equal(typeof entry.deletedAt, "string");
    assert.ok(Number.isFinite(Date.parse(entry.deletedAt)), "deletedAt must be a parseable timestamp");
    assert.equal(typeof entry.cleanupAttemptedAt, "string");
    assert.ok(Number.isFinite(Date.parse(entry.cleanupAttemptedAt)));

    // Fresh process (new node instance, re-reads from disk): the gone
    // URL is gone from the cleanup set — this is the round-31 item-8
    // second-run behaviour, now pinned to its on-disk cause.
    assert.deepEqual(await listInFreshProcess(home, "chatgpt", "gone-key"), []);
    assert.deepEqual(await listCreatedConversations(home, "chatgpt", "gone-key"), []);
  });
});

test("R32 gone persistence: a gone retired URL is reclaimed on disk while the current URL deletes normally", async () => {
  await withHome(async (home) => {
    await saveSession(home, "chatgpt", "mixed", {
      conversationUrl: GONE_URL_2,
      turnCount: 1,
      createdByRun: true,
      createdRunId: "run-m",
    });
    await saveSession(home, "chatgpt", "mixed", {
      conversationUrl: LIVE_URL,
      turnCount: 2,
      createdByRun: true,
      createdRunId: "run-m",
    });

    const result = await cleanupCreatedConversations(home, "chatgpt", "mixed", {
      deleteConversation: async ({ conversationUrl }) => {
        if (conversationUrl === GONE_URL_2) return mismatchToLanding(conversationUrl);
        return { success: true };
      },
    });
    assert.equal(result.status, "done");
    assert.deepEqual(result.gone, [{ conversationUrl: GONE_URL_2, reason: "conversation_gone" }]);
    assert.deepEqual(result.deleted, [LIVE_URL]);

    const { record } = await readRawSessionFile(home, "chatgpt", "mixed");
    const goneEntry = retiredEntryFor(record, GONE_URL_2);
    assert.equal(goneEntry.cleanupStatus, "gone");
    assert.ok(goneEntry.deletedAt, "gone retired entry stamps deletedAt on disk");
    const liveEntry = retiredEntryFor(record, LIVE_URL);
    assert.equal(liveEntry.cleanupStatus, "deleted");
    assert.ok(liveEntry.deletedAt);

    assert.deepEqual(await listInFreshProcess(home, "chatgpt", "mixed"), []);
  });
});

test("R32 gone persistence: uncertain failure writes no deletedAt on disk and stays listed in a fresh process", async () => {
  await withHome(async (home) => {
    await saveSession(home, "chatgpt", "other-key", {
      conversationUrl: GONE_URL,
      turnCount: 1,
      createdByRun: true,
      createdRunId: "run-o",
    });

    let hookCalls = 0;
    const failingHook = async () => {
      hookCalls += 1;
      return {
        success: false,
        reason: "target_url_mismatch",
        expected: "/c/gone-1",
        actual: new URL(OTHER_URL).pathname, // another live session, not "/"
      };
    };
    const result = await cleanupCreatedConversations(home, "chatgpt", "other-key", {
      deleteConversation: failingHook,
    });
    assert.equal(result.status, "partial");
    assert.deepEqual(result.gone, []);
    assert.deepEqual(result.failed, [{ conversationUrl: GONE_URL, reason: "target_url_mismatch" }]);

    // On disk: the entry is marked failed with deletedAt still null —
    // a real failure is never rewritten as gone or success.
    const { record } = await readRawSessionFile(home, "chatgpt", "other-key");
    const entry = retiredEntryFor(record, GONE_URL);
    assert.equal(entry.cleanupStatus, "failed");
    assert.equal(entry.deletedAt, null);

    // A fresh process still lists it, and the next run retries it.
    assert.deepEqual(await listInFreshProcess(home, "chatgpt", "other-key"), [GONE_URL]);
    await cleanupCreatedConversations(home, "chatgpt", "other-key", {
      deleteConversation: failingHook,
    });
    assert.equal(hookCalls, 2, "uncertain failure is retried on the next run");
    const afterRetry = await loadSession(home, "chatgpt", "other-key");
    assert.equal(afterRetry.retired[0].deletedAt, null);
  });
});

test("R32 gone persistence: dry-run writes nothing to disk (no deletedAt, no cleanupStatus)", async () => {
  await withHome(async (home) => {
    await saveSession(home, "chatgpt", "dry-key", {
      conversationUrl: GONE_URL,
      turnCount: 1,
      createdByRun: true,
      createdRunId: "run-d",
    });
    const before = await readRawSessionFile(home, "chatgpt", "dry-key");
    const dry = await cleanupCreatedConversations(home, "chatgpt", "dry-key", { dryRun: true });
    assert.deepEqual(dry.gone, []);
    assert.deepEqual(dry.wouldDelete, [GONE_URL]);
    const after = await readRawSessionFile(home, "chatgpt", "dry-key");
    assert.deepEqual(after.record, before.record, "dry-run must leave the session file byte-identical");
    // No retired entry exists at all: dry-run never calls markDeleted,
    // so nothing is stamped — the URL is still the live current URL.
    assert.deepEqual(after.record.retired, []);
    assert.equal(after.record.conversationUrl, GONE_URL);
    assert.deepEqual(await listInFreshProcess(home, "chatgpt", "dry-key"), [GONE_URL]);
  });
});
