import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import {
  attachFiles,
  verifyAttachments,
} from "../src/browser/driver.js";

// R29 (2026-11-28): is the 7 s send-ready window too short for a ~3 MB
// attachment?
//
// Evidence for the fix (not a guess at an occasional failure):
//  (1) the 7 s window was calibrated AT the observed send-ready latency
//      itself (ec3b8b1, 2026-11-24: "chip appears at T+0 but the send
//      button stays disabled until ~T+7s") — zero margin by
//      construction, so any slower-than-that run fails;
//  (2) 2 of the 4 live ChatGPT attaches of a ~3 MB archive (r26 + r28
//      attempt 1) hit exactly this shape — chip visible
//      (matched=[true], visibleMatched=[true]), sendReady=false for all
//      34 polls in 7000 ms — and the same file then succeeded on retry,
//      so the latency varies run to run and straddles 7 s;
//  (3) the r28 diagnostics prove the file really is in page state
//      (chip rendered with the matching filename; input.files empty
//      because React consumed it within milliseconds — the D3 reading),
//      so the chip is not an empty shell and only the send gate is
//      still closed.
//
// What is NOT proven (recorded, not hidden): no live sample ever
// observed sendReady turning true after 7 s, so "slow, not stuck" is
// a hypothesis. The fix is therefore bounded and self-measuring: the
// wait is extended ONLY when the chip half is already satisfied, to
// at most 7 s + 8 s = 15 s total, still fail-closed, no resend — and
// the diagnostics now carry waitedMs / sendReadyGraceUsed, so the
// next live run can tell "ready inside the grace" from "never ready".
//
// Fake-DOM harness: same pattern as
// tests/r27-attach-verify-visibility.test.js, except the send button's
// disabled state follows a shared fake clock (readyAt), so a test can
// place "send becomes ready" after the main window but inside the
// grace. Fake time starts at 1000 and each sleep advances it by 200
// (the poll interval), so poll times are exact.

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
    removed: false,
    clicked: false,
    _rect: rect,
    _style: style,
    _disabled: disabled,
    get disabled() { return el._disabled; },
    set disabled(v) { el._disabled = v; },
    getAttribute: (name) => {
      if (name === "aria-label") return ariaLabel;
      if (name === "title") return title;
      // Read the live property, so a clock-driven button reports its
      // current state (unlike a snapshot taken at construction).
      if (name === "aria-disabled") return el.disabled ? "true" : null;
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

// A send button that stays disabled until the fake clock reaches
// readyAt (Infinity = never ready).
function makeTimedSendButton({ readyAt, clock }) {
  const btn = makeElement({});
  Object.defineProperty(btn, "disabled", {
    get: () => clock.now < readyAt,
    configurable: true,
  });
  return btn;
}

function makeChip({ text, rect, style, removeLabel = null } = {}) {
  const chip = makeElement({ text, rect, style });
  chip._children = [];
  const btn = makeElement({ text: "", ariaLabel: removeLabel || `移除 ${text}` });
  btn.click = () => { chip.removed = true; btn.clicked = true; };
  chip._children.push(btn);
  chip._removeBtn = btn;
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

const TARGET = "/tmp/wt-m-r29-send-ready.txt";
const TARGET_BASE = "wt-m-r29-send-ready.txt";
const CHIP_RECT = { x: 10, y: 10, width: 120, height: 32 };

// Test-scale windows: main 1000 ms + grace 800 ms = 1800 ms total,
// standing in for the production 7000 ms + 8000 ms = 15000 ms. Polls
// run at fake-now 1000, 1200, 1400, 1600, 1800 (main) then 2000, 2200,
// 2400, 2600 (grace); waitedMs is exact under the fake clock.
const TIMEOUT_MS = 1000;
const GRACE_MS = 800;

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

function makeClock() {
  return { now: 1000 };
}

function makeDriverHarness({ chips, sendButtons, clock }) {
  const doc = makeVerifyDocument({ chips, sendButtons });
  const win = makeWindow();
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
    run: () => attachFiles(cdp, "sess-r29", chatgptAdapter, [TARGET], {
      sleep: async () => { clock.now += 200; },
      now: () => clock.now,
      attachmentVerifyTimeoutMs: TIMEOUT_MS,
      attachmentSendReadyGraceMs: GRACE_MS,
    }),
  };
}

function makeVerifyHarness({ chips, sendButtons, clock }) {
  const doc = makeVerifyDocument({ chips, sendButtons });
  const win = makeWindow();
  const cdp = {
    send: async (method, params = {}) => {
      if (method === "Runtime.evaluate") {
        return { result: { value: runPageJs(String(params?.expression || ""), doc, win) } };
      }
      return {};
    },
  };
  return {
    run: (options = {}) => verifyAttachments(cdp, "sess-r29", chatgptAdapter, [TARGET], {
      sleep: async () => { clock.now += 200; },
      now: () => clock.now,
      timeoutMs: TIMEOUT_MS,
      intervalMs: 200,
      ...options,
    }),
  };
}

function diagnosticsOf(message) {
  const m = String(message).match(/diagnostics=(\{.*\})$/);
  assert.ok(m, `expected diagnostics JSON in message: ${message}`);
  return JSON.parse(m[1]);
}

// ---------------------------------------------------------------------------
// (1) The grace path: chip visible, send ready late but inside the grace
// ---------------------------------------------------------------------------

test("R29 verifyAttachments: send ready after the main window but inside the grace passes", async () => {
  const clock = makeClock();
  const { run } = makeVerifyHarness({
    chips: [makeChip({ text: TARGET_BASE, rect: CHIP_RECT })],
    // Ready at fake-now 2400: after the 1000 ms main window (last main
    // poll at 1800), inside the 800 ms grace (grace polls 2000–2600).
    sendButtons: [makeTimedSendButton({ readyAt: 2400, clock })],
    clock,
  });
  const diag = await run({ sendReadyGraceMs: GRACE_MS });
  assert.equal(diag.present, true);
  assert.equal(diag.sendReady, true);
  assert.equal(diag.sendReadyGraceUsed, true);
  // 5 main polls + 3 grace polls (2000, 2200, 2400).
  assert.equal(diag.pollCount, 8);
  assert.equal(diag.waitedMs, 1400);
});

test("R29 driver.attachFiles: send ready inside the grace attaches (no false failure)", async () => {
  const clock = makeClock();
  const target = makeChip({ text: TARGET_BASE, rect: CHIP_RECT });
  const { run } = makeDriverHarness({
    chips: [target],
    sendButtons: [makeTimedSendButton({ readyAt: 2400, clock })],
    clock,
  });
  const res = await run();
  assert.deepEqual(res.attached, [TARGET]);
  assert.equal(target.removed, false);
});

test("R29 verifyAttachments: send ready inside the main window never touches the grace", async () => {
  const clock = makeClock();
  const { run } = makeVerifyHarness({
    chips: [makeChip({ text: TARGET_BASE, rect: CHIP_RECT })],
    sendButtons: [makeTimedSendButton({ readyAt: 1000, clock })],
    clock,
  });
  const diag = await run({ sendReadyGraceMs: GRACE_MS });
  assert.equal(diag.present, true);
  assert.equal(diag.sendReadyGraceUsed, false);
  assert.equal(diag.pollCount, 1);
  assert.equal(diag.waitedMs, 0);
});

// ---------------------------------------------------------------------------
// (2) Still fail-closed: chip visible, send never ready inside the grace
// ---------------------------------------------------------------------------

test("R29 driver.attachFiles: chip visible but send never ready in the grace still fails as send_button_not_ready", async () => {
  const clock = makeClock();
  const target = makeChip({ text: TARGET_BASE, rect: CHIP_RECT });
  const { run } = makeDriverHarness({
    chips: [target],
    sendButtons: [makeTimedSendButton({ readyAt: Infinity, clock })],
    clock,
  });
  await assert.rejects(
    () => run(),
    (err) => {
      assert.equal(err?.code, "ATTACH_UPLOAD_FAILED");
      assert.match(err.message, /send button not ready/i);
      // The head names the total window actually waited (1000 + 800).
      assert.match(err.message, /within 1800ms/);
      const diag = diagnosticsOf(err.message);
      assert.equal(diag.attachFailureReason, "send_button_not_ready");
      assert.deepEqual(diag.matched, [true]);
      assert.deepEqual(diag.visibleMatched, [true]);
      assert.equal(diag.sendReady, false);
      // The diagnostics show how long was waited and that the grace
      // ran: 5 main polls + 4 grace polls, 1800 ms total.
      assert.equal(diag.pollCount, 9);
      assert.equal(diag.waitedMs, 1800);
      assert.equal(diag.sendReadyGraceUsed, true);
      // Fail-closed as before: the leftover chip is still cleaned up.
      assert.equal(diag.leftoverCleanup.removed, 1);
      assert.equal(diag.leftoverCleanup.remainingMatched, 0);
      return true;
    },
  );
  assert.equal(target.removed, true);
});

test("R29 verifyAttachments: without the grace option, a late send ready still fails (engine re-verify path unchanged)", async () => {
  const clock = makeClock();
  const { run } = makeVerifyHarness({
    chips: [makeChip({ text: TARGET_BASE, rect: CHIP_RECT })],
    sendButtons: [makeTimedSendButton({ readyAt: 2400, clock })],
    clock,
  });
  // No sendReadyGraceMs passed: the pre-submit re-verify call shape.
  const diag = await run();
  assert.equal(diag.present, false);
  assert.equal(diag.sendReady, false);
  assert.equal(diag.sendReadyGraceUsed, false);
  assert.equal(diag.pollCount, 5);
  assert.equal(diag.waitedMs, 1000);
});

// ---------------------------------------------------------------------------
// (3) The chip half is untouched: an invisible chip never gets the grace
// ---------------------------------------------------------------------------

test("R29 driver.attachFiles: invisible chip fails at the main window, no grace, old reason", async () => {
  const clock = makeClock();
  const target = makeChip({ text: TARGET_BASE, rect: { x: 10, y: 10, width: 0, height: 0 } });
  const { run } = makeDriverHarness({
    chips: [target],
    sendButtons: [makeElement()],
    clock,
  });
  await assert.rejects(
    () => run(),
    (err) => {
      assert.equal(err?.code, "ATTACH_UPLOAD_FAILED");
      assert.match(err.message, /matched but not visible/i);
      assert.match(err.message, /within 1000ms/);
      const diag = diagnosticsOf(err.message);
      assert.equal(diag.attachFailureReason, "chip_matched_not_visible");
      assert.deepEqual(diag.visibleMatched, [false]);
      assert.equal(diag.sendReady, true);
      assert.equal(diag.pollCount, 5);
      assert.equal(diag.waitedMs, 1000);
      assert.equal(diag.sendReadyGraceUsed, false);
      return true;
    },
  );
});

test("R29 driver.attachFiles: invisible chip plus never-ready send still fails as chip_matched_not_visible, no grace", async () => {
  const clock = makeClock();
  const target = makeChip({ text: TARGET_BASE, rect: { x: 10, y: 10, width: 0, height: 0 } });
  const { run } = makeDriverHarness({
    chips: [target],
    sendButtons: [makeTimedSendButton({ readyAt: Infinity, clock })],
    clock,
  });
  await assert.rejects(
    () => run(),
    (err) => {
      assert.equal(err?.code, "ATTACH_UPLOAD_FAILED");
      const diag = diagnosticsOf(err.message);
      // The chip half gates the grace: a not-ready send cannot extend
      // the wait when the chip itself never became visible.
      assert.equal(diag.attachFailureReason, "chip_matched_not_visible");
      assert.equal(diag.pollCount, 5);
      assert.equal(diag.waitedMs, 1000);
      assert.equal(diag.sendReadyGraceUsed, false);
      return true;
    },
  );
});
