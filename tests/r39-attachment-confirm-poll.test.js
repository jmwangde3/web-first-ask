import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import { confirmAttachmentsPostSubmit } from "../src/browser/driver.js";

// ---------------------------------------------------------------------------
// R39/item 1 — post-submit attachment confirmation: poll robustness +
// failure evidence. The matcher was already correct (R38): the verify JS
// reads innerText/textContent + aria-label/title and dedupOf strips
// "(n)", so the R38 live matched=false cannot be a matcher failure —
// the turn text at verify time most likely lacked the names. Three
// cases, in the order the brief ranks them: (a) timing — the resource
// cards render into the turn AFTER the old 10 s poll gave up; (b) turn
// selection — the poll judged a STALE turn in a continued session (and
// could even false-positive on it); (c) baseline — the verify JS never
// saw the pre-submit turn count, so it could not tell a new turn from
// an old one. The fix: the baseline goes into the verify JS (only turns
// beyond it are candidates), the poll budget is 30 s (the submit ACK's
// own attachment-registration horizon), a settled turn fails early
// end reports user_turn_still_rendering instead of blaming the matcher,
// and failures carry resourceCards + turnTextLength + turnIndex. There
// is deliberately no early failure on a merely unchanged turn: a quiet
// turn can still gain its cards later, so the poll uses the full budget
// and the reason (not the timing) distinguishes settled from rendering.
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

function makeResourceCard(name) {
  // Live shape (6b0bd8f5): per file a BUTTON aria-label + a SPAN title
  // with the deduped name; the outer card div has the name as innerText
  // and no aria-label/title. The mock returns the button for the
  // [aria-label] query and both elements for the resource-card query,
  // so the JS dedup (one entry per name) is exercised.
  const button = {
    innerText: name,
    textContent: name,
    getAttribute: (attr) => (attr === "aria-label" ? name : null),
    getBoundingClientRect: () => ({ width: 200, height: 40 }),
    querySelectorAll: () => [],
    querySelector: () => null,
    click() {},
  };
  const outer = {
    innerText: name,
    textContent: name,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 220, height: 48 }),
    querySelectorAll: () => [],
    querySelector: () => null,
    click() {},
  };
  return { button, outer };
}

