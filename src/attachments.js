import { lstat, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { WfaError } from "./errors.js";
import { DIRECTORY_FILE_EXTENSIONS, TEXT_SOURCE_EXTENSIONS } from "./repo-select.js";

const IMAGE_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".avif",
]);

const DEFAULT_IGNORED_DIRS = new Set([
  ".git", ".wfa", "node_modules", ".next", ".nuxt", ".turbo",
  "coverage", "dist", "build", "out", "target", "tmp", ".venv", "venv",
  ".cache", ".pytest_cache", ".mypy_cache", "__pycache__",
]);

const SENSITIVE_BASENAMES = new Set([
  ".env", ".env.local", ".env.production", "id_rsa", "id_ed25519",
  "credentials", "secrets.json", "service-account.json",
]);
const SENSITIVE_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".keystore"]);

function normalizePattern(value) {
  return String(value).replaceAll("\\", "/").replace(/^\.\//, "");
}

function globToRegExp(pattern) {
  const value = normalizePattern(pattern);
  let source = "^";
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    if (char === "*" && value[i + 1] === "*") {
      i += 1;
      if (value[i + 1] === "/") {
        i += 1;
        source += "(?:.*/)?";
      } else {
        source += ".*";
      }
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else if (char === "{") {
      const end = value.indexOf("}", i + 1);
      if (end > i) {
        const choices = value.slice(i + 1, end).split(",").map((part) => part.replace(/[|\\{}()[\]^$+?.]/g, "\\$&"));
        source += `(?:${choices.join("|")})`;
        i = end;
      } else {
        source += "\\{";
      }
    } else {
      source += char.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
    }
  }
  return new RegExp(`${source}$`, "i");
}

function compilePattern(pattern) {
  const candidate = normalizePattern(pattern);
  return { candidate, matcher: globToRegExp(candidate) };
}

function matchesPattern(relativePath, compiled) {
  const normalized = normalizePattern(relativePath);
  if (compiled.matcher.test(normalized)) return true;
  if (!compiled.candidate.includes("/")) {
    return compiled.matcher.test(path.posix.basename(normalized));
  }
  return false;
}

// Round 36, item 7 (P1-10): a glob like `src/docs/**/*.md` used to walk
// the whole repository root even though only `src/docs/` can ever match
// it. The static prefix is the run of leading path segments before the
// first glob character (`*?{`); walking from it keeps the match
// semantics — matchesPattern still sees root-relative paths — while
// skipping unrelated trees. An empty prefix means "walk the root, as
// before" (patterns like `*.png`, `**/*.md`, `{a,b}/x.png`).
export function staticGlobPrefix(pattern) {
  const value = normalizePattern(pattern);
  const prefix = [];
  for (const segment of value.split("/")) {
    if (/[*?{]/.test(segment)) break;
    prefix.push(segment);
  }
  return prefix.join("/");
}

function isSensitiveName(filePath) {
  const base = path.basename(filePath).toLowerCase();
  const ext = path.extname(base);
  return base.startsWith(".env") || SENSITIVE_BASENAMES.has(base)
    || SENSITIVE_EXTENSIONS.has(ext) || base === ".npmrc" || base === ".pypirc" || base === ".netrc";
}

function isDirectoryAttachment(filePath) {
  if (isSensitiveName(filePath)) return false;
  const ext = path.extname(filePath).toLowerCase();
  return IMAGE_EXTENSIONS.has(ext) || DIRECTORY_FILE_EXTENSIONS.has(ext);
}

async function walkDirectory(directory, root, results, counter) {
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    counter.visited += 1;
    if (counter.visited > 100000) {
      throw new WfaError("ATTACHMENT_SCAN_LIMIT", "Directory scan exceeded 100,000 entries. Narrow the directory or add --exclude patterns.");
    }
    const absolute = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (DEFAULT_IGNORED_DIRS.has(entry.name.toLowerCase())) continue;
      await walkDirectory(absolute, root, results, counter);
    } else if (entry.isFile() && isDirectoryAttachment(absolute)) {
      results.push(absolute);
    }
  }
}

function classifyFile(filePath, target) {
  const ext = path.extname(filePath).toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) target.images.push(filePath);
  else target.files.push(filePath);
}

