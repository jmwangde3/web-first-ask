import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  cleanupCreatedConversations,
  listCreatedConversations,
  loadSession,
  saveSession,
} from "../src/browser/conversation-store.js";
import { deleteOneOffConversation, makeDeleteConversation } from "../src/engines/cdp-cleanup.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";

const GONE_URL = "https://chatgpt.com/c/gone-1";
const GONE_URL_2 = "https://chatgpt.com/c/gone-2";
const LIVE_URL = "https://chatgpt.com/c/created-1";
const OTHER_URL = "https://chatgpt.com/c/other-9";
const GEMINI_GONE_URL = "https://gemini.google.com/app/gone-1";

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
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r31-gone-"));
  try {
    return await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

// The adapter's target-binding refusal for a session that no longer
// exists: opening the URL lands on "/" (no session content).
const mismatchToLanding = (url) => ({
  success: false,
  reason: "target_url_mismatch",
  expected: new URL(url).pathname,
  actual: "/",
});

// --- Store level: cleanupCreatedConversations ---

test("R31 defect B store: redirect to / is conversation_gone, not failed, and is reclaimed", async () => {
  await withHome(async (home) => {
    await saveSession(home, "chatgpt", "gone-key", {
      conversationUrl: GONE_URL,
      turnCount: 1,
      createdByRun: true,
      createdRunId: "run-g",
    });

    // A dry run cannot confirm anything (no browser): the URL stays
    // listed and nothing is marked gone.
    const dry = await cleanupCreatedConversations(home, "chatgpt", "gone-key", { dryRun: true });
    assert.deepEqual(dry.gone, []);
    assert.deepEqual(dry.wouldDelete, [GONE_URL]);
    assert.deepEqual(
      (await listCreatedConversations(home, "chatgpt", "gone-key")).map((t) => t.conversationUrl),
      [GONE_URL],
    );

    const seen = [];
    let hookCalls = 0;
    const result = await cleanupCreatedConversations(home, "chatgpt", "gone-key", {
      deleteConversation: async ({ conversationUrl }) => {
        hookCalls += 1;
        assert.equal(conversationUrl, GONE_URL);
        return mismatchToLanding(conversationUrl);
      },
      onResult: async (entry) => { seen.push(entry); },
    });
    assert.equal(result.status, "done");
    assert.deepEqual(result.deleted, []);
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.gone, [{ conversationUrl: GONE_URL, reason: "conversation_gone" }]);
    assert.deepEqual(seen, [{ conversationUrl: GONE_URL, status: "gone", reason: "conversation_gone" }]);

    // Ledger: the record is kept, marked gone with a timestamp, and the
    // URL leaves the cleanup set — the next run never retries it.
    const record = await loadSession(home, "chatgpt", "gone-key");
    assert.equal(record.retired.length, 1);
    assert.equal(record.retired[0].conversationUrl, GONE_URL);
    assert.equal(record.retired[0].cleanupStatus, "gone");
    assert.ok(record.retired[0].deletedAt, "gone stamps deletedAt so the URL is reclaimed");
    assert.deepEqual(await listCreatedConversations(home, "chatgpt", "gone-key"), []);

    const again = await cleanupCreatedConversations(home, "chatgpt", "gone-key", {
      deleteConversation: async () => {
        hookCalls += 1;
        return { success: true };
      },
    });
    assert.equal(hookCalls, 1, "reclaimed: the hook is never called again for this URL");
    assert.deepEqual(again.deleted, []);
    assert.deepEqual(again.gone, []);
    assert.deepEqual(again.failed, []);
    assert.equal(again.status, "done");
  });
});

