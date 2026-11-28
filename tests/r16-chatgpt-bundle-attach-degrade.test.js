import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { prepareCodeTask } from "../src/engines/cdp-engine.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { runBrokerCommand } from "../src/broker/cli.js";

const execFileAsync = promisify(execFile);

async function git(cwd, ...args) {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

async function makeRepo(files = { "a.txt": "hello\n", "src/b.js": "export const x = 1;\n" }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-r16-repo-"));
  await git(dir, "init", "-b", "main");
  await git(dir, "config", "user.email", "test@example.com");
  await git(dir, "config", "user.name", "Test");
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, "utf8");
  }
  await git(dir, "add", "-A");
  await git(dir, "commit", "-m", "initial");
  const head = await git(dir, "rev-parse", "HEAD");
  return { dir, head };
}

async function withRepo(run, files) {
  const repo = await makeRepo(files);
  try {
    return await run(repo);
  } finally {
    await rm(repo.dir, { recursive: true, force: true });
  }
}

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

// --- prepareCodeTask: ChatGPT default degrades bundle -> zip (attach gate) ---

test("Round 16 item 2 / round 17 item 1: ChatGPT default is the text bundle (zip is rejected at attach too, so the bundle->zip degrade is gone)", async () => {
  await withRepo(async ({ dir, head }) => {
    const result = await prepareCodeTask({ workspace: dir, prompt: "fix it", requestId: "req-r16-1", provider: "chatgpt" });
    assert.equal(result.format, "text");
    assert.match(result.archiveFile, /\.txt$/);
    assert.match(result.archiveName, /\.txt$/);
    assert.equal(result.head, head);
    assert.equal(result.fallback, null);
    assert.deepEqual(result.warnings, []);
    const text = await readFile(result.archiveFile, "utf8");
    assert.match(text, /===== a\.txt =====/);
    await access(result.archiveFile);
  });
});

test("Round 16 item 2: an explicit --code-task-format bundle on ChatGPT is still respected (no silent override)", async () => {
  await withRepo(async ({ dir, head }) => {
    const result = await prepareCodeTask({ workspace: dir, prompt: "fix it", requestId: "req-r16-2", provider: "chatgpt", format: "bundle" });
    assert.equal(result.format, "bundle");
    assert.match(result.archiveFile, /\.bundle$/);
    assert.equal(result.head, head);
    assert.equal(result.fallback, null);
    assert.deepEqual(result.warnings, []);
    await git(dir, "bundle", "verify", result.archiveFile);
  });
});

test("Round 16 item 2: an explicit --code-task-format zip on ChatGPT is a plain zip (no spurious degrade warning)", async () => {
  await withRepo(async ({ dir }) => {
    const result = await prepareCodeTask({ workspace: dir, prompt: "fix it", requestId: "req-r16-3", provider: "chatgpt", format: "zip" });
    assert.equal(result.format, "zip");
    assert.match(result.archiveFile, /\.zip$/);
    assert.equal(result.fallback, null);
    assert.deepEqual(result.warnings, []);
    await access(result.archiveFile);
  });
});

test("Round 16 item 2: Gemini Task default is still the live-verified bundle (untouched)", async () => {
  await withRepo(async ({ dir, head }) => {
    const result = await prepareCodeTask({ workspace: dir, prompt: "fix it", requestId: "req-r16-4", provider: "gemini", geminiMode: "task" });
    assert.equal(result.format, "bundle");
    assert.match(result.archiveFile, /\.bundle$/);
    assert.equal(result.head, head);
    assert.equal(result.fallback, null);
    assert.deepEqual(result.warnings, []);
    await git(dir, "bundle", "verify", result.archiveFile);
  });
});

// --- CLI wiring: the degrade is reported, the prompt uses zip wording ---

const DEGRADED_ZIP_ARCHIVE = {
  archiveFile: "/tmp/wfa-code-task-repo-abc.zip",
  archiveName: "repo-abc.zip",
  stats: { files: 3, listed: 3, sourceBytes: 100, archiveBytes: 50, ratio: 0.5, skipped: 0 },
  format: "zip",
  fallback: { from: "bundle", reason: "ChatGPT rejects .bundle attachments (live verification 2026-11-28: ATTACH_UPLOAD_FAILED 2/2, setter found the input but no composer-attachment chip appeared)" },
  warnings: ["ChatGPT cannot attach .bundle files (ChatGPT rejects .bundle attachments (live verification 2026-11-28: ATTACH_UPLOAD_FAILED 2/2, setter found the input but no composer-attachment chip appeared)); falling back to the tracked-sources zip."],
};

const COMPLETED_ONE_OFF_TURN = {
  id: "turn-1",
  state: "completed",
  text: "the answer",
  reason: null,
  provider: "chatgpt",
  conversationId: null,
  conversationUrl: "https://chatgpt.com/c/one-off-1",
  sendCommittedAt: 123,
};

