import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import * as claudeAdapter from "../src/browser/adapters/claude.js";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import {
  attachFiles,
  removeLeftoverAttachmentChips,
  verifyAttachments,
} from "../src/browser/driver.js";

// R27 (2026-11-28): attach verify false negative (round-26 live, target
// 8c8cc37, code-task attempt 1: chipCount=4, matched=[true],
// sendReady=false, yet the turn failed with "Attachment chip not visible
// within 7000ms").
// Two defects, one file of fixes:
//  (1) the verify verdict counted any chip in the DOM — no rect / style
//      check at all — while the failure message blamed the chip even
//      when the send button was the not-ready half. The verdict now uses
//      one shared visibility predicate (exists + name matches + non-zero
//      rect + computed style visible) and the failure reason tells
//      "matched but not visible" apart from "send button not ready".
//  (2) a failed attach left its chip in the composer (the r26 verifier
//      removed it by hand). The failure path now removes only this
//      attach's chips, best-effort and silent on cleanup failure.

// ---------------------------------------------------------------------------
// Fake-DOM harness: execute the generated page JS against stub elements
// (same pattern as tests/cdp-attach-d3-f4.test.js), with a window stub so
// getComputedStyle / viewport reads behave like a real page.
// ---------------------------------------------------------------------------

const VISIBLE_STYLE = { display: "block", visibility: "visible", opacity: "1" };

function makeElement({
  text = "",
  ariaLabel = null,
  title = null,
  disabled = false,
  rect = { x: 0, y: 0, width: 12, height: 12 },
  style = null,
} = {}) {
  const el = {
    innerText: text,
    textContent: text,
    disabled,
    removed: false,
    clicked: false,
    _rect: rect,
    _style: style,
    getAttribute: (name) => {
      if (name === "aria-label") return ariaLabel;
      if (name === "title") return title;
      if (name === "aria-disabled") return disabled ? "true" : null;
      return null;
    },
    getBoundingClientRect: () => (el._rect
      ? { x: el._rect.x ?? 0, y: el._rect.y ?? 0, width: el._rect.width ?? 0, height: el._rect.height ?? 0 }
      : { x: 0, y: 0, width: 0, height: 0 }),
    querySelectorAll: () => [],
    click() { el.clicked = true; },
    remove() { el.removed = true; },
  };
  return el;
}

function makeChip({ text, rect, style, removeLabel = null, withRemoveButton = true } = {}) {
  const chip = makeElement({ text, rect, style });
  chip._children = [];
  if (withRemoveButton) {
    const btn = makeElement({ text: "", ariaLabel: removeLabel || `移除 ${text}` });
    btn.click = () => { chip.removed = true; btn.clicked = true; };
    chip._children.push(btn);
    chip._removeBtn = btn;
  }
  chip.querySelectorAll = (selector) => {
    if (chip.removed) return [];
    if (String(selector).includes("button") || String(selector).includes("aria-label")) return chip._children;
    return [];
  };
  return chip;
}

function makeWindow() {
  return {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: (el) => (el && el._style) || VISIBLE_STYLE,
  };
}

function makeVerifyDocument({ chips = [], sendButtons = [], inputFiles = [] } = {}) {
  const input = { files: inputFiles.map((name) => ({ name })) };
  return {
    querySelectorAll: (selector) => {
      const s = String(selector);
      if (s.includes("composer-attachment") || s.includes("attachment-preview")
        || s.includes("file-chip") || s.includes("gem-attachment-chip")) {
        return chips.filter((c) => !c.removed);
      }
      if (s.includes("Send") || s.includes("send-button") || s.includes("submit")) return sendButtons;
      if (s.includes('input[type="file"]')) return [input];
      return [];
    },
    querySelector: (selector) => (String(selector).includes("file") ? input : null),
  };
}

function runPageJs(js, documentStub, windowStub = makeWindow()) {
  return new Function("document", "window", `"use strict"; return (${js});`)(documentStub, windowStub);
}

