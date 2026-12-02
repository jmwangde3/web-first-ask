import { buildScopeRootsJs } from "./download-scope.js";

// F5 — Claude web adapter (2026-11-26).
//
// Interface mirrors src/browser/adapters/chatgpt.js and gemini.js exactly:
// id / url / editorSelector / stopSelector / sendSelector / challenge
// patterns, buildUploadJs / buildAttachmentVerifyJs, buildDownloadClickJs,
// buildLoginProbeJs, buildAnswerTextJs, buildReadStateJs,
// buildDeleteConversationJs. The engine, driver and `wfa cdp login` path
// consume the adapter only through those exports.
//
// !!! Claude DOM selectors below are BEST-EFFORT and UNVERIFIED —
// !!! except sendSelector, verified live 2026-11-29 (see below) !!!
//
// No live Claude web DOM was available when this file was written, so every
// selector is a placeholder derived from the conventions of the other two
// adapters (role attributes, aria-labels, generic hooks) and from the
// publicly known claude.ai URL shapes (app at claude.ai, conversations at
// /chat/<id>, new chat at /new). R37 item 6 changed that for ONE selector:
// a live DOM capture (claude.ai/new, Chinese UI, 2026-11-29, empty + typed
// `wfa-dom-probe-1129`, no message sent) verified sendSelector's Chinese
// arm (button[aria-label="发送消息"]). Everything else is still unchecked
// against the real page. Before trusting a Claude turn, run the F5 live
// checks (login probe, composer, send, stop, message extraction, delete)
// and replace each remaining placeholder with the observed selector. Do
// not present any other selector in this file as verified.

export const id = "claude";
// New-chat landing page. Conversations live at https://claude.ai/chat/<id>.
export const url = "https://claude.ai/new";
// Observed live 2026-11-29 (claude.ai/new, Chinese UI): the composer is
// a DIV with class "tiptap ProseMirror ProseMirror-focused", role=textbox,
// aria-label="输入您发送给 Claude 的提示词". The selector below is
// language-neutral (not English-only), so it needs no bilingual arm;
// it is kept as the generic hook. Do not add a guessed data-testid.
export const editorSelector = 'div[contenteditable="true"]';
// UNVERIFIED: aria-label convention copied from the Gemini/ChatGPT
// adapters; the real stop control's label is unconfirmed.
export const stopSelector = [
  'button[aria-label="Stop response"]',
  'button[aria-label="Stop generating"]',
  'button[aria-label="Stop"]',
  'button[aria-label*="Stop"]',
].join(", ");
// R37 item 6 — sendSelector VERIFIED LIVE 2026-11-29 (claude.ai/new,
// Chinese UI, logged in, empty + typed `wfa-dom-probe-1129`): the send
// button is BUTTON aria-label="发送消息", type=button, disabled=true
// when the composer is empty, disabled=false after typing, rect
// (1156,541,28,28), icon content (no "Send" text). There is NO
// type=submit button on the page at all — that arm (kept for other UIs)
// matched nothing live, which is why R36 reported send_button_missing.
// English arms are kept for EN UI (F12 bilingual pattern); they are
// still UNVERIFIED — no EN-UI DOM was captured.
export const sendSelector = 'button[aria-label="发送消息"], button[aria-label="Send message"], button[aria-label="Send"], button[type="submit"]';
export const challengeTitlePattern = /请稍候|just a moment|verifying|security check|cloudflare|人机验证|sign in|log in|登录/i;
export const turnChallengeTitlePattern = /please wait|just a moment|checking your browser|verify you are human|security check|unusual traffic|cloudflare|请稍候|正在确认您是真人|人机验证/i;

// UNVERIFIED: message containers. data-message-author-role is the
// ChatGPT-side convention and may not exist on Claude at all; the
// data-testid arm is a guess. Live check must confirm which hook (if any)
// marks assistant/user turns, and replace these before relying on reads.
export const assistantMessageSelector = '[data-message-author-role="assistant"], [data-testid*="assistant-message"]';
export const userMessageSelector = '[data-message-author-role="user"], [data-testid*="user-message"]';

// F5: upload contract. Observed live 2026-11-29: exactly one
// input[type=file], id="chat-input-file-upload-onpage", aria-label="上传文件",
// hidden (0x0 rect), disabled=false. The generic hook below matches it;
// the id is recorded here, not pinned, in case it is session-scoped.
// buildUploadJs needs no menu prep (same shape as ChatGPT, whose input
// is directly usable).
export const fileInputSelector = 'input[type="file"]';
export function buildUploadJs() {
  return null;
}

// UNVERIFIED: attachment chip selector. Mirrors the ChatGPT verify shape
// (filename must appear in a chip's text; send button must be usable) but
// the chip hook itself is a placeholder — the D3 lesson applies here too:
// a selector that matches the attach button itself would fake success.
export const attachmentChipSelector = '[class*="file-chip"], [data-testid*="attachment-chip"], [class*="attachment-chip"]';
// R45/item 6 — (n) dedup-suffix normalization (verification report
// item 6): a duplicate-name attachment renders with "(n)" before the
// extension ("ten(2).txt" for "ten.txt"), so plain includes can never
// match. Same dedupOf / nameMatches shape as chatgpt.js:155 and
// gemini.js:368 (kept in sync): strip every "(n)" from the chip text
// and try again. The raw text is always tried first, so a file
// genuinely named "report (1).pdf" still matches exactly, and a bare
// rendering never matches a genuine "(1)" base.
const claudeAttachmentNameMatchJs = `
  const dedupOf = (t) => String(t).replace(/\\(\\d+\\)/g, "");
  const nameMatches = (t, b) => {
    if (t.includes(b)) return true;
    const deduped = dedupOf(t);
    return deduped !== t && deduped.includes(b);
  };
`;

export function buildAttachmentVerifyJs(fileNames) {
  const bases = fileNames.map((fp) => String(fp).split(/[\\/]/).pop());
  return `(() => {
  const bases = ${JSON.stringify(bases)};
  const chips = [...document.querySelectorAll(${JSON.stringify(attachmentChipSelector)})];
  const texts = chips.map((el) => String((el && (el.innerText || el.textContent)) || "").trim());
${claudeAttachmentNameMatchJs}
  const matched = bases.map((b) => texts.some((t) => nameMatches(t, b)));
  // R27 item 1 — unified visibility predicate, same as chatgpt.js /
  // gemini.js: non-zero rect AND computed style not display:none /
  // visibility:hidden|collapse / opacity:0. inViewport is diagnostic
  // only. (Selectors in this file are still UNVERIFIED — see the header.)
  const describeChipVisibility = (el) => {
    let rect = null;
    try {
      const r = (typeof el.getBoundingClientRect === "function") ? el.getBoundingClientRect() : null;
      if (r) rect = { x: Math.round(r.x != null ? r.x : (r.left || 0)), y: Math.round(r.y != null ? r.y : (r.top || 0)), width: Math.round(r.width || 0), height: Math.round(r.height || 0) };
    } catch (e) {}
    let display = null;
    let visibility = null;
    let opacity = null;
    try {
      const cs = (typeof window !== "undefined" && typeof window.getComputedStyle === "function") ? window.getComputedStyle(el) : null;
      if (cs) { display = (cs.display != null ? String(cs.display) : null); visibility = (cs.visibility != null ? String(cs.visibility) : null); opacity = (cs.opacity != null ? String(cs.opacity) : null); }
    } catch (e) {}
    const rectOk = Boolean(rect && rect.width > 0 && rect.height > 0);
    const styleOk = (display === null || display !== "none") && (visibility === null || (visibility !== "hidden" && visibility !== "collapse")) && (opacity === null || (opacity !== "0" && opacity !== "0.0"));
    let inViewport = null;
    try {
      if (rect && typeof window !== "undefined" && Number.isFinite(window.innerWidth) && Number.isFinite(window.innerHeight)) {
        inViewport = rect.x < window.innerWidth && (rect.x + rect.width) > 0 && rect.y < window.innerHeight && (rect.y + rect.height) > 0;
      }
    } catch (e) {}
    return { rect, display, visibility, opacity, inViewport, visible: rectOk && styleOk };
  };
  const chipVisibility = chips.map((el) => describeChipVisibility(el));
  const chipVisibleCount = chipVisibility.filter((v) => v.visible).length;
  const visibleMatched = bases.map((b) => texts.some((t, i) => chipVisibility[i] && chipVisibility[i].visible && nameMatches(t, b)));
  const input = document.querySelector(${JSON.stringify(fileInputSelector)});
  const sendBtns = [...document.querySelectorAll(${JSON.stringify(sendSelector)})];
  const isVisible = (el) => {
    if (!el) return false;
    const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
    return !r || (r.width > 0 && r.height > 0);
  };
  const sendReady = sendBtns.some((b) => isVisible(b) && !b.disabled && b.getAttribute("aria-disabled") !== "true");
  return {
    present: chips.length > 0 && visibleMatched.every(Boolean) && sendReady,
    matched,
    visibleMatched,
    chipCount: chips.length,
    chipVisibleCount,
    chipTexts: texts.slice(0, 8),
    chipVisibility: chipVisibility.slice(0, 8),
    sendReady,
    inputFiles: input && input.files ? [...input.files].map((f) => f.name) : [],
  };
})()`;
}

