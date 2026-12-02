import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { maybeRepoFallback } from "../src/engines/cdp-repo-fallback.js";
import { startBroker } from "../src/broker/server.js";
import { loadSession, saveSession } from "../src/browser/conversation-store.js";
import { writeGeminiQuarantine } from "../src/broker/gemini-quarantine-store.js";

const CHATGPT_CREATED_1 = "https://chatgpt.com/c/created-1";
const CHATGPT_CREATED_2 = "https://chatgpt.com/c/created-2";
const CHATGPT_PREEXISTING = "https://chatgpt.com/c/pre-existing-1";
const GEMINI_CREATED = "https://gemini.google.com/app/created-1";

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
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-cleanup-f7f8-"));
  try {
    return await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function seedCleanupSessions(home) {
  await saveSession(home, "chatgpt", "run-created", {
    conversationUrl: CHATGPT_CREATED_1,
    turnCount: 1,
    createdByRun: true,
    createdRunId: "run-1",
  });
  await saveSession(home, "chatgpt", "run-created-2", {
    conversationUrl: CHATGPT_CREATED_2,
    turnCount: 1,
    createdByRun: true,
    createdRunId: "run-2",
  });
  await saveSession(home, "chatgpt", "pre", {
    conversationUrl: CHATGPT_PREEXISTING,
    turnCount: 1,
  });
  await saveSession(home, "gemini", "g-created", {
    conversationUrl: GEMINI_CREATED,
    turnCount: 1,
    createdByRun: true,
    createdRunId: "run-1",
  });
}

function throwingBrowser() {
  return async () => {
    throw new Error("browser must not launch");
  };
}

// --- F7: explicit cleanup trigger ---

test("F7 cleanup dry-run lists only created-by-run conversations; pre-existing never listed", async () => {
  await withHome(async (home) => {
    await seedCleanupSessions(home);
    const stdout = createMockStream();
    const res = await runCdpCommand(["cleanup", "--dry-run", "--json"], {
      home,
      stdout,
      stderr: createMockStream(),
      recoverBrowser: throwingBrowser(),
    });
    assert.equal(res.code, 0);
    const parsed = JSON.parse(stdout.output);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.status, "done");
    assert.deepEqual(parsed.deleted, []);
    assert.deepEqual([...parsed.wouldDelete].sort(), [CHATGPT_CREATED_1, CHATGPT_CREATED_2, GEMINI_CREATED].sort());
    assert.ok(!parsed.wouldDelete.includes(CHATGPT_PREEXISTING));
  });
});

test("Gemini quarantine narrows default bulk cleanup to ChatGPT and Claude without blocking them", async () => {
  await withHome(async (home) => {
    await seedCleanupSessions(home);
    await writeGeminiQuarantine(home, {
      triggerTurnId: "restricted-gemini",
      reason: "account_restricted",
      category: "account_restriction",
      signal: "account_restriction_text",
      detectedAt: new Date().toISOString(),
      globalStopPending: false,
    });
    const stdout = createMockStream();
    const res = await runCdpCommand(["cleanup", "--dry-run", "--json"], {
      home, stdout, stderr: createMockStream(), recoverBrowser: throwingBrowser(),
    });
    assert.equal(res.code, 0);
    const parsed = JSON.parse(stdout.output);
    assert.deepEqual([...parsed.wouldDelete].sort(), [CHATGPT_CREATED_1, CHATGPT_CREATED_2].sort());
    assert.ok(!parsed.wouldDelete.includes(GEMINI_CREATED));
  });
});

test("explicit Gemini cleanup is refused while the Gemini quarantine is active", async () => {
  await withHome(async (home) => {
    await seedCleanupSessions(home);
    await writeGeminiQuarantine(home, {
      triggerTurnId: "restricted-gemini",
      reason: "account_restricted",
      category: "account_restriction",
      signal: "account_restriction_text",
      detectedAt: new Date().toISOString(),
      globalStopPending: false,
    });
    const res = await runCdpCommand(["cleanup", "--provider", "gemini", "--json"], {
      home, stdout: createMockStream(), stderr: createMockStream(), recoverBrowser: throwingBrowser(),
    });
    assert.equal(res.code, 1);
    assert.equal(res.error?.code, "GEMINI_QUARANTINED");
  });
});

