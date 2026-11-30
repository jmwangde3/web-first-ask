import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  archiveRepository,
  buildZip,
  checkCodeTaskPackageFreshness,
  createGitBundle,
} from "../src/repository-archive.js";
import { WfaError } from "../src/errors.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { runBrokerCommand } from "../src/broker/cli.js";

const execFileAsync = promisify(execFile);

async function git(cwd, ...args) {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

async function makeRepo(files = { "a.txt": "hello\n", "src/b.js": "export const x = 1;\n" }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-r49-repo-"));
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

async function commitAll(dir, message, extraFiles = {}) {
  for (const [name, content] of Object.entries(extraFiles)) {
    const file = path.join(dir, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, "utf8");
  }
  await git(dir, "add", "-A");
  await git(dir, "commit", "-m", message);
  return git(dir, "rev-parse", "HEAD");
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

// --- checkCodeTaskPackageFreshness: git bundle ---

test("Round 49 (D14): a bundle older than the local HEAD is refused and the error names both HEADs", async () => {
  await withRepo(async ({ dir, head: headA }) => {
    const bundle = await createGitBundle({ cwd: dir, outDir: path.join(dir, ".wfa"), requestId: "req-r49-1" });
    const headB = await commitAll(dir, "second", { "c.txt": "second\n" });
    assert.notEqual(headA, headB);
    await assert.rejects(
      () => checkCodeTaskPackageFreshness({ packageFile: bundle.file, cwd: dir }),
      (error) => {
        assert.equal(error.code, "CODE_TASK_STALE_BASELINE");
        assert.match(error.message, new RegExp(headA));
        assert.match(error.message, new RegExp(headB));
        assert.match(error.message, /--code-task-allow-stale-baseline/);
        return true;
      },
    );
  });
});

test("Round 49 (D14): a bundle at the current HEAD proceeds", async () => {
  await withRepo(async ({ dir, head }) => {
    const bundle = await createGitBundle({ cwd: dir, outDir: path.join(dir, ".wfa"), requestId: "req-r49-2" });
    const result = await checkCodeTaskPackageFreshness({ packageFile: bundle.file, cwd: dir });
    assert.equal(result.checked, true);
    assert.equal(result.stale, false);
    assert.equal(result.packageHead, head);
    assert.equal(result.localHead, head);
  });
});

test("Round 49 (D14): the escape flag proceeds with a stale bundle and reports it stale", async () => {
  await withRepo(async ({ dir, head: headA }) => {
    const bundle = await createGitBundle({ cwd: dir, outDir: path.join(dir, ".wfa"), requestId: "req-r49-3" });
    const headB = await commitAll(dir, "second", { "c.txt": "second\n" });
    const result = await checkCodeTaskPackageFreshness({ packageFile: bundle.file, cwd: dir, allowStale: true });
    assert.equal(result.checked, true);
    assert.equal(result.stale, true);
    assert.equal(result.packageHead, headA);
    assert.equal(result.localHead, headB);
  });
});

test("Round 49 (D14): the file-derived HEAD wins over a conflicting knownHead", async () => {
  await withRepo(async ({ dir, head: headA }) => {
    const bundle = await createGitBundle({ cwd: dir, outDir: path.join(dir, ".wfa"), requestId: "req-r49-4" });
    const headB = await commitAll(dir, "second", { "c.txt": "second\n" });
    // The packager claims the current HEAD, but the bundle file itself is
    // at the old HEAD — what the provider will clone is the ground truth.
    await assert.rejects(
      () => checkCodeTaskPackageFreshness({ packageFile: bundle.file, knownHead: headB, cwd: dir }),
      (error) => error.code === "CODE_TASK_STALE_BASELINE",
    );
  });
});

// --- checkCodeTaskPackageFreshness: HEAD-less packages proceed unchanged ---

test("Round 49 (D14): a plain source zip with no .git proceeds unchecked", async () => {
  await withRepo(async ({ dir }) => {
    const archive = await archiveRepository({ cwd: dir, outDir: path.join(dir, ".wfa"), requestId: "req-r49-5" });
    assert.match(archive.file, /\.zip$/);
    const result = await checkCodeTaskPackageFreshness({ packageFile: archive.file, cwd: dir });
    assert.equal(result.checked, false);
    assert.equal(result.stale, false);
    assert.equal(result.packageHead, null);
  });
});

test("Round 49 (D14): a .txt package proceeds unchecked", async () => {
  await withRepo(async ({ dir, head }) => {
    const file = path.join(dir, "notes.txt");
    await writeFile(file, "plain text, no git ref\n", "utf8");
    const result = await checkCodeTaskPackageFreshness({ packageFile: file, cwd: dir });
    assert.equal(result.checked, false);
    assert.equal(result.stale, false);
    assert.equal(result.localHead, head);
  });
});

// --- checkCodeTaskPackageFreshness: knownHead covers the text bundle ---

test("Round 49 (D14): a knownHead older than the local HEAD is refused (text-bundle path)", async () => {
  await withRepo(async ({ dir, head: headA }) => {
    const file = path.join(dir, "repo-abc.txt");
    await writeFile(file, "This file concatenates 1 tracked source file(s)\n", "utf8");
    const headB = await commitAll(dir, "second", { "c.txt": "second\n" });
    await assert.rejects(
      () => checkCodeTaskPackageFreshness({ packageFile: file, knownHead: headA, cwd: dir }),
      (error) => {
        assert.equal(error.code, "CODE_TASK_STALE_BASELINE");
        assert.match(error.message, new RegExp(headA));
        assert.match(error.message, new RegExp(headB));
        return true;
      },
    );
    const fresh = await checkCodeTaskPackageFreshness({ packageFile: file, knownHead: headB, cwd: dir });
    assert.equal(fresh.checked, true);
    assert.equal(fresh.stale, false);
  });
});

// --- checkCodeTaskPackageFreshness: zip containing .git ---

async function writeGitZip(dir, name, headSha, { packed = false } = {}) {
  const entries = [
    { name: ".git/HEAD", data: Buffer.from("ref: refs/heads/main\n", "utf8") },
  ];
  if (packed) {
    entries.push({ name: ".git/packed-refs", data: Buffer.from(`# pack-refs with: peeled fully-peeled sorted\n${headSha} refs/heads/main\n`, "utf8") });
  } else {
    entries.push({ name: ".git/refs/heads/main", data: Buffer.from(`${headSha}\n`, "utf8") });
  }
  const file = path.join(dir, name);
  await writeFile(file, buildZip(entries));
  return file;
}

test("Round 49 (D14): a zip with .git/HEAD pointing at an old commit is refused; a matching one proceeds", async () => {
  await withRepo(async ({ dir, head: headA }) => {
    const staleZip = await writeGitZip(dir, "repo-old.zip", headA);
    const headB = await commitAll(dir, "second", { "c.txt": "second\n" });
    await assert.rejects(
      () => checkCodeTaskPackageFreshness({ packageFile: staleZip, cwd: dir }),
      (error) => error.code === "CODE_TASK_STALE_BASELINE",
    );
    const freshZip = await writeGitZip(dir, "repo-new.zip", headB);
    const result = await checkCodeTaskPackageFreshness({ packageFile: freshZip, cwd: dir });
    assert.equal(result.checked, true);
    assert.equal(result.stale, false);
    assert.equal(result.packageHead, headB);
  });
});

test("Round 49 (D14): a zip with .git/packed-refs resolves the branch HEAD", async () => {
  await withRepo(async ({ dir, head: headA }) => {
    const staleZip = await writeGitZip(dir, "repo-packed.zip", headA, { packed: true });
    await commitAll(dir, "second", { "c.txt": "second\n" });
    await assert.rejects(
      () => checkCodeTaskPackageFreshness({ packageFile: staleZip, cwd: dir }),
      (error) => error.code === "CODE_TASK_STALE_BASELINE",
    );
  });
});

// --- checkCodeTaskPackageFreshness: undeterminable sides proceed ---

test("Round 49 (D14): no git binary proceeds exactly as before (injectable runGit)", async () => {
  await withRepo(async ({ dir, head: headA }) => {
    const bundle = await createGitBundle({ cwd: dir, outDir: path.join(dir, ".wfa"), requestId: "req-r49-6" });
    await commitAll(dir, "second", { "c.txt": "second\n" });
    const missingGit = async () => {
      const error = new Error("spawn git ENOENT");
      error.code = "ENOENT";
      throw error;
    };
    const result = await checkCodeTaskPackageFreshness({ packageFile: bundle.file, cwd: dir, runGit: missingGit });
    assert.equal(result.checked, false);
    assert.equal(result.stale, false);
  });
});

test("Round 49 (D14): running outside a git repo proceeds (local HEAD undeterminable)", async () => {
  await withRepo(async ({ dir, head: headA }) => {
    const bundle = await createGitBundle({ cwd: dir, outDir: path.join(dir, ".wfa"), requestId: "req-r49-7" });
    const plain = await mkdtemp(path.join(os.tmpdir(), "wfa-r49-nogit-"));
    try {
      const result = await checkCodeTaskPackageFreshness({ packageFile: bundle.file, cwd: plain });
      assert.equal(result.checked, false);
      assert.equal(result.stale, false);
      assert.equal(result.packageHead, headA);
      assert.equal(result.localHead, null);
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });
});

// --- CLI wiring: cdp ask --code-task ---

const COMPLETED_ONE_OFF_TURN = {
  id: "turn-1",
  state: "completed",
  text: "the answer",
  reason: null,
  provider: "gemini",
  conversationId: null,
  conversationUrl: "https://gemini.google.com/app/one-off-1",
  sendCommittedAt: 123,
};

function mockCdpAskCodeTask({ turn, prepare }) {
  const record = { instanceId: "test", pid: 1, port: 1 };
  let captured = null;
  let createTurnCalls = 0;
  return {
    record,
    captured: () => captured,
    createTurnCalls: () => createTurnCalls,
    ensureBroker: async () => record,
    createTurn: async (_record, payload) => {
      createTurnCalls += 1;
      captured = payload;
      return { status: 202, json: { id: "turn-1", state: "queued" } };
    },
    waitForTurn: async () => turn,
    maybeRepoFallback: async () => ({ attempted: false }),
    stageCdpResponse: async () => ({ stageRoot: "/tmp/stage", manifestPath: "/tmp/stage/m.json", files: [] }),
    deleteOneOffConversation: async (args) => ({ status: "deleted", provider: args.provider, conversationUrl: args.conversationUrl }),
    prepareCodeTask: prepare,
    requestId: "req-r49-cli",
  };
}

function staleBundleArchive(bundle, headA) {
  return {
    archiveFile: bundle.file,
    archiveName: path.basename(bundle.file),
    stats: { refs: 2, commits: 1, bundleBytes: 1234, head: headA.slice(0, 12), branch: "main" },
    format: "bundle",
    head: headA,
    branch: "main",
    dirty: false,
    warnings: [],
    fallback: null,
  };
}

test("Round 49 (D14): cdp ask --code-task refuses a stale package before any turn is created", async () => {
  await withRepo(async ({ dir, head: headA }) => {
    const bundle = await createGitBundle({ cwd: dir, outDir: path.join(dir, ".wfa"), requestId: "req-r49-8" });
    await commitAll(dir, "second", { "c.txt": "second\n" });
    const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r49-cli-"));
    try {
      const deps = mockCdpAskCodeTask({
        turn: COMPLETED_ONE_OFF_TURN,
        prepare: async () => staleBundleArchive(bundle, headA),
      });
      const stderr = createMockStream();
      const res = await runCdpCommand(
        ["ask", "--provider", "gemini", "--prompt", "fix the bug", "--code-task", "--gemini-mode", "task", "--workspace", dir, "--json"],
        { home, stdout: createMockStream(), stderr, ...deps },
      );
      assert.equal(res.code, 1);
      assert.equal(res.error?.code, "CODE_TASK_STALE_BASELINE");
      assert.match(stderr.output, /CODE_TASK_STALE_BASELINE/);
      assert.equal(deps.createTurnCalls(), 0);
      assert.equal(deps.captured(), null);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

test("Round 49 (D14): cdp ask --code-task-allow-stale-baseline proceeds with the stale package", async () => {
  await withRepo(async ({ dir, head: headA }) => {
    const bundle = await createGitBundle({ cwd: dir, outDir: path.join(dir, ".wfa"), requestId: "req-r49-9" });
    await commitAll(dir, "second", { "c.txt": "second\n" });
    const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r49-cli-"));
    try {
      const deps = mockCdpAskCodeTask({
        turn: COMPLETED_ONE_OFF_TURN,
        prepare: async () => staleBundleArchive(bundle, headA),
      });
      const res = await runCdpCommand(
        ["ask", "--provider", "gemini", "--prompt", "fix the bug", "--code-task", "--gemini-mode", "task", "--code-task-allow-stale-baseline", "--workspace", dir, "--json"],
        { home, stdout: createMockStream(), stderr: createMockStream(), ...deps },
      );
      assert.equal(res.code, 0);
      assert.equal(deps.createTurnCalls(), 1);
      assert.deepEqual(deps.captured().files, [bundle.file]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

test("Round 49 (D14): cdp ask --code-task with a fresh package proceeds (real check, real packager output)", async () => {
  await withRepo(async ({ dir, head }) => {
    const bundle = await createGitBundle({ cwd: dir, outDir: path.join(dir, ".wfa"), requestId: "req-r49-10" });
    const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r49-cli-"));
    try {
      const deps = mockCdpAskCodeTask({
        turn: COMPLETED_ONE_OFF_TURN,
        prepare: async () => staleBundleArchive(bundle, head),
      });
      const res = await runCdpCommand(
        ["ask", "--provider", "gemini", "--prompt", "fix the bug", "--code-task", "--gemini-mode", "task", "--workspace", dir, "--json"],
        { home, stdout: createMockStream(), stderr: createMockStream(), ...deps },
      );
      assert.equal(res.code, 0);
      assert.equal(deps.createTurnCalls(), 1);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

// --- CLI wiring: broker ask --code-task ---

test("Round 49 (D14): broker ask --code-task refuses a stale package before the turn is created", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };
  const checkCalls = [];
  let createTurnCalls = 0;
  const res = await runBrokerCommand(
    ["ask", "--provider", "gemini", "--prompt", "fix the bug", "--code-task"],
    {
      stdout,
      stderr,
      ensureBroker: async () => mockRecord,
      createTurn: async () => {
        createTurnCalls += 1;
        return { status: 202, json: { id: "turn-abc", state: "accepted" } };
      },
      prepareCodeTask: async () => ({
        archiveFile: "/tmp/wfa-code-task-repo-abc.bundle",
        archiveName: "repo-abc.bundle",
        stats: { refs: 2, commits: 5, bundleBytes: 1234, head: "0123456789ab", branch: "main" },
        format: "bundle",
        head: "0123456789abcdef0123456789abcdef0123456789",
        branch: "main",
        dirty: false,
        warnings: [],
        fallback: null,
      }),
      checkCodeTaskPackageFreshness: async (args) => {
        checkCalls.push(args);
        throw new WfaError("CODE_TASK_STALE_BASELINE", "The attached code-task package repo-abc.bundle is at 0123456789abcdef0123456789abcdef0123456789 but this repository is at aaaabbbbccccddddeeeeffff0000111122223333.");
      },
    },
  );
  assert.equal(res.code, 2);
  assert.match(stderr.output, /CODE_TASK_STALE_BASELINE/);
  assert.equal(checkCalls.length, 1);
  assert.equal(checkCalls[0].packageFile, "/tmp/wfa-code-task-repo-abc.bundle");
  assert.equal(checkCalls[0].allowStale, false);
  assert.equal(createTurnCalls, 0);
});

test("Round 49 (D14): broker ask --code-task-allow-stale-baseline forwards allowStale and proceeds", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };
  const checkCalls = [];
  let createdPayload = null;
  const res = await runBrokerCommand(
    ["ask", "--provider", "gemini", "--prompt", "fix the bug", "--code-task", "--code-task-allow-stale-baseline"],
    {
      stdout,
      stderr,
      ensureBroker: async () => mockRecord,
      createTurn: async (_rec, payload) => {
        createdPayload = payload;
        return { status: 202, json: { id: "turn-abc", state: "accepted" } };
      },
      prepareCodeTask: async () => ({
        archiveFile: "/tmp/wfa-code-task-repo-abc.bundle",
        archiveName: "repo-abc.bundle",
        stats: { refs: 2, commits: 5, bundleBytes: 1234, head: "0123456789ab", branch: "main" },
        format: "bundle",
        head: "0123456789abcdef0123456789abcdef0123456789",
        branch: "main",
        dirty: false,
        warnings: [],
        fallback: null,
      }),
      checkCodeTaskPackageFreshness: async (args) => {
        checkCalls.push(args);
        return { packageHead: "0123456789abcdef0123456789abcdef0123456789", localHead: "aaaabbbbccccddddeeeeffff0000111122223333", stale: true, checked: true };
      },
    },
  );
  assert.equal(res.code, 0);
  assert.equal(checkCalls.length, 1);
  assert.equal(checkCalls[0].allowStale, true);
  assert.deepEqual(createdPayload.files, ["/tmp/wfa-code-task-repo-abc.bundle"]);
});
