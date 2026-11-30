import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import {
  buildClearEditorJs,
  describePromptMismatch,
  foldEditorLines,
  isPromptTextMatch,
  normalizePromptText,
  typePrompt,
} from "../src/browser/driver.js";

// ---------------------------------------------------------------------------
// R45/item 1 — prompt fold: the read-back comparison must tolerate the
// three shapes a real composer round-trip produces — trailing
// whitespace per line, space-only blank lines, and a linkification
// newline inserted before http(s):// URLs — while still rejecting a
// real truncation. A PROMPT_NOT_TYPED failure must carry the FOLDED
// lengths plus the first-diff offset/fragment (so a truncation is
// distinguishable from whitespace/linkification noise) and must clear
// the editor so no residue pollutes the next request. W1 folding and
// the R41 union scan are untouched by this change; the W1 cases below
// guard the folding behaviour. No test here touches a live browser.
// ---------------------------------------------------------------------------

test("R45/item 1: normalizePromptText strips trailing whitespace per line and space-only blank lines", () => {
  assert.equal(
    normalizePromptText("line one   \nline two\t\n   \nline three  "),
    "line one\nline two\n\nline three"
  );
  // Leading whitespace on interior lines (code indentation) is
  // untouched; the first line's leading whitespace is removed by the
  // pre-existing whole-string trim.
  assert.equal(normalizePromptText("  const x = 1;\n    const y = 2;  "), "const x = 1;\n    const y = 2;");
});

test("R45/item 1: isPromptTextMatch tolerates trailing whitespace per line", () => {
  assert.equal(isPromptTextMatch("first line\nsecond line", "first line   \nsecond line\t"), true);
  assert.equal(isPromptTextMatch("first line   \nsecond line", "first line\nsecond line"), true);
});

test("R45/item 1: isPromptTextMatch tolerates space-only blank lines", () => {
  assert.equal(isPromptTextMatch("para one\n\npara two", "para one\n   \npara two"), true);
  assert.equal(isPromptTextMatch("a\nb", "a\n \n \nb"), true);
  assert.equal(isPromptTextMatch("a\n\nb", "a\n\t\nb"), true);
});

test("R45/item 1: isPromptTextMatch tolerates a linkification newline before http(s):// URLs", () => {
  assert.equal(
    isPromptTextMatch("see https://example.com/docs for details", "see\nhttps://example.com/docs for details"),
    true
  );
  assert.equal(
    isPromptTextMatch("see http://example.com/docs", "see\nhttp://example.com/docs"),
    true
  );
  // URL after a paragraph break vs inline: same canonical form.
  assert.equal(isPromptTextMatch("intro\n\nhttps://example.com", "intro https://example.com"), true);
  // Several URLs in one prompt.
  assert.equal(
    isPromptTextMatch(
      "check http://x.co/a and https://y.co/b now",
      "check\nhttp://x.co/a and\nhttps://y.co/b now"
    ),
    true
  );
  // A URL at the very start has no preceding newline to fold.
  assert.equal(isPromptTextMatch("https://example.com", "https://example.com"), true);
});

test("R45/item 1: isPromptTextMatch still rejects real truncation and content changes", () => {
  const prompt = "# Title\n\nParagraph one\n\nImportant instructions that must not be lost";
  assert.equal(isPromptTextMatch(prompt, "# Title\n\nParagraph one"), false);
  assert.equal(isPromptTextMatch("const x = 1;\nconst y = 2;", "const x = 1; const y = 2;"), false);
  assert.equal(isPromptTextMatch("{\n    const x\n}", "{\n const x\n}"), false);
  assert.equal(isPromptTextMatch("# Heading\n\nFirst...\n\n- item one", "# Heading\n\nFirst paragraph...\n\n- item one"), false);
});

test("R45/item 1: W1 folding still works — ProseMirror multi-newline expansion matches", () => {
  const expectedMd = "# Heading\n\nFirst paragraph...\n\n- item one\n- item two\n\n```js\n  const y = 2;\n```";
  const observedMd = "# Heading\n\n\n\n\nFirst paragraph...\n\n\n\n\n- item one\n\n- item two\n\n\n\n```js\n  const y = 2;\n```";
  assert.equal(isPromptTextMatch(expectedMd, observedMd), true);
  assert.equal(foldEditorLines("a\n\n\nb"), "a\nb");
});