const TARGET = "/tmp/wt-m-8910dcbf5fdeb4a.txt";
const TARGET_BASE = "wt-m-8910dcbf5fdeb4a.txt";
const CHIP_RECT = { x: 10, y: 10, width: 120, height: 32 };

// ---------------------------------------------------------------------------
// (1) Unified visibility predicate, adapter JS level
// ---------------------------------------------------------------------------

test("R27 verify JS (chatgpt+gemini+claude): visible matched chip -> present, visibleMatched true", () => {
  for (const adapter of [chatgptAdapter, geminiAdapter, claudeAdapter]) {
    const js = adapter.buildAttachmentVerifyJs([TARGET]);
    const res = runPageJs(js, makeVerifyDocument({
      chips: [makeChip({ text: TARGET_BASE, rect: CHIP_RECT })],
      sendButtons: [makeElement()],
    }));
    assert.equal(res.present, true, `${adapter.id} should pass a visible chip`);
    assert.deepEqual(res.matched, [true]);
    assert.deepEqual(res.visibleMatched, [true]);
    assert.equal(res.chipCount, 1);
    assert.equal(res.chipVisibleCount, 1);
    assert.equal(res.chipVisibility[0].visible, true);
    assert.deepEqual(res.chipVisibility[0].rect, { x: 10, y: 10, width: 120, height: 32 });
    assert.equal(res.chipVisibility[0].inViewport, true);
    assert.equal(res.sendReady, true);
  }
});

test("R27 verify JS (chatgpt): matched chip with a zero rect fails, diagnostics carry the rect", () => {
  const js = chatgptAdapter.buildAttachmentVerifyJs([TARGET]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeChip({ text: TARGET_BASE, rect: { x: 10, y: 10, width: 0, height: 0 } })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, false);
  // The diagnosis still says the chip IS in the DOM (matched), the
  // verdict says it is not visible — the r26 contradiction, resolved by
  // reporting both halves instead of one message for both.
  assert.deepEqual(res.matched, [true]);
  assert.deepEqual(res.visibleMatched, [false]);
  assert.equal(res.chipCount, 1);
  assert.equal(res.chipVisibleCount, 0);
  assert.equal(res.chipVisibility[0].visible, false);
  assert.deepEqual(res.chipVisibility[0].rect, { x: 10, y: 10, width: 0, height: 0 });
  assert.equal(res.sendReady, true);
});

test("R27 verify JS (chatgpt): matched chip with display:none fails, diagnostics name the style", () => {
  const js = chatgptAdapter.buildAttachmentVerifyJs([TARGET]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeChip({
      text: TARGET_BASE,
      rect: CHIP_RECT,
      style: { display: "none", visibility: "visible", opacity: "1" },
    })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, false);
  assert.deepEqual(res.matched, [true]);
  assert.deepEqual(res.visibleMatched, [false]);
  assert.equal(res.chipVisibility[0].visible, false);
  assert.equal(res.chipVisibility[0].display, "none");
  assert.deepEqual(res.chipVisibility[0].rect, { x: 10, y: 10, width: 120, height: 32 });
});

test("R27 verify JS (gemini): matched chip with opacity 0 fails, diagnostics carry the opacity", () => {
  const js = geminiAdapter.buildAttachmentVerifyJs([TARGET]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeChip({
      text: `TXT\n${TARGET_BASE.replace(".txt", "")}`,
      rect: CHIP_RECT,
      style: { display: "block", visibility: "visible", opacity: "0" },
    })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, false);
  assert.deepEqual(res.matched, [true]);
  assert.deepEqual(res.visibleMatched, [false]);
  assert.equal(res.chipVisibility[0].opacity, "0");
});

