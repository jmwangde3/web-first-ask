import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { getHomeDir } from "../paths.js";
import { retryTransientFs } from "../util.js";

export const CONVERSATION_SCHEMA = 1;

const PROVIDERS = new Set(["chatgpt", "gemini", "claude"]);
const CHATGPT_CONVERSATION_PATH = /^\/c\/[a-zA-Z0-9-]+\/?$/;
const GEMINI_CONVERSATION_PATH = /^\/app\/[a-zA-Z0-9_-]+\/?$/;
// F5 (coordinator wiring): Claude conversation URLs are /chat/<id>;
// UNVERIFIED against the live Claude DOM — see adapters/claude.js.
const CLAUDE_CONVERSATION_PATH = /^\/chat\/[a-zA-Z0-9-]+\/?$/;

function assertIdentity(provider, conversationId) {
  if (!PROVIDERS.has(provider)) {
    throw new Error("INVALID_CONVERSATION_PROVIDER");
  }
  if (typeof conversationId !== "string" || !conversationId.trim()) {
    throw new Error("INVALID_CONVERSATION_ID");
  }
}

export function isValidConversationUrl(provider, value) {
  if (typeof value !== "string" || !value.trim()) return false;

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.port
  ) {
    return false;
  }

  if (provider === "chatgpt") {
    return parsed.hostname === "chatgpt.com" &&
      CHATGPT_CONVERSATION_PATH.test(parsed.pathname);
  }

  if (provider === "gemini") {
    return parsed.hostname === "gemini.google.com" &&
      GEMINI_CONVERSATION_PATH.test(parsed.pathname);
  }

  if (provider === "claude") {
    return parsed.hostname === "claude.ai" &&
      CLAUDE_CONVERSATION_PATH.test(parsed.pathname);
  }

  return false;
}

// R46/item 12 — derive the conversation id from a validated conversation
// URL: the last path segment of /c/<id> (ChatGPT), /app/<id> (Gemini) or
// /chat/<id> (Claude). Reliable for every URL isValidConversationUrl
// accepts, because the path regexes pin exactly that shape. It is NOT
// reliable for Gemini's /u/<n>/app/<id> form: that form fails
// isValidConversationUrl, so --url already rejects it before this runs —
// no URL-keyed fallback is kept for it, the rejection is the limit.
export function getConversationIdFromUrl(provider, value) {
  if (!isValidConversationUrl(provider, value)) return null;
  const pathname = new URL(value).pathname.replace(/\/+$/, "");
  const id = pathname.split("/").pop();
  return id || null;
}

// R46/item 12 — canonical form for store comparisons: the validated URL
// with search/hash dropped and a trailing slash stripped, so
// `https://chatgpt.com/c/<id>`, `.../<id>/` and `.../<id>?x=1` all match
// the same record. isValidConversationUrl already ignores search/hash
// when validating (it only tests pathname), so without this a second
// --url run in a different normal form would miss the stamp.
export function normalizeConversationUrl(provider, value) {
  if (!isValidConversationUrl(provider, value)) return null;
  const parsed = new URL(value);
  const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
  return `https://${parsed.hostname}${pathname}`;
}

export function getConversationSessionPath(home, provider, conversationId) {
  assertIdentity(provider, conversationId);
  const root = home || getHomeDir();
  const key = createHash("sha256").update(conversationId).digest("hex");
  return path.join(root, "conversations", provider, `${key}.json`);
}

function isValidRetiredEntry(item, provider) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  if (!isValidConversationUrl(provider, item.conversationUrl)) return false;
  if (item.invalidatedReason !== null && typeof item.invalidatedReason !== "string") return false;
  if (item.deletedAt !== null && (typeof item.deletedAt !== "string" || !Number.isFinite(Date.parse(item.deletedAt)))) return false;
  if (item.cleanupStatus !== null && typeof item.cleanupStatus !== "string") return false;
  if (item.cleanupAttemptedAt !== null && (typeof item.cleanupAttemptedAt !== "string" || !Number.isFinite(Date.parse(item.cleanupAttemptedAt)))) return false;
  // F7：仅本工具创建的会话才可清理；缺失即视为既有会话（永不删除）。
  if (item.createdByRun !== undefined && typeof item.createdByRun !== "boolean") return false;
  if (item.createdRunId !== undefined && item.createdRunId !== null && typeof item.createdRunId !== "string") return false;
  return true;
}

