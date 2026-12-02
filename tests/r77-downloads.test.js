import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import * as claudeAdapter from "../src/browser/adapters/claude.js";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import { buildScopeRootsJs } from "../src/browser/adapters/download-scope.js";
import { connectCdp } from "../src/browser/cdp.js";
import {
  buildDownloadHydrationProbeJs,
  createDownloadCancelWatcher,
  downloadAllFromProvider,
  downloadFromProvider,
  waitForDownloadHydration,
  waitForDownloadedFile,
} from "../src/browser/downloads.js";
import { runCdpDownload } from "../src/engines/cdp-engine.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { runBrokerCommand } from "../src/broker/cli.js";
import { resetStaggerQueues } from "../src/browser/stagger.js";
import { WfaError } from "../src/errors.js";

// ---------------------------------------------------------------------------
// Round 77 (F4) — the five download-chain gaps:
//   1. the click hook is scoped to the CURRENT turn (historical cards
//      are never clicked);
//   2. a browser-canceled download fails fast with DOWNLOAD_CANCELED
//      via Browser.downloadProgress (directory polling stays fallback);
//   3. the human CLI output prints downloads[] (cdp ask + broker ask);
//   4. `wfa cdp download` captures an existing conversation's downloads
//      without running a new turn;
// Round 81 (F4) — the round-79 guard was wrong on the live DOM: each
// user message is TWO NESTED markers (outer wrapper + inner content),
// so "another marker inside the LCA" is the message itself, not
// history — round 80 failed on it (dom-nesting-*.json +
// dom-probe-*.json). The guard now uses containment collapse (see
// download-scope.js): only a marker NOT contained in the last marker's
// outermost marker ancestor counts as another turn. The mock DOM was
// rewritten AGAIN to the real nested shape — the round-79 one-flat-
// marker-per-turn mock is the reason 39/39 green tests missed the
// bug (third iteration of the same test-fidelity lesson: build mocks
// from the live evidence, never from an assumed structure).
// Round 83 (F4) — `wfa cdp download` looked the controls up right
// after the editor wait (~3.4 s) and failed DOWNLOAD_CONTROL_NOT_FOUND
// for a page that simply had not rendered yet: round 82's
// render-timing.json shows 3 s — markers 0, controls 0, body 56 —
// and 6 s — markers 4, controls 2, body 482. The download command now
// waits for hydration (markers OR visible controls present) before
// the click hook, bounded by the remaining --timeout budget; a page
// that never renders fails diagnosably as DOWNLOAD_HYDRATION_TIMEOUT
// with the last probe state. The ask path needs no such wait — the
// turn itself takes ~27–35 s, so the page has long since hydrated.
// No live browser: adapter JS runs against document stubs, the cancel
// watcher against a fake event client, capture against a real temp dir +
// stub CDP, and the CLIs against injected deps.
// ---------------------------------------------------------------------------

function runPageJs(js, documentStub, locationStub = { hostname: "chatgpt.com", pathname: "/c/abc" }) {
  return new Function("document", "location", `"use strict"; return (${js});`)(documentStub, locationStub);
}

// Tree-shaped mock element: children + parentElement, so the page JS can
// walk ancestors (lowest-common-ancestor scope, round 79). matches() is
// exact-string against the selectors the element was built with: a marker
// matches only its adapter's marker selector, a control only the trigger
// selector. querySelectorAll walks descendants in document order.
function makeElement({ text = "", ariaLabel = null, title = null, download = null, hidden = false, marker = false, control = false, markerSelector = null, triggerSelector = null } = {}) {
  const el = {
    innerText: text,
    textContent: text,
    clicked: false,
    tagName: control ? "BUTTON" : "DIV",
    children: [],
    parentElement: null,
    get nextElementSibling() {
      if (!el.parentElement) return null;
      const sibs = el.parentElement.children;
      const i = sibs.indexOf(el);
      return i >= 0 && i + 1 < sibs.length ? sibs[i + 1] : null;
    },
    getAttribute: (name) => {
      if (name === "aria-label") return ariaLabel;
      if (name === "title") return title;
      if (name === "download") return download;
      return null;
    },
    getBoundingClientRect: () => (hidden ? { width: 0, height: 0 } : { width: 12, height: 12 }),
    querySelectorAll: (selector) => {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (child.matches(selector)) out.push(child);
          walk(child);
        }
      };
      walk(el);
      return out;
    },
    querySelector: () => null,
    closest: () => null,
    matches: (selector) => (marker && selector === markerSelector) || (control && selector === triggerSelector),
    click() { el.clicked = true; },
  };
  return el;
}

function attach(parent, child) {
  parent.children.push(child);
  child.parentElement = parent;
  return child;
}

const ADAPTERS = [
  ["chatgpt", chatgptAdapter],
  ["claude", claudeAdapter],
  ["gemini", geminiAdapter],
];

function markerSelectorFor(adapter) {
  return adapter.downloadTurnMarkerSelector || adapter.userMessageSelector;
}

// Mock conversation in the REAL live shape (round 81 — ChatGPT
// dom-nesting-*.json + dom-probe-*.json from round 80): a conversation
// list holding one turn container per turn; each turn container holds
// sibling BRANCHES — a user-message branch and an assistant branch
// (holding the download controls). Each user message is TWO NESTED
// markers: an outer wrapper marker (group/user-message flex flex-col
// items-end gap-2) containing, via a plain w-full div, an inner content
// marker (group/user-message flex w-full flex-col gap-1). The last
// marker's nextElementSibling is null; the marker and the cards are NOT
// siblings. The round-79 mock (one flat marker per turn) was the wrong
// shape, which is why 39/39 green tests missed the guard bug (third
// iteration of the same test-fidelity lesson as the round-49/51
// bundleHead fixtures: test the real shape, built from the live
// evidence). A turn may carry an attachment: an attachment-block marker
// inside the same outer wrapper, a sibling of the inner text block —
// the two markers inside one LCA are ONE message, not two turns.
// The current turn is turn2; u2 itself may also hold controls (a card
// inside the user-message div, as a descendant of the marker).
function makeConversation(adapter, { historicalControls = [], currentControls = [], currentUserControls = [], hiddenControls = [], attachment = false } = {}) {
  const markerSelector = markerSelectorFor(adapter);
  const triggerSelector = adapter.downloadTriggerSelector;
  const opts = { markerSelector, triggerSelector };
  const control = (label, extra = {}) => makeElement({ text: label, ariaLabel: label, control: true, ...opts, ...extra });
  const historical = historicalControls.map((label) => control(label));
  const current = currentControls.map((label) => control(label));
  const currentUser = currentUserControls.map((label) => control(label));
  const hidden = hiddenControls.map((label) => control(label, { hidden: true }));
  const list = makeElement({ text: "list", ...opts });
  const turn1 = attach(list, makeElement({ text: "turn1", ...opts }));
  const userBranch1 = attach(turn1, makeElement({ text: "user1", ...opts }));
  const w1 = attach(userBranch1, makeElement({ text: "u1", marker: true, ...opts }));
  const wfull1 = attach(w1, makeElement({ text: "wfull1", ...opts }));
  const u1 = attach(wfull1, makeElement({ text: "u1", marker: true, ...opts }));
  const asstBranch1 = attach(turn1, makeElement({ text: "asst1", ...opts }));
  for (const c of historical) attach(asstBranch1, c);
  const turn2 = attach(list, makeElement({ text: "turn2", ...opts }));
  const userBranch2 = attach(turn2, makeElement({ text: "user2", ...opts }));
  const w2 = attach(userBranch2, makeElement({ text: "u2", marker: true, ...opts }));
  let attachmentEl = null;
  if (attachment) {
    attachmentEl = attach(w2, makeElement({ text: "u2-attachment.tar\nfile", marker: true, ...opts }));
  }
  const wfull2 = attach(w2, makeElement({ text: "wfull2", ...opts }));
  const u2 = attach(wfull2, makeElement({ text: "u2", marker: true, ...opts }));
  for (const c of currentUser) attach(u2, c);
  const asstBranch2 = attach(turn2, makeElement({ text: "asst2", ...opts }));
  for (const c of current) attach(asstBranch2, c);
  for (const c of hidden) attach(asstBranch2, c);
  const footer = attach(list, makeElement({ text: "footer", ...opts }));
  const doc = {
    querySelectorAll: (selector) => list.querySelectorAll(selector),
    querySelector: () => null,
  };
  return { doc, list, turn1, turn2, w1, w2, u1, u2, attachmentEl, userBranch1, userBranch2, asstBranch1, asstBranch2, footer, historical, current, currentUser, hidden };
}