function makeUserTurn({ text = "", links = [], labelled = [], cards = [] } = {}) {
  const el = {
    innerText: text,
    textContent: text,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 600, height: 200 }),
    querySelectorAll: (selector) => {
      const sel = String(selector);
      if (sel.includes("resource-card")) return cards;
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

const SIX = ["cdp-cleanup.js", "cdp-cli.js", "cdp-engine.js", "cdp-read.js", "cdp-repo-fallback.js", "cdp-stage.js"];
const SIX_DEDUPED = SIX.map((n) => n.replace(/(\.[^.]+)$/, "(1)$1"));

function sixCards() {
  return SIX_DEDUPED.flatMap((n) => {
    const { button, outer } = makeResourceCard(n);
    return [button, outer];
  });
}

function sixLabelled() {
  return SIX_DEDUPED.flatMap((n) => [
    { getAttribute: (name) => (name === "aria-label" ? n : null) },
    { getAttribute: (name) => (name === "title" ? n : null) },
  ]);
}

// Fake CDP whose document is rebuilt on every evaluation from a
// per-evaluation state function, plus a fake clock advanced by sleep.
function evaluatingCdp(buildDoc, clock) {
  let evalIndex = 0;
  return {
    get evalIndex() { return evalIndex; },
    send: async (method, params = {}) => {
      if (method !== "Runtime.evaluate") return {};
      evalIndex += 1;
      return { result: { value: runPageJs(params.expression, buildDoc(evalIndex)) } };
    },
    _clock: clock,
  };
}

function makeClock(start = 1000) {
  let fakeNow = start;
  return {
    get now() { return fakeNow; },
    sleep: async () => { fakeNow += 500; },
    nowFn: () => fakeNow,
  };
}

test("R39/item 1 (timing): cards rendering after the old 10 s budget still confirm — poll waits for them", async () => {
  const clock = makeClock();
  const files = SIX.map((n) => `/tmp/${n}`);
  // Evaluations 1-20 (fake t 1000..10500): turn present, no cards yet.
  // Evaluation 21+ (fake t >= 11000, past the old 10 s budget): the
  // resource cards have rendered. The old code would have failed at
  // 10 s with attachment_not_in_user_turn.
  const cdp = evaluatingCdp((evalIndex) => {
    const cardsReady = evalIndex >= 21;
    const labelled = cardsReady ? sixLabelled() : [];
    const cards = cardsReady ? sixCards() : [];
    return makeChatgptDocument({
      userTurns: [makeUserTurn({
        text: "Please review these files.",
        links: [],
        labelled,
        cards,
      })],
    });
  }, clock);
  // No explicit timeoutMs: the test relies on the DEFAULT budget. The
  // old 10 s default would have exited before the 21st evaluation.
  const res = await confirmAttachmentsPostSubmit(
    cdp, "sess-r39-late", chatgptAdapter, files,
    { sleep: clock.sleep, now: clock.nowFn, baselineUserTurns: 0, intervalMs: 500 },
  );
  assert.equal(res.confirmed, true);
  assert.deepEqual(res.matched, [true, true, true, true, true, true]);
  assert.deepEqual(res.matchedVia, ["text", "text", "text", "text", "text", "text"]);
  assert.deepEqual(res.resourceCards, SIX_DEDUPED);
  assert.equal(res.turnIndex, 0);
  assert.equal(res.newTurns, 1);
  // The cards appear at the 21st evaluation (fake t=11000) — the old
  // 10 s budget (deadline 11000, loop while now < deadline) would have
  // exited before that evaluation ever ran.
  assert.ok(cdp.evalIndex >= 21, `expected the poll to reach the late cards, evals=${cdp.evalIndex}`);
  assert.ok(clock.now >= 11000, `expected the poll to wait past the old 10 s budget, fakeNow=${clock.now}`);
});

test("R39/item 1 (turn selection + baseline): a stale turn is never judged — and never false-positives", async () => {
  const clock = makeClock();
  const files = SIX.map((n) => `/tmp/${n}`);
  const oldTurn = makeUserTurn({
    // Re-ask scenario: the OLD turn already carries the same six
    // filenames. Judging it would confirm a send that never rendered.
    text: "Please review these files. " + SIX_DEDUPED.join(" "),
    links: [],
    labelled: sixLabelled(),
    cards: sixCards(),
  });
  // Evaluations 1-3: only the old turn exists (new turn not rendered).
  // Evaluation 4+: the new turn appears at index 1 with the files.
  const cdp = evaluatingCdp((evalIndex) => {
    const turns = evalIndex >= 4
      ? [oldTurn, makeUserTurn({
          text: "Please review these files.",
          links: [],
          labelled: sixLabelled(),
          cards: sixCards(),
        })]
      : [oldTurn];
    return makeChatgptDocument({ userTurns: turns });
  }, clock);
  const res = await confirmAttachmentsPostSubmit(
    cdp, "sess-r39-stale", chatgptAdapter, files,
    { sleep: clock.sleep, now: clock.nowFn, baselineUserTurns: 1, timeoutMs: 30000, intervalMs: 500 },
  );
  assert.equal(res.confirmed, true);
  assert.equal(res.turnIndex, 1, "the confirmed turn must be the new one, not the stale index-0 turn");
  assert.equal(res.newTurns, 1);
  assert.ok(cdp.evalIndex >= 4, `expected the poll to wait for the new turn, evals=${cdp.evalIndex}`);
});

test("R39/item 1 (baseline): the verify JS only considers turns beyond the baseline", () => {
  const files = SIX.map((n) => `/tmp/${n}`);
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs(files, 1);
  const oldTurn = makeUserTurn({ text: "old turn " + SIX.join(" ") });
  const res = runPageJs(js, makeChatgptDocument({ userTurns: [oldTurn] }));
  assert.equal(res.userTurns, 1);
  assert.equal(res.newTurns, 0);
  assert.equal(res.turnIndex, null);
  assert.deepEqual(res.matched, [false, false, false, false, false, false]);
  assert.equal(res.turnTextPreview, "");
});

test("R39/item 1: a settled turn without the names reports attachment_not_in_user_turn with enriched evidence", async () => {
  const clock = makeClock();
  const files = SIX.map((n) => `/tmp/${n}`);
  const cdp = evaluatingCdp(() => makeChatgptDocument({
    userTurns: [makeUserTurn({ text: "Please review these files." })],
  }), clock);
  const res = await confirmAttachmentsPostSubmit(
    cdp, "sess-r39-settled", chatgptAdapter, files,
    { sleep: clock.sleep, now: clock.nowFn, baselineUserTurns: 0, timeoutMs: 5000, intervalMs: 500 },
  );
  assert.equal(res.confirmed, false);
  assert.equal(res.reason, "attachment_not_in_user_turn");
  assert.deepEqual(res.resourceCards, []);
  // R40/item 1b — preview/length come from innerText only now:
  // textOf joins innerText + textContent (both carry the same text in
  // the mock, as in the live DOM), so the R39 values were doubled and
  // the R39 live preview showed the prompt twice. Matching still uses
  // the joined text.
  assert.equal(res.turnTextLength, "Please review these files.".length);
  assert.equal(res.turnTextPreview, "Please review these files.");
  assert.equal(res.turnIndex, 0);
  assert.equal(res.newTurns, 1);
  // No early failure on a merely unchanged turn: a quiet turn can
  // still gain its cards later, so the poll uses the full budget
  // (10 evaluations at 500 ms) and only then reports the settled
  // failure — the reason, not the timing, is what distinguishes it
  // from the still-rendering case below.
  assert.ok(cdp.evalIndex >= 9, `expected the full budget to be used, evals=${cdp.evalIndex}`);
  assert.equal(clock.now, 6000, `expected budget end, fakeNow=${clock.now}`);
});

test("R39/item 1: a turn still changing at budget end reports user_turn_still_rendering", async () => {
  const clock = makeClock();
  const files = SIX.map((n) => `/tmp/${n}`);
  const cdp = evaluatingCdp((evalIndex) => makeChatgptDocument({
    userTurns: [makeUserTurn({ text: "Please review these files." + ".".repeat(evalIndex) })],
  }), clock);
  const res = await confirmAttachmentsPostSubmit(
    cdp, "sess-r39-rendering", chatgptAdapter, files,
    { sleep: clock.sleep, now: clock.nowFn, baselineUserTurns: 0, timeoutMs: 2000, intervalMs: 500 },
  );
  assert.equal(res.confirmed, false);
  assert.equal(res.reason, "user_turn_still_rendering");
  assert.equal(res.matched.every(Boolean), false);
});

test("R39/item 1: Gemini gets the same baseline-aware selection + enriched evidence", async () => {
  const clock = makeClock();
  const files = ["/tmp/a.txt", "/tmp/b.md"];
  const oldTurn = makeUserTurn({ text: "old a.txt b.md" });
  const cdp = evaluatingCdp((evalIndex) => {
    const turns = evalIndex >= 2
      ? [oldTurn, makeUserTurn({ text: "Files: a.txt b.md" })]
      : [oldTurn];
    return makeGeminiDocument({ userTurns: turns });
  }, clock);
  const res = await confirmAttachmentsPostSubmit(
    cdp, "sess-r39-gemini", geminiAdapter, files,
    { sleep: clock.sleep, now: clock.nowFn, baselineUserTurns: 1, timeoutMs: 10000, intervalMs: 500 },
  );
  assert.equal(res.confirmed, true);
  assert.equal(res.turnIndex, 1);
  // R40/item 1b — preview from innerText only (was doubled: textOf
  // joins innerText + textContent).
  assert.equal(res.turnTextPreview, "Files: a.txt b.md");
  assert.deepEqual(res.resourceCards, []);
});