test("R27 verify JS (chatgpt): one visible matched chip suffices when a second matched chip is invisible", () => {
  const js = chatgptAdapter.buildAttachmentVerifyJs([TARGET]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [
      makeChip({ text: TARGET_BASE, rect: { x: 10, y: 10, width: 0, height: 0 } }),
      makeChip({ text: TARGET_BASE, rect: CHIP_RECT }),
    ],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, true);
  assert.deepEqual(res.visibleMatched, [true]);
  assert.equal(res.chipCount, 2);
  assert.equal(res.chipVisibleCount, 1);
});

test("R27 verify JS (chatgpt): visible matched chip but disabled send -> present false, chip half still true", () => {
  // The r26 live shape: the chip was fine, sendReady was the failure.
  // The verdict must stay fail-closed, but visibleMatched must not be
  // dragged down with it — that is what lets the driver blame the send
  // button instead of the chip.
  const js = chatgptAdapter.buildAttachmentVerifyJs([TARGET]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeChip({ text: TARGET_BASE, rect: CHIP_RECT })],
    sendButtons: [makeElement({ disabled: true })],
  }));
  assert.equal(res.present, false);
  assert.deepEqual(res.matched, [true]);
  assert.deepEqual(res.visibleMatched, [true]);
  assert.equal(res.sendReady, false);
});

// ---------------------------------------------------------------------------
// (3) Leftover-chip removal, adapter JS level
// ---------------------------------------------------------------------------

test("R27 buildRemoveAttachmentChipsJs (chatgpt): remove button is clicked, other chips untouched", () => {
  const target = makeChip({ text: TARGET_BASE, rect: CHIP_RECT });
  const other = makeChip({ text: "other.txt", rect: CHIP_RECT });
  const doc = makeVerifyDocument({ chips: [target, other] });
  const res = runPageJs(chatgptAdapter.buildRemoveAttachmentChipsJs([TARGET]), doc);
  assert.equal(res.removed, 1);
  assert.deepEqual(res.removedFileNames, [TARGET_BASE]);
  assert.equal(res.remainingMatched, 0);
  assert.equal(target.removed, true);
  assert.equal(target._removeBtn.clicked, true);
  assert.equal(other.removed, false);
  assert.equal(other._removeBtn.clicked, false);
  // The composer now holds only the other chip.
  assert.deepEqual(doc.querySelectorAll(chatgptAdapter.attachmentChipSelector), [other]);
});

test("R27 buildRemoveAttachmentChipsJs (gemini): chip without a remove button is removed via el.remove()", () => {
  const target = makeChip({ text: TARGET_BASE, rect: CHIP_RECT, withRemoveButton: false });
  const doc = makeVerifyDocument({ chips: [target] });
  const res = runPageJs(geminiAdapter.buildRemoveAttachmentChipsJs([TARGET]), doc);
  assert.equal(res.removed, 1);
  assert.equal(res.remainingMatched, 0);
  assert.equal(target.removed, true);
});

test("R27 buildRemoveAttachmentChipsJs (chatgpt): no matching chip -> nothing removed", () => {
  const other = makeChip({ text: "other.txt", rect: CHIP_RECT });
  const doc = makeVerifyDocument({ chips: [other] });
  const res = runPageJs(chatgptAdapter.buildRemoveAttachmentChipsJs([TARGET]), doc);
  assert.equal(res.removed, 0);
  assert.equal(res.remainingMatched, 0);
  assert.equal(other.removed, false);
});

// ---------------------------------------------------------------------------
// Driver level: failure reason split + cleanup, against a mock CDP that
// really evaluates the adapter JS on the fake DOM.
// ---------------------------------------------------------------------------

const describeValue = {
  selector: 'input[type="file"][aria-label="附加文件"]',
  matchedCount: 1,
  totalFileInputs: 1,
  target: {
    tag: "INPUT", type: "file", accept: null, multiple: false, disabled: false,
    visible: true, rect: { width: 10, height: 10 }, inShadowRoot: false,
    shadowHost: null, filesCount: 0, filesNames: [],
  },
  inputs: [],
  iframeCount: 0,
  iframeFileInputs: 0,
};