export async function expandAttachmentInputs({
  files = [],
  images = [],
  excludes = [],
  cwd = process.cwd(),
  maxFiles = 250,
  maxBytes = 50 * 1024 * 1024,
} = {}) {
  const root = path.resolve(cwd);
  const target = { files: [], images: [] };
  const exclusionPatterns = [...excludes].map(normalizePattern);
  const explicit = [];
  // A single expansion reuses metadata between explicit paths, deduplication,
  // and final byte accounting. No cross-request filesystem cache is retained.
  const statCache = new Map();

  for (const raw of [...files, ...images]) {
    const value = String(raw);
    if (value.startsWith("!") && value.length > 1) {
      exclusionPatterns.push(normalizePattern(value.slice(1)));
    } else {
      explicit.push({ value, imageOnly: images.includes(raw) });
    }
  }
  const compiledExclusions = exclusionPatterns.map(compilePattern);

  const matches = [];
  const globRequests = [];
  for (const item of explicit) {
    const absolute = path.resolve(root, item.value);
    let info;
    if (statCache.has(absolute)) {
      info = statCache.get(absolute);
    } else {
      info = await lstat(absolute).catch(() => null);
      statCache.set(absolute, info);
    }
    if (info?.isSymbolicLink()) {
      throw new WfaError("ATTACHMENT_SYMLINK", `Symbolic-link attachments are not followed: ${absolute}`);
    }
    if (info?.isFile()) {
      matches.push({ absolute, imageOnly: item.imageOnly, explicit: true });
    } else if (info?.isDirectory()) {
      const collected = [];
      await walkDirectory(absolute, root, collected, { visited: 0 });
      for (const filePath of collected) matches.push({ absolute: filePath, imageOnly: item.imageOnly, explicit: false });
    } else if (/[*?{]/.test(item.value)) {
      globRequests.push({ ...item, compiled: compilePattern(item.value) });
    } else {
      throw new WfaError("ATTACHMENT_NOT_FOUND", `Attachment path does not exist: ${absolute}`);
    }
  }

  if (globRequests.length) {
    // Round 36, item 7 (P1-10): walk from each glob's static prefix
    // instead of the whole root. Walks are shared per directory when
    // several globs share a prefix. Guards keep the old semantics:
    // a prefix inside an ignored directory (the root walk would skip
    // it) or escaping the root (a `..` prefix) falls back to the root
    // walk, so such globs still match nothing; a prefix that is not a
    // directory matches nothing, via the existing ATTACHMENT_GLOB_EMPTY
    // path.
    const walks = new Map();
    async function collectForGlob(item) {
      const prefix = staticGlobPrefix(item.value);
      let walkDir = root;
      if (prefix) {
        const segments = prefix.split("/");
        const resolved = path.resolve(root, prefix);
        const relative = path.relative(root, resolved);
        if (
          segments.some((segment) => DEFAULT_IGNORED_DIRS.has(segment.toLowerCase())) ||
          relative.startsWith("..") || path.isAbsolute(relative)
        ) {
          walkDir = root;
        } else {
          walkDir = resolved;
        }
      }
      if (!walks.has(walkDir)) {
        const info = await lstat(walkDir).catch(() => null);
        const collected = [];
        if (info?.isDirectory()) {
          await walkDirectory(walkDir, root, collected, { visited: 0 });
        }
        walks.set(walkDir, collected);
      }
      return walks.get(walkDir).filter((filePath) => matchesPattern(path.relative(root, filePath), item.compiled));
    }
    for (const item of globRequests) {
      const found = await collectForGlob(item);
      if (!found.length) {
        throw new WfaError("ATTACHMENT_GLOB_EMPTY", `Attachment glob matched no files: ${item.value}`);
      }
      for (const filePath of found) matches.push({ absolute: filePath, imageOnly: item.imageOnly, explicit: false });
    }
  }

  const seen = new Set();
  for (const item of matches) {
    const absolute = path.resolve(item.absolute);
    const rel = path.relative(root, absolute).replaceAll("\\", "/");
    if (compiledExclusions.some((pattern) => matchesPattern(rel, pattern))) continue;

    let info;
    if (statCache.has(absolute)) {
      info = statCache.get(absolute);
    } else {
      info = await stat(absolute).catch(() => null);
      statCache.set(absolute, info);
    }
    if (!info?.isFile()) continue;

    if (item.imageOnly && !IMAGE_EXTENSIONS.has(path.extname(absolute).toLowerCase())) {
      throw new WfaError("IMAGE_TYPE_UNSUPPORTED", `--image expects an image file: ${absolute}`);
    }
    const key = process.platform === "win32" ? absolute.toLowerCase() : absolute;
    if (seen.has(key)) continue;
    seen.add(key);
    classifyFile(absolute, target);
  }

  target.files.sort((a, b) => a.localeCompare(b));
  target.images.sort((a, b) => a.localeCompare(b));
  const count = target.files.length + target.images.length;
  if (!count) {
    throw new WfaError("NO_ATTACHMENTS", "No supported attachment files remain after applying the include and exclude patterns.");
  }
  if (count > maxFiles) {
    throw new WfaError("ATTACHMENT_COUNT_LIMIT", `Attachment expansion produced ${count} files; the limit is ${maxFiles}. Add --exclude patterns or narrow the input.`);
  }
  let totalBytes = 0;
  for (const filePath of [...target.files, ...target.images]) {
    totalBytes += statCache.get(filePath).size;
  }
  if (totalBytes > maxBytes) {
    throw new WfaError("ATTACHMENT_SIZE_LIMIT", `Expanded attachments total ${(totalBytes / 1024 / 1024).toFixed(1)} MiB; the limit is ${(maxBytes / 1024 / 1024).toFixed(0)} MiB.`);
  }
  target.totalBytes = totalBytes;
  target.count = count;
  return target;
}

export function isImageAttachment(filePath) {
  return IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export function isSensitiveAttachmentPath(filePath) {
  return isSensitiveName(filePath);
}

export function isTextSourceAttachment(filePath) {
  return TEXT_SOURCE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

const ARCHIVE_EXTENSIONS = new Set([".zip", ".tar", ".gz", ".tgz", ".7z"]);

// Archive files upload as ordinary attachments on both providers. The provider
// only unpacks them, so no document parser is involved and the batch upload
// path stays fast (measured: a 132 KB zip reached Gemini in 15s).
export function isArchiveAttachment(filePath) {
  return ARCHIVE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}
