import { getHomeDir } from "../paths.js";
import { WfaError } from "../errors.js";
import { sleep as defaultSleep } from "../util.js";
import { recoverBrowser } from "../browser/recovery.js";
import { connectCdp } from "../browser/cdp.js";
import * as defaultDriver from "../browser/driver.js";
import * as chatgptAdapter from "../browser/adapters/chatgpt.js";
import * as geminiAdapter from "../browser/adapters/gemini.js";
import * as claudeAdapter from "../browser/adapters/claude.js";
import * as defaultConversationStore from "../browser/conversation-store.js";
import * as defaultTurnStore from "../broker/turn-store.js";
import { TERMINAL_STATES } from "../broker/turns.js";

// F7 — explicit cleanup trigger (`wfa cdp cleanup`).
//
// Deletes ONLY conversations the tool itself created (createdByRun /
// createdRunId in the conversation store); pre-existing conversations are
// never in the delete set, and a second run deletes nothing (idempotent).
// There is no automatic trigger anywhere: this module runs only when the
// user invokes the command. A dry run lists wouldDelete and never opens a
// browser; a real run opens Chrome once, only when there is something to
// delete, and deletes through the provider adapter's
// buildDeleteConversationJs evaluated over CDP (same mechanism as the
// engine's session cleanup in cdp-engine.js).

const DEFAULT_ADAPTERS = {
  chatgpt: chatgptAdapter,
  gemini: geminiAdapter,
  claude: claudeAdapter,
};

const CLEANUP_PROVIDERS = ["chatgpt", "gemini", "claude"];

// D11 — bulk mode: ONE provider tab for the whole sweep.
//
// The adapters' buildDeleteConversationJs is URL-specific: it refuses
// with target_url_mismatch unless location.pathname matches the target
// URL, so the single tab is NAVIGATED to each conversation URL in turn
// (Page.navigate) instead of opening a new tab per URL. A failed
// navigate falls back to opening a fresh tab for that URL, so one stale
// tab cannot fail the whole sweep. Between deletes the hook waits a
// randomized 4–6 s (requirements §三.5 batch pace); the longer
// inter-batch pause lives in runCdpCleanup, which closes the shared tab
// between sessions. Callers must call `hook.close()` when done.
// `hook.stats` reports { tabsOpened, navigations, deletes } for the run.
export function makeDeleteConversation({ cdp, driver, adapters, sleep = defaultSleep, random = Math.random } = {}) {
  const stats = { tabsOpened: 0, navigations: 0, deletes: 0 };
  let tab = null; // { targetId, sessionId }
  let tabProvider = null;

  const closeTab = async () => {
    if (tab?.targetId) {
      try {
        await cdp.send("Target.closeTarget", { targetId: tab.targetId });
      } catch {}
    }
    tab = null;
    tabProvider = null;
  };

  const del = async ({ provider, conversationUrl }) => {
    const adapter = adapters?.[provider];
    const script = typeof adapter?.buildDeleteConversationJs === "function"
      ? adapter.buildDeleteConversationJs(conversationUrl)
      : null;
    if (!script) return { success: false, reason: "adapter_delete_not_supported" };
    // Randomized 4–6 s spacing between deletes, never before the first.
    if (stats.deletes > 0) {
      await sleep(4000 + random() * 2000);
    }
    try {
      if (tab && tabProvider === provider) {
        try {
          await cdp.send("Page.navigate", { url: conversationUrl }, tab.sessionId);
          stats.navigations += 1;
        } catch {
          // Stale tab: drop it and open a fresh one for this URL.
          await closeTab();
          tab = await driver.openTab(cdp, conversationUrl, { timeoutMs: 15000 });
          tabProvider = provider;
          stats.tabsOpened += 1;
        }
      } else {
        if (tab) await closeTab();
        tab = await driver.openTab(cdp, conversationUrl, { timeoutMs: 15000 });
        tabProvider = provider;
        stats.tabsOpened += 1;
      }
      const evalResult = await cdp.send("Runtime.evaluate", {
        expression: script,
        awaitPromise: true,
        returnByValue: true,
      }, tab.sessionId);
      const value = evalResult?.result?.value;
      stats.deletes += 1;
      return value?.success
        ? { success: true }
        // Round 18, item 1: the adapter's delete diagnostics (button info,
        // visible menu item texts) pass through so the failure is locatable
        // from the cleanup output instead of only the reason code.
        : { success: false, reason: value?.reason || "delete_eval_failed", ...(value?.diagnostics ? { diagnostics: value.diagnostics } : {}) };
    } catch (error) {
      return { success: false, reason: error?.message || String(error) };
    }
  };
  del.close = closeTab;
  del.stats = stats;
  return del;
}