function isValidStoredSession(record, provider, conversationId) {
  if (
    !record ||
    typeof record !== "object" ||
    Array.isArray(record) ||
    record.schema !== CONVERSATION_SCHEMA ||
    record.provider !== provider ||
    record.conversationId !== conversationId ||
    !Number.isSafeInteger(record.turnCount) ||
    record.turnCount < 0 ||
    typeof record.invalidated !== "boolean" ||
    typeof record.createdAt !== "string" ||
    !Number.isFinite(Date.parse(record.createdAt)) ||
    typeof record.updatedAt !== "string" ||
    !Number.isFinite(Date.parse(record.updatedAt))
  ) {
    return false;
  }

  if (
    record.invalidatedReason !== null &&
    typeof record.invalidatedReason !== "string"
  ) {
    return false;
  }

  if (record.conversationUrl === null) {
    if (!record.invalidated) return false;
  } else if (!isValidConversationUrl(provider, record.conversationUrl)) {
    return false;
  }

  if (record.retired !== undefined) {
    if (!Array.isArray(record.retired)) return false;
    for (const item of record.retired) {
      if (!isValidRetiredEntry(item, provider)) return false;
    }
  }

  // F7：createdByRun / createdRunId 可选（旧记录缺失即视为既有会话）。
  if (record.createdByRun !== undefined && typeof record.createdByRun !== "boolean") return false;
  if (record.createdRunId !== undefined && record.createdRunId !== null && typeof record.createdRunId !== "string") return false;

  return true;
}

// F7 — enumerate the stored session identities for an explicit cleanup
// sweep. Session files are named by sha256(conversationId), so the id is
// read back from each file and the record is re-validated through
// loadSession; corrupt or foreign files are skipped, never trusted.
export async function listSessionIdentities(home, { providers } = {}) {
  const root = home || getHomeDir();
  const wanted = Array.isArray(providers) && providers.length
    ? [...new Set(providers.map((p) => String(p).toLowerCase()))]
    : [...PROVIDERS];
  const identities = [];
  for (const provider of wanted) {
    if (!PROVIDERS.has(provider)) continue;
    const dir = path.join(root, "conversations", provider);
    let names;
    try { names = await retryTransientFs(() => readdir(dir)); }
    catch (error) { if (error?.code === "ENOENT") continue; throw error; }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      let record = null;
      let content;
      try { content = await retryTransientFs(() => readFile(path.join(dir, name), "utf8")); }
      catch (error) { if (error?.code === "ENOENT") continue; throw error; }
      try { record = JSON.parse(content); } catch { continue; }
      const conversationId = record?.conversationId;
      if (typeof conversationId !== "string" || !conversationId.trim()) continue;
      const session = await loadSession(root, provider, conversationId);
      if (session) identities.push({ provider, conversationId });
    }
  }
  return identities;
}

export async function loadSession(home, provider, conversationId) {
  assertIdentity(provider, conversationId);
  const target = getConversationSessionPath(home, provider, conversationId);

  let content;
  try { content = await retryTransientFs(() => readFile(target, "utf8")); }
  catch (error) { if (error?.code === "ENOENT") return null; throw error; }
  let record;
  try { record = JSON.parse(content); } catch { return null; }
  if (!isValidStoredSession(record, provider, conversationId)) return null;
  if (!Array.isArray(record.retired)) record.retired = [];
  // F7：旧记录缺失创建来源时默认为既有会话，绝不进入清理集合。
  if (record.createdByRun === undefined) record.createdByRun = false;
  if (record.createdRunId === undefined) record.createdRunId = null;
  return record;
}

