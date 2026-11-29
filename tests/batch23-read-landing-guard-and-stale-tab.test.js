import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { findMatchingTarget, readConversation } from "../src/engines/cdp-read.js";
import { recordDeletedUrl, readDeletedLedger } from "../src/browser/cleanup-ledger.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";

function createMockStream() {
  let buf = "";
  return { write(s) { buf += String(s); }, get output() { return buf; } };
}

test("#5: task-bound findMatchingTarget refuses generic landing-URL fallback when bound targetId is gone, but allows concrete session URLs", () => {
  const targets = [
    { targetId: "other-landing", url: "https://chatgpt.com/" },
    { targetId: "other-gem", url: "https://gemini.google.com/app" },
    { targetId: "other-claude", url: "https://claude.ai/new" },
    { targetId: "concrete-cg", url: "https://chatgpt.com/c/abc-123" },
  ];

  // Task-bound (allowLandingUrlFallback: false) with gone targetId + landing URL -> null (never cross-reads another new-chat tab)
  assert.equal(findMatchingTarget(targets, "gone-id", "https://chatgpt.com/", "chatgpt", { allowLandingUrlFallback: false }), null);
  assert.equal(findMatchingTarget(targets, "gone-id", "https://gemini.google.com/app", "gemini", { allowLandingUrlFallback: false }), null);
  assert.equal(findMatchingTarget(targets, "gone-id", "https://claude.ai/new", "claude", { allowLandingUrlFallback: false }), null);

  // Explicit URL read (allowLandingUrlFallback: true) on landing URL still works
  assert.equal(findMatchingTarget(targets, null, "https://chatgpt.com/", "chatgpt", { allowLandingUrlFallback: true })?.targetId, "other-landing");

  // Concrete session URL fallback still works
  assert.equal(findMatchingTarget(targets, null, "https://chatgpt.com/c/abc-123", "chatgpt", { allowLandingUrlFallback: false })?.targetId, "concrete-cg");
});

test("#15 (read side): readConversation reloads reused tab when URL is in deleted ledger or fresh=true", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p33-read-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const targetUrl = "https://chatgpt.com/c/deleted-session-1";
  await recordDeletedUrl(home, targetUrl, { provider: "chatgpt", verified: "route_changed" });

  let reloadCount = 0;
  let reloaded = false;
  const cdp = {
    async send(method, params) {
      if (method === "Page.reload") {
        reloadCount += 1;
        reloaded = Boolean(params?.ignoreCache);
        return {};
      }
      return {};
    },
    close() {},
  };

  const res = await readConversation({
    home,
    provider: "chatgpt",
    url: targetUrl,
    timeoutMs: 2000,
    deps: {
      cleanupLedger: { readDeletedLedger },
      recoverBrowser: async () => ({ chrome: { port: 9222 } }),
      connectCdp: async () => cdp,
      sleep: async () => {},
      driver: {
        listPageTargets: async () => [{ targetId: "stale-tab", url: targetUrl }],
        attachTab: async () => ({ targetId: "stale-tab", sessionId: "s-1" }),
        readTurnState: async () => (
          reloaded
            ? { userTurns: 0, answerTurns: 0, answerText: "", answerActionsVisible: false }
            : { userTurns: 1, answerTurns: 1, answerText: "stale cached body", answerActionsVisible: true }
        ),
      },
    },
  });

  assert.equal(reloadCount, 1);
  assert.notEqual(res.status, "completed");
  assert.equal(res.text, "");
});

test("#15 (cleanup side): cleanup --url closes leftover duplicate tabs for the deleted conversation URL", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p33-clean-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const targetUrl = "https://chatgpt.com/c/dup-tab-1";
  const closedTargets = [];

  const res = await runCdpCommand(
    ["cleanup", "--provider", "chatgpt", "--url", targetUrl, "--json"],
    {
      home,
      stdout: createMockStream(),
      stderr: createMockStream(),
      adapters: { chatgpt: { buildDeleteConversationJs: () => "Promise.resolve({ success: true })" } },
      recoverBrowser: async () => ({ chrome: { port: 9222 } }),
      connectCdp: async () => ({
        async send(method) {
          if (method === "Runtime.evaluate") return { result: { value: { success: true, verified: "route_changed" } } };
          if (method === "Target.getTargets") {
            return {
              targetInfos: [
                { targetId: "cleanup-tab", type: "page", url: targetUrl },
                { targetId: "leftover-cached-tab", type: "page", url: `${targetUrl}/` },
                { targetId: "other-session-tab", type: "page", url: "https://chatgpt.com/c/keep-me" },
              ],
            };
          }
          return {};
        },
        close() {},
      }),
      driver: {
        openTab: async () => ({ targetId: "cleanup-tab", sessionId: "s-del" }),
        closeTab: async (_cdp, id) => { closedTargets.push(id); },
      },
    },
  );

  assert.equal(res.code, 0);
  assert.ok(closedTargets.includes("leftover-cached-tab"));
  assert.ok(closedTargets.includes("cleanup-tab"));
  assert.equal(closedTargets.includes("other-session-tab"), false);
});
