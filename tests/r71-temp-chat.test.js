// Round 71, item 6 (neon): provider-native Temporary Chat.
// ChatGPT navigates to its temporary-chat URL; Gemini enables it via
// the toolbar button (located first, trusted click when a rect is
// available, in-page click only as the fallback). The broker forwards
// tempChat like geminiMode; a temp-chat turn skips the one-off cleanup
// (the session is ephemeral) — that part is covered in
// tests/r71-prompt-size-guard.test.js via the CLI.
import assert from "node:assert/strict";
import test from "node:test";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import { enableTempChat } from "../src/browser/driver.js";
import { createTurn } from "../src/broker/turns.js";

test("r71 temp chat: chatgpt adapter exposes the temporary-chat URL", () => {
  assert.equal(chatgptAdapter.temporaryChatUrl, "https://chatgpt.com/?temporary-chat=true");
  assert.equal(chatgptAdapter.url, "https://chatgpt.com/");
});

test("r71 temp chat: gemini has no temporary-chat URL — it uses the toolbar button", () => {
  assert.equal(geminiAdapter.temporaryChatUrl, undefined);
  assert.match(geminiAdapter.tempChatButtonSelector, /Temporary chat/);
  assert.match(geminiAdapter.tempChatButtonSelector, /临时对话/);
});

function evalGeminiJs(js, doc) {
  // The builders reference the bare `location` global (as in a real
  // page); pass it explicitly alongside document/window.
  const fn = new Function("document", "window", "location", "return " + js);
  return fn(doc, { location: { href: "https://gemini.google.com/app" } }, { href: "https://gemini.google.com/app" });
}

function tempChatButton({ active = false, rect = { left: 100, top: 50, width: 40, height: 30 } } = {}) {
  return {
    getAttribute: (name) => (name === "aria-pressed" ? String(active) : null),
    getBoundingClientRect: () => rect,
    click: () => {},
  };
}

test("r71 temp chat: locate builder reports the button rect, or already-active", () => {
  const found = evalGeminiJs(geminiAdapter.buildLocateTempChatButtonJs(), {
    querySelector: () => tempChatButton(),
  });
  assert.deepEqual(found, { found: true, active: false, x: 120, y: 65 });

  const active = evalGeminiJs(geminiAdapter.buildLocateTempChatButtonJs(), {
    querySelector: () => tempChatButton({ active: true }),
  });
  assert.equal(active.found, true);
  assert.equal(active.active, true);

  const missing = evalGeminiJs(geminiAdapter.buildLocateTempChatButtonJs(), {
    querySelector: () => null,
  });
  assert.deepEqual(missing, { found: false, active: false });
});

test("r71 temp chat: enable builder clicks the button, or reports it missing", () => {
  let clicked = false;
  const button = tempChatButton();
  button.click = () => { clicked = true; };
  const applied = evalGeminiJs(geminiAdapter.buildEnableTempChatJs(), {
    querySelector: () => button,
  });
  assert.deepEqual(applied, { applied: true, alreadyActive: false });
  assert.equal(clicked, true);

  const missing = evalGeminiJs(geminiAdapter.buildEnableTempChatJs(), {
    querySelector: () => null,
  });
  assert.deepEqual(missing, { applied: false, reason: "temp_chat_button_not_found" });
});

function mockCdpForTempChat(locateValue, enableValue) {
  return {
    send: async (method, params) => {
      if (method !== "Runtime.evaluate") return {};
      const expression = params?.expression || "";
      if (expression.includes("getBoundingClientRect")) {
        return { result: { value: locateValue } };
      }
      return { result: { value: enableValue } };
    },
  };
}

test("r71 temp chat: driver uses a trusted click when the button has a rect", async () => {
  const clicked = [];
  const res = await enableTempChat(
    mockCdpForTempChat({ found: true, active: false, x: 120, y: 65 }, null),
    "s1",
    geminiAdapter,
    {
      sleep: async () => {},
      clickFn: async (cdp, sessionId, point) => { clicked.push(point); },
    },
  );
  assert.deepEqual(res, { applied: true, clickPath: "trusted" });
  assert.deepEqual(clicked, [{ x: 120, y: 65 }]);
});

test("r71 temp chat: driver reports already_active and never clicks", async () => {
  let clicked = 0;
  const res = await enableTempChat(
    mockCdpForTempChat({ found: true, active: true, x: 120, y: 65 }, null),
    "s1",
    geminiAdapter,
    {
      sleep: async () => {},
      clickFn: async () => { clicked += 1; },
    },
  );
  assert.deepEqual(res, { applied: true, clickPath: "already_active" });
  assert.equal(clicked, 0);
});

test("r71 temp chat: driver falls back to the in-page click when no rect is available", async () => {
  let clicked = 0;
  const res = await enableTempChat(
    mockCdpForTempChat({ found: true, active: false, x: null, y: null }, { applied: true, alreadyActive: false }),
    "s1",
    geminiAdapter,
    {
      sleep: async () => {},
      clickFn: async () => { clicked += 1; },
    },
  );
  assert.deepEqual(res, { applied: true, clickPath: "fallback_dom_click" });
  assert.equal(clicked, 0);
});

test("r71 temp chat: driver reports not applied when the button is missing", async () => {
  const res = await enableTempChat(
    mockCdpForTempChat({ found: false, active: false }, { applied: false, reason: "temp_chat_button_not_found" }),
    "s1",
    geminiAdapter,
    { sleep: async () => {} },
  );
  assert.deepEqual(res, { applied: false, clickPath: null });
});

test("r71 temp chat: driver is a no-op for an adapter without temp-chat builders", async () => {
  const res = await enableTempChat(
    { send: async () => { throw new Error("must not be called"); } },
    "s1",
    chatgptAdapter,
    { sleep: async () => {} },
  );
  assert.deepEqual(res, { applied: false, clickPath: null });
});

test("r71 temp chat: broker createTurn accepts tempChat and records it", () => {
  const turn = createTurn({
    provider: "chatgpt",
    prompt: "hi",
    requestId: "r71-temp-1",
    tempChat: true,
  });
  assert.equal(turn.tempChat, true);
  const plain = createTurn({
    provider: "chatgpt",
    prompt: "hi",
    requestId: "r71-temp-2",
  });
  assert.equal(plain.tempChat, false);
});

test("r71 temp chat: broker createTurn rejects a non-boolean tempChat", () => {
  assert.throws(
    () => createTurn({ provider: "chatgpt", prompt: "hi", requestId: "r71-temp-3", tempChat: "yes" }),
    (error) => error.code === "INVALID_ARGUMENT",
  );
});