export async function saveSession(home, provider, conversationId, patch = {}) {
  assertIdentity(provider, conversationId);
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("INVALID_CONVERSATION_PATCH");
  }

  const existing = await loadSession(home, provider, conversationId);
  const invalidated = patch.invalidated ?? existing?.invalidated ?? false;
  if (typeof invalidated !== "boolean") {
    throw new Error("INVALID_CONVERSATION_INVALIDATED");
  }

  const conversationUrl = patch.conversationUrl !== undefined
    ? patch.conversationUrl
    : (existing?.conversationUrl ?? null);

  if (
    conversationUrl !== null &&
    !isValidConversationUrl(provider, conversationUrl)
  ) {
    throw new Error("INVALID_CONVERSATION_URL");
  }
  if (!invalidated && !isValidConversationUrl(provider, conversationUrl)) {
    throw new Error("INVALID_CONVERSATION_URL");
  }

  const turnCount = patch.turnCount ?? existing?.turnCount ?? 0;
  if (!Number.isSafeInteger(turnCount) || turnCount < 0) {
    throw new Error("INVALID_CONVERSATION_TURN_COUNT");
  }

  const invalidatedReason = invalidated
    ? (patch.invalidatedReason !== undefined
        ? patch.invalidatedReason
        : (existing?.invalidatedReason ?? null))
    : null;
  if (invalidatedReason !== null && typeof invalidatedReason !== "string") {
    throw new Error("INVALID_CONVERSATION_INVALIDATED_REASON");
  }

  // F7：创建来源。只在打开新会话时由调用方传入（createdByRun: true，
  // createdRunId: 本次运行的 requestId/taskId）；复用既有会话时不传，
  // 沿用旧值。URL 变化时若未传入则 fail-closed：新 URL 视为既有会话
  // （绝不删除），旧 URL 的来源随 retired 条目保留。
  const urlChanged = Boolean(
    existing?.conversationUrl && conversationUrl &&
    existing.conversationUrl !== conversationUrl,
  );
  const createdByRun = patch.createdByRun ?? (urlChanged ? false : (existing?.createdByRun ?? false));
  if (typeof createdByRun !== "boolean") {
    throw new Error("INVALID_CONVERSATION_CREATED_BY_RUN");
  }
  const createdRunId = patch.createdRunId !== undefined
    ? patch.createdRunId
    : (urlChanged ? null : (existing?.createdRunId ?? null));
  if (createdRunId !== null && typeof createdRunId !== "string") {
    throw new Error("INVALID_CONVERSATION_CREATED_RUN_ID");
  }

  const now = new Date().toISOString();
  const createdAt = patch.createdAt ?? existing?.createdAt ?? now;
  if (typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt))) {
    throw new Error("INVALID_CONVERSATION_CREATED_AT");
  }

  let retired = Array.isArray(patch.retired)
    ? [...patch.retired]
    : (Array.isArray(existing?.retired) ? [...existing.retired] : []);

  if (
    existing?.conversationUrl &&
    conversationUrl &&
    existing.conversationUrl !== conversationUrl &&
    isValidConversationUrl(provider, existing.conversationUrl)
  ) {
    const alreadyRetired = retired.some((r) => r.conversationUrl === existing.conversationUrl);
    if (!alreadyRetired) {
      retired.push({
        conversationUrl: existing.conversationUrl,
        invalidatedReason: existing.invalidatedReason || "retired_on_new_session",
        deletedAt: null,
        cleanupStatus: null,
        cleanupAttemptedAt: null,
        createdByRun: existing.createdByRun ?? false,
        createdRunId: existing.createdRunId ?? null,
      });
    }
  }

  const record = {
    schema: CONVERSATION_SCHEMA,
    provider,
    conversationId,
    conversationUrl,
    turnCount,
    invalidated,
    invalidatedReason,
    retired,
    createdByRun,
    createdRunId,
    createdAt,
    updatedAt: now,
  };

  const target = getConversationSessionPath(home, provider, conversationId);
  const directory = path.dirname(target);
  await retryTransientFs(() => mkdir(directory, { recursive: true, mode: 0o700 }));

  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await retryTransientFs(() => writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    }));
    await retryTransientFs(() => rename(temporary, target));
  } finally {
    await retryTransientFs(() => rm(temporary, { force: true })).catch(() => {});
  }

  return record;
}