test("R45/item 1: describePromptMismatch reports lengths and offset without prompt fragments", () => {
  const expected = "# Title\n\nParagraph one\n\nImportant instructions that must not be lost";
  const observed = "# Title\n\nParagraph one";
  const d = describePromptMismatch(expected, observed);
  // Folded: "# Title\nParagraph one\nImportant instructions that must not be lost" (66)
  // vs "# Title\nParagraph one" (21); the observed is a prefix, so the
  // first diff sits at the end of the shorter side.
  assert.equal(d.foldedExpectedLength, 66);
  assert.equal(d.foldedObservedLength, 21);
  assert.equal(d.firstDiffOffset, 21);
  assert.equal(Object.hasOwn(d, "expectedFragment"), false);
  assert.equal(Object.hasOwn(d, "observedFragment"), false);

  // Mid-string content change: offset points at the changed word, but
  // neither side's prompt fragment is returned.
  const mid = describePromptMismatch("alpha beta gamma", "alpha beta delta");
  assert.equal(mid.firstDiffOffset, 11);
  assert.equal(Object.hasOwn(mid, "expectedFragment"), false);
  assert.equal(Object.hasOwn(mid, "observedFragment"), false);

  // Whitespace-only difference: folded forms are identical, so the
  // offset is the (shared) folded length — not a truncation.
  const ws = describePromptMismatch("a  \n\nb", "a\nb");
  assert.equal(ws.foldedExpectedLength, ws.foldedObservedLength);
  assert.equal(ws.firstDiffOffset, ws.foldedExpectedLength);
});

test("R45/item 1: typePrompt succeeds when the read-back has trailing spaces, space-only blank lines and a linkification newline", async () => {
  const prompt = "Review this doc\n\nSee https://example.com/guide for the spec\n\nReply with exactly: DONE";
  const domInnerText = "Review this doc   \n   \nSee\nhttps://example.com/guide for the spec\t\n\nReply with exactly: DONE";

  const mockCdp = {
    send: async (method, params) => {
      if (method === "Input.insertText") return {};
      if (method === "Runtime.evaluate") {
        if (params.expression.includes("selectNodeContents") || params.expression.includes("kind:")) {
          return { result: { value: { kind: "editable", replacedChars: 0 } } };
        }
        return { result: { value: domInnerText } };
      }
      return {};
    },
  };

  const res = await typePrompt(mockCdp, "session-1", chatgptAdapter, prompt);
  assert.equal(res.typedChars, prompt.length);
  assert.equal(res.replacedChars, 0);
});

test("R45/item 1: typePrompt truncation failure carries folded lengths + first-diff offset without prompt content", async () => {
  const prompt = "# Title\n\nParagraph one\n\nImportant instructions that must not be lost";
  const truncatedText = "# Title\n\nParagraph one";

  const mockCdp = {
    send: async (method, params) => {
      if (method === "Input.insertText") return {};
      if (method === "Runtime.evaluate") {
        if (params.expression.includes("selectNodeContents") || params.expression.includes("kind:")) {
          return { result: { value: { kind: "editable", replacedChars: 0 } } };
        }
        return { result: { value: truncatedText } };
      }
      return {};
    },
  };

  await assert.rejects(
    typePrompt(mockCdp, "session-1", chatgptAdapter, prompt),
    (err) => {
      assert.equal(err.code, "PROMPT_NOT_TYPED");
      assert.match(err.message, /Prompt text mismatch in editor/);
      // Legacy (pre-fold) pair is preserved for existing readers.
      assert.match(err.message, /observed length 22/);
      assert.match(err.message, /expected 68/);
      // Folded pair + first diff: a truncation, not whitespace noise.
      assert.match(err.message, /folded observed length 21/);
      assert.match(err.message, /folded expected length 66/);
      assert.match(err.message, /first diff at offset 21/);
      assert.doesNotMatch(err.message, /Important/);
      assert.equal(err.details.foldedObservedLength, 21);
      assert.equal(err.details.foldedExpectedLength, 66);
      assert.equal(err.details.firstDiffOffset, 21);
      assert.equal(Object.hasOwn(err.details, "expectedFragment"), false);
      assert.equal(Object.hasOwn(err.details, "observedFragment"), false);
      return true;
    }
  );
});

// A fake page that executes the real driver JS (same harness shape as
// the R39 typePrompt tests): the editor keeps one backing text store
// behind innerText/textContent, Input.insertText lands only a prefix
// (the truncation), and there is no execCommand, so the clear must
// fall through to the textContent/innerText fallback.
function makeTruncatingPage() {
  let text = "";
  const editor = {
    get innerText() { return text; },
    set innerText(v) { text = String(v ?? ""); },
    get textContent() { return text; },
    set textContent(v) { text = String(v ?? ""); },
    isConnected: true,
    getBoundingClientRect: () => ({ x: 100, y: 200, width: 400, height: 50 }),
    focus() { doc.activeElement = editor; },
  };
  const doc = {
    activeElement: null,
    querySelector: (sel) => (String(sel).includes("contenteditable") ? editor : null),
    createRange: () => ({ selectNodeContents() {} }),
  };
  const selection = { removeAllRanges() {}, addRange() {} };
  return {
    doc, editor, selection,
    get text() { return text; },
    set text(v) { text = v; },
  };
}

