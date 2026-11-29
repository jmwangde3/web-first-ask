import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import * as claudeAdapter from "../src/browser/adapters/claude.js";
import { confirmAttachmentsPostSubmit } from "../src/browser/driver.js";

// ---------------------------------------------------------------------------
// R41/item 1 — post-submit attachment confirmation scans ALL new turns,
// not just the latest. R40 live PROVED the latest-only check wrong:
// candidateTurnTexts listed all 6 (1)-suffixed names while the latest
// turn held only the 42-char prompt, so the card-wait watched the wrong
// turn for 120 s and misdiagnosed resource_cards_not_rendered — the
// cards sat in turn 0. The fix: resourceCards / matching / link sources
// are the UNION over all candidate turns (past the baseline), and the
// evidence carries per-turn card counts (turnCardCounts) plus the first
// turn that matches on its own (matchedTurnIndex), so the next round can
// tell which turn carried the cards. resource_cards_not_rendered now
// fires only when NO new turn has cards. No test here touches a live
// browser.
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

function makeDocument({ match, userTurns = [] }) {
  return {
    querySelectorAll: (selector) => {
      if (match(String(selector))) return userTurns;
      return [];
    },
    querySelector: () => null,
  };
}

const makeChatgptDocument = ({ userTurns = [] } = {}) =>
  makeDocument({ match: (s) => s.includes("group/user-message"), userTurns });
const makeGeminiDocument = ({ userTurns = [] } = {}) =>
  makeDocument({ match: (s) => s.includes("user-query"), userTurns });
const makeClaudeDocument = ({ userTurns = [] } = {}) =>
  makeDocument({ match: (s) => s.includes("data-message-author-role"), userTurns });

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

const R40_PROMPT = "wfa-dom-probe-multifile-r40：请只回一个词 ok，不要解释";

test("R41/item 1: R40 live shape — cards in turn 0, prompt alone in turn 1 — confirms, with per-turn evidence", async () => {
  const clock = makeClock();
  const files = SIX.map((n) => `/tmp/${n}`);
  // Turn 0 carries all 6 cards (the R40 live DOM: each name followed by
  // the "代码" file-type label); turn 1 holds only the prompt. The old
  // latest-only check failed this with resource_cards_not_rendered
  // after a 120 s card-wait on the wrong turn.
  const cdp = evaluatingCdp(() => makeChatgptDocument({
    userTurns: [
      makeUserTurn({
        text: SIX_DEDUPED.map((n) => `${n}\n代码`).join("\n"),
        links: [],
        labelled: sixLabelled(),
        cards: sixCards(),
      }),
      makeUserTurn({ text: R40_PROMPT }),
    ],
  }), clock);
  const res = await confirmAttachmentsPostSubmit(
    cdp, "sess-r41-live-shape", chatgptAdapter, files,
    { sleep: clock.sleep, now: clock.nowFn, baselineUserTurns: 0, intervalMs: 500, cardWaitTimeoutMs: 120000 },
  );
  assert.equal(res.confirmed, true);
  assert.deepEqual(res.matched, [true, true, true, true, true, true]);
  assert.deepEqual(res.resourceCards, SIX_DEDUPED);
  assert.equal(res.userTurns, 2);
  assert.equal(res.newTurns, 2);
  assert.equal(res.turnIndex, 1, "turnIndex still points at the latest turn");
  // The new evidence names the turn that carried the cards.
  assert.deepEqual(res.turnCardCounts, [6, 0]);
  assert.equal(res.matchedTurnIndex, 0);
  assert.equal(res.turnTextPreview, R40_PROMPT, "preview still describes the latest turn only");
  assert.equal(res.turnTextLength, R40_PROMPT.length);
  assert.equal(res.cardsFirstSeenAtMs, 0, "cards were present from the first poll");
});

test("R41/item 1: single-turn behaviour is unchanged — one turn, all cards, matchedTurnIndex 0", async () => {
  const clock = makeClock();
  const files = SIX.map((n) => `/tmp/${n}`);
  const cdp = evaluatingCdp(() => makeChatgptDocument({
    userTurns: [makeUserTurn({
      text: `Please review these files.\n${SIX_DEDUPED.join("\n")}`,
      links: [],
      labelled: sixLabelled(),
      cards: sixCards(),
    })],
  }), clock);
  const res = await confirmAttachmentsPostSubmit(
    cdp, "sess-r41-single", chatgptAdapter, files,
    { sleep: clock.sleep, now: clock.nowFn, baselineUserTurns: 0, intervalMs: 500 },
  );
  assert.equal(res.confirmed, true);
  assert.deepEqual(res.matched, [true, true, true, true, true, true]);
  assert.deepEqual(res.turnCardCounts, [6]);
  assert.equal(res.matchedTurnIndex, 0);
  assert.equal(res.turnIndex, 0);
});

test("R41/item 1: cards split across two turns confirm via the union, matchedTurnIndex null", async () => {
  const clock = makeClock();
  const files = SIX.map((n) => `/tmp/${n}`);
  const first = SIX_DEDUPED.slice(0, 3);
  const rest = SIX_DEDUPED.slice(3);
  const cardsOf = (names) => names.flatMap((n) => {
    const { button, outer } = makeResourceCard(n);
    return [button, outer];
  });
  const labelledOf = (names) => names.flatMap((n) => [
    { getAttribute: (name) => (name === "aria-label" ? n : null) },
    { getAttribute: (name) => (name === "title" ? n : null) },
  ]);
  const cdp = evaluatingCdp(() => makeChatgptDocument({
    userTurns: [
      makeUserTurn({ text: first.join("\n"), links: [], labelled: labelledOf(first), cards: cardsOf(first) }),
      makeUserTurn({ text: `${R40_PROMPT}\n${rest.join("\n")}`, links: [], labelled: labelledOf(rest), cards: cardsOf(rest) }),
    ],
  }), clock);
  const res = await confirmAttachmentsPostSubmit(
    cdp, "sess-r41-split", chatgptAdapter, files,
    { sleep: clock.sleep, now: clock.nowFn, baselineUserTurns: 0, intervalMs: 500 },
  );
  assert.equal(res.confirmed, true);
  assert.deepEqual(res.matched, [true, true, true, true, true, true]);
  assert.deepEqual(res.resourceCards, SIX_DEDUPED);
  assert.deepEqual(res.turnCardCounts, [3, 3]);
  // No single turn matches all six on its own — only the union does.
  assert.equal(res.matchedTurnIndex, null);
});

