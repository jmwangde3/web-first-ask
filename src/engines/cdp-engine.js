import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { getHomeDir, getPaths } from "../paths.js";
import { recoverBrowser } from "../browser/recovery.js";
import { connectCdp } from "../browser/cdp.js";
import * as defaultDriver from "../browser/driver.js";
import { classifyRunError } from "../browser/driver.js";
import { PROVIDER_RESTRICTION_REASONS } from "../constants.js";
import * as chatgptAdapter from "../browser/adapters/chatgpt.js";
import * as geminiAdapter from "../browser/adapters/gemini.js";
import * as claudeAdapter from "../browser/adapters/claude.js";
import { dispatchTrustedClick } from "../browser/humanize.js";
import { WfaError } from "../errors.js";
import { sha256, sleep as defaultSleep, uuid } from "../util.js";
import { archiveRepository, createGitBundle, createTextBundle } from "../repository-archive.js";
import * as defaultConversationStore from "../browser/conversation-store.js";
import { DEFAULT_MIN_INTERVAL_MS, enforceCooldown, recordLastTurn } from "../browser/cooldown.js";
import { acquireTurnLock } from "../broker/turn-lock.js";
import { pace as defaultPace } from "../browser/pacer.js";
import { withSendSlot as defaultWithSendSlot } from "../browser/stagger.js";
import { createProviderNetworkMonitor as defaultCreateNetworkMonitor } from "../browser/network-monitor.js";
import { downloadAllFromProvider as defaultDownloadAllFromProvider, waitForDownloadHydration as defaultWaitForDownloadHydration } from "../browser/downloads.js";
import { createPauseTracker, summarizePauses, appendPauseEvents } from "../stall-measurement.js";
import { providerFromUrl } from "./cdp-read.js";
import { captureComposerState, appendComposerCapture } from "../browser/composer-capture.js";

const DEFAULT_ADAPTERS = {
  chatgpt: chatgptAdapter,
  gemini: geminiAdapter,
  // F5: Claude adapter registered here; the broker turn validation,
  // conversation store, turn store and read path accept claude since the
  // coordinator wiring (backlog/d1-f9). Selectors remain UNVERIFIED
  // against the live Claude DOM — see adapters/claude.js.
  claude: claudeAdapter,
};

// ---------------------------------------------------------------------------
// F1 — Gemini Chat/Task mode selection (registry-level only).
// --mode is the window mode (background/visible/headless); the Gemini
// Chat/Task switch is a separate page-state mode, carried as `geminiMode`.
// ---------------------------------------------------------------------------
export const GEMINI_MODES = Object.freeze(["chat", "task"]);

// "task" when omitted/blank (round 15: the engine default is Task;
// --gemini-mode chat is the opt-out); the validated mode otherwise.
// Returns null for anything else so callers can reject it instead of
// guessing. Provider-aware callers must not use this for a blank value
// on a non-Gemini provider — see resolveGeminiMode.
export function normalizeGeminiMode(value) {
  if (value === undefined || value === null || String(value).trim() === "") return "task";
  const normalized = String(value).trim().toLowerCase();
  return GEMINI_MODES.includes(normalized) ? normalized : null;
}

export function resolveGeminiMode(provider, value) {
  // Omitted/blank: Task for Gemini, Chat for every other provider — a
  // "task" default must never reach a non-Gemini turn, where it would
  // fail below. (normalizeGeminiMode alone cannot decide this: it has
  // no provider.)
  if (value === undefined || value === null || String(value).trim() === "") {
    return String(provider ?? "").toLowerCase() === "gemini" ? "task" : "chat";
  }
  const mode = normalizeGeminiMode(value);
  if (mode === null) {
    throw new WfaError("INVALID_ARGUMENT", `Invalid --gemini-mode: ${value}. Must be chat or task.`);
  }
  if (mode === "task" && provider !== "gemini") {
    throw new WfaError("INVALID_ARGUMENT", "--gemini-mode task only applies to --provider gemini.");
  }
  return mode;
}

// ---------------------------------------------------------------------------
// Items 9 + 11 (round 12) — --code-task packaging + verification fallback.
// Round 15, item 4 — the package is now a real git bundle by default
// (createGitBundle: `git bundle create --all`), not the tracked-sources zip:
// a provider with git clones the bundle and verifies in the clone.
// The zip survives as the per-provider default where a bundle cannot be
// read (Gemini Chat has no git; Claude has no verified git capability)
// and as the fallback when bundle creation fails; round 17 adds the
// single concatenated text file as the ChatGPT default, where the web
// uploader rejects both .bundle and .zip at attach — plus the explicit
// --code-task-format text opt-out for any provider.
//
// --code-task auto-packages the working tree and appends verification
// instructions scoped by what the chosen provider can actually run
// (docs/provider-capabilities.md, verified 2026-11-26):
// - ChatGPT: git + Node 22 in its sandbox — it builds a clone from the
//   bundle, runs `git apply --check` and the full `npm test` itself and
//   reports the results.
// - Gemini Task: Node 18.20.4, below this repo's >=22.15.0 — it clones the
//   bundle (a local operation), runs what it can (git apply --check,
//   attempt the suite, report versions) and still hands over a diff -u
//   patch for the local run.
// - Gemini Chat: no git/node/npm/patch — it cannot verify at all and hands
//   over a diff -u patch; the local agent applies + checks + tests it.
// - Claude: no verified sandbox record — same patch handoff, and nothing
//   is claimed for it.
// The local apply + check + test is execution, not thinking, so it does
// not violate rule #11 (local agents must not think for wfa).
// ---------------------------------------------------------------------------

// Round 15, item 4 — which package --code-task ships. An explicit
// --code-task-format bundle|zip|text always wins. Otherwise the default follows
// what the provider's page can actually receive and its sandbox can read:
// ChatGPT gets the concatenated text file (round 17 — live verification
// 2026-11-28, REPORT-4f8f8db5.md, showed the web uploader rejects BOTH
// .bundle and .zip at attach, 2/2 each, while .txt attaches fine in D3),
// Gemini Task keeps the live-verified git bundle, and Gemini Chat and
// Claude keep the tracked-sources zip they can read.
export function resolveCodeTaskFormat({ provider, geminiMode = "task", format = null } = {}) {
  if (format !== undefined && format !== null && String(format).trim() !== "") {
    const normalized = String(format).trim().toLowerCase();
    if (normalized !== "bundle" && normalized !== "zip" && normalized !== "text") {
      throw new WfaError("INVALID_ARGUMENT", `Invalid --code-task-format: ${format}. Must be bundle, zip, or text.`);
    }
    return normalized;
  }
  const normalizedProvider = String(provider ?? "").toLowerCase();
  const mode = normalizeGeminiMode(geminiMode);
  if (normalizedProvider === "chatgpt") return "text";
  if (normalizedProvider === "gemini" && mode === "task") return "bundle";
  return "zip";
}

// Package the working tree once for a --code-task turn. Returns the
// package path/name/stats plus its format; the caller attaches the file
// and appends buildCodeTaskInstructions to the prompt. Bundle first: when
// bundle creation fails (no git binary, no commits, oversize) the
// tracked-sources zip is used instead — never silently, the reason travels
// in `warnings` and `fallback`. The text bundle degrades the same way
// (text -> zip). If the zip also fails (e.g. not a Git tree at all) its
// error propagates unchanged.
//
// Round 17, item 1 — the round-16 ChatGPT bundle -> zip pre-degrade is
// gone: the ChatGPT default is now the text bundle itself, because live
// verification 2026-11-28 (REPORT-4f8f8db5.md) showed the .zip attach
// fail 2/2 with ATTACH_UPLOAD_FAILED just like .bundle did — the
// uploader's file-type gate rejects archives, not one extension. The
// degrade chain keeps its general shape (bundle -> zip on creation
// failure, text -> zip on creation failure) so no failure is ever
// silent. An explicit --code-task-format bundle|zip on ChatGPT is still
// respected as-is (and will fail at attach the same way); Gemini Task
// keeps its live-verified bundle default.
export async function prepareCodeTask({ workspace, prompt = "", requestId = null, provider = null, geminiMode = "task", format = null, buildArchive = archiveRepository, buildBundle = createGitBundle, buildText = createTextBundle } = {}) {
  const workspaceRoot = path.resolve(workspace || process.cwd());
  const outDir = path.join(workspaceRoot, ".wfa");
  const effectiveFormat = resolveCodeTaskFormat({ provider, geminiMode, format });
  if (effectiveFormat === "zip") {
    const archive = await buildArchive({
      cwd: workspaceRoot,
      prompt,
      requestId,
      outDir,
    });
    return {
      archiveFile: archive.file,
      archiveName: path.basename(archive.file),
      stats: archive.stats,
      format: "zip",
      fallback: null,
      warnings: [],
    };
  }
  if (effectiveFormat === "text") {
    try {
      const textBundle = await buildText({
        cwd: workspaceRoot,
        prompt,
        requestId,
        outDir,
      });
      return {
        archiveFile: textBundle.file,
        archiveName: path.basename(textBundle.file),
        stats: textBundle.stats,
        format: "text",
        head: textBundle.head,
        branch: textBundle.branch,
        dirty: textBundle.dirty,
        warnings: textBundle.warnings ?? [],
        fallback: null,
      };
    } catch (error) {
      const reason = error?.message || String(error);
      const warning = `text bundle failed (${reason}); falling back to the tracked-sources zip.`;
      const archive = await buildArchive({
        cwd: workspaceRoot,
        prompt,
        requestId,
        outDir,
      });
      return {
        archiveFile: archive.file,
        archiveName: path.basename(archive.file),
        stats: archive.stats,
        format: "zip",
        warnings: [warning],
        fallback: { from: "text", reason },
      };
    }
  }
  try {
    const bundle = await buildBundle({ cwd: workspaceRoot, outDir, requestId });
    return {
      archiveFile: bundle.file,
      archiveName: path.basename(bundle.file),
      stats: bundle.stats,
      format: "bundle",
      head: bundle.head,
      branch: bundle.branch,
      dirty: bundle.dirty,
      warnings: bundle.warnings ?? [],
      fallback: null,
    };
  } catch (error) {
    const reason = error?.message || String(error);
    const warning = `git bundle failed (${reason}); falling back to the tracked-sources zip.`;
    const archive = await buildArchive({
      cwd: workspaceRoot,
      prompt,
      requestId,
      outDir,
    });
    return {
      archiveFile: archive.file,
      archiveName: path.basename(archive.file),
      stats: archive.stats,
      format: "zip",
      warnings: [warning],
      fallback: { from: "bundle", reason },
    };
  }
}

// Where the authoritative verification happens: the provider itself, or
// the local agent applying the provider's patch.
export function codeTaskVerification(provider) {
  return String(provider ?? "").toLowerCase() === "chatgpt" ? "provider" : "local-patch-handoff";
}

export function buildCodeTaskInstructions({ provider, geminiMode = "task", archiveName = "repository.zip", format = null, head = null, branch = null, dirty = false } = {}) {
  const normalizedProvider = String(provider ?? "").toLowerCase();
  const mode = normalizeGeminiMode(geminiMode);
  // Explicit format wins; otherwise the extension decides, so callers that
  // only pass archiveName (e.g. the round-12 tests with "repo.zip") keep
  // the exact zip wording they already assert. A .txt attachment is the
  // round-17 text bundle, never a git bundle: isBundle must not match it.
  const isText = String(format ?? "").toLowerCase() === "text" ||
    String(archiveName).toLowerCase().endsWith(".txt");
  const isBundle = String(format ?? "").toLowerCase() === "bundle" ||
    String(archiveName).toLowerCase().endsWith(".bundle");
  const zipLine = `The attached file ${archiveName} is a zip of this repository's tracked sources (paths inside are repository-relative). Extract it and read the files you need from there. Do not wait for pasted files and do not try to fetch the repository over the network. If a path you need is missing from the archive, name that exact path instead of guessing what it contains.`;
  const refText = [
    branch && branch !== "HEAD" ? `branch ${branch}` : null,
    head ? `commit ${String(head).slice(0, 12)}` : null,
  ].filter(Boolean).join(" at ");
  const bundleLine = `The attached file ${archiveName} is a git bundle of this repository${refText ? ` (${refText})` : ""}. Create a clone from it with \`git clone ${archiveName} repo\` and read the files you need from the clone. Do not wait for pasted files and do not try to fetch the repository over the network. If a path you need is missing from the clone, name that exact path instead of guessing what it contains.${dirty ? ` Note: the working tree had uncommitted changes when the bundle was created, so they are NOT in the bundle — the clone reflects the committed state${head ? ` at ${String(head).slice(0, 12)}` : ""} only.` : ""}`;
  const textLine = `The attached file ${archiveName} is a single text file concatenating this repository's tracked sources${refText ? ` (${refText})` : ""}. Each file starts with a header line of the form "===== <path> ====="; split the file on those header lines to recover the individual files (write them out under their paths) and read the ones you need from there. There is no repository to clone and nothing to unzip. Do not wait for pasted files and do not try to fetch the repository over the network. If a path you need is missing from the text file, name that exact path instead of guessing what it contains.${dirty ? ` Note: the working tree had uncommitted changes when the text file was created, so the recovered files may differ from the committed state${head ? ` at ${String(head).slice(0, 12)}` : ""}.` : ""}`;
  const archiveLine = isBundle ? bundleLine : isText ? textLine : zipLine;
  const sourceNoun = isBundle ? "the cloned sources" : isText ? "the sources recovered from the text file" : "the extracted sources";
  if (normalizedProvider === "chatgpt") {
    return [
      "CODE TASK — VERIFICATION (you CAN verify):",
      archiveLine,
      `Implement the request in ${sourceNoun}. Before delivering, verify your change in your sandbox: run \`git apply --check\` on your patch and the full \`npm test\`, and report the exact results (including the Node/npm versions and any failures) — do not claim a green run you did not perform. Deliver complete replacement contents for every changed or new file, not a plan or a diff-only summary.`,
    ].join("\n");
  }
  if (normalizedProvider === "gemini" && mode === "task") {
    return [
      "CODE TASK — VERIFICATION (partial — hand over a patch):",
      archiveLine,
      `${isBundle ? "If cloning the bundle fails in your sandbox, report the exact error and stop — do not guess at the sources. " : ""}Implement the request in ${sourceNoun}. Your sandbox runs Node 18.20.4, which is BELOW this repository's Node >= 22.15.0 requirement, so a full \`npm test\` there may not reflect the real result: run \`git apply --check\` on your patch, attempt the test suite, and report the Node version and the exact outcome of each step (including anything you could not run). Always deliver your change as a complete unified diff (\`diff -u\`) for every changed or new file, so the local agent can apply it and run \`git apply --check\` and the full \`npm test\` locally. Do not claim a verified result the local run has not confirmed.`,
    ].join("\n");
  }
  if (normalizedProvider === "gemini") {
    return [
      "CODE TASK — VERIFICATION (you CANNOT verify — hand over a patch):",
      archiveLine,
      `${isBundle ? "Your sandbox has no git, so you cannot clone this bundle — say so plainly instead of guessing at the sources. " : ""}Implement the request in ${sourceNoun}. Your sandbox has no git, node, npm or patch and cannot run \`npm test\` — do NOT claim to have run any check or test. Deliver your change as a complete unified diff (\`diff -u\`) for every changed or new file. The local agent will apply your patch and run \`git apply --check\` and the full \`npm test\` locally; say plainly what you could not verify so the local run can check it.`,
    ].join("\n");
  }
  return [
    "CODE TASK — VERIFICATION (unverified sandbox — hand over a patch):",
    archiveLine,
    `${isBundle ? "This workflow has no verified record of your sandbox cloning a git bundle — if you cannot clone it, say so plainly instead of guessing at the sources. " : ""}Implement the request in ${sourceNoun}. This workflow has no verified record of your sandbox running \`git apply --check\` or \`npm test\`, so do NOT claim to have run them. Deliver your change as a complete unified diff (\`diff -u\`) for every changed or new file. The local agent will apply your patch and run \`git apply --check\` and the full \`npm test\` locally; say plainly what you could not verify so the local run can check it.`,
  ].join("\n");
}