test("R31 defect B store: mismatch onto another /c/<id> stays a real failure and stays listed", async () => {
  await withHome(async (home) => {
    await saveSession(home, "chatgpt", "other-key", {
      conversationUrl: GONE_URL,
      turnCount: 1,
      createdByRun: true,
      createdRunId: "run-o",
    });
    const result = await cleanupCreatedConversations(home, "chatgpt", "other-key", {
      deleteConversation: async () => ({
        success: false,
        reason: "target_url_mismatch",
        expected: "/c/gone-1",
        actual: new URL(OTHER_URL).pathname,
      }),
    });
    assert.equal(result.status, "partial");
    assert.deepEqual(result.gone, []);
    assert.deepEqual(result.failed, [{ conversationUrl: GONE_URL, reason: "target_url_mismatch" }]);
    // A real failure stays listed for a later retry.
    assert.deepEqual(
      (await listCreatedConversations(home, "chatgpt", "other-key")).map((t) => t.conversationUrl),
      [GONE_URL],
    );
    const record = await loadSession(home, "chatgpt", "other-key");
    assert.equal(record.retired[0].cleanupStatus, "failed");
    assert.equal(record.retired[0].deletedAt, null);
  });
});

test("R31 defect B store: mismatch with no actual pathname is uncertain — failed, never reclaimed", async () => {
  await withHome(async (home) => {
    await saveSession(home, "gemini", "uncertain-key", {
      conversationUrl: GEMINI_GONE_URL,
      turnCount: 1,
      createdByRun: true,
      createdRunId: "run-u",
    });
    const result = await cleanupCreatedConversations(home, "gemini", "uncertain-key", {
      deleteConversation: async () => ({
        success: false,
        reason: "target_url_mismatch",
        expected: "/app/gone-1",
        // No `actual`: the evidence is missing, so this must NOT be
        // reclassified as gone.
      }),
    });
    assert.equal(result.status, "partial");
    assert.deepEqual(result.gone, []);
    assert.deepEqual(result.failed, [{ conversationUrl: GEMINI_GONE_URL, reason: "target_url_mismatch" }]);
    assert.deepEqual(
      (await listCreatedConversations(home, "gemini", "uncertain-key")).map((t) => t.conversationUrl),
      [GEMINI_GONE_URL],
    );
  });
});

test("R31 defect B store: one gone + one real failure stays partial; only the gone one is reclaimed", async () => {
  await withHome(async (home) => {
    // One session holding two created URLs (current + retired).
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
        return { success: false, reason: "delete_menu_not_opened" };
      },
    });
    assert.equal(result.status, "partial");
    assert.deepEqual(result.deleted, []);
    assert.deepEqual(result.gone, [{ conversationUrl: GONE_URL_2, reason: "conversation_gone" }]);
    assert.deepEqual(result.failed, [{ conversationUrl: LIVE_URL, reason: "delete_menu_not_opened" }]);
    // Only the live URL stays listed; the gone retired URL is reclaimed.
    assert.deepEqual(
      (await listCreatedConversations(home, "chatgpt", "mixed")).map((t) => t.conversationUrl),
      [LIVE_URL],
    );
    const record = await loadSession(home, "chatgpt", "mixed");
    const goneEntry = record.retired.find((r) => r.conversationUrl === GONE_URL_2);
    assert.equal(goneEntry.cleanupStatus, "gone");
    assert.ok(goneEntry.deletedAt);
  });
});

test("R31 defect B store: a gone retired URL is reclaimed while the current URL deletes normally", async () => {
  await withHome(async (home) => {
    await saveSession(home, "chatgpt", "retired-gone", {
      conversationUrl: GONE_URL,
      turnCount: 1,
      createdByRun: true,
      createdRunId: "run-r",
    });
    await saveSession(home, "chatgpt", "retired-gone", {
      conversationUrl: LIVE_URL,
      turnCount: 2,
      createdByRun: true,
      createdRunId: "run-r",
    });
    const result = await cleanupCreatedConversations(home, "chatgpt", "retired-gone", {
      deleteConversation: async ({ conversationUrl }) => {
        if (conversationUrl === GONE_URL) return mismatchToLanding(conversationUrl);
        return { success: true };
      },
    });
    assert.equal(result.status, "done");
    assert.deepEqual(result.deleted, [LIVE_URL]);
    assert.deepEqual(result.gone, [{ conversationUrl: GONE_URL, reason: "conversation_gone" }]);
    assert.deepEqual(result.failed, []);
    assert.deepEqual(await listCreatedConversations(home, "chatgpt", "retired-gone"), []);
  });
});

