import test from "node:test";
import assert from "node:assert/strict";
import { typePrompt } from "../src/browser/driver.js";

// ---------------------------------------------------------------------------
// R39/item 2 — Claude prompt_not_typed (R38 live: observed 0, expected
// 33). Root cause, read from code: typePrompt's focus expression called
// el.focus() but NEVER verified the focus landed. Input.insertText
// inserts into the FOCUSED element — a bare focus() that does not land
// (ProseMirror after a re-render, a competing focus target) makes the
// insert silently go nowhere, and the read-back then finds an empty
// editor. Fix: the focus expression now reports focused + the editor
// centre; when focus did not land, the driver click-to-focuses with a
// trusted click and re-checks; and a PROMPT_NOT_TYPED gets one safe
// pre-submit retry (nothing was submitted, and the retry re-runs the
// focus step, which selects all contents first, so partial text is
// replaced, not appended). The failed run's composerCapture is on the
// Windows side and is not available here — the fix is from code.
// No test here touches a live browser.
// ---------------------------------------------------------------------------

const CLAUDE_ADAPTER = { id: "claude", editorSelector: 'div[contenteditable="true"]' };

// A fake page that models the live mechanism: focus() only lands when
// focusLands, Input.insertText only lands in the focused editor (and
// only after insertWorksAfter swallowed calls — a re-render race), a
// trusted mouse press inside the editor rect focuses it.
function makePage({ focusLands = true, insertWorksAfter = 0 } = {}) {
  const editor = {
    innerText: "",
    textContent: "",
    isConnected: true,
    getBoundingClientRect: () => ({ x: 100, y: 200, width: 400, height: 50 }),
    focus() {
      if (focusLands) doc.activeElement = editor;
    },
  };
  const doc = {
    activeElement: null,
    querySelector: (sel) => (String(sel).includes("contenteditable") ? editor : null),
    createRange: () => ({ selectNodeContents() {} }),
  };
  const selection = { removeAllRanges() {}, addRange() {} };
  return { doc, editor, selection, focusLands, insertWorksAfter };
}

function makeCdp(page) {
  const calls = [];
  let insertCalls = 0;
  const cdp = {
    calls,
    get insertCalls() { return insertCalls; },
    send: async (method, params = {}) => {
      calls.push({ method, params });
      if (method === "Runtime.evaluate") {
        const fn = new Function("document", "getSelection", `"use strict"; return (${params.expression});`);
        return { result: { value: fn(page.doc, () => page.selection) } };
      }
      if (method === "Input.insertText") {
        insertCalls += 1;
        if (page.doc.activeElement === page.editor && insertCalls > page.insertWorksAfter) {
          page.editor.innerText = params.text;
          page.editor.textContent = params.text;
        }
        return {};
      }
      if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
        const r = page.editor.getBoundingClientRect();
        if (params.x >= r.x && params.x <= r.x + r.width && params.y >= r.y && params.y <= r.y + r.height) {
          page.doc.activeElement = page.editor;
        }
        return {};
      }
      return {};
    },
  };
  return cdp;
}

const PROMPT = "R39_F5_CLAUDE prompt_not_typed fix";

test("R39/item 2: focus() does not land -> trusted click on the editor centre focuses it, insert succeeds, no retry", async () => {
  const page = makePage({ focusLands: false });
  const cdp = makeCdp(page);
  const res = await typePrompt(cdp, "sess-r39-focus", CLAUDE_ADAPTER, PROMPT);
  assert.equal(res.typedChars, PROMPT.length);
  const presses = cdp.calls.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mousePressed");
  assert.equal(presses.length, 1, "expected exactly one click-to-focus press");
  assert.deepEqual({ x: presses[0].params.x, y: presses[0].params.y }, { x: 300, y: 225 });
  assert.equal(cdp.insertCalls, 1, "no retry when the click fixed the focus");
  assert.equal(page.editor.innerText, PROMPT);
});

test("R39/item 2: first insert swallowed (re-render race) -> one safe pre-submit retry succeeds", async () => {
  const page = makePage({ focusLands: true, insertWorksAfter: 1 });
  const cdp = makeCdp(page);
  const res = await typePrompt(cdp, "sess-r39-retry", CLAUDE_ADAPTER, PROMPT);
  assert.equal(res.typedChars, PROMPT.length);
  assert.equal(cdp.insertCalls, 2, "expected the failed attempt + one retry");
  assert.equal(page.editor.innerText, PROMPT);
  // No click-to-focus: focus landed both times, so no mouse press.
  assert.equal(cdp.calls.filter((c) => c.params?.type === "mousePressed").length, 0);
});

test("R39/item 2: both attempts fail -> PROMPT_NOT_TYPED with observed/expected lengths, still fail-closed", async () => {
  const page = makePage({ focusLands: true, insertWorksAfter: Infinity });
  const cdp = makeCdp(page);
  await assert.rejects(
    () => typePrompt(cdp, "sess-r39-fail", CLAUDE_ADAPTER, PROMPT),
    (err) => {
      assert.equal(err.code, "PROMPT_NOT_TYPED");
      assert.match(err.message, /observed length 0/);
      assert.match(err.message, new RegExp(`expected ${PROMPT.length}`));
      return true;
    },
  );
  assert.equal(cdp.insertCalls, 2, "exactly one retry, then the error rethrows");
  assert.equal(page.editor.innerText, "");
});

test("R39/item 2: normal path unchanged — focus lands immediately, no click, single insert", async () => {
  const page = makePage({ focusLands: true });
  const cdp = makeCdp(page);
  const res = await typePrompt(cdp, "sess-r39-normal", CLAUDE_ADAPTER, PROMPT);
  assert.equal(res.typedChars, PROMPT.length);
  assert.equal(cdp.insertCalls, 1);
  assert.equal(cdp.calls.filter((c) => c.params?.type === "mousePressed").length, 0);
  assert.equal(page.editor.innerText, PROMPT);
});
