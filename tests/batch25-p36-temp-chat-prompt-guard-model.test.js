import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import * as claudeAdapter from "../src/browser/adapters/claude.js";
import { triggerAndWaitForDownloads } from "../src/browser/driver.js";
import { writeRiskHalt } from "../src/browser/risk-halt.js";
import { runCdpTurn } from "../src/engines/cdp-engine.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";

function createMockStream() {
  let buf = "";
  return { write(s) { buf += String(s); }, get output() { return buf; } };
}

test("P36-1: adapters expose temporaryChatUrl/tempChat locators and extract activeModel", () => {
  assert.equal(chatgptAdapter.temporaryChatUrl, "https://chatgpt.com/?temporary-chat=true");
  assert.equal(typeof geminiAdapter.buildLocateTempChatButtonJs, "function");
  assert.equal(typeof geminiAdapter.buildEnableTempChatJs, "function");

  const mockDoc = {
    title: "Claude",
    querySelectorAll: () => [],
    querySelector: (sel) => {
      if (String(sel).includes("model-selector-dropdown")) {
        return { innerText: "Claude Opus 4.5" };
      }
      return null;
    },
  };
  const raw = vm.runInNewContext(claudeAdapter.buildReadStateJs(), {
    document: mockDoc,
    location: { href: "https://claude.ai/new" },
    window: { innerWidth: 1280, innerHeight: 800 },
  });
  const parsed = JSON.parse(raw);
  assert.equal(parsed.activeModel, "Claude Opus 4.5");
});

test("P36-2: runCdpTurn with tempChat=true opens ChatGPT temporary-chat URL and skips sidebar cleanup", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p36-tempchat-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  let openedUrl = null;
  const cdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") return { result: { value: "https://chatgpt.com/?temporary-chat=true" } };
      return {};
    },
    close() {},
  };

  const res = await runCdpTurn({
    provider: "chatgpt",
    prompt: "hello",
    home,
    mode: "background",
    cleanupCreated: true,
    tempChat: true,
    deps: {
      recoverBrowser: async () => ({ action: "ADOPT", chrome: { pid: 100, port: 9222 } }),
      connectCdp: async () => cdp,
      driver: {
        openTab: async (_cdp, url) => {
          openedUrl = url;
          return { targetId: "t-1", sessionId: "s-1" };
        },
        closeTab: async () => {},
        waitForEditor: async () => ({ ready: true }),
        readTurnState: async () => ({
          title: "ChatGPT",
          url: "https://chatgpt.com/?temporary-chat=true",
          userTurns: 0,
          answerTurns: 0,
          answerText: "",
          stopVisible: false,
          editorEmpty: true,
          loggedOut: false,
          isChallenge: false,
          activeModel: "GPT-5",
          pageError: null,
        }),
        typePrompt: async () => ({ typedChars: 5 }),
        submitTurn: async () => ({ submitted: true }),
        waitForCompletion: async () => ({
          status: "completed",
          reason: "completed",
          text: "world",
          evidence: { activeModel: "GPT-5" },
        }),
      },
    },
  });

  assert.equal(openedUrl, "https://chatgpt.com/?temporary-chat=true");
  assert.equal(res.status, "completed");
  assert.equal(res.createdCleanup?.status, "skipped");
  assert.equal(res.createdCleanup?.reason, "temporary_chat_ephemeral");
  assert.equal(res.evidence?.tempChatApplied, true);
  assert.equal(res.evidence?.activeModel, "GPT-5");
});