// ---------------------------------------------------------------------------
// Item 1 — the click hook is scoped to the current turn.
// Round 79: the scope root is the SHARED TURN CONTAINER (LCA of the last
// user marker and the last visible download control), not the marker +
// its following siblings. The mock uses the real live shape (shared
// turn containers, marker's nextElementSibling null) — the round-77
// flat-sibling mock is gone.
// Round 81: the round-79 guard was wrong too — each user message is TWO
// NESTED markers (outer wrapper + inner content), so the guard uses
// containment collapse (see download-scope.js). The mock now nests the
// markers the way the live DOM does (round 80 evidence); the round-79
// one-flat-marker-per-turn mock is gone.
// ---------------------------------------------------------------------------

test("R79/item 1 buildScopeRootsJs: LCA of last marker and last visible control is the shared turn container", () => {
  const { doc, turn2, u2 } = makeConversation(chatgptAdapter, {
    historicalControls: ["Download old.csv"],
    currentControls: ["Download new.csv"],
  });
  // The live fact the round-77 rule got wrong: the marker has no next
  // sibling — the cards are a different branch under the same container.
  assert.equal(u2.nextElementSibling, null);
  const scope = runPageJs(buildScopeRootsJs(markerSelectorFor(chatgptAdapter), chatgptAdapter.downloadTriggerSelector), doc);
  assert.equal(scope.scoped, true);
  assert.equal(scope.excludedMarkers, 3);
  assert.equal(scope.roots.length, 1);
  assert.equal(scope.roots[0], turn2);
});

test("R79/item 1 buildScopeRootsJs: no markers falls back to document-wide, scoped:false", () => {
  const doc = { querySelectorAll: () => [], querySelector: () => null };
  const scope = runPageJs(buildScopeRootsJs(markerSelectorFor(chatgptAdapter), chatgptAdapter.downloadTriggerSelector), doc);
  assert.equal(scope.scoped, false);
  assert.equal(scope.excludedMarkers, 0);
  assert.equal(scope.roots.length, 1);
  assert.equal(scope.roots[0], doc);
});

test("R79/item 1 buildScopeRootsJs: latest control historical trips the guard, empty scope", () => {
  const { doc } = makeConversation(chatgptAdapter, {
    historicalControls: ["Download old.csv"],
    currentControls: [],
  });
  const scope = runPageJs(buildScopeRootsJs(markerSelectorFor(chatgptAdapter), chatgptAdapter.downloadTriggerSelector), doc);
  assert.equal(scope.scoped, true);
  assert.equal(scope.excludedMarkers, 3);
  assert.equal(scope.roots.length, 0);
});

test("R79/item 1 buildScopeRootsJs: no visible controls gives empty scope", () => {
  const { doc } = makeConversation(chatgptAdapter, {
    historicalControls: [],
    currentControls: [],
    hiddenControls: ["Download hidden.csv"],
  });
  const scope = runPageJs(buildScopeRootsJs(markerSelectorFor(chatgptAdapter), chatgptAdapter.downloadTriggerSelector), doc);
  assert.equal(scope.scoped, true);
  assert.equal(scope.excludedMarkers, 3);
  assert.equal(scope.roots.length, 0);
});

for (const [name, adapter] of ADAPTERS) {
  test(`R79/item 1 ${name} download click JS: round-78 shape — 2 buttons in the latest turn click, history does not`, () => {
    const { doc, u2, historical, current } = makeConversation(adapter, {
      historicalControls: ["Download old.csv"],
      // The live round-78 evidence: both buttons aria "下载文件", visible,
      // in the latest turn; the old sibling-walk scope found zero of them.
      currentControls: ["下载文件", "下载文件"],
    });
    assert.equal(u2.nextElementSibling, null);
    const res = runPageJs(adapter.buildDownloadClickJs(null), doc);
    assert.equal(res.clicked, true);
    assert.equal(res.clickedCount, 2);
    assert.equal(res.matchedCount, 2);
    assert.equal(res.scoped, true);
    assert.equal(res.excludedCount, 1);
    assert.equal(historical[0].clicked, false);
    assert.equal(current[0].clicked, true);
    assert.equal(current[1].clicked, true);
  });

  test(`R79/item 1 ${name} download click JS: unnamed clicks the current turn's controls across both branches`, () => {
    const { doc, historical, current, currentUser } = makeConversation(adapter, {
      historicalControls: ["Download old.csv"],
      currentControls: ["Download new-a.csv", "Download new-b.csv"],
      currentUserControls: ["Download in-user.csv"],
    });
    const res = runPageJs(adapter.buildDownloadClickJs(null), doc);
    assert.equal(res.clicked, true);
    assert.equal(res.clickedCount, 3);
    assert.equal(res.matchedCount, 3);
    assert.equal(res.scoped, true);
    assert.equal(res.excludedCount, 1);
    assert.equal(historical[0].clicked, false);
    assert.equal(current[0].clicked, true);
    assert.equal(current[1].clicked, true);
    assert.equal(currentUser[0].clicked, true);
  });

  test(`R79/item 1 ${name} download click JS: named filters within the current turn only`, () => {
    const { doc, historical, current } = makeConversation(adapter, {
      historicalControls: ["Download report.csv"],
      currentControls: ["Download report.csv", "Download other.csv"],
    });
    const res = runPageJs(adapter.buildDownloadClickJs("report.csv"), doc);
    assert.equal(res.clicked, true);
    assert.equal(res.clickedCount, 1);
    assert.equal(res.matchedCount, 2);
    assert.equal(res.scoped, true);
    assert.equal(res.excludedCount, 1);
    assert.equal(historical[0].clicked, false);
    assert.equal(current[0].clicked, true);
    assert.equal(current[1].clicked, false);
  });

  test(`R79/item 1 ${name} download click JS: no markers falls back document-wide, scoped:false`, () => {
    const a = makeElement({ text: "Download a.csv", ariaLabel: "Download a.csv" });
    const b = makeElement({ text: "Download b.csv", ariaLabel: "Download b.csv" });
    const doc = {
      querySelectorAll: (selector) => (selector === adapter.downloadTriggerSelector ? [a, b] : []),
      querySelector: () => null,
    };
    const res = runPageJs(adapter.buildDownloadClickJs(null), doc);
    assert.equal(res.clicked, true);
    assert.equal(res.clickedCount, 2);
    assert.equal(res.matchedCount, 2);
    assert.equal(res.scoped, false);
    assert.equal(res.excludedCount, 0);
    assert.equal(a.clicked, true);
    assert.equal(b.clicked, true);
  });

  test(`R79/item 1 ${name} download click JS: current turn without controls fails closed, history not clicked`, () => {
    const { doc, historical } = makeConversation(adapter, {
      historicalControls: ["Download old.csv"],
      currentControls: [],
    });
    const res = runPageJs(adapter.buildDownloadClickJs(null), doc);
    assert.equal(res.clicked, false);
    assert.equal(res.reason, "download_control_not_found");
    assert.equal(res.matchedCount, 0);
    assert.equal(res.scoped, true);
    assert.equal(res.excludedCount, 1);
    assert.equal(historical[0].clicked, false);
  });
}

