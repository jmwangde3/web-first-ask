import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createTextBundle } from "../src/repository-archive.js";
import {
  buildCodeTaskInstructions,
  prepareCodeTask,
  resolveCodeTaskFormat,
} from "../src/engines/cdp-engine.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { runBrokerCommand } from "../src/broker/cli.js";

const execFileAsync = promisify(execFile);

async function git(cwd, ...args) {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

async function makeRepo(files = { "a.txt": "hello\n", "m.md": "# title\n", "src/b.js": "export const x = 1;\n" }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-r17-repo-"));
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

// --- createTextBundle: concatenated text file ---

test("Round 17 item 1: createTextBundle concatenates tracked sources with path headers, sorted by path", async () => {
  await withRepo(async ({ dir, head }) => {
    const bundle = await createTextBundle({ cwd: dir, outDir: path.join(dir, ".wfa"), requestId: "req-r17-1" });
    assert.match(bundle.file, /\.txt$/);
    assert.equal(bundle.head, head);
    assert.equal(bundle.branch, "main");
    assert.equal(bundle.dirty, false);
    assert.deepEqual(bundle.warnings, []);
    assert.equal(bundle.stats.files, 3);
    assert.equal(bundle.stats.listed, 3);
    assert.ok(bundle.stats.textBytes > 0);
    const text = await readFile(bundle.file, "utf8");
    const lines = text.split("\n");
    assert.match(lines[0], /concatenates 3 tracked source file\(s\)/);
    assert.match(lines[0], new RegExp(`HEAD ${head.slice(0, 12)}`));
    assert.match(lines[0], /branch main/);
    assert.match(lines[0], /===== <path> =====/);
    const headerIndexes = ["===== a.txt =====", "===== m.md =====", "===== src/b.js ====="]
      .map((header) => text.indexOf(header));
    assert.ok(headerIndexes.every((index) => index >= 0), "every file has a path header");
    assert.ok(headerIndexes[0] < headerIndexes[1] && headerIndexes[1] < headerIndexes[2], "headers are sorted by path");
    assert.match(text, /hello\n/);
    assert.match(text, /export const x = 1;/);
    await access(bundle.file);
  });
});

test("Round 17 item 1: createTextBundle skips binary files and names them in skipped", async () => {
  await withRepo(async ({ dir }) => {
    await writeFile(path.join(dir, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    await git(dir, "add", "-A");
    await git(dir, "commit", "-m", "binary");
    const bundle = await createTextBundle({ cwd: dir, outDir: path.join(dir, ".wfa"), requestId: "req-r17-2" });
    assert.equal(bundle.stats.files, 3);
    const text = await readFile(bundle.file, "utf8");
    assert.doesNotMatch(text, /===== bin\.dat =====/);
    const skipped = bundle.skipped.find((entry) => entry.path === "bin.dat");
    assert.ok(skipped, "binary file is reported in skipped");
    assert.match(skipped.reason, /binary/);
  });
});

test("Round 17 item 1: a text bundle over 5 MiB is still produced whole, with a size warning", async () => {
  const bigFiles = {};
  for (let i = 0; i < 6; i += 1) bigFiles[`big${i}.txt`] = `${"x".repeat(900 * 1024)}\n`;
  await withRepo(async ({ dir }) => {
    const bundle = await createTextBundle({ cwd: dir, outDir: path.join(dir, ".wfa"), requestId: "req-r17-3" });
    assert.ok(bundle.stats.textBytes > 5 * 1024 * 1024);
    assert.equal(bundle.warnings.length, 1);
    assert.match(bundle.warnings[0], /5 MiB/);
    assert.match(bundle.warnings[0], /6 files/);
    assert.match(bundle.warnings[0], /still attached whole/);
    await access(bundle.file);
  }, bigFiles);
});

test("Round 17 item 1: createTextBundle prunes old .txt code packages like zip/bundle", async () => {
  await withRepo(async ({ dir }) => {
    const outDir = path.join(dir, ".wfa");
    const first = await createTextBundle({ cwd: dir, outDir, requestId: "req-r17-prune-1" });
    const old = new Date(Date.now() - 11 * 60 * 1000);
    await utimes(first.file, old, old);
    const fresh = [];
    for (let i = 2; i <= 7; i += 1) {
      fresh.push(await createTextBundle({ cwd: dir, outDir, requestId: `req-r17-prune-${i}` }));
    }
    await assert.rejects(access(first.file), "the aged text bundle is pruned");
    for (const bundle of fresh) await access(bundle.file);
  });
});

test("Round 17 item 1: createTextBundle outside a Git tree rejects BUNDLE_REPO_NOT_GIT", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-r17-nogit-"));
  try {
    await assert.rejects(
      () => createTextBundle({ cwd: dir, outDir: path.join(dir, ".wfa") }),
      (error) => error.code === "BUNDLE_REPO_NOT_GIT",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- resolveCodeTaskFormat: text is the ChatGPT default now ---

test("Round 17 item 1: format default is text for ChatGPT, bundle for Gemini Task, zip otherwise", () => {
  assert.equal(resolveCodeTaskFormat({ provider: "chatgpt" }), "text");
  assert.equal(resolveCodeTaskFormat({ provider: "gemini", geminiMode: "task" }), "bundle");
  assert.equal(resolveCodeTaskFormat({ provider: "gemini", geminiMode: "chat" }), "zip");
  assert.equal(resolveCodeTaskFormat({ provider: "claude" }), "zip");
  assert.equal(resolveCodeTaskFormat({}), "zip");
});

test("Round 17 item 1: an explicit --code-task-format wins in all three values; anything else is rejected", () => {
  assert.equal(resolveCodeTaskFormat({ provider: "chatgpt", format: "bundle" }), "bundle");
  assert.equal(resolveCodeTaskFormat({ provider: "chatgpt", format: "zip" }), "zip");
  assert.equal(resolveCodeTaskFormat({ provider: "chatgpt", format: "text" }), "text");
  assert.equal(resolveCodeTaskFormat({ provider: "gemini", geminiMode: "chat", format: "text" }), "text");
  assert.equal(resolveCodeTaskFormat({ provider: "claude", format: "bundle" }), "bundle");
  assert.throws(
    () => resolveCodeTaskFormat({ provider: "chatgpt", format: "tar" }),
    (error) => error.code === "INVALID_ARGUMENT" && /bundle, zip, or text/.test(error.message),
  );
});

// --- prepareCodeTask: text default, explicit formats respected, text -> zip degrade ---

test("Round 17 item 1: prepareCodeTask ships a text bundle for ChatGPT by default, no degrade", async () => {
  await withRepo(async ({ dir, head }) => {
    const result = await prepareCodeTask({ workspace: dir, prompt: "fix it", requestId: "req-r17-4", provider: "chatgpt" });
    assert.equal(result.format, "text");
    assert.match(result.archiveFile, /\.txt$/);
    assert.match(result.archiveName, /\.txt$/);
    assert.equal(result.head, head);
    assert.equal(result.branch, "main");
    assert.equal(result.fallback, null);
    assert.deepEqual(result.warnings, []);
    const text = await readFile(result.archiveFile, "utf8");
    assert.match(text, /===== a\.txt =====/);
    assert.match(text, /===== src\/b\.js =====/);
  });
});

test("Round 17 item 1: an explicit --code-task-format bundle|zip|text on ChatGPT is respected as-is", async () => {
  await withRepo(async ({ dir, head }) => {
    const bundle = await prepareCodeTask({ workspace: dir, prompt: "fix it", requestId: "req-r17-5", provider: "chatgpt", format: "bundle" });
    assert.equal(bundle.format, "bundle");
    assert.match(bundle.archiveFile, /\.bundle$/);
    assert.equal(bundle.head, head);
    assert.equal(bundle.fallback, null);
    await git(dir, "bundle", "verify", bundle.archiveFile);

    const zip = await prepareCodeTask({ workspace: dir, prompt: "fix it", requestId: "req-r17-6", provider: "chatgpt", format: "zip" });
    assert.equal(zip.format, "zip");
    assert.match(zip.archiveFile, /\.zip$/);
    assert.equal(zip.fallback, null);

    const text = await prepareCodeTask({ workspace: dir, prompt: "fix it", requestId: "req-r17-7", provider: "chatgpt", format: "text" });
    assert.equal(text.format, "text");
    assert.match(text.archiveFile, /\.txt$/);
    assert.equal(text.fallback, null);
  });
});

test("Round 17 item 1: Gemini Task keeps the bundle default, Gemini Chat and Claude keep zip", async () => {
  await withRepo(async ({ dir, head }) => {
    const task = await prepareCodeTask({ workspace: dir, prompt: "fix it", requestId: "req-r17-8", provider: "gemini", geminiMode: "task" });
    assert.equal(task.format, "bundle");
    assert.equal(task.head, head);
    assert.equal(task.fallback, null);

    const chat = await prepareCodeTask({ workspace: dir, prompt: "fix it", requestId: "req-r17-9", provider: "gemini", geminiMode: "chat" });
    assert.equal(chat.format, "zip");
    assert.equal(chat.fallback, null);

    const claude = await prepareCodeTask({ workspace: dir, prompt: "fix it", requestId: "req-r17-10", provider: "claude" });
    assert.equal(claude.format, "zip");
    assert.equal(claude.fallback, null);
  });
});

test("Round 17 item 1: prepareCodeTask falls back to the zip with a warning when text creation fails", async () => {
  await withRepo(async ({ dir }) => {
    const buildTextCalls = [];
    const failingText = async (args) => {
      buildTextCalls.push(args);
      throw new Error("text bundle disk error");
    };
    const result = await prepareCodeTask({
      workspace: dir,
      prompt: "fix it",
      requestId: "req-r17-11",
      provider: "chatgpt",
      buildText: failingText,
    });
    assert.equal(buildTextCalls.length, 1);
    assert.equal(buildTextCalls[0].cwd, dir);
    assert.equal(result.format, "zip");
    assert.match(result.archiveFile, /\.zip$/);
    assert.equal(result.fallback.from, "text");
    assert.match(result.fallback.reason, /text bundle disk error/);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /text bundle failed/);
    assert.match(result.warnings[0], /falling back to the tracked-sources zip/);
    await access(result.archiveFile);
  });
});

// --- buildCodeTaskInstructions: text wording ---

test("Round 17 item 1: ChatGPT text instructions say split on path headers, no clone, verify with npm test", () => {
  const text = buildCodeTaskInstructions({
    provider: "chatgpt", archiveName: "repo-abc.txt", format: "text", head: "0123456789abcdef", branch: "main",
  });
  assert.match(text, /===== <path> =====/);
  assert.match(text, /split the file on those header lines/);
  assert.match(text, /There is no repository to clone/);
  assert.match(text, /branch main at commit 0123456789ab/);
  assert.match(text, /git apply --check/);
  assert.match(text, /full `npm test`/);
  assert.doesNotMatch(text, /git clone/);
  assert.doesNotMatch(text, /zip of this repository's tracked sources/);
  assert.doesNotMatch(text, /diff -u/);
});

test("Round 17 item 1: a .txt archiveName without format still gets the text wording, never the bundle branch", () => {
  const text = buildCodeTaskInstructions({ provider: "gemini", geminiMode: "chat", archiveName: "repo.txt" });
  assert.match(text, /===== <path> =====/);
  assert.match(text, /diff -u/);
  assert.doesNotMatch(text, /git clone/);
  assert.doesNotMatch(text, /zip of this repository's tracked sources/);
});

test("Round 17 item 1: a dirty text bundle names the uncommitted changes", () => {
  const text = buildCodeTaskInstructions({
    provider: "chatgpt", archiveName: "repo.txt", format: "text", head: "0123456789abcdef", dirty: true,
  });
  assert.match(text, /uncommitted changes/);
  assert.match(text, /may differ from the committed state/);
});

test("Round 17 item 1: the zip wording is byte-identical for a .zip archiveName (round-12 assertions)", () => {
  const text = buildCodeTaskInstructions({ provider: "chatgpt", archiveName: "repo.zip" });
  assert.match(text, /zip of this repository's tracked sources/);
  assert.match(text, /git apply --check/);
  assert.doesNotMatch(text, /git clone/);
  assert.doesNotMatch(text, /===== </);
});

// --- CLI wiring: text end to end, and the attach-failure JSON keeps codeTask ---

const TEXT_ARCHIVE = {
  archiveFile: "/tmp/wfa-code-task-repo-abc.txt",
  archiveName: "repo-abc.txt",
  stats: { files: 3, listed: 3, sourceBytes: 100, textBytes: 200, skipped: 0 },
  format: "text",
  head: "0123456789abcdef",
  branch: "main",
  dirty: false,
  warnings: [],
  fallback: null,
};

const DEGRADED_FROM_TEXT_ARCHIVE = {
  archiveFile: "/tmp/wfa-code-task-repo-abc.zip",
  archiveName: "repo-abc.zip",
  stats: { files: 3, listed: 3, sourceBytes: 100, archiveBytes: 50, ratio: 0.5, skipped: 0 },
  format: "zip",
  fallback: { from: "text", reason: "text bundle disk error" },
  warnings: ["text bundle failed (text bundle disk error); falling back to the tracked-sources zip."],
};

const FAILED_ATTACH_TURN = {
  id: "turn-1",
  state: "failed",
  text: "",
  reason: "ATTACH_UPLOAD_FAILED",
  evidence: { message: "Attachment chip not visible within 7000ms" },
  provider: "chatgpt",
  conversationId: null,
  conversationUrl: "https://chatgpt.com/c/one-off-1",
  sendCommittedAt: null,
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
    requestId: "req-r17-cli",
  };
}

test("Round 17 item 1: cdp ask --code-task on ChatGPT with the real packager ships a text file end to end", async () => {
  await withRepo(async ({ dir }) => {
    const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r17-cli-"));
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
      assert.match(deps.captured().files[0], /\.txt$/);
      assert.match(deps.captured().prompt, /===== <path> =====/);
      assert.doesNotMatch(deps.captured().prompt, /git clone/);
      // R36/item 4a: the package stats ride in codeTask.stats in --json
      // mode; the attached stderr line is suppressed.
      assert.equal(res.result.codeTask.stats.files, 3);
      assert.equal(typeof res.result.codeTask.stats.textBytes, "number");
      assert.equal(stderr.output.includes("attached"), false);
      await access(deps.captured().files[0]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

test("Round 17 item 4: cdp ask keeps codeTask (format/warnings/fallback) in the result when the attach fails", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r17-cli-"));
  try {
    const stdout = createMockStream();
    const deps = mockCdpAskCodeTask({
      turn: FAILED_ATTACH_TURN,
      prepare: async () => DEGRADED_FROM_TEXT_ARCHIVE,
    });
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "fix the bug", "--code-task", "--json"],
      { home, stdout, stderr: createMockStream(), ...deps },
    );
    assert.equal(res.code, 1);
    assert.equal(res.result.status, "failed");
    assert.equal(res.result.reason, "ATTACH_UPLOAD_FAILED");
    assert.equal(res.result.codeTask.format, "zip");
    assert.equal(res.result.codeTask.fallback.from, "text");
    assert.match(res.result.codeTask.warnings[0], /text bundle failed/);
    const printed = JSON.parse(stdout.output);
    assert.equal(printed.codeTask.format, "zip");
    assert.equal(printed.codeTask.fallback.from, "text");
    assert.match(printed.codeTask.warnings[0], /text bundle failed/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Round 17 item 4: broker ask --wait --json keeps codeTask in the printed JSON when the attach fails", async () => {
  const record = { instanceId: "test", pid: 1, port: 1 };
  const stdout = createMockStream();
  const res = await runBrokerCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "fix the bug", "--code-task", "--wait", "--json"],
    {
      stdout,
      stderr: createMockStream(),
      ensureBroker: async () => record,
      createTurn: async () => ({ status: 202, json: { id: "turn-1", state: "queued" } }),
      waitForTurn: async () => FAILED_ATTACH_TURN,
      prepareCodeTask: async () => DEGRADED_FROM_TEXT_ARCHIVE,
      requestId: "req-r17-broker",
    },
  );
  assert.equal(res.code, 1);
  assert.equal(res.codeTask.format, "zip");
  assert.equal(res.codeTask.fallback.from, "text");
  const printed = JSON.parse(stdout.output);
  assert.equal(printed.reason, "ATTACH_UPLOAD_FAILED");
  assert.equal(printed.codeTask.format, "zip");
  assert.equal(printed.codeTask.fallback.from, "text");
  assert.match(printed.codeTask.warnings[0], /text bundle failed/);
});

test("Round 17 item 4: broker ask --wait --json prints codeTask on the completed path too", async () => {
  const record = { instanceId: "test", pid: 1, port: 1 };
  const stdout = createMockStream();
  const res = await runBrokerCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "fix the bug", "--code-task", "--wait", "--json"],
    {
      stdout,
      stderr: createMockStream(),
      ensureBroker: async () => record,
      createTurn: async () => ({ status: 202, json: { id: "turn-1", state: "queued" } }),
      waitForTurn: async () => COMPLETED_ONE_OFF_TURN,
      deleteOneOffConversation: async (args) => ({ status: "deleted", provider: args.provider, conversationUrl: args.conversationUrl }),
      prepareCodeTask: async () => TEXT_ARCHIVE,
      requestId: "req-r17-broker-ok",
    },
  );
  assert.equal(res.code, 0);
  assert.equal(res.codeTask.format, "text");
  const printed = JSON.parse(stdout.output);
  assert.equal(printed.codeTask.format, "text");
  assert.equal(printed.codeTask.archiveFile, TEXT_ARCHIVE.archiveFile);
});