test("P36-3: handleAsk auto-converts oversized prompt (> --max-prompt-bytes) into a .txt attachment without truncation", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-p36-prompt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const bigPrompt = "A".repeat(200) + "-END-MARKER";
  let capturedBody = null;
  let savedContent = null;
  const stdout = createMockStream();
  const stderr = createMockStream();

  const res = await runCdpCommand(
    ["ask", "--provider", "gemini", "--prompt", bigPrompt, "--max-prompt-bytes", "64", "--json"],
    {
      home: dir,
      stdout,
      stderr,
      ensureBroker: async () => ({ host: "127.0.0.1", port: 9999, token: "t" }),
      createTurn: async (_rec, body) => {
        capturedBody = body;
        if (body.files?.[0]) {
          savedContent = await readFile(body.files[0], "utf8");
        }
        return { status: 202, json: { id: "turn-big-1", state: "running" } };
      },
      waitForTurn: async () => ({
        id: "turn-big-1",
        provider: "gemini",
        state: "completed",
        text: "done",
      }),
    },
  );

  assert.equal(res.code, 0);
  assert.ok(Array.isArray(capturedBody.files) && capturedBody.files.length === 1);
  assert.match(capturedBody.prompt, /Read the full prompt in the attached file/);
  assert.equal(savedContent, bigPrompt);

  const out = JSON.parse(stdout.output);
  assert.equal(out.promptConvertedToFile?.originalBytes, Buffer.byteLength(bigPrompt, "utf8"));
  assert.equal(out.promptConvertedToFile?.filePath, capturedBody.files[0]);
  assert.match(stderr.output, /auto-converted to attachment/);
});

test("P36-4: runCdpTurn flags silent model downgrade and fails when strictModel=true", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p36-model-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const makeTurn = (strictModel) => runCdpTurn({
    provider: "gemini",
    prompt: "hello",
    home,
    mode: "background",
    expectedModel: "4 Neon",
    strictModel,
    deps: {
      recoverBrowser: async () => ({ action: "ADOPT", chrome: { pid: 100, port: 9222 } }),
      connectCdp: async () => ({ send: async () => ({ result: { value: "https://gemini.google.com/app/1" } }), close() {} }),
      driver: {
        openTab: async () => ({ targetId: "t-1", sessionId: "s-1" }),
        closeTab: async () => {},
        waitForEditor: async () => ({ ready: true }),
        readTurnState: async () => ({
          title: "Gemini",
          url: "https://gemini.google.com/app/1",
          userTurns: 0,
          answerTurns: 0,
          answerText: "",
          stopVisible: false,
          editorEmpty: true,
          loggedOut: false,
          isChallenge: false,
          activeModel: "3.5 Flash-Lite",
          pageError: null,
        }),
        typePrompt: async () => ({ typedChars: 5 }),
        submitTurn: async () => ({ submitted: true }),
        waitForCompletion: async () => ({
          status: "completed",
          reason: "completed",
          text: "answer",
          evidence: { activeModel: "3.5 Flash-Lite" },
        }),
      },
    },
  });

  const warnOnly = await makeTurn(false);
  assert.equal(warnOnly.status, "completed");
  assert.equal(warnOnly.evidence?.modelDowngraded, true);
  assert.equal(warnOnly.evidence?.expectedModel, "4 Neon");
  assert.equal(warnOnly.evidence?.actualModel, "3.5 Flash-Lite");

  const strict = await makeTurn(true);
  assert.equal(strict.status, "failed");
  assert.equal(strict.reason, "model_downgraded");
  assert.equal(strict.evidence?.modelDowngraded, true);
});

test("P36-5: writeRiskHalt records empirical cooldown minutes and triggerAndWaitForDownloads matches full-size image buttons", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p36-cooldown-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const r1 = await writeRiskHalt(home, { provider: "gemini", reason: "human_verification_required" });
  assert.equal(r1.recommendedCooldownMinutes, 120);

  const r2 = await writeRiskHalt(home, { provider: "gemini", reason: "provider_rate_limited" });
  assert.equal(r2.recommendedCooldownMinutes, 300);

  const r3 = await writeRiskHalt(home, { provider: "gemini", reason: "account_restricted" });
  assert.equal(r3.recommendedCooldownMinutes, null);

  let capturedExpr = "";
  const dlRes = await triggerAndWaitForDownloads(
    {
      send: async (method, params) => {
        if (method === "Runtime.evaluate") {
          capturedExpr = params.expression;
          return { result: { value: { clickedCount: 1, labels: ["Download full size"] } } };
        }
        return {};
      },
    },
    "s-1",
    {},
    { downloadDir: null },
  );
  assert.equal(dlRes.clickedCount, 1);
  assert.match(capturedExpr, /Download full size/);
  assert.match(capturedExpr, /下载原图/);
});