// ---------------------------------------------------------------------------
// Round 81, item 1 — the guard must collapse nested markers.
// Round 80 live evidence (dom-nesting-*.json + dom-probe-*.json): each
// user message is TWO NESTED markers (outer wrapper + inner content),
// so the round-79 guard ("another marker inside the LCA = historical")
// ALWAYS tripped and the scope was ALWAYS empty on the live DOM. The
// new guard (containment collapse, see download-scope.js) counts a
// marker as "another turn" only when it is NOT contained in the last
// marker's outermost marker ancestor. Both live shapes are covered
// below (pure-text turn with identical nested markers; attachment turn
// with attachment + text markers in one LCA), plus the still-required
// historical-turn guard case and the one-turn new-session shape.
// ---------------------------------------------------------------------------

test("R81/item 1 buildScopeRootsJs: nested markers — outer wrapper ancestor of last does not trip the guard", () => {
  const { doc, turn2, w2, u2 } = makeConversation(chatgptAdapter, {
    historicalControls: ["Download old.csv"],
    currentControls: ["Download new.csv"],
  });
  // The live facts the round-79 guard got wrong (round 80,
  // dom-nesting-new.json): the outer wrapper is a marker too, it
  // CONTAINS the last marker, and the two have identical text.
  assert.equal(u2.parentElement.parentElement, w2);
  assert.equal(u2.nextElementSibling, null);
  const scope = runPageJs(buildScopeRootsJs(markerSelectorFor(chatgptAdapter), chatgptAdapter.downloadTriggerSelector), doc);
  assert.equal(scope.scoped, true);
  assert.equal(scope.excludedMarkers, 3);
  assert.equal(scope.roots.length, 1);
  assert.equal(scope.roots[0], turn2);
});

test("R81/item 1 buildScopeRootsJs: attachment turn — attachment block + text block markers in one LCA do not trip the guard", () => {
  const { doc, turn2, w2, attachmentEl, u2 } = makeConversation(chatgptAdapter, {
    historicalControls: ["Download old.csv"],
    currentControls: ["Download new.csv"],
    attachment: true,
  });
  // The round-80 conv shape: the LCA holds the attachment block and
  // the same message's text block — one message, not two turns.
  assert.equal(attachmentEl.parentElement, w2);
  assert.equal(u2.parentElement.parentElement, w2);
  const scope = runPageJs(buildScopeRootsJs(markerSelectorFor(chatgptAdapter), chatgptAdapter.downloadTriggerSelector), doc);
  assert.equal(scope.scoped, true);
  assert.equal(scope.excludedMarkers, 4);
  assert.equal(scope.roots.length, 1);
  assert.equal(scope.roots[0], turn2);
});

test("R81/item 1 buildScopeRootsJs: nested markers — historical latest control STILL trips the guard", () => {
  const { doc } = makeConversation(chatgptAdapter, {
    historicalControls: ["Download old.csv"],
    currentControls: [],
  });
  const scope = runPageJs(buildScopeRootsJs(markerSelectorFor(chatgptAdapter), chatgptAdapter.downloadTriggerSelector), doc);
  assert.equal(scope.scoped, true);
  assert.equal(scope.excludedMarkers, 3);
  assert.equal(scope.roots.length, 0);
});

test("R81/item 1 buildScopeRootsJs: single-turn nested conversation — the round-80 new-session shape", () => {
  // One turn only: outer wrapper + inner content, identical text,
  // markerCount 2 — the exact round-80 new-session shape
  // (dom-probe-new.json). No earlier turn exists, so nothing can trip
  // the guard.
  const markerSelector = markerSelectorFor(chatgptAdapter);
  const triggerSelector = chatgptAdapter.downloadTriggerSelector;
  const opts = { markerSelector, triggerSelector };
  const list = makeElement({ text: "list", ...opts });
  const turn = attach(list, makeElement({ text: "turn", ...opts }));
  const userBranch = attach(turn, makeElement({ text: "user", ...opts }));
  const wrapper = attach(userBranch, makeElement({ text: "ask", marker: true, ...opts }));
  const wfull = attach(wrapper, makeElement({ text: "wfull", ...opts }));
  const inner = attach(wfull, makeElement({ text: "ask", marker: true, ...opts }));
  const asstBranch = attach(turn, makeElement({ text: "asst", ...opts }));
  attach(asstBranch, makeElement({ text: "下载文件", ariaLabel: "下载文件", control: true, ...opts }));
  const doc = { querySelectorAll: (selector) => list.querySelectorAll(selector), querySelector: () => null };
  assert.equal(inner.nextElementSibling, null);
  const scope = runPageJs(buildScopeRootsJs(markerSelector, triggerSelector), doc);
  assert.equal(scope.scoped, true);
  assert.equal(scope.excludedMarkers, 1);
  assert.equal(scope.roots.length, 1);
  assert.equal(scope.roots[0], turn);
});

for (const [name, adapter] of ADAPTERS) {
  test(`R81/item 1 ${name} download click JS: nested markers — round-80 new-session shape clicks the current turn only`, () => {
    const { doc, historical, current } = makeConversation(adapter, {
      historicalControls: ["Download old.csv"],
      currentControls: ["下载文件"],
    });
    const res = runPageJs(adapter.buildDownloadClickJs(null), doc);
    assert.equal(res.clicked, true);
    assert.equal(res.clickedCount, 1);
    assert.equal(res.matchedCount, 1);
    assert.equal(res.scoped, true);
    assert.equal(res.excludedCount, 1);
    assert.equal(historical[0].clicked, false);
    assert.equal(current[0].clicked, true);
  });

  test(`R81/item 1 ${name} download click JS: attachment turn — attachment + text markers do not exclude the current turn`, () => {
    const { doc, historical, current } = makeConversation(adapter, {
      historicalControls: ["Download old.csv"],
      currentControls: ["下载文件", "下载文件"],
      attachment: true,
    });
    const res = runPageJs(adapter.buildDownloadClickJs(null), doc);
    assert.equal(res.clicked, true);
    assert.equal(res.clickedCount, 2);
    assert.equal(res.matchedCount, 2);
    assert.equal(res.scoped, true);
    assert.equal(res.excludedCount, 1);
    assert.equal(historical[0].clicked, false);
    assert.equal(current[0].clicked, true);
    assert.equal(current[1].clicked, true);
  });

  test(`R81/item 1 ${name} download click JS: nested markers with historical latest control fails closed`, () => {
    const { doc, historical } = makeConversation(adapter, {
      historicalControls: ["Download old.csv"],
      currentControls: [],
    });
    const res = runPageJs(adapter.buildDownloadClickJs(null), doc);
    assert.equal(res.clicked, false);
    assert.equal(res.reason, "download_control_not_found");
    assert.equal(res.matchedCount, 0);
    assert.equal(res.scoped, true);
    assert.equal(res.excludedCount, 1);
    assert.equal(historical[0].clicked, false);
  });
}

// ---------------------------------------------------------------------------
// Item 2 — download-cancel detection.
// ---------------------------------------------------------------------------

function makeEventCdp({ clickedValue }) {
  const listeners = new Set();
  return {
    listeners,
    send: async (method) => {
      if (method === "Page.setDownloadBehavior") return {};
      if (method === "Runtime.evaluate") return { result: { value: clickedValue } };
      return {};
    },
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    offEvent(fn) { listeners.delete(fn); },
    emit(msg) { for (const fn of [...listeners]) fn(msg); },
  };
}

