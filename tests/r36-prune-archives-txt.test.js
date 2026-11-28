import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pruneArchives } from "../src/repository-archive.js";

// ---------------------------------------------------------------------------
// R36/item 4b — pruneArchives recognises .txt code packages by content,
// not only by minted filename.
//
// Round 17 only pruned .txt names the text bundler itself mints
// (<slug>-<15 hex>.txt). A bundle that was renamed (or copied under
// another name) was never pruned, so stale text packages accumulated in
// .wfa. The generator's header is distinctive — "This file concatenates
// N tracked source file(s) from this repository at HEAD ..." — so a
// .txt whose content starts with it is a bundle whatever its name is,
// while an unrelated .txt never starts with that sentence and is never
// touched. Only the first bytes are read.
// ---------------------------------------------------------------------------

const MARKER_TEXT =
  "This file concatenates 3 tracked source file(s) from this repository at HEAD abcdef012345 (branch muse). Each file starts with a header line of the form \"===== <path> =====\"; split the file on those header lines to recover the individual files.\n===== src/a.js =====\nconst a = 1;\n";

const OLD_MS = Date.now() - 60 * 60 * 1000;

async function makeDir(t, files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-r36-prune-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, content, mtimeMs] of files) {
    await writeFile(path.join(dir, name), content);
    await utimes(path.join(dir, name), new Date(mtimeMs), new Date(mtimeMs));
  }
  return dir;
}

test("R36/item 4b pruneArchives: renamed text bundle (content marker) is pruned, ordinary .txt is kept", async (t) => {
  const now = Date.now();
  const dir = await makeDir(t, [
    // Newest: kept by count.
    ["repo-abcdef012345678.txt", MARKER_TEXT, now],
    // Older than the 10-minute guard: prunable.
    ["wfaa-111111111111111.txt", MARKER_TEXT, OLD_MS],
    ["renamed-bundle.txt", MARKER_TEXT, OLD_MS],
    ["old.zip", "PK", OLD_MS],
    ["notes.txt", "meeting notes\nbuy milk\n", OLD_MS],
    ["active-brief.md", "# brief\n", OLD_MS],
  ]);
  await pruneArchives(dir, 1, now);
  const remaining = (await readdir(dir)).sort();
  assert.deepEqual(remaining, [
    "active-brief.md",
    "notes.txt",
    "repo-abcdef012345678.txt",
  ]);
});

test("R36/item 4b pruneArchives: marker later in the file does not count, recent bundles are kept", async (t) => {
  const now = Date.now();
  const dir = await makeDir(t, [
    ["fresh-abcdef012345678.txt", MARKER_TEXT, now],
    ["not-a-bundle.txt", `notes\n${MARKER_TEXT}`, OLD_MS],
    ["renamed-recent.txt", MARKER_TEXT, now],
  ]);
  await pruneArchives(dir, 0, now);
  const remaining = (await readdir(dir)).sort();
  assert.deepEqual(remaining, [
    "fresh-abcdef012345678.txt",
    "not-a-bundle.txt",
    "renamed-recent.txt",
  ]);
});