// F1: press the Task switch (or confirm it is already pressed) via the
// adapter's page JS, then read the mode back so the turn records what it
// actually ran in. Throws GEMINI_MODE_FAILED on any non-success so the
// turn fails closed before typing — a turn must never claim Task mode it
// did not confirm. `chat` is a no-op confirmation, not a click, when the
// page is already on Chat. The adapter JS itself polls (bounded 5 s) for
// the Task control, which renders later than waitForEditor, and for task
// mode the aria-pressed flip is the primary evidence; the composer
// placeholder ("Describe a task") is secondary (R20: placeholder
// unconfirmed with aria-pressed correct still reports success, with
// placeholderVerified false) — this function only relays that outcome
// and re-checks the mode.
//
// Round 61 (D17): trusted-first toggle. When the adapter offers
// buildTaskModeRectJs, the switch is pressed with a real
// Input.dispatchMouseEvent (isTrusted: true) instead of the in-page
// button.click() (isTrusted: false). The probe reports the current
// pressed state, so a page already in the wanted mode is never clicked
// ("already"); a trusted click that flips the mode is confirmed by a
// state re-read. Any probe/click/confirm failure falls back to the
// in-page toggle below (mechanism "js-fallback") — that JS is
// state-aware (it re-checks before clicking), so a trusted click that
// already flipped the mode is never double-clicked. The mechanism is
// recorded as modeClickMechanism ("trusted" | "js-fallback" |
// "already" | "unsupported") so live verification can tell them apart.
// The trusted path uses trajectory "direct": the engine holds no prior
// mouse position to curve from (no `from` exists this early in the
// turn); the isTrusted event itself is the improvement over .click().
export async function applyGeminiMode(cdp, sessionId, adapter, mode, {
  dispatchClick = dispatchTrustedClick,
} = {}) {
  if (mode !== "task" && mode !== "chat") {
    throw new WfaError("INVALID_ARGUMENT", `Invalid gemini mode: ${mode}. Must be chat or task.`);
  }
  if (!cdp || typeof cdp.send !== "function" || typeof sessionId !== "string" || !sessionId) {
    throw new WfaError("GEMINI_MODE_FAILED", "A CDP client and session are required to select the Gemini mode");
  }
  if (typeof adapter?.buildTaskModeJs !== "function") {
    return { applied: false, mode, step: "unsupported", reason: "adapter_mode_not_supported", modeClickMechanism: "unsupported" };
  }
  if (typeof adapter?.buildTaskModeRectJs === "function" && typeof dispatchClick === "function") {
    try {
      const rectRes = await cdp.send("Runtime.evaluate", {
        expression: adapter.buildTaskModeRectJs(),
        returnByValue: true,
      }, sessionId);
      const rect = rectRes?.result?.value;
      if (rect?.center && Number.isFinite(rect.center.x) && Number.isFinite(rect.center.y)) {
        const wantedPressed = mode === "task";
        if (rect.pressed === wantedPressed) {
          return {
            applied: false, already: true, mode, step: "already",
            typedBeforeClick: null, placeholderVerified: false, placeholder: null,
            modeClickMechanism: "already",
          };
        }
        await dispatchClick(cdp, sessionId, rect.center, { trajectory: "direct" });
        if (typeof adapter.buildGeminiModeStateJs === "function") {
          const stateRes = await cdp.send("Runtime.evaluate", {
            expression: adapter.buildGeminiModeStateJs(),
            returnByValue: true,
          }, sessionId);
          const state = stateRes?.result?.value;
          if (state && typeof state.mode === "string" && state.mode === mode) {
            const placeholder = typeof state.placeholder === "string" ? state.placeholder : null;
            const taskPlaceholders = Array.isArray(adapter.taskModePlaceholderTexts)
              ? adapter.taskModePlaceholderTexts : [];
            return {
              applied: true, already: false, mode, step: "clicked",
              typedBeforeClick: null,
              placeholderVerified: mode === "task" && typeof placeholder === "string" &&
                taskPlaceholders.some((want) => placeholder.includes(want)),
              placeholder,
              modeClickMechanism: "trusted",
            };
          }
        }
      }
    } catch {
      // Fall through to the in-page toggle below.
    }
  }
  const toggleRes = await cdp.send("Runtime.evaluate", {
    expression: adapter.buildTaskModeJs(mode),
    returnByValue: true,
    awaitPromise: true,
  }, sessionId);
  const toggle = toggleRes?.result?.value;
  if (!toggle || toggle.success !== true) {
    throw new WfaError(
      "GEMINI_MODE_FAILED",
      `Gemini ${mode} mode could not be selected: ${toggle?.reason || "unknown"}`
    );
  }
  let confirmedMode = toggle.mode || mode;
  if (typeof adapter.buildGeminiModeStateJs === "function") {
    try {
      const stateRes = await cdp.send("Runtime.evaluate", {
        expression: adapter.buildGeminiModeStateJs(),
        returnByValue: true,
      }, sessionId);
      const state = stateRes?.result?.value;
      if (state && typeof state.mode === "string" && state.mode !== "unknown") {
        confirmedMode = state.mode;
      }
    } catch {}
  }
  if (confirmedMode !== mode) {
    throw new WfaError(
      "GEMINI_MODE_FAILED",
      `Gemini mode mismatch after toggle: requested ${mode}, page reports ${confirmedMode}`
    );
  }
  return {
    applied: toggle.step === "clicked",
    already: toggle.step === "already",
    mode: confirmedMode,
    step: toggle.step || null,
    typedBeforeClick: Number.isInteger(toggle.typedBeforeClick) ? toggle.typedBeforeClick : null,
    // F1: placeholder verification from the toggle (task mode only;
    // false/null when the adapter did not report one).
    placeholderVerified: toggle.placeholderVerified === true,
    placeholder: typeof toggle.placeholder === "string" ? toggle.placeholder : null,
    modeClickMechanism: "js-fallback",
  };
}

function isConversationInvalidated(classifier, reason, message) {
  if (String(reason || "").toLowerCase() === "conversation_invalidated") {
    return true;
  }
  const detail = [reason, message]
    .filter((value) => typeof value === "string" && value.trim())
    .join(" ");
  if (!detail) {
    return false;
  }
  try {
    return classifier(new Error(detail))?.code === "CONVERSATION_INVALIDATED";
  } catch {
    return false;
  }
}

async function readCurrentUrl(cdp, sessionId) {
  if (!cdp || !sessionId) return "";
  try {
    const result = await cdp.send("Runtime.evaluate", {
      expression: "window.location.href",
      returnByValue: true,
    }, sessionId);
    return typeof result?.result?.value === "string" ? result.result.value : "";
  } catch {
    return "";
  }
}

// R32 item 3: browser-authoritative URL of one tab, from the target
// list — it reports the tab URL without touching the page's JS context,
// so it still answers when Runtime.evaluate fails (timeout, detached
// session, wedged main world). Only the exact targetId is ever adopted;
// another tab's URL, or a missing entry, yields "" and the caller keeps
// the previous URL honestly instead of fabricating one.
async function readTargetListUrl(cdp, targetId) {
  if (!cdp || typeof targetId !== "string" || !targetId) return "";
  try {
    const targets = await cdp.send("Target.getTargets", {});
    const match = Array.isArray(targets?.targetInfos)
      ? targets.targetInfos.find((target) => target?.targetId === targetId)
      : null;
    return typeof match?.url === "string" ? match.url : "";
  } catch {
    return "";
  }
}

export function isSameProviderConversationUrl(adapterUrl, targetUrl) {
  try {
    const provider = new URL(adapterUrl);
    const target = new URL(targetUrl);
    return provider.protocol === "https:" && target.protocol === "https:" && provider.hostname === target.hostname;
  } catch {
    return false;
  }
}

async function performSessionCleanup({
  driver,
  cdp,
  adapter,
  cleanupTargetUrl,
  home,
  provider,
  conversationId,
  conversationStore,
  reportError,
  signal,
}) {
  if (!cleanupTargetUrl || signal?.aborted) {
    return { status: "skipped", reason: signal?.aborted ? "aborted" : "no_target", url: cleanupTargetUrl || null };
  }

  if (!isSameProviderConversationUrl(adapter?.url, cleanupTargetUrl)) {
    return { status: "skipped", reason: "target_url_rejected", url: cleanupTargetUrl };
  }

  let cleanupTab = null;
  try {
    cleanupTab = await driver.openTab(cdp, cleanupTargetUrl, { timeoutMs: 15000 });
    if (signal?.aborted) {
      return { status: "skipped", reason: "aborted", url: cleanupTargetUrl };
    }

    const script = typeof adapter.buildDeleteConversationJs === "function"
      ? adapter.buildDeleteConversationJs(cleanupTargetUrl)
      : null;

    if (!script) {
      return { status: "skipped", reason: "adapter_delete_not_supported", url: cleanupTargetUrl };
    }

    const evalResult = await cdp.send("Runtime.evaluate", {
      expression: script,
      awaitPromise: true,
      returnByValue: true,
    }, cleanupTab.sessionId);

    const res = evalResult?.result?.value;
    if (res && res.success) {
      try {
        if (typeof conversationStore.markDeleted === "function") {
          await conversationStore.markDeleted(home, provider, conversationId, cleanupTargetUrl, "deleted");
        }
      } catch (err) {
        await reportError("markDeleted", err);
      }
      return { status: "deleted", url: cleanupTargetUrl };
    }

    try {
      if (typeof conversationStore.markDeleted === "function") {
        await conversationStore.markDeleted(home, provider, conversationId, cleanupTargetUrl, "failed");
      }
    } catch (err) {
      await reportError("markDeleted", err);
    }

    return {
      status: "failed",
      reason: res?.reason || "delete_eval_failed",
      url: cleanupTargetUrl,
      // Round 18, item 1: pass the adapter's delete diagnostics through so
      // evidence.sessionCleanup carries them (menu-not-opened vs
      // item-not-found) instead of only the reason code.
      ...(res?.diagnostics ? { diagnostics: res.diagnostics } : {}),
    };
  } catch (error) {
    try {
      if (typeof conversationStore.markDeleted === "function") {
        await conversationStore.markDeleted(home, provider, conversationId, cleanupTargetUrl, "failed");
      }
    } catch (err) {
      await reportError("markDeleted", err);
    }
    await reportError("sessionCleanup", error);
    return {
      status: "failed",
      reason: error?.message || String(error),
      url: cleanupTargetUrl,
    };
  } finally {
    if (cleanupTab && cleanupTab.targetId) {
      try {
        await cdp.send("Target.closeTarget", { targetId: cleanupTab.targetId });
      } catch {}
    }
  }
}

function isSameConversationUrl(provider, actualUrl, expectedUrl) {
  if (
    !defaultConversationStore.isValidConversationUrl(provider, actualUrl) ||
    !defaultConversationStore.isValidConversationUrl(provider, expectedUrl)
  ) {
    return false;
  }
  try {
    const actual = new URL(actualUrl);
    const expected = new URL(expectedUrl);
    return actual.hostname === expected.hostname &&
      actual.pathname.replace(/\/+$/, "") === expected.pathname.replace(/\/+$/, "");
  } catch {
    return false;
  }
}

// Round 61 (D17): per-provider in-flight slot. The turn lock is keyed
// per conversation, so it never stops two NEW conversations on the same
// provider starting in the same second. The slot reuses the same bakery
// lock with one fixed conversation id per provider, so at most one turn
// per provider can hold it at a time — across processes, not just
// in-process. Contenders wait at most PROVIDER_SLOT_TIMEOUT_MS, then
// fail fast with PROVIDER_TURN_IN_FLIGHT (never queue behind a
// minutes-long turn).
export const PROVIDER_SLOT_CONVERSATION_ID = "__wfa_provider_slot__";
export const PROVIDER_SLOT_TIMEOUT_MS = 2000;

// Round 61 (D17): fail-closed reasons. A turn that ends with one of
// these stopped before submit because the provider UI itself failed
// (mode toggle / upload preparation); starting another turn against the
// same provider — a repo-fallback turn, or the next queued broker turn —
// would hammer the same broken UI. See applyRepoFallback and the broker
// drain (server.js).
export const FAIL_CLOSED_REASONS = Object.freeze(new Set([
  "gemini_mode_failed",
  "attach_upload_failed",
]));

export function isFailClosedReason(reason) {
  return FAIL_CLOSED_REASONS.has(String(reason ?? "").toLowerCase());
}

