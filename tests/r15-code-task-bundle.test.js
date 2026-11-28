import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createGitBundle } from "../src/repository-archive.js";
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

async function makeRepo(files = { "a.txt": "hello\n", "src/b.js": "export const x = 1;\n" }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-r15-repo-"));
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

// --- createGitBundle: real git repo ---

test("Round 15 item 4: createGitBundle makes a bundle that verifies and clones", async () => {
  await withRepo(async ({ dir, head }) => {
    const bundle = await createGitBundle({ cwd: dir, outDir: path.join(dir, ".wfa"), requestId: "req-r15-1" });
    assert.match(bundle.file, /\.bundle$/);
    await access(bundle.file);
    assert.equal(bundle.head, head);
    assert.equal(bundle.branch, "main");
    assert.equal(bundle.dirty, false);
    assert.deepEqual(bundle.warnings, []);
    assert.equal(bundle.stats.commits, 1);
    assert.ok(bundle.stats.refs >= 1);
    assert.ok(bundle.stats.bundleBytes > 0);

    await git(dir, "bundle", "verify", bundle.file);
    const cloneDir = await mkdtemp(path.join(os.tmpdir(), "wfa-r15-clone-"));
    try {
      await git(os.tmpdir(), "clone", bundle.file, cloneDir);
      assert.equal((await readFile(path.join(cloneDir, "a.txt"), "utf8")).replace(/\r\n/g, "\n"), "hello\n");
      assert.equal((await readFile(path.join(cloneDir, "src/b.js"), "utf8")).replace(/\r\n/g, "\n"), "export const x = 1;\n");
      assert.equal(await git(cloneDir, "rev-parse", "HEAD"), head);
    } finally {
      await rm(cloneDir, { recursive: true, force: true });
    }
  });
});

test("Round 15 item 4: a dirty tree warns that uncommitted changes are NOT in the bundle", async () => {
  await withRepo(async ({ dir, head }) => {
    await writeFile(path.join(dir, "a.txt"), "modified, uncommitted\n", "utf8");
    const bundle = await createGitBundle({ cwd: dir, outDir: path.join(dir, ".wfa"), requestId: "req-r15-2" });
    assert.equal(bundle.head, head);
    assert.equal(bundle.dirty, true);
    assert.equal(bundle.warnings.length, 1);
    assert.match(bundle.warnings[0], /uncommitted changes/);
    assert.match(bundle.warnings[0], /NOT in the git bundle/);
    await git(dir, "bundle", "verify", bundle.file);
  });
});

test("Round 15 item 4: createGitBundle rejects a repo with no commits yet", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-r15-empty-"));
  try {
    await git(dir, "init", "-b", "main");
    await assert.rejects(
      () => createGitBundle({ cwd: dir, outDir: path.join(dir, ".wfa") }),
      (error) => error.code === "GIT_BUNDLE_FAILED",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Round 15 item 4: createGitBundle outside a Git tree rejects BUNDLE_REPO_NOT_GIT", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-r15-nogit-"));
  try {
    await assert.rejects(
      () => createGitBundle({ cwd: dir, outDir: path.join(dir, ".wfa") }),
      (error) => error.code === "BUNDLE_REPO_NOT_GIT",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Round 15 item 4: a missing git binary maps to GIT_UNAVAILABLE (injectable runGit)", async () => {
  await withRepo(async ({ dir }) => {
    const missingGit = async () => {
      const error = new Error("spawn git ENOENT");
      error.code = "ENOENT";
      throw error;
    };
    await assert.rejects(
      () => createGitBundle({ cwd: dir, outDir: path.join(dir, ".wfa"), runGit: missingGit }),
      (error) => error.code === "GIT_UNAVAILABLE",
    );
  });
});

// --- resolveCodeTaskFormat: provider-aware default, explicit override ---

test("Round 15 item 4 / round 17 item 1: format default is text for ChatGPT, bundle for Gemini Task, zip otherwise", () => {
  assert.equal(resolveCodeTaskFormat({ provider: "chatgpt" }), "text");
  assert.equal(resolveCodeTaskFormat({ provider: "gemini", geminiMode: "task" }), "bundle");
  assert.equal(resolveCodeTaskFormat({ provider: "gemini", geminiMode: "chat" }), "zip");
  assert.equal(resolveCodeTaskFormat({ provider: "claude" }), "zip");
  assert.equal(resolveCodeTaskFormat({}), "zip");
});

test("Round 15 item 4: an explicit --code-task-format wins; anything else is rejected", () => {
  assert.equal(resolveCodeTaskFormat({ provider: "chatgpt", format: "zip" }), "zip");
  assert.equal(resolveCodeTaskFormat({ provider: "gemini", geminiMode: "chat", format: "bundle" }), "bundle");
  assert.throws(
    () => resolveCodeTaskFormat({ provider: "chatgpt", format: "tar" }),
    (error) => error.code === "INVALID_ARGUMENT",
  );
});

// --- prepareCodeTask: bundle first, zip fallback ---

test("Round 15 item 4 / round 17 item 1: prepareCodeTask ships a text bundle for ChatGPT by default and a zip for Gemini Chat", async () => {
  await withRepo(async ({ dir, head }) => {
    const chatgpt = await prepareCodeTask({ workspace: dir, prompt: "fix it", requestId: "req-r15-3", provider: "chatgpt" });
    assert.equal(chatgpt.format, "text");
    assert.match(chatgpt.archiveFile, /\.txt$/);
    assert.match(chatgpt.archiveName, /\.txt$/);
    assert.equal(chatgpt.head, head);
    assert.equal(chatgpt.fallback, null);
    assert.deepEqual(chatgpt.warnings, []);
    await access(chatgpt.archiveFile);

    const geminiChat = await prepareCodeTask({ workspace: dir, prompt: "fix it", requestId: "req-r15-4", provider: "gemini", geminiMode: "chat" });
    assert.equal(geminiChat.format, "zip");
    assert.match(geminiChat.archiveFile, /\.zip$/);
    assert.equal(geminiChat.fallback, null);
  });
});

test("Round 15 item 4: prepareCodeTask falls back to the zip with an explicit warning when bundle creation fails", async () => {
  await withRepo(async ({ dir }) => {
    const failingBundle = async () => {
      const error = new Error("spawn git ENOENT");
      error.code = "ENOENT";
      throw error;
    };
    // Gemini Task keeps the bundle default (round 16 item 2 moved only the
    // ChatGPT default to zip, on the known attach gate), so it still
    // exercises the bundle-creation-failure degrade here.
    const result = await prepareCodeTask({
      workspace: dir,
      prompt: "fix it",
      requestId: "req-r15-5",
      provider: "gemini",
      geminiMode: "task",
      buildBundle: failingBundle,
    });
    assert.equal(result.format, "zip");
    assert.match(result.archiveFile, /\.zip$/);
    assert.equal(result.fallback.from, "bundle");
    assert.match(result.fallback.reason, /ENOENT/);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /git bundle failed/);
    assert.match(result.warnings[0], /falling back to the tracked-sources zip/);
    await access(result.archiveFile);
  });
});

test("Round 15 item 4: prepareCodeTask still fails loudly when both bundle and zip fail (not a Git tree)", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-r15-nogit2-"));
  try {
    await assert.rejects(
      () => prepareCodeTask({ workspace: dir, prompt: "fix it", requestId: "req-r15-6", provider: "chatgpt" }),
      (error) => error.code === "BUNDLE_REPO_NOT_GIT",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- buildCodeTaskInstructions: bundle wording per provider ---

test("Round 15 item 4: ChatGPT bundle instructions say clone, git apply --check and full npm test", () => {
  const text = buildCodeTaskInstructions({
    provider: "chatgpt", archiveName: "repo-abc123.bundle", format: "bundle", head: "0123456789abcdef", branch: "main",
  });
  assert.match(text, /git clone repo-abc123\.bundle repo/);
  assert.match(text, /branch main at commit 0123456789ab/);
  assert.match(text, /git apply --check/);
  assert.match(text, /full `npm test`/);
  assert.doesNotMatch(text, /zip of this repository's tracked sources/);
  assert.doesNotMatch(text, /diff -u/);
});

test("Round 15 item 4: Gemini Task bundle instructions say clone, keep the Node 18 caveat and the patch handoff", () => {
  const text = buildCodeTaskInstructions({
    provider: "gemini", geminiMode: "task", archiveName: "repo-abc123.bundle", format: "bundle",
  });
  assert.match(text, /git clone repo-abc123\.bundle repo/);
  assert.match(text, /Node 18\.20\.4/);
  assert.match(text, /BELOW this repository's Node >= 22\.15\.0/);
  assert.match(text, /git apply --check/);
  assert.match(text, /diff -u/);
  assert.match(text, /If cloning the bundle fails/);
});

test("Round 15 item 4: a dirty bundle names the missing uncommitted changes", () => {
  const text = buildCodeTaskInstructions({
    provider: "chatgpt", archiveName: "repo.bundle", format: "bundle", head: "0123456789abcdef", dirty: true,
  });
  assert.match(text, /uncommitted changes/);
  assert.match(text, /NOT in the bundle/);
});

test("Round 15 item 4: a .zip archiveName without format still gets the exact zip wording", () => {
  const text = buildCodeTaskInstructions({ provider: "chatgpt", archiveName: "repo.zip" });
  assert.match(text, /zip of this repository's tracked sources/);
  assert.match(text, /git apply --check/);
  assert.doesNotMatch(text, /git clone/);
});

// --- CLI wiring: format flows through, fallback is reported ---

const BUNDLE_ARCHIVE = {
  archiveFile: "/tmp/wfa-code-task-repo-abc.bundle",
  archiveName: "repo-abc.bundle",
  stats: { refs: 2, commits: 5, bundleBytes: 1234, head: "0123456789ab", branch: "main" },
  format: "bundle",
  head: "0123456789abcdef",
  branch: "main",
  dirty: false,
  warnings: [],
  fallback: null,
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
    requestId: "req-r15-cli",
  };
}

test("Round 15 item 4 / round 16 item 2: cdp ask --code-task passes the unresolved default through and the prompt says git clone", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r15-cli-"));
  try {
    const prepareCalls = [];
    const deps = mockCdpAskCodeTask({
      turn: COMPLETED_ONE_OFF_TURN,
      prepare: async (args) => {
        prepareCalls.push(args);
        return BUNDLE_ARCHIVE;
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
    // Round 16 item 2: the CLI passes the raw option (null = default) so
    // prepareCodeTask itself resolves the default and can tell it apart
    // from an explicit --code-task-format.
    assert.equal(prepareCalls[0].format, null);
    assert.deepEqual(deps.captured().files, [BUNDLE_ARCHIVE.archiveFile]);
    assert.match(deps.captured().prompt, /git clone repo-abc\.bundle repo/);
    assert.match(deps.captured().prompt, /full `npm test`/);
    assert.equal(res.result.codeTask.format, "bundle");
    assert.equal(res.result.codeTask.head, "0123456789abcdef");
    // R36/item 4a: in --json mode the package info rides in the JSON
    // payload (codeTask.stats) and the stderr line is suppressed, so a
    // merged capture stays valid JSON.
    assert.equal(res.result.codeTask.stats.refs, 2);
    assert.equal(res.result.codeTask.stats.commits, 5);
    assert.equal(stderr.output.includes("attached"), false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Round 15 item 4: cdp ask --code-task-format zip is forwarded and the zip wording is used", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r15-cli-"));
  try {
    const prepareCalls = [];
    const deps = mockCdpAskCodeTask({
      turn: COMPLETED_ONE_OFF_TURN,
      prepare: async (args) => {
        prepareCalls.push(args);
        return {
          archiveFile: "/tmp/wfa-code-task-repo-abc.zip",
          archiveName: "repo-abc.zip",
          stats: { files: 3, listed: 3, sourceBytes: 100, archiveBytes: 50, ratio: 0.5, skipped: 0 },
          format: "zip",
          fallback: null,
          warnings: [],
        };
      },
    });
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "fix the bug", "--code-task", "--code-task-format", "zip", "--json"],
      { home, stdout: createMockStream(), stderr: createMockStream(), ...deps },
    );
    assert.equal(res.code, 0);
    assert.equal(prepareCalls[0].format, "zip");
    assert.match(deps.captured().prompt, /zip of this repository's tracked sources/);
    assert.equal(res.result.codeTask.format, "zip");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Round 15 item 4: cdp ask reports a bundle-to-zip fallback on stderr and in the result", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r15-cli-"));
  try {
    const deps = mockCdpAskCodeTask({
      turn: COMPLETED_ONE_OFF_TURN,
      prepare: async () => ({
        archiveFile: "/tmp/wfa-code-task-repo-abc.zip",
        archiveName: "repo-abc.zip",
        stats: { files: 3, listed: 3, sourceBytes: 100, archiveBytes: 50, ratio: 0.5, skipped: 0 },
        format: "zip",
        fallback: { from: "bundle", reason: "spawn git ENOENT" },
        warnings: ["git bundle failed (spawn git ENOENT); falling back to the tracked-sources zip."],
      }),
    });
    const stderr = createMockStream();
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "fix the bug", "--code-task", "--json"],
      { home, stdout: createMockStream(), stderr, ...deps },
    );
    assert.equal(res.code, 0);
    assert.equal(res.result.codeTask.format, "zip");
    assert.equal(res.result.codeTask.fallback.from, "bundle");
    // R36/item 4a: the fallback warning rides in codeTask.warnings in
    // --json mode; the stderr line is suppressed.
    assert.match(res.result.codeTask.warnings.join("\n"), /falling back to the tracked-sources zip/);
    assert.equal(stderr.output.includes("falling back"), false);
    assert.match(deps.captured().prompt, /zip of this repository's tracked sources/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Round 15 item 4: cdp ask --code-task-format bogus is rejected before creating a turn", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r15-cli-"));
  try {
    let created = 0;
    const deps = mockCdpAskCodeTask({
      turn: COMPLETED_ONE_OFF_TURN,
      prepare: async () => BUNDLE_ARCHIVE,
    });
    deps.createTurn = async () => {
      created += 1;
      return { status: 202, json: { id: "turn-1", state: "queued" } };
    };
    const res = await runCdpCommand(
      ["ask", "--provider", "chatgpt", "--prompt", "fix the bug", "--code-task", "--code-task-format", "tar", "--json"],
      { home, stdout: createMockStream(), stderr: createMockStream(), ...deps },
    );
    assert.equal(res.code, 1);
    assert.equal(res.error?.code, "INVALID_ARGUMENT");
    assert.equal(created, 0);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Round 15 item 4: broker ask --code-task-format zip is forwarded to prepareCodeTask", async () => {
  const prepareCalls = [];
  const record = { instanceId: "test", pid: 1, port: 1 };
  const res = await runBrokerCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "fix the bug", "--code-task", "--code-task-format", "zip", "--json"],
    {
      stdout: createMockStream(),
      stderr: createMockStream(),
      ensureBroker: async () => record,
      createTurn: async () => ({ status: 202, json: { id: "turn-1", state: "queued" } }),
      prepareCodeTask: async (args) => {
        prepareCalls.push(args);
        return {
          archiveFile: "/tmp/wfa-code-task-repo-abc.zip",
          archiveName: "repo-abc.zip",
          stats: { files: 3, listed: 3, sourceBytes: 100, archiveBytes: 50, ratio: 0.5, skipped: 0 },
          format: "zip",
          fallback: null,
          warnings: [],
        };
      },
      requestId: "req-r15-broker",
    },
  );
  assert.equal(res.code, 0);
  assert.equal(prepareCalls.length, 1);
  assert.equal(prepareCalls[0].provider, "chatgpt");
  assert.equal(prepareCalls[0].format, "zip");
  assert.equal(res.codeTask.format, "zip");
});