test("F7 cleanup dry-run: --conversation-id scopes to one session; --run-id narrows to one run", async () => {
  await withHome(async (home) => {
    await seedCleanupSessions(home);

    const scopedOut = createMockStream();
    const scoped = await runCdpCommand(
      ["cleanup", "--provider", "chatgpt", "--conversation-id", "run-created", "--dry-run", "--json"],
      { home, stdout: scopedOut, stderr: createMockStream(), recoverBrowser: throwingBrowser() },
    );
    assert.equal(scoped.code, 0);
    assert.deepEqual(JSON.parse(scopedOut.output).wouldDelete, [CHATGPT_CREATED_1]);

    const runOut = createMockStream();
    const byRun = await runCdpCommand(
      ["cleanup", "--run-id", "run-2", "--dry-run", "--json"],
      { home, stdout: runOut, stderr: createMockStream(), recoverBrowser: throwingBrowser() },
    );
    assert.equal(byRun.code, 0);
    assert.deepEqual(JSON.parse(runOut.output).wouldDelete, [CHATGPT_CREATED_2]);

    const otherRunOut = createMockStream();
    const otherRun = await runCdpCommand(
      ["cleanup", "--run-id", "no-such-run", "--dry-run", "--json"],
      { home, stdout: otherRunOut, stderr: createMockStream(), recoverBrowser: throwingBrowser() },
    );
    assert.equal(otherRun.code, 0);
    assert.deepEqual(JSON.parse(otherRunOut.output).wouldDelete, []);
  });
});

test("F7 cleanup: --conversation-id without --provider is rejected", async () => {
  await withHome(async (home) => {
    const res = await runCdpCommand(
      ["cleanup", "--conversation-id", "run-created", "--dry-run", "--json"],
      { home, stdout: createMockStream(), stderr: createMockStream() },
    );
    assert.equal(res.code, 1);
    assert.equal(res.error?.code, "INVALID_ARGUMENT");
  });
});