import { access } from "node:fs/promises";

test("P37-1: wfa cdp --help documents reset-risk-halt and P36 flags", async () => {
  const stdout = createMockStream();
  const res = await runCdpCommand(["--help"], { stdout, stderr: createMockStream() });
  assert.equal(res.code, 0);
  assert.match(stdout.output, /reset-risk-halt/);
  assert.match(stdout.output, /--temp-chat/);
  assert.match(stdout.output, /--expected-model/);
  assert.match(stdout.output, /--strict-model/);
  assert.match(stdout.output, /--max-prompt-bytes/);
});

test("P37-2: runCdpTurn with strictModel=true fails closed (model_unverified) when activeModel is unreadable", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p37-unverified-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const res = await runCdpTurn({
    provider: "gemini",
    prompt: "hello",
    home,
    mode: "background",
    expectedModel: "4 Neon",
    strictModel: true,
    deps: {
      recoverBrowser: async () => ({ action: "ADOPT", chrome: { pid: 100, port: 9222 } }),
      connectCdp: async () => ({ send: async () => ({ result: { value: "https://gemini.google.com/app/1" } }), close() {} }),
      driver: {
        openTab: async () => ({ targetId: "t-1", sessionId: "s-1" }),
        closeTab: async () => {},
        waitForEditor: async () => ({ ready: true }),
        readTurnState: async () => ({
          title: "Gemini",
          url: "https://gemini.google.com/app/1",
          userTurns: 0,
          answerTurns: 0,
          answerText: "",
          stopVisible: false,
          editorEmpty: true,
          loggedOut: false,
          isChallenge: false,
          activeModel: null,
          pageError: null,
        }),
        typePrompt: async () => ({ typedChars: 5 }),
        submitTurn: async () => ({ submitted: true }),
        waitForCompletion: async () => ({
          status: "completed",
          reason: "completed",
          text: "answer",
          evidence: {},
        }),
      },
    },
  });

  assert.equal(res.status, "failed");
  assert.equal(res.reason, "model_unverified");
  assert.equal(res.evidence?.modelUnverified, true);
  assert.equal(res.evidence?.expectedModel, "4 Neon");
});

test("P37-3: handleAsk rejects --temp-chat combined with --conversation-id", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-p37-conflict-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stderr = createMockStream();
  const res = await runCdpCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "hi", "--temp-chat", "--conversation-id", "conv-1"],
    { home: dir, stdout: createMockStream(), stderr },
  );
  assert.equal(res.code, 1);
  assert.match(stderr.output, /INVALID_ARGUMENT/);
});

test("P37-4: handleAsk cleans up auto-generated tmp-prompts file after awaited completion", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-p37-tmpclean-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let capturedFile = null;
  let existedDuringCreate = false;
  const stdout = createMockStream();
  const res = await runCdpCommand(
    ["ask", "--provider", "gemini", "--prompt", "X".repeat(200), "--max-prompt-bytes", "64", "--json"],
    {
      home: dir,
      stdout,
      stderr: createMockStream(),
      ensureBroker: async () => ({ host: "127.0.0.1", port: 9999, token: "t" }),
      createTurn: async (_rec, body) => {
        capturedFile = body.files?.[0] || null;
        if (capturedFile) {
          await access(capturedFile);
          existedDuringCreate = true;
        }
        return { status: 202, json: { id: "turn-clean-1", state: "running" } };
      },
      waitForTurn: async () => ({
        id: "turn-clean-1",
        provider: "gemini",
        state: "completed",
        text: "ok",
      }),
    },
  );

  assert.equal(res.code, 0);
  assert.equal(existedDuringCreate, true);
  assert.ok(capturedFile);
  await assert.rejects(() => access(capturedFile), { code: "ENOENT" });
});

test("P38-1: --strict-model without --expected-model is rejected with INVALID_ARGUMENT", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-p38-strict-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stderr = createMockStream();
  const res = await runCdpCommand(
    ["ask", "--provider", "gemini", "--prompt", "hi", "--strict-model"],
    { home: dir, stdout: createMockStream(), stderr },
  );
  assert.equal(res.code, 1);
  assert.match(stderr.output, /INVALID_ARGUMENT/);
});