test("R41/item 1: no cards in ANY new turn still reports resource_cards_not_rendered (card-wait entered)", async () => {
  const clock = makeClock();
  const files = SIX.map((n) => `/tmp/${n}`);
  const cdp = evaluatingCdp(() => makeChatgptDocument({
    userTurns: [
      // Neither turn's text lists the filenames: in the real DOM the
      // names in innerText come from the resource cards themselves, so
      // a turn with no cards cannot carry them either.
      makeUserTurn({ text: "Please review these files." }),
      makeUserTurn({ text: R40_PROMPT }),
    ],
  }), clock);
  const res = await confirmAttachmentsPostSubmit(
    cdp, "sess-r41-nocards", chatgptAdapter, files,
    { sleep: clock.sleep, now: clock.nowFn, baselineUserTurns: 0, timeoutMs: 2000, cardWaitTimeoutMs: 5000, intervalMs: 500 },
  );
  assert.equal(res.confirmed, false);
  assert.equal(res.reason, "resource_cards_not_rendered");
  assert.deepEqual(res.turnCardCounts, [0, 0]);
  assert.equal(res.matchedTurnIndex, null);
  assert.deepEqual(res.resourceCards, []);
  assert.equal(res.cardsFirstSeenAtMs, null);
});

test("R41/item 1: no cards anywhere, no card-wait extension — the old base-budget reason is unchanged", async () => {
  const clock = makeClock();
  const files = SIX.map((n) => `/tmp/${n}`);
  const cdp = evaluatingCdp(() => makeChatgptDocument({
    userTurns: [makeUserTurn({ text: R40_PROMPT }), makeUserTurn({ text: R40_PROMPT })],
  }), clock);
  const res = await confirmAttachmentsPostSubmit(
    cdp, "sess-r41-nocards-base", chatgptAdapter, files,
    { sleep: clock.sleep, now: clock.nowFn, baselineUserTurns: 0, timeoutMs: 2000, intervalMs: 500 },
  );
  assert.equal(res.confirmed, false);
  // Default cardWaitTimeoutMs equals timeoutMs, so the poll never
  // enters the card-wait and the new reason must not fire.
  assert.equal(res.reason, "attachment_not_in_user_turn");
  assert.deepEqual(res.turnCardCounts, [0, 0]);
});

test("R41/item 1: Gemini multi-turn — cards in the first turn confirm, per-turn evidence included", async () => {
  const clock = makeClock();
  const files = SIX.map((n) => `/tmp/${n}`);
  const cdp = evaluatingCdp(() => makeGeminiDocument({
    userTurns: [
      makeUserTurn({
        text: SIX_DEDUPED.map((n) => `${n}\n代码`).join("\n"),
        links: [],
        labelled: sixLabelled(),
        cards: sixCards(),
      }),
      makeUserTurn({ text: R40_PROMPT }),
    ],
  }), clock);
  const res = await confirmAttachmentsPostSubmit(
    cdp, "sess-r41-gemini", geminiAdapter, files,
    { sleep: clock.sleep, now: clock.nowFn, baselineUserTurns: 0, intervalMs: 500 },
  );
  assert.equal(res.confirmed, true);
  assert.deepEqual(res.matched, [true, true, true, true, true, true]);
  assert.deepEqual(res.turnCardCounts, [6, 0]);
  assert.equal(res.matchedTurnIndex, 0);
});

test("R41/item 1: Claude multi-turn — cards in the first turn confirm (exact-name rendering)", async () => {
  const clock = makeClock();
  const files = SIX.map((n) => `/tmp/${n}`);
  // Claude's matcher is plain exact-includes and its multi-file
  // rendering has no live DOM evidence yet, so the fake models exact
  // names (no (1) suffix) in both the text and the card labels.
  const exactCards = () => SIX.flatMap((n) => {
    const { button, outer } = makeResourceCard(n);
    return [button, outer];
  });
  const exactLabelled = () => SIX.flatMap((n) => [
    { getAttribute: (name) => (name === "aria-label" ? n : null) },
    { getAttribute: (name) => (name === "title" ? n : null) },
  ]);
  const cdp = evaluatingCdp(() => makeClaudeDocument({
    userTurns: [
      makeUserTurn({ text: SIX.join("\n"), links: [], labelled: exactLabelled(), cards: exactCards() }),
      makeUserTurn({ text: R40_PROMPT }),
    ],
  }), clock);
  const res = await confirmAttachmentsPostSubmit(
    cdp, "sess-r41-claude", claudeAdapter, files,
    { sleep: clock.sleep, now: clock.nowFn, baselineUserTurns: 0, intervalMs: 500 },
  );
  assert.equal(res.confirmed, true);
  assert.deepEqual(res.matched, [true, true, true, true, true, true]);
  assert.deepEqual(res.turnCardCounts, [6, 0]);
  assert.equal(res.matchedTurnIndex, 0);
});
