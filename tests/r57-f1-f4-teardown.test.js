import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startBroker } from "../src/broker/server.js";
import { discoverBroker, createTurn as remoteCreateTurn, getTurn } from "../src/broker/client.js";
import * as turnStore from "../src/broker/turn-store.js";

// ---------------------------------------------------------------------------
// R57/item 1+2 — f1-f4 teardown race, pinned deterministically.
//
// Root cause (round-56 live: 2 ENOTEMPTY failures + the standard full-suite
// command hanging 13m05s): the f1-f4 file registered rm(home) BEFORE
// server.close() in t.after, and node:test runs t.after hooks in
// registration order — a throwing hook SKIPS the hooks after it (probe,
// 2026-12-01). So the home was deleted while the broker was still alive:
// runTurn's persistTurnSnapshot/persistTurnResult land AFTER finish()
// sets state=completed in memory, so a record written mid-rm either
// fails the rmdir with ENOTEMPTY (Windows) or is resurrected after rm.
// The thrown rm then skipped server.close(), stranding the listening
// server so the test child process never exited.
//
// A 300 ms slow recordTurn (same injection shape as the round-5
// close-before-persist test) makes the window deterministic on Linux:
// the poll sees `completed` in memory while the persist is still
// pending, so the teardown sequence runs against in-flight persistence.
// ---------------------------------------------------------------------------

const tempHome = () => mkdtemp(path.join(os.tmpdir(), "wfa-r57-teardown-"));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function startBrokerWithSlowTurnStore(home) {
  const slowTurnStore = {
    ...turnStore,
    recordTurn: async (...args) => { await delay(300); return turnStore.recordTurn(...args); },
  };
  const server = await startBroker({
    home,
    mode: "tray",
    runner: {
      run: async () => ({ status: "completed", text: "TASK_OK_4" }),
      cancel() {},
    },
    deps: { turnStore: slowTurnStore },
  });
  const record = await discoverBroker(home);
  const created = await remoteCreateTurn(record, {
    provider: "gemini",
    prompt: "teardown race probe",
    requestId: `req-r57-teardown-${Date.now()}`,
  });
  assert.equal(created.status, 202);
  const turnId = created.json.id;
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    const res = await getTurn(record, turnId);
    if (res.json.state === "completed") break;
    await delay(10);
  }
  const done = await getTurn(record, turnId);
  assert.equal(done.json.state, "completed");
  return { server, turnId };
}

test("R57 teardown: rm-before-close races in-flight persistence (slow store)", async () => {
  const home = await tempHome();
  const { server, turnId } = await startBrokerWithSlowTurnStore(home);
  const recordPath = path.join(home, "turns", "records", `${turnId}.json`);
  try {
    // OLD order: remove the home first, then close the server.
    let rmError = null;
    try {
      await rm(home, { recursive: true, force: true });
    } catch (error) {
      rmError = error;
    }
    await server.close();
    // Either the rm failed outright (ENOTEMPTY on Windows, where the
    // write lands mid-rm) or the record was resurrected after rm by the
    // in-flight persist (the deterministic Linux shape: rm finishes in
    // milliseconds, the 300 ms delayed write lands after it). Both prove
    // the old order cannot cleanly remove the home.
    let resurrected = false;
    try {
      await readFile(recordPath, "utf8");
      resurrected = true;
    } catch {}
    assert.ok(
      rmError?.code === "ENOTEMPTY" || resurrected,
      `old order unexpectedly removed the home cleanly (rmError=${rmError?.code ?? null}, resurrected=${resurrected})`,
    );
  } finally {
    await server.close().catch(() => {});
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
});

test("R57 teardown: close-before-rm removes the home cleanly with slow persistence", async () => {
  const home = await tempHome();
  const { server, turnId } = await startBrokerWithSlowTurnStore(home);
  const recordPath = path.join(home, "turns", "records", `${turnId}.json`);
  try {
    // NEW order: close() waits for in-flight persistence (round 5), so
    // no server write can land after it; the rm then removes everything
    // and nothing is recreated.
    await server.close();
    await rm(home, { recursive: true, force: true });
    await assert.rejects(
      readFile(recordPath, "utf8"),
      (error) => error?.code === "ENOENT",
    );
  } finally {
    await server.close().catch(() => {});
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
});
