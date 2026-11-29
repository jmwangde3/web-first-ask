import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";

// ---------------------------------------------------------------------------
// R38/item 3 — multi-file attach confirmation, dedup-suffix rendering.
//
// R37 live (six-file turn 6b0bd8f5, target 2eb21a6): the send failed
// again with SUBMITTED_WITH_UNVERIFIED_ATTACHMENT — matched all false,
// matchedVia all null, linkCount=2, no auto-resend (correct). The live
// turn DOM (captured 2026-11-29) is decisive: the exact filenames occur
// ZERO times in innerText and outerHTML. Every file renders with a
// dedup suffix "(1)" before the extension — "cdp-cli(1).js" for
// "cdp-cli.js" (each 1x in innerText, 3x in outerHTML) — so exact
// matching can never match. Per file: a BUTTON with aria-label = the
// deduped name (class peer/resource-card) and a SPAN with title = the
// same name (class truncate / text-size-chat / font-medium); the
// resource-card outer class is group/resource-card / rounded-2xl /
// bg-surface-elevated. NO download/href/alt attributes carry filenames,
// and the turn has ZERO <a> tags (linkCount=2 counts links elsewhere
// on the page — a count is not confirmation evidence).
//
// Fix: dedup-suffix-tolerant matching in the shared nameMatches
// (chatgpt.js + gemini.js attachmentNameMatchJs, kept in sync): strip
// an "(n)" suffix before the extension and try again. The raw text is
// always tried first, so a file genuinely named "report (1).pdf" still
// matches exactly, and a rendering without the suffix does not match
// a "(1)" base. The 10 s poll / fail-closed outcome / no-auto-resend
// are unchanged. No test here touches a live browser.
// ---------------------------------------------------------------------------

function makeLinkElement(attrs = {}) {
  return {
    innerText: "",
    textContent: "",
    getAttribute: (name) => (attrs[name] ?? null),
    getBoundingClientRect: () => ({ width: 120, height: 32 }),
    querySelectorAll: () => [],
    querySelector: () => null,
    click() {},
  };
}

function makeUserTurn({ text = "", links = [], labelled = [] } = {}) {
  const el = {
    innerText: text,
    textContent: text,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 600, height: 200 }),
    querySelectorAll: (selector) => {
      const sel = String(selector);
      if (sel.includes("[download]")) return links;
      if (sel.includes("[aria-label]")) return labelled;
      return [];
    },
    querySelector: () => null,
    click() {},
  };
  return el;
}

function makeChatgptDocument({ userTurns = [] } = {}) {
  return {
    querySelectorAll: (selector) => {
      if (String(selector).includes("group/user-message")) return userTurns;
      return [];
    },
    querySelector: () => null,
  };
}

function makeGeminiDocument({ userTurns = [] } = {}) {
  return {
    querySelectorAll: (selector) => {
      if (String(selector).includes("user-query")) return userTurns;
      return [];
    },
    querySelector: () => null,
  };
}

function runPageJs(js, documentStub, windowStub = undefined) {
  if (windowStub === undefined) {
    return new Function("document", `"use strict"; return (${js});`)(documentStub);
  }
  return new Function("document", "window", `"use strict"; return (${js});`)(documentStub, windowStub);
}

const SIX = ["cdp-cleanup.js", "cdp-cli.js", "cdp-engine.js", "cdp-read.js", "cdp-repo-fallback.js", "cdp-stage.js"];
const SIX_DEDUPED = SIX.map((n) => n.replace(/(\.[^.]+)$/, "(1)$1"));

// NOTE (red-check finding, honest): the live (1)-suffix rendering
// below ALSO matches under the OLD matcher via its stem branch
// ("cdp-cli" is a contiguous substring of "cdp-cli(1).js" and the
// "js" tag is present) — the stash red check proved it: this test
// passes on old code. So the dedup strip is not, by itself, the
// explanation for the live matched=false; the live text at verify
// time must have lacked the names (most likely the resource cards had
// not yet rendered into the turn when the 10 s verify poll ran — the
// capture was done later). The strip is still the directed fix and is
// real: it repairs the case where "(n)" splits the stem (next test),
// which the old matcher cannot match. The live-shape test below pins
// the observed rendering as confirming; the next test is the one that
// goes red on old code.
test("R38/item 3: ChatGPT 6 files rendered with (1) dedup suffixes -> all matched via text (live 6b0bd8f5 shape)", () => {
  const files = SIX.map((n) => `/tmp/${n}`);
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs(files);
  // Live shape: each deduped name 1x in innerText; per file a BUTTON
  // aria-label + a SPAN title with the deduped name; the turn has zero
  // <a> tags — the 2 link-ish descendants are SVG <use> hrefs, which
  // carry no filename (linkCount=2, still not confirmation).
  const links = [makeLinkElement({ href: "#icon-1" }), makeLinkElement({ href: "#icon-2" })];
  const labelled = SIX_DEDUPED.flatMap((n) => [
    { getAttribute: (name) => (name === "aria-label" ? n : null) },
    { getAttribute: (name) => (name === "title" ? n : null) },
  ]);
  const res = runPageJs(js, makeChatgptDocument({
    userTurns: [makeUserTurn({ text: "Please review these files. " + SIX_DEDUPED.join(" "), links, labelled })],
  }));
  assert.equal(res.userTurns, 1);
  assert.deepEqual(res.matched, [true, true, true, true, true, true]);
  assert.deepEqual(res.matchedVia, ["text", "text", "text", "text", "text", "text"]);
  assert.equal(res.linkCount, 2);
  assert.deepEqual(res.fileNames, SIX);
});

