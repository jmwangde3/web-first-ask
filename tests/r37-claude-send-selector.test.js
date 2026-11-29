import test from "node:test";
import assert from "node:assert/strict";
import * as claudeAdapter from "../src/browser/adapters/claude.js";

// ---------------------------------------------------------------------------
// R37/item 6 — Claude send button, verified against a live DOM capture
// (claude.ai/new, Chinese UI, logged in, 2026-11-29; empty + typed
// `wfa-dom-probe-1129`, no message sent, no session created).
//
// Captured facts the mocks below encode — nothing else is assumed:
// - The send button EXISTS: BUTTON, aria-label="发送消息", type=button,
//   disabled=true with an empty composer, disabled=false after typing,
//   rect (1156,541,28,28), icon content (no "Send" text). It is the
//   ONLY candidate that became enabled after typing.
// - There is NO type=submit button on the page at all — that is why the
//   R36 sendSelector (English "Send message"/"Send"/type=submit) matched
//   nothing live and R36 reported send_button_missing.
// - Editor: DIV "tiptap ProseMirror ProseMirror-focused", role=textbox,
//   aria-label="输入您发送给 Claude 的提示词"; the adapter's
//   editorSelector (div[contenteditable="true"]) is language-neutral and
//   is NOT changed here.
// - File input: one input[type=file], id="chat-input-file-upload-onpage",
//   aria-label="上传文件", hidden 0x0, disabled=false; the generic
//   input[type="file"] hook matches it and is NOT changed here.
// No test here touches a live browser.
// ---------------------------------------------------------------------------

const OLD_SEND_SELECTOR =
  'button[aria-label="Send message"], button[aria-label="Send"], button[type="submit"]';

function makeButton({ ariaLabel, type = "button", disabled = false, width = 28, height = 28 } = {}) {
  const el = {
    tagName: "BUTTON",
    disabled,
    clicked: false,
    innerText: "",
    textContent: "",
    getAttribute: (name) => {
      if (name === "aria-label") return ariaLabel;
      if (name === "type") return type;
      if (name === "aria-disabled") return disabled ? "true" : null;
      return null;
    },
    getBoundingClientRect: () => ({ x: 1156, y: 541, width, height }),
    querySelectorAll: () => [],
    querySelector: () => null,
    click() { el.clicked = true; },
  };
  return el;
}

function makeChip(text) {
  return {
    innerText: text,
    textContent: text,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 120, height: 32 }),
    querySelectorAll: () => [],
    querySelector: () => null,
    click() {},
  };
}

function makeEditor() {
  return {
    tagName: "DIV",
    className: "tiptap ProseMirror ProseMirror-focused",
    innerText: "",
    textContent: "",
    getAttribute: (name) => {
      if (name === "contenteditable") return "true";
      if (name === "role") return "textbox";
      if (name === "aria-label") return "输入您发送给 Claude 的提示词";
      return null;
    },
    getBoundingClientRect: () => ({ x: 552, y: 485, width: 632, height: 50 }),
    querySelectorAll: () => [],
    querySelector: () => null,
  };
}

// Mock of the captured Chinese-UI page. querySelectorAll routes on the
// selector text the way the real page would: only the Chinese aria-label
// arm matches the send button; the English arms and type=submit match
// nothing (there is no such button on the page).
function makeChineseDom({ sendDisabled = true, chips = [], fileInput = { files: [] }, editor = null } = {}) {
  const sendBtn = makeButton({ ariaLabel: "发送消息", type: "button", disabled: sendDisabled });
  return {
    title: "新建会话 - Claude",
    sendBtn,
    querySelectorAll: (selector) => {
      const sel = String(selector);
      if (sel.includes("发送消息")) return [sendBtn];
      if (sel.includes("file-chip") || sel.includes("attachment-chip")) return chips;
      return [];
    },
    querySelector: (selector) => {
      const sel = String(selector);
      if (sel.includes("contenteditable")) return editor;
      if (sel.includes("file")) return fileInput;
      return null;
    },
  };
}

function runPageJs(js, documentStub, locationStub = { hostname: "claude.ai", pathname: "/new" }) {
  return new Function("document", "location", `"use strict"; return (${js});`)(documentStub, locationStub);
}

test("R37/item 6 F5: sendSelector is bilingual — Chinese arm first, English arms kept", () => {
  const sel = claudeAdapter.sendSelector;
  assert.ok(sel.includes('button[aria-label="发送消息"]'), "Chinese arm missing");
  assert.ok(sel.includes('button[aria-label="Send message"]'), "English arm missing");
  assert.ok(sel.includes('button[aria-label="Send"]'), "English short arm missing");
  assert.ok(sel.includes('button[type="submit"]'), "type=submit arm missing");
  assert.ok(sel.indexOf("发送消息") < sel.indexOf("Send message"), "Chinese arm should come first");
});

test("R37/item 6 F5: new selector matches exactly the one Chinese send button; old selector matches nothing", () => {
  const doc = makeChineseDom({ sendDisabled: true });
  const matched = doc.querySelectorAll(claudeAdapter.sendSelector);
  assert.equal(matched.length, 1);
  assert.equal(matched[0].getAttribute("aria-label"), "发送消息");
  assert.equal(matched[0].getAttribute("type"), "button");
  // The R36 selector, evaluated against the same page, matches nothing:
  // no "Send message"/"Send" aria-label and no type=submit button exist.
  assert.deepEqual(doc.querySelectorAll(OLD_SEND_SELECTOR), []);
});

test("R37/item 6 F5: sendReady is false with an empty composer, true after typing", () => {
  const emptyJs = claudeAdapter.buildAttachmentVerifyJs(["/tmp/bundle.zip"]);
  const empty = runPageJs(emptyJs, makeChineseDom({
    sendDisabled: true,
    chips: [makeChip("bundle.zip")],
  }));
  assert.equal(empty.sendReady, false);
  assert.equal(empty.present, false);

  const typedJs = claudeAdapter.buildAttachmentVerifyJs(["/tmp/bundle.zip"]);
  const typed = runPageJs(typedJs, makeChineseDom({
    sendDisabled: false,
    chips: [makeChip("bundle.zip")],
  }));
  assert.equal(typed.sendReady, true);
  assert.deepEqual(typed.matched, [true]);
  assert.deepEqual(typed.visibleMatched, [true]);
  assert.equal(typed.present, true);
});

test("R37/item 6 F5: login probe finds the tiptap editor via the unchanged generic selector", () => {
  const probe = runPageJs(
    claudeAdapter.buildLoginProbeJs(),
    makeChineseDom({ editor: makeEditor() }),
    { hostname: "claude.ai", pathname: "/new" },
  );
  assert.equal(probe.loggedIn, true);
  assert.equal(probe.signedIn, true);
  assert.equal(probe.signedOut, false);
  // The editor selector itself is language-neutral, not English-only,
  // so it is unchanged by this round.
  assert.equal(claudeAdapter.editorSelector, 'div[contenteditable="true"]');
  // The file-input hook is likewise unchanged: the generic hook matches
  // the single live input (id chat-input-file-upload-onpage).
  assert.equal(claudeAdapter.fileInputSelector, "input[type=\"file\"]");
});
