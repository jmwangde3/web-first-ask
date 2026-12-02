import test from "node:test";
import assert from "node:assert/strict";
import { typePrompt } from "../src/browser/driver.js";

const adapter = { id: "chatgpt", editorSelector: '[contenteditable="true"]' };
const prompt = "Review this\n\nSee https://example.com/spec";

function pageFixture({ clickFocus = true, focusLands = false, hidden = false } = {}) {
  let selected = false;
  let inserts = 0;
  const editor = {
    innerText: hidden ? "" : prompt,
    textContent: prompt,
    focus() { if (focusLands) doc.activeElement = editor; },
    getBoundingClientRect: () => ({ x: 10, y: 20, width: 100, height: 40 }),
  };
  const doc = {
    activeElement: null,
    querySelector: () => editor,
    createRange: () => ({ selectNodeContents() {} }),
  };
  const selection = {
    removeAllRanges() { selected = false; },
    addRange() { selected = true; },
  };
  const calls = [];
  const cdp = { async send(method, params = {}) {
    calls.push({ method, params });
    if (method === "Runtime.evaluate") {
      if (params.expression.includes("__wfaClearEditor__")) return { result: { value: true } };
      return { result: { value: new Function("document", "getSelection", `return (${params.expression});`)(doc, () => selection) } };
    }
    if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
      selected = false; // a pointer click collapses the prior range
      if (clickFocus) doc.activeElement = editor;
    }
    if (method === "Input.insertText") {
      inserts++;
      if (doc.activeElement === editor && !hidden) {
        editor.innerText = selected ? params.text : editor.innerText + params.text;
        editor.textContent = editor.innerText;
      }
    }
    return {};
  } };
  return { cdp, calls, editor, get inserts() { return inserts; } };
}

test("D14 failed click-to-focus never inserts into another focused element even with matching stale text", async () => {
  const p = pageFixture({ clickFocus: false });
  await assert.rejects(typePrompt(p.cdp, "fixture", adapter, prompt), { code: "PROMPT_NOT_TYPED" });
  assert.equal(p.inserts, 0);
  assert.equal(p.calls.filter(c => c.params.type === "mousePressed").length, 2);
  assert.equal(p.calls.filter(c => c.params.expression?.includes("__wfaClearEditor__")).length, 0);
});

test("D14 successful click-to-focus reselects stale draft before insertion", async () => {
  const p = pageFixture();
  const result = await typePrompt(p.cdp, "fixture", adapter, prompt);
  assert.equal(result.typedChars, prompt.length);
  assert.equal(p.editor.innerText, prompt);
  assert.equal(p.inserts, 1);
});

test("D14 empty rendered editor cannot be confirmed from hidden textContent", async () => {
  const p = pageFixture({ focusLands: true, hidden: true });
  await assert.rejects(typePrompt(p.cdp, "fixture", adapter, prompt), { code: "PROMPT_NOT_TYPED" });
  assert.equal(p.inserts, 2);
});

function probeFixture(kind, response) {
  return { async send(method, params = {}) {
    if (method !== "Runtime.evaluate") return {};
    if (params.expression.includes("__wfaClearEditor__")) return { result: { value: true } };
    if (params.expression.includes('kind: "none"')) return { result: { value: { kind, focused: true } } };
    return response;
  } };
}

test("D14 editable readback requires a string and no CDP exception", async () => {
  for (const response of [
    { result: { value: 123 } },
    { exceptionDetails: {}, result: { value: "123" } },
  ]) {
    await assert.rejects(typePrompt(probeFixture("editable", response), "fixture", adapter, "123"), { code: "PROMPT_NOT_TYPED" });
  }
});

test("D14 value setter requires literal true and no CDP exception", async () => {
  for (const response of [
    { result: { value: "false" } },
    { exceptionDetails: {}, result: { value: true } },
  ]) {
    await assert.rejects(typePrompt(probeFixture("value", response), "fixture", adapter, prompt), { code: "PROMPT_NOT_TYPED" });
  }
});

test("D14 positive control keeps ordinary focus and existing multiline normalization", async () => {
  const p = pageFixture({ focusLands: true });
  const res = await typePrompt(p.cdp, "fixture", adapter, prompt);
  assert.equal(res.typedChars, prompt.length);
  assert.equal(p.inserts, 1);
  const readback = "Review this  \n\n\nSee\nhttps://example.com/spec";
  assert.equal((await typePrompt(probeFixture("editable", { result: { value: readback } }), "fixture", adapter, prompt)).typedChars, prompt.length);
  assert.equal((await typePrompt(probeFixture("value", { result: { value: true } }), "fixture", adapter, prompt)).typedChars, prompt.length);
});
