import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { runCdpCommand } from "../src/engines/cdp-cli.js";

test("P57-R12: wfa cdp download --last-turn grants bounded buttonWaitMs when hydration settledWithoutControls so late-hydrating buttons are caught", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p57-dl-home-"));
  const dlDir = await mkdtemp(path.join(os.tmpdir(), "wfa-p57-dl-out-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  t.after(() => rm(dlDir, { recursive: true, force: true }));

  let capturedButtonWaitMs = null;
  let capturedScope = null;
  let out = "";
  const res = await runCdpCommand([
    "download",
    "--url", "https://chatgpt.com/c/late-hydrate",
    "--download-dir", dlDir,
    "--last-turn",
    "--json",
  ], {
    home,
    stdout: { write: (s) => { out += s; } },
    stderr: { write: () => {} },
    sleepFn: async () => {},
    recoverBrowser: async () => ({ chrome: { port: 9222 } }),
    connectCdp: async () => ({ send: async () => ({}), close: () => {} }),
    driver: {
      configureDownloadBehavior: async () => ({ configured: true }),
      openTab: async () => ({ targetId: "t-late", sessionId: "s-late" }),
      closeTab: async () => {},
      waitForDownloadPageReady: async (_cdp, _sid, _adapter, opts) => {
        assert.equal(opts.scope, "current_turn");
        return { ready: true, readyState: "complete", answerTurns: 2, userTurns: 2, controlCount: 0, settledWithoutControls: true, waitedMs: 1800 };
      },
      triggerAndWaitForDownloads: async (_cdp, _sid, _adapter, opts) => {
        capturedButtonWaitMs = opts.buttonWaitMs;
        capturedScope = opts.scope;
        await writeFile(path.join(dlDir, "late-artifact.txt"), "late payload", "utf8");
        return { status: "completed", reason: null, clickedCount: 1, labels: ["下载文件"], scoped: true, excludedMarkers: 1, waitedMs: 400, events: [] };
      },
    },
  });

  assert.equal(res.code, 0);
  assert.equal(capturedScope, "current_turn");
  assert.ok(capturedButtonWaitMs > 0, `expected positive grace buttonWaitMs, got ${capturedButtonWaitMs}`);
  const parsed = JSON.parse(out);
  assert.equal(parsed.status, "completed");
  assert.equal(parsed.downloads.length, 1);
  assert.equal(parsed.downloads[0].name, "late-artifact.txt");
});

test("P57-R13: wfa cdp download --last-turn returns no_buttons cleanly when no current-turn button ever appears", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p57-dl-nb-home-"));
  const dlDir = await mkdtemp(path.join(os.tmpdir(), "wfa-p57-dl-nb-out-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  t.after(() => rm(dlDir, { recursive: true, force: true }));

  let out = "";
  const res = await runCdpCommand([
    "download",
    "--url", "https://chatgpt.com/c/no-btn-last-turn",
    "--download-dir", dlDir,
    "--last-turn",
    "--json",
  ], {
    home,
    stdout: { write: (s) => { out += s; } },
    stderr: { write: () => {} },
    sleepFn: async () => {},
    buttonWaitMs: 0,
    recoverBrowser: async () => ({ chrome: { port: 9222 } }),
    connectCdp: async () => ({ send: async () => ({}), close: () => {} }),
    driver: {
      configureDownloadBehavior: async () => ({ configured: true }),
      openTab: async () => ({ targetId: "t-nb", sessionId: "s-nb" }),
      closeTab: async () => {},
      waitForDownloadPageReady: async () => ({
        ready: true, readyState: "complete", answerTurns: 2, userTurns: 2, controlCount: 0, settledWithoutControls: true, waitedMs: 1800,
      }),
      triggerAndWaitForDownloads: async () => ({
        status: "no_buttons", reason: "download_button_not_found", clickedCount: 0, labels: [], scoped: true, excludedMarkers: 1, waitedMs: 0, events: [],
      }),
    },
  });

  assert.equal(res.code, 1);
  const parsed = JSON.parse(out);
  assert.equal(parsed.status, "no_buttons");
  assert.equal(parsed.reason, "download_button_not_found");
  assert.equal(parsed.downloads.length, 0);
});