test("F7 cleanup deletes exactly the created set, is idempotent, never touches pre-existing", async () => {
  await withHome(async (home) => {
    await seedCleanupSessions(home);
    const evaluateCalls = [];
    let recoverCalls = 0;
    const fakeCdp = {
      send: async (method, params) => {
        if (method === "Runtime.evaluate") {
          evaluateCalls.push(params.expression);
          return { result: { value: { success: true } } };
        }
        if (method === "Target.closeTarget") return {};
        throw new Error(`unexpected CDP ${method}`);
      },
      close: () => {},
    };
    const deps = {
      home,
      stdout: createMockStream(),
      stderr: createMockStream(),
      // D11: the bulk hook paces 4–6 s between deletes and 10–20 s
      // between batches for real; tests inject an instant sleep.
      sleep: async () => {},
      random: () => 0,
      recoverBrowser: async () => {
        recoverCalls += 1;
        return { chrome: { port: 9222 } };
      },
      connectCdp: async (port) => {
        assert.equal(port, 9222);
        return fakeCdp;
      },
      driver: {
        openTab: async (_cdp, url) => ({ targetId: `tab-${url}`, sessionId: "s1" }),
      },
      adapters: {
        chatgpt: { buildDeleteConversationJs: (url) => `delete(${JSON.stringify(url)})` },
        gemini: { buildDeleteConversationJs: (url) => `delete(${JSON.stringify(url)})` },
        claude: { buildDeleteConversationJs: (url) => `delete(${JSON.stringify(url)})` },
      },
    };

    const out1 = createMockStream();
    const first = await runCdpCommand(["cleanup", "--provider", "chatgpt", "--json"], { ...deps, stdout: out1 });
    assert.equal(first.code, 0);
    const parsed1 = JSON.parse(out1.output);
    assert.deepEqual([...parsed1.deleted].sort(), [CHATGPT_CREATED_1, CHATGPT_CREATED_2].sort());
    assert.deepEqual(parsed1.failed, []);
    assert.deepEqual(parsed1.wouldDelete, []);
    // Each created URL was evaluated exactly once, via the adapter's script.
    for (const url of [CHATGPT_CREATED_1, CHATGPT_CREATED_2]) {
      assert.equal(evaluateCalls.filter((expr) => expr.includes(url)).length, 1);
    }
    assert.ok(!evaluateCalls.some((expr) => expr.includes("pre-existing")));
    assert.equal(recoverCalls, 1);

    // The gemini created conversation is untouched by a chatgpt-scoped run.
    assert.equal((await loadSession(home, "gemini", "g-created")).createdByRun, true);
    const geminiOut = createMockStream();
    await runCdpCommand(["cleanup", "--provider", "gemini", "--dry-run", "--json"], {
      home, stdout: geminiOut, stderr: createMockStream(), recoverBrowser: throwingBrowser(),
    });
    assert.deepEqual(JSON.parse(geminiOut.output).wouldDelete, [GEMINI_CREATED]);

    // Idempotent: a second run deletes nothing and does not launch Chrome.
    const out2 = createMockStream();
    const second = await runCdpCommand(["cleanup", "--provider", "chatgpt", "--json"], { ...deps, stdout: out2 });
    assert.equal(second.code, 0);
    const parsed2 = JSON.parse(out2.output);
    assert.deepEqual(parsed2.deleted, []);
    assert.deepEqual(parsed2.wouldDelete, []);
    assert.equal(recoverCalls, 1, "no browser launch when nothing is left to delete");

    // The pre-existing session record is byte-identical in meaning: still
    // pre-existing, still pointing at its URL, never marked deleted.
    const pre = await loadSession(home, "chatgpt", "pre");
    assert.equal(pre.createdByRun, false);
    assert.equal(pre.conversationUrl, CHATGPT_PREEXISTING);
    assert.deepEqual(pre.retired, []);
  });
});

// --- D11: bulk mode + --all / --keep-unfinished / --keep-named ---

const CHATGPT_MULTI_OLD = "https://chatgpt.com/c/multi-old";
const CHATGPT_MULTI_NEW = "https://chatgpt.com/c/multi-new";

async function seedMultiUrlSession(home) {
  // One chatgpt session holding TWO created URLs (current + retired):
  // the second save retires the first URL, both flagged createdByRun.
  await saveSession(home, "chatgpt", "multi", {
    conversationUrl: CHATGPT_MULTI_OLD,
    turnCount: 1,
    createdByRun: true,
    createdRunId: "run-1",
  });
  await saveSession(home, "chatgpt", "multi", {
    conversationUrl: CHATGPT_MULTI_NEW,
    turnCount: 2,
    createdByRun: true,
    createdRunId: "run-1",
  });
  await saveSession(home, "gemini", "g-created", {
    conversationUrl: GEMINI_CREATED,
    turnCount: 1,
    createdByRun: true,
    createdRunId: "run-1",
  });
}

function bulkDeps({ sleepCalls = [], openTabCalls = [], navigateCalls = [], navigateThrows = false } = {}) {
  const fakeCdp = {
    send: async (method, params) => {
      if (method === "Runtime.evaluate") {
        return { result: { value: { success: true } } };
      }
      if (method === "Page.navigate") {
        navigateCalls.push(params?.url);
        if (navigateThrows) throw new Error("stale tab");
        return {};
      }
      if (method === "Target.closeTarget") return {};
      throw new Error(`unexpected CDP ${method}`);
    },
    close: () => {},
  };
  return {
    fakeCdp,
    sleepCalls,
    openTabCalls,
    navigateCalls,
    recoverBrowser: async () => ({ chrome: { port: 9222 } }),
    connectCdp: async () => fakeCdp,
    driver: {
      openTab: async (_cdp, url) => {
        openTabCalls.push(url);
        return { targetId: `tab-${openTabCalls.length}`, sessionId: "s1" };
      },
    },
    adapters: {
      chatgpt: { buildDeleteConversationJs: (url) => `delete(${JSON.stringify(url)})` },
      gemini: { buildDeleteConversationJs: (url) => `delete(${JSON.stringify(url)})` },
      claude: { buildDeleteConversationJs: (url) => `delete(${JSON.stringify(url)})` },
    },
    sleep: async (ms) => { sleepCalls.push(ms); },
    random: () => 0,
  };
}