test("R77/item 2 createDownloadCancelWatcher: canceled fires only for a tracked guid", () => {
  const cdp = makeEventCdp({ clickedValue: { clicked: true, clickedCount: 1, matchedCount: 1 } });
  const watcher = createDownloadCancelWatcher(cdp);
  assert.equal(watcher.canceled, false);
  // A cancel for a guid never seen must not fail the wait (another tab).
  cdp.emit({ method: "Browser.downloadProgress", params: { guid: "other", state: "canceled" } });
  assert.equal(watcher.canceled, false);
  cdp.emit({ method: "Browser.downloadWillBegin", params: { guid: "g1" } });
  cdp.emit({ method: "Browser.downloadProgress", params: { guid: "g1", state: "inProgress", receivedBytes: 9145, totalBytes: 9145 } });
  assert.equal(watcher.canceled, false);
  cdp.emit({ method: "Browser.downloadProgress", params: { guid: "g1", state: "canceled" } });
  assert.equal(watcher.canceled, true);
  assert.equal(watcher.canceledGuid, "g1");
  assert.equal(watcher.isCanceled(), true);
  watcher.dispose();
  assert.equal(cdp.listeners.size, 0);
});

test("R77/item 2 createDownloadCancelWatcher: completed untracks, so a later cancel is ignored", () => {
  const cdp = makeEventCdp({ clickedValue: { clicked: true, clickedCount: 1, matchedCount: 1 } });
  const watcher = createDownloadCancelWatcher(cdp);
  cdp.emit({ method: "Browser.downloadWillBegin", params: { guid: "g2" } });
  cdp.emit({ method: "Browser.downloadProgress", params: { guid: "g2", state: "completed" } });
  cdp.emit({ method: "Browser.downloadProgress", params: { guid: "g2", state: "canceled" } });
  assert.equal(watcher.canceled, false);
  watcher.dispose();
});

test("R77/item 2 createDownloadCancelWatcher: a client without onEvent yields a no-op watcher", () => {
  const watcher = createDownloadCancelWatcher({ send: async () => ({}) });
  assert.equal(watcher.canceled, false);
  assert.equal(watcher.isCanceled(), false);
  watcher.dispose();
});

test("R77/item 2 waitForDownloadedFile: isCanceled fails fast with DOWNLOAD_CANCELED, not the full timeout", async () => {
  let fakeNow = 1000;
  let sleeps = 0;
  let cancelCalls = 0;
  await assert.rejects(
    () => waitForDownloadedFile("/tmp/wfa-r77-no-dir", {
      timeoutMs: 5000,
      pollIntervalMs: 250,
      sleep: async () => { sleeps += 1; fakeNow += 250; },
      now: () => fakeNow,
      readdir: async () => [],
      stat: async () => { throw new Error("no such file"); },
      isCanceled: () => { cancelCalls += 1; return cancelCalls >= 2; },
    }),
    (err) => err?.code === "DOWNLOAD_CANCELED",
  );
  assert.equal(sleeps, 1);
  assert.ok(fakeNow - 1000 < 5000, "must fail fast instead of burning the timeout");
});

test("R77/item 2 waitForDownloadedFile: a file that lands before the cancel still wins", async () => {
  let fakeNow = 1000;
  let cancelCalls = 0;
  const found = await waitForDownloadedFile("/tmp/wfa-r77-dl", {
    timeoutMs: 5000,
    pollIntervalMs: 250,
    sleep: async () => { fakeNow += 250; },
    now: () => fakeNow,
    readdir: async () => ["a.csv"],
    stat: async () => ({ isFile: () => true, size: 10, mtimeMs: 5 }),
    isCanceled: () => { cancelCalls += 1; return cancelCalls >= 2; },
  });
  assert.equal(found.fileName, "a.csv");
  assert.equal(found.sizeBytes, 10);
});

async function withTempDir(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-r77-downloads-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("R77/item 2 downloadAllFromProvider: partial cancel throws DOWNLOAD_CANCELED with the landed records", async () => {
  await withTempDir(async (dir) => {
    const downloadDir = path.join(dir, "dl");
    const cdp = makeEventCdp({ clickedValue: { clicked: true, clickedCount: 2, matchedCount: 2 } });
    let fakeNow = 1000;
    let sleeps = 0;
    const sleep = async () => {
      sleeps += 1;
      fakeNow += 250;
      if (sleeps === 1) {
        await writeFile(path.join(downloadDir, "a.csv"), Buffer.from("first file", "utf8"));
        cdp.emit({ method: "Browser.downloadWillBegin", params: { guid: "g1" } });
      }
      if (sleeps === 2) {
        cdp.emit({ method: "Browser.downloadProgress", params: { guid: "g1", state: "canceled" } });
      }
    };
    await assert.rejects(
      () => downloadAllFromProvider(cdp, "sess-1", geminiAdapter, {
        downloadDir, timeoutMs: 5000, pollIntervalMs: 50, sleep, now: () => fakeNow,
      }),
      (err) => {
        assert.equal(err?.code, "DOWNLOAD_CANCELED");
        assert.equal(err?.details?.expectedCount, 2);
        assert.equal(err?.details?.capturedCount, 1);
        assert.deepEqual(err.details.records.map((r) => r.fileName), ["a.csv"]);
        return true;
      },
    );
    assert.equal(cdp.listeners.size, 0, "the watcher is disposed after the capture");
  });
});

test("R77/item 2 downloadFromProvider: cancel with nothing landed throws DOWNLOAD_CANCELED", async () => {
  await withTempDir(async (dir) => {
    const downloadDir = path.join(dir, "dl");
    const cdp = makeEventCdp({ clickedValue: { clicked: true, clickedCount: 1, matchedCount: 1 } });
    let fakeNow = 1000;
    let sleeps = 0;
    const sleep = async () => {
      sleeps += 1;
      fakeNow += 250;
      if (sleeps === 1) {
        cdp.emit({ method: "Browser.downloadWillBegin", params: { guid: "g9" } });
        cdp.emit({ method: "Browser.downloadProgress", params: { guid: "g9", state: "canceled" } });
      }
    };
    await assert.rejects(
      () => downloadFromProvider(cdp, "sess-1", chatgptAdapter, {
        downloadDir, timeoutMs: 5000, pollIntervalMs: 50, sleep, now: () => fakeNow,
      }),
      (err) => err?.code === "DOWNLOAD_CANCELED",
    );
    assert.ok(fakeNow - 1000 < 5000, "must fail fast instead of burning the timeout");
    assert.equal(cdp.listeners.size, 0, "the watcher is disposed after the capture");
  });
});

// ---------------------------------------------------------------------------
// Item 2 (cdp.js) — the event stream carries browser-level events.
// ---------------------------------------------------------------------------

class MockWebSocket extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
    this.readyState = 1; // OPEN
    this.sentMessages = [];
  }

  send(data) {
    this.sentMessages.push(data);
  }

  close() {
    this.readyState = 3; // CLOSED
    this.emit("close");
  }

  simulateMessage(msgObj) {
    this.emit("message", { data: JSON.stringify(msgObj) });
  }
}

