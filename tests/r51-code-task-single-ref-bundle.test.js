import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { checkCodeTaskPackageFreshness } from "../src/repository-archive.js";

const execFileAsync = promisify(execFile);

async function git(cwd, ...args) {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

async function makeRepo(files = { "a.txt": "hello\n", "src/b.js": "export const x = 1;\n" }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-r51-repo-"));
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

// A delivery bundle: `git bundle create <file> <tag>` carries a single tag
// ref and NO HEAD ref. This is the exact format the round-50 live
// verification caught `bundleHead()` missing — round-49 fixtures only ever
// used `createGitBundle` (`--all`), which always includes a HEAD ref.
async function createSingleTagBundle(dir, tag, fileName) {
  await git(dir, "tag", tag);
  const file = path.join(dir, fileName);
  await execFileAsync("git", ["bundle", "create", file, tag], { cwd: dir });
  const heads = await execFileAsync("git", ["bundle", "list-heads", file], { cwd: dir });
  assert.doesNotMatch(heads.stdout, /(^|\s)HEAD(\s|$)/, "fixture must have no HEAD ref");
  return file;
}

// --- checkCodeTaskPackageFreshness: single-tag-ref bundle, no HEAD ---

test("Round 51 (D14): a single-tag bundle older than the local HEAD is refused and the error names both HEADs", async () => {
  await withRepo(async ({ dir, head: headA }) => {
    const bundle = await createSingleTagBundle(dir, "tmp-r51-old", "old.bundle");
    const headB = await commitAll(dir, "second", { "c.txt": "second\n" });
    assert.notEqual(headA, headB);
    await assert.rejects(
      () => checkCodeTaskPackageFreshness({ packageFile: bundle, cwd: dir }),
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

test("Round 51 (D14): a single-tag bundle at the current HEAD proceeds checked", async () => {
  await withRepo(async ({ dir, head }) => {
    const bundle = await createSingleTagBundle(dir, "tmp-r51-fresh", "fresh.bundle");
    const result = await checkCodeTaskPackageFreshness({ packageFile: bundle, cwd: dir });
    assert.equal(result.checked, true);
    assert.equal(result.stale, false);
    assert.equal(result.packageHead, head);
    assert.equal(result.localHead, head);
  });
});

test("Round 51 (D14): a single-tag bundle with the escape flag proceeds and reports stale", async () => {
  await withRepo(async ({ dir, head: headA }) => {
    const bundle = await createSingleTagBundle(dir, "tmp-r51-escape", "escape.bundle");
    const headB = await commitAll(dir, "second", { "c.txt": "second\n" });
    const result = await checkCodeTaskPackageFreshness({ packageFile: bundle, cwd: dir, allowStale: true });
    assert.equal(result.checked, true);
    assert.equal(result.stale, true);
    assert.equal(result.packageHead, headA);
    assert.equal(result.localHead, headB);
  });
});

test("Round 51 (D14): a multi-ref bundle with no HEAD is undeterminable and proceeds unchecked", async () => {
  await withRepo(async ({ dir, head: headA }) => {
    await git(dir, "tag", "tmp-r51-first");
    const headB = await commitAll(dir, "second", { "c.txt": "second\n" });
    await git(dir, "tag", "tmp-r51-second");
    const file = path.join(dir, "multi.bundle");
    await execFileAsync("git", ["bundle", "create", file, "tmp-r51-first", "tmp-r51-second"], { cwd: dir });
    const heads = await execFileAsync("git", ["bundle", "list-heads", file], { cwd: dir });
    assert.doesNotMatch(heads.stdout, /(^|\s)HEAD(\s|$)/, "fixture must have no HEAD ref");
    assert.match(heads.stdout, /refs\/tags\/tmp-r51-first/);
    assert.match(heads.stdout, /refs\/tags\/tmp-r51-second/);
    // Two refs, no HEAD: picking one would silently guess the baseline.
    const result = await checkCodeTaskPackageFreshness({ packageFile: file, cwd: dir });
    assert.equal(result.checked, false);
    assert.equal(result.stale, false);
    assert.equal(result.packageHead, null);
    assert.equal(result.localHead, headB);
    assert.notEqual(headA, headB);
  });
});
