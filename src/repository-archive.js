import { execFile } from "node:child_process";
import { promisify, TextDecoder } from "node:util";
import { lstat, mkdir, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import { WfaError } from "./errors.js";
import { scanSensitiveText } from "./bundle.js";
import { sha256, uuid } from "./util.js";
import { GIT_MAX_BUFFER, GIT_TIMEOUT_MS } from "./constants.js";
import { matchesExclude, selectionReason } from "./repo-select.js";

const exec = promisify(execFile);

const MAX_ENTRIES = 60000;
// The archive is an attachment, so the attachment ceiling is the real limit.
// Failing here names the actual problem; the upload would otherwise reject the
// file after the task was created.
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
// An archive younger than this may still be uploading. Pruning by count alone
// could delete the file a live task is about to send.
const PRUNE_MIN_AGE_MS = 10 * 60 * 1000;

async function git(cwd, ...args) {
  const { stdout } = await exec("git", args, {
    cwd,
    windowsHide: true,
    timeout: GIT_TIMEOUT_MS,
    encoding: "buffer",
    maxBuffer: GIT_MAX_BUFFER,
  });
  return Buffer.from(stdout).toString("utf8").trimEnd();
}

// The archive is a transport, not an exemption: the inline bundle's text is
// scanned for secrets, so its zipped equivalent is scanned here. Binary entries
// are skipped and reported as unscanned instead of silently passing.
function scanEntry(name, data) {
  if (data.includes(0)) return null;
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(data); } catch { return null; }
  return scanSensitiveText(text, name);
}

export async function collectTrackedSources({ cwd = process.cwd(), excludes = [] } = {}) {
  const root = await git(cwd, "rev-parse", "--show-toplevel").catch(() => null);
  if (!root) throw new WfaError("BUNDLE_REPO_NOT_GIT", "--bundle-repo requires a Git working tree. Use --file <path> instead.");
  const tracked = (await git(root, "ls-files", "-z", "--cached", "--exclude-standard")).split("\0").filter(Boolean);
  const skipped = [];
  const selected = [];

  for (const relative of tracked) {
    const label = relative.replace(/\\/g, "/");
    const reason = selectionReason(label)
      ?? (matchesExclude(label, excludes) ? "matched --exclude" : null);
    if (reason) skipped.push({ path: label, reason });
    else selected.push(relative);
  }
  return { root, selected, skipped };
}

// A fixed DOS stamp (1980-01-01 00:00) keeps the archive byte-identical for
// identical sources, so the file name can be derived from its content and one
// request can be replayed with the same request_id (see the intent hash in
// runner-orchestration.js). Entry mtimes carried no meaning for a reader.
const DOS_STAMP = { time: 0, day: 33 };

// Minimal ZIP writer: deflate each entry, fall back to store when compression
// does not pay off. No external binary (no `zip` on Windows) and no zip64,
// which is fine because the entry and size caps are well below the format
// limits.
export function buildZip(entries) {
  const local = [];
  const central = [];
  let offset = 0;
  const { time, day } = DOS_STAMP;
  for (const entry of entries) {
    const name = Buffer.from(entry.name.replace(/\\/g, "/"), "utf8");
    const checksum = crc32(entry.data);
    // Level 6 generally captures most of level 9's compression benefit at
    // substantially lower CPU cost; keep store fallback for incompressible data.
    const deflated = deflateRawSync(entry.data, { level: 6 });
    const stored = deflated.length >= entry.data.length;
    const payload = stored ? entry.data : deflated;
    const method = stored ? 0 : 8;

    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6); // UTF-8 names
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(day, 12);
    header.writeUInt32LE(checksum, 14);
    header.writeUInt32LE(payload.length, 18);
    header.writeUInt32LE(entry.data.length, 22);
    header.writeUInt16LE(name.length, 26);
    header.writeUInt16LE(0, 28);
    local.push(header, name, payload);

    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(0x0800, 8);
    directory.writeUInt16LE(method, 10);
    directory.writeUInt16LE(time, 12);
    directory.writeUInt16LE(day, 14);
    directory.writeUInt32LE(checksum, 16);
    directory.writeUInt32LE(payload.length, 20);
    directory.writeUInt32LE(entry.data.length, 24);
    directory.writeUInt16LE(name.length, 28);
    directory.writeUInt32LE(offset, 42);
    central.push(directory, name);

    offset += header.length + name.length + payload.length;
  }
  const directoryBytes = central.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directoryBytes, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

