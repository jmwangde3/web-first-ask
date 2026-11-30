import test, { after } from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";

// ---------------------------------------------------------------------------
// R57/item 3 — ChatGPT EN UI selectors, from the round-56 live capture
// (--lang=en-US, 2026-12-01): trigger button aria-label="Add files and
// more"; four file inputs — "Take a photo" (image/*), "Attach photos or
// videos" (image/*,video/*), "Attach photos" (image/*), "Attach files"
// (empty accept). Only "Attach files" is the general attach target; the
// other three are photo/video-only and must never receive an arbitrary
// file. No other English literal is guessed.
// Fake-DOM execution follows tests/r19-chatgpt-attach-preaction.test.js
// (runPageJs + makeDocument/makeElement + window.getComputedStyle stub).
// ---------------------------------------------------------------------------

// Minimal CSS matcher: tag, .class, [attr="v"], [attr^="v"], [attr*="v"],
// comma-separated lists. Only the shapes used by the adapter selectors.
function matchesPart(el, part) {
  const tagMatch = part.match(/^([a-zA-Z][\w-]*)/);
  if (tagMatch && el.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
  const rest = tagMatch ? part.slice(tagMatch[1].length) : part;
  const tokens = rest.match(/(\.[\w-]+|\[[^\]]+\])/g) || [];
  if (tokens.join("") !== rest) return false;
  const classes = String(el.className || "").split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    if (token.startsWith(".")) {
      if (!classes.includes(token.slice(1))) return false;
      continue;
    }
    const attr = token.match(/^\[([\w-]+)(\^=|\*=|=)"([^"]*)"\]$/);
    if (!attr) return false;
    const value = el.getAttribute(attr[1]);
    if (typeof value !== "string") return false;
    if (attr[2] === "=" && value !== attr[3]) return false;
    if (attr[2] === "^=" && !value.startsWith(attr[3])) return false;
    if (attr[2] === "*=" && !value.includes(attr[3])) return false;
  }
  return true;
}

function makeElement({ tag = "BUTTON", text = "", ariaLabel = null, role = null, type = null, accept = null, className = "", disabled = false, hidden = false, onClick = null } = {}) {
  const el = {
    tagName: tag.toUpperCase(),
    className,
    innerText: text,
    textContent: text,
    disabled,
    isConnected: true,
    clicked: false,
    parentElement: null,
    files: [],
    getAttribute: (name) => {
      if (name === "aria-label") return ariaLabel;
      if (name === "role") return role;
      if (name === "type") return type;
      if (name === "accept") return accept;
      if (name === "aria-disabled") return disabled ? "true" : null;
      return null;
    },
    getBoundingClientRect: () => (hidden ? { width: 0, height: 0 } : { width: 12, height: 12 }),
    querySelectorAll: () => [],
    querySelector: () => null,
    closest: () => null,
    click() {
      el.clicked = true;
      if (typeof onClick === "function") onClick();
    },
  };
  return el;
}

function makeDocument(elements) {
  return {
    title: "ChatGPT",
    querySelector: (selector) => {
      for (const part of String(selector).split(",")) {
        const hit = elements.find((el) => matchesPart(el, part.trim()));
        if (hit) return hit;
      }
      return null;
    },
    querySelectorAll: (selector) => {
      const out = [];
      for (const part of String(selector).split(",")) {
        for (const el of elements) {
          if (matchesPart(el, part.trim()) && !out.includes(el)) out.push(el);
        }
      }
      return out;
    },
  };
}

const savedWindow = globalThis.window;
globalThis.window = {
  getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
};
after(() => {
  if (savedWindow === undefined) delete globalThis.window;
  else globalThis.window = savedWindow;
});

function runPageJs(js, documentStub, locationStub = { hostname: "chatgpt.com", pathname: "/c/abc" }) {
  return new Function("document", "location", `"use strict"; return (${js});`)(documentStub, locationStub);
}

