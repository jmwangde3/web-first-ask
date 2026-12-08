import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { appendDebugIssue, getDebugLogPath } from "../src/debug-log.js";
import { recordResult, readResult } from "../src/broker/result-store.js";
import { recordTurn, readTurn } from "../src/broker/turn-store.js";
import {
  runCdpCommand,
  classifyCleanupCandidate,
  collectCleanupCandidates,
  parseDeleteEvalResult,
  waitForNavigationReady,
} from "../src/engines/cdp-cli.js";

function createMockStream() {
  let buf = "";
  return { write(s) { buf += String(s); }, get output() { return buf; } };
}

test("3.1: result-store & turn-store persist createdByWfa and classifyCleanupCandidate rejects unknown by default", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-b11-origin-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  await recordResult(home, {
    id: "turn-true",
    provider: "gemini",
    state: "completed",
    conversationUrl: "https://gemini.google.com/app/aaa",
    createdByWfa: true,
  });
  await recordTurn(home, {
    id: "turn-false",
    provider: "chatgpt",
    state: "completed",
    conversationUrl: "https://chatgpt.com/c/bbb",
    createdByWfa: false,
  });

  assert.equal((await readResult(home, "turn-true")).createdByWfa, true);
  assert.equal((await readTurn(home, "turn-false")).createdByWfa, false);

  // Unknown (undefined / null) is rejected by default
  const unk = classifyCleanupCandidate(
    { conversationUrl: "https://gemini.google.com/app/legacy", state: "completed" },
    { all: true },
  );
  assert.equal(unk.eligible, false);
  assert.equal(unk.reason, "created_by_wfa_unknown");

  // Unknown allowed only when includeUnknown: true
  const unkAllowed = classifyCleanupCandidate(
    { conversationUrl: "https://gemini.google.com/app/legacy", state: "completed" },
    { all: true, includeUnknown: true },
  );
  assert.equal(unkAllowed.eligible, true);

  // Pre-existing (false) is ALWAYS rejected even with includeUnknown: true
  const preexisting = classifyCleanupCandidate(
    { conversationUrl: "https://chatgpt.com/c/pre", state: "completed", createdByWfa: false },
    { all: true, includeUnknown: true },
  );
  assert.equal(preexisting.eligible, false);
  assert.equal(preexisting.reason, "preexisting_conversation");
});

test("3.2: collectCleanupCandidates merges results, turns, conversation-store, and sessions.json with URL dedupe", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-b11-merge-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  await recordResult(home, {
    id: "t-res-1",
    provider: "gemini",
    state: "completed",
    conversationUrl: "https://gemini.google.com/app/shared",
    createdByWfa: true,
  });
  // Same URL has a stalled turn in turn-store -> merged state must be stalled
  await recordTurn(home, {
    id: "t-turn-2",
    provider: "gemini",
    state: "stalled",
    conversationUrl: "https://gemini.google.com/app/shared/",
    createdByWfa: true,
  });
  // Conversation store session + retired URL
  const convDir = path.join(home, "conversations", "chatgpt");
  await mkdir(convDir, { recursive: true });
  await writeFile(path.join(convDir, "abc.json"), JSON.stringify({
    schema: 1,
    provider: "chatgpt",
    conversationId: "proj-a",
    conversationUrl: "https://chatgpt.com/c/conv-active",
    retired: [
      { conversationUrl: "https://chatgpt.com/c/conv-retired", cleanupStatus: null },
      { conversationUrl: "https://chatgpt.com/c/conv-already-deleted", cleanupStatus: "deleted" },
    ],
  }));
  // Legacy sessions.json
  await writeFile(path.join(home, "sessions.json"), JSON.stringify({
    version: 1,
    workspaces: {
      legacyWs: {
        gemini: "https://gemini.google.com/app/legacy-ws",
      },
    },
  }));

  const candidates = await collectCleanupCandidates(home);
  const byUrl = new Map(candidates.map((c) => [c.conversationUrl.replace(/\/+$/, ""), c]));
  assert.equal(byUrl.size, 4, "must deduplicate shared URL and skip already-deleted retired URL");
  assert.equal(byUrl.get("https://gemini.google.com/app/shared").state, "stalled");
  assert.equal(byUrl.get("https://chatgpt.com/c/conv-active").createdByWfa, true);
  assert.equal(byUrl.get("https://chatgpt.com/c/conv-retired").createdByWfa, true);
  assert.equal(byUrl.get("https://gemini.google.com/app/legacy-ws").createdByWfa, null);
  assert.equal(byUrl.get("https://gemini.google.com/app/legacy-ws").source, "sessions.json");
});