// Round 36, item 4b: a text bundle is recognisable by the header its
// generator writes, not only by its minted filename. A bundle that was
// renamed (or copied under another name) still starts with the same
// one-line summary, so the content marker catches it; an unrelated .txt
// never starts with that sentence, so it is never pruned. Only the
// first bytes are read — a bundle can be megabytes, and the marker is
// on the first line.
const TEXT_BUNDLE_HEAD_MARKER = "This file concatenates ";
const TEXT_BUNDLE_HEAD_BODY = " tracked source file(s) from this repository";

async function isTextBundleByContent(filePath) {
  let handle = null;
  try {
    handle = await open(filePath, "r");
    const buffer = Buffer.alloc(256);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const head = buffer.subarray(0, bytesRead).toString("utf8");
    return head.startsWith(TEXT_BUNDLE_HEAD_MARKER) && head.includes(TEXT_BUNDLE_HEAD_BODY);
  } catch {
    return false;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

export async function pruneArchives(directory, keep, now = Date.now()) {
  const names = await readdir(directory).catch(() => []);
  const archives = [];
  for (const name of names) {
    const isArchive = name.endsWith(".zip") || name.endsWith(".bundle");
    // Round 17: a text bundle is a code package too, but .txt is a
    // common extension and .wfa holds other files (e.g. active-brief.md),
    // so only prune names the text bundler itself mints:
    // <slug>-<15 hex>.txt — or, since round 36, a .txt whose content
    // carries the generator's header (a renamed bundle).
    let isTextBundle = /^[A-Za-z0-9._-]{1,4}-[0-9a-f]{15}\.txt$/.test(name);
    if (!isArchive && !isTextBundle && name.endsWith(".txt")) {
      isTextBundle = await isTextBundleByContent(path.join(directory, name));
    }
    if (!isArchive && !isTextBundle) continue;
    const info = await lstat(path.join(directory, name)).catch(() => null);
    if (info?.isFile()) archives.push({ name, mtime: info.mtimeMs });
  }
  archives.sort((a, b) => b.mtime - a.mtime);
  const stale = archives.slice(keep).filter((item) => now - item.mtime > PRUNE_MIN_AGE_MS);
  for (const item of stale) await rm(path.join(directory, item.name), { force: true }).catch(() => {});
}

// Shared by the zip archive and the round-17 text bundle: read the
// selected tracked sources off disk (prompt-mentioned files first so a
// size cap drops unrelated code), secret-scan the text entries, and
// report what was skipped. Callers differ only in how they pack the
// entries (zip vs one concatenated .txt), so selection, caps and scan
// live here once.
async function readSelectedSources({ root, selected, prompt = "",
  maxFileBytes = 1024 * 1024, maxTotalBytes = 64 * 1024 * 1024 } = {}) {
  const taskText = String(prompt);
  // Put the files the request names first so a size cap drops unrelated code
  // rather than the sources the task is about.
  const mentioned = [];
  const rest = [];
  for (const relative of selected) {
    const base = path.posix.basename(relative);
    if (taskText.includes(relative) || (base.length > 3 && taskText.includes(base))) mentioned.push(relative);
    else rest.push(relative);
  }
  const entries = [];
  const skipped = [];
  const secretFindings = [];
  let scannedFiles = 0;
  let totalBytes = 0;
  for (const relative of [...mentioned, ...rest]) {
    const absolute = path.resolve(root, relative);
    const info = await lstat(absolute).catch(() => null);
    if (!info?.isFile() || info.isSymbolicLink() || info.size > maxFileBytes) {
      skipped.push({ path: relative, reason: info?.isSymbolicLink() ? "symbolic link" : "not a regular file or file-size cap" });
      continue;
    }
    if (totalBytes + info.size > maxTotalBytes) {
      skipped.push({ path: relative, reason: "archive budget" });
      continue;
    }
    const data = await readFile(absolute).catch(() => null);
    if (!data) { skipped.push({ path: relative, reason: "unreadable" }); continue; }
    entries.push({ name: relative.replace(/\\/g, "/"), data });
    const scan = scanEntry(relative, data);
    if (scan) { secretFindings.push(...scan); scannedFiles += 1; }
    totalBytes += data.length;
    if (entries.length > MAX_ENTRIES) throw new WfaError("BUNDLE_REPO_TOO_LARGE", `--bundle-repo=zip selected more than ${MAX_ENTRIES} files. Narrow it with --file or --exclude.`);
  }
  return { entries, skipped, secretFindings, scannedFiles, totalBytes };
}

export async function archiveRepository({ cwd = process.cwd(), excludes = [], outDir, prompt = "",
  maxFileBytes = 1024 * 1024, maxTotalBytes = 64 * 1024 * 1024, keepArchives = 5, requestId = null } = {}) {
  const { root, selected, skipped } = await collectTrackedSources({ cwd, excludes });
  if (!selected.length) {
    throw new WfaError("BUNDLE_REPO_EMPTY", "--bundle-repo=zip found no eligible tracked files. Select paths with --file or adjust --exclude.");
  }
  const read = await readSelectedSources({ root, selected, prompt, maxFileBytes, maxTotalBytes });
  skipped.push(...read.skipped);
  const entries = read.entries;
  const secretFindings = read.secretFindings;
  const scannedFiles = read.scannedFiles;
  const totalBytes = read.totalBytes;
  if (!entries.length) {
    throw new WfaError("BUNDLE_REPO_EMPTY", "--bundle-repo=zip found no readable tracked files. Select paths with --file or adjust --exclude.");
  }
  const zip = buildZip(entries);
  if (zip.length > MAX_ARCHIVE_BYTES) {
    throw new WfaError("BUNDLE_REPO_TOO_LARGE", `--bundle-repo=zip produced an archive of ${(zip.length / 1024 / 1024).toFixed(1)} MiB, over the 50 MiB attachment limit. Narrow it with --exclude or --file.`);
  }
  const directory = outDir ?? path.join(process.cwd(), ".wfa");
  await mkdir(directory, { recursive: true });
  // Keep the stem at 20 characters or fewer. ask-bridge confirms an attachment
  // by matching the whole filename against the page text, and Gemini truncates
  // the attachment label past that point, so a timestamped name is uploaded and
  // then reported as never attached 50 s later (docs/known-issues.md U1). The
  // content hash makes a replay with the same request_id reuse one path; the
  // random half keeps two independent requests from colliding, which a pure
  // content hash did whenever the same repository was archived twice.
  const slug = (path.basename(root).replace(/[^A-Za-z0-9._-]/g, "_") || "repo").slice(0, 4);
  const file = path.join(directory, `${slug}-${sha256(`${sha256(zip)}:${requestId ?? uuid()}`).slice(0, 15)}.zip`);
  if (!(await lstat(file).catch(() => null))?.isFile()) await writeFile(file, zip);
  await pruneArchives(directory, keepArchives);
  return {
    file,
    secretFindings,
    scannedFiles,
    stats: {
      files: entries.length,
      listed: selected.length,
      sourceBytes: totalBytes,
      archiveBytes: zip.length,
      ratio: totalBytes ? Number((zip.length / totalBytes).toFixed(3)) : 1,
      skipped: skipped.length,
    },
    skipped,
  };
}

// Round 17, item 1 — a single concatenated text file for --code-task.
//
// ChatGPT's web uploader rejects both .bundle and .zip attachments at
// attach (live verification 2026-11-28, REPORT-4f8f8db5.md: 2/2
// ATTACH_UPLOAD_FAILED each), while the same input attaches .txt fine
// (D3, 3/3). So ChatGPT now gets the tracked sources as one .txt: every
// file under a `===== <path> =====` header, sorted by path, with a
// one-line summary up front (file count, HEAD/branch). The provider
// splits on the headers and writes the files out under their paths —
// no clone, no unzip. Selection, caps and secret scanning are the same
// readSelectedSources the zip uses; only the packing differs. Binary
// entries cannot be concatenated as text, so they are skipped and named
// instead of embedded (the zip keeps them). Over 5 MiB the bundle is
// still produced whole, with a warning naming its size and file count —
// never silently truncated. The 50 MiB attachment ceiling still applies.
const TEXT_BUNDLE_WARN_BYTES = 5 * 1024 * 1024;

export async function createTextBundle({ cwd = process.cwd(), excludes = [], outDir, prompt = "",
  maxFileBytes = 1024 * 1024, maxTotalBytes = 64 * 1024 * 1024, keepArchives = 5, requestId = null } = {}) {
  const { root, selected, skipped } = await collectTrackedSources({ cwd, excludes });
  if (!selected.length) {
    throw new WfaError("BUNDLE_REPO_EMPTY", "--code-task=text found no eligible tracked files. Select paths with --file or adjust --exclude.");
  }
  const read = await readSelectedSources({ root, selected, prompt, maxFileBytes, maxTotalBytes });
  skipped.push(...read.skipped);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const textEntries = [];
  for (const entry of read.entries) {
    let text = null;
    try { text = decoder.decode(entry.data); } catch { text = null; }
    if (text === null) {
      skipped.push({ path: entry.name, reason: "binary file (not included in the text bundle)" });
      continue;
    }
    textEntries.push({ name: entry.name, text });
  }
  if (!textEntries.length) {
    throw new WfaError("BUNDLE_REPO_EMPTY", "--code-task=text found no readable text files. Select paths with --file or adjust --exclude.");
  }
  textEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const head = await git(root, "rev-parse", "HEAD").catch(() => null);
  const branch = await git(root, "rev-parse", "--abbrev-ref", "HEAD").catch(() => "HEAD");
  const status = await git(root, "status", "--porcelain", "--untracked-files=no").catch(() => "");
  const dirty = status.trim().length > 0;
  const headRef = head
    ? `HEAD ${head.slice(0, 12)}${branch && branch !== "HEAD" ? ` (branch ${branch})` : ""}`
    : "HEAD unknown";
  const header = `This file concatenates ${textEntries.length} tracked source file(s) from this repository at ${headRef}${dirty ? "; the working tree had uncommitted changes when it was packed, so the contents may differ from that commit" : ""}. Each file starts with a header line of the form "===== <path> ====="; split the file on those header lines to recover the individual files.`;
  const parts = [header, ""];
  for (const entry of textEntries) {
    parts.push(`===== ${entry.name} =====`);
    parts.push(entry.text.endsWith("\n") ? entry.text : `${entry.text}\n`);
  }
  const text = parts.join("\n");
  const textBytes = Buffer.byteLength(text, "utf8");
  if (textBytes > MAX_ARCHIVE_BYTES) {
    throw new WfaError("BUNDLE_REPO_TOO_LARGE", `--code-task text bundle is ${(textBytes / 1024 / 1024).toFixed(1)} MiB, over the 50 MiB attachment limit. Use --code-task-format zip instead.`);
  }
  const sourceBytes = textEntries.reduce((sum, entry) => sum + Buffer.byteLength(entry.text, "utf8"), 0);
  const warnings = textBytes > TEXT_BUNDLE_WARN_BYTES
    ? [`The text bundle is ${(textBytes / 1024 / 1024).toFixed(1)} MiB (${textEntries.length} files), over the 5 MiB guideline; it is still attached whole — if the provider cannot read it, narrow it with --exclude or --file.`]
    : [];
  const directory = outDir ?? path.join(process.cwd(), ".wfa");
  await mkdir(directory, { recursive: true });
  const slug = (path.basename(root).replace(/[^A-Za-z0-9._-]/g, "_") || "repo").slice(0, 4);
  const file = path.join(directory, `${slug}-${sha256(`${sha256(text)}:${requestId ?? uuid()}`).slice(0, 15)}.txt`);
  if (!(await lstat(file).catch(() => null))?.isFile()) await writeFile(file, text);
  await pruneArchives(directory, keepArchives);
  return {
    file,
    secretFindings: read.secretFindings,
    scannedFiles: read.scannedFiles,
    head,
    branch,
    dirty,
    warnings,
    stats: {
      files: textEntries.length,
      listed: selected.length,
      sourceBytes,
      textBytes,
      skipped: skipped.length,
    },
    skipped,
  };
}

// Round 15, item 4 — a real git bundle for --code-task.
//
// `git bundle create --all` packs the full committed history, so a provider
// with git (ChatGPT, verified in docs/provider-capabilities.md) can build
// its own clone from the file with `git clone <bundle> <dir>` — no network
// and no GitHub access needed. Unlike the tracked-sources zip it holds
// committed history only: uncommitted changes are NOT in the bundle, so a
// dirty tree is reported as a warning instead of silently dropped. The
// bundle is verified (`git bundle verify`) before it is returned, and a
// partial file is removed on any failure. `runGit` is injectable so tests
// can simulate a missing git binary (ENOENT) without touching the PATH.
async function runBundleGit(runGit, cwd, ...args) {
  try {
    return await runGit(cwd, ...args);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new WfaError("GIT_UNAVAILABLE", "git is not available in this environment, so no git bundle can be created.");
    }
    throw error;
  }
}

export async function createGitBundle({ cwd = process.cwd(), outDir, requestId = null, runGit = git } = {}) {
  let root;
  try {
    root = await runBundleGit(runGit, cwd, "rev-parse", "--show-toplevel");
  } catch (error) {
    if (error instanceof WfaError) throw error;
    throw new WfaError("BUNDLE_REPO_NOT_GIT", "--code-task requires a Git working tree. Use --file <path> instead.");
  }
  if (!root) {
    throw new WfaError("BUNDLE_REPO_NOT_GIT", "--code-task requires a Git working tree. Use --file <path> instead.");
  }
  let head;
  try {
    head = await runBundleGit(runGit, root, "rev-parse", "HEAD");
  } catch (error) {
    if (error instanceof WfaError) throw error;
    throw new WfaError("GIT_BUNDLE_FAILED", `git bundle cannot be created: the repository has no commits yet (${error?.message || String(error)}).`);
  }
  const branch = await runBundleGit(runGit, root, "rev-parse", "--abbrev-ref", "HEAD").catch(() => "HEAD");
  const refsList = await runBundleGit(runGit, root, "for-each-ref", "--format=%(objectname) %(refname)").catch(() => "");
  const refs = refsList ? refsList.split("\n").filter(Boolean).length : 0;
  const commits = Number.parseInt(await runBundleGit(runGit, root, "rev-list", "--count", "--all").catch(() => "0"), 10) || 0;
  // Untracked files are not in the bundle either, but neither are they in
  // the tracked-sources zip — only tracked modifications count as dirty
  // here, matching what the provider would otherwise expect to see.
  const status = await runBundleGit(runGit, root, "status", "--porcelain", "--untracked-files=no").catch(() => "");
  const dirty = status.trim().length > 0;
  const directory = outDir ?? path.join(process.cwd(), ".wfa");
  await mkdir(directory, { recursive: true });
  // The name is a function of the packed refs + request id, so a replay
  // with the same request id reuses one path (like the zip's content hash)
  // while a new commit or ref movement mints a new file.
  const slug = (path.basename(root).replace(/[^A-Za-z0-9._-]/g, "_") || "repo").slice(0, 4);
  const file = path.join(directory, `${slug}-${sha256(`${head}:${sha256(refsList)}:${requestId ?? uuid()}`).slice(0, 15)}.bundle`);
  try {
    await runBundleGit(runGit, root, "bundle", "create", file, "--all");
  } catch (error) {
    await rm(file, { force: true }).catch(() => {});
    if (error instanceof WfaError) throw error;
    throw new WfaError("GIT_BUNDLE_FAILED", `git bundle create failed: ${error?.message || String(error)}`);
  }
  try {
    await runBundleGit(runGit, root, "bundle", "verify", file);
  } catch (error) {
    await rm(file, { force: true }).catch(() => {});
    if (error instanceof WfaError) throw error;
    throw new WfaError("GIT_BUNDLE_FAILED", `git bundle verify failed for ${path.basename(file)}: ${error?.message || String(error)}`);
  }
  const info = await lstat(file).catch(() => null);
  const bundleBytes = info?.size ?? 0;
  if (bundleBytes > MAX_ARCHIVE_BYTES) {
    await rm(file, { force: true }).catch(() => {});
    throw new WfaError("BUNDLE_REPO_TOO_LARGE", `--code-task git bundle is ${(bundleBytes / 1024 / 1024).toFixed(1)} MiB, over the 50 MiB attachment limit. Use --code-task-format zip instead.`);
  }
  await pruneArchives(directory, 5);
  const warnings = dirty
    ? [`The working tree has uncommitted changes; they are NOT in the git bundle, which holds the committed history at ${head.slice(0, 12)} only.`]
    : [];
  return {
    file,
    head,
    branch,
    dirty,
    warnings,
    stats: { refs, commits, bundleBytes, head: head.slice(0, 12), branch },
  };
}

// Round 49 (D14) — code-task package freshness.
//
// The attached package IS the provider's code baseline: ChatGPT's sandbox
// cannot clone (no github.com resolution) and Gemini Chat cannot read
// GitHub at all, so a GitHub URL + commit gives the provider nothing
// usable. If the package predates the local HEAD, the provider patches
// against the old HEAD and the patch conflicts. The check runs ONLY on a
// package actually attached via --code-task: a follow-up turn with no
// --code-task is pure discussion or confirmation and must NOT trigger a
// re-bundle or an upload — the decision to attach a (fresh) package stays
// with the caller, and no auto-attach / auto-refresh exists anywhere in
// this path. When a HEAD cannot be determined on either side (plain
// source zip / .txt package with no .git, or wfa run outside a git repo,
// or no git binary), the turn proceeds exactly as before — no new
// behaviour, no new failure. `runGit` is injectable so tests can simulate
// a missing git binary (ENOENT) without touching the PATH.

const SHA40_RE = /^[0-9a-f]{40}$/i;

// Minimal ZIP reader: find one entry by name and return its raw bytes.
// Only the plain end-of-central-directory form is supported (the writer
// in this file never emits zip64, and neither does a small repo zip); an
// unreadable entry is undeterminable, never an error.
async function readZipEntry(filePath, wantedName) {
  const data = await readFile(filePath).catch(() => null);
  if (!data) return null;
  let eocd = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65557); i -= 1) {
    if (data.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) return null;
  const count = data.readUInt16LE(eocd + 10);
  let offset = data.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n += 1) {
    if (offset + 46 > data.length || data.readUInt32LE(offset) !== 0x02014b50) return null;
    const method = data.readUInt16LE(offset + 10);
    const compressedSize = data.readUInt32LE(offset + 20);
    const nameLen = data.readUInt16LE(offset + 28);
    const extraLen = data.readUInt16LE(offset + 30);
    const commentLen = data.readUInt16LE(offset + 32);
    const localOffset = data.readUInt32LE(offset + 42);
    const name = data.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
    if (name === wantedName) {
      if (localOffset + 30 > data.length || data.readUInt32LE(localOffset) !== 0x04034b50) return null;
      const start = localOffset + 30 + data.readUInt16LE(localOffset + 26) + data.readUInt16LE(localOffset + 28);
      const payload = data.subarray(start, start + compressedSize);
      if (method === 0) return Buffer.from(payload);
      if (method === 8) {
        try { return inflateRawSync(payload); } catch { return null; }
      }
      return null;
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

async function bundleHead(filePath, runGit, cwd) {
  const out = await runGit(cwd, "bundle", "list-heads", filePath);
  const refs = [];
  for (const line of String(out).split("\n")) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (!SHA40_RE.test(sha ?? "")) continue;
    if (ref === "HEAD") return sha.toLowerCase();
    refs.push(sha.toLowerCase());
  }
  // Round 51 (D14): delivery bundles are created with
  // `git bundle create <file> <tag>` and carry a single tag ref and NO
  // HEAD ref, so a HEAD-only match returns null and the freshness check
  // silently skips. A single ref is unambiguous — it IS the packaged
  // commit — so use it. Multiple refs with no HEAD are ambiguous: picking
  // one would silently guess the baseline, so the HEAD stays
  // undeterminable and the turn proceeds exactly as before (the round-49
  // undeterminable rule).
  if (refs.length === 1) return refs[0];
  return null;
}

async function zipGitHead(filePath) {
  const headEntry = await readZipEntry(filePath, ".git/HEAD");
  if (!headEntry) return null;
  const headText = headEntry.toString("utf8").trim();
  if (SHA40_RE.test(headText)) return headText.toLowerCase();
  const refMatch = /^ref:\s*(\S+)$/.exec(headText);
  if (!refMatch) return null;
  const ref = refMatch[1];
  const loose = await readZipEntry(filePath, `.git/${ref}`);
  if (loose) {
    const sha = loose.toString("utf8").trim();
    if (SHA40_RE.test(sha)) return sha.toLowerCase();
  }
  const packed = await readZipEntry(filePath, ".git/packed-refs");
  if (packed) {
    for (const line of packed.toString("utf8").split("\n")) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const [sha, name] = line.trim().split(/\s+/);
      if (name === ref && SHA40_RE.test(sha ?? "")) return sha.toLowerCase();
    }
  }
  return null;
}