export async function markDeleted(home, provider, conversationId, targetUrl, status = "deleted") {
  assertIdentity(provider, conversationId);
  if (!isValidConversationUrl(provider, targetUrl)) {
    throw new Error("INVALID_CONVERSATION_URL");
  }
  // R46/item 12 — compare canonical forms: a record stored as
  // /c/<id> must match a --url run passed as /c/<id>/ (or with a query),
  // and a new retired entry stores the canonical form.
  const normalizedTarget = normalizeConversationUrl(provider, targetUrl);

  const existing = await loadSession(home, provider, conversationId);
  if (!existing) return null;

  const now = new Date().toISOString();
  let updated = false;
  const retired = Array.isArray(existing.retired) ? [...existing.retired] : [];

  for (let i = 0; i < retired.length; i++) {
    if (normalizeConversationUrl(provider, retired[i].conversationUrl) === normalizedTarget) {
      retired[i] = {
        ...retired[i],
        // R31 defect B — "gone" (positively confirmed absent) leaves the
        // cleanup set like "deleted"; "failed" keeps deletedAt null so a
        // real failure stays listed for a later retry.
        deletedAt: status === "deleted" || status === "gone" ? (retired[i].deletedAt || now) : retired[i].deletedAt,
        cleanupStatus: status,
        cleanupAttemptedAt: now,
      };
      updated = true;
    }
  }

  if (!updated && normalizeConversationUrl(provider, existing.conversationUrl) === normalizedTarget) {
    retired.push({
      conversationUrl: normalizedTarget,
      invalidatedReason: existing.invalidatedReason || "invalidated",
      deletedAt: status === "deleted" || status === "gone" ? now : null,
      cleanupStatus: status,
      cleanupAttemptedAt: now,
      createdByRun: existing.createdByRun ?? false,
      createdRunId: existing.createdRunId ?? null,
    });
    updated = true;
  }

  if (!updated) return existing;

  return saveSession(home, provider, conversationId, {
    conversationUrl: existing.conversationUrl,
    turnCount: existing.turnCount,
    invalidated: existing.invalidated,
    invalidatedReason: existing.invalidatedReason,
    createdAt: existing.createdAt,
    retired,
  });
}

// R46/item 12 — stamp a deleted/gone record for one URL, creating the
// session record when none exists (one-off sessions never wrote one).
// The id is derived from the URL (getConversationIdFromUrl) and the
// record is minted with saveSession's defaults — turnCount 0 and,
// critically, createdByRun false with no createdRunId — so it is a
// tombstone only: listCreatedConversations never picks it (or its
// retired entries) up, bulk --all behaviour is unchanged, and a deleted
// session can never be resurrected into the delete set. When a record
// already exists it is left otherwise untouched: markDeleted stamps the
// retired[] entry, preserving whatever createdByRun the session had (a
// named session deleted via --url keeps its true flag, but the entry's
// deletedAt still excludes it from the bulk set). Only "deleted"/"gone"
// stamp deletedAt; "failed" keeps it null so the URL stays retryable.
// Returns the saved record, or null when the URL cannot be derived.
export async function recordDeletedConversationUrl(home, provider, targetUrl, status = "deleted") {
  if (!isValidConversationUrl(provider, targetUrl)) return null;
  const conversationId = getConversationIdFromUrl(provider, targetUrl);
  if (!conversationId) return null;
  const normalized = normalizeConversationUrl(provider, targetUrl);
  const existing = await loadSession(home, provider, conversationId);
  if (!existing) {
    await saveSession(home, provider, conversationId, {
      conversationUrl: normalized,
      turnCount: 0,
    });
  }
  const stamped = await markDeleted(home, provider, conversationId, normalized, status);
  // markDeleted only stamps when the record's current URL (or a retired
  // entry) matches the target. A record whose current URL is null
  // (invalidated) or a different URL for the same id would leave no
  // stamp, so the next --url run would miss it: verify, and append the
  // tombstone entry directly when the stamp did not land. "failed" never
  // stamps by design (deletedAt stays null), so it skips this fallback.
  if ((status === "deleted" || status === "gone")
    && !(await findDeletedConversationUrl(home, provider, normalized))) {
    const session = await loadSession(home, provider, conversationId);
    if (!session) return stamped;
    const now = new Date().toISOString();
    const retired = [...(Array.isArray(session.retired) ? session.retired : [])];
    retired.push({
      conversationUrl: normalized,
      invalidatedReason: session.invalidatedReason || "invalidated",
      deletedAt: now,
      cleanupStatus: status,
      cleanupAttemptedAt: now,
      createdByRun: session.createdByRun ?? false,
      createdRunId: session.createdRunId ?? null,
    });
    return saveSession(home, provider, conversationId, {
      conversationUrl: session.conversationUrl,
      turnCount: session.turnCount,
      invalidated: session.invalidated,
      invalidatedReason: session.invalidatedReason,
      createdAt: session.createdAt,
      retired,
    });
  }
  return stamped;
}

