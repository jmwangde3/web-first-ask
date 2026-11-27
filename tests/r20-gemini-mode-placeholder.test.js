import test from "node:test";
import assert from "node:assert/strict";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import { applyGeminiMode } from "../src/engines/cdp-engine.js";

// Round 20, item 3 (round-19 live verification): the toggle failed with
// task_mode_placeholder_not_confirmed even though aria-pressed had already
// flipped to Task — the composer never rendered a placeholder at all
// (data-placeholder null, background/hidden tab). The placeholder is now
// SECONDARY evidence: the aria-pressed flip is the primary proof, and a
// timeout only records placeholderVerified:false instead of failing the
// toggle. A success with placeholderVerified:false means "mode switched,
// placeholder unseen", strictly distinct from "mode not switched"
// (success:false). These tests drive buildTaskModeJs against a fake DOM
// (same pattern as tests/adapters-f1-f5.test.js); no live browser is
// touched. The placeholder poll bound is NOT extended and the placeholder
// check is NOT removed — a placeholder that does appear still yields
// placeholderVerified:true.

function makeElement({ text = "", placeholder = null } = {}) {
  const el = {
    innerText: text,
    textContent: text,
    disabled: false,
    clicked: false,
    tagName: "BUTTON",
    parentElement: null,
    getAttribute: (name) => {
      if (name === "data-placeholder" || name === "placeholder") return placeholder;
      return null;
    },
    getBoundingClientRect: () => ({ width: 12, height: 12 }),
    querySelectorAll: () => [],
    querySelector: () => null,
    closest: () => null,
    click() { el.clicked = true; },
  };
  return el;
}

function makeTaskButton(initialPressed, text = "Task") {
  let pressed = initialPressed;
  const el = {
    innerText: text,
    textContent: text,
    clicked: false,
    getAttribute: (name) => (name === "aria-pressed" ? String(pressed) : null),
    getBoundingClientRect: () => ({ width: 12, height: 12 }),
    querySelectorAll: () => [],
    querySelector: () => null,
    closest: () => null,
    click() { el.clicked = true; pressed = !pressed; },
  };
  return el;
}

// A switch whose click never flips aria-pressed (the page ignored the
// click): the toggle must still fail, with task_mode_not_confirmed.
function makeStuckTaskButton(text = "Task") {
  const el = {
    innerText: text,
    textContent: text,
    clicked: false,
    getAttribute: (name) => (name === "aria-pressed" ? "false" : null),
    getBoundingClientRect: () => ({ width: 12, height: 12 }),
    querySelectorAll: () => [],
    querySelector: () => null,
    closest: () => null,
    click() { el.clicked = true; },
  };
  return el;
}

function makeGeminiModeDocument({ segmentButton = null, placeholder = "Describe a task" } = {}) {
  const editorEl = makeElement({ text: "", placeholder });
  return {
    title: "Gemini",
    querySelector: (selector) => {
      if (selector.includes('gem-segmented-button[data-value="40"]')) return segmentButton;
      if (selector === '[contenteditable="true"]') return editorEl;
      return null;
    },
    querySelectorAll: () => [],
  };
}

function runPageJs(js, documentStub, locationStub = { hostname: "gemini.google.com", pathname: "/app" }) {
  return new Function("document", "location", `"use strict"; return (${js});`)(documentStub, locationStub);
}

test("R20 gemini mode: aria-pressed flipped but placeholder always null -> toggle succeeds, placeholderVerified false", async () => {
  const button = makeTaskButton(false);
  const res = await runPageJs(
    geminiAdapter.buildTaskModeJs("task", { placeholderTimeoutMs: 200 }),
    makeGeminiModeDocument({ segmentButton: button, placeholder: null }),
  );
  assert.equal(res.success, true);
  assert.equal(res.step, "clicked");
  assert.equal(res.mode, "task");
  assert.equal(button.clicked, true);
  // The round-19 shape: mode switched, placeholder unseen.
  assert.equal(res.placeholderVerified, false);
  assert.equal(res.placeholder, null);
});

