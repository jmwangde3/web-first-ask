import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import { confirmAttachmentsPostSubmit } from "../src/browser/driver.js";

// ---------------------------------------------------------------------------
// R20 item 1 — ChatGPT 提交后附件确认的假阴性.
// R19 live (target a5fb416): the attachment chip was on the page
// (screenshot), the prompt was submitted, yet the tool reported
// SUBMITTED_WITH_UNVERIFIED_ATTACHMENT. The post-submit check matched
// the rendered user turn with a bare `text.includes(full file name)`,
// but ChatGPT middle-truncates a long archive name in the rendered turn
// (the same class of truncation R13 fixed for the pre-submit chip:
// `wt-m-3be9809993d360a.txt`, 24 chars) so the bare includes never
// matches. The fix reuses the R13 ellipsis-tolerant `nameMatches`
// (shared with the pre-submit chip check via `attachmentNameMatchJs`)
// in buildAttachmentPostSubmitVerifyJs, and returns a
// `turnTextPreview` (first 300 chars of the latest user turn) that
// driver.confirmAttachmentsPostSubmit passes through into the
// attachmentPostSubmit evidence, so the next live round can tell
// "truncated" apart from "never rendered" and "really lost".
// Timeout stays 10 s and the fail-closed outcome is unchanged.
// No test here touches a live browser.
// ---------------------------------------------------------------------------

function makeElement({ text = "" } = {}) {
  const el = {
    innerText: text,
    textContent: text,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 12, height: 12 }),
    querySelectorAll: () => [],
    click() { el.clicked = true; },
  };
  return el;
}

function makePostSubmitDocument({ userTurns = [] } = {}) {
  return {
    querySelectorAll: (selector) => {
      if (String(selector).includes('data-message-author-role="user"')) return userTurns;
      return [];
    },
    querySelector: () => null,
  };
}

function makeVerifyDocument({ chips = [], sendButtons = [] } = {}) {
  return {
    querySelectorAll: (selector) => {
      if (String(selector).includes("composer-attachment")) return chips;
      if (String(selector).includes("send-button") || String(selector).includes("submit")) return sendButtons;
      return [];
    },
    querySelector: (selector) => {
      if (String(selector).includes("file")) return { files: [] };
      return null;
    },
  };
}

function runPageJs(js, documentStub) {
  return new Function("document", `"use strict"; return (${js});`)(documentStub);
}

const LONG_NAME = "wt-m-3be9809993d360a.txt";

test("R20 item 1: user turn renders the R19 long filename middle-truncated -> matched", () => {
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs([`/tmp/${LONG_NAME}`]);
  const res = runPageJs(js, makePostSubmitDocument({
    userTurns: [makeElement({ text: `Verify the repository in wt-m-3be98...d360a.txt` })],
  }));
  assert.equal(res.userTurns, 1);
  assert.deepEqual(res.matched, [true]);
  assert.deepEqual(res.fileNames, [LONG_NAME]);
});

test("R20 item 1: R13-style truncated token with a TXT label (no extension on the token) -> matched", () => {
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs([`/tmp/${LONG_NAME}`]);
  const res = runPageJs(js, makePostSubmitDocument({
    userTurns: [makeElement({ text: "TXT\nwt-m-3be98...d360a\nVerify the repository in the attachment." })],
  }));
  assert.deepEqual(res.matched, [true]);
});

test("R20 item 1: full filename in the user turn still matches", () => {
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs([`/tmp/${LONG_NAME}`]);
  const res = runPageJs(js, makePostSubmitDocument({
    userTurns: [makeElement({ text: `Verify the repository in ${LONG_NAME}` })],
  }));
  assert.deepEqual(res.matched, [true]);
});

test("R20 item 1: user turn with a genuinely different file -> not matched", () => {
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs([`/tmp/${LONG_NAME}`]);
  const res = runPageJs(js, makePostSubmitDocument({
    userTurns: [makeElement({ text: "Verify the repository in other-bundle.zip\nNo file is attached" })],
  }));
  assert.deepEqual(res.matched, [false]);
});

test("R20 item 1: truncated token with the right prefix but a different suffix -> not matched", () => {
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs([`/tmp/${LONG_NAME}`]);
  const res = runPageJs(js, makePostSubmitDocument({
    userTurns: [makeElement({ text: "Verify the repository in wt-m-3be98...d360b.txt" })],
  }));
  assert.deepEqual(res.matched, [false]);
});