test("D11 bulk: one tab per provider, navigated between URLs, 4-6 s spacing + 10-20 s batch pause", async () => {
  await withHome(async (home) => {
    await seedMultiUrlSession(home);
    const openTabCalls = [];
    const navigateCalls = [];
    const sleepCalls = [];
    const deps = bulkDeps({ openTabCalls, navigateCalls, sleepCalls });
    const stdout = createMockStream();
    const res = await runCdpCommand(["cleanup", "--json"], {
      home, stdout, stderr: createMockStream(), ...deps,
    });
    assert.equal(res.code, 0);
    const parsed = JSON.parse(stdout.output);
    assert.deepEqual([...parsed.deleted].sort(), [CHATGPT_MULTI_OLD, CHATGPT_MULTI_NEW, GEMINI_CREATED].sort());
    assert.deepEqual(parsed.failed, []);
    // One tab opened per provider (chatgpt opened once for its two URLs,
    // gemini once for its one); the chatgpt tab is navigated from the
    // current URL to the retired one (listCreatedConversations yields the
    // current URL first, retired entries after).
    assert.equal(openTabCalls.length, 2, `openTab calls: ${JSON.stringify(openTabCalls)}`);
    assert.deepEqual(navigateCalls, [CHATGPT_MULTI_OLD]);
    assert.deepEqual(parsed.bulk, { tabsOpened: 2, navigations: 1, deletes: 3 });
    // Inter-delete spacing (4000 ms with random() = 0) before the 2nd and
    // 3rd deletes, one 10000 ms batch pause between the sessions.
    assert.deepEqual(sleepCalls, [4000, 10000, 4000]);
  });
});

test("D11 bulk: a failed navigate falls back to a fresh tab and still deletes", async () => {
  await withHome(async (home) => {
    await seedMultiUrlSession(home);
    const openTabCalls = [];
    const navigateCalls = [];
    const deps = bulkDeps({ openTabCalls, navigateCalls, navigateThrows: true });
    const stdout = createMockStream();
    const res = await runCdpCommand(["cleanup", "--provider", "chatgpt", "--json"], {
      home, stdout, stderr: createMockStream(), ...deps,
    });
    assert.equal(res.code, 0);
    const parsed = JSON.parse(stdout.output);
    assert.deepEqual([...parsed.deleted].sort(), [CHATGPT_MULTI_OLD, CHATGPT_MULTI_NEW].sort());
    assert.equal(openTabCalls.length, 2, "one fresh tab per URL when navigate fails");
    assert.equal(navigateCalls.length, 1);
  });
});

test("D11 flags: --keep-unfinished keeps a session with a running turn, deletes finished ones", async () => {
  await withHome(async (home) => {
    await seedCleanupSessions(home);
    const { recordTurn } = await import("../src/broker/turn-store.js");
    await recordTurn(home, {
      id: "turn-running-1",
      requestId: "req-running-1",
      provider: "chatgpt",
      conversationId: "run-created",
      state: "running",
      conversationUrl: CHATGPT_CREATED_1,
    });

    const dryOut = createMockStream();
    const dry = await runCdpCommand(["cleanup", "--keep-unfinished", "--dry-run", "--json"], {
      home, stdout: dryOut, stderr: createMockStream(), recoverBrowser: throwingBrowser(),
    });
    assert.equal(dry.code, 0);
    const dryParsed = JSON.parse(dryOut.output);
    assert.ok(!dryParsed.wouldDelete.includes(CHATGPT_CREATED_1), "running session is not a delete target");
    assert.ok(dryParsed.wouldDelete.includes(CHATGPT_CREATED_2));
    assert.ok(dryParsed.wouldDelete.includes(GEMINI_CREATED));
    assert.deepEqual(dryParsed.skipped, [{ conversationUrl: CHATGPT_CREATED_1, reason: "unfinished_turn" }]);

    const openTabCalls = [];
    const deps = bulkDeps({ openTabCalls });
    const out = createMockStream();
    const real = await runCdpCommand(["cleanup", "--keep-unfinished", "--json"], {
      home, stdout: out, stderr: createMockStream(), ...deps,
    });
    assert.equal(real.code, 0);
    const parsed = JSON.parse(out.output);
    assert.deepEqual([...parsed.deleted].sort(), [CHATGPT_CREATED_2, GEMINI_CREATED].sort());
    assert.deepEqual(parsed.skipped, [{ conversationUrl: CHATGPT_CREATED_1, reason: "unfinished_turn" }]);
    const kept = await loadSession(home, "chatgpt", "run-created");
    assert.equal(kept.conversationUrl, CHATGPT_CREATED_1);
    assert.deepEqual(kept.retired, []);
  });
});