test("3.3 & 3.4 & 3.5: bulk cleanup uses batch pacing, waits for pathname readiness, respects --limit, and reports deletedCount accurately", async () => {
  const paceKinds = [];
  let readyPolls = 0;

  const stdout = createMockStream();
  const res = await runCdpCommand(["cleanup", "--all", "--limit", "3", "--json"], {
    home: "/tmp/wfa-b11-bulk",
    stdout,
    stderr: createMockStream(),
    sleep: async () => {},
    pace: async (kind) => { paceKinds.push(kind); return 0; },
    resultStore: {
      readResults: async () => [
        { turnId: "t1", provider: "gemini", state: "completed", createdByWfa: true, conversationUrl: "https://gemini.google.com/app/ok1" },
        { turnId: "t2", provider: "gemini", state: "completed", createdByWfa: true, conversationUrl: "https://gemini.google.com/app/ok2" },
        { turnId: "t3", provider: "chatgpt", state: "completed", createdByWfa: true, conversationUrl: "https://chatgpt.com/c/fail3" },
        { turnId: "t4", provider: "chatgpt", state: "completed", createdByWfa: true, conversationUrl: "https://chatgpt.com/c/overlimit4" },
      ],
    },
    adapters: {
      gemini: { buildDeleteConversationJs: (u) => `DELETE:${u}` },
      chatgpt: { buildDeleteConversationJs: (u) => `DELETE:${u}` },
    },
    recoverBrowser: async () => ({ action: "ADOPT", chrome: { port: 9222 } }),
    connectCdp: async () => {
      let currentUrl = "https://gemini.google.com/app/ok1";
      return {
        async send(method, params) {
          if (method === "Page.navigate") {
            currentUrl = params.url;
            readyPolls = 0;
            return {};
          }
          if (method === "Runtime.evaluate") {
            if (params.expression.includes("document.readyState")) {
              readyPolls += 1;
              if (readyPolls < 2) {
                return { result: { value: { readyState: "loading", pathname: "/app/stale" } } };
              }
              return { result: { value: { readyState: "complete", pathname: new URL(currentUrl).pathname } } };
            }
            if (params.expression.includes("fail3")) {
              return { result: { value: { success: false, reason: "menu_button_not_found" } } };
            }
            return { result: { value: { success: true, verified: "route_changed" } } };
          }
          return {};
        },
        close() {},
      };
    },
    driver: {
      openTab: async () => ({ targetId: "tab-1", sessionId: "sess-1" }),
      closeTab: async () => {},
    },
  });

  assert.equal(res.code, 0);
  const parsed = JSON.parse(stdout.output);
  assert.deepEqual(paceKinds, ["batch", "batch"], "must use batch (4-6s) pacing");
  assert.equal(parsed.deletedCount, 2);
  assert.equal(parsed.cleanedCount, 2, "cleanedCount must equal verified deletedCount");
  assert.equal(parsed.failedCount, 1);
  assert.equal(parsed.attemptedCount, 0);
  assert.equal(parsed.skippedCount, 1, "4th item skipped due to --limit 3");
  assert.equal(parsed.cleaned[0].status, "deleted");
  assert.equal(parsed.cleaned[0].verified, "route_changed");
  assert.equal(parsed.cleaned[2].status, "failed");
  assert.equal(parsed.cleaned[2].reason, "menu_button_not_found");

  // Direct test of waitForNavigationReady timeout
  const timeoutRes = await waitForNavigationReady(
    {
      async send() {
        return { result: { value: { readyState: "loading", pathname: "/app/wrong" } } };
      },
    },
    "s1",
    "https://gemini.google.com/app/expected",
    { timeoutMs: 30, pollMs: 5, settleMs: 1, sleepFn: async () => new Promise((r) => setTimeout(r, 10)) },
  );
  assert.equal(timeoutRes.ready, false);
  assert.equal(timeoutRes.reason, "navigation_timeout");

  // Null/empty Runtime.evaluate must NOT falsely treat navigation as ready
  const nullEvalRes = await waitForNavigationReady(
    { async send() { return { result: { value: null } }; } },
    "s1",
    "https://gemini.google.com/app/expected",
    { timeoutMs: 30, pollMs: 5, settleMs: 1, sleepFn: async () => new Promise((r) => setTimeout(r, 10)) },
  );
  assert.equal(nullEvalRes.ready, false);
  assert.equal(nullEvalRes.reason, "navigation_timeout");

  // Direct test of parseDeleteEvalResult
  assert.equal(parseDeleteEvalResult({ result: { value: { success: true, verified: "sidebar_entry_removed" } } }).status, "deleted");
  assert.equal(parseDeleteEvalResult({ result: { value: { success: false, reason: "target_url_mismatch" } } }).status, "failed");
  assert.equal(parseDeleteEvalResult({ result: { value: {} } }).status, "attempted");
});