export async function runCdpTurn({
  provider,
  prompt,
  home,
  files = [],
  conversationId = null,
  mode = "background",
  // F1: Gemini Chat/Task page mode. No default here: resolveGeminiMode
  // supplies it (Task for Gemini, Chat for other providers — "task" is
  // only valid with --provider gemini). "chat" is the opt-out. This is
  // NOT the window mode — that is `mode` above.
  geminiMode,
  // Round 71 (neon): provider-native Temporary Chat for a one-shot
  // turn — the turn leaves no conversation behind. Opt-in only
  // (--temp-chat, default off); never combined with --conversation-id
  // (the CLI rejects that). ChatGPT navigates to its temporary-chat
  // URL; Gemini enables it via the toolbar button after the tab opens.
  tempChat = false,
  chromePath,
  settleMs = 4000,
  stallTimeoutMs = 420000,
  hardTimeoutMs = 900000,
  minIntervalMs,
  // Coordinator wiring: requestId identifies this run for pause logs,
  // composer captures and F7 created-by-run provenance; downloadDir
  // (F4) captures provider-produced attachments after completion.
  requestId = null,
  downloadDir = null,
  onWait,
  onProgress,
  keepBrowser = false,
  signal,
  deps = {},
} = {}) {
  const startTime = Date.now();

  if (!provider || typeof provider !== "string") {
    throw new WfaError("INVALID_ARGUMENT", "Option --provider is required. Must be chatgpt, gemini, or claude.");
  }

  const normalizedProvider = provider.toLowerCase();
  const adapters = deps.adapters || DEFAULT_ADAPTERS;
  const adapter = adapters[normalizedProvider];
  if (!adapter) {
    throw new WfaError("INVALID_ARGUMENT", `Unsupported provider "${provider}". Must be chatgpt, gemini, or claude.`);
  }
  // F1: validated here, next to adapter selection; the toggle itself runs
  // after waitForEditor, before typing (see the F1 block below).
  const resolvedGeminiMode = resolveGeminiMode(normalizedProvider, geminiMode);

  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new WfaError("EMPTY_PROMPT", "Prompt text is empty or missing.");
  }

  const effectiveHome = home || getHomeDir();
  const normalizedConversationId = typeof conversationId === "string" && conversationId.trim()
    ? conversationId
    : null;
  const conversationStore = deps.conversationStore || defaultConversationStore;
  const reportConversationStoreError = async (operation, error) => {
    if (typeof deps.onConversationStoreError === "function") {
      try {
        await deps.onConversationStoreError(operation, error);
      } catch {}
      return;
    }
    try {
      console.warn(`[cdp] conversation store ${operation} failed: ${error?.message || String(error)}`);
    } catch {}
  };
  const markConversationInvalid = async (reason) => {
    if (!normalizedConversationId || typeof conversationStore.markInvalid !== "function") return;
    try {
      await conversationStore.markInvalid(
        effectiveHome,
        normalizedProvider,
        normalizedConversationId,
        reason
      );
    } catch (error) {
      await reportConversationStoreError("markInvalid", error);
    }
  };
  const sleepFn = deps.sleep || defaultSleep;
  const enforce = deps.enforceCooldown || enforceCooldown;
  const withSendSlot = deps.withSendSlot || defaultWithSendSlot;
  await enforce(effectiveHome, normalizedProvider, {
    minIntervalMs,
    now: deps.now || Date.now,
    sleep: sleepFn,
    onWait,
    // F6: per-provider cooldown from config (deps.config, loaded by the
    // broker starter); defaults apply when no config is supplied.
    ...(deps.config?.cooldown !== undefined ? { config: deps.config.cooldown } : {}),
  });

  if (signal?.aborted) {
    return {
      status: "failed",
      text: "",
      reason: "cancelled",
      evidence: null,
      conversationUrl: "",
      browser: null,
      elapsedMs: Date.now() - startTime,
    };
  }

  // R36/item 6 (N2 / requirement 13): ChatGPT is never headless —
  // Cloudflare blocks standard headless for ChatGPT, so a headless
  // request is downgraded to headful-hidden (background), never run as
  // real headless and never failed. Gemini keeps headless. Every result
  // reports the effective mode and, when downgraded, the requested mode
  // and the reason — never silently.
  const headlessDowngraded = normalizedProvider === "chatgpt" && mode === "headless";
  const effectiveMode = headlessDowngraded ? "background" : mode;
  const browserMode = headlessDowngraded
    ? { mode: effectiveMode, modeRequested: "headless", modeDowngradeReason: "chatgpt-headless-unsupported" }
    : { mode };
  let recoveryMode;
  if (mode === "background" || mode === "visible" || mode === "headless") {
    // launchChrome now understands all three modes, so pass them through
    // instead of collapsing background and visible into the same window state.
    recoveryMode = effectiveMode;
  } else {
    throw new WfaError("INVALID_ARGUMENT", `Invalid mode: ${mode}. Must be background, visible, or headless.`);
  }

  const recover = deps.recoverBrowser || recoverBrowser;
  const connect = deps.connectCdp || connectCdp;
  const driver = deps.driver || defaultDriver;
  const classifyError = driver.classifyRunError || classifyRunError;

  let terminalStatus = "failed";
  let terminalHasAnswer = false;
  let targetId = null;
  let conversationUrl = "";
  // R32 item 3: which source the completion-time URL refresh used
  // ("evaluate" | "targets" | "none"); null until the refresh runs, so
  // only the completion path carries it in evidence.
  let urlRefresh = null;
  let submitted = false;
  let submittedAt = null;
  // R45/item 13: whether the submit step was entered (submitTurn was
  // called). Distinct from `submitted`: a submit that throws
  // SEND_UNCONFIRMED may still have sent, so the tab is kept; only a
  // turn that never reached submit has a provably blank work tab.
  let submitStarted = false;
  // Round 12, item 3 follow-up: per-poll ACK samples from submitTurn
  // (driver attaches ackSamples to its success return and to the
  // SEND_UNCONFIRMED error). Carried here so the terminal evidence
  // surfaces them; null unless submitTurn reported any.
  let submitAckSamples = null;
  // Round 65 (F10): the opt-in input-event trace (driver.installInputTrace
  // / readInputTrace), read back after submit and carried into the
  // terminal evidence the same way as the ACK samples; null unless the
  // trace was enabled (WFA_INPUT_TRACE=1 / deps.inputTrace) and the
  // read returned a log.
  let inputTrace = null;
  // F13: which click mechanism submitTurn used ("trusted" or
  // "js-fallback"); carried into the terminal evidence the same way
  // as the ACK samples, so live verification can tell them apart.
  let submitClickMechanism = null;
  // Round 61 (D17): which path pressed the upload trigger
  // ("trusted" | "js-fallback" | "trusted_then_js_fallback" | "none").
  let attachUploadClickMechanism = null;
  // R41/item 1b: which submit path submitTurn took ("click" |
  // "enter-fallback" | "enter"); carried the same way. The R40 live
  // double-turn question (userTurns=2, baseline 0, no retry) has
  // exactly one in-code second-submit path — the Enter fallback after
  // a click whose landing the ACK poll missed — so the method plus the
  // ACK samples is what settles it from evidence. submitTurn is
  // called exactly once per turn (see below); nothing else re-submits.
  let submitMethod = null;
  let typeRes = null;
  let turnLock = null;
  // Round 61 (D17): the per-provider in-flight slot, held for the whole
  // turn and released in the outer finally next to turnLock (see below).
  let providerSlot = null;
  // F1: outcome of the Gemini mode toggle/state read for this turn (null
  // unless provider is gemini and a mode was selected or observed).
  let geminiModeResult = null;

  const withTerminalStatus = (result) => {
    if (!result || typeof result !== "object") return result;
    if (typeof result.status === "string") {
      terminalStatus = result.status;
      terminalHasAnswer = result.status === "completed" &&
        typeof result.text === "string" && result.text.trim().length > 0;
    }
    // Round 13, item 4 (REPORT-98994776 §4.5): the turn's Gemini mode
    // used to be recorded only on the completion path (and the
    // post-submit attachment path), so a turn that failed after the
    // mode step — R1 ended send_unconfirmed with the page verifiably
    // in Task mode — came back with no geminiMode at all. Every
    // terminal result now carries it: the observed mode when the mode
    // step ran (including step "already", i.e. the page was already in
    // the target mode, applied:false), else the requested resolved
    // mode, exactly as the completion path already reported it.
    // Recording only — the mode switch itself is untouched.
    // Round 16, item 4 (R15 live): a chat turn completed with top-level
    // "chat" but no evidence.geminiMode — the chat-mode state read runs
    // once, right after the editor is ready, and the Task control
    // renders later, so the read returns mode "unknown" and
    // geminiModeResult stays null. The top level already falls back to
    // the requested resolved mode; the evidence now does the same, so
    // every Gemini terminal result carries the mode object. When the
    // page was never observed, step "requested" says so honestly
    // instead of claiming an observation (already is null: unknown).
    // Gated on Gemini: other providers must never gain a geminiMode
    // object in evidence — the CLI copies evidence verbatim.
    const evidenceGeminiMode = normalizedProvider === "gemini"
      ? (geminiModeResult ?? {
          applied: false,
          already: null,
          mode: resolvedGeminiMode,
          step: "requested",
          typedBeforeClick: null,
          placeholderVerified: false,
          placeholder: null,
          modeClickMechanism: null,
        })
      : null;
    const evidence = result.evidence;
    return {
      ...result,
      ...(result.geminiMode == null
        ? { geminiMode: geminiModeResult?.mode ?? resolvedGeminiMode }
        : {}),
      ...(evidence && typeof evidence === "object" &&
          evidenceGeminiMode && evidence.geminiMode == null
        ? { evidence: { ...evidence, geminiMode: evidenceGeminiMode } }
        : {}),
      ...(targetId ? { targetId } : {}),
      ...(result.conversationUrl || conversationUrl
        ? { conversationUrl: result.conversationUrl || conversationUrl }
        : {}),
    };
  };

  try {
    // 三方裁决 2026-11-24：turn 级互斥，防止多进程共用同一 Chrome profile 时互相导航。
    // 冲突时排队，超时抛 CONCURRENT_TURN_BUSY（绝不静默抢占/重发）。
    if (!deps.skipTurnLock) {
      const acquireFn = deps.acquireTurnLock || acquireTurnLock;
      turnLock = await acquireFn(effectiveHome, normalizedProvider, {
        turnId: normalizedConversationId,
        conversationId: normalizedConversationId,
        sleep: sleepFn,
        signal,
        now: deps.lockNow || deps.now,
      });
    }

    // Round 61 (D17): per-provider in-flight slot. The turn lock above
    // is per conversation — anonymous turns get a UNIQUE key, so it
    // never stops two NEW conversations on the same provider starting
    // in the same second (that is how 4 Gemini Task sessions started
    // in the same second on 2026-11-30). The slot is one bakery lock
    // per provider (same acquireTurnLock, fixed slot conversation id),
    // held for the whole turn. A contender fails fast with
    // PROVIDER_TURN_IN_FLIGHT instead of queueing behind a
    // minutes-long turn; the broker scheduler (queue.js) already queues
    // per provider, so broker turns almost never trip this — it bites
    // for direct CLI processes that bypass the broker.
    if (!deps.skipTurnLock) {
      const acquireFn = deps.acquireTurnLock || acquireTurnLock;
      try {
        providerSlot = await acquireFn(effectiveHome, normalizedProvider, {
          turnId: requestId ?? normalizedConversationId,
          conversationId: PROVIDER_SLOT_CONVERSATION_ID,
          timeoutMs: PROVIDER_SLOT_TIMEOUT_MS,
          sleep: sleepFn,
          signal,
          now: deps.lockNow || deps.now,
        });
      } catch (error) {
        if (error?.code === "CONCURRENT_TURN_BUSY") {
          throw new WfaError("PROVIDER_TURN_IN_FLIGHT", `Another turn for provider ${normalizedProvider} is already in flight; wait for it to finish before starting a new one. At most one in-flight turn per provider (round 61, D17).`);
        }
        throw error;
      }
    }

    const recovery = await recover({
      home: effectiveHome,
      mode: recoveryMode,
      chromePath,
      probes: deps.probes,
    });

    if (signal?.aborted) {
      return withTerminalStatus({
        status: "failed",
        text: "",
        reason: "cancelled",
        evidence: null,
        conversationUrl: "",
        browser: null,
        elapsedMs: Date.now() - startTime,
      });
    }

    if (recovery.action === "RECOVERY_REQUIRED") {
      return withTerminalStatus({
        status: "needs_human",
        text: "",
        reason: recovery.reason,
        evidence: recovery.evidence,
        conversationUrl: "",
        browser: null,
        elapsedMs: Date.now() - startTime,
      });
    }

    if (!recovery.chrome?.port) {
      return withTerminalStatus({
        status: "failed",
        text: "",
        reason: String(recovery.reason || "chrome_port_missing").toLowerCase(),
        evidence: recovery.evidence || null,
        conversationUrl: "",
        browser: null,
        elapsedMs: Date.now() - startTime,
      });
    }

    let cdp = null;
    let sessionId = null;
    conversationUrl = adapter.url || "";
    // Round 71 (main): the passive 429 monitor's state lives OUTSIDE
    // the try below — a `let` inside try is block-scoped and invisible
    // to the finally that disposes the monitor. The attach function
    // itself is defined here too so both the try body and the finally
    // share the same bindings.
    let networkRestriction = null;
    let networkMonitor = null;
    const createNetworkMonitor = deps.createNetworkMonitor || defaultCreateNetworkMonitor;
    const attachNetworkMonitor = async (attachedTab) => {
      if (networkMonitor || !cdp?.ws || !attachedTab?.sessionId) return;
      try {
        networkMonitor = createNetworkMonitor({
          cdp,
          provider: normalizedProvider,
          onRestriction: (restriction) => {
            if (!networkRestriction) networkRestriction = restriction;
          },
        });
        await networkMonitor.attach(attachedTab.sessionId);
      } catch {
        networkMonitor = null;
      }
    };
    const networkRestrictionError = () => {
      if (!networkRestriction) return null;
      return new WfaError(
        "PROVIDER_RATE_LIMITED",
        `Provider rate limited for ${normalizedProvider} (HTTP 429 on a first-party request, signal: network_http_429)`,
        { details: { signal: "network_http_429", httpStatus: 429, provider: normalizedProvider } }
      );
    };
    let storedSession = null;
    let restoreUrl = null;
    let cleanupTargetUrl = null;

    if (normalizedConversationId && typeof conversationStore.loadSession === "function") {
      try {
        storedSession = await conversationStore.loadSession(
          effectiveHome,
          normalizedProvider,
          normalizedConversationId
        );
      } catch (error) {
        await reportConversationStoreError("loadSession", error);
      }
      if (
        storedSession &&
        !storedSession.invalidated &&
        defaultConversationStore.isValidConversationUrl(normalizedProvider, storedSession.conversationUrl)
      ) {
        restoreUrl = storedSession.conversationUrl;
      } else if (
        storedSession &&
        storedSession.invalidated &&
        defaultConversationStore.isValidConversationUrl(normalizedProvider, storedSession.conversationUrl)
      ) {
        const alreadyDeleted = Array.isArray(storedSession.retired) && storedSession.retired.some(
          (r) => r.conversationUrl === storedSession.conversationUrl && r.deletedAt != null
        );
        if (!alreadyDeleted) {
          cleanupTargetUrl = storedSession.conversationUrl;
        }
      }
    }

    const tryCancelActiveGeneration = async () => {
      if (submitted && cdp && sessionId) {
        try {
          await Promise.race([
            (async () => {
              await cdp.send("Input.dispatchKeyEvent", {
                type: "rawKeyDown",
                windowsVirtualKeyCode: 27,
                key: "Escape",
                code: "Escape",
              }, sessionId);
              await cdp.send("Input.dispatchKeyEvent", {
                type: "keyUp",
                windowsVirtualKeyCode: 27,
                key: "Escape",
                code: "Escape",
              }, sessionId);
            })(),
            new Promise((r) => setTimeout(r, 450)),
          ]);
        } catch {}
      }
    };

    try {
      cdp = await connect(recovery.chrome.port);
      const ensureAnchor = typeof driver.ensureAnchorTab === "function"
        ? driver.ensureAnchorTab
        : (deps.driver ? null : defaultDriver.ensureAnchorTab);
      if (typeof ensureAnchor === "function") {
        // R36/item 6 (N2): the anchor is still ensured (browser
        // keepalive); its id is not recorded — nothing below needs it.
        await ensureAnchor(cdp);
      }
      // Round 65 (D19): the R37/item 4 (N2) minimize is REMOVED. It
      // minimized a freshly launched background-mode window as soon as
      // the anchor tab existed, because Windows may give a fresh
      // headful window the foreground on creation (R36 live saw the
      // foreground pid change 35316 -> 29316) and "a minimized window
      // cannot hold the foreground". But round-64 live verification
      // showed the minimize defeats the round-61/63 on-screen window
      // goal (D17 exposure ①): during the turn the provider page sees
      // screenX/screenY = -25600, i.e. the window is off-screen for
      // the whole interaction — the very fingerprint the on-screen
      // fixed per-profile position was meant to remove. Foreground
      // protection is now owned by the round-61 sink (HWND_BOTTOM +
      // focus restore in launch.js, background mode only), live-verified
      // on Windows 2026-12-01 and again in round 64 (foreground handle
      // unchanged during launch). The sink runs at launch for exactly
      // the SAFE_START launches the minimize covered; if the sink
      // fails, the launch still succeeds with the window visible at
      // its fixed position — the accepted round-61 design. So in
      // background mode the window is never minimized here; ADOPT was
      // never touched and still is not.
      if (signal?.aborted) {
        const err = new Error("Operation cancelled");
        err.code = "CANCELLED";
        throw err;
      }

      // Round 71 (main): passive first-party HTTP 429 monitor — an
      // additional F14 restriction-signal source (see
      // src/browser/network-monitor.js). Attached to the work-tab
      // session before the first navigation, via driver.openTab's
      // onAttached hook, so it sees the initial document request; the
      // direct attach below covers injected drivers that ignore the
      // hook. The monitor only records the FIRST restriction — the
      // turn checks it before submit (after waitForEditor and right
      // before the send slot). Best-effort: an attach failure leaves
      // networkMonitor null and the turn continues with DOM-only
      // detection. State + attach function are declared before the try
      // (above); disposed in the turn's finally below.
      // Round 71 (neon): Temporary Chat — ChatGPT navigates straight
      // to its temporary-chat URL; Gemini (no such URL) enables it via
      // the toolbar button after the tab opens, below. A restored
      // conversation never uses temp chat: restoreUrl wins.
      const useTempChatUrl = Boolean(tempChat && !restoreUrl && adapter.temporaryChatUrl);
      let tempChatApplied = useTempChatUrl;
      const targetUrl = restoreUrl || (useTempChatUrl ? adapter.temporaryChatUrl : adapter.url);
      conversationUrl = targetUrl || "";
      const tab = await driver.openTab(cdp, targetUrl, {
        timeoutMs: hardTimeoutMs,
        onAttached: attachNetworkMonitor,
      });
      targetId = tab.targetId;
      sessionId = tab.sessionId;
      // Injected drivers may implement the older openTab signature and
      // ignore onAttached — attach as soon as their tab is returned;
      // the default driver attaches before its first navigation.
      await attachNetworkMonitor(tab);
      // Round 65 (F10): opt-in input-event trace. The session exists
      // before navigation, so this is the injection point the verifier
      // probes never had — Page.addScriptToEvaluateOnNewDocument runs
      // on every new document in this target, including the provider
      // page after navigate. Gated on WFA_INPUT_TRACE=1 (or
      // deps.inputTrace); best-effort, never fails the turn; zero
      // impact when off. The log is read back after submit (below) and
      // carried into the terminal evidence.
      const inputTraceEnabled = deps.inputTrace === true || process.env.WFA_INPUT_TRACE === "1";
      if (inputTraceEnabled) {
        try {
          const installFn = typeof driver.installInputTrace === "function"
            ? driver.installInputTrace
            : (deps.driver ? null : defaultDriver.installInputTrace);
          if (installFn) await installFn(cdp, sessionId);
        } catch {}
      }
      const readInputTrace = async () => {
        if (!inputTraceEnabled) return null;
        try {
          const readFn = typeof driver.readInputTrace === "function"
            ? driver.readInputTrace
            : (deps.driver ? null : defaultDriver.readInputTrace);
          return readFn ? await readFn(cdp, sessionId) : null;
        } catch {
          return null;
        }
      };
      // Round 71 (neon): Gemini Temporary Chat has no dedicated URL —
      // enable it via the toolbar button now that the tab exists, before
      // the editor wait. Best-effort: a missing button leaves
      // tempChatApplied false and the turn proceeds as a normal turn
      // (the cleanup skip below only applies when it actually applied).
      if (tempChat && !restoreUrl && !tempChatApplied) {
        try {
          const enableTempChatFn = typeof driver.enableTempChat === "function"
            ? driver.enableTempChat
            : (deps.driver ? null : defaultDriver.enableTempChat);
          if (enableTempChatFn) {
            const tcRes = await enableTempChatFn(cdp, sessionId, adapter, { sleep: sleepFn, signal });
            tempChatApplied = Boolean(tcRes?.applied);
          }
        } catch {}
      }
      if (typeof onProgress === "function") {
        onProgress({ conversationUrl, targetId });
      }
      if (signal?.aborted) {
        const err = new Error("Operation cancelled");
        err.code = "CANCELLED";
        throw err;
      }

      await driver.waitForEditor(cdp, sessionId, adapter, {
        timeoutMs: hardTimeoutMs,
        sleep: sleepFn,
        signal,
      });
      // Round 71: a first-party HTTP 429 seen while the page loaded
      // fails the turn fast here, before any typing — the F14
      // "stopped before submit" point. The thrown error carries the
      // network signal in details, so the catch below reports reason
      // provider_rate_limited with signal network_http_429 through the
      // same restriction surfacing as the DOM-detected limits page.
      const editorNetworkError = networkRestrictionError();
      if (editorNetworkError) throw editorNetworkError;
      if (signal?.aborted) {
        const err = new Error("Operation cancelled");
        err.code = "CANCELLED";
        throw err;
      }

      if (restoreUrl) {
        const actualUrl = await readCurrentUrl(cdp, sessionId);

        if (!isSameConversationUrl(normalizedProvider, actualUrl, restoreUrl)) {
          await markConversationInvalid("conversation_restore_failed");
          return withTerminalStatus({
            status: "needs_human",
            text: "",
            reason: "conversation_restore_failed",
            evidence: {
              expectedConversationUrl: restoreUrl,
              actualConversationUrl: actualUrl || null,
            },
            conversationUrl: actualUrl || restoreUrl,
            browser: {
              pid: recovery.chrome?.pid ?? null,
              port: recovery.chrome?.port ?? null,
              ...browserMode,
              reused: recovery.action === "ADOPT",
            },
            elapsedMs: Date.now() - startTime,
          });
        }
        conversationUrl = actualUrl;
      }

      let initialState = await driver.readTurnState(cdp, sessionId, adapter);
      // 续聊时 SPA 历史消息可能晚于编辑器挂载；baseline 读成 0 会把旧消息误当本轮新答案。
      // 短轮询等历史稳定：连续两次采样一致即放行，上限 3s（不阻塞正常发送）。
      if (restoreUrl && (initialState?.userTurns ?? 0) === 0 && (initialState?.answerTurns ?? 0) === 0) {
        const historyDeadline = Date.now() + 3000;
        let previous = initialState;
        while (Date.now() < historyDeadline) {
          await sleepFn(400);
          const probe = await driver.readTurnState(cdp, sessionId, adapter);
          const probeTurns = (probe?.userTurns ?? 0) + (probe?.answerTurns ?? 0);
          const prevTurns = (previous?.userTurns ?? 0) + (previous?.answerTurns ?? 0);
          if (probeTurns > 0 && probeTurns === prevTurns) {
            initialState = probe;
            break;
          }
          previous = probe;
        }
      }
      if (isConversationInvalidated(
        classifyError,
        initialState?.pageError?.reason,
        initialState?.pageError?.message
      )) {
        await markConversationInvalid("conversation_invalidated");
        return withTerminalStatus({
          status: "failed",
          text: "",
          reason: "conversation_invalidated",
          evidence: {
            message: initialState?.pageError?.message || "Conversation is no longer available",
          },
          conversationUrl,
          browser: {
            pid: recovery.chrome?.pid ?? null,
            port: recovery.chrome?.port ?? null,
            ...browserMode,
            reused: recovery.action === "ADOPT",
          },
          elapsedMs: Date.now() - startTime,
        });
      }

      if (initialState?.loggedOut) {
        return withTerminalStatus({
          status: "needs_human",
          text: "",
          reason: "login_required",
          evidence: { title: initialState.title || "", adapter: adapter.id, loggedOut: true },
          conversationUrl,
          browser: {
            pid: recovery.chrome?.pid ?? null,
            port: recovery.chrome?.port ?? null,
            ...browserMode,
            reused: recovery.action === "ADOPT",
          },
          elapsedMs: Date.now() - startTime,
        });
      }

      const baselineUserTurns = initialState?.userTurns ?? 0;
      const baselineAnswerTurns = initialState?.answerTurns ?? 0;
      const baselineAnswerText = initialState?.answerText || "";

      // F1: Gemini Task mode. Runs after the editor is ready and before
      // any typing (mode is page state; a reload resets to Chat, and the
      // old gemini-mode notes record that switching preserves composer
      // content). A failed toggle throws GEMINI_MODE_FAILED and the turn
      // fails closed before the prompt is typed — never auto-resent.
      // For chat mode there is nothing to press; record the observed
      // page mode only when the adapter can report it. Round 16,
      // item 4: the Task control renders after waitForEditor, so a
      // single state read usually returns mode "unknown" and the turn
      // recorded no geminiMode evidence at all (R15 live: chat
      // completed with top-level "chat" but no evidence.geminiMode).
      // Poll the read, bounded to 10 reads at 500 ms — the same ~5 s
      // the toggle waits for this control — while the page reports
      // "unknown"; a control that never appears leaves
      // geminiModeResult null and the withTerminalStatus fallback
      // records the requested mode instead. A read that returns no
      // state object at all is not retried: the adapter cannot report
      // on this page. Counted in attempts, not wall time, so a slow
      // evaluate cannot stretch the wait and tests can drive it with
      // a no-op sleep.
      if (normalizedProvider === "gemini") {
        if (resolvedGeminiMode === "task") {
          geminiModeResult = await applyGeminiMode(cdp, sessionId, adapter, "task");
        } else if (typeof adapter.buildGeminiModeStateJs === "function") {
          const observeAttempts = 10;
          const observeIntervalMs = 500;
          for (let attempt = 0; attempt < observeAttempts; attempt += 1) {
            let observed = null;
            try {
              const stateRes = await cdp.send("Runtime.evaluate", {
                expression: adapter.buildGeminiModeStateJs(),
                returnByValue: true,
              }, sessionId);
              observed = stateRes?.result?.value;
            } catch {}
            if (observed && typeof observed.mode === "string" && observed.mode !== "unknown") {
              geminiModeResult = { applied: false, already: observed.mode === "chat", mode: observed.mode, step: "observed", typedBeforeClick: null, placeholderVerified: false, placeholder: typeof observed.placeholder === "string" ? observed.placeholder : null };
              break;
            }
            if (!observed || observed.mode !== "unknown") break;
            if (attempt + 1 < observeAttempts) await sleepFn(observeIntervalMs);
          }
        }
      }

      // 批次 D：在 typePrompt 之前附加文件；失败即终止，绝不带着未上传的附件发 prompt。
      if (Array.isArray(files) && files.length > 0) {
        const attachFn = driver.attachFiles || defaultDriver.attachFiles;
        try {
          const attachResult = await attachFn(cdp, sessionId, adapter, files, { signal, sleep: sleepFn });
          if (typeof attachResult?.uploadClickMechanism === "string") {
            attachUploadClickMechanism = attachResult.uploadClickMechanism;
          }
          // 多附件批量操作后注入 4-6s 批量节奏（三方裁决 2026-11-24），再进入输入。
          await (deps.pace || defaultPace)("batch", {
            sleep: sleepFn, signal,
            // F6: pacing ranges from config (deps.config?.pace).
            ...(deps.config?.pace !== undefined ? { config: deps.config.pace } : {}),
          });
        } catch (attachErr) {
          if (signal?.aborted || attachErr?.code === "CANCELLED") {
            const err = new Error("Operation cancelled");
            err.code = "CANCELLED";
            throw err;
          }
          return withTerminalStatus({
            status: "failed",
            text: "",
            reason: "ATTACH_UPLOAD_FAILED",
            evidence: { message: attachErr?.message || String(attachErr) },
            conversationUrl,
            browser: {
              pid: recovery.chrome?.pid ?? null,
              port: recovery.chrome?.port ?? null,
              ...browserMode,
              reused: recovery.action === "ADOPT",
            },
            elapsedMs: Date.now() - startTime,
          });
        }
      }

      // 三方裁决 2026-11-24：人类操作节奏（日常 1-2s），经 deps 注入便于测试旁路。
      const paceFn = deps.pace || defaultPace;
      const paceConfig = deps.config?.pace;
      await paceFn("casual", {
        sleep: sleepFn, signal,
        // F6: pacing ranges from config.
        ...(paceConfig !== undefined ? { config: paceConfig } : {}),
      });

      // D6 (coordinator wiring): capture the stop-control DOM when the
      // composer gate rejects a continuation, so a real occurrence can be
      // diagnosed. Best-effort only — a failed capture never masks the
      // rejection, and the gate itself is unchanged (no guessed fix).
      const captureComposerOnce = async (trigger) => {
        if (!cdp || !sessionId) return null;
        try {
          const evaluate = (expression) => cdp.send("Runtime.evaluate", {
            expression, awaitPromise: true, returnByValue: true,
          }, sessionId);
          const capture = await (deps.captureComposerState || captureComposerState)(
            evaluate, adapter, { now: deps.now || Date.now }
          );
          const filePath = path.join(
            effectiveHome, "composer-captures", `${requestId || "run"}.jsonl`
          );
          await (deps.appendComposerCapture || appendComposerCapture)(filePath, {
            ...capture, trigger, provider: normalizedProvider,
            at: new Date().toISOString(),
          });
          return { file: filePath, trigger };
        } catch {
          return null;
        }
      };

      if (typeof driver.waitForComposerReady === "function") {
        const composerReady = await driver.waitForComposerReady(cdp, sessionId, adapter, {
          timeoutMs: Math.min(15000, hardTimeoutMs),
          sleep: sleepFn,
          signal,
        });
        if (!composerReady?.ok) {
          const composerCapture = (composerReady?.reason || "").includes("stop_state")
            ? await captureComposerOnce("composer_stop_state")
            : null;
          return withTerminalStatus({
            status: composerReady?.status || "needs_human",
            text: "",
            reason: composerReady?.reason || "composer_not_ready_stop_state",
            evidence: {
              message: "Composer did not become ready before typing. It must be editable and visible, with no active stop control.",
              ...(composerReady && typeof composerReady === "object" ? composerReady : {}),
              ...(composerCapture ? { composerCapture } : {}),
            },
            conversationUrl,
            browser: {
              pid: recovery.chrome?.pid ?? null,
              port: recovery.chrome?.port ?? null,
              ...browserMode,
              reused: recovery.action === "ADOPT",
            },
            elapsedMs: Date.now() - startTime,
          });
        }
      }

      try {
        typeRes = await driver.typePrompt(cdp, sessionId, adapter, prompt);
      } catch (typeErr) {
        // D6: same capture on a PROMPT_NOT_TYPED rejection, then rethrow
        // unchanged — the capture is evidence, not a retry.
        if (typeErr?.code === "PROMPT_NOT_TYPED") {
          const composerCapture = await captureComposerOnce("prompt_not_typed");
          if (composerCapture) typeErr.composerCapture = composerCapture;
        }
        throw typeErr;
      }
      if (signal?.aborted) {
        const err = new Error("Operation cancelled");
        err.code = "CANCELLED";
        throw err;
      }

      // 输入完成到提交之间再注入一次日常节奏，杜绝 0 间隔击发。
      await paceFn("casual", {
        sleep: sleepFn, signal,
        // F6: pacing ranges from config.
        ...(paceConfig !== undefined ? { config: paceConfig } : {}),
      });

      // Round 71: second network-restriction checkpoint — a 429 that
      // arrived while typing or toggling the mode must also block the
      // submit, not just one seen during page load. Same fail-fast
      // shape as the post-editor check above.
      const submitNetworkError = networkRestrictionError();
      if (submitNetworkError) throw submitNetworkError;

      // A caller-supplied conversationId is a local key, not proof that a
      // cloud conversation exists. First use and invalidated replacements
      // both open a new conversation and must use the send gate.
      const submission = await withSendSlot(normalizedProvider, async () => {
        if (signal?.aborted) {
          const err = new Error("Operation cancelled");
          err.code = "CANCELLED";
          throw err;
        }
        // D3（2026-11-26 真机复现）：attachFiles 校验过的 chip 可能是瞬态的——
        // Gemini 在校验通过后、提交前把 d3b-probe.zip 丢掉，prompt 照常发出，
        // 回答却是 "No attachment or zip file was provided"。因此在发送槽内、
        // 记 send intent 之前再复核一次：失败即 fail closed，返回哨兵而不是
        // 抛错（抛错会进外层 catch，被小写的 reason 归一化，与上传段
        // ATTACH_UPLOAD_FAILED 的终态不一致）；此时尚未 journal send intent，
        // 也不产生 sendCommittedAt，submitTurn 绝不执行。
        if (Array.isArray(files) && files.length > 0) {
          const reverifyFn = typeof driver.verifyAttachments === "function"
            ? driver.verifyAttachments
            : (deps.driver ? null : defaultDriver.verifyAttachments);
          if (reverifyFn) {
            const recheck = await reverifyFn(cdp, sessionId, adapter, files, {
              signal,
              sleep: sleepFn,
              timeoutMs: 2000,
              intervalMs: 200,
            });
            if (recheck && !recheck.present) {
              // R27 item 3 — the prompt is not submitted, but a chip
              // that is still in the composer (e.g. visible chip with
              // sendReady=false) would be left behind exactly as in the
              // attachFiles failure. Best-effort only, same remover as
              // the driver path; a missing remover on a mocked driver
              // simply skips the cleanup.
              let leftoverCleanup = null;
              if (typeof driver.removeLeftoverAttachmentChips === "function") {
                try {
                  leftoverCleanup = await driver.removeLeftoverAttachmentChips(cdp, sessionId, adapter, files);
                } catch {
                  leftoverCleanup = null;
                }
              }
              return {
                reverifyFailed: true,
                verify: {
                  present: false,
                  matched: recheck.matched ?? null,
                  // R27 item 1 — the re-verify evidence carries the same
                  // unified visibility fields as the attach failure, so
                  // a pre-submit failure can also tell "matched but not
                  // visible" from "send button not ready".
                  visibleMatched: recheck.visibleMatched ?? null,
                  chipCount: recheck.chipCount ?? 0,
                  chipVisibleCount: recheck.chipVisibleCount ?? null,
                  chipTexts: recheck.chipTexts ?? [],
                  chipVisibility: recheck.chipVisibility ?? null,
                  sendReady: recheck.sendReady ?? null,
                  leftoverCleanup,
                },
              };
            }
          }
        }
        if (typeof deps.onSendIntent === "function") {
          const intentTime = Date.now();
          try {
            // The journal records the SEND INTENT (an orphan /
            // reconciliation record: a later crash must not auto-resend
            // a prompt whose submission is uncertain). It is not proof
            // the prompt landed, so it no longer stamps submittedAt:
            // F1 (2026-11-26, live REPORT-5b3e91ee.md) stamped intent
            // time here, so a no-op click still produced sendCommittedAt
            // and the CLI warned "prompt was already sent". submittedAt
            // is set only from submitTurn's verified return below.
            await deps.onSendIntent({ provider: normalizedProvider, prompt, submittedAt: intentTime });
          } catch (intentErr) {
            return { intentError: intentErr, journalFailed: true };
          }
        }
        if (signal?.aborted) {
          if (typeof deps.onSendAborted === "function") {
            await deps.onSendAborted({ provider: normalizedProvider }).catch(() => {});
          }
          submittedAt = null;
          const err = new Error("Operation cancelled");
          err.code = "CANCELLED";
          throw err;
        }
        try {
          submitStarted = true;
          const submitResult = await driver.submitTurn(cdp, sessionId, adapter);
          // submitTurn only returns once the send verifiably landed
          // (driver verifies editor-empty / new user turn); stamp the
          // commit from its return, never from intent time. On any
          // submit error submittedAt stays null, so the turn record
          // carries no sendCommittedAt and the CLI never claims the
          // prompt was sent. The journal orphan is untouched here:
          // onSendAborted runs only for the proven-no-click errors
          // below, so an uncertain submission still blocks auto-resend.
          submittedAt = submitResult?.submittedAt ?? Date.now();
          submitAckSamples = Array.isArray(submitResult?.ackSamples) ? submitResult.ackSamples : null;
          submitClickMechanism = typeof submitResult?.clickMechanism === "string" ? submitResult.clickMechanism : null;
          submitMethod = typeof submitResult?.method === "string" ? submitResult.method : null;
          // Round 65 (F10): read the input trace now — typing and
          // clicking are done; the completion poll below involves
          // neither. Null when the trace is off or the read fails.
          inputTrace = await readInputTrace();
        } catch (submitErr) {
          // Round 65 (F10): same read on the failure path — a
          // SEND_UNCONFIRMED turn still typed and clicked, and its
          // samples are exactly what settles the ACK question. Best
          // effort; never masks the original error.
          inputTrace = await readInputTrace();
          if (["SEND_BUTTON_MISSING", "SEND_BUTTON_DISABLED", "SEND_BUTTON_AMBIGUOUS"].includes(submitErr?.code)) {
            if (typeof deps.onSendAborted === "function") {
              await deps.onSendAborted({ provider: normalizedProvider }).catch(() => {});
            }
            // These driver errors explicitly prove no click was performed.
            submittedAt = null;
            throw submitErr;
          }
          if (submitErr?.code === "SEND_UNCONFIRMED") throw submitErr;
          // An unexpected error after entering submit is not evidence of
          // non-submission. Keep the journal and require reconciliation.
          throw Object.assign(new Error("Submit outcome unknown; automatic retry forbidden"), {
            code: "SEND_UNCONFIRMED", cause: submitErr,
          });
        }
        return { journalFailed: false };
      }, {
        isNewConversation: !restoreUrl,
        signal,
        now: deps.staggerNow,
        sleep: deps.staggerSleep,
        random: deps.random || Math.random,
        // F6: stagger ranges from config.
        ...(deps.config?.stagger !== undefined ? { config: deps.config.stagger } : {}),
      });
      if (submission.journalFailed) {
        return withTerminalStatus({
          status: "needs_human",
          text: "",
          reason: "journal_unwritable",
          evidence: { message: submission.intentError?.message || String(submission.intentError) },
          conversationUrl,
          browser: {
            pid: recovery.chrome?.pid ?? null,
            port: recovery.chrome?.port ?? null,
            ...browserMode,
            reused: recovery.action === "ADOPT",
          },
          elapsedMs: Date.now() - startTime,
        });
      }
      if (submission.reverifyFailed) {
        return withTerminalStatus({
          status: "failed",
          text: "",
          reason: "ATTACH_UPLOAD_FAILED",
          evidence: {
            message: "Attachment no longer present at submit time; the prompt was not submitted.",
            stage: "pre_submit_reverify",
            fileNames: files.map((fp) => String(fp).split(/[\\/]/).pop()),
            ...(submission.verify ? { verify: submission.verify } : {}),
          },
          conversationUrl,
          browser: {
            pid: recovery.chrome?.pid ?? null,
            port: recovery.chrome?.port ?? null,
            ...browserMode,
            reused: recovery.action === "ADOPT",
          },
          elapsedMs: Date.now() - startTime,
        });
      }
      submitted = true;

      // Publish the submission signal immediately after submitTurn succeeds.
      // The broker awaits this callback, so the durable turn record contains
      // sendCommittedAt before answer generation starts.
      if (typeof onProgress === "function") {
        await onProgress({ conversationUrl, targetId, sendCommittedAt: submittedAt });
      }

      if (signal?.aborted) {
        const err = new Error("Operation cancelled");
        err.code = "CANCELLED";
        err.sendCommittedAt = submittedAt;
        throw err;
      }

      // D3 提交后确认（2026-11-26 真机复现）：附件也可能在提交后、渲染前被
      // 丢掉——d3b-probe.zip 就是这样：校验通过、prompt 已发、会话里却没有
      // 文件，CLI 随后在 completion 轮询里静默等满 150s 超时。prompt 已提交，
      // 这里无法 fail closed，改为在进入 completion 轮询前按文件名复核最新
      // user turn：确认失败立即返回明确的终态
      // SUBMITTED_WITH_UNVERIFIED_ATTACHMENT（带 sendCommittedAt 的 turn
      // 记录），绝不静默超时；也绝不自动重发——重发与否由用户在看到会话后
      // 决定。确认通过的结果记入终态 evidence，供 turn 记录留存。
      let attachmentPostSubmit = null;
      if (Array.isArray(files) && files.length > 0) {
        const confirmFn = typeof driver.confirmAttachmentsPostSubmit === "function"
          ? driver.confirmAttachmentsPostSubmit
          : (deps.driver ? null : defaultDriver.confirmAttachmentsPostSubmit);
        if (confirmFn) {
          try {
            attachmentPostSubmit = await confirmFn(cdp, sessionId, adapter, files, {
              signal,
              sleep: sleepFn,
              baselineUserTurns,
              // R40/item 1b — the resource cards themselves can arrive
              // after the 30 s base budget (R39 live: resourceCards=[]
              // at 30 s, all 6 in the DOM minutes later), so the
              // confirm waits for the cards themselves up to 120 s
              // from poll start when the turn is rendered but its
              // cards are still missing. A full card set that does not
              // match still fails at 30 s (a matcher verdict).
              cardWaitTimeoutMs: 120000,
            });
          } catch (confirmErr) {
            if (signal?.aborted || confirmErr?.code === "CANCELLED") throw confirmErr;
            attachmentPostSubmit = {
              confirmed: false,
              reason: "confirm_error",
              message: confirmErr?.message || String(confirmErr),
            };
          }
          if (attachmentPostSubmit && attachmentPostSubmit.confirmed === false) {
            return withTerminalStatus({
              status: "failed",
              text: "",
              reason: "SUBMITTED_WITH_UNVERIFIED_ATTACHMENT",
              evidence: {
                message: "Prompt was submitted but the attachment could not be confirmed in the conversation afterwards; the provider may not have received the file. Do not auto-resend; inspect the conversation and re-attach manually if needed.",
                fileNames: files.map((fp) => String(fp).split(/[\\/]/).pop()),
                attachmentPostSubmit,
                ...(geminiModeResult ? { geminiMode: geminiModeResult } : {}),
              },
              conversationUrl,
              sendCommittedAt: submittedAt,
              browser: {
                pid: recovery.chrome?.pid ?? null,
                port: recovery.chrome?.port ?? null,
                ...browserMode,
                reused: recovery.action === "ADOPT",
              },
              elapsedMs: Date.now() - startTime,
            });
          }
        }
      }

      // D5 (coordinator wiring): pause measurement. Opt-in via
      // deps.pauseEventsDir or WFA_PAUSE_EVENTS_DIR; off by default so
      // existing runs pay nothing. The tracker samples each completion
      // poll (driver.waitForCompletion pauseTracker option); events are
      // appended to <dir>/<requestId>.jsonl and summarised in evidence.
      const pauseEventsDir = deps.pauseEventsDir || process.env.WFA_PAUSE_EVENTS_DIR || null;
      const pauseTracker = pauseEventsDir
        ? (deps.createPauseTracker || createPauseTracker)({
            provider: normalizedProvider, mode, taskId: requestId,
            now: deps.now || Date.now,
          })
        : null;

      const completion = await driver.waitForCompletion(cdp, sessionId, adapter, {
        baselineUserTurns,
        baselineAnswerTurns,
        baselineAnswerText,
        settleMs,
        stallTimeoutMs,
        hardTimeoutMs,
        sleep: sleepFn,
        signal,
        ...(pauseTracker ? { pauseTracker } : {}),
      });
      let pauseSummary = null;
      if (pauseTracker) {
        try {
          pauseTracker.finish({ status: completion?.status || "unknown" });
          const pauseEvents = pauseTracker.events();
          pauseSummary = summarizePauses(pauseEvents);
          await (deps.appendPauseEvents || appendPauseEvents)(
            path.join(pauseEventsDir, `${requestId || "run"}.jsonl`), pauseEvents
          );
        } catch {}
      }
      const completionInvalidated = isConversationInvalidated(
        classifyError,
        completion?.reason,
        completion?.evidence?.pageError?.message
      );
      if (completionInvalidated) {
        await markConversationInvalid("conversation_invalidated");
      }
      if (signal?.aborted) {
        const err = new Error("Operation cancelled");
        err.code = "CANCELLED";
        err.sendCommittedAt = submittedAt;
        throw err;
      }

      // R32 item 3: a fresh session only learns its real /c/<id> URL
      // here — the submit-time handle still carries the landing URL by
      // design, and the broker + read paths faithfully persist whatever
      // this returns, so a silent miss strands the completed turn on
      // the landing URL (R31 item 6). Runtime.evaluate swallows every
      // failure to "", so when it yields nothing, consult the
      // browser's own target list for this exact tab before giving up;
      // an unusable read leaves the landing URL honestly in place and
      // records source "none" in evidence — never fabricate a URL.
      let finalUrl = await readCurrentUrl(cdp, sessionId);
      let urlRefreshSource = "evaluate";
      if (!finalUrl) {
        finalUrl = await readTargetListUrl(cdp, targetId);
        urlRefreshSource = finalUrl ? "targets" : "none";
      }
      urlRefresh = { source: urlRefreshSource };
      if (finalUrl) {
        conversationUrl = finalUrl;
      }
      // Await the publish (the submit signal above is awaited too):
      // the broker merge + snapshot persist must land before the
      // runner returns and finish() snapshots the terminal turn, or
      // the running-state snapshot can overwrite the terminal one in
      // the turn store.
      if (typeof onProgress === "function") {
        await onProgress({ conversationUrl, targetId });
      }

      const finalStatus = completionInvalidated ? "failed" : completion.status;
      const finalReason = completionInvalidated
        ? "conversation_invalidated"
        : (completion.reason ? String(completion.reason).toLowerCase() : "");

      let conversationTurns = null;
      if (
        normalizedConversationId &&
        finalStatus === "completed" &&
        submitted &&
        submittedAt != null &&
        defaultConversationStore.isValidConversationUrl(normalizedProvider, conversationUrl)
      ) {
        const previousTurnCount = Number.isSafeInteger(storedSession?.turnCount)
          ? storedSession.turnCount
          : 0;
        conversationTurns = previousTurnCount + 1;
        try {
          await conversationStore.saveSession(effectiveHome, normalizedProvider, normalizedConversationId, {
            conversationUrl,
            turnCount: conversationTurns,
            invalidated: false,
            invalidatedReason: null,
            // F7 (coordinator wiring): this run opened a new conversation
            // (no stored session was restored), so it is this run's to
            // clean up — never a pre-existing conversation. A run that
            // opens a conversation but does not complete records nothing
            // here; its URL stays on the turn record instead.
            ...(!restoreUrl ? { createdByRun: true, createdRunId: requestId ?? null } : {}),
          });
        } catch (error) {
          await reportConversationStoreError("saveSession", error);
        }
      }

      let sessionCleanupEvidence = null;
      if (
        cleanupTargetUrl &&
        !restoreUrl &&
        !signal?.aborted &&
        cdp
      ) {
        try {
          sessionCleanupEvidence = await performSessionCleanup({
            driver,
            cdp,
            adapter,
            cleanupTargetUrl,
            home: effectiveHome,
            provider: normalizedProvider,
            conversationId: normalizedConversationId,
            conversationStore,
            reportError: reportConversationStoreError,
            signal,
          });
        } catch (cleanupErr) {
          sessionCleanupEvidence = {
            status: "failed",
            reason: cleanupErr?.message || String(cleanupErr),
            url: cleanupTargetUrl,
          };
        }
      }

      // F4 (coordinator wiring): capture provider-produced downloads
      // after a completed turn. R45/item 3: capture ALL files the
      // answer produced, not just the first — downloadAllFromProvider
      // clicks every download control once and waits for one landed
      // file per click. A missing control is recorded, never fatal —
      // the turn already completed; downloads are additive. A partial
      // capture keeps the records that did land (error.details.records)
      // and flags the shortfall in evidence.
      let downloads = null;
      let downloadError = null;
      if (downloadDir && finalStatus === "completed" && cdp && sessionId) {
        try {
          const downloadFn = deps.downloadAllFromProvider || defaultDownloadAllFromProvider;
          const records = await downloadFn(cdp, sessionId, adapter, {
            downloadDir, sleep: sleepFn, signal,
          });
          downloads = Array.isArray(records) && records.length ? records : null;
        } catch (error) {
          const partial = error?.details?.records;
          if (Array.isArray(partial) && partial.length) downloads = partial;
          downloadError = {
            code: error?.code || "DOWNLOAD_CAPTURE_FAILED",
            message: error?.message || String(error),
          };
        }
      }

      return withTerminalStatus({
        status: finalStatus,
        text: completion.text || "",
        reason: finalReason,
        // F1: which Gemini page mode the turn ran in (chat by default;
        // the toggle/state outcome when one was recorded).
        geminiMode: resolvedGeminiMode,
        // F4: captured provider downloads (null when --download-dir was
        // not given); the broker copies this into the turn record.
        ...(downloads ? { downloads } : {}),
        evidence: {
          ...(completion.evidence || {}),
          replacedChars: typeRes?.replacedChars ?? 0,
          // R32 item 3: which source the completion-time URL refresh
          // used ("evaluate" | "targets" | "none") — so a live run can
          // tell whether the real /c/ URL came from the page read, the
          // target-list fallback, or neither (landing kept honestly).
          ...(urlRefresh ? { urlRefresh } : {}),
          ...(geminiModeResult ? { geminiMode: geminiModeResult } : {}),
          ...(sessionCleanupEvidence ? { sessionCleanup: sessionCleanupEvidence } : {}),
          ...(pauseSummary ? { pauseSummary } : {}),
          // D3: post-submit attachment confirmation (null when no files
          // were attached, or the adapter/driver does not support it).
          ...(attachmentPostSubmit ? { attachmentPostSubmit } : {}),
          ...(downloadError ? { downloadError } : {}),
          // Round 12, item 3 follow-up: per-poll ACK samples from
          // submitTurn, so a later-delivered answer's wait is visible.
          ...(submitAckSamples ? { ackSamples: submitAckSamples } : {}),
          // Round 65 (F10): the opt-in input-event trace (keydown /
          // mouse samples from the work tab), when enabled.
          ...(inputTrace ? { inputTrace } : {}),
          ...(submitClickMechanism ? { clickMechanism: submitClickMechanism } : {}),
          // Round 61 (D17): which path pressed the upload trigger.
          ...(attachUploadClickMechanism ? { uploadClickMechanism: attachUploadClickMechanism } : {}),
          ...(submitMethod ? { submitMethod } : {}),
          // Round 71 (neon): whether this turn actually ran in
          // Temporary Chat — only present when --temp-chat was passed.
          ...(tempChat ? { tempChatApplied } : {}),
          ...(conversationTurns !== null && conversationTurns >= 40
            ? {
                conversationTurns,
                conversationWarning: "CONVERSATION_40_TURNS",
              }
            : {}),
        },
        conversationUrl,
        ...(submittedAt != null ? { sendCommittedAt: submittedAt } : {}),
        browser: {
          pid: recovery.chrome?.pid ?? null,
          port: recovery.chrome?.port ?? null,
          ...browserMode,
          reused: recovery.action === "ADOPT",
        },
        elapsedMs: Date.now() - startTime,
      });
    } catch (error) {
      if (
        restoreUrl &&
        cdp &&
        sessionId &&
        !submitted &&
        submittedAt == null &&
        !signal?.aborted &&
        error?.code !== "CANCELLED"
      ) {
        const actualUrl = await readCurrentUrl(cdp, sessionId);
        if (!isSameConversationUrl(normalizedProvider, actualUrl, restoreUrl)) {
          await markConversationInvalid("conversation_restore_failed");
          return withTerminalStatus({
            status: "needs_human",
            text: "",
            reason: "conversation_restore_failed",
            evidence: {
              expectedConversationUrl: restoreUrl,
              actualConversationUrl: actualUrl || null,
              editorWaitError: error?.message || String(error),
            },
            conversationUrl: actualUrl || restoreUrl,
            browser: {
              pid: recovery?.chrome?.pid ?? null,
              port: recovery?.chrome?.port ?? null,
              ...browserMode,
              reused: recovery?.action === "ADOPT",
            },
            elapsedMs: Date.now() - startTime,
          });
        }
      }

      if (signal?.aborted || error?.code === "CANCELLED") {
        await tryCancelActiveGeneration();
        const committedAt = submittedAt != null ? submittedAt : (error?.sendCommittedAt != null ? error.sendCommittedAt : null);
        return withTerminalStatus({
          status: "failed",
          text: "",
          reason: "cancelled",
          evidence: typeRes
            ? {
                typedChars: typeRes.typedChars,
                replacedChars: typeRes.replacedChars,
              }
            : null,
          conversationUrl,
          ...(committedAt != null ? { sendCommittedAt: committedAt } : {}),
          browser: {
            pid: recovery?.chrome?.pid ?? null,
            port: recovery?.chrome?.port ?? null,
            ...browserMode,
            reused: recovery?.action === "ADOPT",
          },
          elapsedMs: Date.now() - startTime,
        });
      }

      if (error?.code === "SEND_UNCONFIRMED") {
        return withTerminalStatus({
          status: "needs_human",
          reason: "send_unconfirmed",
          text: "",
          elapsedMs: Date.now() - startTime,
          evidence: {
            sendOutcome: "unknown",
            method: "click",
            // D3 (2026-11-26, live REPORT-568eea8e.md): method above is
            // the historical field and does not say whether the Enter
            // fallback ran. submitTurn attaches submitAttempts to the
            // error it throws after the fallback, so surface it when
            // present; absent means the throw came from a path that did
            // not reach the fallback (click evaluation error, invalid
            // result, or the no-sendSelector path).
            ...(Array.isArray(error?.submitAttempts) ? { submitAttempts: error.submitAttempts } : {}),
            // Round 12, item 3 follow-up: per-poll ACK samples from
            // submitTurn, so the next fix round can see what the ACK
            // wait observed before it failed.
            ...(Array.isArray(error?.ackSamples) ? { ackSamples: error.ackSamples } : {}),
            // Round 65 (F10): the opt-in input-event trace, when
            // enabled — a send_unconfirmed turn still typed and
            // clicked, and these samples are what settles whether the
            // keystrokes and the click actually reached the page.
            ...(inputTrace ? { inputTrace } : {}),
            // F13: which click mechanism was in use when the send went
            // unconfirmed (submitTurn attaches it to the error).
            ...(typeof error?.clickMechanism === "string" ? { clickMechanism: error.clickMechanism } : {}),
            ...(typeRes ? { typedChars: typeRes.typedChars, replacedChars: typeRes.replacedChars } : {}),
          },
          conversationUrl,
          browser: {
            pid: recovery?.chrome?.pid ?? null,
            port: recovery?.chrome?.port ?? null,
            ...browserMode,
            reused: recovery?.action === "ADOPT",
          },
          ...(submittedAt != null ? { sendCommittedAt: submittedAt } : {}),
        });
      }

      const classified = typeof classifyError === "function"
        ? classifyError(error)
        : { state: "failed", code: error?.code || "UNKNOWN_ERROR", detail: error?.message || String(error) };
      const conversationInvalidated = isConversationInvalidated(
        classifyError,
        error?.code,
        error?.message
      ) || classified?.code === "CONVERSATION_INVALIDATED";
      if (conversationInvalidated) {
        await markConversationInvalid("conversation_invalidated");
      }

      const committedAt = submittedAt != null ? submittedAt : (error?.sendCommittedAt != null ? error.sendCommittedAt : null);
      const reasonCode = conversationInvalidated
        ? "CONVERSATION_INVALIDATED"
        : (error?.code || classified.code || "unknown_error");
      const baseEvidence = (error?.details && typeof error.details === "object")
        ? error.details
        : { message: error?.message || String(error) };
      const evidence = {
        ...baseEvidence,
        ...(typeRes ? { typedChars: typeRes.typedChars, replacedChars: typeRes.replacedChars } : {}),
      };

      return withTerminalStatus({
        status: classified.state,
        text: "",
        reason: String(reasonCode).toLowerCase(),
        evidence,
        conversationUrl,
        ...(committedAt != null ? { sendCommittedAt: committedAt } : {}),
        browser: {
          pid: recovery?.chrome?.pid ?? null,
          port: recovery?.chrome?.port ?? null,
          ...browserMode,
          reused: recovery?.action === "ADOPT",
        },
        elapsedMs: Date.now() - startTime,
      });
    } finally {
      // R36/item 6 (N2) as narrowed by R45/item 13: a turn that
      // submitted — or entered the submit step, so the outcome is
      // uncertain (SEND_UNCONFIRMED) — never closes its work tab;
      // the tab stays for the user to inspect and for wfa read to
      // re-read. A turn that never reached submit (EDITOR_NOT_FOUND,
      // ATTACH_UPLOAD_FAILED, PROMPT_NOT_TYPED, ...) only ever opened
      // a blank work tab, so that tab is closed here instead of
      // leaking. Best-effort: a failed close never fails the turn's
      // error reporting. (keepBrowser stays an accepted option; it no
      // longer changes tab behavior.)
      if (cdp && targetId && !submitted && !submitStarted) {
        try {
          await cdp.send("Target.closeTarget", { targetId });
        } catch {}
      }
      // Round 71: stop the passive 429 monitor with the turn — its
      // listener belongs to this session only and must not outlive it.
      if (networkMonitor) {
        try {
          networkMonitor.dispose();
        } catch {}
      }
      if (cdp) {
        try {
          cdp.close();
        } catch {}
      }
    }
  } finally {
    if (turnLock) {
      try {
        await turnLock.release();
      } catch {}
    }
    if (providerSlot) {
      try {
        await providerSlot.release();
      } catch {}
    }
    try {
      const recorder = deps.recordLastTurn || recordLastTurn;
      await recorder(effectiveHome, normalizedProvider, {
        finishedAt: Date.now(),
        status: terminalStatus,
        countsForCooldown: Boolean(submitted || submittedAt != null),
      });
    } catch {}
  }
}

