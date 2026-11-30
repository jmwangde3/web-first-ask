import test, { after } from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";

// ---------------------------------------------------------------------------
// R19 item 1 — ChatGPT attach pre-action (2026-11-28).
// Round-18 live verification (target 786bb5b) proved the old premise wrong:
// the file input exists but is disabled:true + visible:false at setter time
// (33-byte .txt also fails, maxChipCount=0), and only becomes enabled after
// the user clicks the attach trigger (aria-label="添加文件等内容"). So
// buildUploadJs must now click the trigger and wait for the input to become
// enabled, with a menu-item fallback, instead of returning null.
// Fake-DOM execution follows tests/adapters-f12-bilingual.test.js
// (runPageJs + makeDocument/makeElement + window.getComputedStyle stub);
// the only addition is an onClick hook so a fixture click can flip the
// input's disabled flag, the way the live page enables it after the click.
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

// buildUploadJs calls window.getComputedStyle; provide a visible stub.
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

function chatgptFileInput({ disabled = true } = {}) {
  return makeElement({ tag: "INPUT", type: "file", ariaLabel: "附加文件", disabled });
}

test("R19 chatgpt buildUploadJs contract: trigger selector + pre-action script", () => {
  assert.ok(chatgptAdapter.uploadTriggerSelector.includes('button[aria-label="添加文件等内容"]'));
  assert.ok(chatgptAdapter.uploadTriggerSelector.includes('button[aria-label="Add files and more"]'));
  assert.ok(!chatgptAdapter.uploadTriggerSelector.includes('button[aria-label="Add files"]'));
  const js = chatgptAdapter.buildUploadJs();
  assert.equal(typeof js, "string");
  assert.ok(js.includes("添加文件等内容"));
  assert.ok(js.includes("附加文件"));
  assert.ok(js.includes("file_input_still_disabled"));
  assert.ok(js.includes("trigger_enabled_input"));
  assert.ok(js.includes("menu_enabled_input"));
  assert.ok(js.includes("trigger_not_found"));
});

test("R19 chatgpt buildUploadJs: trigger click enables the input -> success", async () => {
  const input = chatgptFileInput({ disabled: true });
  const trigger = makeElement({
    ariaLabel: "添加文件等内容",
    onClick: () => { input.disabled = false; },
  });
  const res = await runPageJs(
    chatgptAdapter.buildUploadJs(),
    makeDocument([trigger, input]),
  );
  assert.equal(res.success, true);
  assert.equal(res.step, "trigger_enabled_input");
  assert.equal(trigger.clicked, true);
  assert.equal(input.disabled, false);
});

test("R19 chatgpt buildUploadJs: trigger not found -> success (falls back to static input)", async () => {
  const input = chatgptFileInput({ disabled: true });
  const res = await runPageJs(
    chatgptAdapter.buildUploadJs(),
    makeDocument([input]),
  );
  assert.equal(res.success, true);
  assert.equal(res.step, "trigger_not_found");
});

test("R19 chatgpt buildUploadJs: input stays disabled, no menu item -> file_input_still_disabled with diagnostics", async () => {
  const input = chatgptFileInput({ disabled: true });
  const trigger = makeElement({ ariaLabel: "添加文件等内容" });
  const res = await runPageJs(
    chatgptAdapter.buildUploadJs(),
    makeDocument([trigger, input]),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "file_input_still_disabled");
  assert.equal(trigger.clicked, true);
  assert.ok(res.diagnostics, "failure must carry diagnostics");
  assert.equal(res.diagnostics.input.disabled, true);
  assert.equal(res.diagnostics.totalFileInputs, 1);
  assert.equal(res.diagnostics.triggerClicked, true);
  assert.equal(res.diagnostics.menuItemClicked, false);
});

test("R19 chatgpt buildUploadJs: menu fallback clicks 附加文件 item and the input enables -> success", async () => {
  const input = chatgptFileInput({ disabled: true });
  const trigger = makeElement({ ariaLabel: "添加文件等内容" });
  const menuItem = makeElement({
    tag: "BUTTON",
    role: "button",
    text: "附加文件",
    onClick: () => { input.disabled = false; },
  });
  const res = await runPageJs(
    chatgptAdapter.buildUploadJs(),
    makeDocument([trigger, menuItem, input]),
  );
  assert.equal(res.success, true);
  assert.equal(res.step, "menu_enabled_input");
  assert.equal(trigger.clicked, true);
  assert.equal(menuItem.clicked, true);
  assert.equal(input.disabled, false);
});

test("R19 chatgpt buildUploadJs: menu item clicked but input stays disabled -> file_input_still_disabled", async () => {
  const input = chatgptFileInput({ disabled: true });
  const trigger = makeElement({ ariaLabel: "添加文件等内容" });
  const menuItem = makeElement({ tag: "BUTTON", role: "button", text: "附加文件" });
  const res = await runPageJs(
    chatgptAdapter.buildUploadJs(),
    makeDocument([trigger, menuItem, input]),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "file_input_still_disabled");
  assert.equal(res.diagnostics.triggerClicked, true);
  assert.equal(res.diagnostics.menuItemClicked, true);
  assert.equal(res.diagnostics.input.disabled, true);
  assert.equal(res.diagnostics.input.filesCount, 0);
});
