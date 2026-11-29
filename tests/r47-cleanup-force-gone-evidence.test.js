import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCdpCleanup } from "../src/engines/cdp-cleanup.js";

// R47 — Fail 2 residue from the round-46 live verification: `cleanup
// --url --force` on an already-deleted URL runs the browser flow
// (7222 ms vs the 93 ms skip) but its `gone` output carries no
// browser-side field at all. The fix records the browser flow on the
// --force gone entry: the tab that was opened (`tabsOpened`) and the
// "/" landing that IS the gone signal (`actual`). Deliberately NOT
// `menuOpenMs`: no delete menu opens for a gone session, so it would
// be null and meaningless there — and NOT `source`, which the r46
// tests pin as undefined for a browser gone. The skip entry and the
// first-time (non-force) browser-gone entry keep their exact shapes.

const ONE_OFF_URL = "https://chatgpt.com/c/one-off-1";

async function withHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r47-cleanup-force-gone-"));
  try {
    return await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

function mockDeleteBrowser() {
  const calls = { recover: 0, connect: 0, openTab: 0, evaluate: 0 };
  const fakeCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        calls.evaluate += 1;
        return { result: { value: { success: true } } };
      }
      if (method === "Target.closeTarget") return {};
      throw new Error(`unexpected CDP ${method}`);
    },
    close: () => {},
  };
  return {
    calls,
    recover: async () => {
      calls.recover += 1;
      return { chrome: { port: 9222 } };
    },
    connect: async () => {
      calls.connect += 1;
      return fakeCdp;
    },
    driver: {
      openTab: async () => {
        calls.openTab += 1;
        return { targetId: "tab-1", sessionId: "sess-1" };
      },
    },
    adapters: {
      chatgpt: {
        buildDeleteConversationJs: (url) => `delete(${JSON.stringify(url)})`,
      },
    },
  };
}

// A browser whose delete reports the session already gone (opening the
// URL landed on "/").
function mockGoneBrowser() {
  const browser = mockDeleteBrowser();
  const goneCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        browser.calls.evaluate += 1;
        return { result: { value: { success: false, reason: "target_url_mismatch", actual: "/", expected: "/c/one-off-1" } } };
      }
      if (method === "Target.closeTarget") return {};
      throw new Error(`unexpected CDP ${method}`);
    },
    close: () => {},
  };
  browser.connect = async () => {
    browser.calls.connect += 1;
    return goneCdp;
  };
  return browser;
}

// A browser that must never be touched: any contact throws.
function forbiddenBrowser() {
  return {
    recover: async () => { throw new Error("browser must not be contacted for a known-deleted URL"); },
    connect: async () => { throw new Error("browser must not be contacted for a known-deleted URL"); },
    driver: { openTab: async () => { throw new Error("browser must not be contacted"); } },
    adapters: {},
  };
}

test("R47 cleanup --url --force: a browser-confirmed gone carries the browser-flow evidence", async () => {
  await withHome(async (home) => {
    // The exact live flow: delete the one-off session, then --force a
    // re-run that finds it gone in the browser (force bypasses the
    // tombstone the delete stamped).
    const deleter = mockDeleteBrowser();
    const first = await runCdpCleanup({ home, url: ONE_OFF_URL, ...deleter });
    assert.deepEqual(first.deleted, [ONE_OFF_URL]);

    const browser = mockGoneBrowser();
    const forced = await runCdpCleanup({ home, url: ONE_OFF_URL, force: true, ...browser });
    assert.equal(forced.status, "done");
    assert.deepEqual(forced.deleted, []);
    assert.equal(forced.gone.length, 1);
    // The browser really ran: one recovery, one tab opened, one evaluate.
    assert.equal(browser.calls.recover, 1);
    assert.equal(browser.calls.openTab, 1);
    assert.equal(browser.calls.evaluate, 1);
    // ...and the gone entry records that flow.
    assert.equal(forced.gone[0].conversationUrl, ONE_OFF_URL);
    assert.equal(forced.gone[0].reason, "conversation_gone");
    assert.equal(forced.gone[0].tabsOpened, 1);
    assert.equal(forced.gone[0].actual, "/");
    // Still no store source, and no menuOpenMs: no delete menu opens
    // for a gone session.
    assert.equal(forced.gone[0].source, undefined);
    assert.equal("menuOpenMs" in forced.gone[0], false);
    assert.equal("source" in forced.gone[0], false);
    // The session entry carries the same gone entry.
    assert.deepEqual(forced.sessions[0].gone, [forced.gone[0]]);
  });
});

test("R47 cleanup --url: the skip entry after a browser-gone carries no browser evidence", async () => {
  await withHome(async (home) => {
    const browser = mockGoneBrowser();
    const first = await runCdpCleanup({ home, url: ONE_OFF_URL, ...browser });
    assert.equal(first.gone.length, 1);

    // The browser-gone stamped a tombstone, so the second run skips
    // with zero browser contact.
    const second = await runCdpCleanup({ home, url: ONE_OFF_URL, ...forbiddenBrowser() });
    assert.equal(second.status, "done");
    assert.deepEqual(second.gone, [
      { conversationUrl: ONE_OFF_URL, reason: "conversation_gone", source: "conversation_store" },
    ]);
    assert.equal("tabsOpened" in second.gone[0], false);
    assert.equal("actual" in second.gone[0], false);
    assert.equal("menuOpenMs" in second.gone[0], false);
  });
});

test("R47 cleanup --url: a first-time non-force browser-gone keeps its exact bare shape", async () => {
  await withHome(async (home) => {
    const browser = mockGoneBrowser();
    const first = await runCdpCleanup({ home, url: ONE_OFF_URL, ...browser });
    assert.equal(first.status, "done");
    assert.deepEqual(first.deleted, []);
    assert.deepEqual(first.gone, [
      { conversationUrl: ONE_OFF_URL, reason: "conversation_gone" },
    ]);
    assert.deepEqual(first.sessions[0].gone, [
      { conversationUrl: ONE_OFF_URL, reason: "conversation_gone" },
    ]);
  });
});