test("D11 flags: --keep-named keeps every stored (named) session and never launches a browser", async () => {
  await withHome(async (home) => {
    await seedCleanupSessions(home);
    const dryOut = createMockStream();
    const dry = await runCdpCommand(["cleanup", "--keep-named", "--dry-run", "--json"], {
      home, stdout: dryOut, stderr: createMockStream(), recoverBrowser: throwingBrowser(),
    });
    assert.equal(dry.code, 0);
    const dryParsed = JSON.parse(dryOut.output);
    assert.deepEqual(dryParsed.wouldDelete, []);
    assert.deepEqual(
      [...dryParsed.skipped].sort((a, b) => a.conversationUrl.localeCompare(b.conversationUrl)),
      [CHATGPT_CREATED_1, CHATGPT_CREATED_2, GEMINI_CREATED].map((url) => ({ conversationUrl: url, reason: "named_session_kept" })),
    );

    let recoverCalls = 0;
    const out = createMockStream();
    const real = await runCdpCommand(["cleanup", "--keep-named", "--json"], {
      home,
      stdout: out,
      stderr: createMockStream(),
      recoverBrowser: async () => {
        recoverCalls += 1;
        return { chrome: { port: 9222 } };
      },
    });
    assert.equal(real.code, 0);
    assert.deepEqual(JSON.parse(out.output).deleted, []);
    assert.equal(recoverCalls, 0, "no browser launch when nothing is left to delete");
  });
});

test("D11 flags: --all lists the whole created set; --all with --conversation-id is rejected", async () => {
  await withHome(async (home) => {
    await seedCleanupSessions(home);
    const allOut = createMockStream();
    const all = await runCdpCommand(["cleanup", "--all", "--dry-run", "--json"], {
      home, stdout: allOut, stderr: createMockStream(), recoverBrowser: throwingBrowser(),
    });
    assert.equal(all.code, 0);
    assert.deepEqual(
      [...JSON.parse(allOut.output).wouldDelete].sort(),
      [CHATGPT_CREATED_1, CHATGPT_CREATED_2, GEMINI_CREATED].sort(),
    );

    const bad = await runCdpCommand(
      ["cleanup", "--all", "--provider", "chatgpt", "--conversation-id", "run-created", "--dry-run", "--json"],
      { home, stdout: createMockStream(), stderr: createMockStream() },
    );
    assert.equal(bad.code, 1);
    assert.equal(bad.error?.code, "INVALID_ARGUMENT");
  });
});

// --- F8: REPO_UNREADABLE is advisory on the CDP path ---

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();

async function makeGitRepo() {
  const root = await mkdtemp(path.join(os.tmpdir(), "wfa-f8-repo-"));
  git(root, "init", "-q");
  git(root, "config", "user.email", "a@example.test");
  git(root, "config", "user.name", "Test");
  await writeFile(path.join(root, "app.js"), "export const answer = 42;\n", "utf8");
  git(root, "add", ".");
  git(root, "commit", "-qm", "first");
  return root;
}