test("R20 gemini mode: already on Task with no placeholder rendered -> succeeds without a click, placeholderVerified false", async () => {
  const button = makeTaskButton(true);
  const res = await runPageJs(
    geminiAdapter.buildTaskModeJs("task", { placeholderTimeoutMs: 200 }),
    makeGeminiModeDocument({ segmentButton: button, placeholder: null }),
  );
  assert.equal(res.success, true);
  assert.equal(res.step, "already");
  assert.equal(res.mode, "task");
  assert.equal(button.clicked, false);
  assert.equal(res.placeholderVerified, false);
  assert.equal(res.placeholder, null);
});

test("R20 gemini mode: placeholder appearing normally still yields placeholderVerified true", async () => {
  const button = makeTaskButton(false);
  const res = await runPageJs(
    geminiAdapter.buildTaskModeJs("task", { placeholderTimeoutMs: 200 }),
    makeGeminiModeDocument({ segmentButton: button, placeholder: "Describe a task" }),
  );
  assert.equal(res.success, true);
  assert.equal(res.step, "clicked");
  assert.equal(res.mode, "task");
  assert.equal(res.placeholderVerified, true);
  assert.equal(res.placeholder, "Describe a task");
});

test("R20 gemini mode: placeholder stuck on a non-Task text does not overturn the aria-pressed flip", async () => {
  const button = makeTaskButton(false);
  const res = await runPageJs(
    geminiAdapter.buildTaskModeJs("task", { placeholderTimeoutMs: 200 }),
    makeGeminiModeDocument({ segmentButton: button, placeholder: "Ask Gemini" }),
  );
  assert.equal(res.success, true);
  assert.equal(res.step, "clicked");
  assert.equal(res.mode, "task");
  assert.equal(res.placeholderVerified, false);
  // The observed placeholder is recorded, not hidden, so the turn record
  // can tell "mode switched, placeholder unseen/wrong" from a clean flip.
  assert.equal(res.placeholder, "Ask Gemini");
  assert.equal(button.clicked, true);
});

test("R20 gemini mode: aria-pressed never flipping still fails with task_mode_not_confirmed", async () => {
  const button = makeStuckTaskButton();
  const res = await runPageJs(
    geminiAdapter.buildTaskModeJs("task", { placeholderTimeoutMs: 200 }),
    makeGeminiModeDocument({ segmentButton: button, placeholder: null }),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "task_mode_not_confirmed");
  assert.equal(res.mode, "unknown");
  assert.equal(button.clicked, true);
});

test("R20 gemini mode: switching back to chat still uses aria-pressed=false as the success criterion", async () => {
  const button = makeTaskButton(true);
  const res = await runPageJs(
    geminiAdapter.buildTaskModeJs("chat"),
    makeGeminiModeDocument({ segmentButton: button }),
  );
  assert.equal(res.success, true);
  assert.equal(res.step, "clicked");
  assert.equal(res.mode, "chat");
  assert.equal(button.clicked, true);
});

test("R20 gemini mode: already on chat stays a no-click success", async () => {
  const button = makeTaskButton(false);
  const res = await runPageJs(
    geminiAdapter.buildTaskModeJs("chat"),
    makeGeminiModeDocument({ segmentButton: button }),
  );
  assert.equal(res.success, true);
  assert.equal(res.step, "already");
  assert.equal(res.mode, "chat");
  assert.equal(button.clicked, false);
});

test("R20 gemini mode: applyGeminiMode passes a placeholderVerified:false success through (no engine change)", async () => {
  const toggleResult = {
    success: true, step: "clicked", mode: "task", typedBeforeClick: 0,
    placeholderVerified: false, placeholder: null,
  };
  const stateResult = { mode: "task", pressed: true, controlFound: true, placeholder: null };
  const cdp = {
    send: async (method, params = {}) => {
      const expression = String(params?.expression || "");
      if (expression.includes("typedBeforeClick")) return { result: { value: toggleResult } };
      if (expression.includes("controlFound")) return { result: { value: stateResult } };
      return { result: { value: "" } };
    },
  };
  const result = await applyGeminiMode(cdp, "session-1", geminiAdapter, "task");
  assert.equal(result.applied, true);
  assert.equal(result.already, false);
  assert.equal(result.mode, "task");
  assert.equal(result.step, "clicked");
  // The engine must not treat "mode switched, placeholder unseen" as a
  // failure: the record keeps the distinction instead of dropping it.
  assert.equal(result.placeholderVerified, false);
  assert.equal(result.placeholder, null);
});