// R27 item 3 — remove this attach's leftover chips only (see chatgpt.js
// for the contract). Best effort; the driver never lets a cleanup
// failure change the outcome.
export function buildRemoveAttachmentChipsJs(fileNames) {
  const bases = fileNames.map((fp) => String(fp).split(/[\\/]/).pop());
  return `(() => {
  // __wfaRemoveAttachmentChips__
  const bases = ${JSON.stringify(bases)};
  const textOf = (el) => String((el && (el.innerText || el.textContent)) || "").trim();
  const labelOf = (el) => {
    const attr = (name) => (typeof el.getAttribute === "function" ? el.getAttribute(name) : null);
    return [el.innerText, el.textContent, attr("aria-label"), attr("title")].filter(Boolean).join(" ");
  };
  const isRemoveControl = (el) => /移除|Remove|remove|close|Close|关闭|删除|Delete/i.test(labelOf(el));
  let removed = 0;
  const removedFileNames = [];
  for (const chip of [...document.querySelectorAll(${JSON.stringify(attachmentChipSelector)})]) {
    const text = textOf(chip);
    const hit = bases.find((b) => text.includes(b));
    if (!hit) continue;
    let clicked = false;
    try {
      const controls = (typeof chip.querySelectorAll === "function") ? [...chip.querySelectorAll("button, [role=\\"button\\"]")] : [];
      const btn = controls.find(isRemoveControl) || null;
      if (btn && typeof btn.click === "function") { btn.click(); clicked = true; }
    } catch (e) {}
    if (!clicked) {
      try { if (typeof chip.remove === "function") chip.remove(); } catch (e) {}
    }
    removed += 1;
    if (removedFileNames.indexOf(hit) === -1) removedFileNames.push(hit);
  }
  let remainingMatched = 0;
  try {
    const still = [...document.querySelectorAll(${JSON.stringify(attachmentChipSelector)})];
    for (const el of still) {
      const t = textOf(el);
      if (bases.some((b) => t.includes(b))) remainingMatched += 1;
    }
  } catch (e) {}
  return { removed, removedFileNames, remainingMatched };
})()`;
}

// D3 提交后确认（2026-11-26）：与 gemini.js / chatgpt.js 同形——提交后
// composer chip 已消失，文件名必须在最新一条 user turn 里复核。注意本文件
// 全部选择器均为 UNVERIFIED（见文件头），userMessageSelector 也不例外：
// 提交后确认在 Claude 真机核实前不可采信。
export function buildAttachmentPostSubmitVerifyJs(fileNames, baselineUserTurns = 0) {
  const bases = fileNames.map((fp) => String(fp).split(/[\\/]/).pop());
  const baseline = Math.max(0, Number.isInteger(baselineUserTurns) ? baselineUserTurns : 0);
  return `(() => {
  const bases = ${JSON.stringify(bases)};
  const baseline = ${JSON.stringify(baseline)};
  // R39/item 1 — baseline-aware selection (same rule as ChatGPT/Gemini):
  // only turns beyond the pre-submit count are candidates, so a
  // continued session never judges (or false-positives on) a stale turn
  // while the new one is still rendering.
${claudeAttachmentNameMatchJs}
  const turns = [...document.querySelectorAll(${JSON.stringify(userMessageSelector)})];
  const candidates = turns.slice(baseline);
  const latest = candidates[candidates.length - 1] || null;
  const turnIndex = latest ? turns.indexOf(latest) : null;
  const newTurns = Math.max(0, turns.length - baseline);
  const textOf = (el) => {
    if (!el) return "";
    const parts = [el.innerText, el.textContent];
    if (el.querySelectorAll) {
      for (const d of el.querySelectorAll("[aria-label], [title]")) {
        parts.push(typeof d.getAttribute === "function" ? d.getAttribute("aria-label") : null);
        parts.push(typeof d.getAttribute === "function" ? d.getAttribute("title") : null);
      }
    }
    return parts.filter(Boolean).join(" ");
  };
  // R41/item 1 — aggregate across ALL candidate turns, not just the
  // latest (same rule as ChatGPT/Gemini): R40 live proved the cards can
  // live in an earlier new turn while the latest turn holds only the
  // prompt; a latest-only check then misdiagnoses
  // resource_cards_not_rendered. resourceCards / matching are the UNION
  // over candidates. A union match can combine cards from two turns of
  // one ask — that is the live shape (one ask, two turns) — never from
  // a stale turn: candidates start past the baseline. Per-turn evidence
  // (turnCardCounts, matchedTurnIndex) lets the next round tell which
  // turn carried the cards; the preview/length below still describe
  // the latest turn only. R45/item 6 — (n) dedup tolerance (same
  // rule as the chip verify): a duplicate-name file renders as
  // name(n).ext in the turn, so plain includes misses it; nameMatches
  // tries the raw text first, then the (n)-stripped text. The
  // post-submit verify does not share the chip matcher (it matches
  // turn text, not chips), so the same dedupOf fragment is inlined
  // here separately (see the R39/item 1 head above).
  const perTurn = candidates.map((el) => {
    const text = textOf(el);
    const cards = [];
    if (el.querySelectorAll) {
      for (const d of el.querySelectorAll('[class*="resource-card"]')) {
        const get = (name) => (typeof d.getAttribute === "function" ? d.getAttribute(name) : null);
        const name = String(get("aria-label") || get("title") || d.innerText || d.textContent || "").trim();
        if (name && cards.indexOf(name) === -1) cards.push(name);
        if (cards.length >= 20) break;
      }
    }
    return { text, cards };
  });
  const resourceCards = [];
  for (const p of perTurn) {
    for (const name of p.cards) {
      if (resourceCards.indexOf(name) === -1) resourceCards.push(name);
      if (resourceCards.length >= 20) break;
    }
    if (resourceCards.length >= 20) break;
  }
  const turnCardCounts = perTurn.map((p) => p.cards.length);
  const allText = perTurn.map((p) => p.text).filter(Boolean).join(" ");
  // R40/item 1b — preview/length from innerText only (same rule as
  // ChatGPT/Gemini): textOf joins innerText + textContent, so the R39
  // live preview showed the prompt twice and turnTextLength was
  // doubled. Matching still uses the joined text; candidateTurnTexts
  // lists every candidate turn's opening text (max 5, 120 chars each).
  const previewText = latest ? String(latest.innerText || latest.textContent || "") : "";
  const candidateTurnTexts = candidates.slice(0, 5).map((el) => String(el.innerText || el.textContent || "").slice(0, 120));
  // R39/item 1 — failure evidence (same rule as ChatGPT/Gemini):
  // resource-card names + full turn text length + preview, so the
  // driver can tell "still rendering" from "settled without the names".
  const turnTextLength = previewText.length;
  const matched = bases.map((b) => nameMatches(allText, b));
  // R41/item 1 — first candidate turn that matches every file on its
  // own (null when only the union across turns matches, or nothing
  // does).
  let matchedTurnIndex = null;
  for (let i = 0; i < perTurn.length; i += 1) {
    if (bases.every((b) => nameMatches(perTurn[i].text, b))) { matchedTurnIndex = turns.indexOf(candidates[i]); break; }
  }
  return { userTurns: turns.length, newTurns, turnIndex, matched, fileNames: bases, turnTextPreview: previewText.slice(0, 300), turnTextLength, resourceCards, candidateTurnTexts, turnCardCounts, matchedTurnIndex };
})()`;
}