test("R45/item 1: typePrompt failure clears the editor so no residue pollutes the next request", async () => {
  const page = makeTruncatingPage();
  const adapter = { id: "claude", editorSelector: 'div[contenteditable="true"]' };
  const prompt = "R45_FOLD_CLAUDE prompt_not_typed clear";
  const calls = [];
  let insertCalls = 0;
  const mockCdp = {
    calls,
    send: async (method, params = {}) => {
      calls.push({ method, params });
      if (method === "Runtime.evaluate") {
        const fn = new Function("document", "getSelection", `"use strict"; return (${params.expression});`);
        return { result: { value: fn(page.doc, () => page.selection) } };
      }
      if (method === "Input.insertText") {
        insertCalls += 1;
        // Only a prefix lands — the read-back mismatches.
        page.text = params.text.slice(0, 12);
        return {};
      }
      return {};
    },
  };

  await assert.rejects(
    typePrompt(mockCdp, "sess-r45-clear", adapter, prompt),
    (err) => err.code === "PROMPT_NOT_TYPED"
  );
  assert.equal(insertCalls, 2, "one retry, then the error rethrows");
  const clears = calls.filter((c) => String(c.params?.expression || "").includes("__wfaClearEditor__"));
  assert.equal(clears.length, 2, "the editor is cleared on each failed attempt");
  assert.equal(page.text, "", "no residue left in the editor after the failure");
});

test("R45/item 1: buildClearEditorJs (editable) clears via select-all + execCommand when available", () => {
  let text = "stale residue";
  const editor = {
    get innerText() { return text; },
    set innerText(v) { text = String(v ?? ""); },
    get textContent() { return text; },
    set textContent(v) { text = String(v ?? ""); },
    focus() {},
  };
  const doc = {
    querySelector: () => editor,
    createRange: () => ({ selectNodeContents() {} }),
    execCommand: () => { text = ""; return true; },
  };
  const selection = { removeAllRanges() {}, addRange() {} };
  const js = buildClearEditorJs({ editorSelector: 'div[contenteditable="true"]' }, "editable");
  const fn = new Function("document", "getSelection", `"use strict"; return (${js});`);
  assert.equal(fn(doc, () => selection), true);
  assert.equal(text, "");
});

test("R45/item 1: buildClearEditorJs (value) clears a textarea via the native setter + input event", () => {
  const dispatched = [];
  const el = {
    value: "stuck text",
    dispatchEvent(ev) { dispatched.push(ev.type); },
  };
  const doc = { querySelector: () => el };
  const js = buildClearEditorJs({ editorSelector: "textarea" }, "value");
  const fn = new Function("document", `"use strict"; return (${js});`);
  assert.equal(fn(doc), true);
  assert.equal(el.value, "");
  assert.deepEqual(dispatched, ["input"]);
});

test("R45/item 1: typePrompt value-branch setter failure carries the folded diagnosis and clears the editor", async () => {
  const adapter = { id: "gemini", editorSelector: "textarea" };
  const prompt = "Reply with exactly: R45_VALUE";
  const stuckValue = "Reply with exactly: R45_";
  const calls = [];
  const mockCdp = {
    send: async (method, params = {}) => {
      calls.push({ method, params });
      if (method === "Runtime.evaluate") {
        const expr = String(params?.expression || "");
        if (expr.includes("__wfaClearEditor__")) return { result: { value: true } };
        if (expr.includes("Object.getOwnPropertyDescriptor")) return { result: { value: false } };
        if (expr.includes("return el.value ||")) return { result: { value: stuckValue } };
        return { result: { value: { kind: "value", replacedChars: 0 } } };
      }
      return {};
    },
  };

  await assert.rejects(
    typePrompt(mockCdp, "sess-r45-value", adapter, prompt),
    (err) => {
      assert.equal(err.code, "PROMPT_NOT_TYPED");
      assert.match(err.message, /first diff at offset/);
      assert.equal(err.details.foldedExpectedLength, prompt.length);
      assert.equal(err.details.foldedObservedLength, stuckValue.length);
      return true;
    }
  );
  assert.ok(
    calls.some((c) => String(c.params?.expression || "").includes("__wfaClearEditor__")),
    "the value editor is cleared on failure"
  );
});