test("R38/item 3: a (1) that splits the stem is repaired by the strip — this is the discriminating test (fails on old code)", () => {
  // "ab(1)cd.js": the old matcher fails — no exact includes, stem
  // "abcd" is not contiguous in the text, no "..." token for the
  // ellipsis branch. Stripping "(1)" gives "abcd.js", which matches.
  const files = ["/tmp/abcd.js"];
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs(files);
  const res = runPageJs(js, makeChatgptDocument({
    userTurns: [makeUserTurn({ text: "File: ab(1)cd.js" })],
  }));
  assert.deepEqual(res.matched, [true]);
  assert.deepEqual(res.matchedVia, ["text"]);
});

test("R38/item 3: dedup suffixes (2) and (10) also match", () => {
  const files = ["/tmp/a.js", "/tmp/b.js"];
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs(files);
  const res = runPageJs(js, makeChatgptDocument({
    userTurns: [makeUserTurn({ text: "Files: a(2).js b(10).js" })],
  }));
  assert.deepEqual(res.matched, [true, true]);
  assert.deepEqual(res.matchedVia, ["text", "text"]);
});

test("R38/item 3: a file genuinely named (1) still matches exactly, and a bare rendering does not match it", () => {
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs(["/tmp/report (1).pdf"]);
  const exact = runPageJs(js, makeChatgptDocument({
    userTurns: [makeUserTurn({ text: "See report (1).pdf attached." })],
  }));
  assert.deepEqual(exact.matched, [true]);
  assert.deepEqual(exact.matchedVia, ["text"]);
  // The raw text is tried first and the dedup strip only removes "(n)"
  // from the TEXT — a rendering without the suffix must not match a
  // base that genuinely carries it.
  const bare = runPageJs(js, makeChatgptDocument({
    userTurns: [makeUserTurn({ text: "See report.pdf attached." })],
  }));
  assert.deepEqual(bare.matched, [false]);
  assert.deepEqual(bare.matchedVia, [null]);
});

test("R38/item 3: an absent file stays unmatched (no invented matches)", () => {
  const files = ["/tmp/cdp-cli.js", "/tmp/gone.doc"];
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs(files);
  const res = runPageJs(js, makeChatgptDocument({
    userTurns: [makeUserTurn({ text: "Files: cdp-cli(1).js" })],
  }));
  assert.deepEqual(res.matched, [true, false]);
  assert.deepEqual(res.matchedVia, ["text", null]);
});

test("R38/item 3: Gemini gets the same dedup tolerance", () => {
  const files = ["/tmp/a.txt", "/tmp/b.md"];
  const js = geminiAdapter.buildAttachmentPostSubmitVerifyJs(files);
  const res = runPageJs(js, makeGeminiDocument({
    userTurns: [makeUserTurn({ text: "Files: a(1).txt b(1).md" })],
  }));
  assert.equal(res.userTurns, 1);
  assert.deepEqual(res.matched, [true, true]);
  assert.deepEqual(res.matchedVia, ["text", "text"]);
});

test("R38/item 3: the pre-submit chip verify shares the dedup tolerance (same template)", () => {
  const files = SIX.slice(0, 2).map((n) => `/tmp/${n}`);
  const js = chatgptAdapter.buildAttachmentVerifyJs(files);
  const chips = SIX_DEDUPED.slice(0, 2).map((n) => ({
    innerText: n,
    textContent: n,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 120, height: 32 }),
    querySelectorAll: () => [],
    querySelector: () => null,
  }));
  const sendBtn = {
    disabled: false,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 28, height: 28 }),
  };
  const doc = {
    querySelectorAll: (selector) => {
      const sel = String(selector);
      if (sel.includes("composer-attachment")) return chips;
      if (sel.includes("button")) return [sendBtn];
      return [];
    },
    querySelector: () => null,
  };
  const win = {
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
  };
  const res = runPageJs(js, doc, win);
  assert.deepEqual(res.matched, [true, true]);
  assert.deepEqual(res.visibleMatched, [true, true]);
  assert.equal(res.present, true);
  assert.equal(res.sendReady, true);
});