// --- del level: makeDeleteConversation passes the evidence through ---

test("R31 defect B del: legacy path passes actual/expected through failResult", async () => {
  const fakeCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        return { result: { value: mismatchToLanding(GONE_URL) } };
      }
      if (method === "Target.closeTarget") return {};
      throw new Error(`unexpected CDP ${method}`);
    },
    close: () => {},
  };
  const del = makeDeleteConversation({
    cdp: fakeCdp,
    driver: { openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }) },
    adapters: {
      chatgpt: { buildDeleteConversationJs: (url) => `delete(${JSON.stringify(url)})` },
    },
    sleep: async () => {},
    random: () => 0,
  });
  try {
    const res = await del({ provider: "chatgpt", conversationUrl: GONE_URL });
    assert.deepEqual(res, {
      success: false,
      reason: "target_url_mismatch",
      menuOpenMs: null,
      actual: "/",
      expected: "/c/gone-1",
    });
  } finally {
    await del.close();
  }
});

test("R31 defect B del: two-phase phase-1 mismatch passes actual through (no click dispatched)", async () => {
  const fakeCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        return { result: { value: mismatchToLanding(GONE_URL) } };
      }
      if (method === "Target.closeTarget") return {};
      throw new Error(`unexpected CDP ${method}`);
    },
    close: () => {},
  };
  const del = makeDeleteConversation({
    cdp: fakeCdp,
    driver: {
      openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }),
      dispatchTrustedClick: async () => { throw new Error("must not click a gone session"); },
    },
    adapters: {
      // Two-phase adapter without a settle probe: phase 1 runs first
      // and refuses the target before any click.
      chatgpt: {
        buildDeleteMenuButtonJs: (url) => `menu-button(${JSON.stringify(url)})`,
        buildDeleteMenuPollJs: (url) => `menu-poll(${JSON.stringify(url)})`,
      },
    },
    sleep: async () => {},
    random: () => 0,
  });
  try {
    const res = await del({ provider: "chatgpt", conversationUrl: GONE_URL });
    assert.equal(res.success, false);
    assert.equal(res.reason, "target_url_mismatch");
    assert.equal(res.actual, "/");
    assert.equal(res.expected, "/c/gone-1");
  } finally {
    await del.close();
  }
});

// --- CLI level: runCdpCommand cleanup, exit code + printing ---

function cliDeps({ evaluate, recoverCalls }) {
  const fakeCdp = {
    send: async (method, params) => {
      if (method === "Runtime.evaluate") {
        return { result: { value: evaluate(params.expression) } };
      }
      if (method === "Page.navigate") return {};
      if (method === "Target.closeTarget") return {};
      throw new Error(`unexpected CDP ${method}`);
    },
    close: () => {},
  };
  return {
    sleep: async () => {},
    random: () => 0,
    recoverBrowser: async () => {
      recoverCalls.count += 1;
      return { chrome: { port: 9222 } };
    },
    connectCdp: async () => fakeCdp,
    driver: {
      openTab: async (_cdp, url) => ({ targetId: `tab-${url}`, sessionId: "s1" }),
    },
    adapters: {
      chatgpt: { buildDeleteConversationJs: (url) => `delete(${JSON.stringify(url)})` },
      gemini: { buildDeleteConversationJs: (url) => `delete(${JSON.stringify(url)})` },
      claude: { buildDeleteConversationJs: (url) => `delete(${JSON.stringify(url)})` },
    },
  };
}