// F4 shape, same as the other adapters: best-effort click hook, scoped to
// the current turn since round 77 (round 79: the shared outer turn
// container — the lowest common ancestor of the last user message and the
// last visible download control; round 81: the guard uses containment
// collapse — each user message is two nested markers, see
// download-scope.js; document-wide fallback with scoped:false
// when no user marker exists). No match returns clicked:false and the
// caller must not fabricate a download. Live evidence exists only for
// ChatGPT; Claude shares the container rule unverified.
export const downloadTriggerSelector = 'button[aria-label*="Download"], button[aria-label*="下载"], a[download], [data-testid*="download"]';
export function buildDownloadClickJs(fileName) {
  const wanted = typeof fileName === "string" && fileName.trim()
    ? String(fileName).split(/[\\/]/).pop()
    : "";
  return `(() => {
  const wanted = ${JSON.stringify(wanted)};
  const labelOf = (el) => {
    const attr = (name) => (typeof el.getAttribute === "function" ? el.getAttribute(name) : null);
    return [el.innerText, el.textContent, attr("aria-label"), attr("title"), attr("download")].filter(Boolean).join(" ");
  };
  const isVisible = (el) => {
    if (!el) return false;
    const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
    return !r || (r.width > 0 && r.height > 0);
  };
  // Round 79 (F4): scope to the CURRENT turn — the shared outer turn
  // container, i.e. the lowest common ancestor of the last user message
  // and the last visible download control (round 77's "marker + following
  // siblings" was wrong on the live DOM: the marker's nextElementSibling
  // is null and the cards are a different branch under the same turn
  // container). Historical cards are never clicked, so clickedCount (and
  // how many files the caller waits for) no longer varies with the number
  // of cards on the page. No markers: document-wide fallback (scoped:false).
  // Round 81 (F4): the round-79 guard was wrong too — each user message
  // is TWO NESTED markers (outer wrapper + inner content), so "another
  // marker inside the LCA" is the message itself. The guard now uses
  // containment collapse (see download-scope.js): only a marker NOT
  // contained in the last marker's outermost marker ancestor counts as
  // another turn. Historical cards are still never clicked.
  // The marker is the adapter's userMessageSelector (UNVERIFIED — see
  // above); when it matches nothing the fallback keeps the old behaviour.
  const scope = ${buildScopeRootsJs(userMessageSelector, downloadTriggerSelector)};
  const triggerSel = ${JSON.stringify(downloadTriggerSelector)};
  const collect = (root) => {
    const found = [];
    if (root !== document && typeof root.matches === "function" && root.matches(triggerSel)) found.push(root);
    if (typeof root.querySelectorAll === "function") found.push(...root.querySelectorAll(triggerSel));
    return found;
  };
  const controls = scope.roots.flatMap(collect).filter(isVisible);
  // excludedCount: visible controls outside the current turn (0 when the
  // fallback ran) — the live probe's evidence that history was skipped.
  const excludedCount = scope.scoped
    ? [...document.querySelectorAll(triggerSel)].filter(isVisible).length - controls.length
    : 0;
  const named = wanted ? controls.filter((el) => labelOf(el).includes(wanted)) : [];
  // R45/item 3 (F4): click EVERY match WITHIN THE CURRENT TURN, not
  // only the first — one answer can produce several files, and the
  // caller waits for one landed file per clicked control. Named: every
  // control whose label matches the wanted name; unnamed: every visible
  // control in the turn.
  const targets = wanted ? named : controls;
  if (!targets.length) {
    return { clicked: false, reason: "download_control_not_found", matchedCount: controls.length, scoped: scope.scoped, excludedCount, fileName: wanted || null };
  }
  targets.forEach((el) => el.click());
  return { clicked: true, clickedCount: targets.length, matchedCount: controls.length, scoped: scope.scoped, excludedCount, fileName: wanted || null, label: labelOf(targets[0]).slice(0, 120), labels: targets.map((el) => labelOf(el).slice(0, 120)) };
})()`;
}

// UNVERIFIED login probe. Claude exposes no known session endpoint to
// fetch (do not invent one), so login is inferred from the page: a
// composer editor present with no sign-in link counts as signed in.
// The logged-out page shows a login link and no composer. Both halves
// must be confirmed live — a marketing page with an editor-like node
// would false-positive, and an SSO interstitial would false-negative.
export function buildLoginProbeJs() {
  return `(() => {
  const host = location.hostname;
  const onProduct = host === "claude.ai" || host === "www.claude.ai";
  if (!onProduct) {
    return { loggedIn: false, user: null, title: document.title || "", origin: location.origin, offOrigin: true };
  }
  const title = document.title || "";
  const signedInSelectors = [
    'div[contenteditable="true"]'
  ];
  const signedOutSelectors = [
    'a[href*="/login"]',
    'a[href*="login"]',
    'button[aria-label*="Log in"]',
    'button[aria-label*="Sign in"]'
  ];
  const matchedSignedIn = signedInSelectors.filter(s => Boolean(document.querySelector(s)));
  const matchedSignedOut = signedOutSelectors.filter(s => Boolean(document.querySelector(s)));
  const signedIn = matchedSignedIn.length > 0;
  const signedOut = matchedSignedOut.length > 0;
  const loggedIn = signedIn && !signedOut;
  return {
    loggedIn,
    user: null,
    title,
    origin: location.origin,
    signedIn,
    signedOut,
    matchedSignedIn,
    matchedSignedOut
  };
})()`;
}

// R46 Fail 1 — exclude ALL non-text UI chrome from the answer text
// (round-45 live verification of `ee1759e`: `cdp read --url` returned
// `R45_CLAUDE` + PUA icon glyphs + `现在`). The R45 selector
// "h3.sr-only, message-actions time" never matched live:
// `message-actions time` selects a <time> inside a <message-actions>
// ELEMENT, but the live DOM carries [data-testid="message-actions"],
// an attribute, not an element name — so the <time> removal matched
// nothing, and the whole actions container (glyph buttons + time)
// stayed in the answer container's innerText. The R45 fixture made
// the same mistake (a <MESSAGE-ACTIONS> element), which is why its
// tests passed while the live read was contaminated.
//
// The exclusion now removes, from a clone — the live DOM is never
// mutated — the whole [data-testid*="message-actions"] container,
// h3.sr-only, and any remaining time / button elements (stray
// timestamps and action buttons outside the actions container).
// Buttons/time inside an assistant turn are UI chrome, not message
// content; code fences are unaffected (pre/code hold text, not
// buttons), and withCodeFences still rebuilds fences from the cleaned
// clone. Falls back to the uncleaned root when cloneNode is
// unavailable, so the read never fails because of the cleaning.
// Container selectors (assistantMessageSelector etc.) are still
// UNVERIFIED guesses — out of scope for this round.
const claudeAnswerCleanJs = `
  const cleanAnswerRoot = (root) => {
    if (!root) return root;
    try {
      if (typeof root.cloneNode !== "function") return root;
      const copy = root.cloneNode(true);
      if (copy && typeof copy.querySelectorAll === "function") {
        for (const el of [...copy.querySelectorAll('h3.sr-only, [data-testid*="message-actions"], time, button')]) {
          try { if (typeof el.remove === "function") el.remove(); } catch (e) {}
        }
      }
      return copy;
    } catch (e) { return root; }
  };
`;

