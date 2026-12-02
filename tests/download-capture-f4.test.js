import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  snapshotDownloadDir, waitForDownloadedFile, downloadFromProvider, downloadAllFromProvider,
} from "../src/browser/downloads.js";

const fileInfo = (mtimeMs = 1) => ({ isFile: () => true, size: 4, mtimeMs });
const adapter = { id: "chatgpt", buildDownloadClickJs: () => "synthetic click" };

function clock() {
  let tick = 0;
  return { now: () => tick, sleep: async () => { tick += 10; }, pollIntervalMs: 10, timeoutMs: 60 };
}

test("F4 baseline listing or stat failure is not an empty snapshot", async () => {
  const failure = async () => { throw new Error("fixture access denied"); };
  for (const options of [{ readdir: failure }, { readdir: async () => ["old.csv"], stat: failure }]) {
    await assert.rejects(snapshotDownloadDir("unused", options), { code: "DOWNLOAD_CAPTURE_FAILED" });
  }
});

test("F4 stability requires consecutive observations after disappearance or stat failure", async () => {
  for (const disappearance of [true, false]) {
    let polls = 0;
    const found = await waitForDownloadedFile("unused", {
      ...clock(),
      readdir: async () => { polls++; return polls === 2 && disappearance ? [] : ["a.csv"]; },
      stat: async () => {
        if (polls === 2) throw new Error("fixture transient stat failure");
        return fileInfo();
      },
    });
    assert.equal(found.fileName, "a.csv");
    assert.equal(polls, 4);
  }
});

test("F4 same-size rewrite resets stability until mtime also settles", async () => {
  let polls = 0;
  await waitForDownloadedFile("unused", {
    ...clock(),
    readdir: async () => { polls++; return ["a.csv"]; },
    stat: async () => fileInfo(Math.min(polls, 3)),
  });
  assert.equal(polls, 4);
});

for (const capture of [downloadFromProvider, downloadAllFromProvider]) {
  test(`F4 ${capture.name}: cancellation during behavior setup prevents click and fallback`, async (t) => {
    const home = await mkdtemp(path.join(os.tmpdir(), "wfa-download-cancel-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    for (const pageFails of [false, true]) {
      const controller = new AbortController();
      const calls = [];
      const cdp = { send: async (method) => {
        calls.push(method);
        if (method === "Page.setDownloadBehavior") {
          controller.abort();
          if (pageFails) throw new Error("fixture aborted setup");
        }
        return { result: { value: { clicked: true } } };
      } };
      await assert.rejects(capture(cdp, "session", adapter, {
        ...clock(), downloadDir: home, signal: controller.signal,
      }), { code: "CANCELLED" });
      assert.deepEqual(calls, ["Page.setDownloadBehavior"]);
    }
  });

  test(`F4 ${capture.name}: cancellation during polling prevents returning a landed file`, async (t) => {
    const home = await mkdtemp(path.join(os.tmpdir(), "wfa-download-cancel-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const controller = new AbortController();
    const calls = [];
    const cdp = { send: async (method) => {
      calls.push(method);
      return { result: { value: { clicked: true, clickedCount: 1 } } };
    } };
    const time = clock();
    let sleeps = 0;
    await assert.rejects(capture(cdp, "session", adapter, {
      ...time, downloadDir: home, signal: controller.signal,
      sleep: async () => {
        sleeps++;
        await writeFile(path.join(home, "landed.csv"), "test");
        controller.abort();
        await time.sleep();
      },
    }), { code: "CANCELLED" });
    assert.equal(sleeps, 1);
    assert.deepEqual(calls, ["Page.setDownloadBehavior", "Runtime.evaluate"]);
  });
}