function mockBroker({ parentTurn, fallbackTurn }) {
  const created = [];
  const waits = [];
  const record = { instanceId: "test", pid: 1, port: 1 };
  return {
    record,
    created,
    waits,
    ensureBroker: async () => record,
    createTurn: async (_record, payload) => {
      created.push(payload);
      const id = created.length === 1 ? "parent-turn-id" : "fallback-turn-id";
      return { status: 202, json: { id, requestId: payload.requestId, state: "queued" } };
    },
    waitForTurn: async ({ turnId }) => {
      waits.push(turnId);
      if (turnId === "parent-turn-id") return parentTurn;
      return fallbackTurn;
    },
  };
}

const PARENT_SENTINEL = {
  id: "parent-turn-id",
  state: "completed",
  text: "REPO_UNREADABLE",
  reason: null,
  conversationId: "conv-1",
  provider: "chatgpt",
};
const FALLBACK_ANSWER = {
  id: "fallback-turn-id",
  state: "completed",
  text: "bundled answer",
  reason: null,
  conversationId: "conv-1",
  provider: "chatgpt",
};

test("F8 CDP ask reports the sentinel without implicitly packaging or creating a second turn", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-f8-home-"));
  const repoRoot = await makeGitRepo();
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(repoRoot, { recursive: true, force: true });
  });
  const broker = mockBroker({ parentTurn: PARENT_SENTINEL, fallbackTurn: FALLBACK_ANSWER });
  const stdout = createMockStream();
  const res = await runCdpCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "read the repo and answer the question",
      "--request-id", "parent-req-1", "--conversation-id", "conv-1",
      "--workspace", repoRoot, "--no-stage", "--json"],
    { home, stdout, stderr: createMockStream(), ...broker },
  );
  assert.equal(res.code, 0);
  assert.equal(broker.created.length, 1);
  assert.deepEqual(broker.waits, ["parent-turn-id"]);
  assert.equal(broker.created[0].requestId, "parent-req-1");
  assert.equal(broker.created[0].files?.length ?? 0, 0);
  await assert.rejects(lstat(path.join(repoRoot, ".wfa")), { code: "ENOENT" });
  const parsed = JSON.parse(stdout.output);
  assert.equal(parsed.status, "completed");
  assert.equal(parsed.text, "REPO_UNREADABLE");
  assert.equal(parsed.id, "parent-turn-id");
  assert.equal(parsed.repoFallback.action, "none");
  assert.equal(parsed.repoFallback.reason, "explicit-code-task-required");
  assert.match(parsed.repoFallback.recoveryHint, /--code-task/);
});

test("F8 CDP ask issues no fallback turn when the sentinel is absent", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-f8-home-"));
  const repoRoot = await makeGitRepo();
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(repoRoot, { recursive: true, force: true });
  });

  const broker = mockBroker({
    parentTurn: { ...PARENT_SENTINEL, text: "a normal answer" },
    fallbackTurn: FALLBACK_ANSWER,
  });
  const stdout = createMockStream();
  const res = await runCdpCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "read the repo and answer the question",
      "--request-id", "parent-req-1", "--conversation-id", "conv-1",
      "--workspace", repoRoot, "--no-stage", "--json"],
    {
      home, stdout, stderr: createMockStream(),
      ensureBroker: broker.ensureBroker,
      createTurn: broker.createTurn,
      waitForTurn: broker.waitForTurn,
    },
  );

  assert.equal(res.code, 0);
  assert.equal(broker.created.length, 1, "no fallback turn without the sentinel");
  const parsed = JSON.parse(stdout.output);
  assert.equal(parsed.text, "a normal answer");
  assert.equal(parsed.repoFallback, undefined);
});