// ---------------------------------------------------------------------------
// F2 — concurrent multi-provider fan-out with per-provider artifacts.
// Delimited section: fan-out orchestration, per-provider result files, the
// run record, and single-provider retry only. F6/F7 engine threading and F8
// fallback wiring live elsewhere; do not extend this section with them.
//
// Rules enforced here (AGENTS.md concurrency rule, phase one):
// - different conversations may run in parallel; the same conversation is
//   strictly serial (runCdpTurn's turn lock owns that per provider+key);
// - at most ONE in-flight generation per provider and at most TWO across
//   providers; `--serial` (serial: true) forces global serial execution.
// - a retry is only for a provider whose turn ended in a definite
//   pre-submit failure (see FANOUT_RETRYABLE_REASONS). timed_out,
//   recoverable, interrupted_unknown, stalled, send_unconfirmed and any
//   turn with sendCommittedAt set are never auto-resent.
// - the run record stores a prompt SHA-256, never the prompt text.
// ---------------------------------------------------------------------------

export const FANOUT_MAX_TOTAL = 2;
export const FANOUT_MAX_PER_PROVIDER = 1;
export const FANOUT_SUPPORTED_PROVIDERS = Object.freeze(["chatgpt", "gemini"]);

// Round 77, item 4 (F4) — standalone download entry: capture the
// downloads of an EXISTING conversation without running a new turn.
//
// The turn path only captures inside runCdpTurn's completed branch, so
// a conversation whose files were produced by an earlier turn (or by
// hand) had no way to fetch them. This opens the conversation URL, waits
// for the editor (which also fast-fails a logged-out page via the round-75
// login-wall check), then reuses the scoped click hook (item 1) and the
// cancel-aware capture (item 2) through downloadAllFromProvider.
//
// It is a direct CDP operation on an existing conversation — like
// `wfa cdp read`, not a turn — so it needs no broker queueing and no
// broker-side command, and no turn lock: nothing is typed or submitted.
// The tab opened for the download is closed afterwards (best-effort,
// never fatal); the turn's R45 rule (keep the tab when a submit
// happened) does not apply because no submit ever happens here.
// --timeout bounds the editor wait only; the download capture keeps its
// own 60 s window (DEFAULT_DOWNLOAD_TIMEOUT_MS).
//
// Result shape:
//   { status: "completed" | "needs_human" | "failed", provider,
//     conversationUrl, downloads, downloadError, reason, elapsedMs }
// Zero landed files is "failed" (the command's whole purpose is the
// files); a partial capture is "completed" with downloadError set, the
// same additive rule as the turn path. A logged-out page returns
// needs_human/login_required; other page errors throw.
export async function runCdpDownload({
  url,
  provider,
  home,
  mode = "background",
  chromePath,
  downloadDir = null,
  timeoutMs = 60000,
  signal,
  deps = {},
} = {}) {
  const startTime = Date.now();
  if (!url || typeof url !== "string" || !url.trim()) {
    throw new WfaError("INVALID_ARGUMENT", "Option --url is required for wfa cdp download.");
  }
  const inferredProvider = providerFromUrl(url);
  const normalizedProvider = provider === undefined
    ? inferredProvider
    : String(provider).toLowerCase();
  if (!["chatgpt", "gemini", "claude"].includes(normalizedProvider)) {
    throw new WfaError("INVALID_ARGUMENT", `Invalid provider "${provider}". Must be chatgpt, gemini, or claude.`);
  }
  if (provider !== undefined && normalizedProvider !== inferredProvider) {
    throw new WfaError("INVALID_ARGUMENT", `Provider "${normalizedProvider}" does not match the conversation URL host (${inferredProvider}).`);
  }
  if (!["background", "visible", "headless"].includes(mode)) {
    throw new WfaError("INVALID_ARGUMENT", `Invalid mode: ${mode}. Must be background, visible, or headless.`);
  }
  const adapters = deps.adapters || DEFAULT_ADAPTERS;
  const adapter = adapters[normalizedProvider];
  if (!adapter) {
    throw new WfaError("INVALID_ARGUMENT", `Unsupported provider "${normalizedProvider}". Must be chatgpt, gemini, or claude.`);
  }
  const effectiveHome = home || getHomeDir();
  const effectiveDownloadDir = downloadDir && typeof downloadDir === "string" && downloadDir.trim()
    ? downloadDir
    : path.join(effectiveHome, "downloads");
  const recover = deps.recoverBrowser || recoverBrowser;
  const connect = deps.connectCdp || connectCdp;
  const driver = deps.driver || defaultDriver;
  const sleepFn = deps.sleep || defaultSleep;

  const recovery = await recover({
    home: effectiveHome,
    mode,
    chromePath,
    probes: deps.probes,
  });
  if (recovery.action === "RECOVERY_REQUIRED") {
    return {
      status: "needs_human",
      provider: normalizedProvider,
      conversationUrl: url,
      downloads: [],
      downloadError: null,
      reason: recovery.reason,
      evidence: recovery.evidence,
      elapsedMs: Date.now() - startTime,
    };
  }
  if (!recovery.chrome?.port) {
    return {
      status: "failed",
      provider: normalizedProvider,
      conversationUrl: url,
      downloads: [],
      downloadError: null,
      reason: String(recovery.reason || "chrome_port_missing").toLowerCase(),
      evidence: recovery.evidence || null,
      elapsedMs: Date.now() - startTime,
    };
  }

  let cdp = null;
  let targetId = null;
  try {
    cdp = await connect(recovery.chrome.port);
    const tab = await driver.openTab(cdp, url, { timeoutMs });
    targetId = tab.targetId;
    const sessionId = tab.sessionId;
    let editorError = null;
    try {
      await driver.waitForEditor(cdp, sessionId, adapter, {
        timeoutMs, sleep: sleepFn, signal,
      });
    } catch (error) {
      editorError = error;
    }
    if (editorError) {
      if (editorError?.code === "LOGIN_REQUIRED") {
        return {
          status: "needs_human",
          provider: normalizedProvider,
          conversationUrl: url,
          downloads: [],
          downloadError: null,
          reason: "login_required",
          elapsedMs: Date.now() - startTime,
        };
      }
      throw editorError;
    }
    if (signal?.aborted) {
      const err = new Error("Operation cancelled");
      err.code = "CANCELLED";
      throw err;
    }
    // Round 83 (F4): hydration wait. A fresh tab on an existing
    // conversation shows the composer early but renders the conversation
    // content seconds later (round 82, render-timing.json: 3 s —
    // markers 0, controls 0, body 56; 6 s — markers 4, controls 2,
    // body 482). Looking the controls up right after the editor wait
    // failed DOWNLOAD_CONTROL_NOT_FOUND for a page that simply had not
    // rendered yet. Wait for the content first, bounded by the
    // REMAINING --timeout budget (the editor wait already consumed
    // part of it); the ask path needs no such wait — the turn itself
    // takes ~27–35 s, so the page has long since hydrated by capture
    // time. The wait is observable: the returned evidence carries the
    // last probe state (markers/controls/bodyLength/waitedMs), so a
    // live run can tell a hydrated page from an unrendered one.
    const hydrationFn = deps.waitForDownloadHydration || defaultWaitForDownloadHydration;
    let hydration = null;
    try {
      hydration = await hydrationFn(cdp, sessionId, adapter, {
        timeoutMs: Math.max(0, timeoutMs - (Date.now() - startTime)),
        sleep: sleepFn, signal,
      });
    } catch (error) {
      if (error?.code === "DOWNLOAD_HYDRATION_TIMEOUT") {
        return {
          status: "failed",
          provider: normalizedProvider,
          conversationUrl: url,
          downloads: [],
          downloadError: {
            code: "DOWNLOAD_HYDRATION_TIMEOUT",
            message: error?.message || String(error),
          },
          reason: "download_hydration_timeout",
          evidence: { hydration: error?.details || null },
          elapsedMs: Date.now() - startTime,
        };
      }
      throw error;
    }
    const downloadFn = deps.downloadAllFromProvider || defaultDownloadAllFromProvider;
    let downloads = [];
    let downloadError = null;
    try {
      const records = await downloadFn(cdp, sessionId, adapter, {
        downloadDir: effectiveDownloadDir, sleep: sleepFn, signal,
      });
      downloads = Array.isArray(records) ? records : [];
    } catch (error) {
      const partial = error?.details?.records;
      if (Array.isArray(partial) && partial.length) downloads = partial;
      downloadError = {
        code: error?.code || "DOWNLOAD_CAPTURE_FAILED",
        message: error?.message || String(error),
      };
    }
    if (!downloads.length) {
      return {
        status: "failed",
        provider: normalizedProvider,
        conversationUrl: url,
        downloads: [],
        downloadError: downloadError || { code: "DOWNLOAD_CAPTURE_FAILED", message: "No downloads captured" },
        reason: (downloadError?.code || "DOWNLOAD_CAPTURE_FAILED").toLowerCase(),
        evidence: { hydration },
        elapsedMs: Date.now() - startTime,
      };
    }
    return {
      status: "completed",
      provider: normalizedProvider,
      conversationUrl: url,
      downloads,
      downloadError,
      evidence: { hydration },
      elapsedMs: Date.now() - startTime,
    };
  } finally {
    if (cdp && targetId) {
      try {
        await cdp.send("Target.closeTarget", { targetId });
      } catch {}
    }
    if (cdp) {
      try {
        cdp.close();
      } catch {}
    }
  }
}

