import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import { confirmAttachmentsPostSubmit } from "../src/browser/driver.js";

// ---------------------------------------------------------------------------
// R37/item 5 — multi-file attach confirmation.
//
// R36 live (P1-10): the glob matched 6 files, but the post-submit
// verifier only read the latest user turn's visible text, which does
// not list each filename for multi-file rendering — matched was all
// false -> SUBMITTED_WITH_UNVERIFIED_ATTACHMENT (no auto-resend, which
// is correct and stays). The fix widens the adapter's evidence to the
// download/href/alt attributes of the turn's descendants (file chips /
// download links) and reports, per file, WHICH source matched
// (matchedVia: "text" | "download" | "href" | "alt" | null) plus how
// many link candidates the turn carried (linkCount). A count is never
// confirmation: a file counts only when its own name appears in one of
// the sources. The 10 s poll and the fail-closed outcome are unchanged.
// No rendering shape is invented here — the live multi-file DOM is
// captured in round 38 (task-book step) to confirm against.
// No test here touches a live browser.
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

// A mock user-turn element: visible text + link-ish descendants. The
// adapter's textOf reads innerText/textContent + [aria-label]/[title]
// descendants; the R37 widening reads [download]/[href]/[alt]
// descendants.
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

function runPageJs(js, documentStub) {
  return new Function("document", `"use strict"; return (${js});`)(documentStub);
}

const SIX = ["a.txt", "b.md", "c.csv", "d.json", "e.zip", "f.png"];

test("R37/item 5: ChatGPT 6 files named only in download attributes -> all matched via download", () => {
  const files = SIX.map((n) => `/tmp/${n}`);
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs(files);
  const links = SIX.map((n) => makeLinkElement({ download: n }));
  const res = runPageJs(js, makeChatgptDocument({
    userTurns: [makeUserTurn({ text: "Please review these files.", links })],
  }));
  assert.equal(res.userTurns, 1);
  assert.deepEqual(res.matched, [true, true, true, true, true, true]);
  assert.deepEqual(res.matchedVia, ["download", "download", "download", "download", "download", "download"]);
  assert.equal(res.linkCount, 6);
  assert.deepEqual(res.fileNames, SIX);
});

test("R37/item 5: ChatGPT mixed sources — text, href, alt, missing — each reported", () => {
  const files = ["/tmp/report.pdf", "/tmp/data.csv", "/tmp/photo.png", "/tmp/gone.doc"];
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs(files);
  const links = [
    makeLinkElement({ href: "https://chatgpt.com/files/xyz/data.csv" }),
    makeLinkElement({ alt: "photo.png" }),
  ];
  const res = runPageJs(js, makeChatgptDocument({
    userTurns: [makeUserTurn({ text: "Check report.pdf please.", links })],
  }));
  assert.deepEqual(res.matched, [true, true, true, false]);
  assert.deepEqual(res.matchedVia, ["text", "href", "alt", null]);
  assert.equal(res.linkCount, 2);
});

test("R37/item 5: a link count is not confirmation — 6 unrelated links -> all unmatched", () => {
  const files = SIX.map((n) => `/tmp/${n}`);
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs(files);
  const links = ["x1.bin", "x2.bin", "x3.bin", "x4.bin", "x5.bin", "x6.bin"]
    .map((n) => makeLinkElement({ download: n }));
  const res = runPageJs(js, makeChatgptDocument({
    userTurns: [makeUserTurn({ text: "Please review these files.", links })],
  }));
  assert.deepEqual(res.matched, [false, false, false, false, false, false]);
  assert.deepEqual(res.matchedVia, [null, null, null, null, null, null]);
  assert.equal(res.linkCount, 6);
});

test("R37/item 5: Gemini gets the same widening (download attributes)", () => {
  const files = ["/tmp/a.txt", "/tmp/b.md"];
  const js = geminiAdapter.buildAttachmentPostSubmitVerifyJs(files);
  const links = [makeLinkElement({ download: "a.txt" }), makeLinkElement({ download: "b.md" })];
  const res = runPageJs(js, makeGeminiDocument({
    userTurns: [makeUserTurn({ text: "Files:", links })],
  }));
  assert.equal(res.userTurns, 1);
  assert.deepEqual(res.matched, [true, true]);
  assert.deepEqual(res.matchedVia, ["download", "download"]);
  assert.equal(res.linkCount, 2);
});

test("R37/item 5: driver confirm passes matchedVia + linkCount through on success and failure", async () => {
  const evaluatingCdp = (doc) => ({
    send: async (method, params = {}) => {
      if (method !== "Runtime.evaluate") return {};
      return { result: { value: runPageJs(params.expression, doc) } };
    },
  });
  let fakeNow = 1000;
  const tick = { sleep: async () => { fakeNow += 500; }, now: () => fakeNow };

  const confirmed = await confirmAttachmentsPostSubmit(
    evaluatingCdp(makeChatgptDocument({
      userTurns: [makeUserTurn({
        text: "Please review these files.",
        links: SIX.map((n) => makeLinkElement({ download: n })),
      })],
    })),
    "sess-r37", chatgptAdapter, SIX.map((n) => `/tmp/${n}`),
    { ...tick, baselineUserTurns: 0, timeoutMs: 10000, intervalMs: 500 },
  );
  assert.equal(confirmed.confirmed, true);
  assert.deepEqual(confirmed.matched, [true, true, true, true, true, true]);
  assert.deepEqual(confirmed.matchedVia, ["download", "download", "download", "download", "download", "download"]);
  assert.equal(confirmed.linkCount, 6);

  // Failure path: the turn rendered but one file is really absent —
  // fail-closed (confirmed:false), with the per-file sources intact so
  // the next round sees exactly which file was missing and why.
  // R39/item 1: the timeout is 1500 ms (not 1000) so the poll runs 3
  // evaluations on the static turn; the budget ends with the turn
  // present and never changed, so the reason is
  // attachment_not_in_user_turn (had the turn changed during the poll,
  // it would be user_turn_still_rendering).
  fakeNow = 1000;
  const failed = await confirmAttachmentsPostSubmit(
    evaluatingCdp(makeChatgptDocument({
      userTurns: [makeUserTurn({
        text: "Please review these files.",
        links: SIX.slice(0, 5).map((n) => makeLinkElement({ download: n })),
      })],
    })),
    "sess-r37", chatgptAdapter, SIX.map((n) => `/tmp/${n}`),
    { ...tick, baselineUserTurns: 0, timeoutMs: 1500, intervalMs: 500 },
  );
  assert.equal(failed.confirmed, false);
  assert.equal(failed.reason, "attachment_not_in_user_turn");
  assert.deepEqual(failed.matched, [true, true, true, true, true, false]);
  assert.deepEqual(failed.matchedVia, ["download", "download", "download", "download", "download", null]);
  assert.equal(failed.linkCount, 5);
});