test("R77/item 2 connectCdp: onEvent receives method-only messages; id messages still resolve sends only", async () => {
  let createdWs = null;
  const mockFactory = class extends MockWebSocket {
    constructor(url) {
      super(url);
      createdWs = this;
    }
  };
  const client = await connectCdp("ws://127.0.0.1:9222/devtools/browser/test", {
    wsClass: mockFactory,
    sendTimeoutMs: 1000,
  });
  const seen = [];
  const throwing = () => { throw new Error("listener boom"); };
  client.onEvent(throwing);
  const off = client.onEvent((msg) => seen.push(msg));
  createdWs.simulateMessage({ method: "Browser.downloadProgress", params: { guid: "g1", state: "canceled" } });
  assert.equal(seen.length, 1, "a throwing listener must not break routing for the others");
  assert.equal(seen[0].method, "Browser.downloadProgress");
  assert.equal(seen[0].params.guid, "g1");
  // An id-bearing message is a command reply, not an event.
  const cmd = client.send("Page.enable", {}, undefined, { timeoutMs: 500 });
  createdWs.simulateMessage({ id: 1, result: { ok: true } });
  assert.deepEqual(await cmd, { ok: true });
  assert.equal(seen.length, 1);
  off();
  client.offEvent(throwing);
  createdWs.simulateMessage({ method: "Browser.downloadWillBegin", params: { guid: "g2" } });
  assert.equal(seen.length, 1, "offEvent/unsubscribe must stop delivery");
  client.close();
});

// ---------------------------------------------------------------------------
// Item 3 — human CLI output prints downloads[].
// ---------------------------------------------------------------------------

function createMockStream() {
  let content = "";
  return {
    write: (chunk) => { content += chunk; return true; },
    get output() { return content; },
  };
}

function mockBrokerDeps(turnResult) {
  const record = { instanceId: "mock-inst", pid: 5000, port: 9444, host: "127.0.0.1", token: "tok" };
  return {
    ensureBroker: async () => record,
    createTurn: async () => ({ status: 202, json: { id: "mock-turn-1" } }),
    waitForTurn: async () => turnResult,
  };
}

const R77_DOWNLOADS = [
  { fileName: "a.csv", path: "/tmp/dl/a.csv", sizeBytes: 3, sha256: "a".repeat(64), provider: "chatgpt", downloadedAt: "2026-11-30T00:00:00.000Z" },
  { fileName: "b.csv", path: "/tmp/dl/b.csv", sizeBytes: 4, sha256: "b".repeat(64), provider: "chatgpt", downloadedAt: "2026-11-30T00:00:00.000Z" },
];

function completedTurn(downloads) {
  return {
    id: "mock-turn-1",
    state: "completed",
    provider: "chatgpt",
    text: "answer with files",
    reason: "completed",
    ...(downloads ? { downloads } : {}),
    sendCommittedAt: Date.now(),
    startedAt: new Date(Date.now() - 2500).toISOString(),
    finishedAt: new Date().toISOString(),
  };
}

test.beforeEach(() => resetStaggerQueues());

test("R77/item 3 CLI: cdp ask human output prints downloads[] (plain branch)", async (t) => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "wfa-r77-downloads-cli-"));
  t.after(async () => { await rm(tmpHome, { recursive: true, force: true }); });
  const stdout = createMockStream();
  const stderr = createMockStream();
  const res = await runCdpCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "Test prompt", "--no-stage"],
    { stdout, stderr, home: tmpHome, ...mockBrokerDeps(completedTurn(R77_DOWNLOADS)) },
  );
  assert.equal(res.code, 0);
  assert.match(stdout.output, /\[cdp\] downloads:/);
  assert.match(stdout.output, /- a\.csv \(3 bytes\) — \/tmp\/dl\/a\.csv/);
  assert.match(stdout.output, /- b\.csv \(4 bytes\) — \/tmp\/dl\/b\.csv/);
});

test("R77/item 3 CLI: cdp ask human output prints nothing when the turn carries no downloads", async (t) => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "wfa-r77-downloads-cli-"));
  t.after(async () => { await rm(tmpHome, { recursive: true, force: true }); });
  const stdout = createMockStream();
  const stderr = createMockStream();
  const res = await runCdpCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "Test prompt", "--no-stage"],
    { stdout, stderr, home: tmpHome, ...mockBrokerDeps(completedTurn(null)) },
  );
  assert.equal(res.code, 0);
  assert.doesNotMatch(stdout.output, /downloads:/);
});

test("R77/item 3 CLI: broker ask --wait human output prints downloads[]", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };
  let pollCount = 0;
  const res = await runBrokerCommand(["ask", "--provider", "chatgpt", "--prompt", "Explain quantum computing", "--wait"], {
    stdout,
    stderr,
    ensureBroker: async () => mockRecord,
    createTurn: async () => ({ status: 202, json: { id: "turn-wait-1", state: "accepted" } }),
    getTurn: async (rec, id) => {
      pollCount += 1;
      if (pollCount === 1) {
        return { status: 200, json: { id, state: "running" } };
      }
      return { status: 200, json: { id, state: "completed", text: "Quantum computing is...", downloads: R77_DOWNLOADS } };
    },
    sleep: async () => {},
  });
  assert.equal(res.code, 0);
  assert.match(stdout.output, /Quantum computing is\.\.\./);
  assert.match(stdout.output, /\[broker\] downloads:/);
  assert.match(stdout.output, /- a\.csv \(3 bytes\) — \/tmp\/dl\/a\.csv/);
  assert.ok(pollCount >= 2);
});

test("R77/item 3 CLI: broker ask --wait prints nothing when the turn carries no downloads", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };
  const res = await runBrokerCommand(["ask", "--provider", "chatgpt", "--prompt", "Hello", "--wait"], {
    stdout,
    stderr,
    ensureBroker: async () => mockRecord,
    createTurn: async () => ({ status: 202, json: { id: "turn-wait-2", state: "accepted" } }),
    getTurn: async (rec, id) => ({ status: 200, json: { id, state: "completed", text: "Hi." } }),
    sleep: async () => {},
  });
  assert.equal(res.code, 0);
  assert.equal(stdout.output, "Hi.\n");
  assert.doesNotMatch(stdout.output, /downloads:/);
});

// ---------------------------------------------------------------------------
// Item 4 — `wfa cdp download`.
// ---------------------------------------------------------------------------

function downloadHarness({ downloadAllStub, waitForEditorStub, probeValues } = {}) {
  const closedTargets = [];
  let cdpClosed = false;
  let openedUrl = null;
  let connectedPort = null;
  let evaluateCalls = 0;
  // Round 83: the hydration probe reads Runtime.evaluate. Scripted
  // probe states, consumed in order (the last repeats); the default is
  // an already-hydrated page so the pre-round-83 tests run unchanged.
  const probes = Array.isArray(probeValues) && probeValues.length
    ? probeValues
    : [{ markers: 2, controls: 1, bodyLength: 100, readyState: "complete" }];
  let probeIndex = 0;
  const fakeCdp = {
    send: async (method, params) => {
      if (method === "Target.closeTarget") closedTargets.push(params.targetId);
      if (method === "Runtime.evaluate") {
        evaluateCalls += 1;
        const value = probes[Math.min(probeIndex, probes.length - 1)];
        probeIndex += 1;
        return { result: { value } };
      }
      return {};
    },
    close: () => { cdpClosed = true; },
    onEvent: () => () => {},
  };
  const driver = {
    openTab: async (cdpArg, urlArg) => { openedUrl = urlArg; return { targetId: "t-1", sessionId: "s-1" }; },
    waitForEditor: waitForEditorStub || (async () => ({})),
  };
  const deps = {
    recoverBrowser: async () => ({ action: "OK", chrome: { port: 9222 } }),
    connectCdp: async (port) => { connectedPort = port; return fakeCdp; },
    driver,
    downloadAllFromProvider: downloadAllStub || (async () => R77_DOWNLOADS),
  };
  return {
    deps,
    closedTargets,
    get cdpClosed() { return cdpClosed; },
    get openedUrl() { return openedUrl; },
    get connectedPort() { return connectedPort; },
    get evaluateCalls() { return evaluateCalls; },
  };
}