const pageStateValue = {
  fileNameSeenCount: 1,
  fileNameSeenTexts: [TARGET_BASE],
  attachmentLikeCount: 1,
  attachmentLikeClasses: ["composer-attachment-x"],
  uploadIndicators: [],
  fileInputs: [{ filesCount: 0 }],
  inputStillPresent: true,
};

function makeDriverHarness({ chips, sendButtons, throwOnCleanup = false } = {}) {
  const doc = makeVerifyDocument({ chips, sendButtons });
  const win = makeWindow();
  let fakeNow = 1000;
  const cdp = {
    send: async (method, params = {}) => {
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 42 };
      if (method === "DOM.setFileInputFiles") return {};
      if (method === "Runtime.evaluate") {
        const expression = String(params?.expression || "");
        if (expression.includes("__wfaFileInputDescribe__")) return { result: { value: describeValue } };
        if (expression.includes("__wfaAttachPageState__")) return { result: { value: pageStateValue } };
        if (expression.includes("__wfaRemoveAttachmentChips__")) {
          if (throwOnCleanup) throw new Error("cdp down");
          return { result: { value: runPageJs(expression, doc, win) } };
        }
        if (expression.includes("chipCount")) return { result: { value: runPageJs(expression, doc, win) } };
        if (expression.includes("dispatchEvent")) return { result: { value: { dispatched: 0, files: [] } } };
        if (expression.includes("input.files")) return { result: { value: [] } };
        return { result: { value: {} } };
      }
      return {};
    },
  };
  return {
    doc,
    run: () => attachFiles(cdp, "sess-r27", chatgptAdapter, [TARGET], {
      sleep: async () => { fakeNow += 200; },
      now: () => fakeNow,
      attachmentVerifyTimeoutMs: 1000,
    }),
  };
}

function diagnosticsOf(message) {
  const m = String(message).match(/diagnostics=(\{.*\})$/);
  assert.ok(m, `expected diagnostics JSON in message: ${message}`);
  return JSON.parse(m[1]);
}

test("R27 driver.attachFiles: matched-but-invisible chip fails as chip_matched_not_visible and is cleaned up", async () => {
  const target = makeChip({ text: TARGET_BASE, rect: { x: 10, y: 10, width: 0, height: 0 } });
  const other = makeChip({ text: "other.txt", rect: CHIP_RECT });
  const { doc, run } = makeDriverHarness({
    chips: [target, other],
    sendButtons: [makeElement()],
  });
  await assert.rejects(
    () => run(),
    (err) => {
      assert.equal(err?.code, "ATTACH_UPLOAD_FAILED");
      assert.match(err.message, /matched but not visible/i);
      const diag = diagnosticsOf(err.message);
      assert.equal(diag.attachFailureReason, "chip_matched_not_visible");
      assert.deepEqual(diag.matched, [true]);
      assert.deepEqual(diag.visibleMatched, [false]);
      assert.equal(diag.chipCount, 2);
      assert.equal(diag.chipVisibleCount, 1);
      assert.equal(diag.chipVisibility[0].visible, false);
      assert.deepEqual(diag.chipVisibility[0].rect, { x: 10, y: 10, width: 0, height: 0 });
      assert.equal(diag.sendReady, true);
      assert.equal(diag.leftoverCleanup.removed, 1);
      assert.deepEqual(diag.leftoverCleanup.removedFileNames, [TARGET_BASE]);
      assert.equal(diag.leftoverCleanup.remainingMatched, 0);
      return true;
    },
  );
  // Mock-DOM assertion: the failed attach's chip is gone from the
  // composer, the unrelated chip is still there.
  assert.equal(target.removed, true);
  assert.equal(other.removed, false);
  assert.deepEqual(doc.querySelectorAll(chatgptAdapter.attachmentChipSelector), [other]);
});