test("R20 item 1: same stem, different extension label, truncated -> not matched", () => {
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs(["/tmp/d3-attachment-chat-r2.txt"]);
  const res = runPageJs(js, makePostSubmitDocument({
    userTurns: [makeElement({ text: "MD\nd3-attachm...nt-chat-r2" })],
  }));
  assert.deepEqual(res.matched, [false]);
});

test("R20 item 1: diagnostics carry the latest user turn's text preview (first 300 chars)", () => {
  const turnText = `Verify the repository in ${LONG_NAME} ` + "x".repeat(500);
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs([`/tmp/${LONG_NAME}`]);
  const res = runPageJs(js, makePostSubmitDocument({
    userTurns: [makeElement({ text: turnText })],
  }));
  assert.deepEqual(res.matched, [true]);
  assert.equal(typeof res.turnTextPreview, "string");
  assert.equal(res.turnTextPreview.length, 300);
  // innerText + textContent are joined, so the preview holds the turn
  // text twice; it must still start with the turn text itself.
  assert.ok(res.turnTextPreview.startsWith(`Verify the repository in ${LONG_NAME}`));
  const empty = runPageJs(js, makePostSubmitDocument({ userTurns: [] }));
  assert.equal(empty.userTurns, 0);
  assert.deepEqual(empty.matched, [false]);
  assert.equal(empty.turnTextPreview, "");
});

test("R20 item 1: the pre-submit chip check shares the same matcher (truncated chip -> present)", () => {
  const js = chatgptAdapter.buildAttachmentVerifyJs([`/tmp/${LONG_NAME}`]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeElement({ text: "TXT\nwt-m-3be98...d360a" })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, true);
  assert.deepEqual(res.matched, [true]);
});

test("R20 item 1: driver confirm passes turnTextPreview through on success and on failure", async () => {
  // Mock CDP that really evaluates the adapter JS against a fake DOM,
  // so the driver path is exercised end to end (not just canned diag).
  const evaluatingCdp = (doc) => ({
    send: async (method, params = {}) => {
      if (method !== "Runtime.evaluate") return {};
      return { result: { value: runPageJs(params.expression, doc) } };
    },
  });
  let fakeNow = 1000;
  const tick = { sleep: async () => { fakeNow += 500; }, now: () => fakeNow };

  const confirmed = await confirmAttachmentsPostSubmit(
    evaluatingCdp(makePostSubmitDocument({
      userTurns: [makeElement({ text: `Verify the repository in wt-m-3be98...d360a.txt` })],
    })),
    "sess-r20", chatgptAdapter, [`/tmp/${LONG_NAME}`],
    { ...tick, baselineUserTurns: 0, timeoutMs: 10000, intervalMs: 500 },
  );
  assert.equal(confirmed.confirmed, true);
  assert.deepEqual(confirmed.matched, [true]);
  assert.equal(typeof confirmed.turnTextPreview, "string");
  assert.ok(confirmed.turnTextPreview.includes("wt-m-3be98...d360a.txt"));

  // Failure path: the turn rendered but the file is really absent — the
  // preview must still arrive so the next round sees what was there.
  fakeNow = 1000;
  const noFile = await confirmAttachmentsPostSubmit(
    evaluatingCdp(makePostSubmitDocument({
      userTurns: [makeElement({ text: "No file is attached to this conversation." })],
    })),
    "sess-r20", chatgptAdapter, [`/tmp/${LONG_NAME}`],
    { ...tick, baselineUserTurns: 0, timeoutMs: 1000, intervalMs: 500 },
  );
  assert.equal(noFile.confirmed, false);
  assert.equal(noFile.reason, "attachment_not_in_user_turn");
  assert.equal(typeof noFile.turnTextPreview, "string");
  assert.ok(noFile.turnTextPreview.includes("No file is attached"));
});

test("R20 item 1: driver confirm timeout keeps the existing user_turn_not_rendered reason", async () => {
  let fakeNow = 1000;
  const tick = { sleep: async () => { fakeNow += 500; }, now: () => fakeNow };
  const neverRendered = await confirmAttachmentsPostSubmit(
    { send: async () => ({ result: { value: { userTurns: 0, matched: [false], fileNames: [LONG_NAME], turnTextPreview: "" } } }) },
    "sess-r20", chatgptAdapter, [`/tmp/${LONG_NAME}`],
    { ...tick, baselineUserTurns: 0, timeoutMs: 1000, intervalMs: 500 },
  );
  assert.equal(neverRendered.confirmed, false);
  assert.equal(neverRendered.reason, "user_turn_not_rendered");
  assert.equal(neverRendered.turnTextPreview, "");
});