export function buildAnswerTextJs() {
  return `(() => {
${claudeAnswerCleanJs}
  const containers = [...document.querySelectorAll(${JSON.stringify(assistantMessageSelector)})];
  const last = containers[containers.length - 1];
  if (!last) return "";
  const clean = cleanAnswerRoot(last);
  return String((clean.innerText || clean.textContent) || "").trim();
})()`;
}

export function buildReadStateJs() {
  return `(() => {
  const userTurns = document.querySelectorAll(${JSON.stringify(userMessageSelector)}).length;
  const assistantEls = [...document.querySelectorAll(${JSON.stringify(assistantMessageSelector)})];
  const answerTurns = assistantEls.length;

  // Code fences are not in DOM innerText; rebuild them from pre/code
  // blocks the same way the ChatGPT/Gemini adapters do, so FILE: blocks
  // stay parseable. (Selector set copied from those adapters.)
  const FENCE = String.fromCharCode(96, 96, 96);
  const LF = String.fromCharCode(10);
  const CODE_SEL = "pre, code-block, code[class*=block]";
  const LABEL_RE = /^(代码|CODE|Code|code|[A-Za-z0-9+#._-]{1,20})$/;
${claudeAnswerCleanJs}
  const withCodeFences = (root) => {
    // R46 Fail 1 — strip all UI chrome (actions container, h3.sr-only,
    // time, button) from a clone before reading (see
    // claudeAnswerCleanJs above).
    root = cleanAnswerRoot(root);
    let text = String((root && (root.innerText || root.textContent)) || "").trim();
    const blocks = root && typeof root.querySelectorAll === "function"
      ? [...root.querySelectorAll(CODE_SEL)].filter((el) => !el.parentElement || !el.parentElement.closest(CODE_SEL))
      : [];
    let searchFrom = 0;
    for (const el of blocks) {
      const code = String((el.innerText || el.textContent) || "").trim();
      if (!code) continue;
      const idx = text.indexOf(code, searchFrom);
      if (idx === -1) continue;
      let head = text.slice(0, idx);
      const headBody = head.endsWith(LF) ? head.slice(0, head.length - 1) : head;
      const nl = headBody.lastIndexOf(LF);
      if (LABEL_RE.test(headBody.slice(nl + 1).trim())) head = headBody.slice(0, nl + 1);
      text = head + FENCE + LF + code + LF + FENCE + text.slice(idx + code.length);
      searchFrom = head.length + code.length + 8;
    }
    return text;
  };
  let answerText = "";
  const last = assistantEls[assistantEls.length - 1];
  if (last) answerText = withCodeFences(last);

  // Completion signal (UNVERIFIED): a copy/regenerate control inside the
  // last assistant turn. Absence returns null — "no signal observed" —
  // which the driver treats as no gate, so completion still rests on the
  // stop button disappearing plus the settle window. Do NOT treat a
  // missing copy button as proof of incompleteness: per the Issue #289
  // lesson (see backlog F5 reference), copy-button selectors are fragile.
  let answerActionsVisible = null;
  if (last && typeof last.querySelector === "function") {
    const action = last.querySelector('button[aria-label*="Copy"], button[aria-label*="复制"], button[aria-label*="Regenerate"], button[aria-label*="重新生成"]');
    if (action) {
      if (typeof action.getBoundingClientRect === "function") {
        const r = action.getBoundingClientRect();
        answerActionsVisible = r.width > 0 && r.height > 0;
      } else {
        answerActionsVisible = true;
      }
    }
  }

  const editor = document.querySelector(${JSON.stringify(editorSelector)});
  const editorEmpty = editor ? ((editor.innerText || editor.textContent || "").trim() === "") : null;

  const stopEl = document.querySelector(${JSON.stringify(stopSelector)});
  let stopVisible = false;
  if (stopEl) {
    if (typeof stopEl.getBoundingClientRect === "function") {
      const r = stopEl.getBoundingClientRect();
      stopVisible = r.width > 0 && r.height > 0 && !stopEl.disabled;
    } else {
      stopVisible = !stopEl.disabled;
    }
  }

  const title = document.title || "";
  const hasChallenge = Boolean(
    document.querySelector('input[type="password"]') ||
    ${turnChallengeTitlePattern.toString()}.test(title)
  );

  const signedIn = Boolean(editor);
  const signedOut = Boolean(document.querySelector(
    'a[href*="/login"], a[href*="login"], button[aria-label*="Log in"], button[aria-label*="Sign in"]'
  ));
  const loggedOut = userTurns === 0 && !signedIn && signedOut;

  const alertEls = document.querySelectorAll('[role="alert"], [data-testid*="error"], div[class*="text-red-"]');
  let pageError = null;
  for (const el of alertEls) {
    let visible = false;
    if (typeof el.getBoundingClientRect === "function") {
      const r = el.getBoundingClientRect();
      visible = r.width > 0 && r.height > 0;
    } else {
      visible = true;
    }
    if (!visible) continue;
    const txt = (el.innerText || el.textContent || "").trim();
    if (txt.length > 0) {
      const isRateLimit = /limit|too many requests|rate limit|try again later|429|达到限制|请求过于频繁|请稍后重试|次数过多/i.test(txt);
      const isInvalidated = /conversation not found|chat not found|context length|maximum context|对话不存在|上下文过长|会话已失效/i.test(txt);
      pageError = {
        reason: isInvalidated ? "conversation_invalidated" : (isRateLimit ? "provider_rate_limited" : "provider_error"),
        message: txt.slice(0, 300),
      };
      break;
    }
  }

  return JSON.stringify({
    userTurns,
    answerTurns,
    answerText,
    answerActionsVisible,
    stopVisible,
    editorEmpty,
    title,
    hasChallenge,
    loggedOut,
    signedIn,
    signedOut,
    pageError,
  });
})()`;
}

// Delete flow, mirroring the ChatGPT/Gemini shape: target-URL binding,
// sidebar entry -> actions menu -> Delete item -> confirm dialog ->
// route/sidebar verification. A wrong hook fails closed with a distinct
// reason and deletes nothing. R38/item 4 — verified live 2026-11-29
// (claude-delete-dom-probe, session 16d42aeb, sidebar title "Reply with
// exact text"): menu button aria-label "<title> 的更多选项" (1st
// ancestor of the link, visible before hover); menu container DIV class
// group/menu-popup; delete item DIV role=menuitem, text "删除\nD";
// confirm dialog class cds-dialog-regions, text "删除 1 个会话？这 1 个
// 会话将被永久删除。此操作无法撤销。", buttons "取消" / "删除" (no
// aria-labels). The menu's role is still UNVERIFIED (the capture states
// the class, not the role) — the container selector therefore matches
// the live class as well as [role="menu"] / [data-state="open"].
// R40/item 2 — the delete is now two-phase, the same proven pattern as
// ChatGPT (r20): phase 1 (buildDeleteMenuButtonJs) only locates the
// menu button, reports its rect and stamps menus visible before the
// click; the del dispatches a trusted CDP click at the rect centre.
// R41/item 2 — phase 2 is split in two because the Delete item's
// synthetic click closes the Radix menu without opening the dialog
// (R40 live, both sessions): phase 2a (buildDeleteMenuItemJs) polls for
// the just-opened menu (pre-click-stamped menus excluded) and reports
// the item's rect without clicking; the del dispatches a trusted CDP
// click at the item rect centre; phase 2b (buildDeleteConfirmJs) waits
// for the dialog, confirms and verifies. The old single phase 2
// (buildDeleteMenuPollJs, synthetic item click) is kept as the del's
// fallback when the item rect is degenerate. R39 live proved the
// synthetic menuBtn.click() cannot open the Radix menu (the delete item
// was reached, but the confirm dialog never appeared within 5 s —
// confirm_button_not_found with menuOpenMs=null); the trusted click is
// the only interaction R19 verified against a Radix menu. The legacy
// single-evaluate (buildDeleteConversationJs) is kept as the del's
// fallback and is built from the same fragments: it now verifies the
// menu actually opened (delete_menu_not_opened) instead of falling
// through to a document-wide [role="menuitem"] search that could click
// another session's Delete item, and it distinguishes
// confirm_dialog_not_opened (no dialog appeared) from
// confirm_button_not_found (a dialog appeared but no button matched),
// with deleteState diagnostics (menu/dialog/button snapshot) carried
// on every failure.