function mockCdpAskCodeTask({ turn, prepare }) {
  const record = { instanceId: "test", pid: 1, port: 1 };
  let captured = null;
  return {
    record,
    captured: () => captured,
    ensureBroker: async () => record,
    createTurn: async (_record, payload) => {
      captured = payload;
      return { status: 202, json: { id: "turn-1", state: "queued" } };
    },
    waitForTurn: async () => turn,
    maybeRepoFallback: async () => ({ attempted: false }),
    stageCdpResponse: async () => ({ stageRoot: "/tmp/stage", manifestPath: "/tmp/stage/m.json", files: [] }),
    deleteOneOffConversation: async (args) => ({ status: "deleted", provider: args.provider, conversationUrl: args.conversationUrl }),
    prepareCodeTask: prepare,
    requestId: "req-r16-cli",
  };
}

test("Round 16 item 2: cdp ask --code-task on ChatGPT passes the raw default and reports the attach degrade", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r16-cli-"));
  try {
    const prepareCalls = [];
    const deps = mockCdpAskCodeTask({
      turn: COMPLETED_ONE_OFF_TURN,
      prepare: async (args) => {
        prepareCalls.push(args);
        return DEGRADED_ZIP_ARCHIVE;
      },
    });
    const stderr = createMockStream();
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "fix the bug", "--code-task", "--json"],
      { home, stdout: createMockStream(), stderr, ...deps },
    );
    assert.equal(res.code, 0);
    assert.equal(prepareCalls.length, 1);
    assert.equal(prepareCalls[0].provider, "chatgpt");
    assert.equal(prepareCalls[0].format, null);
    assert.deepEqual(deps.captured().files, [DEGRADED_ZIP_ARCHIVE.archiveFile]);
    assert.match(deps.captured().prompt, /zip of this repository's tracked sources/);
    assert.doesNotMatch(deps.captured().prompt, /git clone .*\.bundle repo/);
    assert.equal(res.result.codeTask.format, "zip");
    assert.equal(res.result.codeTask.fallback.from, "bundle");
    // R36/item 4a: the degrade warnings ride in codeTask.warnings in
    // --json mode; the stderr lines are suppressed.
    assert.match(res.result.codeTask.warnings.join("\n"), /ChatGPT cannot attach \.bundle files/);
    assert.match(res.result.codeTask.warnings.join("\n"), /falling back to the tracked-sources zip/);
    assert.equal(stderr.output.includes("code-task"), false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Round 16 item 2 / round 17 item 1: cdp ask --code-task on ChatGPT with the real packager ships text end to end", async () => {
  await withRepo(async ({ dir }) => {
    const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r16-cli-"));
    try {
      const deps = mockCdpAskCodeTask({ turn: COMPLETED_ONE_OFF_TURN, prepare: undefined });
      delete deps.prepareCodeTask;
      const stderr = createMockStream();
      const res = await runCdpCommand(
        ["ask", "--provider", "chatgpt", "--prompt", "fix the bug", "--code-task", "--workspace", dir, "--json"],
        { home, stdout: createMockStream(), stderr, ...deps },
      );
      assert.equal(res.code, 0);
      assert.equal(res.result.codeTask.format, "text");
      assert.equal(res.result.codeTask.fallback, undefined);
      assert.match(deps.captured().files[0], /\.txt$/);
      assert.match(deps.captured().prompt, /===== <path> =====/);
      assert.doesNotMatch(deps.captured().prompt, /git clone .*\.bundle repo/);
      // R36/item 4a: the package stats ride in codeTask.stats in --json
      // mode; the attached stderr line is suppressed.
      assert.equal(res.result.codeTask.stats.files, 2);
      assert.equal(typeof res.result.codeTask.stats.textBytes, "number");
      assert.equal(stderr.output.includes("attached"), false);
      await access(deps.captured().files[0]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

test("Round 16 item 2: broker ask --code-task on ChatGPT passes the raw default through", async () => {
  const prepareCalls = [];
  const record = { instanceId: "test", pid: 1, port: 1 };
  const res = await runBrokerCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "fix the bug", "--code-task", "--json"],
    {
      stdout: createMockStream(),
      stderr: createMockStream(),
      ensureBroker: async () => record,
      createTurn: async () => ({ status: 202, json: { id: "turn-1", state: "queued" } }),
      prepareCodeTask: async (args) => {
        prepareCalls.push(args);
        return DEGRADED_ZIP_ARCHIVE;
      },
      requestId: "req-r16-broker",
    },
  );
  assert.equal(res.code, 0);
  assert.equal(prepareCalls.length, 1);
  assert.equal(prepareCalls[0].provider, "chatgpt");
  assert.equal(prepareCalls[0].format, null);
  assert.equal(res.codeTask.format, "zip");
  assert.equal(res.codeTask.fallback.from, "bundle");
});