test("R77/item 4 runCdpDownload: opens the existing conversation, captures, closes the tab", async () => {
  const h = downloadHarness();
  const result = await runCdpDownload({
    url: "https://chatgpt.com/c/abc",
    home: "/tmp/wfa-r77-home",
    deps: h.deps,
  });
  assert.equal(result.status, "completed");
  assert.equal(result.provider, "chatgpt");
  assert.equal(result.conversationUrl, "https://chatgpt.com/c/abc");
  assert.deepEqual(result.downloads, R77_DOWNLOADS);
  assert.equal(result.downloadError, null);
  assert.equal(h.connectedPort, 9222);
  assert.equal(h.openedUrl, "https://chatgpt.com/c/abc");
  assert.deepEqual(h.closedTargets, ["t-1"]);
  assert.equal(h.cdpClosed, true);
});

test("R77/item 4 runCdpDownload: logged-out page returns needs_human/login_required, tab still closed", async () => {
  const h = downloadHarness({
    waitForEditorStub: async () => { throw new WfaError("LOGIN_REQUIRED", "login required"); },
  });
  const result = await runCdpDownload({
    url: "https://chatgpt.com/c/abc",
    home: "/tmp/wfa-r77-home",
    deps: h.deps,
  });
  assert.equal(result.status, "needs_human");
  assert.equal(result.reason, "login_required");
  assert.deepEqual(result.downloads, []);
  assert.deepEqual(h.closedTargets, ["t-1"]);
  assert.equal(h.cdpClosed, true);
});

test("R77/item 4 runCdpDownload: zero landed files is failed with the capture code as reason", async () => {
  const h = downloadHarness({
    downloadAllStub: async () => { throw new WfaError("DOWNLOAD_TIMEOUT", "No download appeared"); },
  });
  const result = await runCdpDownload({
    url: "https://chatgpt.com/c/abc",
    home: "/tmp/wfa-r77-home",
    deps: h.deps,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "download_timeout");
  assert.equal(result.downloadError.code, "DOWNLOAD_TIMEOUT");
  assert.deepEqual(result.downloads, []);
});

test("R77/item 4 runCdpDownload: partial capture is completed with the landed records + downloadError", async () => {
  const partial = [R77_DOWNLOADS[0]];
  const err = new WfaError("DOWNLOAD_CANCELED", "Download canceled by the browser");
  err.details = { records: partial, expectedCount: 2, capturedCount: 1 };
  const h = downloadHarness({ downloadAllStub: async () => { throw err; } });
  const result = await runCdpDownload({
    url: "https://chatgpt.com/c/abc",
    home: "/tmp/wfa-r77-home",
    deps: h.deps,
  });
  assert.equal(result.status, "completed");
  assert.deepEqual(result.downloads, partial);
  assert.equal(result.downloadError.code, "DOWNLOAD_CANCELED");
});

test("R77/item 4 runCdpDownload: provider mismatch with the URL host is INVALID_ARGUMENT", async () => {
  const h = downloadHarness();
  await assert.rejects(
    () => runCdpDownload({ url: "https://chatgpt.com/c/abc", provider: "claude", home: "/tmp/wfa-r77-home", deps: h.deps }),
    (err) => err?.code === "INVALID_ARGUMENT",
  );
  await assert.rejects(
    () => runCdpDownload({ url: "https://example.com/c/abc", home: "/tmp/wfa-r77-home", deps: h.deps }),
    (err) => err?.code === "INVALID_ARGUMENT",
  );
  await assert.rejects(
    () => runCdpDownload({ home: "/tmp/wfa-r77-home", deps: h.deps }),
    (err) => err?.code === "INVALID_ARGUMENT",
  );
});

test("R77/item 4 runCdpDownload: recovery-required returns needs_human; missing port returns failed", async () => {
  const h = downloadHarness();
  h.deps.recoverBrowser = async () => ({ action: "RECOVERY_REQUIRED", reason: "chrome_restart_needed", evidence: null });
  const needsHuman = await runCdpDownload({ url: "https://chatgpt.com/c/abc", home: "/tmp/wfa-r77-home", deps: h.deps });
  assert.equal(needsHuman.status, "needs_human");
  assert.equal(needsHuman.reason, "chrome_restart_needed");

  const h2 = downloadHarness();
  h2.deps.recoverBrowser = async () => ({ action: "OK", chrome: null, reason: "chrome_port_missing" });
  const failed = await runCdpDownload({ url: "https://chatgpt.com/c/abc", home: "/tmp/wfa-r77-home", deps: h2.deps });
  assert.equal(failed.status, "failed");
  assert.equal(failed.reason, "chrome_port_missing");
});

test("R77/item 4 CLI: cdp download prints the captured files, human and --json", async (t) => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "wfa-r77-download-cli-"));
  t.after(async () => { await rm(tmpHome, { recursive: true, force: true }); });
  const stdout = createMockStream();
  const stderr = createMockStream();
  let capturedArgs = null;
  const runCdpDownloadStub = async (args) => {
    capturedArgs = args;
    return { status: "completed", provider: "chatgpt", conversationUrl: args.url, downloads: R77_DOWNLOADS, downloadError: null, elapsedMs: 5 };
  };
  const res = await runCdpCommand(
    ["download", "--url", "https://chatgpt.com/c/abc"],
    { stdout, stderr, home: tmpHome, runCdpDownload: runCdpDownloadStub },
  );
  assert.equal(res.code, 0);
  assert.equal(capturedArgs.url, "https://chatgpt.com/c/abc");
  assert.equal(capturedArgs.provider, undefined, "the provider is inferred from the URL host when omitted");
  assert.equal(capturedArgs.downloadDir, undefined, "no --download-dir means the engine default applies");
  assert.match(stdout.output, /\[download\] status=completed provider=chatgpt/);
  assert.match(stdout.output, /\[download\] downloads:/);
  assert.match(stdout.output, /- a\.csv \(3 bytes\) — \/tmp\/dl\/a\.csv/);

  const stdoutJson = createMockStream();
  const resJson = await runCdpCommand(
    ["download", "--url", "https://chatgpt.com/c/abc", "--json"],
    { stdout: stdoutJson, stderr, home: tmpHome, runCdpDownload: runCdpDownloadStub },
  );
  assert.equal(resJson.code, 0);
  assert.deepEqual(JSON.parse(stdoutJson.output).downloads, R77_DOWNLOADS);
});

test("R77/item 4 CLI: cdp download without --url is INVALID_ARGUMENT; help lists the subcommand", async (t) => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "wfa-r77-download-cli-"));
  t.after(async () => { await rm(tmpHome, { recursive: true, force: true }); });
  const stdout = createMockStream();
  const stderr = createMockStream();
  const res = await runCdpCommand(["download"], { stdout, stderr, home: tmpHome });
  assert.equal(res.code, 1);
  assert.match(stderr.output, /INVALID_ARGUMENT/);
  assert.match(stderr.output, /--url/);

  const helpOut = createMockStream();
  const helpRes = await runCdpCommand(["--help"], { stdout: helpOut, stderr });
  assert.equal(helpRes.code, 0);
  assert.match(helpOut.output, /wfa cdp download --url <conversation-url>/);
});

// ---------------------------------------------------------------------------
// Round 83 — hydration wait for `wfa cdp download`.
// Round 82 failed on timing, not scope: the command looked the controls
// up ~3.4 s after opening the tab, but render-timing.json shows the
// page only renders markers/controls at ~6 s (3 s: markers 0, controls
// 0, body 56; 6 s: markers 4, controls 2, body 482). The probe states
// below replay those live numbers. The ask path needs no such wait —
// the turn itself takes ~27–35 s, so the page has long since hydrated
// by capture time.
// ---------------------------------------------------------------------------

