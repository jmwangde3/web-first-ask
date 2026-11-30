import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import {
  isPromptTextMatch,
  normalizePromptText,
  typePrompt,
} from "../src/browser/driver.js";

// ---------------------------------------------------------------------------
// R46 — prompt-fold negative, TEST-ONLY. The round-45 live attempt at a
// negative sample used a zero-width character (`R45_NEGATIVE_\u200B_OK`)
// and completed, because `normalizePromptText` strips ZWSP before the
// comparison — the trigger was misconceived, and no prompt content was
// found (see `workspace/your_files/wfa-backlog-live-verification/
// R46-PROMPT-FOLD-NEGATIVE-DESIGN-2026-11-30.md`) that can RELIABLY
// make the live ChatGPT editor's read-back mismatch the typed text
// after round-45 normalization. So the negative is pinned here, at
// code level, and must NOT be attempted live:
//  - the ZWSP lesson is pinned below (a ZWSP-only difference matches);
//  - the "mistyped prompt" negative is pinned through the full
//    `typePrompt` path (insert -> read-back -> mismatch -> clear ->
//    one retry -> PROMPT_NOT_TYPED with the folded diagnosis).
// The truncation half of the negative is already pinned in
// `tests/r45-prompt-fold.test.js` (prefix truncation through the same
// path, plus the fake-page editor-clear test); this file does not
// re-pin it. No test here touches a live browser.
// ---------------------------------------------------------------------------

test("R46/prompt-fold-negative: ZWSP-only difference matches — the R45 live attempt was misconceived", () => {
  // normalizePromptText strips U+200B, so a prompt that differs from
  // the read-back ONLY by a zero-width space canonicalises identically
  // on both sides. Sending such a prompt live can never produce
  // PROMPT_NOT_TYPED; the R45 attempt (`R45_NEGATIVE_\u200B_OK`)
  // completing was the expected outcome, not a pass of the guard.
  // The ZWSP itself vanishes from both sides; the surrounding
  // underscores do not, so the stripped form keeps the double
  // underscore — and that double-vs-single underscore difference is
  // still a REAL mismatch (the comparison still discriminates).
  assert.equal(normalizePromptText("R45_NEGATIVE_\u200B_OK"), "R45_NEGATIVE__OK");
  assert.equal(isPromptTextMatch("R45_NEGATIVE_\u200B_OK", "R45_NEGATIVE__OK"), true);
  assert.equal(isPromptTextMatch("R45_NEGATIVE__OK", "R45_NEGATIVE_OK"), false);
});

test("R46/prompt-fold-negative: typePrompt mistyped prompt fails with folded diagnosis, clears, retries once", async () => {
  // One substituted character mid-prompt: the read-back is neither a
  // prefix nor whitespace/linkification noise, so the folded forms
  // differ at exactly the typo (offset 34 of 35). The error carries
  // lengths/offset only; no prompt fragments are persisted.
  const prompt = "Reply with exactly: R46_NEGATIVE_OK";
  const mistypedText = "Reply with exactly: R46_NEGATIVE_OX";
  const calls = [];
  let insertCalls = 0;

  const mockCdp = {
    send: async (method, params) => {
      if (method === "Input.insertText") {
        insertCalls += 1;
        return {};
      }
      if (method === "Runtime.evaluate") {
        calls.push({ method, params });
        if (params.expression.includes("selectNodeContents") || params.expression.includes("kind:")) {
          return { result: { value: { kind: "editable", replacedChars: 0 } } };
        }
        return { result: { value: mistypedText } };
      }
      return {};
    },
  };

  await assert.rejects(
    typePrompt(mockCdp, "session-1", chatgptAdapter, prompt),
    (err) => {
      assert.equal(err.code, "PROMPT_NOT_TYPED");
      assert.match(err.message, /Prompt text mismatch in editor/);
      assert.match(err.message, /folded observed length 35/);
      assert.match(err.message, /folded expected length 35/);
      assert.match(err.message, /first diff at offset 34/);
      assert.doesNotMatch(err.message, /NEGATIVE_OK/);
      assert.equal(err.details.foldedObservedLength, 35);
      assert.equal(err.details.foldedExpectedLength, 35);
      assert.equal(err.details.firstDiffOffset, 34);
      assert.equal(Object.hasOwn(err.details, "expectedFragment"), false);
      assert.equal(Object.hasOwn(err.details, "observedFragment"), false);
      return true;
    }
  );
  assert.equal(insertCalls, 2, "one retry, then the error rethrows");
  const clears = calls.filter((c) => String(c.params?.expression || "").includes("__wfaClearEditor__"));
  assert.equal(clears.length, 2, "the editor is cleared on each failed attempt");
});