async function seedGoneAndLive(home) {
  await saveSession(home, "chatgpt", "gone-key", {
    conversationUrl: GONE_URL,
    turnCount: 1,
    createdByRun: true,
    createdRunId: "run-g",
  });
  await saveSession(home, "chatgpt", "live-key", {
    conversationUrl: LIVE_URL,
    turnCount: 1,
    createdByRun: true,
    createdRunId: "run-l",
  });
}

test("R31 defect B CLI: all-gone/deleted run exits 0 and reports gone; second run retries nothing", async () => {
  await withHome(async (home) => {
    await seedGoneAndLive(home);
    const recoverCalls = { count: 0 };
    const deps = {
      home,
      stdout: createMockStream(),
      stderr: createMockStream(),
      ...cliDeps({
        evaluate: (expr) => (expr.includes("gone-1") ? mismatchToLanding(GONE_URL) : { success: true }),
        recoverCalls,
      }),
    };

    const out1 = createMockStream();
    const first = await runCdpCommand(["cleanup", "--provider", "chatgpt", "--json"], { ...deps, stdout: out1 });
    assert.equal(first.code, 0);
    const parsed1 = JSON.parse(out1.output);
    assert.equal(parsed1.status, "done");
    assert.deepEqual(parsed1.deleted, [LIVE_URL]);
    assert.deepEqual(parsed1.failed, []);
    assert.deepEqual(parsed1.gone, [{ conversationUrl: GONE_URL, reason: "conversation_gone" }]);
    assert.deepEqual(parsed1.wouldDelete, []);
    assert.ok(parsed1.sessions.every((s) => Array.isArray(s.gone)));
    assert.equal(recoverCalls.count, 1);

    // Idempotent: the reclaimed gone URL is never attempted again, and
    // no browser launches when nothing is left to delete.
    const out2 = createMockStream();
    const second = await runCdpCommand(["cleanup", "--provider", "chatgpt", "--json"], { ...deps, stdout: out2 });
    assert.equal(second.code, 0);
    const parsed2 = JSON.parse(out2.output);
    assert.deepEqual(parsed2.deleted, []);
    assert.deepEqual(parsed2.gone, []);
    assert.deepEqual(parsed2.failed, []);
    assert.equal(parsed2.status, "done");
    assert.equal(recoverCalls.count, 1, "no browser launch when nothing is left to delete");
  });
});

test("R31 defect B CLI: a real failure still exits 1 with status partial, gone still reported", async () => {
  await withHome(async (home) => {
    await seedGoneAndLive(home);
    const recoverCalls = { count: 0 };
    const deps = {
      home,
      stdout: createMockStream(),
      stderr: createMockStream(),
      ...cliDeps({
        evaluate: (expr) => {
          if (expr.includes("gone-1")) return mismatchToLanding(GONE_URL);
          return { success: false, reason: "delete_menu_not_opened" };
        },
        recoverCalls,
      }),
    };
    const out = createMockStream();
    const res = await runCdpCommand(["cleanup", "--provider", "chatgpt", "--json"], { ...deps, stdout: out });
    assert.equal(res.code, 1);
    const parsed = JSON.parse(out.output);
    assert.equal(parsed.status, "partial");
    assert.deepEqual(parsed.deleted, []);
    assert.deepEqual(parsed.gone, [{ conversationUrl: GONE_URL, reason: "conversation_gone" }]);
    assert.deepEqual(parsed.failed, [{ conversationUrl: LIVE_URL, reason: "delete_menu_not_opened", menuOpenMs: null }]);
    // The failed URL stays listed for a retry; the gone one does not.
    assert.deepEqual(parsed.wouldDelete, [LIVE_URL]);
  });
});