async function packageHeadFromFile(filePath, runGit, cwd) {
  const lower = String(filePath).toLowerCase();
  if (lower.endsWith(".bundle")) {
    try { return await bundleHead(filePath, runGit, cwd); } catch { return null; }
  }
  if (lower.endsWith(".zip")) {
    try { return await zipGitHead(filePath); } catch { return null; }
  }
  return null;
}

// Fail closed by default when the attached --code-task package is older
// than the local HEAD. Returns { packageHead, localHead, stale, checked }:
// checked is false when a HEAD could not be determined on either side and
// the turn proceeds unchanged. The file-derived HEAD wins over knownHead
// (what the provider will actually clone is the ground truth); knownHead
// covers formats that carry no git ref in the file itself (the text
// bundle). Throws CODE_TASK_STALE_BASELINE on mismatch unless allowStale.
export async function checkCodeTaskPackageFreshness({ packageFile, knownHead = null, cwd = process.cwd(), allowStale = false, runGit = git } = {}) {
  let packageHead = await packageHeadFromFile(packageFile, runGit, cwd);
  if (!packageHead && typeof knownHead === "string" && SHA40_RE.test(knownHead.trim())) {
    packageHead = knownHead.trim().toLowerCase();
  }
  let localHead = null;
  try {
    const out = await runGit(cwd, "rev-parse", "HEAD");
    const sha = String(out).trim();
    if (SHA40_RE.test(sha)) localHead = sha.toLowerCase();
  } catch { localHead = null; }
  if (!packageHead || !localHead) return { packageHead, localHead, stale: false, checked: false };
  if (packageHead === localHead) return { packageHead, localHead, stale: false, checked: true };
  if (allowStale) return { packageHead, localHead, stale: true, checked: true };
  throw new WfaError("CODE_TASK_STALE_BASELINE",
    `The attached code-task package ${path.basename(packageFile)} is at ${packageHead} but this repository is at ${localHead}. The provider would patch against a stale baseline and the patch may conflict. Attach a fresh package at ${localHead} or pass --code-task-allow-stale-baseline to proceed anyway.`);
}