test("3.6: debug-issues.md rotates to debug-issues.md.1 when exceeding maxBytes", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-b11-rotate-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const first = await appendDebugIssue({ home, errorCode: "E1", repro: "A".repeat(200), maxBytes: 150 });
  assert.equal(first.logged, true);
  assert.equal(first.rotated, false);

  const second = await appendDebugIssue({ home, errorCode: "E2", repro: "B".repeat(50), maxBytes: 150 });
  assert.equal(second.logged, true);
  assert.equal(second.rotated, true);

  const logPath = getDebugLogPath(home);
  const backupStat = await stat(`${logPath}.1`);
  assert.ok(backupStat.size >= 150);
  const currentContent = await readFile(logPath, "utf8");
  assert.ok(currentContent.includes("E2"));
  assert.ok(!currentContent.includes("E1"));
});

test("explicit cleanup uses one tab and existing pacing, including for URLs absent from local records", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-cleanup-urls-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "urls.txt");
  const url = (id) => "https://gemini.google.com/app/" + id;
  await writeFile(file, "\ufeff" + [
    url("one"),
    "https://gemini.google.com/u/0/app/one/?x=1",
    "",
    url("preexisting"),
    url("deleted"),
    url("active"),
    url("two"),
    url("three"),
  ].join("\r\n"), "utf8");
  const args = ["cleanup", "--url-file", file, "--provider", "gemini", "--batch-size", "2", "--json"];
  const events = [];
  const ledger = { [url("deleted")]: {} };
  const deps = {
    home,
    stdout: createMockStream(),
    stderr: createMockStream(),
    resultStore: { readResults: async () => [
      { conversationUrl: url("preexisting"), createdByWfa: false },
      { conversationUrl: url("active"), createdByWfa: true, state: "running" },
      { conversationUrl: url("unrequested"), createdByWfa: true, state: "completed" },
    ] },
    cleanupLedger: {
      readDeletedLedger: async () => ledger,
      recordDeletedUrl: async (_, target) => { ledger[target] = {}; },
    },
    recoverBrowser: async () => { events.push("recover"); return { chrome: { port: 9222 } }; },
    pace: async (kind) => { events.push(kind); },
    waitForNavigationReady: async (_, session, target) => {
      assert.equal(session, "session");
      events.push("ready " + target);
      return { ready: true };
    },
    connectCdp: async () => ({
      async send(method, params, session) {
        if (method === "Page.navigate") {
          assert.equal(session, "session");
          events.push("navigate " + params.url);
        }
        if (method === "Target.getTargets") return { targetInfos: [] };
        if (method === "Target.closeTarget") {
          assert.equal(session, undefined);
          events.push("close " + params.targetId);
        }
        return {};
      },
    }),
    driver: {
      async openTab(_, target) {
        events.push("open " + target);
        return { targetId: "tab", sessionId: "session" };
      },
      async executeDeleteConversation(_, session, __, target) {
        assert.equal(session, "session");
        events.push("delete " + target);
        return { result: { value: { success: true, verified: "route_changed" } } };
      },
    },
  };

  const preview = await runCdpCommand([...args, "--dry-run"], deps);
  assert.equal(preview.result.mode, "url-file");
  assert.deepEqual(preview.result.eligible.map((item) => item.url), ["one", "two", "three"].map(url));
  assert.deepEqual(preview.result.skipped.map((item) => item.reason), [
    "preexisting_conversation", "already_deleted", "active_turn",
  ]);
  assert.deepEqual(events, []);

  const result = await runCdpCommand(args, deps);
  assert.equal(result.code, 0);
  assert.equal(result.result.deletedCount, 3);
  assert.deepEqual(events, [
    "recover", "open " + url("one"), "delete " + url("one"),
    "batch", "navigate " + url("two"), "ready " + url("two"), "delete " + url("two"),
    "batch_pause", "navigate " + url("three"), "ready " + url("three"), "delete " + url("three"),
    "close tab",
  ]);
  const repeat = await runCdpCommand([...args, "--dry-run"], deps);
  assert.equal(repeat.result.eligibleCount, 0);
});

test("explicit cleanup rejects invalid or conflicting input before touching the browser", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-cleanup-invalid-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "urls.txt");
  const args = ["cleanup", "--url-file", file, "--provider", "gemini"];
  const stderr = createMockStream();
  const deps = { home, stderr, stdout: createMockStream(), recoverBrowser: t.mock.fn() };
  for (const invalid of [
    "https://chatgpt.com/c/xyz",
    "http://gemini.google.com/app/xyz",
    "https://gemini.google.com/app",
    "https://gemini.google.com.evil.test/app/xyz",
    "https://user@gemini.google.com/app/xyz",
  ]) {
    await writeFile(file, "https://gemini.google.com/app/valid\n" + invalid, "utf8");
    assert.notEqual((await runCdpCommand(args, deps)).code, 0);
  }
  await writeFile(file, "https://gemini.google.com/app/valid", "utf8");
  assert.notEqual((await runCdpCommand([...args, "--all"], deps)).code, 0);
  assert.equal(deps.recoverBrowser.mock.callCount(), 0);
  assert.match(stderr.output, /line 2/);
  assert.match(stderr.output, /cannot be combined/);
});