// R40/item 2 — shared delete fragments. Phase 1, phase 2 and the legacy
// single-evaluate build from these, so the three paths cannot drift
// apart again.
const claudeDeleteMenuContainersSelector = '[role="menu"], [data-state="open"], [class*="menu-popup"]';

// R42/item 1 — the live confirm dialog (2026-11-29
// claude-delete-dom-probe) is a DIV class cds-dialog-regions; its role
// was never captured in the probe, so a role-only query can miss a
// dialog that did open (the R40/R41 live shape: menu closes, no dialog
// found, session still there). The class is an additional selector —
// findConfirmDialog still gates on the confirm text, so a wrong match
// needs the live dialog wording too.
const claudeDeleteDialogSelector = 'div[role="dialog"][aria-modal="true"], [role="dialog"], div[class*="cds-dialog-regions"]';

const claudeDeleteHelpersJs = `
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const isVisible = (el) => {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const waitFor = async (fn, timeoutMs, intervalMs) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try { const v = fn(); if (v) return v; } catch (e) {}
      await sleep(intervalMs || 150);
    }
    return null;
  };
  const label = (el) => String((el && (el.innerText || el.textContent)) || "").trim();
  const firstLine = (el) => label(el).split(String.fromCharCode(10))[0].trim();
  const describeBtn = (btn) => ({
    tag: btn ? btn.tagName : null,
    ariaLabel: btn && typeof btn.getAttribute === "function" ? btn.getAttribute("aria-label") : null,
    text: firstLine(btn),
  });
`;

const claudeDeleteLinkAndButtonJs = `
  const findSidebarLink = () => {
    const links = [...document.querySelectorAll('a[href^="/chat/"]')];
    return links.find((a) => a.getAttribute("href") === beforePath && isVisible(a)) || null;
  };
  const findLink = () => {
    const active = [...document.querySelectorAll('a[aria-current="page"][href^="/chat/"]')].filter(isVisible);
    if (active.length === 1) return active[0];
    return findSidebarLink();
  };
  const findMenuButton = (link) => {
    let node = link.parentElement;
    for (let depth = 0; depth < 6 && node; depth += 1) {
      if (node.tagName === "NAV" || node.tagName === "BODY") break;
      // R38/item 4 — live 2026-11-29 (claude-delete-dom-probe): the
      // menu button's aria-label is "<session title> 的更多选项"
      // (three-dot icon, 1st ancestor of the link, visible before
      // hover). "更多选项" contains none of "actions" / "操作" /
      // "More", so the old selector matched nothing live. The EN
      // variants are kept for an English UI.
      const btns = [...node.querySelectorAll('button[aria-label*="actions"], button[aria-label*="操作"], button[aria-label*="More"], button[aria-label*="更多选项"]')].filter(isVisible);
      if (btns.length === 1) return btns[0];
      if (btns.length > 1) return null;
      node = node.parentElement;
    }
    return null;
  };
`;

// R40/item 2 — menu/dialog/button snapshot for failure evidence: what
// was open, what it held, what the dialog said. Only real values are
// reported (a missing menu is menuOpen:false, not a fabricated state).
const claudeDeleteStateJs = `
  const deleteState = () => {
    const menus = [...document.querySelectorAll('${claudeDeleteMenuContainersSelector}')].filter(isVisible);
    const items = [];
    for (const m of menus) {
      for (const it of m.querySelectorAll('[role="menuitem"]')) {
        if (isVisible(it)) items.push(firstLine(it));
      }
    }
    const dialogs = [...document.querySelectorAll('${claudeDeleteDialogSelector}')].filter(isVisible);
    const dialogButtons = [];
    for (const d of dialogs) {
      for (const b of d.querySelectorAll("button")) {
        if (isVisible(b)) dialogButtons.push(label(b));
      }
    }
    return {
      menuOpen: menus.length > 0,
      menuCount: menus.length,
      menuItemCount: items.length,
      menuItemTexts: items.slice(0, 8),
      dialogCount: dialogs.length,
      dialogTexts: dialogs.map((d) => String(d.innerText || "").slice(0, 120)),
      dialogButtonLabels: dialogButtons.slice(0, 8),
    };
  };
`;

const claudeDeleteConfirmDialogJs = `
  const findConfirmDialog = () => {
    const dialogs = [...document.querySelectorAll('${claudeDeleteDialogSelector}')].filter(isVisible);
    // R38/item 4 — live 2026-11-29 (claude-delete-dom-probe): the
    // confirm dialog says "删除 1 个会话？这 1 个会话将被永久删除。
    // 此操作无法撤销。" with "取消" / "删除" buttons (no aria-labels).
    // None of "Delete chat" / "删除聊天" / "Delete conversation"
    // appears, so the old finder failed with
    // confirm_button_not_found. Accept the live wording too; the
    // confirm-button text "删除" already matches the button list.
    return dialogs.find((d) => {
      const text = String(d.innerText || "");
      return text.indexOf("Delete chat") !== -1 || text.indexOf("删除聊天") !== -1 || text.indexOf("Delete conversation") !== -1 || text.indexOf("删除 1 个会话") !== -1 || text.indexOf("永久删除") !== -1;
    }) || null;
  };
`;

// R40/item 2 — stamp menus visible BEFORE the click, so the menu poll
// can tell a stale (pre-click) menu from the one the click opens. Used
// by phase 1 and by the legacy single-evaluate (whose synthetic click
// gets the same protection: a foreign menu left open from another
// session is stamped and never picked up).
const claudeDeleteStampJs = `
  for (const m of [...document.querySelectorAll('${claudeDeleteMenuContainersSelector}')].filter(isVisible)) {
    m.__wfaPreClickMenuToken = preClickMenuToken;
  }
`;

// R40/item 2 — menu poll + confirm + verify, shared by phase 2 and the
// legacy single-evaluate. Needs in scope: preClickMenuToken (a run
// token in both paths now — the legacy path stamps before its synthetic
// click too), beforePath, beforeTitle, deleteState, findConfirmDialog,
// findSidebarLink. menuButtonExpr is the JS expression for the
// menu-button description in the menu-open diagnostics
// (describeBtn(menuBtn) in legacy, the phase-1 JSON in phase 2). Items
// are searched ONLY inside a visible menu container that is not stamped
// with the run token — never document-wide, so a Delete item from
// another session's menu can never be picked up.
function claudeDeleteMenuPollAndConfirmJs(menuButtonExpr) {
  return `
    let menuSeen = false;
    let menuSeenAt = null;
    let seenMenuItems = [];
    const deleteItem = await waitFor(() => {
      const menus = [...document.querySelectorAll('${claudeDeleteMenuContainersSelector}')].filter(isVisible)
        .filter((m) => m.__wfaPreClickMenuToken !== preClickMenuToken);
      if (menus.length > 0) {
        menuSeen = true;
        if (menuSeenAt === null) menuSeenAt = Date.now();
        seenMenuItems = menus.map((m) =>
          [...m.querySelectorAll('[role="menuitem"]')].filter(isVisible).map((it) => firstLine(it))
        );
      }
      for (let i = menus.length - 1; i >= 0; i -= 1) {
        const items = [...menus[i].querySelectorAll('[role="menuitem"]')].filter(isVisible);
        const hit = items.find((el) => {
          const t = firstLine(el);
          return t === "删除" || t === "Delete" || t === "删除聊天" || t === "Delete chat";
        });
        if (hit) return hit;
      }
      return null;
    }, 5000, 250);
    if (!deleteItem) {
      if (!menuSeen) {
        return { success: false, reason: "delete_menu_not_opened", menuSeenAt, diagnostics: { deleteState: deleteState(), menuButton: ${menuButtonExpr}, waitedMs: 5000 } };
      }
      return { success: false, reason: "delete_menu_item_not_found", menuSeenAt, diagnostics: { deleteState: deleteState(), menuButton: ${menuButtonExpr}, seenMenuItems } };
    }
    deleteItem.click();
    const dialog = await waitFor(findConfirmDialog, 5000);
    if (!dialog) {
      return { success: false, reason: "confirm_dialog_not_opened", menuSeenAt, diagnostics: { deleteState: deleteState() } };
    }
    const confirmBtn = await waitFor(() => {
      const dlg = findConfirmDialog();
      if (!dlg) return null;
      const btns = [...dlg.querySelectorAll("button")].filter(isVisible);
      return btns.find((b) => {
        const t = label(b);
        return t === "删除聊天" || t === "Delete chat" || t === "删除" || t === "Delete";
      }) || null;
    }, 5000);
    if (!confirmBtn) {
      return { success: false, reason: "confirm_button_not_found", menuSeenAt, diagnostics: { deleteState: deleteState() } };
    }
    confirmBtn.click();
    const verified = await waitFor(() => {
      if (location.pathname !== beforePath) return "route_changed";
      if (!findSidebarLink()) return "sidebar_entry_removed";
      if (document.title !== beforeTitle) return "title_changed";
      const body = String(document.body.innerText || "");
      if (body.indexOf("not found") !== -1 || body.indexOf("找不到") !== -1 || body.indexOf("不存在") !== -1) return "state_changed";
      return null;
    }, 8000);
    if (!verified) {
      return { success: false, reason: "delete_unverified", menuSeenAt, diagnostics: { deleteState: deleteState() } };
    }
    return { success: true, verified, menuSeenAt };
  `;
}

