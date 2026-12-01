// Round 71, item 1 (neon patch 39): Gemini busy-signal detection.
// A Gemini still thinking — model thoughts open, or a tool call in
// progress — shows no stop button, so the stop check alone reports
// idle while generation continues. buildReadStateJs must then set
// stopVisible from the busy elements and name the kinds that matched
// in busySignals. Style follows tests/d4-completion-signal.test.js:
// the adapter JS is evaluated against a mock DOM.
import assert from "node:assert/strict";
import test from "node:test";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";

function evalState(doc) {
  const fn = new Function("document", "window", "return " + geminiAdapter.buildReadStateJs());
  return JSON.parse(fn(doc, {}));
}

function busyEl({ ariaBusy = null, className = "", spinner = false, visible = true } = {}) {
  return {
    getAttribute: (name) => (name === "aria-busy" ? ariaBusy : null),
    className,
    querySelector: (selector) => (spinner && selector.includes("spin")) ? {} : null,
    getBoundingClientRect: () => ({ width: visible ? 40 : 0, height: visible ? 20 : 0 }),
  };
}

function makeGeminiDom({ stopVisible = false, busy = [] } = {}) {
  const lastModelEl = {
    querySelector(selector) {
      if (selector === "message-actions") return null;
      if (selector.includes("message-content")) return { innerText: "Hello world", querySelectorAll: () => [] };
      return null;
    },
    querySelectorAll(selector) {
      if (selector === "span.pending, p.pending") return [];
      if (selector.includes("model-thoughts")) return busy;
      return [];
    },
  };
  return {
    title: "Google Gemini",
    querySelectorAll(selector) {
      if (selector === "user-query") return [{}];
      if (selector === "model-response") return [lastModelEl];
      return [];
    },
    querySelector(selector) {
      if (selector.includes("rich-textarea") || selector.includes("ql-editor")) {
        return { innerText: "" };
      }
      if (selector.includes("Stop response")) {
        return stopVisible
          ? { disabled: false, getBoundingClientRect: () => ({ width: 30, height: 20 }) }
          : null;
      }
      if (selector.includes("Google 账号") || selector.includes("SignOutOptions")) {
        return { nodeName: "BUTTON" };
      }
      return null;
    },
  };
}

test("r71 busy signal: aria-busy model-thoughts marks the turn busy", () => {
  const state = evalState(makeGeminiDom({
    busy: [busyEl({ ariaBusy: "true" })],
  }));
  assert.equal(state.stopVisible, true);
  assert.deepEqual(state.busySignals, ["model-thoughts"]);
});

test("r71 busy signal: visible .thinking-indicator marks the turn busy", () => {
  const state = evalState(makeGeminiDom({
    busy: [busyEl({ className: "thinking-indicator" })],
  }));
  assert.equal(state.stopVisible, true);
  assert.deepEqual(state.busySignals, ["thinking-indicator"]);
});

test("r71 busy signal: tool-call card with a spinner child marks the turn busy", () => {
  const state = evalState(makeGeminiDom({
    busy: [busyEl({ spinner: true })],
  }));
  assert.equal(state.stopVisible, true);
  assert.deepEqual(state.busySignals, ["tool-call"]);
});

test("r71 busy signal: a hidden busy element never counts", () => {
  const state = evalState(makeGeminiDom({
    busy: [busyEl({ ariaBusy: "true", visible: false })],
  }));
  assert.equal(state.stopVisible, false);
  assert.deepEqual(state.busySignals, []);
});

test("r71 busy signal: an element with no busy marker never counts", () => {
  const state = evalState(makeGeminiDom({
    busy: [busyEl({})],
  }));
  assert.equal(state.stopVisible, false);
  assert.deepEqual(state.busySignals, []);
});

test("r71 busy signal: idle DOM reports no busy signals", () => {
  const state = evalState(makeGeminiDom());
  assert.equal(state.stopVisible, false);
  assert.deepEqual(state.busySignals, []);
});

test("r71 busy signal: a visible stop button wins and the busy scan is skipped", () => {
  const state = evalState(makeGeminiDom({
    stopVisible: true,
    busy: [busyEl({ ariaBusy: "true" })],
  }));
  assert.equal(state.stopVisible, true);
  assert.deepEqual(state.busySignals, []);
});

test("r71 busy signal: multiple kinds are all named once", () => {
  const state = evalState(makeGeminiDom({
    busy: [
      busyEl({ ariaBusy: "true" }),
      busyEl({ ariaBusy: "true" }),
      busyEl({ className: "thinking-indicator" }),
    ],
  }));
  assert.equal(state.stopVisible, true);
  assert.deepEqual(state.busySignals, ["model-thoughts", "thinking-indicator"]);
});