export async function markInvalid(home, provider, conversationId, reason) {
  assertIdentity(provider, conversationId);
  const existing = await loadSession(home, provider, conversationId);
  const invalidatedReason = typeof reason === "string" && reason.trim()
    ? reason.trim()
    : "conversation_invalidated";

  return saveSession(home, provider, conversationId, {
    conversationUrl: existing?.conversationUrl ?? null,
    turnCount: existing?.turnCount ?? 0,
    invalidated: true,
    invalidatedReason,
    retired: existing?.retired ?? [],
    ...(existing?.createdAt ? { createdAt: existing.createdAt } : {}),
  });
}

// F7 — 仅清理本工具创建的会话。
// 清理集合的唯一来源是 createdByRun === true 的记录（当前 URL + 未删的
// retired 条目）；既有会话（createdByRun 为 false 或缺失）永远不在其中。
// 传 runId 时进一步限定为该次运行打开的会话；不传则为该 key 下全部
// 本工具创建且尚未删除的会话。
async function collectCreatedConversationPlan(home, provider, conversationId, { runId } = {}) {
  assertIdentity(provider, conversationId);
  const session = await loadSession(home, provider, conversationId);
  if (!session) return { targets: [], skipped: [] };

  const matchesRun = (entry) => runId === undefined || entry?.createdRunId === runId;
  const targets = [];

  const retiredDeleted = new Set(
    (Array.isArray(session.retired) ? session.retired : [])
      .filter((r) => r?.deletedAt != null)
      .map((r) => normalizeConversationUrl(provider, r.conversationUrl)),
  );
  const seen = new Set();
  if (
    session.createdByRun === true &&
    matchesRun(session) &&
    isValidConversationUrl(provider, session.conversationUrl) &&
    !retiredDeleted.has(normalizeConversationUrl(provider, session.conversationUrl))
  ) {
    seen.add(normalizeConversationUrl(provider, session.conversationUrl));
    targets.push({
      conversationUrl: session.conversationUrl,
      createdRunId: session.createdRunId ?? null,
      retired: false,
    });
  }

  for (const entry of Array.isArray(session.retired) ? session.retired : []) {
    const canonical = normalizeConversationUrl(provider, entry?.conversationUrl);
    if (
      entry?.createdByRun === true &&
      matchesRun(entry) &&
      entry.deletedAt == null &&
      canonical && !retiredDeleted.has(canonical) && !seen.has(canonical)
    ) {
      seen.add(canonical);
      targets.push({
        conversationUrl: entry.conversationUrl,
        createdRunId: entry.createdRunId ?? null,
        retired: true,
      });
    }
  }

  if (!targets.length) return { targets, skipped: [] };

  // A canonical URL must have consistent creation provenance across all
  // aliases in this key, including entries outside the requested run.
  // Missing creation ownership is treated as pre-existing, not as consent.
  const provenance = new Map();
  const inconsistent = new Set();
  for (const entry of [session, ...session.retired]) {
    const canonical = normalizeConversationUrl(provider, entry.conversationUrl);
    if (!canonical) continue;
    const signature = JSON.stringify([entry.createdByRun === true, entry.createdRunId ?? null]);
    if (provenance.has(canonical) && provenance.get(canonical) !== signature) {
      inconsistent.add(canonical);
    }
    provenance.set(canonical, signature);
  }

  // A URL referenced under another key has ambiguous ownership, even if
  // that key is outside the requested run or has matching provenance.
  // Include retired aliases and tombstones, not just eligible targets.
  const claimedElsewhere = new Set();
  for (const identity of await listSessionIdentities(home, { providers: [provider] })) {
    if (identity.conversationId === conversationId) continue;
    const other = await loadSession(home, provider, identity.conversationId);
    if (!other) continue;
    for (const entry of [other, ...other.retired]) {
      const canonical = normalizeConversationUrl(provider, entry.conversationUrl);
      if (canonical) claimedElsewhere.add(canonical);
    }
  }
  const eligible = [];
  const skipped = [];
  for (const target of targets) {
    const canonical = normalizeConversationUrl(provider, target.conversationUrl);
    if (inconsistent.has(canonical)) {
      skipped.push({ conversationUrl: target.conversationUrl, reason: "same_key_ownership_conflict" });
    } else if (claimedElsewhere.has(canonical)) {
      skipped.push({ conversationUrl: target.conversationUrl, reason: "cross_key_ownership_conflict" });
    } else {
      eligible.push(target);
    }
  }
  return { targets: eligible, skipped };
}