// R40/item 2 — phase 1 of the two-phase delete (same contract as the
// ChatGPT adapter, r20): locate the menu button, report its rect and
// info, stamp menus visible before the click, and NEVER click. The del
// dispatches the trusted CDP click at the rect centre between the two
// phases; phase 2 then polls for the just-opened menu.
export function buildDeleteMenuButtonJs(targetUrl) {
  return `(async () => {
${claudeDeleteHelpersJs}
${claudeDeleteLinkAndButtonJs}
  const preClickMenuToken = String(Date.now()) + "-" + Math.floor(Math.random() * 1000000);
  try {
    const expectedPath = new URL(${JSON.stringify(targetUrl)}).pathname;
    if (location.pathname.indexOf(expectedPath) !== 0) {
      return { success: false, reason: "target_url_mismatch", expected: expectedPath, actual: location.pathname };
    }
    const beforePath = location.pathname;
    const link = await waitFor(findLink, 10000);
    if (!link) return { success: false, reason: "current_session_link_not_found" };
    const menuBtn = await waitFor(() => findMenuButton(link), 4000);
    if (!menuBtn) return { success: false, reason: "session_menu_button_not_found" };
    const rect = typeof menuBtn.getBoundingClientRect === "function" ? menuBtn.getBoundingClientRect() : null;
    const x = rect ? (rect.x != null ? rect.x : rect.left || 0) : 0;
    const y = rect ? (rect.y != null ? rect.y : rect.top || 0) : 0;
    // Stamp menus visible BEFORE the click, so phase 2 can tell a
    // stale (pre-click) menu from the one the trusted click opens.
${claudeDeleteStampJs}
    let buttonHovered = null;
    try {
      buttonHovered = (typeof menuBtn.matches === "function") ? menuBtn.matches(":hover") : null;
    } catch (e) {
      buttonHovered = null;
    }
    return {
      success: true,
      rect: { x, y, width: rect ? rect.width || 0 : 0, height: rect ? rect.height || 0 : 0 },
      menuButton: describeBtn(menuBtn),
      preClickMenuToken,
      visibilityState: document.visibilityState,
      hasFocus: typeof document.hasFocus === "function" ? document.hasFocus() : null,
      readyState: document.readyState,
      hovered: buttonHovered,
    };
  } catch (err) {
    return { success: false, reason: "eval_error:" + (err && err.message ? err.message : String(err)) };
  }
})()`;
}

// R40/item 2 — phase 2 of the two-phase delete (same contract as the
// ChatGPT adapter, r20): poll for the menu the trusted click opened
// (excluding pre-click-stamped menus), click the Delete item, confirm
// and verify. The del passes phase 1's preClickMenuToken and menuButton.
export function buildDeleteMenuPollJs(targetUrl, preClickMenuToken, menuButton = null) {
  return `(async () => {
${claudeDeleteHelpersJs}
${claudeDeleteLinkAndButtonJs}
${claudeDeleteStateJs}
${claudeDeleteConfirmDialogJs}
  const preClickMenuToken = ${JSON.stringify(preClickMenuToken || null)};
  try {
    const expectedPath = new URL(${JSON.stringify(targetUrl)}).pathname;
    if (location.pathname.indexOf(expectedPath) !== 0) {
      return { success: false, reason: "target_url_mismatch", expected: expectedPath, actual: location.pathname, menuSeenAt: null };
    }
    const beforePath = location.pathname;
    const beforeTitle = document.title;
    if (!preClickMenuToken) {
      return { success: false, reason: "delete_token_missing", menuSeenAt: null, diagnostics: { deleteState: deleteState() } };
    }
${claudeDeleteMenuPollAndConfirmJs(JSON.stringify(menuButton ?? null))}
  } catch (err) {
    return { success: false, reason: "eval_error:" + (err && err.message ? err.message : String(err)), menuSeenAt: null };
  }
})()`;
}

// R41/item 2 — phase 2a: locate the Delete item in the just-opened
// menu and report its rect — and NEVER click. The del dispatches a
// trusted CDP click at the rect centre between this and phase 2b.
// A synthetic deleteItem.click() closes the Radix menu without opening
// the dialog (R40 live, both sessions: confirm_dialog_not_opened with
// menuOpenMs 449/223, menu closed afterwards, deleteState all zeros) —
// the same class as the R19 ChatGPT lesson, where the synthetic click
// could not open the Radix menu trigger either. The menu button's
// trusted click already works (menuOpenMs is recorded); only the item
// click was still synthetic.
export function buildDeleteMenuItemJs(targetUrl, preClickMenuToken, menuButton = null) {
  return `(async () => {
${claudeDeleteHelpersJs}
${claudeDeleteStateJs}
  const preClickMenuToken = ${JSON.stringify(preClickMenuToken || null)};
  try {
    const expectedPath = new URL(${JSON.stringify(targetUrl)}).pathname;
    if (location.pathname.indexOf(expectedPath) !== 0) {
      return { success: false, reason: "target_url_mismatch", expected: expectedPath, actual: location.pathname, menuSeenAt: null };
    }
    if (!preClickMenuToken) {
      return { success: false, reason: "delete_token_missing", menuSeenAt: null, diagnostics: { deleteState: deleteState() } };
    }
    const isDeleteText = (el) => {
      const t = firstLine(el);
      return t === "删除" || t === "Delete" || t === "删除聊天" || t === "Delete chat";
    };
    const itemRect = (el) => {
      const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
      return { x: r ? (r.x != null ? r.x : r.left || 0) : 0, y: r ? (r.y != null ? r.y : r.top || 0) : 0, width: r ? r.width || 0 : 0, height: r ? r.height || 0 : 0 };
    };
    const describeItem = (el) => ({ text: firstLine(el), rect: itemRect(el) });
    let menuSeen = false;
    let menuSeenAt = null;
    let seenMenuItems = [];
    // R42/item 1 — collect Delete hits across ALL unstamped visible
    // menus (dedupe by element: one item can sit under two matching
    // containers, e.g. an outer [data-state="open"] wrapper around the
    // menu-popup). Exactly one hit is the item; more than one distinct
    // hit is ambiguous — fail closed instead of taking the first/last.
    const found = await waitFor(() => {
      const menus = [...document.querySelectorAll('${claudeDeleteMenuContainersSelector}')].filter(isVisible)
        .filter((m) => m.__wfaPreClickMenuToken !== preClickMenuToken);
      if (menus.length > 0) {
        menuSeen = true;
        if (menuSeenAt === null) menuSeenAt = Date.now();
        seenMenuItems = menus.map((m) =>
          [...m.querySelectorAll('[role="menuitem"]')].filter(isVisible).map((it) => firstLine(it))
        );
      }
      const seen = new Set();
      const hits = [];
      for (const m of menus) {
        for (const it of [...m.querySelectorAll('[role="menuitem"]')].filter(isVisible)) {
          if (isDeleteText(it) && !seen.has(it)) { seen.add(it); hits.push(it); }
        }
      }
      if (hits.length === 0) return null;
      return { hits };
    }, 5000, 250);
    if (!found) {
      if (!menuSeen) {
        return { success: false, reason: "delete_menu_not_opened", menuSeenAt, diagnostics: { deleteState: deleteState(), menuButton: ${JSON.stringify(menuButton ?? null)}, waitedMs: 5000 } };
      }
      return { success: false, reason: "delete_menu_item_not_found", menuSeenAt, diagnostics: { deleteState: deleteState(), menuButton: ${JSON.stringify(menuButton ?? null)}, seenMenuItems } };
    }
    if (found.hits.length > 1) {
      return { success: false, reason: "delete_item_ambiguous", menuSeenAt, diagnostics: { deleteState: deleteState(), menuButton: ${JSON.stringify(menuButton ?? null)}, seenMenuItems, matchedItems: found.hits.map(describeItem) } };
    }
    const deleteItem = found.hits[0];
    const rect = itemRect(deleteItem);
    let itemHovered = null;
    try {
      itemHovered = (typeof deleteItem.matches === "function") ? deleteItem.matches(":hover") : null;
    } catch (e) {
      itemHovered = null;
    }
    return {
      success: true,
      rect,
      menuItem: describeBtn(deleteItem),
      menuSeenAt,
      hovered: itemHovered,
      matchedItems: [describeItem(deleteItem)],
    };
  } catch (err) {
    return { success: false, reason: "eval_error:" + (err && err.message ? err.message : String(err)), menuSeenAt: null };
  }
})()`;
}