test("F8 CDP ask with explicit code-task packages once and never resends the snapshot on a sentinel", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-f8-home-"));
  const repoRoot = await makeGitRepo();
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(repoRoot, { recursive: true, force: true });
  });
  const broker = mockBroker({ parentTurn: PARENT_SENTINEL, fallbackTurn: FALLBACK_ANSWER });
  const stdout = createMockStream();
  const stderr = createMockStream();
  const archiveFile = path.join(home, "snapshot.txt");
  await writeFile(archiveFile, "fixture snapshot\n");
  let prepares = 0;
  const res = await runCdpCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "inspect the code",
      "--request-id", "parent-req-1", "--conversation-id", "conv-1",
      "--workspace", repoRoot, "--code-task", "--no-stage", "--json"],
    { home, stdout, stderr, ...broker,
      prepareCodeTask: async () => {
        prepares += 1;
        return { archiveFile, archiveName: "snapshot.txt", format: "text", stats: { files: 1, textBytes: 17 } };
      },
    },
  );
  assert.equal(res.code, 0);
  assert.equal(prepares, 1);
  assert.equal(broker.created.length, 1);
  assert.deepEqual(broker.created[0].files, [archiveFile]);
  assert.deepEqual(broker.waits, ["parent-turn-id"]);
  await assert.rejects(lstat(path.join(repoRoot, ".wfa")), { code: "ENOENT" });
  const parsed = JSON.parse(stdout.output);
  assert.equal(parsed.text, "REPO_UNREADABLE");
  assert.equal(parsed.repoFallback.action, "none");
  assert.equal(parsed.repoFallback.reason, "bundle-already-sent");
  assert.match(parsed.repoFallback.recoveryHint, /inspect/i);
});

test("F8 CDP ask gives the same advisory without probing a non-repository workspace", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-f8-home-"));
  const plainDir = await mkdtemp(path.join(os.tmpdir(), "wfa-f8-plain-"));
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(plainDir, { recursive: true, force: true });
  });

  const broker = mockBroker({ parentTurn: PARENT_SENTINEL, fallbackTurn: FALLBACK_ANSWER });
  const stdout = createMockStream();
  const res = await runCdpCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "read the repo and answer the question",
      "--request-id", "parent-req-1", "--conversation-id", "conv-1",
      "--workspace", plainDir, "--no-stage", "--json"],
    {
      home, stdout, stderr: createMockStream(),
      ensureBroker: broker.ensureBroker,
      createTurn: broker.createTurn,
      waitForTurn: broker.waitForTurn,
    },
  );

  assert.equal(res.code, 0);
  assert.equal(broker.created.length, 1, "no fallback without a local repository");
  const parsed = JSON.parse(stdout.output);
  assert.equal(parsed.text, "REPO_UNREADABLE", "parent answer is kept");
  assert.equal(parsed.repoFallback.action, "none");
  assert.equal(parsed.repoFallback.reason, "explicit-code-task-required");
});

test("F8 default advisor does not invoke repository or broker hooks and ignores intervention results", async () => {
  let calls = 0;
  const forbidden = async () => { calls += 1; throw new Error("unexpected side effect"); };
  const hooks = { probeArchive: forbidden, buildArchive: forbidden, buildBundle: forbidden,
    createTurn: forbidden, waitForTurn: forbidden };
  const result = await maybeRepoFallback({ turn: PARENT_SENTINEL, ...hooks });
  assert.equal(result.attempted, false);
  assert.equal(result.decision.reason, "explicit-code-task-required");
  for (const turn of [
    { ...PARENT_SENTINEL, state: "running" },
    { ...PARENT_SENTINEL, state: "needs_human", reason: "provider_rate_limited" },
    { ...PARENT_SENTINEL, evidence: { providerStop: { reason: "provider_rate_limited" } } },
    { ...PARENT_SENTINEL, providerRestriction: { reason: "security_challenge" } },
    { ...PARENT_SENTINEL, text: "The literal REPO_UNREADABLE is a sentinel." },
  ]) {
    assert.deepEqual(await maybeRepoFallback({ turn, ...hooks }), { attempted: false });
  }
  assert.equal(calls, 0);
});