const R83_NOT_READY = { markers: 0, controls: 0, bodyLength: 56, readyState: "interactive" };
const R83_READY = { markers: 4, controls: 2, bodyLength: 482, readyState: "complete" };

function makeProbeCdp(script, { throwFirst = false, throwAt = [] } = {}) {
  let calls = 0;
  return {
    get calls() { return calls; },
    send: async (method) => {
      if (method !== "Runtime.evaluate") return {};
      calls += 1;
      if ((throwFirst && calls === 1) || throwAt.includes(calls)) throw new Error("no main world yet");
      const value = script[Math.min(calls - 1, script.length - 1)];
      return { result: { value } };
    },
  };
}

test("R83/item 1 waitForDownloadHydration: delayed hydration waits and succeeds (round-82 render timing)", async () => {
  const cdp = makeProbeCdp([R83_NOT_READY, R83_NOT_READY, R83_READY]);
  let fakeNow = 1000;
  const state = await waitForDownloadHydration(cdp, "s-1", chatgptAdapter, {
    timeoutMs: 60000,
    pollIntervalMs: 250,
    sleep: async () => { fakeNow += 250; },
    now: () => fakeNow,
  });
  assert.equal(state.markers, 4);
  assert.equal(state.controls, 2);
  assert.equal(state.bodyLength, 482);
  assert.equal(state.waitedMs, 500);
  assert.equal(cdp.calls, 3);
});

test("R83/item 1 waitForDownloadHydration: a page that never renders fails diagnosably as DOWNLOAD_HYDRATION_TIMEOUT", async () => {
  const cdp = makeProbeCdp([R83_NOT_READY]);
  let fakeNow = 1000;
  await assert.rejects(
    () => waitForDownloadHydration(cdp, "s-1", chatgptAdapter, {
      timeoutMs: 500,
      pollIntervalMs: 250,
      sleep: async () => { fakeNow += 250; },
      now: () => fakeNow,
    }),
    (err) => {
      assert.equal(err?.code, "DOWNLOAD_HYDRATION_TIMEOUT");
      assert.doesNotMatch(err?.message || "", /DOWNLOAD_CONTROL_NOT_FOUND/);
      assert.match(err?.message || "", /did not render within 500ms/);
      assert.equal(err?.details?.markers, 0);
      assert.equal(err?.details?.controls, 0);
      assert.equal(err?.details?.bodyLength, 56);
      return true;
    },
  );
  assert.equal(cdp.calls, 3);
});

test("R83/item 1 waitForDownloadHydration: controls alone count as hydrated (marker selector missed)", async () => {
  const cdp = makeProbeCdp([{ markers: 0, controls: 1, bodyLength: 300, readyState: "complete" }]);
  let fakeNow = 1000;
  const state = await waitForDownloadHydration(cdp, "s-1", chatgptAdapter, {
    timeoutMs: 60000,
    pollIntervalMs: 250,
    sleep: async () => { fakeNow += 250; },
    now: () => fakeNow,
  });
  assert.equal(state.controls, 1);
  assert.equal(state.waitedMs, 0);
  assert.equal(cdp.calls, 1);
});

test("R83/item 1 waitForDownloadHydration: a failed evaluate is not-ready, not a failure", async () => {
  const cdp = makeProbeCdp([R83_READY], { throwFirst: true });
  let fakeNow = 1000;
  const state = await waitForDownloadHydration(cdp, "s-1", chatgptAdapter, {
    timeoutMs: 60000,
    pollIntervalMs: 250,
    sleep: async () => { fakeNow += 250; },
    now: () => fakeNow,
  });
  assert.equal(state.markers, 4);
  assert.equal(cdp.calls, 2);
});

test("R83/item 1 waitForDownloadHydration: an adapter without a marker selector hydrates on controls alone", async () => {
  const bareAdapter = { id: "chatgpt", downloadTriggerSelector: chatgptAdapter.downloadTriggerSelector };
  const cdp = makeProbeCdp([{ markers: 0, controls: 1, bodyLength: 300, readyState: "complete" }]);
  let fakeNow = 1000;
  const state = await waitForDownloadHydration(cdp, "s-1", bareAdapter, {
    timeoutMs: 60000,
    pollIntervalMs: 250,
    sleep: async () => { fakeNow += 250; },
    now: () => fakeNow,
  });
  assert.equal(state.controls, 1);
  assert.equal(cdp.calls, 1);
});

test("R83/item 1 buildDownloadHydrationProbeJs: counts markers and visible controls on the nested mock shape", () => {
  for (const [name, adapter] of ADAPTERS) {
    const conv = makeConversation(adapter, { historicalControls: ["下载文件"], currentControls: ["下载文件"] });
    const doc = { ...conv.doc, body: { innerText: "turn text" }, readyState: "complete" };
    const state = runPageJs(buildDownloadHydrationProbeJs(adapter), doc);
    assert.ok(state.markers > 0, `${name}: the nested mock has markers`);
    // The probe is a readiness signal, not scoped: it counts every
    // visible control on the page (history + current turn alike).
    assert.equal(state.controls, 2, `${name}: both turns' visible controls count`);
    assert.equal(state.bodyLength, 9, `${name}: body text is measured`);
    assert.equal(state.readyState, "complete");
  }
});

test("R83/item 1 buildDownloadHydrationProbeJs: an unrendered page reports zeros (round-82 3 s sample)", () => {
  const empty = { querySelectorAll: () => [], body: { innerText: "" }, readyState: "interactive" };
  const state = runPageJs(buildDownloadHydrationProbeJs(chatgptAdapter), empty);
  assert.equal(state.markers, 0);
  assert.equal(state.controls, 0);
  assert.equal(state.bodyLength, 0);
  assert.equal(state.readyState, "interactive");
});

test("R83/item 1 runCdpDownload: delayed hydration waits, then captures (round-82 timing)", async () => {
  const h = downloadHarness({ probeValues: [R83_NOT_READY, R83_NOT_READY, R83_READY] });
  const result = await runCdpDownload({
    url: "https://chatgpt.com/c/abc",
    home: "/tmp/wfa-r77-home",
    deps: h.deps,
  });
  assert.equal(result.status, "completed");
  assert.deepEqual(result.downloads, R77_DOWNLOADS);
  assert.equal(result.evidence.hydration.markers, 4);
  assert.equal(result.evidence.hydration.controls, 2);
  assert.equal(h.evaluateCalls, 3, "the hydration probe ran three times before the capture");
});

