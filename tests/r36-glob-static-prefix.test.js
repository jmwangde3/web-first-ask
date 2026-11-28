import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expandAttachmentInputs, staticGlobPrefix } from "../src/attachments.js";

// ---------------------------------------------------------------------------
// R36/item 7 (P1-10): the glob branch of expandAttachmentInputs walked the
// whole repository root for every glob, even when the pattern can only
// match under one directory (`src/docs/**/*.md`). The fix walks from the
// glob's static prefix (the leading segments before the first `*?{`)
// instead. Match semantics are unchanged — matchesPattern still sees
// root-relative paths — so the integration tests below assert the same
// match sets as before; the pruning itself is pinned by the
// staticGlobPrefix unit tests (the walk root is derived from it).
// ---------------------------------------------------------------------------

test("R36/item 7 staticGlobPrefix: leading segments before the first glob character", () => {
  assert.equal(staticGlobPrefix("src/docs/**/*.md"), "src/docs");
  assert.equal(staticGlobPrefix("src/**/*.md"), "src");
  assert.equal(staticGlobPrefix("src/docs/a*.md"), "src/docs");
  assert.equal(staticGlobPrefix("a/b/c?.png"), "a/b");
  assert.equal(staticGlobPrefix("*.png"), "");
  assert.equal(staticGlobPrefix("**/*.md"), "");
  assert.equal(staticGlobPrefix("{a,b}/x.png"), "");
  assert.equal(staticGlobPrefix("./src/*.md"), "src");
  assert.equal(staticGlobPrefix("src\\docs\\*.md"), "src/docs");
  assert.equal(staticGlobPrefix("src/docs"), "src/docs");
});

async function makeTree() {
  const root = await mkdtemp(path.join(os.tmpdir(), "wfa-r36-glob-"));
  await mkdir(path.join(root, "src", "docs", "nested"), { recursive: true });
  await mkdir(path.join(root, "src", "other"), { recursive: true });
  await mkdir(path.join(root, "other"), { recursive: true });
  await mkdir(path.join(root, "node_modules", "pkg"), { recursive: true });
  await writeFile(path.join(root, "src", "docs", "a.md"), "a\n");
  await writeFile(path.join(root, "src", "docs", "b.md"), "b\n");
  await writeFile(path.join(root, "src", "docs", "nested", "c.md"), "c\n");
  await writeFile(path.join(root, "src", "other", "d.md"), "d\n");
  await writeFile(path.join(root, "other", "e.md"), "e\n");
  await writeFile(path.join(root, "top.md"), "top\n");
  await writeFile(path.join(root, "node_modules", "pkg", "index.js"), "ignored\n");
  return root;
}

function rels(result, root) {
  return result.files.map((item) => path.relative(root, item).replaceAll("\\", "/")).sort();
}

test("R36/item 7: prefixed glob matches only under its prefix", async () => {
  const root = await makeTree();
  try {
    const result = await expandAttachmentInputs({ files: ["src/docs/*.md"], cwd: root });
    assert.deepEqual(rels(result, root), ["src/docs/a.md", "src/docs/b.md"]);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("R36/item 7: ** under a prefix still recurses below it", async () => {
  const root = await makeTree();
  try {
    const result = await expandAttachmentInputs({ files: ["src/docs/**/*.md"], cwd: root });
    assert.deepEqual(rels(result, root), ["src/docs/a.md", "src/docs/b.md", "src/docs/nested/c.md"]);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("R36/item 7: several globs with different prefixes resolve in one call", async () => {
  const root = await makeTree();
  try {
    const result = await expandAttachmentInputs({ files: ["src/docs/*.md", "other/*.md"], cwd: root });
    assert.deepEqual(rels(result, root), ["other/e.md", "src/docs/a.md", "src/docs/b.md"]);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("R36/item 7: unprefixed glob still walks the root (basename match)", async () => {
  const root = await makeTree();
  try {
    const result = await expandAttachmentInputs({ files: ["*.md"], cwd: root });
    assert.deepEqual(rels(result, root), [
      "other/e.md", "src/docs/a.md", "src/docs/b.md",
      "src/docs/nested/c.md", "src/other/d.md", "top.md",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("R36/item 7: missing prefix matches nothing (ATTACHMENT_GLOB_EMPTY)", async () => {
  const root = await makeTree();
  try {
    await assert.rejects(
      () => expandAttachmentInputs({ files: ["missing/*.md"], cwd: root }),
      { code: "ATTACHMENT_GLOB_EMPTY" },
    );
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("R36/item 7: prefix inside an ignored directory matches nothing, as before", async () => {
  const root = await makeTree();
  try {
    await assert.rejects(
      () => expandAttachmentInputs({ files: ["node_modules/**/*.js"], cwd: root }),
      { code: "ATTACHMENT_GLOB_EMPTY" },
    );
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("R36/item 7: prefix escaping the root matches nothing, as before", async () => {
  const root = await makeTree();
  try {
    await assert.rejects(
      () => expandAttachmentInputs({ files: ["../*.md"], cwd: root }),
      { code: "ATTACHMENT_GLOB_EMPTY" },
    );
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