// Definite pre-submit failures: the prompt provably never reached a provider
// page, so a retry cannot double-send. Every reason here is produced before
// typePrompt/submitTurn in runCdpTurn, or by a gate that runs before typing.
// Anything that can follow a submission is deliberately absent.
export const FANOUT_RETRYABLE_REASONS = Object.freeze(new Set([
  "login_required",
  "send_button_missing",
  "send_button_disabled",
  "send_button_ambiguous",
  "editor_not_found",
  "prompt_not_typed",
  "composer_not_ready_stop_state",
  "journal_unwritable",
  "conversation_restore_failed",
  "conversation_invalidated",
  "attach_upload_failed",
  "chrome_port_missing",
]));

export function normalizeFanoutProviders(values) {
  const supplied = (values ?? []).flatMap((value) => String(value ?? "").split(","))
    .map((value) => value.trim().toLowerCase()).filter(Boolean);
  const providers = [...new Set(supplied)];
  if (!providers.length) {
    throw new WfaError("INVALID_ARGUMENT", "At least one provider is required for a fan-out run.");
  }
  for (const provider of providers) {
    if (!FANOUT_SUPPORTED_PROVIDERS.includes(provider)) {
      throw new WfaError("INVALID_ARGUMENT",
        `Unsupported provider "${provider}" for fan-out. Supported: ${FANOUT_SUPPORTED_PROVIDERS.join(", ")}.`);
    }
  }
  return providers;
}

