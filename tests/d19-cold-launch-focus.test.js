import assert from "node:assert/strict";
import test from "node:test";
import { buildChromeArgs } from "../src/browser/launch.js";
import { openTab, dispatchTrustedClick, typePrompt } from "../src/browser/driver.js";

const FORBIDDEN_FLAGS = [
  "--disable-background-networking",
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--disable-blink-features=AutomationControlled",
  "--start-minimized",
  "--restore-last-session",
];

test("D19: no-startup-window is limited to off-screen GUI launch modes", () => {
  const expected = { background: true, headful: true, visible: false, headless: false };
  for (const [mode, shouldSuppressStartupWindow] of Object.entries(expected)) {
    const args = buildChromeArgs({ userDataDir: "C:/wfa-d19-profile", mode });
    assert.equal(args.includes("--no-startup-window"), shouldSuppressStartupWindow, mode);
    for (const flag of FORBIDDEN_FLAGS) assert.equal(args.includes(flag), false, `${mode}: ${flag}`);
    if (mode === "background" || mode === "headful") {
      assert.ok(args.includes("--window-position=-2000,-2000"), mode);
      assert.ok(args.includes("--window-size=1440,1200"), mode);
    }
  }
});

test("D19: cold background target is created without tab/window activation", async () => {
  const calls = [];
  const cdp = {
    async send(method, params = {}, sessionId) {
      calls.push({ method, params, sessionId });
      if (method === "Target.createTarget") return { targetId: "d19-about-blank" };
      if (method === "Target.attachToTarget") return { sessionId: "d19-session" };
      return {};
    },
  };
  const tab = await openTab(cdp, "about:blank");
  assert.equal(tab.targetId, "d19-about-blank");
  assert.deepEqual(calls.find((call) => call.method === "Target.createTarget").params,
    { url: "about:blank", background: true });
  assert.equal(calls.some((call) => call.method === "Target.activateTarget" ||
    call.method === "Page.bringToFront"), false);
  assert.equal(calls.some((call) => call.method === "Browser.setWindowBounds"), false);
});

test("D19: direct CDP pointer and text input remain functional without humanized paths", async () => {
  const calls = [];
  const cdp = {
    async send(method, params = {}, sessionId) {
      calls.push({ method, params, sessionId });
      if (method === "Runtime.evaluate") {
        if (params.expression.includes("document.querySelector")) {
          if (params.expression.includes("typeof el.innerText")) return { result: { value: "fixture prompt" } };
          return { result: { value: { kind: "editable", focused: true, replacedChars: 0 } } };
        }
      }
      return {};
    },
  };
  await dispatchTrustedClick(cdp, "d19-session", { x: 12, y: 18 });
  const typed = await typePrompt(cdp, "d19-session", {
    id: "fixture", editorSelector: "[contenteditable='true']",
  }, "fixture prompt");
  assert.equal(typed.typedChars, 14);
  assert.equal(typed.humanized, false);
  assert.deepEqual(calls.filter((call) => call.method === "Input.dispatchMouseEvent").map((call) => call.params.type),
    ["mouseMoved", "mousePressed", "mouseReleased"]);
  assert.equal(calls.some((call) => call.method === "Input.insertText" && call.params.text === "fixture prompt"), true);
  assert.equal(calls.some((call) => call.method === "Input.dispatchKeyEvent"), false);
});