export async function listCreatedConversations(home, provider, conversationId, options = {}) {
  return (await collectCreatedConversationPlan(home, provider, conversationId, options)).targets;
}

// R45/item 12 — find a local deleted/gone record for one URL. A named
// (stored) session deleted through the bulk path is stamped into its
// record's `retired[]` by markDeleted (`deletedAt` set, `cleanupStatus`
// "deleted" or "gone"), so a later `cleanup --url` for the same URL can
// be answered from the record without opening a browser. R46/item 12 —
// a one-off session deleted through `cleanup --url` (or the auto-cleanup
// in deleteOneOffConversation) now also leaves a tombstone record via
// recordDeletedConversationUrl, so the same lookup covers it. Only a
// `deletedAt` stamp counts: a "failed" entry keeps `deletedAt` null, so a
// real failure stays retryable. Comparisons use the canonical URL form
// (normalizeConversationUrl), so a trailing slash or query on either side
// cannot miss the stamp. Returns
// { conversationId, deletedAt, cleanupStatus } or null.
export async function findDeletedConversationUrl(home, provider, targetUrl) {
  if (!PROVIDERS.has(provider) || !isValidConversationUrl(provider, targetUrl)) return null;
  const normalizedTarget = normalizeConversationUrl(provider, targetUrl);
  const root = home || getHomeDir();
  const identities = await listSessionIdentities(root, { providers: [provider] });
  for (const identity of identities) {
    const session = await loadSession(root, identity.provider, identity.conversationId);
    if (!session) continue;
    for (const entry of Array.isArray(session.retired) ? session.retired : []) {
      if (normalizeConversationUrl(provider, entry?.conversationUrl) === normalizedTarget && entry?.deletedAt != null) {
        return {
          conversationId: identity.conversationId,
          deletedAt: entry.deletedAt,
          cleanupStatus: entry.cleanupStatus ?? null,
        };
      }
    }
  }
  return null;
}