test("R27 driver.attachFiles: r26 live shape (visible chip, send not ready) fails as send_button_not_ready, chip cleaned up", async () => {
  const target = makeChip({ text: TARGET_BASE, rect: CHIP_RECT });
  const { doc, run } = makeDriverHarness({
    chips: [target],
    sendButtons: [makeElement({ disabled: true })],
  });
  await assert.rejects(
    () => run(),
    (err) => {
      assert.equal(err?.code, "ATTACH_UPLOAD_FAILED");
      assert.match(err.message, /send button not ready/i);
      assert.doesNotMatch(err.message, /chip not visible/i);
      const diag = diagnosticsOf(err.message);
      assert.equal(diag.attachFailureReason, "send_button_not_ready");
      assert.deepEqual(diag.matched, [true]);
      assert.deepEqual(diag.visibleMatched, [true]);
      assert.equal(diag.sendReady, false);
      assert.equal(diag.leftoverCleanup.removed, 1);
      return true;
    },
  );
  assert.equal(target.removed, true);
  assert.deepEqual(doc.querySelectorAll(chatgptAdapter.attachmentChipSelector), []);
});

test("R27 driver.attachFiles: visible chip + ready send still succeeds (no false failure from the new predicate)", async () => {
  const target = makeChip({ text: TARGET_BASE, rect: CHIP_RECT });
  const { run } = makeDriverHarness({
    chips: [target],
    sendButtons: [makeElement()],
  });
  const res = await run();
  assert.deepEqual(res.attached, [TARGET]);
  assert.equal(target.removed, false);
});

test("R27 driver.attachFiles: a failing cleanup stays silent — original ATTACH_UPLOAD_FAILED, leftoverCleanup null", async () => {
  const target = makeChip({ text: TARGET_BASE, rect: { x: 10, y: 10, width: 0, height: 0 } });
  const { run } = makeDriverHarness({
    chips: [target],
    sendButtons: [makeElement()],
    throwOnCleanup: true,
  });
  await assert.rejects(
    () => run(),
    (err) => {
      assert.equal(err?.code, "ATTACH_UPLOAD_FAILED");
      assert.match(err.message, /matched but not visible/i);
      const diag = diagnosticsOf(err.message);
      assert.equal(diag.leftoverCleanup, null);
      return true;
    },
  );
  // The chip is still there (cleanup failed), but the failure is still
  // the attach failure — never a cleanup failure.
  assert.equal(target.removed, false);
});

test("R27 driver.verifyAttachments: new visibility fields pass through the poll loop", async () => {
  const doc = makeVerifyDocument({
    chips: [makeChip({ text: "bundle.zip", rect: CHIP_RECT })],
    sendButtons: [makeElement()],
  });
  const win = makeWindow();
  const mockCdp = {
    send: async (method, params = {}) => {
      if (method === "Runtime.evaluate") {
        return { result: { value: runPageJs(String(params?.expression || ""), doc, win) } };
      }
      return {};
    },
  };
  const diag = await verifyAttachments(mockCdp, "sess-r27", geminiAdapter, ["/tmp/bundle.zip"], {
    sleep: async () => {},
    now: () => 0,
    timeoutMs: 2000,
    intervalMs: 200,
  });
  assert.equal(diag.present, true);
  assert.deepEqual(diag.visibleMatched, [true]);
  assert.equal(diag.chipVisibleCount, 1);
  assert.equal(diag.chipVisibility[0].visible, true);
});

test("R27 driver.removeLeftoverAttachmentChips: no remover or evaluate failure returns null, never throws", async () => {
  assert.equal(await removeLeftoverAttachmentChips({}, "s", { id: "plain" }, [TARGET]), null);
  assert.equal(await removeLeftoverAttachmentChips({}, "s", chatgptAdapter, []), null);
  const throwing = { send: async () => { throw new Error("cdp down"); } };
  assert.equal(await removeLeftoverAttachmentChips(throwing, "s", chatgptAdapter, [TARGET]), null);
});
