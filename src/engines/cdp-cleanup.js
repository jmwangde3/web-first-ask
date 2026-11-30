import { getHomeDir } from "../paths.js";
import { WfaError } from "../errors.js";
import { sleep as defaultSleep } from "../util.js";
import { recoverBrowser } from "../browser/recovery.js";
import { connectCdp } from "../browser/cdp.js";
import * as defaultDriver from "../browser/driver.js";
// R20 item 2: pure geometry helpers for the trusted-click point (same as
// the submit path); the CDP effect itself goes through the injected
// driver.dispatchTrustedClick, never a direct import here.
import { randomApproachStart, randomPointInRect } from "../browser/humanize.js";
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

// R31 defect A — infer the provider from a conversation URL host so
// `cleanup --url <url>` works without --provider. The host alone is NOT
// trusted: callers still validate the full URL with
// isValidConversationUrl(provider, url), which checks the path shape.
function inferProviderFromConversationUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.hostname === "chatgpt.com") return "chatgpt";
  if (parsed.hostname === "gemini.google.com") return "gemini";
  if (parsed.hostname === "claude.ai") return "claude";
  return undefined;
}

// R22 item 1 — settle wait (ChatGPT two-phase path only): after navigation,
// poll the menu button rect until it is stable across two consecutive
// reads SETTLE_INTERVAL_MS apart, bounded by SETTLE_TIMEOUT_MS. A single
// probe is short (the adapter caps each lookup wait at 500 ms), so the
// wait costs at most ~SETTLE_TIMEOUT_MS + one probe. It never blocks the
// delete: on timeout (or on probe errors / button-not-found) del proceeds
// to phase 1 unchanged. SETTLE_MAX_READS caps the loop for callers whose
// sleep resolves instantly (tests); with a real 500 ms sleep the wall-clock
// deadline governs first.
const SETTLE_TIMEOUT_MS = 5000;
const SETTLE_INTERVAL_MS = 500;
const SETTLE_MAX_READS = Math.floor(SETTLE_TIMEOUT_MS / SETTLE_INTERVAL_MS) + 1;
// R24 item 1 — hover dwell: after the mouse moves onto the menu button,
// wait this long before the trusted click so the page's hover state
// (React mouseover handling) can apply. Same injected `sleep` as the
// settle wait, so tests control it.
const HOVER_DWELL_MS = 500;
const sameRect = (a, b) => Boolean(a && b)
  && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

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
export function makeDeleteConversation({
  cdp, driver, adapters, sleep = defaultSleep, random = Math.random,
  activateTabForDelete = false,
} = {}) {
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
    // R20 item 2 — two-phase delete (ChatGPT first, Claude since R40,
    // Gemini since R45 wave 1): the adapter exposes the two-phase
    // functions ONLY when it implements both, and Gemini now does. The
    // legacy single evaluate is also the fallback when the trusted
    // click itself throws (or the phase-1 evaluate fails before any
    // click), so one failed click never makes the whole delete
    // unusable — and the fallback is exactly the pre-R20 behaviour.
    const hasTwoPhase = typeof adapter?.buildDeleteMenuButtonJs === "function"
      && typeof adapter?.buildDeleteMenuPollJs === "function";
    const legacyScript = typeof adapter?.buildDeleteConversationJs === "function"
      ? adapter.buildDeleteConversationJs(conversationUrl)
      : null;
    if (!legacyScript && !hasTwoPhase) return { success: false, reason: "adapter_delete_not_supported" };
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
      // R22 item 1 — settleMs counts from navigation, not from the first
      // probe, so the next round can tell a slow navigation apart from a
      // slow layout.
      const navigatedAt = Date.now();
      const evalJs = async (script) => {
        const evalResult = await cdp.send("Runtime.evaluate", {
          expression: script,
          awaitPromise: true,
          returnByValue: true,
        }, tab.sessionId);
        return evalResult?.result?.value;
      };
      // R21 item 2 — foreground-hypothesis tab state (visibilityState /
      // hasFocus) as reported by phase 1. Only real (string / boolean)
      // values are kept: the adapter reports null when the page has no
      // such API, and nulls must not mint a diagnostics object on
      // failures that never had tab state.
      const pickTabState = (value) => {
        if (!value || typeof value !== "object") return null;
        const out = {};
        if (typeof value.visibilityState === "string") out.visibilityState = value.visibilityState;
        if (typeof value.hasFocus === "boolean") out.hasFocus = value.hasFocus;
        return Object.keys(out).length ? out : null;
      };
      // Captured from phase 1 (set below); failResult reuses it for
      // phase-2 failures, which carry no tab state of their own.
      let phase1TabState = null;
      // R24 item 1 — hydration state captured from phase 1 (readyState /
      // hovered, only real string / boolean values are kept — same rule
      // as pickTabState: the adapter reports null when the page has no
      // such API, and nulls must not mint a diagnostics object).
      const pickHydration = (value) => {
        if (!value || typeof value !== "object") return null;
        const out = {};
        if (typeof value.readyState === "string") out.readyState = value.readyState;
        if (typeof value.hovered === "boolean") out.hovered = value.hovered;
        return Object.keys(out).length ? out : null;
      };
      let phase1Hydration = null;
      // R24 item 1 — post-hover, pre-click hover-state read (set below);
      // the hover check's hovered wins over phase 1's pre-hover baseline,
      // and it fills readyState when phase 1 had none.
      let hoverCheck = null;
      // R41/item 2 — post-hover, pre-click hover-state read for the
      // Delete item (set below, only when the adapter offers
      // buildDeleteMenuItemHoverCheckJs). Merged as itemHovered so it
      // never overwrites the menu button's hovered above; only a real
      // boolean mints the key.
      let itemHoverCheck = null;
      // R26 item 1 — hover-move error (set when a hover move throws).
      // A throwing hover move is no longer fully silent: the error is
      // recorded so a failure can tell "the mouse never got there" from
      // "the mouse got there but hover did not apply". Still never a
      // delete failure — the click goes ahead either way.
      let hoverMoveError = null;
      const hydrationDiagnostics = () => {
        const merged = {
          ...(phase1Hydration || {}),
          ...(hoverCheck || {}),
          ...(typeof itemHoverCheck?.hovered === "boolean" ? { itemHovered: itemHoverCheck.hovered } : {}),
          ...(hoverMoveError ? { hoverMoveError } : {}),
        };
        return Object.keys(merged).length ? merged : null;
      };
      // R26 item 1 — click-point probe result (set before the click, see
      // below). Null unless the probe found a real topmost element that
      // is NOT the button or one of its descendants (an overlay, a
      // tooltip, a neighbouring row): a topmost that IS the button
      // carries no signal, so it never mints a key — same only-when-real
      // rule as phase1TabState / settle / hydration.
      let clickPoint = null;
      // R42 item 1 — menu/dialog snapshot taken IMMEDIATELY after the
      // trusted Delete-item click (set below). The 5 s dialog wait in
      // phase 2b only reports the state at the END of the wait, so a
      // dialog that flashes (or a menu that closes instantly) is
      // invisible without it. Only a real snapshot mints the key.
      let postClickState = null;
      // R35 item 5 — scroll story captured from the settle probe and
      // phase 1 (both run the same lookup): the scroll snapshot, and
      // whether the button had to be scrolled into view. Merged into
      // failures the same way as the settle diagnostics, so a
      // delete_menu_not_opened failure finally carries the scroll fields
      // the r34 verification was missing (it had none at all).
      // R38 — the snapshot also rides nested under diagnostics.scroll
      // on the link-wait / button-not-found failure returns (the
      // adapter attaches it there, not top-level). A settle probe that
      // scrolled to load the target and then failed its short wait
      // (the r37 live shape: the 1200 ms render lands after the
      // probe's 500 ms wait) must still have its scroll survive into
      // the success diagnostics when phase 1 later finds the link
      // without scrolling — the old top-level-only read dropped it.
      // The nested read only fires when there is no top-level scroll,
      // so a fresh top-level snapshot always wins.
      let deleteScroll = null;
      let buttonScrolledIntoView = false;
      const captureDeleteScroll = (value) => {
        if (!value || typeof value !== "object") return;
        if (value.scroll && typeof value.scroll === "object" && Object.keys(value.scroll).length) {
          deleteScroll = value.scroll;
        } else if (value.diagnostics && typeof value.diagnostics === "object"
          && value.diagnostics.scroll && typeof value.diagnostics.scroll === "object"
          && Object.keys(value.diagnostics.scroll).length) {
          deleteScroll = value.diagnostics.scroll;
        }
        if (value.scrolledIntoView === true) buttonScrolledIntoView = true;
      };
      const scrollDiagnostics = () => ({
        ...(deleteScroll ? { scroll: deleteScroll } : {}),
        ...(buttonScrolledIntoView ? { scrolledIntoView: true } : {}),
      });
      // R28 item 2 — menu-open latency (menuOpenMs): the trusted-click
      // dispatch timestamp, and whether the click actually went out.
      // The clock starts at dispatch, not at navigation or phase 1, so
      // settle / hover / dwell time is deliberately excluded — the field
      // measures click dispatch -> menu visible only. The flag matters:
      // a click that threw never opened the menu, so a legacy fallback
      // afterwards must not inherit this timestamp (its synthetic click
      // is a different interaction with no del-side dispatch time).
      let clickDispatchedAt = null;
      let trustedClickDispatched = false;
      // R28 item 2 — menuOpenMs from a phase-2 value: the menu-seen
      // timestamp (page clock, same machine wall clock as Date.now()
      // here) minus the trusted-click dispatch timestamp. Null when no
      // trusted click went out, or when phase 2 never saw a menu (or
      // the adapter never reported one) — never fabricated.
      const menuOpenMs = (phase2Value) => {
        if (!trustedClickDispatched || typeof clickDispatchedAt !== "number") return null;
        const seenAt = phase2Value && typeof phase2Value === "object" ? phase2Value.menuSeenAt : null;
        return typeof seenAt === "number" ? seenAt - clickDispatchedAt : null;
      };
      const pickClickPoint = (value) => {
        if (!value || typeof value !== "object" || value.success !== true) return null;
        if (value.isButton) return null;
        const top = value.topmost;
        if (!top || typeof top !== "object") return null;
        const out = {};
        if (typeof top.tag === "string") out.tag = top.tag;
        if (typeof top.class === "string") out.class = top.class;
        if (typeof top.ariaLabel === "string") out.ariaLabel = top.ariaLabel;
        return Object.keys(out).length ? out : null;
      };
      // R22 item 1 — phase 1 hoisted out of the two-phase block so the
      // settle diagnostics below can read the rect phase 1 captured.
      let phase1 = null;
      // R22 item 1 — settle probe result, set by the settle loop below
      // (two-phase path only). Null until the settle has observed at
      // least one button rect.
      let settleProbe = null;
      // R22 item 1 — settle diagnostics, merged into failures the same way
      // as phase1TabState: only when the settle observed at least one
      // button rect (a settle that never saw the button carries no signal
      // — phase 1 reports its own reason then — so no key is minted for
      // it, keeping the r18/r21 "no diagnostics" behaviour). phase1Rect
      // is attached when phase 1 captured a rect, so the next round can
      // compare the settled rect with the rect phase 1 actually clicked.
      const settleDiagnostics = () => {
        if (!settleProbe) return null;
        return { ...settleProbe, ...(phase1?.rect ? { phase1Rect: phase1.rect } : {}) };
      };
      const failResult = (value, extra = {}) => {
        // Round 18, item 1: the adapter's delete diagnostics (button info,
        // visible menu item texts) pass through so the failure is locatable
        // from the cleanup output instead of only the reason code.
        // R21 item 2: the phase-1 tab state merges into the same
        // diagnostics object — a value's own tab state wins, otherwise the
        // phase-1 capture is reused (so delete_menu_not_opened from phase
        // 2 still carries the pre-click tab state).
        // R22 item 1: the settle diagnostics join the same object, only
        // when the settle observed a rect (see settleDiagnostics).
        // R24 item 1: the hydration diagnostics join the same object,
        // only when at least one read carried a real value (see
        // hydrationDiagnostics); the hover check's hovered wins over
        // phase 1's pre-hover baseline.
        // R26 item 1: the click-point diagnostics join the same object,
        // only when the probe found a real occluding element (see
        // pickClickPoint); a topmost that is the button never mints it.
        // R35 item 5: the scroll diagnostics join the same object, only
        // when the lookup scrolled or scrolled the button into view.
        const tabState = pickTabState(value) || phase1TabState;
        const settle = settleDiagnostics();
        const hydration = hydrationDiagnostics();
        // R36/item 2 (fan-out3): caller-supplied extra diagnostics
        // (listRefreshed) merge last — they never collide with the
        // adapter's own fields.
        const diagnostics = { ...(value?.diagnostics || {}), ...(tabState || {}), ...(settle ? { settle } : {}), ...(hydration ? { hydration } : {}), ...(clickPoint ? { clickPoint } : {}), ...scrollDiagnostics(), ...extra };
        return {
          success: false,
          reason: value?.reason || "delete_eval_failed",
          // R28 item 2 — every two-phase failure carries the latency:
          // a number when the menu was seen, null when it never opened
          // (or no trusted click went out). A legacy-fallback failure
          // also lands here with null (no trusted-click timestamp).
          menuOpenMs: menuOpenMs(value),
          // R31 defect B — the adapter's target-binding evidence rides
          // along so the bulk layer can tell "session already gone"
          // (actual "/") from a real mismatch (another /c/<id>).
          // Only when present, so outcomes without it keep the bare
          // shape; nothing about the delete flow itself changes.
          ...(typeof value?.actual === "string" ? { actual: value.actual } : {}),
          ...(typeof value?.expected === "string" ? { expected: value.expected } : {}),
          ...(Object.keys(diagnostics).length ? { diagnostics } : {}),
        };
      };
      const runLegacy = async () => {
        if (!legacyScript) return { success: false, reason: "adapter_delete_not_supported" };
        const value = await evalJs(legacyScript);
        stats.deletes += 1;
        // R38: the legacy evaluate's lookup may have scrolled to find
        // the link — capture its scroll story the same way the
        // two-phase path does, and carry it on success (the old code
        // returned a bare { success: true } and dropped it). A legacy
        // failure already flows through failResult, which merges the
        // value's own diagnostics plus the captured scroll.
        captureDeleteScroll(value);
        if (value?.success) {
          const scroll = scrollDiagnostics();
          return { success: true, ...(Object.keys(scroll).length ? { diagnostics: scroll } : {}) };
        }
        return failResult(value);
      };
      if (hasTwoPhase && typeof driver?.dispatchTrustedClick === "function") {
        // R22 item 1 — settle wait: the delete runs right after
        // Page.navigate returns, which only means navigation was initiated
        // — the button may be rendered but not yet interactive (hydration
        // gap) or still moving (layout shift), which matches the r21 live
        // shape (button found, trusted click dispatched, foreground tab,
        // menu still not opening 4/5 times). Poll the button rect until
        // two consecutive reads agree, then run phase 1. Any probe failure
        // (evaluate throw, button not found yet) is treated as "no rect
        // this read" — never a delete failure — and an adapter without
        // buildDeleteButtonRectJs (older adapters) skips the wait entirely.
        if (typeof adapter?.buildDeleteButtonRectJs === "function") {
          const settleStartedAt = Date.now();
          const settleDeadline = settleStartedAt + SETTLE_TIMEOUT_MS;
          let prevRect = null;
          let lastRect = null;
          let rectChanged = false;
          let settled = false;
          let reads = 0;
          while (reads < SETTLE_MAX_READS) {
            if (reads > 0) {
              await sleep(SETTLE_INTERVAL_MS);
              if (Date.now() >= settleDeadline) break;
            }
            let probe = null;
            try {
              probe = await evalJs(adapter.buildDeleteButtonRectJs(conversationUrl));
            } catch {
              probe = null;
            }
            reads += 1;
            // R35 item 5: the probe may be the one that scrolls the
            // button into view — capture its scroll story too.
            captureDeleteScroll(probe);
            const rect = probe && typeof probe === "object" && probe.rect && typeof probe.rect === "object"
              ? probe.rect
              : null;
            if (rect) {
              lastRect = rect;
              if (prevRect) {
                if (sameRect(rect, prevRect)) { settled = true; break; }
                rectChanged = true;
              }
              prevRect = rect;
            }
          }
          // Only a settle that saw the button at least once mints
          // diagnostics (see settleDiagnostics above); settleMs counts
          // from navigation, so a slow navigation is visible in it.
          if (lastRect) {
            settleProbe = {
              settleMs: Date.now() - navigatedAt,
              settled,
              rectChanged,
              lastRect,
            };
          }
        }
        // Phase 1: find the menu button (same lookup as the legacy path)
        // and stamp the menus visible before the click; it never clicks.
        // An evaluate failure here means no click was dispatched, so the
        // legacy path below is still safe to try.
        try {
          phase1 = await evalJs(adapter.buildDeleteMenuButtonJs(conversationUrl));
        } catch {
          phase1 = null;
        }
        // R21 item 2: capture the pre-click tab state before anything
        // else can overwrite it; failResult merges it into every
        // failure below.
        phase1TabState = pickTabState(phase1);
        // R24 item 1: capture the phase-1 hydration state the same way.
        phase1Hydration = pickHydration(phase1);
        // R35 item 5: capture the phase-1 scroll story the same way.
        captureDeleteScroll(phase1);
        if (phase1 && phase1.success === false) {
          // R36/item 2 (fan-out3): a just-created first-screen session's
          // link never enters the DOM during the 10 s lookup wait — a
          // list-freshness issue, not a scroll shape (r34: observe
          // targetSeenDuringScroll + whether a retry a minute later
          // succeeds). When phase 1 fails with
          // current_session_link_not_found AND the target was never seen
          // in the DOM at all (no targetSeenDuringScroll), reload the
          // tab once and re-run phase 1 once. A target that WAS seen
          // (scroll/depth shape) or any other reason never retries, and
          // the retry never retries again. A genuinely nonexistent
          // session navigates to "/" and fails target_url_mismatch, not
          // this reason, so the retry cannot fire for it.
          const targetSeen = phase1?.diagnostics?.scroll?.targetSeenDuringScroll === true;
          if (phase1.reason === "current_session_link_not_found" && !targetSeen) {
            let reloaded = false;
            try {
              await cdp.send("Page.reload", { ignoreCache: true }, tab.sessionId);
              reloaded = true;
            } catch {
              reloaded = false;
            }
            if (reloaded) {
              let retryPhase1 = null;
              try {
                retryPhase1 = await evalJs(adapter.buildDeleteMenuButtonJs(conversationUrl));
              } catch {
                retryPhase1 = null;
              }
              if (retryPhase1?.success) {
                phase1 = retryPhase1;
                const retryTabState = pickTabState(phase1);
                if (retryTabState) phase1TabState = retryTabState;
                const retryHydration = pickHydration(phase1);
                if (retryHydration) phase1Hydration = retryHydration;
                captureDeleteScroll(phase1);
                // Fall through to the success branch below with the
                // retried phase 1.
              } else {
                stats.deletes += 1;
                captureDeleteScroll(retryPhase1);
                return failResult(retryPhase1 ?? phase1, { listRefreshed: true });
              }
            }
          }
          // The button/link lookup failed with a reason: the legacy path
          // runs the same lookup and would fail identically, so return
          // the reason directly instead of re-running the lookup. But
          // a retried phase 1 that SUCCEEDED must not fall through to
          // this return — it falls through to the success branch below
          // instead.
          if (!phase1?.success) {
            stats.deletes += 1;
            return failResult(phase1);
          }
        }
        if (phase1?.success) {
          // R19 live proved synthetic events (even the full pointer/mouse
          // sequence) cannot open the Radix menu; the trusted CDP mouse
          // click is the only verified interaction. Point and trajectory
          // follow the submit path exactly: a randomised point inside the
          // button rect (randomPointInRect) with a curved Bezier approach
          // (randomApproachStart), same WFA_MOUSE_TRAJECTORY kill-switch.
          let point = randomPointInRect(phase1.rect, random);
          if (point) {
            const trajectory = process.env.WFA_MOUSE_TRAJECTORY === "direct" ? "direct" : "bezier";
            // P2: background cleanup must never activate its target:
            // Target.activateTarget can restore and foreground Chrome.
            // Emulate page focus on the attached session instead. This
            // preserves trusted CDP input without changing OS window focus.
            if (activateTabForDelete === true
              && typeof driver?.activateTab === "function" && tab?.targetId) {
              try {
                await driver.activateTab(cdp, tab.targetId);
              } catch {}
            } else {
              // Reapply after navigation, immediately before trusted input.
              // attachTab also enables this; this is not window activation.
              try {
                await cdp.send(
                  "Emulation.setFocusEmulationEnabled",
                  { enabled: true },
                  tab.sessionId,
                );
              } catch {}
            }
            // R24 item 1 — hover + dwell before the trusted click. The
            // r23 live failure (delete_menu_not_opened with a settled
            // rect, visible + focused tab) excluded layout and
            // foreground: the button is rendered and stable but not yet
            // interactive — a hydration / hover-state timing gap. The
            // mouse first travels to the button centre over the same
            // Bezier path the click uses (shared moveMouseTo helper, no
            // second Bezier copy), then rests HOVER_DWELL_MS so the
            // hover state can apply, and only then is the click
            // dispatched. A driver without moveMouseTo (older mocks)
            // simply skips the hover and the click keeps its old
            // approach.
            //
            // R26 item 1 — hoverAndCheck: one hover + dwell + hover-state
            // read, shared by the first hover and the retry below so the
            // two cannot drift. Returns { done, check }: done is true
            // when the mouse move itself succeeded (the mouse is on the
            // button, so the click can go in place); check is the
            // hover-state read (null when the adapter has no hover-check
            // function or the read threw). A failed hover move is
            // recorded in hoverMoveError (see above) but never a delete
            // failure: the dwell and the check still run, and the click
            // still goes ahead.
            // R41/item 2 — the hover check is now a parameter: the
            // menu-button hover reads buildDeleteHoverCheckJs, the
            // Delete-item hover reads buildDeleteMenuItemHoverCheckJs.
            // Same dwell + read shape either way.
            const hoverAndCheck = async (pt, approach, buildCheckJs = null) => {
              let done = false;
              if (typeof driver?.moveMouseTo === "function") {
                try {
                  await driver.moveMouseTo(cdp, tab.sessionId, pt, {
                    from: approach,
                    trajectory,
                    random,
                    sleep,
                  });
                  done = true;
                } catch (error) {
                  hoverMoveError = error?.message || String(error);
                }
                await sleep(HOVER_DWELL_MS);
                // Post-hover, pre-click hover-state read (adapter-gated,
                // best-effort): the value that can confirm or refute the
                // hydration hypothesis on a failure. Never blocks the
                // click — any failure leaves the check null.
                if (typeof buildCheckJs === "function") {
                  try {
                    const check = await evalJs(buildCheckJs());
                    return { done, check: pickHydration(check?.success ? check : null) };
                  } catch {
                    return { done, check: null };
                  }
                }
              }
              return { done, check: null };
            };
            let approachFrom = trajectory === "bezier" ? randomApproachStart(point, random) : null;
            let hover = await hoverAndCheck(point, approachFrom,
              typeof adapter?.buildDeleteHoverCheckJs === "function"
                ? () => adapter.buildDeleteHoverCheckJs(conversationUrl)
                : null);
            let hoverDone = hover.done;
            hoverCheck = hover.check;
            // R26 item 1 — hover retry: the r25 live failure sample
            // (delete_menu_not_opened with readyState=complete,
            // hovered=false, a settled rect, a visible + focused tab)
            // refuted the r24 assumption that the hover takes effect:
            // the trusted hover move does not always put the button into
            // hover state. When the check reads hovered=false, re-locate
            // the button (a fresh phase-1 lookup — fresh rect, fresh
            // menu token, fresh tab/hydration state) and hover + dwell
            // once more, then re-read the hover state. At most one retry:
            // a still-false hover never blocks the click, it is only
            // recorded. A retry phase 1 that fails (or a degenerate
            // fresh rect) keeps the original phase 1 / point and the
            // delete proceeds unchanged.
            if (hoverCheck?.hovered === false) {
              let retryPhase1 = null;
              try {
                retryPhase1 = await evalJs(adapter.buildDeleteMenuButtonJs(conversationUrl));
              } catch {
                retryPhase1 = null;
              }
              if (retryPhase1?.success) {
                phase1 = retryPhase1;
                const freshTabState = pickTabState(phase1);
                if (freshTabState) phase1TabState = freshTabState;
                const freshHydration = pickHydration(phase1);
                if (freshHydration) phase1Hydration = freshHydration;
                captureDeleteScroll(phase1);
                const retryPoint = randomPointInRect(phase1.rect, random);
                if (retryPoint) {
                  point = retryPoint;
                  approachFrom = trajectory === "bezier" ? randomApproachStart(point, random) : null;
                  hover = await hoverAndCheck(point, approachFrom,
                    typeof adapter?.buildDeleteHoverCheckJs === "function"
                      ? () => adapter.buildDeleteHoverCheckJs(conversationUrl)
                      : null);
                  hoverDone = hover.done;
                  hoverCheck = hover.check;
                }
              }
            }
            // R26 item 1 — click-point probe: just before the trusted
            // click, read which element is topmost at the actual click
            // point (adapter-gated, best-effort). Never blocks the click
            // — any failure leaves clickPoint null. Only a real occluding
            // element mints diagnostics.clickPoint (see pickClickPoint).
            if (typeof adapter?.buildDeleteClickPointJs === "function") {
              try {
                const cp = await evalJs(adapter.buildDeleteClickPointJs(conversationUrl, point));
                clickPoint = pickClickPoint(cp);
              } catch {
                clickPoint = null;
              }
            }
            try {
              // R28 item 2 — start the menu-open clock at dispatch; the
              // flag flips only once the click actually went out, so a
              // throwing dispatch leaves menuOpenMs null (see above).
              clickDispatchedAt = Date.now();
              await driver.dispatchTrustedClick(cdp, tab.sessionId, point, {
                // Mouse already on the button after a successful hover:
                // click in place instead of travelling away and back
                // (a fresh approach would re-enter the button and the
                // click could again land before React processes the
                // hover state). Without a hover the click keeps the old
                // Bezier approach from a random start point.
                from: hoverDone ? point : approachFrom,
                trajectory,
                random,
                sleep,
              });
              trustedClickDispatched = true;
            } catch {
              // The trusted click itself threw: fall back to the legacy
              // single evaluate (synthetic click sequence).
              return runLegacy();
            }
            // R41/item 2 — trusted click on the Delete item (adapters
            // that offer buildDeleteMenuItemJs + buildDeleteConfirmJs,
            // i.e. Claude): the item is located first (phase 2a, never
            // clicks), the del hovers + dwells + reads the item hover
            // state and dispatches a trusted CDP click at the item rect
            // centre, and a second evaluate (phase 2b) waits for the
            // dialog, confirms and verifies. A synthetic item click
            // closes the Radix menu without opening the dialog (R40
            // live, both Claude sessions), so the old single phase-2
            // evaluate is NOT run here — it only stays as the fallback
            // below for adapters without the pair (ChatGPT, whose
            // synthetic item click works live) and for a degenerate
            // item rect, where no trusted click has a target. A
            // throwing item click never falls back to the legacy path:
            // the menu is open, so re-running it would toggle the menu
            // closed with an unknowable outcome — report
            // delete_item_click_failed instead.
            const hasItemClick = typeof adapter?.buildDeleteMenuItemJs === "function"
              && typeof adapter?.buildDeleteConfirmJs === "function";
            if (hasItemClick) {
              let item;
              try {
                item = await evalJs(adapter.buildDeleteMenuItemJs(conversationUrl, phase1.preClickMenuToken, phase1.menuButton));
              } catch (error) {
                stats.deletes += 1;
                const settle = settleDiagnostics();
                const hydration = hydrationDiagnostics();
                const extra = { ...(phase1TabState || {}), ...(settle ? { settle } : {}), ...(hydration ? { hydration } : {}), ...(clickPoint ? { clickPoint } : {}), ...scrollDiagnostics() };
                return {
                  success: false,
                  reason: error?.message || String(error),
                  menuOpenMs: null,
                  ...(Object.keys(extra).length ? { diagnostics: extra } : {}),
                };
              }
              if (item?.success) {
                const itemPoint = randomPointInRect(item.rect, random);
                if (itemPoint) {
                  const itemApproachFrom = trajectory === "bezier" ? randomApproachStart(itemPoint, random) : null;
                  const itemHover = await hoverAndCheck(itemPoint, itemApproachFrom,
                    typeof adapter?.buildDeleteMenuItemHoverCheckJs === "function"
                      ? () => adapter.buildDeleteMenuItemHoverCheckJs(conversationUrl, phase1.preClickMenuToken)
                      : null);
                  itemHoverCheck = itemHover.check;
                  // R42/item 1 — re-locate the item right before the
                  // click and verify the click point: the phase-2a rect
                  // is hundreds of ms old by now (hover move + 500 ms
                  // dwell + hover-check evaluate), and R41 live proved
                  // a click can land without opening the dialog. A
                  // re-located item whose topmost element at the click
                  // point is not the item (or its descendant) fails
                  // closed with a new reason instead of clicking
                  // blindly. Adapter-gated: an adapter without the
                  // builder keeps the old behaviour (the hover already
                  // proved the point is on the item). A throwing check
                  // never blocks the click — only a definite "not the
                  // item" verdict does.
                  if (typeof adapter?.buildDeleteMenuItemClickPointJs === "function") {
                    let clickCheck = null;
                    try {
                      clickCheck = await evalJs(adapter.buildDeleteMenuItemClickPointJs(conversationUrl, phase1.preClickMenuToken, itemPoint));
                    } catch {
                      clickCheck = null;
                    }
                    if (clickCheck && clickCheck.success === false) {
                      stats.deletes += 1;
                      return failResult(clickCheck);
                    }
                  }
                  try {
                    await driver.dispatchTrustedClick(cdp, tab.sessionId, itemPoint, {
                      from: itemHover.done ? itemPoint : itemApproachFrom,
                      trajectory,
                      random,
                      sleep,
                    });
                  } catch {
                    stats.deletes += 1;
                    return failResult({
                      reason: "delete_item_click_failed",
                      menuSeenAt: item.menuSeenAt ?? null,
                    }, {
                      ...(item.menuItem && typeof item.menuItem === "object" ? { menuItem: item.menuItem } : {}),
                    });
                  }
                  // R42/item 1 — immediate post-click snapshot (see
                  // above): the dialog wait below only reports the
                  // state at the END of the wait. Best-effort: a
                  // throwing snapshot never fails the delete.
                  if (typeof adapter?.buildDeletePostClickSnapshotJs === "function") {
                    try {
                      const snap = await evalJs(adapter.buildDeletePostClickSnapshotJs(conversationUrl, itemPoint));
                      if (snap?.success && snap.snapshot && typeof snap.snapshot === "object") postClickState = snap.snapshot;
                    } catch {
                      postClickState = null;
                    }
                  }
                  let confirm;
                  try {
                    confirm = await evalJs(adapter.buildDeleteConfirmJs(conversationUrl, phase1.menuButton));
                  } catch (error) {
                    stats.deletes += 1;
                    const settle = settleDiagnostics();
                    const hydration = hydrationDiagnostics();
                    const extra = { ...(phase1TabState || {}), ...(settle ? { settle } : {}), ...(hydration ? { hydration } : {}), ...(clickPoint ? { clickPoint } : {}), ...scrollDiagnostics(), ...(postClickState ? { postClickState } : {}) };
                    return {
                      success: false,
                      reason: error?.message || String(error),
                      menuOpenMs: menuOpenMs(item),
                      ...(Object.keys(extra).length ? { diagnostics: extra } : {}),
                    };
                  }
                  stats.deletes += 1;
                  if (confirm?.success) {
                    const scroll = scrollDiagnostics();
                    return { success: true, menuOpenMs: menuOpenMs(item), ...(Object.keys(scroll).length ? { diagnostics: scroll } : {}) };
                  }
                  // R42/item 1 — the confirm object carries no
                  // menuSeenAt, so the menu-open latency was null for
                  // the whole new flow (the R41 live menuOpenMs=null
                  // artifact): reuse phase 2a's sighting instead. The
                  // immediate post-click snapshot rides along when one
                  // was captured.
                  return failResult({ ...confirm, menuSeenAt: item.menuSeenAt ?? null }, { ...(postClickState ? { postClickState } : {}) });
                }
                // Degenerate item rect: no trusted-click target — fall
                // through to the old phase-2 evaluate below (synthetic
                // item click), the only remaining path.
              } else {
                stats.deletes += 1;
                return failResult(item);
              }
            }
            // Phase 2: poll the menu the trusted click opened, click the
            // delete item, confirm, verify. A phase-2 evaluate failure is
            // NOT retried through the legacy path: the click already
            // landed, so re-running the legacy flow would click the menu
            // toggle a second time (possibly closing the just-opened menu)
            // with an unknowable outcome — report the error instead.
            let phase2;
            try {
              phase2 = await evalJs(adapter.buildDeleteMenuPollJs(conversationUrl, phase1.preClickMenuToken, phase1.menuButton));
            } catch (error) {
              stats.deletes += 1;
              // R21 item 2: the pre-click tab state rides along so a
              // phase-2 evaluate failure is still diagnosable for the
              // foreground hypothesis; the reason is unchanged.
              // R22 item 1: the settle diagnostics ride along the same
              // way (only when the settle observed a rect); when neither
              // exists no diagnostics key is minted, as before.
              // R24 item 1: the hydration diagnostics ride along the
              // same way (only when a read carried a real value).
              // R26 item 1: the click-point diagnostics ride along the
              // same way (only when the probe found a real occluder).
              const settle = settleDiagnostics();
              const hydration = hydrationDiagnostics();
              const extra = { ...(phase1TabState || {}), ...(settle ? { settle } : {}), ...(hydration ? { hydration } : {}), ...(clickPoint ? { clickPoint } : {}), ...scrollDiagnostics() };
              return {
                success: false,
                reason: error?.message || String(error),
                // R28 item 2 — the phase-2 evaluate threw, so no menu
                // sighting was observed: null, never fabricated (the
                // menu may have opened, but del did not see it).
                menuOpenMs: null,
                ...(Object.keys(extra).length ? { diagnostics: extra } : {}),
              };
            }
            stats.deletes += 1;
            // R28 item 2 — success carries the latency too: the menu
            // was seen (the delete item was clicked), so menuSeenAt is
            // a real timestamp and menuOpenMs is a real number.
            // R36 item 3 — success carries the scroll diagnostics too:
            // the r35 verification proved the scrollIntoView mechanism
            // only by outcome (deleted after two failures), never by a
            // diagnostic field, because success returned no diagnostics
            // at all. Only real signal mints the key (r18/r21 rule): a
            // delete that never scrolled keeps the bare shape.
            if (phase2?.success) {
              const scroll = scrollDiagnostics();
              return { success: true, menuOpenMs: menuOpenMs(phase2), ...(Object.keys(scroll).length ? { diagnostics: scroll } : {}) };
            }
            return failResult(phase2);
          }
          // Degenerate rect (no point): no click dispatched — same as the
          // submit path, fall through to the legacy single evaluate.
        }
        // Phase-1 evaluate threw or returned nothing usable: fall through
        // to the legacy single evaluate below.
      }
      return runLegacy();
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
// just completed. R46/item 12 — a successful delete (or a
// browser-confirmed gone) does now write one record: a tombstone via
// recordDeletedConversationUrl (createdByRun false), so a later
// `cleanup --url` for the same URL skips without browser contact; the
// bulk set never sees it. It never deletes anything else (no store
// lookup, no list), and the tab the delete runs in is closed afterwards. The turn's
// own tab is NOT closed here or by the engine: completed turns keep their
// work tab (R36 N2 — runCdpTurn's finally only closes the CDP connection,
// it never closes the tab), so even a completed one-off turn whose session
// was just deleted leaves its work tab behind. The only tab-close sites
// are this cleanup's own tab (del.close, above) and the R44 read-side
// orphan close (cdp-read.js), which closes only a tab the read itself
// opened. Callers must invoke this only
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
  activateTabForDelete = false,
  // R47 — opt-in plumbing for the --url path only: when set, a
  // browser-confirmed gone return also carries the browser-flow
  // evidence (the "/" landing and the tabs opened). Off by default,
  // so the ask / fan-out / broker auto-cleanup callers keep the exact
  // bare gone shape.
  includeGoneEvidence = false,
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
    deleteConversation = makeDeleteConversation({
      cdp,
      driver: driverImpl,
      adapters: adaptersImpl,
      activateTabForDelete,
    });
    const outcome = await deleteConversation({ provider, conversationUrl });
    // R46/item 12 — a --url delete that succeeds, or a browser-confirmed
    // gone, leaves a tombstone the next --url run can consult: the R45
    // skip could only fire for bulk-deleted named sessions because this
    // path never called markDeleted and one-off sessions never had a
    // store record at all. recordDeletedConversationUrl derives the id
    // from the URL and mints a createdByRun:false record when needed, so
    // the bulk set never sees it. Best-effort and silent: a store
    // failure must never turn a successful delete into a failure, and a
    // "failed" outcome stamps nothing (deletedAt stays null, retryable).
    if (outcome?.success
      || (outcome?.reason === "target_url_mismatch" && outcome?.actual === "/")) {
      try {
        await defaultConversationStore.recordDeletedConversationUrl(
          effectiveHome, provider, conversationUrl,
          outcome?.success ? "deleted" : "gone",
        );
      } catch {}
    }
    if (outcome?.success) {
      // R28 item 2 — the cleanup record carries the menu-open latency:
      // a number from the two-phase delete, null when the menu never
      // opened or the path never measured it (legacy adapters) — the
      // r27 record had only status / provider / conversationUrl.
      // R36 item 3 — the scroll diagnostics ride along when the delete
      // scrolled (only when real; a no-scroll delete keeps the bare
      // shape).
      return { status: "deleted", provider, conversationUrl, menuOpenMs: outcome?.menuOpenMs ?? null, ...(outcome?.diagnostics ? { diagnostics: outcome.diagnostics } : {}) };
    }
    // R31 defect B (integration) — the session is positively confirmed
    // gone: opening the URL landed on "/" (no session content). Report
    // it as gone, not a delete failure, so the --url entry and the
    // auto-cleanup callers agree with the bulk path. Only an exact "/"
    // counts; any other mismatch stays a real failure below.
    if (outcome?.reason === "target_url_mismatch" && outcome?.actual === "/") {
      // R47 — the --url path asked for gone evidence (includeGoneEvidence):
      // the tab that was opened and the "/" landing that IS the gone
      // signal ride along so the caller can record the browser flow.
      // Only when present, so a caller without the flag — and any
      // outcome without the evidence — keeps the exact bare shape.
      // Never menuOpenMs: no delete menu opens for a gone session, so
      // it would be null and meaningless here. `deletes` is likewise
      // not surfaced: it counts a delete attempt, not a deletion.
      return {
        status: "gone",
        provider,
        conversationUrl,
        reason: "conversation_gone",
        ...(includeGoneEvidence && typeof deleteConversation?.stats?.tabsOpened === "number"
          ? { tabsOpened: deleteConversation.stats.tabsOpened }
          : {}),
        ...(includeGoneEvidence && typeof outcome?.actual === "string"
          ? { actual: outcome.actual }
          : {}),
      };
    }
    // Round 18, item 1: pass the adapter's delete diagnostics through so
    // result.cleanup carries them (menu-not-opened vs item-not-found).
    return { status: "failed", provider, conversationUrl, reason: outcome?.reason || "delete_failed", menuOpenMs: outcome?.menuOpenMs ?? null, ...(outcome?.diagnostics ? { diagnostics: outcome.diagnostics } : {}) };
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
  url,
  dryRun = false,
  keepUnfinished = false,
  keepNamed = false,
  force = false,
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

  // R31 defect A — --url deletes exactly one conversation by URL.
  //
  // One-off sessions never reach the conversation store (runCdpTurn only
  // saves a session when a conversationId exists), so the store-based bulk
  // path cannot see them; a failed auto-cleanup leaves them orphaned with
  // no second chance. --url is the second chance: it deletes through
  // deleteOneOffConversation, the same delete flow the auto-cleanup uses
  // (makeDeleteConversation + adapter delete JS, including the R30
  // sidebar scroll and the target_url_mismatch binding check) — no new
  // delete path is built. The provider is inferred from the URL host when
  // --provider is omitted; a --provider that disagrees with the URL, or
  // any URL that is not a provider conversation URL, is rejected with
  // INVALID_ARGUMENT before any browser opens (fail-closed: nothing but
  // the named conversation can be deleted). --keep-unfinished /
  // --keep-named do not apply here: they filter store-derived bulk sets,
  // and --url names one conversation explicitly. The store is read on
  // this path only for the R45/item 12 known-deleted check below (a named
  // session's retired[] deletedAt stamp); the delete itself never consults
  // the store, so a named (stored) session is untouched by the delete.
  if (url !== undefined) {
    const targetUrl = String(url).trim();
    if (!targetUrl) {
      throw new WfaError("INVALID_ARGUMENT", "Option --url must be a non-empty string.");
    }
    if (conversationId !== undefined || runId !== undefined) {
      throw new WfaError("INVALID_ARGUMENT", "Option --url cannot be combined with --conversation-id or --run-id.");
    }
    const effectiveProvider = provider ?? inferProviderFromConversationUrl(targetUrl);
    const isValidUrl = typeof store.isValidConversationUrl === "function"
      ? store.isValidConversationUrl
      : defaultConversationStore.isValidConversationUrl;
    if (effectiveProvider === undefined || !isValidUrl(effectiveProvider, targetUrl)) {
      throw new WfaError("INVALID_ARGUMENT", `Invalid --url "${targetUrl}". Must be a provider conversation URL, such as https://chatgpt.com/c/<id>.`);
    }
    const urlSession = {
      provider: effectiveProvider,
      conversationId: null,
      conversationUrl: targetUrl,
      wouldDelete: [targetUrl],
      deleted: [],
      failed: [],
      gone: [],
      skipped: [],
    };
    const urlAggregate = {
      status: "done",
      dryRun: Boolean(dryRun),
      sessions: [urlSession],
      deleted: [],
      failed: [],
      gone: [],
      skipped: [],
      wouldDelete: [targetUrl],
      bulk: { tabsOpened: 0, navigations: 0, deletes: 0 },
    };
    // R45/item 12 — consult the local deleted/gone records before any
    // browser contact (and before the dry-run answer, so a dry run never
    // lists an already-deleted URL as would-be-deleted): a named session
    // already stamped deleted/gone in its store record needs no second
    // delete. R46/item 12 — the lookup now also covers one-off sessions:
    // deleteOneOffConversation stamps a tombstone record after a
    // successful delete or a browser-confirmed gone, so a URL with no
    // tombstone still goes to the browser below, but a previously
    // deleted one skips it. The check is read-only and best-effort: an
    // unreadable store, or an injected store without
    // findDeletedConversationUrl (older mocks), falls through to the
    // browser instead of blocking the delete. --force skips the check
    // and deletes again unconditionally.
    if (!force && typeof store.findDeletedConversationUrl === "function") {
      let knownDeleted = null;
      try {
        knownDeleted = await store.findDeletedConversationUrl(effectiveHome, effectiveProvider, targetUrl);
      } catch {
        knownDeleted = null;
      }
      if (knownDeleted) {
        const goneEntry = {
          conversationUrl: targetUrl,
          reason: "conversation_gone",
          source: "conversation_store",
        };
        urlSession.gone = [goneEntry];
        urlSession.wouldDelete = [];
        urlAggregate.gone = [goneEntry];
        urlAggregate.wouldDelete = [];
        return urlAggregate;
      }
    }
    if (dryRun) return urlAggregate;
    // Same chromePath parity as the bulk path: the bulk recover call
    // carries it, so the one-off delete recover call carries it too.
    const urlRecover = chromePath === undefined && recover === undefined
      ? undefined
      : async (args) => (recover || recoverBrowser)({ ...args, ...(chromePath ? { chromePath } : {}) });
    const outcome = await deleteOneOffConversation({
      home: effectiveHome,
      provider: effectiveProvider,
      conversationUrl: targetUrl,
      ...(urlRecover !== undefined ? { recover: urlRecover } : {}),
      ...(connect !== undefined ? { connect } : {}),
      ...(driver !== undefined ? { driver } : {}),
      ...(adapters !== undefined ? { adapters } : {}),
      // R47 — a --force run re-checks the browser even for a tombstoned
      // URL, so ask for the gone evidence it may need below; a non-force
      // run never passes the flag.
      ...(force ? { includeGoneEvidence: true } : {}),
    });
    urlSession.wouldDelete = [];
    if (outcome?.status === "deleted") {
      urlSession.deleted = [targetUrl];
      urlAggregate.deleted = [targetUrl];
      urlAggregate.wouldDelete = [];
      // R36 item 3 — the single-cleanup result carries the latency and
      // the scroll diagnostics on its session object (additive only).
      // The aggregate `deleted` stays bare URL strings (Q1 = B: no
      // breaking change), and the bulk path is untouched.
      if (outcome?.menuOpenMs !== undefined) urlSession.menuOpenMs = outcome.menuOpenMs;
      if (outcome?.diagnostics) urlSession.diagnostics = outcome.diagnostics;
    } else if (outcome?.status === "gone") {
      // R31 defect B (integration) — the session was already gone
      // (opening the URL landed on "/"): a non-failure outcome, same
      // shape as the bulk path's gone entries; the run stays "done"
      // so the CLI exit code is 0.
      const goneEntry = { conversationUrl: targetUrl, reason: "conversation_gone" };
      // R47 — a --force run that finds the session gone in the browser
      // records the browser flow that proved it: the tab opened and
      // the "/" landing. Gated strictly on force, so a first-time
      // (non-force) browser-gone keeps the exact bare shape above, and
      // the store-skip entry is untouched. Never menuOpenMs: no delete
      // menu opens for a gone session.
      if (force) {
        if (typeof outcome?.tabsOpened === "number") goneEntry.tabsOpened = outcome.tabsOpened;
        if (typeof outcome?.actual === "string") goneEntry.actual = outcome.actual;
      }
      urlSession.gone = [goneEntry];
      urlAggregate.gone = [goneEntry];
      urlAggregate.wouldDelete = [];
    } else {
      // A "skipped" outcome can only come from the pre-validated provider
      // / URL checks; treat any non-deleted outcome as a failure so it is
      // reported honestly, never silently dropped.
      const failedEntry = { conversationUrl: targetUrl, reason: outcome?.reason || "delete_failed" };
      if (outcome?.menuOpenMs !== undefined) failedEntry.menuOpenMs = outcome.menuOpenMs;
      if (outcome?.diagnostics) failedEntry.diagnostics = outcome.diagnostics;
      urlSession.failed = [failedEntry];
      urlAggregate.failed = [failedEntry];
      // Same rule as the bulk path (cleanupCreatedConversations): any
      // failed delete makes the run partial; the CLI exit-code mapping
      // in handleCleanup is untouched and reports it as code 1.
      urlAggregate.status = "partial";
      urlAggregate.wouldDelete = [targetUrl];
    }
    return urlAggregate;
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
      gone: [],
      skipped,
    });
  }

  const aggregate = {
    status: "done",
    dryRun: Boolean(dryRun),
    sessions,
    deleted: [],
    failed: [],
    gone: [],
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
      session.gone = result.gone || [];
      session.skipped = result.skipped;
      session.wouldDelete = [];
      aggregate.deleted.push(...result.deleted);
      aggregate.failed.push(...result.failed);
      aggregate.gone.push(...(result.gone || []));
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