// The four live EN file inputs, in the captured order, with the captured
// accept attributes ("Attach files" has an empty accept — the general
// input; the other three are photo/video-only).
function englishFileInputs({ attachFilesDisabled = false } = {}) {
  return [
    makeElement({ tag: "INPUT", type: "file", ariaLabel: "Take a photo", accept: "image/*" }),
    makeElement({ tag: "INPUT", type: "file", ariaLabel: "Attach photos or videos", accept: "image/*,video/*" }),
    makeElement({ tag: "INPUT", type: "file", ariaLabel: "Attach photos", accept: "image/*" }),
    makeElement({ tag: "INPUT", type: "file", ariaLabel: "Attach files", accept: "", disabled: attachFilesDisabled }),
  ];
}

test("R57 chatgpt EN selectors: trigger is 'Add files and more', file input is 'Attach files'", () => {
  assert.ok(chatgptAdapter.uploadTriggerSelector.includes('button[aria-label="添加文件等内容"]'));
  assert.ok(chatgptAdapter.uploadTriggerSelector.includes('button[aria-label="Add files and more"]'));
  // The old bare "Add files" candidate never matched the live UI — it
  // must be gone, not kept alongside the corrected literal. The closing
  // `"]` distinguishes it from the "Add files and more" substring.
  assert.ok(!chatgptAdapter.uploadTriggerSelector.includes('button[aria-label="Add files"]'));
  assert.ok(chatgptAdapter.fileInputSelector.includes('input[type="file"][aria-label="附加文件"]'));
  assert.ok(chatgptAdapter.fileInputSelector.includes('input[type="file"][aria-label="Attach files"]'));
  // The photo-only inputs are not attach targets: none of their literals
  // may appear in the file-input selector.
  for (const label of ["Take a photo", "Attach photos or videos", "Attach photos"]) {
    assert.ok(!chatgptAdapter.fileInputSelector.includes(label), `fileInputSelector must not match ${label}`);
  }
});

test("R57 chatgpt EN selectors: fileInputSelector picks the general input, not the photo inputs", () => {
  const inputs = englishFileInputs();
  const doc = makeDocument(inputs);
  assert.equal(doc.querySelectorAll('input[type="file"]').length, 4);
  const picked = doc.querySelector(chatgptAdapter.fileInputSelector);
  assert.ok(picked, "fileInputSelector must match an input on the EN UI");
  assert.equal(picked.getAttribute("aria-label"), "Attach files");
  assert.equal(picked.getAttribute("accept"), "");
});

test("R57 chatgpt EN selectors: trigger selector matches 'Add files and more', not a bare 'Add files' decoy", () => {
  const decoy = makeElement({ tag: "BUTTON", ariaLabel: "Add files" });
  const trigger = makeElement({ tag: "BUTTON", ariaLabel: "Add files and more" });
  // Decoy first in document order: a selector matching the old literal
  // would return it.
  const doc = makeDocument([decoy, trigger]);
  const picked = doc.querySelector(chatgptAdapter.uploadTriggerSelector);
  assert.ok(picked, "uploadTriggerSelector must match on the EN UI");
  assert.equal(picked.getAttribute("aria-label"), "Add files and more");
  assert.equal(picked, trigger);
});

test("R57 chatgpt buildUploadJs on EN UI: trigger click enables the 'Attach files' input", async () => {
  const inputs = englishFileInputs({ attachFilesDisabled: true });
  const attachFilesInput = inputs[3];
  const trigger = makeElement({
    tag: "BUTTON",
    ariaLabel: "Add files and more",
    onClick: () => { attachFilesInput.disabled = false; },
  });
  const doc = makeDocument([trigger, ...inputs]);
  const result = await runPageJs(chatgptAdapter.buildUploadJs(), doc);
  assert.equal(result.success, true);
  assert.equal(result.step, "trigger_enabled_input");
  assert.equal(trigger.clicked, true);
});
