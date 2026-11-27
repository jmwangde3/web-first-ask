import test, { after } from "node:test";
import assert from "node:assert/strict";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";

// ---------------------------------------------------------------------------
// F12 — Bilingual EN/ZH selectors (2026-11-27, live verification of muse
// 4f6577c on a zh-CN UI: D3-VERIFY-2026-11-27-muse-4f6577c.md §2).
// Pristine 4f6577c could not run D3 on a Chinese UI at all: the upload
// trigger is button[aria-label="上传和工具"] (not "Upload & tools") and the
// send button is button[aria-label="发送"] ("发送消息" is gone).
// Every test below fails on pre-fix code (verified with
// `git stash push -- src/`) and passes with the fix; each test also pins
// the English behaviour so the fix cannot silently drop it. No test here
// touches a live browser: the fixtures are minimal fake-DOM elements and
// a small CSS matcher for exactly the selector shapes the adapters use.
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

function makeElement({ tag = "BUTTON", text = "", ariaLabel = null, role = null, type = null, accept = null, className = "", disabled = false, hidden = false } = {}) {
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
    click() { el.clicked = true; },
  };
  return el;
}

function makeDocument(elements) {
  return {
    title: "Gemini",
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

// buildUploadJs calls window.getComputedStyle; provide a visible stub.
const savedWindow = globalThis.window;
globalThis.window = {
  getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
};
after(() => {
  if (savedWindow === undefined) delete globalThis.window;
  else globalThis.window = savedWindow;
});

function runPageJs(js, documentStub, locationStub = { hostname: "gemini.google.com", pathname: "/app" }) {
  return new Function("document", "location", `"use strict"; return (${js});`)(documentStub, locationStub);
}

function geminiFileInput() {
  return makeElement({ tag: "INPUT", type: "file", accept: ".txt", className: "hidden-file-input" });
}

test("F12 gemini sendSelector matches the live Chinese send button (发送)", () => {
  assert.ok(geminiAdapter.sendSelector.includes('button[aria-label="Send message"]'));
  assert.ok(geminiAdapter.sendSelector.includes('button[aria-label="发送消息"]'));
  assert.ok(geminiAdapter.sendSelector.includes('button[aria-label="发送"]'));
  // English UI still matches.
  const enDoc = makeDocument([makeElement({ ariaLabel: "Send message" })]);
  assert.equal(enDoc.querySelector(geminiAdapter.sendSelector).getAttribute("aria-label"), "Send message");
  // Chinese UI (live 2026-11-27): the button is aria-label="发送", not "发送消息".
  const zhDoc = makeDocument([makeElement({ ariaLabel: "发送" })]);
  const zhBtn = zhDoc.querySelector(geminiAdapter.sendSelector);
  assert.ok(zhBtn, "sendSelector must match button[aria-label=\"发送\"]");
  assert.equal(zhBtn.getAttribute("aria-label"), "发送");
});

test("F12 gemini uploadTriggerSelector matches the live Chinese trigger (上传和工具)", () => {
  assert.ok(geminiAdapter.uploadTriggerSelector.includes('button[aria-label="Upload & tools"]'));
  assert.ok(geminiAdapter.uploadTriggerSelector.includes('button[aria-label="上传和工具"]'));
  const enDoc = makeDocument([makeElement({ ariaLabel: "Upload & tools" })]);
  assert.equal(enDoc.querySelector(geminiAdapter.uploadTriggerSelector).getAttribute("aria-label"), "Upload & tools");
  const zhDoc = makeDocument([makeElement({ ariaLabel: "上传和工具" })]);
  const zhBtn = zhDoc.querySelector(geminiAdapter.uploadTriggerSelector);
  assert.ok(zhBtn, "uploadTriggerSelector must match button[aria-label=\"上传和工具\"]");
  assert.equal(zhBtn.getAttribute("aria-label"), "上传和工具");
});

test("F12 gemini buildUploadJs completes on English and Chinese upload UIs", async () => {
  // English UI: trigger + aria-labelled menu item (pre-existing path).
  const enTrigger = makeElement({ ariaLabel: "Upload & tools" });
  const enItem = makeElement({ tag: "DIV", role: "menuitem", text: "Upload files", ariaLabel: "Upload files" });
  const enRes = await runPageJs(
    geminiAdapter.buildUploadJs(),
    makeDocument([enTrigger, enItem, geminiFileInput()]),
  );
  assert.equal(enRes.success, true);
  assert.equal(enTrigger.clicked, true);
  assert.equal(enItem.clicked, true);

  // Chinese UI (live 2026-11-27): trigger 上传和工具; the menu item carries
  // no verified aria-label, so it is found by the 上传 text fallback. The
  // fixture text below only exercises that substring fallback — the exact
  // live menu-item text is NOT established by this test.
  const zhTrigger = makeElement({ ariaLabel: "上传和工具" });
  const zhItem = makeElement({ tag: "DIV", role: "menuitem", text: "上传文件", ariaLabel: null });
  const zhRes = await runPageJs(
    geminiAdapter.buildUploadJs(),
    makeDocument([zhTrigger, zhItem, geminiFileInput()]),
  );
  assert.equal(zhRes.success, true);
  assert.equal(zhTrigger.clicked, true);
  assert.equal(zhItem.clicked, true);
});

test("F12 gemini buildUploadJs menu-item text fallback finds a Chinese item with no aria-label", async () => {
  const trigger = makeElement({ ariaLabel: "Upload & tools" });
  const item = makeElement({ tag: "DIV", role: "menuitem", text: "上传文件", ariaLabel: null });
  const res = await runPageJs(
    geminiAdapter.buildUploadJs(),
    makeDocument([trigger, item, geminiFileInput()]),
  );
  assert.equal(res.success, true);
  assert.equal(item.clicked, true);
});

test("F12 gemini login probe recognises an English-UI signed-in account", () => {
  // Chinese UI (pre-existing): Google 账号 button.
  const zh = runPageJs(
    geminiAdapter.buildLoginProbeJs(),
    makeDocument([makeElement({ ariaLabel: "Google 账号" })]),
  );
  assert.equal(zh.loggedIn, true);
  // English UI: the probe previously only knew the Chinese labels (plus
  // the SignOutOptions href, deliberately absent from this fixture).
  const en = runPageJs(
    geminiAdapter.buildLoginProbeJs(),
    makeDocument([makeElement({ ariaLabel: "Google Account" })]),
  );
  assert.equal(en.loggedIn, true);
  assert.ok(en.matchedSignedIn.includes('button[aria-label*="Google Account"]'));
});

test("F12 gemini attachment verify reports sendReady on a Chinese UI (D3 shape)", () => {
  // D3 failure shape (live 2026-11-27): chip present and matched, but
  // sendReady=false because sendSelector missed button[aria-label="发送"],
  // so the turn failed with ATTACH_UPLOAD_FAILED.
  const chip = makeElement({ tag: "gem-attachment-chip", text: "TXT\nd3-attachment" });
  const zhSend = makeElement({ ariaLabel: "发送" });
  const zh = runPageJs(
    geminiAdapter.buildAttachmentVerifyJs(["d3-attachment.txt"]),
    makeDocument([chip, zhSend, geminiFileInput()]),
  );
  assert.equal(zh.sendReady, true);
  assert.deepEqual(zh.matched, [true]);
  assert.equal(zh.present, true);

  const enSend = makeElement({ ariaLabel: "Send message" });
  const en = runPageJs(
    geminiAdapter.buildAttachmentVerifyJs(["d3-attachment.txt"]),
    makeDocument([chip, enSend, geminiFileInput()]),
  );
  assert.equal(en.sendReady, true);
  assert.equal(en.present, true);
});