export function fanoutPromptSha256(prompt) {
  return sha256(prompt);
}

// The retry gate. A provider may be retried only when its turn ended in a
// definite failure state AND nothing was submitted: sendCommittedAt must be
// absent. needs_human counts only for the pre-submit reasons in the set
// (e.g. login_required); send_unconfirmed is needs_human too and is excluded.
export function isRetryableFanoutFailure(entry) {
  if (!entry || (entry.status !== "failed" && entry.status !== "needs_human")) return false;
  if (entry.sendCommittedAt != null) return false;
  return FANOUT_RETRYABLE_REASONS.has(String(entry.reason ?? "").toLowerCase());
}

export function fanoutRunState(results) {
  if (!results.length) return "failed";
  if (results.every((result) => result.status === "completed")) return "completed";
  if (results.some((result) => result.status === "completed")) return "partial";
  return "failed";
}

// Round 59 (F14): the provider-restriction rule. A turn whose reason is in
// PROVIDER_RESTRICTION_REASONS stopped before submit because the provider
// showed a risk-control / restriction signal; it is persistent
// account/provider state, never retried, and must be reported to the user
// at once — prominently in CLI output (provider + signal + evidence
// title/URL) and in the debug log, never buried or swallowed by the
// broker/fan-out path. The summary is null for non-restriction results.
// The signal label comes from evidence.signal when the detector set it
// (usage_limits, account_restriction); otherwise it is derived from the
// reason (rate_limit, human_verification). Title/URL are carried only
// when the evidence has them — the waitForCompletion rate-limit path, for
// example, reports a title but no URL.
export function restrictionSummary({ provider, reason, evidence } = {}) {
  const normalizedReason = String(reason ?? "").toLowerCase();
  if (!PROVIDER_RESTRICTION_REASONS.has(normalizedReason)) return null;
  const derivedSignal = normalizedReason === "provider_rate_limited"
    ? "rate_limit"
    : normalizedReason === "human_verification_required"
      ? "human_verification"
      : normalizedReason;
  return {
    provider: provider ?? null,
    reason: normalizedReason,
    signal: typeof evidence?.signal === "string" && evidence.signal ? evidence.signal : derivedSignal,
    title: typeof evidence?.title === "string" && evidence.title ? evidence.title : null,
    url: typeof evidence?.url === "string" && evidence.url ? evidence.url : null,
  };
}