// Item 6 (requirements §五.2) — delete ONE one-off conversation by URL.
//
// One-off runs (no --conversation-id) never write a conversation-store
// record — runCdpTurn only saves a session when a conversationId exists
// (src/engines/cdp-engine.js, saveSession guarded by
// normalizedConversationId) — so the store-based cleanup cannot see them.
// The only handle on a one-off conversation is the turn's own
// conversationUrl, which is exactly what this deletes: the URL this run
// just completed. It never deletes anything else (no store lookup, no
// list), and the tab the delete runs in is closed afterwards; the turn's
// own tab is already closed by the engine for completed one-off turns
// (runCdpTurn finally: mayCloseWorkTab). Callers must invoke this only
// after the turn completed AND the result is in hand (persisted turn +
// staged output), never for named (--conversation-id) sessions, and never
// for a non-completed turn. A failure here is reported, never thrown past
// the caller except for a browser-recovery failure (same contract as
// runCdpCleanup).
export async function deleteOneOffConversation({
  home,
  provider,
  conversationUrl,
  recover,
  connect,
  driver,
  adapters,
} = {}) {
  const effectiveHome = home || getHomeDir();
  if (provider === undefined || !CLEANUP_PROVIDERS.includes(provider)) {
    return { status: "skipped", provider: provider ?? null, conversationUrl: conversationUrl ?? null, reason: "invalid_provider" };
  }
  if (!defaultConversationStore.isValidConversationUrl(provider, conversationUrl)) {
    return { status: "skipped", provider, conversationUrl: conversationUrl ?? null, reason: "invalid_conversation_url" };
  }

  const recoverFn = recover || recoverBrowser;
  const connectFn = connect || connectCdp;
  const driverImpl = driver || defaultDriver;
  const adaptersImpl = adapters || DEFAULT_ADAPTERS;

  const recovery = await recoverFn({
    home: effectiveHome,
    mode: "background",
  });
  if (!recovery.chrome?.port) {
    if (recovery.action === "RECOVERY_REQUIRED") {
      throw new WfaError(
        "RECOVERY_REQUIRED",
        `browser.lock needs a human decision: ${recovery.reason} (run \`wfa cdp status\` for evidence)`,
        { details: recovery.evidence },
      );
    }
    throw new WfaError(
      "CHROME_START_FAILED",
      `Chrome port is missing from recovery: ${recovery.reason || "unknown"}`,
      { details: recovery.evidence },
    );
  }

  let cdp = null;
  let deleteConversation = null;
  try {
    cdp = await connectFn(recovery.chrome.port);
    deleteConversation = makeDeleteConversation({ cdp, driver: driverImpl, adapters: adaptersImpl });
    const outcome = await deleteConversation({ provider, conversationUrl });
    return outcome?.success
      ? { status: "deleted", provider, conversationUrl }
      // Round 18, item 1: pass the adapter's delete diagnostics through so
      // result.cleanup carries them (menu-not-opened vs item-not-found).
      : { status: "failed", provider, conversationUrl, reason: outcome?.reason || "delete_failed", ...(outcome?.diagnostics ? { diagnostics: outcome.diagnostics } : {}) };
  } finally {
    if (deleteConversation && typeof deleteConversation.close === "function") {
      try { await deleteConversation.close(); } catch {}
    }
    if (cdp) {
      try { cdp.close(); } catch {}
    }
  }
}