test("R83/item 1 runCdpDownload: a page that never hydrates fails diagnosably and never attempts the capture", async () => {
  let captureCalled = false;
  const h = downloadHarness({
    probeValues: [R83_NOT_READY],
    downloadAllStub: async () => { captureCalled = true; return R77_DOWNLOADS; },
  });
  const result = await runCdpDownload({
    url: "https://chatgpt.com/c/abc",
    home: "/tmp/wfa-r77-home",
    timeoutMs: 400,
    deps: h.deps,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "download_hydration_timeout");
  assert.equal(result.downloadError.code, "DOWNLOAD_HYDRATION_TIMEOUT");
  assert.doesNotMatch(result.downloadError.message, /DOWNLOAD_CONTROL_NOT_FOUND/);
  assert.equal(result.evidence.hydration.markers, 0);
  assert.equal(result.evidence.hydration.controls, 0);
  assert.deepEqual(result.downloads, []);
  assert.equal(captureCalled, false, "the click hook must never run on an unrendered page");
});

test("R83/item 1 runCdpDownload: a hydrated page with no files still reports the hydration evidence", async () => {
  const h = downloadHarness({
    downloadAllStub: async () => { throw new WfaError("DOWNLOAD_TIMEOUT", "No download appeared"); },
  });
  const result = await runCdpDownload({
    url: "https://chatgpt.com/c/abc",
    home: "/tmp/wfa-r77-home",
    deps: h.deps,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "download_timeout");
  // The page WAS hydrated, so DOWNLOAD_TIMEOUT is the honest code here
  // — the hydration evidence is what distinguishes it from the
  // round-82 failure (a page that never rendered at all).
  assert.equal(result.evidence.hydration.markers, 2);
  assert.equal(result.evidence.hydration.controls, 1);
});

// ---------------------------------------------------------------------------
// Round 85 (F4) — the round-83 predicate was "markers > 0 OR controls
// > 0", but markers render FIRST: round 84's render-timing-2turn.txt
// shows 3 s — markers 4, controls 0, body 276 — and 6 s — markers 4,
// controls 2, body 508. The wait saw markers 4 at 459 ms, judged
// hydrated, and looked the controls up immediately — controls 0. The
// warm-cache session succeeded only because controls were already 6
// at 1,520 ms. The corrected rule: controls > 0 is ready; markers > 0
// with markers + bodyLength unchanged across 8 consecutive polls
// (2 s) and controls still 0 is settled — the page rendered, there
// are no controls, so the wait returns and the click lookup fails
// honestly as DOWNLOAD_CONTROL_NOT_FOUND, never a hydration timeout.
// The probe states below replay the round-84 live numbers.
// ---------------------------------------------------------------------------

// Round-84 cold cache, replayed: unrendered, then markers first with
// a still-growing body, then the controls at ~6 s.
const R85_DELAYED_CONTROLS = [
  { markers: 0, controls: 0, bodyLength: 56, readyState: "interactive" },
  { markers: 4, controls: 0, bodyLength: 276, readyState: "interactive" },
  { markers: 4, controls: 0, bodyLength: 380, readyState: "interactive" },
  { markers: 4, controls: 0, bodyLength: 508, readyState: "complete" },
  { markers: 4, controls: 2, bodyLength: 508, readyState: "complete" },
];
// Round-84 warm cache (dl-conv.json), replayed verbatim — including
// readyState "interactive", which must NOT gate readiness.
const R85_WARM_CACHE = { markers: 8, controls: 6, bodyLength: 1607, readyState: "interactive" };
// A conversation that rendered but genuinely has no downloadable
// files: markers present, body settled, controls 0.
const R85_NO_CONTROLS = { markers: 4, controls: 0, bodyLength: 508, readyState: "complete" };

test("R85/item 1 waitForDownloadHydration: delayed controls — markers early, controls late (round-84 cold cache)", async () => {
  const cdp = makeProbeCdp(R85_DELAYED_CONTROLS);
  let fakeNow = 1000;
  const state = await waitForDownloadHydration(cdp, "s-1", chatgptAdapter, {
    timeoutMs: 60000,
    pollIntervalMs: 250,
    sleep: async () => { fakeNow += 250; },
    now: () => fakeNow,
  });
  // The round-83 predicate returned at the second probe (markers 4)
  // with controls 0 — the wait must NOT settle on markers alone.
  assert.equal(state.markers, 4);
  assert.equal(state.controls, 2, "the wait holds until the controls render");
  assert.equal(state.bodyLength, 508);
  assert.equal(state.waitedMs, 1000, "four sleeps: the body kept growing, so no settle fired");
  assert.equal(cdp.calls, 5);
});

test("R85/item 1 waitForDownloadHydration: genuinely no controls — markers + body stable settles, does NOT time out", async () => {
  const cdp = makeProbeCdp([R85_NO_CONTROLS]);
  let fakeNow = 1000;
  const state = await waitForDownloadHydration(cdp, "s-1", chatgptAdapter, {
    timeoutMs: 60000,
    pollIntervalMs: 250,
    sleep: async () => { fakeNow += 250; },
    now: () => fakeNow,
  });
  // Returns (never throws): 1 baseline probe + 8 stable polls.
  assert.equal(state.markers, 4);
  assert.equal(state.controls, 0);
  assert.equal(state.bodyLength, 508);
  assert.equal(state.waitedMs, 2000, "settles in 2 s, far inside the 60 s budget");
  assert.equal(cdp.calls, 9);
});

test("R85/item 1 waitForDownloadHydration: warm cache — controls already present returns on the first probe", async () => {
  const cdp = makeProbeCdp([R85_WARM_CACHE]);
  let fakeNow = 1000;
  const state = await waitForDownloadHydration(cdp, "s-1", chatgptAdapter, {
    timeoutMs: 60000,
    pollIntervalMs: 250,
    sleep: async () => { fakeNow += 250; },
    now: () => fakeNow,
  });
  assert.equal(state.markers, 8);
  assert.equal(state.controls, 6);
  assert.equal(state.waitedMs, 0);
  assert.equal(cdp.calls, 1);
});

test("R85/item 1 waitForDownloadHydration: a failed evaluate resets the stable run", async () => {
  const cdp = makeProbeCdp([R85_NO_CONTROLS], { throwAt: [3] });
  let fakeNow = 1000;
  const state = await waitForDownloadHydration(cdp, "s-1", chatgptAdapter, {
    timeoutMs: 60000,
    pollIntervalMs: 250,
    sleep: async () => { fakeNow += 250; },
    now: () => fakeNow,
  });
  // Calls 1–2 build one stable poll; call 3 throws and resets it, so
  // the settle needs 8 stable polls AFTER the throw: 11 calls, 10
  // sleeps. Without the reset it would settle at call 10 (2,250 ms).
  assert.equal(state.controls, 0);
  assert.equal(state.waitedMs, 2500);
  assert.equal(cdp.calls, 11);
});

test("R85/item 1 runCdpDownload: delayed controls wait, then capture (round-84 cold cache)", async () => {
  const h = downloadHarness({ probeValues: R85_DELAYED_CONTROLS });
  const result = await runCdpDownload({
    url: "https://chatgpt.com/c/abc",
    home: "/tmp/wfa-r77-home",
    deps: h.deps,
  });
  assert.equal(result.status, "completed");
  assert.deepEqual(result.downloads, R77_DOWNLOADS);
  assert.equal(result.evidence.hydration.markers, 4);
  assert.equal(result.evidence.hydration.controls, 2);
  // The round-83 predicate returned after 2 probes (markers 4); the
  // corrected one waits for the controls: 5 probes.
  assert.equal(h.evaluateCalls, 5);
});

test("R85/item 1 runCdpDownload: settled with no controls is DOWNLOAD_CONTROL_NOT_FOUND, not a hydration timeout", async () => {
  const h = downloadHarness({
    probeValues: [R85_NO_CONTROLS],
    downloadAllStub: async () => {
      throw new WfaError("DOWNLOAD_CONTROL_NOT_FOUND", "No download control found for chatgpt: download_control_not_found");
    },
  });
  const result = await runCdpDownload({
    url: "https://chatgpt.com/c/abc",
    home: "/tmp/wfa-r77-home",
    deps: h.deps,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "download_control_not_found");
  assert.equal(result.downloadError.code, "DOWNLOAD_CONTROL_NOT_FOUND");
  assert.doesNotMatch(result.downloadError.message, /HYDRATION_TIMEOUT/);
  // The hydration evidence is what distinguishes this from the
  // round-82/84 failures: the page rendered (markers 4, settled) and
  // there simply are no controls.
  assert.equal(result.evidence.hydration.markers, 4);
  assert.equal(result.evidence.hydration.controls, 0);
  assert.deepEqual(result.downloads, []);
  // 1 baseline probe + 8 stable polls before the click lookup ran.
  assert.equal(h.evaluateCalls, 9);
});
