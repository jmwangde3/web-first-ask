import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCdpFanout } from "../src/engines/cdp-engine.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { buildTrioComparison, trioDiffPoints, writeTrioComparison } from "../src/trio.js";
import { readTaskRecord } from "../src/task-protocol.js";
import { main } from "../src/cli.js";

// ---------------------------------------------------------------------------
// R43/item 1 (N4 trio) — one command, same question to ChatGPT + Gemini.
//
// The sending reuses the fan-out machinery (runCdpFanout): independent
// tabs/sessions, one in-flight generation per provider, a failed side
// never aborts the other. New in this round: the `wfa trio` command
// (also `wfa cdp trio`), one parent task ID + two child task IDs, and a
// side-by-side comparison file noting who returned first and the
// content-difference points. No live browser: broker turns are stubbed.
// ---------------------------------------------------------------------------

async function withHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r43-trio-"));
  try {
    return await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function mockStream() {
  return {
    output: "",
    write(chunk) {
      this.output += String(chunk);
      return true;
    },
  };
}

const CHATGPT_TEXT = "Four.\nIt is 4.\nShared line.";
const GEMINI_TEXT = "Four!\nIt is four.\nShared line.";
const PROMPT = "What is 2+2?";

test("R43/item 1 trio: diff points count shared/unique lines, examples capped", () => {
  const diff = trioDiffPoints(CHATGPT_TEXT, GEMINI_TEXT);
  assert.equal(diff.sharedLines, 1);
  assert.equal(diff.onlyChatgptLines, 2);
  assert.equal(diff.onlyGeminiLines, 2);
  assert.deepEqual(diff.onlyChatgptExamples, ["Four.", "It is 4."]);
  assert.deepEqual(diff.onlyGeminiExamples, ["Four!", "It is four."]);
  assert.equal(diff.identical, false);
  assert.equal(diff.chatgpt.lines, 3);
  assert.equal(diff.gemini.lines, 3);
});

test("R43/item 1 trio: identical answers report identical, no diff examples", () => {
  const diff = trioDiffPoints("Same.\nLines here.", "Lines here.\nSame.");
  assert.equal(diff.identical, true);
  assert.equal(diff.sharedLines, 2);
  assert.deepEqual(diff.onlyChatgptExamples, []);
  assert.deepEqual(diff.onlyGeminiExamples, []);
});

test("R43/item 1 trio: comparison names the first returner, never the prompt text", () => {
  const { markdown, summary } = buildTrioComparison({
    parentTaskId: "trio-base-1",
    runId: "run-1",
    runDir: "/tmp/run-1",
    promptSha256: "abc123",
    state: "completed",
    results: [
      { provider: "chatgpt", requestId: "trio-base-1:chatgpt", turnId: "turn-c", status: "completed", reason: null, text: CHATGPT_TEXT, conversationUrl: "https://chatgpt.com/c/1", targetId: "target-c", completedAt: "2026-11-29T00:00:00.200Z", resultPath: "/tmp/run-1/chatgpt/response.md" },
      { provider: "gemini", requestId: "trio-base-1:gemini", turnId: "turn-g", status: "completed", reason: null, text: GEMINI_TEXT, conversationUrl: "https://gemini.google.com/app/1", targetId: "target-g", completedAt: "2026-11-29T00:00:00.100Z", resultPath: "/tmp/run-1/gemini/response.md" },
    ],
  });
  assert.equal(summary.firstReturned, "gemini");
  assert.equal(summary.firstReturnedAt, "2026-11-29T00:00:00.100Z");
  assert.match(markdown, /First returned: gemini \(2026-11-29T00:00:00\.100Z\)/);
  assert.match(markdown, /Parent task: trio-base-1/);
  assert.match(markdown, /Prompt SHA-256: abc123/);
  assert.match(markdown, /Lines only in ChatGPT/);
  assert.match(markdown, /Lines only in Gemini/);
  assert.match(markdown, /Shared lines: 1; lines only in ChatGPT: 2; lines only in Gemini: 2/);
  assert.doesNotMatch(markdown, /What is 2\+2\?/);
});

test("R43/item 1 trio: comparison ties when both settle at the same instant", () => {
  const { summary } = buildTrioComparison({
    parentTaskId: "p", runId: "r", runDir: "/tmp/r", promptSha256: "s", state: "completed",
    results: [
      { provider: "chatgpt", status: "completed", text: "A", completedAt: "2026-11-29T00:00:00.100Z" },
      { provider: "gemini", status: "completed", text: "B", completedAt: "2026-11-29T00:00:00.100Z" },
    ],
  });
  assert.equal(summary.firstReturned, null);
  assert.equal(summary.tie, true);
  assert.deepEqual(summary.tiedProviders, ["chatgpt", "gemini"]);
});

test("R43/item 1 trio: comparison notes a failed side instead of diff points", () => {
  const { markdown, summary } = buildTrioComparison({
    parentTaskId: "p", runId: "r", runDir: "/tmp/r", promptSha256: "s", state: "partial",
    results: [
      { provider: "chatgpt", status: "completed", text: CHATGPT_TEXT, completedAt: "2026-11-29T00:00:00.100Z", resultPath: "/tmp/r/chatgpt/response.md" },
      { provider: "gemini", status: "failed", reason: "login_required", text: "", completedAt: "2026-11-29T00:00:00.050Z" },
    ],
  });
  assert.equal(summary.firstReturned, "chatgpt");
  assert.equal(summary.differences, null);
  assert.match(markdown, /gemini: no answer to compare — failed \(login_required\)/);
  assert.doesNotMatch(markdown, /Lines only in/);
});

// R44/item 1: the comparison.md file is written 0600 — POSIX only.
// Windows ignores chmod 0600 and the file comes back 0666 (438), so
// R43 live failed this assertion as 438 !== 384. Same treatment as
// R37/item 1 (tests/r36-task-protocol.test.js:143): the assertion is
// skipped on win32; product code is unchanged (writeTrioComparison
// still passes mode: 0o600, a best-effort on Windows).
test("R44/item 1 trio: writeTrioComparison writes comparison.md, mode 0600 (POSIX only)", { skip: process.platform === "win32" }, async () => {
  await withHome(async (home) => {
    const runDir = path.join(home, "run");
    const { comparisonPath } = await writeTrioComparison({ runDir, markdown: "# Trio\n" });
    assert.equal(comparisonPath, path.join(runDir, "comparison.md"));
    assert.equal(await readFile(comparisonPath, "utf8"), "# Trio\n");
    assert.equal((await stat(comparisonPath)).mode & 0o777, 0o600);
  });
});

test("R43/item 1 trio engine: envelopes carry targetId + completedAt, order proves first return", async () => {
  await withHome(async (home) => {
    const runTurn = async ({ provider }) => {
      // Gemini settles first; ChatGPT 40 ms later.
      if (provider === "chatgpt") await new Promise((resolve) => setTimeout(resolve, 40));
      return {
        id: `turn-${provider}`, status: "completed", reason: null,
        text: provider === "chatgpt" ? CHATGPT_TEXT : GEMINI_TEXT,
        conversationUrl: `https://${provider}.example/c/1`,
        targetId: `target-${provider}`, sendCommittedAt: 1000, elapsedMs: 10,
      };
    };
    const fanout = await runCdpFanout({
      providers: ["chatgpt", "gemini"], prompt: PROMPT, home,
      runTurn, outDir: path.join(home, "run"),
    });
    assert.equal(fanout.state, "completed");
    const byProvider = Object.fromEntries(fanout.results.map((result) => [result.provider, result]));
    assert.equal(byProvider.chatgpt.targetId, "target-chatgpt");
    assert.equal(byProvider.gemini.targetId, "target-gemini");
    assert.ok(byProvider.chatgpt.completedAt);
    assert.ok(byProvider.gemini.completedAt);
    assert.ok(Date.parse(byProvider.gemini.completedAt) < Date.parse(byProvider.chatgpt.completedAt),
      "gemini settled first");
    const record = JSON.parse(await readFile(path.join(fanout.runDir, "fanout.json"), "utf8"));
    const recordByProvider = Object.fromEntries(record.results.map((result) => [result.provider, result]));
    assert.equal(recordByProvider.chatgpt.targetId, "target-chatgpt");
    assert.equal(recordByProvider.gemini.completedAt, byProvider.gemini.completedAt);
    assert.equal(record.results[0].text, undefined, "no answer text in the run record");
    assert.equal(await readFile(path.join(fanout.runDir, "chatgpt", "response.md"), "utf8"), CHATGPT_TEXT);
    assert.equal(await readFile(path.join(fanout.runDir, "gemini", "response.md"), "utf8"), GEMINI_TEXT);
  });
});

test("R43/item 1 trio engine: a throwing provider fails alone, the other answer is still written", async () => {
  await withHome(async (home) => {
    const runTurn = async ({ provider }) => {
      if (provider === "gemini") throw Object.assign(new Error("no browser"), { code: "BROKER_UNREACHABLE" });
      return {
        id: "turn-chatgpt", status: "completed", reason: null, text: CHATGPT_TEXT,
        conversationUrl: "https://chatgpt.com/c/1", targetId: "target-chatgpt",
        sendCommittedAt: 1000, elapsedMs: 10,
      };
    };
    const fanout = await runCdpFanout({
      providers: ["chatgpt", "gemini"], prompt: PROMPT, home,
      runTurn, outDir: path.join(home, "run"),
    });
    assert.equal(fanout.state, "partial");
    const byProvider = Object.fromEntries(fanout.results.map((result) => [result.provider, result]));
    assert.equal(byProvider.gemini.status, "failed");
    assert.equal(byProvider.gemini.reason, "broker_unreachable");
    assert.ok(byProvider.gemini.completedAt, "a failed attempt still records when it settled");
    assert.equal(byProvider.chatgpt.status, "completed");
    assert.equal(await readFile(path.join(fanout.runDir, "chatgpt", "response.md"), "utf8"), CHATGPT_TEXT);
    await assert.rejects(readFile(path.join(fanout.runDir, "gemini", "response.md"), "utf8"));
  });
});

test("R43/item 1 trio engine: repo-fallback replacement keeps the fallback turn's target", async () => {
  await withHome(async (home) => {
    const runTurn = async ({ provider }) => ({
      id: `turn-${provider}`, status: "completed", reason: null,
      text: "REPO_UNREADABLE: cannot read the repository.",
      conversationUrl: "https://chatgpt.com/c/parent",
      targetId: "target-parent", sendCommittedAt: 1000, elapsedMs: 10,
    });
    const maybeRepoFallback = async () => ({
      attempted: true,
      decision: { transport: "zip", newRequestId: "req-fb" },
      fallbackTurn: {
        id: "turn-fb", state: "completed", reason: null, text: "bundled answer",
        conversationUrl: "https://chatgpt.com/c/fb", targetId: "target-fb",
        sendCommittedAt: 2000,
      },
    });
    const fanout = await runCdpFanout({
      providers: ["chatgpt"], prompt: PROMPT, home,
      runTurn, outDir: path.join(home, "run"), maybeRepoFallback,
    });
    assert.equal(fanout.results[0].turnId, "turn-fb");
    assert.equal(fanout.results[0].targetId, "target-fb");
    assert.equal(fanout.results[0].text, "bundled answer");
  });
});

test("R43/item 1 trio engine: fallback turn without a target keeps the parent turn's target", async () => {
  await withHome(async (home) => {
    const runTurn = async ({ provider }) => ({
      id: `turn-${provider}`, status: "completed", reason: null,
      text: "REPO_UNREADABLE: cannot read the repository.",
      conversationUrl: "https://chatgpt.com/c/parent",
      targetId: "target-parent", sendCommittedAt: 1000, elapsedMs: 10,
    });
    const maybeRepoFallback = async () => ({
      attempted: true,
      decision: { transport: "zip", newRequestId: "req-fb" },
      fallbackTurn: {
        id: "turn-fb", state: "completed", reason: null, text: "bundled answer",
        conversationUrl: "https://chatgpt.com/c/fb",
        sendCommittedAt: 2000,
      },
    });
    const fanout = await runCdpFanout({
      providers: ["chatgpt"], prompt: PROMPT, home,
      runTurn, outDir: path.join(home, "run"), maybeRepoFallback,
    });
    assert.equal(fanout.results[0].targetId, "target-parent");
  });
});

// --- CLI trio: stubbed broker turns (no live browser) ----------------------

function brokerDeps({ failProvider = null } = {}) {
  const createCalls = [];
  const turnIdsByRequest = new Map();
  let counter = 0;
  const deps = {
    ensureBroker: async () => ({ host: "127.0.0.1", port: 1, token: "t" }),
    createTurn: async (_record, payload) => {
      createCalls.push(payload);
      // Simulate the broker request store: same request id replays the
      // original turn id, never a second turn.
      if (!turnIdsByRequest.has(payload.requestId)) {
        counter += 1;
        turnIdsByRequest.set(payload.requestId, `turn-${payload.provider}-${counter}`);
      }
      return { status: 202, json: { id: turnIdsByRequest.get(payload.requestId), state: "queued" } };
    },
    waitForTurn: async ({ turnId }) => {
      const provider = turnId.includes("gemini") ? "gemini" : "chatgpt";
      // Gemini settles first so the comparison has a first returner.
      if (provider === "chatgpt") await new Promise((resolve) => setTimeout(resolve, 40));
      if (provider === failProvider) {
        return {
          id: turnId, state: "failed", reason: "login_required", text: "",
          conversationUrl: "", conversationId: null, sendCommittedAt: null,
          targetId: null, startedAt: "2026-11-29T00:00:00.000Z", finishedAt: "2026-11-29T00:00:01.000Z",
        };
      }
      return {
        id: turnId, state: "completed", reason: null,
        text: provider === "chatgpt" ? CHATGPT_TEXT : GEMINI_TEXT,
        conversationUrl: provider === "chatgpt" ? "https://chatgpt.com/c/1" : "https://gemini.google.com/app/1",
        conversationId: null, sendCommittedAt: 1000, targetId: `target-${provider}`,
        startedAt: "2026-11-29T00:00:00.000Z", finishedAt: "2026-11-29T00:00:01.000Z",
      };
    },
    maybeRepoFallback: async () => ({ attempted: false }),
    stageCdpResponse: async () => ({ stageRoot: "/tmp/staged", staged: [] }),
    deleteOneOffConversation: async () => ({ status: "skipped" }),
  };
  return { deps, createCalls, turnIdsByRequest };
}

test("R43/item 1 trio CLI: parent + two child IDs, parent never sent, comparison written", async () => {
  await withHome(async (home) => {
    const { deps, createCalls } = brokerDeps();
    const stdout = mockStream();
    const outDir = path.join(home, "run");
    const res = await runCdpCommand(
      ["trio", "--prompt", PROMPT, "--request-id", "trio-base-1", "--json", "--out-dir", outDir],
      { home, stdout, stderr: mockStream(), ...deps },
    );
    assert.equal(res.code, 0);
    const parsed = JSON.parse(stdout.output);
    assert.equal(parsed.parentTaskId, "trio-base-1");
    assert.equal(parsed.state, "completed");
    assert.equal(parsed.firstReturned, "gemini");
    assert.equal(parsed.comparisonPath, path.join(outDir, "comparison.md"));
    assert.equal(parsed.results.length, 2);
    const byProvider = Object.fromEntries(parsed.results.map((result) => [result.provider, result]));
    assert.ok(byProvider.chatgpt.turnId);
    assert.ok(byProvider.gemini.turnId);
    assert.notEqual(byProvider.chatgpt.turnId, byProvider.gemini.turnId);
    assert.equal(byProvider.chatgpt.requestId, "trio-base-1:chatgpt");
    assert.equal(byProvider.gemini.requestId, "trio-base-1:gemini");
    assert.equal(byProvider.chatgpt.targetId, "target-chatgpt");
    assert.equal(byProvider.gemini.targetId, "target-gemini");
    // The broker saw exactly two creates: one per child. The parent was
    // never sent anywhere.
    assert.equal(createCalls.length, 2);
    assert.deepEqual(createCalls.map((call) => call.requestId).sort(),
      ["trio-base-1:chatgpt", "trio-base-1:gemini"]);
    // Parent record: created, turnId stays null forever.
    const parent = await readTaskRecord(home, "trio-base-1");
    assert.ok(parent);
    assert.equal(parent.turnId, null);
    // Child records: completed with the created turn id + bound target.
    const chatgptChild = await readTaskRecord(home, "trio-base-1:chatgpt");
    assert.equal(chatgptChild.turnId, byProvider.chatgpt.turnId);
    assert.equal(chatgptChild.targetId, "target-chatgpt");
    assert.equal(chatgptChild.conversationUrl, "https://chatgpt.com/c/1");
    const geminiChild = await readTaskRecord(home, "trio-base-1:gemini");
    assert.equal(geminiChild.turnId, byProvider.gemini.turnId);
    assert.equal(geminiChild.targetId, "target-gemini");
    // Comparison file: first returner + diff points, no prompt text.
    const comparison = await readFile(path.join(outDir, "comparison.md"), "utf8");
    assert.match(comparison, /First returned: gemini/);
    assert.match(comparison, /Parent task: trio-base-1/);
    assert.match(comparison, /Shared lines: 1; lines only in ChatGPT: 2; lines only in Gemini: 2/);
    assert.doesNotMatch(comparison, /What is 2\+2\?/);
    assert.equal(await readFile(path.join(outDir, "chatgpt", "response.md"), "utf8"), CHATGPT_TEXT);
    assert.equal(await readFile(path.join(outDir, "gemini", "response.md"), "utf8"), GEMINI_TEXT);
  });
});

test("R43/item 1 trio CLI: one side failing leaves the other side readable", async () => {
  await withHome(async (home) => {
    const { deps } = brokerDeps({ failProvider: "gemini" });
    const stdout = mockStream();
    const outDir = path.join(home, "run");
    const res = await runCdpCommand(
      ["trio", "--prompt", PROMPT, "--request-id", "trio-base-2", "--json", "--out-dir", outDir],
      { home, stdout, stderr: mockStream(), ...deps },
    );
    assert.equal(res.code, 1);
    const parsed = JSON.parse(stdout.output);
    assert.equal(parsed.state, "partial");
    assert.equal(parsed.parentTaskId, "trio-base-2");
    const byProvider = Object.fromEntries(parsed.results.map((result) => [result.provider, result]));
    assert.equal(byProvider.gemini.status, "failed");
    assert.equal(byProvider.chatgpt.status, "completed");
    assert.ok(byProvider.chatgpt.turnId);
    // The completed side's answer is on disk and readable.
    assert.equal(await readFile(path.join(outDir, "chatgpt", "response.md"), "utf8"), CHATGPT_TEXT);
    await assert.rejects(readFile(path.join(outDir, "gemini", "response.md"), "utf8"));
    const comparison = await readFile(path.join(outDir, "comparison.md"), "utf8");
    assert.match(comparison, /gemini: no answer to compare — failed \(login_required\)/);
    assert.match(comparison, /First returned: chatgpt/);
    // The failed child's record still exists (turn created, no target
    // bound — it never produced a tab to bind).
    const geminiChild = await readTaskRecord(home, "trio-base-2:gemini");
    assert.equal(geminiChild.turnId, byProvider.gemini.turnId);
    assert.equal(geminiChild.targetId, null);
  });
});

test("R43/item 1 trio CLI: identical re-run replays both children, no second send", async () => {
  await withHome(async (home) => {
    const { deps, createCalls } = brokerDeps();
    const outDir = path.join(home, "run");
    const args = ["trio", "--prompt", PROMPT, "--request-id", "trio-base-3", "--json", "--out-dir", outDir];
    const firstOut = mockStream();
    const first = await runCdpCommand(args, { home, stdout: firstOut, stderr: mockStream(), ...deps });
    assert.equal(first.code, 0);
    const firstParsed = JSON.parse(firstOut.output);
    const firstTurns = Object.fromEntries(
      firstParsed.results.map((result) => [result.provider, result.turnId]));
    assert.equal(createCalls.length, 2);
    const secondOut = mockStream();
    const second = await runCdpCommand(args, { home, stdout: secondOut, stderr: mockStream(), ...deps });
    assert.equal(second.code, 0);
    const secondParsed = JSON.parse(secondOut.output);
    const secondTurns = Object.fromEntries(
      secondParsed.results.map((result) => [result.provider, result.turnId]));
    assert.deepEqual(secondTurns, firstTurns, "same child turn ids, no new turns");
    assert.ok(secondParsed.results.every((result) => result.replayed === true));
    // The broker replayed both creates (same ids back); no new turn was
    // minted — the stub's per-request-id map proves it.
    assert.equal(createCalls.length, 4);
    assert.deepEqual(
      createCalls.map((call) => call.requestId).sort(),
      ["trio-base-3:chatgpt", "trio-base-3:chatgpt", "trio-base-3:gemini", "trio-base-3:gemini"]);
  });
});

test("R43/item 1 trio CLI: same parent id + different brief fails closed, nothing sent", async () => {
  await withHome(async (home) => {
    const { deps, createCalls } = brokerDeps();
    const outDir = path.join(home, "run");
    const firstOut = mockStream();
    const first = await runCdpCommand(
      ["trio", "--prompt", PROMPT, "--request-id", "trio-base-4", "--json", "--out-dir", outDir],
      { home, stdout: firstOut, stderr: mockStream(), ...deps },
    );
    assert.equal(first.code, 0);
    assert.equal(createCalls.length, 2);
    const secondOut = mockStream();
    const second = await runCdpCommand(
      ["trio", "--prompt", "A completely different question", "--request-id", "trio-base-4", "--json", "--out-dir", outDir],
      { home, stdout: secondOut, stderr: mockStream(), ...deps },
    );
    assert.equal(second.code, 1);
    assert.deepEqual(JSON.parse(secondOut.output), {
      error: "REQUEST_ID_CONFLICT", status: 409, requestId: "trio-base-4",
    });
    assert.equal(createCalls.length, 2, "no child was created for the conflicting brief");
  });
});

test("R43/item 1 trio CLI: --no-wait and --provider are rejected", async () => {
  await withHome(async (home) => {
    const { deps } = brokerDeps();
    const errOut = mockStream();
    const noWait = await runCdpCommand(
      ["trio", "--prompt", PROMPT, "--no-wait", "--json"],
      { home, stdout: mockStream(), stderr: errOut, ...deps },
    );
    assert.equal(noWait.code, 1);
    assert.match(errOut.output, /INVALID_ARGUMENT/);
    const errOut2 = mockStream();
    const provider = await runCdpCommand(
      ["trio", "--prompt", PROMPT, "--provider", "chatgpt"],
      { home, stdout: mockStream(), stderr: errOut2, ...deps },
    );
    assert.equal(provider.code, 1);
    assert.match(errOut2.output, /INVALID_ARGUMENT/);
  });
});

test("R43/item 1 trio CLI: top-level wfa trio routes to the same handler", async () => {
  await withHome(async (home) => {
    const { deps } = brokerDeps();
    const stdout = mockStream();
    const outDir = path.join(home, "run");
    const code = await main(
      ["trio", "--prompt", PROMPT, "--request-id", "trio-base-5", "--json", "--out-dir", outDir],
      { home, stdout, stderr: mockStream(), ...deps },
    );
    assert.equal(code, 0);
    const parsed = JSON.parse(stdout.output);
    assert.equal(parsed.parentTaskId, "trio-base-5");
    assert.equal(parsed.results.length, 2);
    assert.equal(parsed.comparisonPath, path.join(outDir, "comparison.md"));
  });
});