// R42/item 1 — pre-click re-location + click-point verification for
// the Delete item (same contract as ChatGPT's buildDeleteClickPointJs,
// but for the menu item instead of the menu button): the phase-2a rect
// is hundreds of ms old by the time the del clicks (hover move + 500 ms
// dwell + hover-check evaluate), and R41 live proved a click can land
// without opening the dialog — so right before the click, re-find the
// item, and check with elementFromPoint that the topmost element at the
// click point is the item or one of its descendants. A definite "not
// the item" fails closed with delete_item_click_point_blocked instead
// of clicking blindly; more than one distinct Delete item fails closed
// with delete_item_ambiguous (same rule as phase 2a). When the page has
// no elementFromPoint (older mocks), the check is unverifiable, not a
// failure — the del proceeds on the hover evidence (isItem null).
export function buildDeleteMenuItemClickPointJs(targetUrl, preClickMenuToken, point) {
  return `(async () => {
${claudeDeleteHelpersJs}
${claudeDeleteStateJs}
  const preClickMenuToken = ${JSON.stringify(preClickMenuToken || null)};
  const clickedPoint = ${JSON.stringify(point && typeof point.x === "number" && typeof point.y === "number" ? { x: point.x, y: point.y } : null)};
  try {
    const expectedPath = new URL(${JSON.stringify(targetUrl)}).pathname;
    if (location.pathname.indexOf(expectedPath) !== 0) {
      return { success: false, reason: "target_url_mismatch", expected: expectedPath, actual: location.pathname, menuSeenAt: null };
    }
    if (!preClickMenuToken) {
      return { success: false, reason: "delete_token_missing", menuSeenAt: null, diagnostics: { deleteState: deleteState() } };
    }
    if (!clickedPoint) {
      return { success: false, reason: "delete_item_click_point_blocked", menuSeenAt: null, diagnostics: { deleteState: deleteState(), clickedPoint: null } };
    }
    const isDeleteText = (el) => {
      const t = firstLine(el);
      return t === "删除" || t === "Delete" || t === "删除聊天" || t === "Delete chat";
    };
    const itemRect = (el) => {
      const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
      return { x: r ? (r.x != null ? r.x : r.left || 0) : 0, y: r ? (r.y != null ? r.y : r.top || 0) : 0, width: r ? r.width || 0 : 0, height: r ? r.height || 0 : 0 };
    };
    const describeItem = (el) => ({ text: firstLine(el), rect: itemRect(el) });
    const describeEl = (el) => (!el ? null : {
      tag: el.tagName || null,
      class: (typeof el.getAttribute === "function" ? el.getAttribute("class") : null),
      ariaLabel: (typeof el.getAttribute === "function" ? el.getAttribute("aria-label") : null),
      text: String(el.innerText || el.textContent || "").trim().slice(0, 80),
    });
    let menuSeen = false;
    let menuSeenAt = null;
    let seenMenuItems = [];
    const found = await waitFor(() => {
      const menus = [...document.querySelectorAll('${claudeDeleteMenuContainersSelector}')].filter(isVisible)
        .filter((m) => m.__wfaPreClickMenuToken !== preClickMenuToken);
      if (menus.length > 0) {
        menuSeen = true;
        if (menuSeenAt === null) menuSeenAt = Date.now();
        seenMenuItems = menus.map((m) =>
          [...m.querySelectorAll('[role="menuitem"]')].filter(isVisible).map((it) => firstLine(it))
        );
      }
      const seen = new Set();
      const hits = [];
      for (const m of menus) {
        for (const it of [...m.querySelectorAll('[role="menuitem"]')].filter(isVisible)) {
          if (isDeleteText(it) && !seen.has(it)) { seen.add(it); hits.push(it); }
        }
      }
      if (hits.length === 0) return null;
      return { hits };
    }, 2000, 100);
    if (!found) {
      if (!menuSeen) {
        return { success: false, reason: "delete_menu_not_opened", menuSeenAt, diagnostics: { deleteState: deleteState(), clickedPoint } };
      }
      return { success: false, reason: "delete_menu_item_not_found", menuSeenAt, diagnostics: { deleteState: deleteState(), seenMenuItems, clickedPoint } };
    }
    if (found.hits.length > 1) {
      return { success: false, reason: "delete_item_ambiguous", menuSeenAt, diagnostics: { deleteState: deleteState(), seenMenuItems, matchedItems: found.hits.map(describeItem), clickedPoint } };
    }
    const item = found.hits[0];
    const rect = itemRect(item);
    const hasElementFromPoint = typeof document.elementFromPoint === "function";
    const top = hasElementFromPoint ? document.elementFromPoint(clickedPoint.x, clickedPoint.y) : null;
    if (!hasElementFromPoint) {
      return { success: true, rect, topmost: null, isItem: null, elementFromPointUnavailable: true, menuSeenAt, matchedItemCount: 1 };
    }
    let isItem = false;
    let n = top;
    while (n) {
      if (n === item) { isItem = true; break; }
      n = n.parentElement;
    }
    if (!isItem) {
      return { success: false, reason: "delete_item_click_point_blocked", menuSeenAt, diagnostics: { deleteState: deleteState(), topmost: describeEl(top), itemRect: rect, clickedPoint, matchedItems: [describeItem(item)] } };
    }
    return { success: true, rect, topmost: describeEl(top), isItem: true, menuSeenAt, matchedItemCount: 1 };
  } catch (err) {
    return { success: false, reason: "eval_error:" + (err && err.message ? err.message : String(err)), menuSeenAt: null };
  }
})()`;
}