// The prominent human-readable restriction block: one line per fact, so it
// cannot be missed in a scroll of per-provider lines. Returns [] when the
// result is not a restriction. The prefix matches the calling surface
// ("[cdp]" for cdp ask/fan-out, "[broker]" for broker ask/wait).
export function formatRestrictionLines(summary, prefix = "[cdp]") {
  if (!summary) return [];
  const lines = [
    `${prefix} RESTRICTION: provider=${summary.provider ?? "?"} reason=${summary.reason} signal=${summary.signal}`,
  ];
  const evidence = [
    ...(summary.title ? [`title="${summary.title}"`] : []),
    ...(summary.url ? [`url="${summary.url}"`] : []),
  ].join(" ");
  if (evidence) lines.push(`${prefix} RESTRICTION: ${evidence}`);
  lines.push(`${prefix} RESTRICTION: stopped before submit; do not retry or resend (persistent account/provider state).`);
  return lines;
}

// The top-level restriction flag for a fan-out run: one summary per
// restricted provider, in run order. Empty array when nothing is restricted.
export function fanoutRestrictions(results = []) {
  return results
    .map((entry) => restrictionSummary({
      provider: entry?.provider,
      reason: entry?.reason,
      evidence: entry?.restriction ?? entry?.evidence ?? null,
    }))
    .filter(Boolean);
}

function fanoutEnvelope({ provider, requestId, conversationId, result, error = null, completedAt = null }) {
  // R35/W3: the envelope is a second lossy layer — it used to copy only
  // a fixed field set, so the submission diagnosis failed() now carries
  // was dropped again on the way into the batch product. Both branches
  // copy the same decision fields by existence (never by code whitelist,
  // never with a fresh diagnosis): submissionState / safeToResend /
  // sendCommittedAt (from error.turn, where it lives), livePage under
  // details. The error branch is what waiting-mode throws take — a
  // waitForTurn throw never goes through failed(), but its diagnosis
  // still reaches the batch result here.
  const diagnosisFields = (source) => {
    const out = {};
    if (typeof source?.safeToResend === "boolean") out.safeToResend = source.safeToResend;
    if (typeof source?.submissionState === "string" && source.submissionState) {
      out.submissionState = source.submissionState;
    }
    // livePage arrives top-level on a thrown error, or under details
    // on a failed() result — either shape lands in details.livePage.
    const livePage = source?.livePage ?? source?.details?.livePage;
    if (livePage !== undefined && livePage !== null) {
      out.details = { livePage };
    }
    return out;
  };
  if (error) {
    // Round 59 (F14): the restriction evidence rides the error the same way
    // the diagnosis fields do — a thrown restriction (e.g. a limits page
    // thrown by waitForEditor) carries its evidence on error.details, and
    // without this passthrough the envelope would drop it again on the way
    // into the batch product (the R35/W3 lossy-layer lesson).
    // fanoutRecordEnvelope strips only text, so it persists to fanout.json.
    const errorRestriction = restrictionSummary({
      provider,
      reason: String(error?.code ?? "fanout_provider_error").toLowerCase(),
      evidence: error?.details ?? error?.turn?.evidence ?? null,
    });
    return {
      provider, requestId, conversationId: conversationId ?? null, turnId: null,
      status: "failed",
      reason: String(error?.code ?? "fanout_provider_error").toLowerCase(),
      error: error?.message ?? String(error),
      text: "", conversationUrl: "",
      // R43/item 2: the target the child turn was bound to (when known),
      // so fanout.json can drive a bound read-back of the child turn.
      targetId: error?.turn?.targetId ?? error?.targetId ?? null,
      // R43/item 1: when this provider's attempt settled, so the trio
      // comparison can say who returned first.
      completedAt: completedAt ?? null,
      sendCommittedAt: error?.turn?.sendCommittedAt ?? error?.sendCommittedAt ?? null,
      elapsedMs: null, resultPath: null,
      attempts: [],
      ...diagnosisFields(error),
      ...(errorRestriction ? { restriction: errorRestriction } : {}),
    };
  }
  // Round 59 (F14): same passthrough on the result branch — a returned
  // restriction turn carries its evidence on result.evidence.
  const resultRestriction = restrictionSummary({
    provider,
    reason: result?.reason,
    evidence: result?.evidence ?? null,
  });
  return {
    provider, requestId, conversationId: conversationId ?? null,
    turnId: result?.id ?? result?.turnId ?? null,
    status: result?.status ?? "failed",
    reason: result?.reason != null ? String(result.reason).toLowerCase() : null,
    error: result?.error ?? null,
    // Text is kept in the envelope for the caller; the run record on disk
    // stores only the artifact path, never the answer text.
    text: typeof result?.text === "string" ? result.text : "",
    conversationUrl: result?.conversationUrl ?? "",
    // R43/item 2: target-ID binding of the child turn, carried into
    // fanout.json (and the CLI task ledger) for a bound read-back.
    targetId: result?.targetId ?? null,
    completedAt: completedAt ?? null,
    // R43/item 2: the child was replayed from its N1 task record, not
    // sent again (the broker replayed the create).
    ...(result?.replayed === true ? { replayed: true } : {}),
    sendCommittedAt: result?.sendCommittedAt ?? null,
    elapsedMs: result?.elapsedMs ?? null,
    resultPath: null,
    attempts: [],
    ...diagnosisFields(result),
    // R36/item 1 (F8): the repo-fallback evidence rides the result the
    // same way the diagnosis fields do — without this passthrough the
    // envelope would drop it again on the way into the batch product
    // (the R35/W3 lossy-layer lesson). fanoutRecordEnvelope strips
    // only text, so it persists to fanout.json.
    ...(result?.repoFallback ? { repoFallback: result.repoFallback } : {}),
    ...(resultRestriction ? { restriction: resultRestriction } : {}),
  };
}

// R36/item 1 (F8): the fan-out twin of the handleAsk fallback block.
// Runs after a provider turn RETURNS (never on a throw — a thrown turn
// has no answer to classify). The fallback turn replaces the parent
// result, mapped to result shape, and the outcome is recorded as
// repoFallback evidence. A fallback failure never loses the parent
// answer: a throwing runner, an attempted-but-uncreated fallback turn,
// or a detected-but-declined sentinel all keep the parent result.
export async function applyRepoFallback({
  result,
  provider,
  prompt,
  parentRequestId,
  conversationId,
  mode,
  settleMs,
  stallTimeoutMs,
  hardTimeoutMs,
  minIntervalMs,
  maybeRepoFallback,
}) {
  if (typeof maybeRepoFallback !== "function") return result;
  // Round 61 (D17): fail closed after a provider-UI failure. A turn
  // that ended with GEMINI_MODE_FAILED / ATTACH_UPLOAD_FAILED stopped
  // before submit because the provider UI itself failed; a fallback turn
  // against the same provider would hammer the same broken UI. Do not
  // start it — keep the parent result and record why. (The fallback's
  // normal case, REPO_UNREADABLE, is a repo-side failure, not a
  // provider-UI failure, so it is unaffected.)
  if ((result?.status === "failed" || result?.status === "needs_human") &&
      isFailClosedReason(result?.reason)) {
    return {
      ...result,
      repoFallback: {
        action: "none",
        reason: `fail_closed_after_${String(result.reason).toLowerCase()}`,
      },
    };
  }
  let outcome;
  try {
    outcome = await maybeRepoFallback({
      // The runner classifies on turn shape (state / text / reason);
      // result shape carries status, so adapt it here.
      turn: { ...result, state: result.status },
      provider, prompt, parentRequestId, conversationId,
      mode, settleMs, stallTimeoutMs, hardTimeoutMs, minIntervalMs,
    });
  } catch {
    return result;
  }
  if (!outcome?.attempted) {
    if (outcome?.detected) {
      return { ...result, repoFallback: { action: "none", reason: outcome.decision?.reason } };
    }
    return result;
  }
  const repoFallback = {
    action: "retry-with-bundle",
    transport: outcome.decision?.transport,
    newRequestId: outcome.decision?.newRequestId,
    parentTurnId: result?.id ?? result?.turnId ?? null,
    ...(outcome.fallbackTurn
      ? { fallbackTurnId: outcome.fallbackTurn.id ?? null, fallbackStatus: outcome.fallbackTurn.state ?? null }
      : {}),
    ...(outcome.error ? { error: outcome.error } : {}),
  };
  if (!outcome.fallbackTurn) return { ...result, repoFallback };
  const fallback = outcome.fallbackTurn;
  return {
    id: fallback.id ?? result?.id ?? result?.turnId ?? null,
    status: fallback.state ?? fallback.status ?? result.status,
    reason: fallback.reason ?? null,
    text: fallback.text ?? "",
    conversationUrl: fallback.conversationUrl ?? result?.conversationUrl ?? "",
    // R43/item 2: the mapped fallback result used to drop the target
    // binding, so a fan-out child replaced by its fallback turn lost its
    // targetId on the way into the envelope. The fallback continues the
    // same conversation (same tab), so its target wins, else the parent's.
    ...(fallback.targetId != null
      ? { targetId: fallback.targetId }
      : (result?.targetId != null ? { targetId: result.targetId } : {})),
    sendCommittedAt: fallback.sendCommittedAt ?? null,
    elapsedMs: fallback.elapsedMs ?? null,
    repoFallback,
  };
}

