import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import { confirmAttachmentsPostSubmit } from "../src/browser/driver.js";

// ---------------------------------------------------------------------------
// R40/item 1b — post-submit attachment confirmation: wait for the cards
// themselves, not just turn-text stability. R39 live PROVED the timing:
// at the end of the 30 s poll the turn carried the prompt text but zero
// resource cards (resourceCards=[], turnTextLength=112); minutes later
// all 6 cards were in the DOM. The fix: when the base budget is reached
// with a new turn rendered and its cards still missing, the poll
// continues into a card-wait phase (cardWaitTimeoutMs, opt-in per
// caller — the engine passes 120000) that waits for the cards
// themselves and returns the moment all files match. A turn whose cards
// are present but unmatched still fails at the base budget (a matcher
// verdict, not a rendering one). The card-appearance timeline is
// recorded in the evidence (success and failure) so the next round can
// set the budget from data; entering the card-wait and never seeing a
// card reports resource_cards_not_rendered, which takes precedence over
// user_turn_still_rendering. The default (no cardWaitTimeoutMs passed)
// is no extension, so the R39/R37/R20 base-budget reasons are
// unchanged. No test here touches a live browser.
// ---------------------------------------------------------------------------

function makeResourceCard(name) {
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

test("R40/item 1b: cards rendering after the 30 s base budget still confirm — the poll waits for the cards", async () => {
  const clock = makeClock();
  const files = SIX.map((n) => `/tmp/${n}`);
  // Evaluations 1-90 (fake t 1000..45500): turn present, no cards yet —
  // past the 30 s base budget (deadline 31000). Evaluation 91+ (fake
  // t >= 46000): the resource cards have rendered. The old code failed
  // at 30 s with user_turn_still_rendering / attachment_not_in_user_turn.
  const cdp = evaluatingCdp((evalIndex) => {
    const cardsReady = evalIndex >= 91;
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
  const res = await confirmAttachmentsPostSubmit(
    cdp, "sess-r40-late", chatgptAdapter, files,
    { sleep: clock.sleep, now: clock.nowFn, baselineUserTurns: 0, intervalMs: 500, cardWaitTimeoutMs: 120000 },
  );
  assert.equal(res.confirmed, true);
  assert.deepEqual(res.matched, [true, true, true, true, true, true]);
  assert.deepEqual(res.resourceCards, SIX_DEDUPED);
  assert.equal(res.turnIndex, 0);
  assert.equal(res.newTurns, 1);
  // The cards appear at the 91st evaluation (fake t=46000, poll-relative
  // 45000 ms) — 15 s past the base budget. The timeline records exactly
  // when, so the next round can set the budget from data.
  assert.equal(res.cardsFirstSeenAtMs, 45000);
  assert.deepEqual(res.cardsTimeline, [{ atMs: 0, count: 0 }, { atMs: 45000, count: 6 }]);
  assert.equal(res.pollMs, 45000);
  assert.ok(cdp.evalIndex >= 91, `expected the poll to reach the late cards, evals=${cdp.evalIndex}`);
});

test("R40/item 1b: entering the card-wait and never seeing a card reports resource_cards_not_rendered", async () => {
  const clock = makeClock();
  const files = SIX.map((n) => `/tmp/${n}`);
  const cdp = evaluatingCdp(() => makeChatgptDocument({
    userTurns: [makeUserTurn({ text: "Please review these files." })],
  }), clock);
  const res = await confirmAttachmentsPostSubmit(
    cdp, "sess-r40-nocards", chatgptAdapter, files,
    { sleep: clock.sleep, now: clock.nowFn, baselineUserTurns: 0, timeoutMs: 2000, cardWaitTimeoutMs: 5000, intervalMs: 500 },
  );
  assert.equal(res.confirmed, false);
  assert.equal(res.reason, "resource_cards_not_rendered");
  assert.equal(res.cardsFirstSeenAtMs, null);
  assert.deepEqual(res.cardsTimeline, [{ atMs: 0, count: 0 }]);
  assert.equal(res.pollMs, 5000);
  assert.equal(clock.now, 6000);
});

test("R40/item 1b: cards present but unmatched at the base budget fail at the base budget — no extension", async () => {
  const clock = makeClock();
  const files = SIX.map((n) => `/tmp/${n}`);
  // Six DISTINCT non-matching cards: a full card set that does not
  // match is a matcher verdict, and extra waiting cannot change it.
  const otherNames = ["alpha.js", "bravo.js", "charlie.js", "delta.js", "echo.js", "foxtrot.js"];
  const otherCards = otherNames.flatMap((n) => {
    const { button, outer } = makeResourceCard(n);
    return [button, outer];
  });
  const otherLabelled = otherNames.flatMap((n) => [
    { getAttribute: (name) => (name === "aria-label" ? n : null) },
    { getAttribute: (name) => (name === "title" ? n : null) },
  ]);
  const cdp = evaluatingCdp(() => makeChatgptDocument({
    userTurns: [makeUserTurn({
      text: "Please review these files.",
      links: [],
      labelled: otherLabelled,
      cards: otherCards,
    })],
  }), clock);
  const res = await confirmAttachmentsPostSubmit(
    cdp, "sess-r40-unmatched", chatgptAdapter, files,
    { sleep: clock.sleep, now: clock.nowFn, baselineUserTurns: 0, timeoutMs: 5000, cardWaitTimeoutMs: 120000, intervalMs: 500 },
  );
  assert.equal(res.confirmed, false);
  assert.equal(res.reason, "attachment_not_in_user_turn");
  assert.equal(res.resourceCards.length, 6);
  // The poll stopped at the base budget despite the 120 s card-wait:
  // the cards were all present, so waiting longer could not help.
  assert.equal(clock.now, 6000, `expected base-budget end, fakeNow=${clock.now}`);
});

test("R40/item 1b: cards seen but the turn still changing still reports user_turn_still_rendering", async () => {
  const clock = makeClock();
  const files = SIX.map((n) => `/tmp/${n}`);
  // Three of six cards present (partial set) and the turn text growing
  // every evaluation: the poll enters the card-wait, sees cards, but
  // the turn never settles and the set never completes.
  const partialCards = SIX_DEDUPED.slice(0, 3).flatMap((n) => {
    const { button, outer } = makeResourceCard(n);
    return [button, outer];
  });
  const partialLabelled = SIX_DEDUPED.slice(0, 3).flatMap((n) => [
    { getAttribute: (name) => (name === "aria-label" ? n : null) },
    { getAttribute: (name) => (name === "title" ? n : null) },
  ]);
  const cdp = evaluatingCdp((evalIndex) => makeChatgptDocument({
    userTurns: [makeUserTurn({
      text: "Please review these files." + ".".repeat(evalIndex),
      links: [],
      labelled: partialLabelled,
      cards: partialCards,
    })],
  }), clock);
  const res = await confirmAttachmentsPostSubmit(
    cdp, "sess-r40-rendering", chatgptAdapter, files,
    { sleep: clock.sleep, now: clock.nowFn, baselineUserTurns: 0, timeoutMs: 2000, cardWaitTimeoutMs: 5000, intervalMs: 500 },
  );
  assert.equal(res.confirmed, false);
  assert.equal(res.reason, "user_turn_still_rendering");
  assert.equal(res.cardsFirstSeenAtMs, 0);
  assert.equal(res.resourceCards.length, 3);
  assert.equal(res.pollMs, 5000);
});

test("R40/item 1b: duplicate turns (R39 live userTurns=2) — the latest is judged, its texts are listed, the preview shows the prompt once", async () => {
  const clock = makeClock();
  const files = SIX.map((n) => `/tmp/${n}`);
  // Two identical candidate turns: the R39 live shape after one retry
  // submit (userTurns=2, newTurns=2, turnIndex=1, prompt twice in the
  // preview). R41/item 1: the confirm judges the UNION across
  // candidates, not the latest alone — with two identical turns the
  // union is the same text, so the result is unchanged — and the
  // evidence must show both turns' texts so the next round can tell
  // identical duplicates from different turns.
  const turn = () => makeUserTurn({
    text: "Please review these files.",
    links: [],
    labelled: sixLabelled(),
    cards: sixCards(),
  });
  const cdp = evaluatingCdp(() => makeChatgptDocument({
    userTurns: [turn(), turn()],
  }), clock);
  const res = await confirmAttachmentsPostSubmit(
    cdp, "sess-r40-dup", chatgptAdapter, files,
    { sleep: clock.sleep, now: clock.nowFn, baselineUserTurns: 0, timeoutMs: 5000, intervalMs: 500 },
  );
  assert.equal(res.confirmed, true);
  assert.deepEqual(res.matched, [true, true, true, true, true, true]);
  assert.equal(res.userTurns, 2);
  assert.equal(res.newTurns, 2);
  assert.equal(res.turnIndex, 1);
  assert.deepEqual(res.candidateTurnTexts, ["Please review these files.", "Please review these files."]);
  // R40/item 1b — the preview comes from innerText only: the prompt
  // appears once, not twice as in the R39 live report.
  assert.equal(res.turnTextPreview, "Please review these files.");
  assert.equal(res.turnTextLength, "Please review these files.".length);
});