test("F8 default CLI fan-out preserves the parent sentinel and reports the advisory without a second turn", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-f8-home-"));
  const repoRoot = await makeGitRepo();
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(repoRoot, { recursive: true, force: true });
  });
  const broker = mockBroker({ parentTurn: PARENT_SENTINEL, fallbackTurn: FALLBACK_ANSWER });
  const stdout = createMockStream();
  const res = await runCdpCommand(
    ["ask", "--providers", "chatgpt", "--prompt", "inspect the repository",
      "--request-id", "fan-parent", "--workspace", repoRoot, "--no-stage", "--no-cleanup"],
    { home, stdout, stderr: createMockStream(), ...broker },
  );
  assert.equal(res.code, 0);
  assert.equal(broker.created.length, 1);
  assert.deepEqual(broker.waits, ["parent-turn-id"]);
  const [entry] = res.result.results;
  assert.equal(entry.turnId, "parent-turn-id");
  assert.equal(entry.repoFallback.reason, "explicit-code-task-required");
  assert.match(stdout.output, /--code-task/);
  assert.equal(await readFile(entry.resultPath, "utf8"), "REPO_UNREADABLE");
  const record = JSON.parse(await readFile(path.join(res.result.runDir, "fanout.json"), "utf8"));
  assert.deepEqual(record.results[0].repoFallback, entry.repoFallback);
  await assert.rejects(lstat(path.join(repoRoot, ".wfa")), { code: "ENOENT" });
});

test("F8 default CLI retry-provider reports the sentinel without a further automatic retry", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-f8-home-"));
  const repoRoot = await makeGitRepo();
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(repoRoot, { recursive: true, force: true });
  });
  const first = mockBroker({ parentTurn: { ...PARENT_SENTINEL, state: "failed", reason: "login_required", text: "", sendCommittedAt: null }, fallbackTurn: FALLBACK_ANSWER });
  const firstRun = await runCdpCommand(
    ["ask", "--providers", "chatgpt", "--prompt", "inspect the repository", "--request-id", "retry-parent",
      "--workspace", repoRoot, "--no-stage", "--no-cleanup", "--json"],
    { home, stdout: createMockStream(), stderr: createMockStream(), ...first },
  );
  assert.equal(firstRun.code, 1);
  assert.equal(first.created.length, 1);
  const broker = mockBroker({ parentTurn: { ...PARENT_SENTINEL, sendCommittedAt: 1000 }, fallbackTurn: FALLBACK_ANSWER });
  const stdout = createMockStream();
  const res = await runCdpCommand(
    ["ask", "--retry-provider", "chatgpt", "--run-dir", firstRun.result.runDir,
      "--prompt", "inspect the repository", "--workspace", repoRoot, "--no-stage", "--no-cleanup", "--json"],
    { home, stdout, stderr: createMockStream(), ...broker },
  );
  assert.equal(res.code, 0);
  assert.equal(broker.created.length, 1);
  assert.match(broker.created[0].requestId, /:retry:1$/);
  assert.deepEqual(broker.waits, ["parent-turn-id"]);
  const entry = JSON.parse(stdout.output).results[0];
  assert.equal(entry.repoFallback.reason, "explicit-code-task-required");
  assert.match(entry.repoFallback.recoveryHint, /--code-task/);
  assert.equal(await readFile(entry.resultPath, "utf8"), "REPO_UNREADABLE");
  await assert.rejects(lstat(path.join(repoRoot, ".wfa")), { code: "ENOENT" });
});

test("F8 broker forwards files through POST /turns so the runner receives the attachment", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-f8-files-"));
  const seenTurns = [];
  const server = await startBroker({
    home,
    mode: "tray",
    runner: {
      run: async (turn) => {
        seenTurns.push(turn);
        return { status: "completed", text: "ok" };
      },
    },
  });
  t.after(async () => {
    await server.close();
    await rm(home, { recursive: true, force: true });
  });

  const attachment = path.join(home, "note.txt");
  await writeFile(attachment, "hello\n", "utf8");
  const stdout = createMockStream();
  const res = await runCdpCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "use the attachment",
      "--file", attachment, "--no-stage", "--json"],
    { home, stdout, stderr: createMockStream() },
  );

  assert.equal(res.code, 0);
  assert.equal(seenTurns.length, 1);
  assert.deepEqual(seenTurns[0].files, [attachment]);
  assert.ok(await lstat(attachment).then((s) => s.isFile()));
});