function fanoutRecordEnvelope(envelope) {
  const { text, ...record } = envelope;
  return record;
}

async function writeFanoutArtifacts({ runDir, record }) {
  await mkdir(runDir, { recursive: true });
  for (const entry of record.results) {
    if (entry.status === "completed" && typeof entry._text === "string" && entry._text.length > 0) {
      const providerDir = path.join(runDir, entry.provider);
      await mkdir(providerDir, { recursive: true });
      const resultPath = path.join(providerDir, "response.md");
      await writeFile(resultPath, entry._text, { encoding: "utf8", mode: 0o600 });
      entry.resultPath = resultPath;
    }
    delete entry._text;
  }
  const recordPath = path.join(runDir, "fanout.json");
  await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  return { ...record, recordPath };
}

export async function loadFanoutRecord(runDir) {
  if (!runDir) throw new WfaError("INVALID_ARGUMENT", "A fan-out run directory is required.");
  let raw;
  try {
    raw = await readFile(path.join(path.resolve(runDir), "fanout.json"), "utf8");
  } catch {
    throw new WfaError("FANOUT_RECORD_NOT_FOUND", `No fan-out run record found in ${path.resolve(runDir)}.`);
  }
  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    throw new WfaError("FANOUT_RECORD_INVALID", `Fan-out run record in ${path.resolve(runDir)} is not valid JSON.`);
  }
  if (!record || record.kind !== "fanout" || !Array.isArray(record.results)) {
    throw new WfaError("FANOUT_RECORD_INVALID", `Fan-out run record in ${path.resolve(runDir)} is not a fan-out record.`);
  }
  return record;
}

// Fan the same brief out to several providers in parallel, one in-flight
// generation per provider and at most FANOUT_MAX_TOTAL across providers.
// Each provider runs through runTurn (default: runCdpTurn); a provider that
// throws or fails never aborts the others, and its failure is recorded
// per-provider in the run record. Per-provider answers are written to
// <runDir>/<provider>/response.md — the compare naming convention
// (<provider>/response.md, one result file per provider) — and the run
// record <runDir>/fanout.json carries per-provider status, never prompt text.
export async function runCdpFanout({
  providers,
  prompt,
  home,
  runId = uuid(),
  baseRequestId = null,
  outDir = null,
  serial = false,
  mode = "background",
  // Round 15: fan-out Gemini turns default to Task, like single turns;
  // "chat" is the opt-out. Forwarded to Gemini turns only — a task
  // value on a non-Gemini turn would fail in runCdpTurn.
  geminiMode = "task",
  conversationId = null,
  files = [],
  settleMs,
  stallTimeoutMs,
  hardTimeoutMs,
  minIntervalMs,
  runTurn = null,
  // R36/item 1 (F8): per-provider REPO_UNREADABLE fallback, built by the
  // CLI (it closes over the broker fns). Absent in direct engine use —
  // then a REPO_UNREADABLE answer is returned as-is, as before.
  maybeRepoFallback = null,
  deps = {},
  onProgress,
} = {}) {
  const normalizedProviders = normalizeFanoutProviders(providers);
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new WfaError("EMPTY_PROMPT", "Provide a prompt for the fan-out run.");
  }
  const effectiveHome = home || getHomeDir();
  const runDir = outDir ? path.resolve(outDir) : path.join(getPaths(effectiveHome).runs, String(runId));
  const requestBase = baseRequestId ? String(baseRequestId).trim() : uuid();
  if (!requestBase) throw new WfaError("INVALID_ARGUMENT", "Option --request-id must be a non-empty string.");
  const concurrency = serial ? 1 : Math.min(FANOUT_MAX_TOTAL, normalizedProviders.length);
  const turnFn = typeof runTurn === "function"
    ? runTurn
    : (args) => runCdpTurn({ ...args, deps: args.deps ?? deps });
  const promptSha256 = fanoutPromptSha256(prompt);
  const createdAt = new Date().toISOString();

  const results = new Array(normalizedProviders.length).fill(null);
  let next = 0;
  const runOneProvider = async (index) => {
    const provider = normalizedProviders[index];
    const providerRequestId = `${requestBase}:${provider}`;
    const providerConversationId = conversationId ? `${conversationId}:${provider}` : null;
    let envelope;
    try {
      const result = await turnFn({
        provider, prompt, home: effectiveHome, files,
        conversationId: providerConversationId, mode,
        ...(provider === "gemini" ? { geminiMode } : {}),
        requestId: providerRequestId, settleMs, stallTimeoutMs, hardTimeoutMs, minIntervalMs,
        deps,
      });
      // R36/item 1 (F8): the fallback runs on the returned result only.
      // result.conversationId is the parent turn's own conversation
      // (carried by the broker runTurn); without it the fallback would
      // start a new conversation and orphan the parent one-off.
      const withFallback = await applyRepoFallback({
        result, provider, prompt, parentRequestId: providerRequestId,
        conversationId: result?.conversationId ?? providerConversationId,
        mode, settleMs, stallTimeoutMs, hardTimeoutMs, minIntervalMs,
        maybeRepoFallback,
      });
      envelope = fanoutEnvelope({ provider, requestId: providerRequestId, conversationId: providerConversationId, result: withFallback, completedAt: new Date().toISOString() });
    } catch (error) {
      envelope = fanoutEnvelope({ provider, requestId: providerRequestId, conversationId: providerConversationId, error, completedAt: new Date().toISOString() });
    }
    envelope._text = envelope.text;
    results[index] = envelope;
    if (typeof onProgress === "function") {
      try { await onProgress({ ...envelope, text: envelope.text }); } catch {}
    }
  };
  // Bounded worker pool: at most `concurrency` providers in flight, one per
  // provider by construction (providers are deduplicated above). A worker
  // takes the next provider only when its previous turn has settled.
  const workers = Array.from({ length: concurrency }, async () => {
    while (next < normalizedProviders.length) {
      const index = next;
      next += 1;
      await runOneProvider(index);
    }
  });
  await Promise.all(workers);

  // Round 59 (F14): top-level restriction flag, derived from the settled
  // envelopes (each carries its restriction passthrough when restricted).
  const restrictions = fanoutRestrictions(results);

  const record = {
    version: 1, kind: "fanout", runId: String(runId), runDir, createdAt,
    promptSha256, mode, serial: Boolean(serial), concurrency,
    providers: normalizedProviders, baseRequestId: requestBase,
    files: [...files],
    settleMs: settleMs ?? null, stallTimeoutMs: stallTimeoutMs ?? null,
    hardTimeoutMs: hardTimeoutMs ?? null, minIntervalMs: minIntervalMs ?? null,
    state: fanoutRunState(results),
    results: results.map((envelope) => fanoutRecordEnvelope(envelope)),
    // Round 59 (F14): the restriction flag at the top of the overall
    // result — one summary per restricted provider, so a restricted
    // sibling cannot be buried in the per-provider list. Absent when
    // nothing is restricted, so unrestricted records are byte-identical
    // to before. Siblings continue only if unaffected (the worker pool
    // above never aborts a provider on another provider's failure).
    ...(restrictions.length ? { restrictions } : {}),
  };
  // Attach the answer text only for artifact writing; it is stripped from
  // the persisted record by writeFanoutArtifacts.
  record.results.forEach((entry, index) => { entry._text = results[index].text; });
  const saved = await writeFanoutArtifacts({ runDir, record });
  const publicResults = results.map((envelope) => {
    const savedEntry = saved.results.find((item) => item.provider === envelope.provider);
    const { _text, ...rest } = envelope;
    return { ...rest, resultPath: savedEntry?.resultPath ?? null };
  });
  return { runId: String(runId), runDir, state: saved.state, promptSha256, results: publicResults, record: saved, ...(restrictions.length ? { restrictions } : {}) };
}

// Retry exactly one provider of a recorded fan-out run. The prompt must be
// supplied again and must hash to the recorded brief — the record never
// stores prompt text. The retry mints a fresh request id derived from the
// original (`<requestId>:retry:<n>`) so broker idempotency is preserved per
// attempt and a retry can never be confused with the original turn. Only the
// named provider runs; every other provider's artifact is left untouched.
export async function retryFanoutProvider({
  runDir,
  record = null,
  provider,
  prompt,
  home,
  // Round 15: same Task default as runCdpFanout; forwarded to Gemini only.
  geminiMode = "task",
  runTurn = null,
  // R36/item 1 (F8): same per-provider fallback as runCdpFanout.
  maybeRepoFallback = null,
  deps = {},
} = {}) {
  const loaded = record ?? await loadFanoutRecord(runDir);
  const normalized = normalizeFanoutProviders([provider])[0];
  const entry = loaded.results.find((item) => item.provider === normalized);
  if (!entry) {
    throw new WfaError("FANOUT_PROVIDER_NOT_FOUND",
      `Provider ${normalized} has no entry in fan-out run ${loaded.runId}.`);
  }
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new WfaError("EMPTY_PROMPT", "Provide the original prompt to retry a provider.");
  }
  if (fanoutPromptSha256(prompt) !== loaded.promptSha256) {
    throw new WfaError("FANOUT_PROMPT_MISMATCH",
      "Retry prompt does not match the recorded fan-out brief. Resend the identical brief; use a new fan-out run for a different prompt.");
  }
  if (!isRetryableFanoutFailure(entry)) {
    throw new WfaError("FANOUT_RETRY_REFUSED",
      `Provider ${normalized} ended in state=${entry.status} reason=${entry.reason ?? "unknown"}`
      + `${entry.sendCommittedAt != null ? " with sendCommittedAt set" : ""}.`
      + " Only a definite pre-submit failure may be retried; inspect the provider tab or run"
      + ` wfa cdp read --task-id ${entry.turnId ?? entry.requestId} before resending.`);
  }
  const attempts = Array.isArray(entry.attempts) ? entry.attempts : [];
  const attemptNumber = attempts.length + 1;
  const retryRequestId = `${entry.requestId}:retry:${attemptNumber}`;
  const turnFn = typeof runTurn === "function"
    ? runTurn
    : (args) => runCdpTurn({ ...args, deps: args.deps ?? deps });
  let result;
  try {
    result = await turnFn({
      provider: normalized, prompt, home: home ?? loaded.home ?? getHomeDir(),
      files: loaded.files ?? [], conversationId: entry.conversationId ?? null,
      mode: loaded.mode ?? "background",
      ...(normalized === "gemini" ? { geminiMode } : {}),
      requestId: retryRequestId,
      settleMs: loaded.settleMs ?? undefined, stallTimeoutMs: loaded.stallTimeoutMs ?? undefined,
      hardTimeoutMs: loaded.hardTimeoutMs ?? undefined, minIntervalMs: loaded.minIntervalMs ?? undefined,
      deps,
    });
    // R36/item 1 (F8): same fallback as the run path, on the returned
    // result only — a throw below converts to a failed result and is
    // never re-checked.
    result = await applyRepoFallback({
      result, provider: normalized, prompt, parentRequestId: retryRequestId,
      conversationId: result?.conversationId ?? entry.conversationId ?? null,
      mode: loaded.mode ?? "background",
      settleMs: loaded.settleMs ?? undefined, stallTimeoutMs: loaded.stallTimeoutMs ?? undefined,
      hardTimeoutMs: loaded.hardTimeoutMs ?? undefined, minIntervalMs: loaded.minIntervalMs ?? undefined,
      maybeRepoFallback,
    });
  } catch (error) {
    // R35/W3: same field-existence passthrough as fanoutEnvelope — a
    // retry throw that already carries the submission diagnosis keeps
    // it (the envelope below copies these fields from the result).
    result = { status: "failed", reason: String(error?.code ?? "fanout_provider_error").toLowerCase(),
      error: error?.message ?? String(error), text: "",
      sendCommittedAt: error?.turn?.sendCommittedAt ?? error?.sendCommittedAt ?? null,
      ...(typeof error?.safeToResend === "boolean" ? { safeToResend: error.safeToResend } : {}),
      ...(typeof error?.submissionState === "string" && error.submissionState
        ? { submissionState: error.submissionState } : {}),
      ...(error?.livePage !== undefined && error.livePage !== null
        ? { details: { livePage: error.livePage } } : {}),
    };
  }
  const envelope = fanoutEnvelope({
    provider: normalized, requestId: retryRequestId,
    conversationId: entry.conversationId ?? null, result,
    error: null,
    // R43/item 1: when the retried provider settled, like the run path.
    completedAt: new Date().toISOString(),
  });
  const attempt = {
    requestId: retryRequestId, turnId: envelope.turnId, status: envelope.status,
    reason: envelope.reason, at: new Date().toISOString(),
  };
  const updated = {
    ...entry, ...envelope, text: undefined, _text: envelope.text,
    attempts: [...attempts, attempt], retriedAt: attempt.at,
  };
  delete updated.text;
  loaded.results = loaded.results.map((item) => (item.provider === normalized ? updated : item));
  loaded.state = fanoutRunState(loaded.results.map((item) => ({ status: item.status })));
  // Round 59 (F14): recompute the top-level restriction flag — a retry can
  // introduce a restriction (e.g. the retried provider hits a limits page),
  // and the persisted record must not keep the pre-retry flag. Absent when
  // nothing is restricted.
  const updatedRestrictions = fanoutRestrictions(loaded.results);
  if (updatedRestrictions.length) loaded.restrictions = updatedRestrictions;
  else delete loaded.restrictions;
  loaded.updatedAt = new Date().toISOString();
  const runDirPath = runDir ? path.resolve(runDir) : path.resolve(loaded.runDir);
  const saved = await writeFanoutArtifacts({ runDir: runDirPath, record: loaded });
  const savedEntry = saved.results.find((item) => item.provider === normalized);
  const { _text, ...publicEntry } = updated;
  return { record: saved, result: { ...publicEntry, resultPath: savedEntry?.resultPath ?? null }, runDir: runDirPath };
}