// D11 — bulk cleanup flags (verified per-branch reality on `muse`:
// none of --all / --keep-unfinished / --keep-named existed here; the F7
// status row's "Live pass" listing them describes another branch, not
// this one):
// - --all: delete every wfa-created conversation in scope. That is also
//   the default when no --conversation-id / --run-id narrows the scope,
//   so --all only makes the bulk intent explicit.
// - --keep-unfinished: keep a session that still has a non-terminal turn
//   (queued / running / needs_human / takeover in the turn store). The
//   turn store is read once, read-only; if it cannot be read the session
//   is kept with reason turn_store_unreadable (fail-closed toward keeping).
// - --keep-named: keep named continue-chat sessions. On this branch every
//   stored session IS named: one-off runs never write a store record
//   (runCdpTurn saves a session only when a conversationId exists), so
//   with --keep-named the store-based delete set is empty and the command
//   reports each URL skipped with reason named_session_kept.
const BATCH_PAUSE_MIN_MS = 10000;
const BATCH_PAUSE_MAX_MS = 20000;

export async function runCdpCleanup({
  home,
  provider,
  conversationId,
  runId,
  dryRun = false,
  keepUnfinished = false,
  keepNamed = false,
  chromePath,
  adapters,
  recover,
  connect,
  driver,
  conversationStore,
  cleanupFn,
  turnStore,
  sleep = defaultSleep,
  random = Math.random,
} = {}) {
  const effectiveHome = home || getHomeDir();
  const store = conversationStore || defaultConversationStore;
  const cleanup = cleanupFn || store.cleanupCreatedConversations;

  if (provider !== undefined && !CLEANUP_PROVIDERS.includes(provider)) {
    throw new WfaError("INVALID_ARGUMENT", `Invalid provider "${provider}". Must be chatgpt, gemini, or claude.`);
  }
  if (conversationId !== undefined && provider === undefined) {
    throw new WfaError("INVALID_ARGUMENT", "--conversation-id requires --provider.");
  }

  const identities = conversationId !== undefined
    ? [{ provider, conversationId }]
    : await store.listSessionIdentities(effectiveHome, {
        ...(provider !== undefined ? { providers: [provider] } : {}),
      });

  // --keep-unfinished needs the turn store once for the whole sweep.
  // Read lazily: only when the flag is on. A read failure keeps every
  // session in this run (fail-closed toward keeping, per session).
  let turnsByConversation = null;
  let turnStoreError = null;
  if (keepUnfinished) {
    try {
      const readTurnsFn = turnStore?.readTurns || defaultTurnStore.readTurns;
      const turns = await readTurnsFn(effectiveHome);
      turnsByConversation = new Map();
      for (const turn of turns) {
        if (!turn?.conversationId) continue;
        if (!turnsByConversation.has(turn.conversationId)) turnsByConversation.set(turn.conversationId, []);
        turnsByConversation.get(turn.conversationId).push(turn);
      }
    } catch (error) {
      turnStoreError = error;
    }
  }

  // Phase one: list what would be deleted, without a browser. Dry runs stop
  // here; real runs reuse this list so Chrome only starts when there is
  // something to delete. The --keep-* filters apply here, once: a filtered
  // session is never passed to phase two, so the decision cannot drift
  // between preview and delete.
  const sessions = [];
  let totalWouldDelete = 0;
  for (const identity of identities) {
    const preview = await cleanup(effectiveHome, identity.provider, identity.conversationId, {
      ...(runId !== undefined ? { runId } : {}),
      dryRun: true,
    });
    let wouldDelete = [...preview.wouldDelete];
    let skipped = [];
    if (keepNamed && wouldDelete.length) {
      skipped = wouldDelete.map((url) => ({ conversationUrl: url, reason: "named_session_kept" }));
      wouldDelete = [];
    } else if (keepUnfinished && wouldDelete.length) {
      if (turnStoreError) {
        skipped = wouldDelete.map((url) => ({ conversationUrl: url, reason: "turn_store_unreadable" }));
        wouldDelete = [];
      } else {
        const turns = turnsByConversation?.get(identity.conversationId) ?? [];
        const unfinished = turns.some((t) => !TERMINAL_STATES.includes(t.state));
        if (unfinished) {
          skipped = wouldDelete.map((url) => ({ conversationUrl: url, reason: "unfinished_turn" }));
          wouldDelete = [];
        }
      }
    }
    totalWouldDelete += wouldDelete.length;
    sessions.push({
      provider: identity.provider,
      conversationId: identity.conversationId,
      wouldDelete,
      deleted: [],
      failed: [],
      skipped,
    });
  }

  const aggregate = {
    status: "done",
    dryRun: Boolean(dryRun),
    sessions,
    deleted: [],
    failed: [],
    skipped: sessions.flatMap((s) => s.skipped),
    wouldDelete: sessions.flatMap((s) => s.wouldDelete),
    bulk: { tabsOpened: 0, navigations: 0, deletes: 0 },
  };
  if (dryRun || totalWouldDelete === 0) return aggregate;

  // Phase two: one browser for the whole sweep. The hook deletes through the
  // adapters; cleanupCreatedConversations owns the per-URL bookkeeping
  // (markDeleted) and the idempotency (already-deleted URLs are not targets).
  const recoverFn = recover || recoverBrowser;
  const connectFn = connect || connectCdp;
  const driverImpl = driver || defaultDriver;
  const adaptersImpl = adapters || DEFAULT_ADAPTERS;

  const recovery = await recoverFn({
    home: effectiveHome,
    mode: "background",
    ...(chromePath ? { chromePath } : {}),
  });
  if (!recovery.chrome?.port) {
    if (recovery.action === "RECOVERY_REQUIRED") {
      throw new WfaError(
        "RECOVERY_REQUIRED",
        `browser.lock needs a human decision: ${recovery.reason} (run \`wfa cdp status\` for evidence)`,
        { details: recovery.evidence },
      );
    }
    throw new WfaError(
      "CHROME_START_FAILED",
      `Chrome port is missing from recovery: ${recovery.reason || "unknown"}`,
      { details: recovery.evidence },
    );
  }

  let cdp = null;
  let deleteConversation = null;
  try {
    cdp = await connectFn(recovery.chrome.port);
    deleteConversation = makeDeleteConversation({
      cdp, driver: driverImpl, adapters: adaptersImpl, sleep, random,
    });
    for (let i = 0; i < sessions.length; i++) {
      const session = sessions[i];
      if (!session.wouldDelete.length) continue;
      const result = await cleanup(effectiveHome, session.provider, session.conversationId, {
        ...(runId !== undefined ? { runId } : {}),
        deleteConversation,
      });
      session.deleted = result.deleted;
      session.failed = result.failed;
      session.skipped = result.skipped;
      session.wouldDelete = [];
      aggregate.deleted.push(...result.deleted);
      aggregate.failed.push(...result.failed);
      aggregate.skipped.push(...result.skipped);
      if (result.status === "partial") aggregate.status = "partial";
      // Longer pause between batches (requirements §三.5): close the
      // shared tab and wait 10–20 s before the next session's deletes.
      const laterHasWork = sessions.slice(i + 1).some((s) => s.wouldDelete.length);
      if (laterHasWork) {
        if (typeof deleteConversation.close === "function") {
          try { await deleteConversation.close(); } catch {}
        }
        await sleep(BATCH_PAUSE_MIN_MS + random() * (BATCH_PAUSE_MAX_MS - BATCH_PAUSE_MIN_MS));
      }
    }
    // Targets are either deleted or failed-and-still-pending (a failed delete
    // keeps its URL in the target set for a later retry); nothing else
    // remains that "would" be deleted.
    aggregate.wouldDelete = aggregate.failed.map((f) => f.conversationUrl);
    aggregate.bulk = { ...(deleteConversation.stats ?? { tabsOpened: 0, navigations: 0 }) };
    return aggregate;
  } finally {
    if (deleteConversation && typeof deleteConversation.close === "function") {
      try { await deleteConversation.close(); } catch {}
    }
    if (cdp) {
      try {
        cdp.close();
      } catch {}
    }
  }
}
