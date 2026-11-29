import test from "node:test";
import assert from "node:assert/strict";
import * as claudeAdapter from "../src/browser/adapters/claude.js";

// ---------------------------------------------------------------------------
// R45/item 6 — Claude attachment verify applies the (n) dedup-suffix
// normalization (dedupOf, stripping (\d+) from chip text) that
// chatgpt.js:155 and gemini.js:368 already use, in
// buildAttachmentVerifyJs — and in the post-submit verify, which does
// not share the chip matcher (it matches turn text, not chips) but
// breaks on the same rendering: a duplicate-name file renders as
// name(n).ext in the turn, so plain includes misses it there too.
//
// Verification report item 6: the old code used plain t.includes(b)
// only; chip text "ten(2).txt" cannot include base "ten.txt". No live
// Claude multi-file / duplicate-name sample exists — code-proven,
// live-untriggered — so these tests pin the matcher behaviour only.
// No test here touches a live browser.
// ---------------------------------------------------------------------------

function makeChip(text) {
  return {
    innerText: text,
    textContent: text,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 120, height: 32 }),
    querySelectorAll: () => [],
    querySelector: () => null,
  };
}

function makeSendButton() {
  return {
    disabled: false,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 28, height: 28 }),
  };
}

function makeVerifyDocument({ chips = [], sendReady = true } = {}) {
  return {
    querySelectorAll: (selector) => {
      const sel = String(selector);
      if (sel.includes("file-chip") || sel.includes("attachment-chip")) return chips;
      if (sel.includes("button")) return sendReady ? [makeSendButton()] : [];
      return [];
    },
    querySelector: () => null,
  };
}

function makeUserTurn({ text = "" } = {}) {
  return {
    innerText: text,
    textContent: text,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 600, height: 200 }),
    querySelectorAll: () => [],
    querySelector: () => null,
  };
}

function makePostSubmitDocument({ userTurns = [] } = {}) {
  return {
    querySelectorAll: (selector) => {
      const sel = String(selector);
      if (sel.includes("user-message") || sel.includes('data-message-author-role="user"')) return userTurns;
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

const visibleWindow = {
  getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
};

test("R45/item 6: chip rendered as ten(2).txt matches base ten.txt (fails on old code)", () => {
  const js = claudeAdapter.buildAttachmentVerifyJs(["/tmp/ten.txt"]);
  const res = runPageJs(js, makeVerifyDocument({ chips: [makeChip("ten(2).txt")] }), visibleWindow);
  assert.deepEqual(res.matched, [true]);
  assert.deepEqual(res.visibleMatched, [true]);
  assert.equal(res.present, true);
  assert.equal(res.chipCount, 1);
});

test("R45/item 6: (2) and (10) suffixes match, and a bare chip still matches", () => {
  const js = claudeAdapter.buildAttachmentVerifyJs(["/tmp/a.js", "/tmp/b.js", "/tmp/c.js"]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeChip("a(2).js"), makeChip("b(10).js"), makeChip("c.js")],
  }), visibleWindow);
  assert.deepEqual(res.matched, [true, true, true]);
  assert.deepEqual(res.visibleMatched, [true, true, true]);
  assert.equal(res.present, true);
});

test("R45/item 6: a (1) that splits the stem is repaired by the strip", () => {
  // "ab(1)cd.js": no exact includes, stem "abcd" is not contiguous in
  // the text. Stripping "(1)" gives "abcd.js", which matches.
  const js = claudeAdapter.buildAttachmentVerifyJs(["/tmp/abcd.js"]);
  const res = runPageJs(js, makeVerifyDocument({ chips: [makeChip("ab(1)cd.js")] }), visibleWindow);
  assert.deepEqual(res.matched, [true]);
});

test("R45/item 6: a file genuinely named (1) still matches exactly, and a bare rendering does not match it", () => {
  const js = claudeAdapter.buildAttachmentVerifyJs(["/tmp/report (1).pdf"]);
  const exact = runPageJs(js, makeVerifyDocument({ chips: [makeChip("report (1).pdf")] }), visibleWindow);
  assert.deepEqual(exact.matched, [true]);
  const bare = runPageJs(js, makeVerifyDocument({ chips: [makeChip("report.pdf")] }), visibleWindow);
  assert.deepEqual(bare.matched, [false]);
  assert.equal(bare.present, false);
});

test("R45/item 6: an absent file stays unmatched (no invented matches)", () => {
  const js = claudeAdapter.buildAttachmentVerifyJs(["/tmp/ten.txt", "/tmp/gone.doc"]);
  const res = runPageJs(js, makeVerifyDocument({ chips: [makeChip("ten(2).txt")] }), visibleWindow);
  assert.deepEqual(res.matched, [true, false]);
  assert.equal(res.present, false);
});

test("R45/item 6: post-submit turn text with (1) suffixes matches (fails on old code)", () => {
  const js = claudeAdapter.buildAttachmentPostSubmitVerifyJs(["/tmp/ten.txt", "/tmp/notes.md"]);
  const res = runPageJs(js, makePostSubmitDocument({
    userTurns: [makeUserTurn({ text: "Please review ten(1).txt and notes(1).md" })],
  }));
  assert.deepEqual(res.matched, [true, true]);
  assert.equal(res.matchedTurnIndex, 0);
});

test("R45/item 6: post-submit stem-split (1) is repaired, and a stale turn past the baseline never counts", () => {
  const js = claudeAdapter.buildAttachmentPostSubmitVerifyJs(["/tmp/abcd.js"], 1);
  const fresh = runPageJs(js, makePostSubmitDocument({
    userTurns: [
      makeUserTurn({ text: "old turn mentioning abcd.js" }),
      makeUserTurn({ text: "new turn with ab(1)cd.js" }),
    ],
  }));
  assert.deepEqual(fresh.matched, [true]);
  assert.equal(fresh.matchedTurnIndex, 1);
  assert.equal(fresh.newTurns, 1);
  // Baseline excludes the only turn that carries the name: no match.
  const staleOnly = runPageJs(js, makePostSubmitDocument({
    userTurns: [makeUserTurn({ text: "only turn with ab(1)cd.js" })],
  }));
  assert.deepEqual(staleOnly.matched, [false]);
  assert.equal(staleOnly.matchedTurnIndex, null);
});

test("R45/item 6: post-submit genuine (1) base still matches exactly and a bare turn does not match it", () => {
  const js = claudeAdapter.buildAttachmentPostSubmitVerifyJs(["/tmp/report (1).pdf"]);
  const exact = runPageJs(js, makePostSubmitDocument({
    userTurns: [makeUserTurn({ text: "See report (1).pdf attached." })],
  }));
  assert.deepEqual(exact.matched, [true]);
  const bare = runPageJs(js, makePostSubmitDocument({
    userTurns: [makeUserTurn({ text: "See report.pdf attached." })],
  }));
  assert.deepEqual(bare.matched, [false]);
});