test("R31 defect B CLI: text mode prints gone on stdout, never on stderr, with a gone count", async () => {
  await withHome(async (home) => {
    await seedGoneAndLive(home);
    const recoverCalls = { count: 0 };
    const stdout = createMockStream();
    const stderr = createMockStream();
    const res = await runCdpCommand(["cleanup", "--provider", "chatgpt"], {
      home,
      stdout,
      stderr,
      ...cliDeps({
        evaluate: (expr) => (expr.includes("gone-1") ? mismatchToLanding(GONE_URL) : { success: true }),
        recoverCalls,
      }),
    });
    assert.equal(res.code, 0);
    assert.ok(stdout.output.includes(`[cdp] cleanup: already gone ${GONE_URL} (conversation_gone)`));
    assert.ok(stdout.output.includes(`[cdp] cleanup: deleted ${LIVE_URL}`));
    assert.ok(stdout.output.includes("deleted 1, failed 0, kept 0, gone 1"), stdout.output);
    assert.equal(stderr.output, "", "no failure line for a gone session");
    assert.ok(!stderr.output.includes("gone-1"));
  });
});

test("R31 defect B CLI: gone-only text run still says nothing to delete, with the gone line", async () => {
  await withHome(async (home) => {
    await saveSession(home, "chatgpt", "gone-only", {
      conversationUrl: GONE_URL,
      turnCount: 1,
      createdByRun: true,
      createdRunId: "run-g",
    });
    const recoverCalls = { count: 0 };
    const stdout = createMockStream();
    const stderr = createMockStream();
    const res = await runCdpCommand(["cleanup", "--provider", "chatgpt"], {
      home,
      stdout,
      stderr,
      ...cliDeps({ evaluate: () => mismatchToLanding(GONE_URL), recoverCalls }),
    });
    assert.equal(res.code, 0);
    assert.ok(stdout.output.includes(`[cdp] cleanup: already gone ${GONE_URL} (conversation_gone)`));
    assert.ok(stdout.output.includes("[cdp] cleanup: nothing created by this tool to delete"));
    assert.equal(stderr.output, "");
  });
});

// --- integration: deleteOneOffConversation translates gone the same way ---
// The --url entry and the ask auto-cleanup callers all go through this
// function; without the translation here they would keep reporting a
// positively-confirmed-gone session as failed/target_url_mismatch.

test("R31 defect B integration: deleteOneOffConversation reports a gone session as gone, not failed", async () => {
  await withHome(async (home) => {
    const fakeCdp = {
      send: async (method) => {
        if (method === "Runtime.evaluate") {
          return { result: { value: mismatchToLanding(GONE_URL) } };
        }
        if (method === "Target.closeTarget") return {};
        throw new Error(`unexpected CDP ${method}`);
      },
      close: () => {},
    };
    const outcome = await deleteOneOffConversation({
      home,
      provider: "chatgpt",
      conversationUrl: GONE_URL,
      recover: async () => ({ chrome: { port: 9222 } }),
      connect: async () => fakeCdp,
      driver: { openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }) },
      adapters: {
        chatgpt: { buildDeleteConversationJs: (url) => `delete(${JSON.stringify(url)})` },
      },
    });
    assert.deepEqual(outcome, {
      status: "gone",
      provider: "chatgpt",
      conversationUrl: GONE_URL,
      reason: "conversation_gone",
    });
  });
});

test("R31 defect B integration: deleteOneOffConversation keeps a real mismatch as failed", async () => {
  await withHome(async (home) => {
    const fakeCdp = {
      send: async (method) => {
        if (method === "Runtime.evaluate") {
          return {
            result: {
              value: {
                success: false,
                reason: "target_url_mismatch",
                expected: "/c/gone-1",
                actual: new URL(OTHER_URL).pathname,
              },
            },
          };
        }
        if (method === "Target.closeTarget") return {};
        throw new Error(`unexpected CDP ${method}`);
      },
      close: () => {},
    };
    const outcome = await deleteOneOffConversation({
      home,
      provider: "chatgpt",
      conversationUrl: GONE_URL,
      recover: async () => ({ chrome: { port: 9222 } }),
      connect: async () => fakeCdp,
      driver: { openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }) },
      adapters: {
        chatgpt: { buildDeleteConversationJs: (url) => `delete(${JSON.stringify(url)})` },
      },
    });
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.reason, "target_url_mismatch");
  });
});