// R42/item 1 — immediate post-click snapshot, run by the del right
// after the trusted item click (before the 5 s dialog wait in phase
// 2b): the wait only reports the state at the END of the wait, so a
// dialog that flashes, or a menu that closes instantly, is invisible
// to the next round. The snapshot is menu/dialog state at click time,
// a broader dialog scan (role=dialog OR the live cds-dialog-regions
// class, so a dialog the finder misses still shows up), and the
// topmost element at the click point. Best-effort: the del ignores a
// throwing snapshot and continues to phase 2b.
export function buildDeletePostClickSnapshotJs(targetUrl, point) {
  return `(async () => {
${claudeDeleteHelpersJs}
${claudeDeleteStateJs}
${claudeDeleteConfirmDialogJs}
  try {
    const clickedPoint = ${JSON.stringify(point && typeof point.x === "number" && typeof point.y === "number" ? { x: point.x, y: point.y } : null)};
    const top = (typeof document.elementFromPoint === "function" && clickedPoint)
      ? document.elementFromPoint(clickedPoint.x, clickedPoint.y) : null;
    const describeEl = (el) => (!el ? null : {
      tag: el.tagName || null,
      class: (typeof el.getAttribute === "function" ? el.getAttribute("class") : null),
      ariaLabel: (typeof el.getAttribute === "function" ? el.getAttribute("aria-label") : null),
      text: String(el.innerText || el.textContent || "").trim().slice(0, 80),
    });
    const dialogCandidates = [...document.querySelectorAll('${claudeDeleteDialogSelector}')].filter(isVisible).map((d) => {
      const text = String(d.innerText || "");
      return {
        text: text.slice(0, 120),
        matchesConfirmText: text.indexOf("删除 1 个会话") !== -1 || text.indexOf("永久删除") !== -1 || text.indexOf("Delete chat") !== -1 || text.indexOf("删除聊天") !== -1 || text.indexOf("Delete conversation") !== -1,
      };
    });
    const state = deleteState();
    return {
      success: true,
      snapshot: {
        ...state,
        dialogCandidates,
        topmostAtClickPoint: describeEl(top),
        clickedPoint,
        confirmDialogFound: findConfirmDialog() !== null,
        atMs: Date.now(),
      },
    };
  } catch (err) {
    return { success: false, reason: "eval_error:" + (err && err.message ? err.message : String(err)) };
  }
})()`;
}

// R41/item 2 — phase 2b: after the del's trusted click on the Delete
// item, wait for the confirm dialog, click confirm, verify. The
// confirm button keeps its synthetic click: the dialog's buttons
// respond to it on both adapters live (ChatGPT delete passes that way),
// and the R40 failure was the dialog never appearing, not the button.
export function buildDeleteConfirmJs(targetUrl, menuButton = null) {
  return `(async () => {
${claudeDeleteHelpersJs}
${claudeDeleteLinkAndButtonJs}
${claudeDeleteStateJs}
${claudeDeleteConfirmDialogJs}
  try {
    const expectedPath = new URL(${JSON.stringify(targetUrl)}).pathname;
    if (location.pathname.indexOf(expectedPath) !== 0) {
      return { success: false, reason: "target_url_mismatch", expected: expectedPath, actual: location.pathname };
    }
    const beforePath = location.pathname;
    const beforeTitle = document.title;
    const dialog = await waitFor(findConfirmDialog, 5000);
    if (!dialog) {
      return { success: false, reason: "confirm_dialog_not_opened", diagnostics: { deleteState: deleteState() } };
    }
    const confirmBtn = await waitFor(() => {
      const dlg = findConfirmDialog();
      if (!dlg) return null;
      const btns = [...dlg.querySelectorAll("button")].filter(isVisible);
      return btns.find((b) => {
        const t = label(b);
        return t === "删除聊天" || t === "Delete chat" || t === "删除" || t === "Delete";
      }) || null;
    }, 5000);
    if (!confirmBtn) {
      return { success: false, reason: "confirm_button_not_found", diagnostics: { deleteState: deleteState() } };
    }
    confirmBtn.click();
    const verified = await waitFor(() => {
      if (location.pathname !== beforePath) return "route_changed";
      if (!findSidebarLink()) return "sidebar_entry_removed";
      if (document.title !== beforeTitle) return "title_changed";
      const body = String(document.body.innerText || "");
      if (body.indexOf("not found") !== -1 || body.indexOf("找不到") !== -1 || body.indexOf("不存在") !== -1) return "state_changed";
      return null;
    }, 8000);
    if (!verified) {
      return { success: false, reason: "delete_unverified", diagnostics: { deleteState: deleteState() } };
    }
    return { success: true, verified };
  } catch (err) {
    return { success: false, reason: "eval_error:" + (err && err.message ? err.message : String(err)) };
  }
})()`;
}

// R41/item 2 — post-hover, pre-click hover-state read for the Delete
// item (same contract as ChatGPT's buildDeleteHoverCheckJs, but for the
// menu item instead of the menu button): the del calls it after moving
// the mouse to the item rect centre and dwelling, so a failure can tell
// "the mouse never hovered the item" from "hover did not apply". The
// R40 live failures both carried hovered=false (menu button, phase 1);
// the item hover is the new signal for the item click.
export function buildDeleteMenuItemHoverCheckJs(targetUrl, preClickMenuToken) {
  return `(async () => {
${claudeDeleteHelpersJs}
  const preClickMenuToken = ${JSON.stringify(preClickMenuToken || null)};
  try {
    const expectedPath = new URL(${JSON.stringify(targetUrl)}).pathname;
    if (location.pathname.indexOf(expectedPath) !== 0) {
      return { success: false, reason: "target_url_mismatch" };
    }
    if (!preClickMenuToken) return { success: false, reason: "delete_token_missing" };
    const menus = [...document.querySelectorAll('${claudeDeleteMenuContainersSelector}')].filter(isVisible)
      .filter((m) => m.__wfaPreClickMenuToken !== preClickMenuToken);
    let hovered = null;
    for (let i = menus.length - 1; i >= 0; i -= 1) {
      const items = [...menus[i].querySelectorAll('[role="menuitem"]')].filter(isVisible);
      const hit = items.find((el) => {
        const t = firstLine(el);
        return t === "删除" || t === "Delete" || t === "删除聊天" || t === "Delete chat";
      });
      if (hit) {
        try { hovered = (typeof hit.matches === "function") ? hit.matches(":hover") : null; } catch (e) { hovered = null; }
        break;
      }
    }
    return { success: true, hovered, readyState: document.readyState };
  } catch (err) {
    return { success: false, reason: "eval_error:" + (err && err.message ? err.message : String(err)) };
  }
})()`;
}

export function buildDeleteConversationJs(targetUrl) {
  return `(async () => {
${claudeDeleteHelpersJs}
${claudeDeleteLinkAndButtonJs}
${claudeDeleteStateJs}
${claudeDeleteConfirmDialogJs}
  const preClickMenuToken = String(Date.now()) + "-" + Math.floor(Math.random() * 1000000);
  try {
    const expectedPath = new URL(${JSON.stringify(targetUrl)}).pathname;
    if (location.pathname.indexOf(expectedPath) !== 0) {
      return { success: false, reason: "target_url_mismatch", expected: expectedPath, actual: location.pathname };
    }
    const beforePath = location.pathname;
    const beforeTitle = document.title;
    const link = await waitFor(findLink, 10000);
    if (!link) return { success: false, reason: "current_session_link_not_found" };
    const menuBtn = await waitFor(() => findMenuButton(link), 4000);
    if (!menuBtn) return { success: false, reason: "session_menu_button_not_found" };
    // R40/item 2 — stamp first (same protection as phase 1), then the
    // synthetic click: the shared menu poll fails closed with
    // delete_menu_not_opened instead of falling through to a
    // document-wide item search that could click another session's
    // Delete item.
${claudeDeleteStampJs}
    menuBtn.click();
${claudeDeleteMenuPollAndConfirmJs("describeBtn(menuBtn)")}
  } catch (err) {
    return { success: false, reason: "eval_error:" + (err && err.message ? err.message : String(err)) };
  }
})()`;
}