// F8 — probe whether the attached-archive fallback transport is available,
// without building the zip. A fallback retry must know this before it
// decides: archiving a non-Git directory, or one with no eligible tracked
// files, cannot carry the sources.
export async function probeArchiveFallback({ cwd = process.cwd(), excludes = [] } = {}) {
  try {
    const { root, selected, skipped } = await collectTrackedSources({ cwd, excludes });
    if (!selected.length) {
      return { available: false, transport: "zip", root, files: 0,
        reason: "No eligible tracked files to archive." };
    }
    return { available: true, transport: "zip", root, files: selected.length,
      skipped: skipped.length, reason: null };
  } catch (error) {
    if (error instanceof WfaError) {
      return { available: false, transport: "zip", files: 0, reason: error.message };
    }
    throw error;
  }
}

export function repositoryArchiveBlock(archive, repository) {
  const name = path.basename(archive.file);
  const commit = repository?.commit ? ` at commit ${repository.commit}` : "";
  const branch = repository?.branch ? ` (branch ${repository.branch})` : "";
  // The archive is packed from the working tree, not from the commit object.
  // Saying only "at commit X" would let the provider treat uncommitted work as
  // the pushed state, which is the same mistake the repository reference warns
  // about.
  const dirty = repository?.dirty
    ? ` The working tree had uncommitted changes when it was packed (${repository.dirtyFiles?.length ?? "some"} file(s)), so individual files may differ from that commit.`
    : "";
  return [
    "REPOSITORY ARCHIVE",
    `The attached file ${name} is a zip of this repository's tracked sources${commit}${branch}.${dirty}`,
    `It holds ${archive.stats.files} file(s), ${archive.stats.sourceBytes} bytes uncompressed. Paths inside the archive are repository-relative.`,
    "Extract it and read the files you need from there. Do not wait for pasted files and do not try to fetch the repository over the network.",
    "If a path you need is missing from the archive, name that exact path instead of guessing what it contains.",
    "END REPOSITORY ARCHIVE",
  ].join("\n");
}