test("P38-2: tmp-prompts file is preserved if waitForTurn throws (e.g. hard timeout) and marked cleaned:true on terminal return", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-p38-timeout-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let capturedFile = null;
  const resTimeout = await runCdpCommand(
    ["ask", "--provider", "gemini", "--prompt", "Y".repeat(200), "--max-prompt-bytes", "64", "--json"],
    {
      home: dir,
      stdout: createMockStream(),
      stderr: createMockStream(),
      ensureBroker: async () => ({ host: "127.0.0.1", port: 9999, token: "t" }),
      createTurn: async (_rec, body) => {
        capturedFile = body.files?.[0] || null;
        return { status: 202, json: { id: "turn-to-1", state: "running" } };
      },
      waitForTurn: async () => {
        const err = new Error("Client wait timed out");
        err.code = "WAIT_TIMEOUT";
        throw err;
      },
    },
  );
  assert.equal(resTimeout.code, 1);
  assert.ok(capturedFile);
  // File must still exist for the in-flight broker turn
  await access(capturedFile);

  const stdoutDone = createMockStream();
  const resDone = await runCdpCommand(
    ["ask", "--provider", "gemini", "--prompt", "Z".repeat(200), "--max-prompt-bytes", "64", "--json"],
    {
      home: dir,
      stdout: stdoutDone,
      stderr: createMockStream(),
      ensureBroker: async () => ({ host: "127.0.0.1", port: 9999, token: "t" }),
      createTurn: async () => ({ status: 202, json: { id: "turn-ok-1", state: "running" } }),
      waitForTurn: async () => ({ id: "turn-ok-1", provider: "gemini", state: "completed", text: "ok" }),
    },
  );
  assert.equal(resDone.code, 0);
  const parsed = JSON.parse(stdoutDone.output);
  assert.equal(parsed.promptConvertedToFile?.cleaned, true);
});

test("P39-1: gemini buildReadStateJs strips mat-icon/svg ligature text from activeModel", () => {
  let iconRemoved = false;
  const mockBtn = {
    innerText: "4 Neon keyboard_arrow_down",
    cloneNode: () => ({
      querySelectorAll: (sel) => {
        if (String(sel).includes("mat-icon")) {
          return [{ remove() { iconRemoved = true; } }];
        }
        return [];
      },
      get innerText() {
        return iconRemoved ? "4   Neon" : "4 Neon keyboard_arrow_down";
      },
    }),
  };
  const mockDoc = {
    title: "Google Gemini",
    querySelectorAll: () => [],
    querySelector: (sel) => (String(sel).includes("bard-mode-menu-button") ? mockBtn : null),
  };
  const raw = vm.runInNewContext(geminiAdapter.buildReadStateJs(), {
    document: mockDoc,
    location: { href: "https://gemini.google.com/app" },
    window: { innerWidth: 1280, innerHeight: 800 },
  });
  const parsed = JSON.parse(raw);
  assert.equal(iconRemoved, true);
  assert.equal(parsed.activeModel, "4 Neon");
});

test("P39-2: gemini buildReadStateJs sets stopVisible=true when model-thoughts[aria-busy=true] is present", () => {
  const busyThoughts = {
    getAttribute: (k) => (k === "aria-busy" ? "true" : null),
    className: "",
    querySelector: () => null,
    getBoundingClientRect: () => ({ width: 200, height: 32 }),
  };
  const mockDoc = {
    title: "Google Gemini",
    querySelectorAll: (sel) => {
      if (String(sel).includes('model-thoughts[aria-busy="true"]')) return [busyThoughts];
      return [];
    },
    querySelector: () => null,
  };
  const raw = vm.runInNewContext(geminiAdapter.buildReadStateJs(), {
    document: mockDoc,
    location: { href: "https://gemini.google.com/app" },
    window: { innerWidth: 1280, innerHeight: 800 },
  });
  const parsed = JSON.parse(raw);
  assert.equal(parsed.stopVisible, true);
});