// 删除 listCreatedConversations 返回的集合，且仅此集合。
// deleteConversation 由调用方注入，签名 ({ provider, conversationUrl }) =>
// { success: true } | { success: false, reason }，引擎侧用适配器的
// buildDeleteConversationJs + CDP Runtime.evaluate 实现（chatgpt/gemini
// 均已提供该函数）；未注入时不删除任何会话，只报告 wouldDelete 与缺失的 hook。
// dryRun 同样只报告。每次删除后经 markDeleted 记账，重复调用不再重复删。
export async function cleanupCreatedConversations(home, provider, conversationId, {
  runId,
  deleteConversation,
  dryRun = false,
  onResult,
  plannedUrls,
} = {}) {
  assertIdentity(provider, conversationId);
  const { targets: eligible, skipped: conflicts } = await collectCreatedConversationPlan(home, provider, conversationId, { runId });
  // A bulk sweep may only shrink its initial plan, never expand it after
  // recovery or inter-batch waits. Re-check current eligibility by URL identity.
  const byCanonical = new Map(eligible.map((target) => [normalizeConversationUrl(provider, target.conversationUrl), target]));
  const targets = plannedUrls === undefined ? eligible : [];
  const skipped = plannedUrls === undefined ? conflicts : [];
  if (plannedUrls !== undefined) {
    const conflictReasons = new Map(conflicts.map(({ conversationUrl, reason }) => [normalizeConversationUrl(provider, conversationUrl), reason]));
    const seen = new Set();
    for (const url of plannedUrls) {
      const canonical = normalizeConversationUrl(provider, url);
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      const target = byCanonical.get(canonical);
      if (target) targets.push(target);
      else skipped.push({ conversationUrl: url, reason: conflictReasons.get(canonical) ?? "no_longer_eligible" });
    }
  }
  const result = {
    status: "done",
    dryRun: Boolean(dryRun),
    deleted: [],
    failed: [],
    gone: [],
    skipped,
    wouldDelete: targets.map((t) => t.conversationUrl),
  };

  if (dryRun) return result;

  if (typeof deleteConversation !== "function") {
    return {
      ...result,
      status: "missing_delete_hook",
      reason: "no deleteConversation hook: wire adapter.buildDeleteConversationJs via CDP Runtime.evaluate",
    };
  }

  result.wouldDelete = [];
  for (const target of targets) {
    const url = target.conversationUrl;
    if (!isValidConversationUrl(provider, url)) {
      result.skipped.push({ conversationUrl: url, reason: "invalid_url" });
      continue;
    }
    let outcome;
    try {
      outcome = await deleteConversation({ provider, conversationUrl: url });
    } catch (err) {
      outcome = { success: false, reason: err?.message || String(err) };
    }
    const entry = { conversationUrl: url };
    if (outcome && outcome.success) {
      await markDeleted(home, provider, conversationId, url, "deleted").catch(() => {});
      result.deleted.push(url);
      entry.status = "deleted";
      // R28 item 2: the menu-open latency rides along on the per-URL
      // record, only when the delete outcome carried it (same
      // only-when-present rule as diagnostics below — a legacy outcome
      // without the field leaves the bare shape untouched).
      if (outcome?.menuOpenMs !== undefined) entry.menuOpenMs = outcome.menuOpenMs;
    } else if (outcome?.reason === "target_url_mismatch" && outcome?.actual === "/") {
      // R31 defect B — the adapter refused the target because opening
      // the URL landed on "/" (the landing page, no session content):
      // the conversation is positively confirmed gone, not a delete
      // failure. It is reclaimed in the ledger (markDeleted "gone"
      // stamps deletedAt) so the next run never retries it, and it
      // never counts as failed. Only an exact "/" counts: a mismatch
      // onto another /c/<id>, or a mismatch with no actual pathname,
      // stays a real failure below.
      await markDeleted(home, provider, conversationId, url, "gone").catch(() => {});
      result.gone.push({ conversationUrl: url, reason: "conversation_gone" });
      entry.status = "gone";
      entry.reason = "conversation_gone";
    } else {
      const reason = outcome?.reason || "delete_failed";
      await markDeleted(home, provider, conversationId, url, "failed").catch(() => {});
      // R21 item 2 (coordinator integration): the delete outcome may carry
      // diagnostics (r18 passthrough, r21 tab state); the bulk path used to
      // drop them, so a bulk cleanup failure was unlocatable from its
      // output. Pass them through only when present — no new key when
      // absent (the existing partial test asserts the bare shape).
      const diagnostics = outcome?.diagnostics;
      const failedEntry = { conversationUrl: url, reason };
      if (diagnostics) failedEntry.diagnostics = diagnostics;
      // R28 item 2: same passthrough for the menu-open latency — a
      // number when the menu was seen, null when it never opened.
      if (outcome?.menuOpenMs !== undefined) {
        failedEntry.menuOpenMs = outcome.menuOpenMs;
        entry.menuOpenMs = outcome.menuOpenMs;
      }
      result.failed.push(failedEntry);
      entry.status = "failed";
      entry.reason = reason;
      if (diagnostics) entry.diagnostics = diagnostics;
    }
    if (typeof onResult === "function") {
      try { await onResult(entry); } catch {}
    }
  }
  if (result.failed.length > 0) result.status = "partial";
  return result;
}
