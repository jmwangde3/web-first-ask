import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startBroker } from "../src/broker/server.js";
import { createTurn, getStatus } from "../src/broker/client.js";
import { acquireInstanceLock, readBrokerRecord } from "../src/broker/lifecycle.js";
import * as stops from "../src/broker/provider-stop-store.js";
import * as journal from "../src/broker/journal.js";
import * as requests from "../src/broker/request-store.js";
import * as turns from "../src/broker/turn-store.js";
import * as results from "../src/broker/result-store.js";

const gate = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const delay = ms => new Promise(r => setTimeout(r, ms));
async function ownerHeld(home, record) {
  const contender = await acquireInstanceLock(home);
  if (contender) await contender.release();
  return !contender && (await readBrokerRecord(home))?.instanceId === record.instanceId;
}

for (const kind of ["restriction", "ordinary completion"]) {
  test(`D17 shutdown retains ownership until a late runner's ${kind}`, { timeout: 25000 }, async t => {
    const home = await mkdtemp(path.join(os.tmpdir(), "wfa-final-owner-"));
    const entered = gate(), release = gate();
    let broker, successor, aborted = false, runs = 0, stopWrites = 0;
    t.after(async () => { release.resolve(); await broker?.close(); await successor?.close(); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
    broker = await startBroker({ home, mode: "tray", runner: { async run(_turn, signal) {
      runs++; signal.addEventListener("abort", () => { aborted = true; }, { once: true });
      entered.resolve(); await release.promise;
      return kind === "restriction" ? { status: "needs_human", reason: "provider_rate_limited" } : { status: "completed", text: "fixture" };
    } }, deps: { providerStopStore: { ...stops, async writeProviderStop(dir, stop) {
      stopWrites++; return stops.writeProviderStop(dir, stop);
    } } } });
    const record = await readBrokerRecord(home);
    const turn = await createTurn(record, { provider: "chatgpt", prompt: "synthetic delayed runner" });
    await entered.promise;
    let closed = false;
    const closing = broker.close().then(() => { closed = true; });
    await delay(5500);
    const held = await ownerHeld(home, record);
    const closedEarly = closed;
    const stopBefore = await stops.readProviderStop(home);
    release.resolve();
    await closing;
    assert.equal(aborted, true, "five-second cancellation must still occur");
    assert.equal(held, true, "instance ownership escaped a still-running runner");
    assert.equal(closedEarly, false);
    assert.equal(stopBefore, null);
    assert.equal(runs, 1);
    assert.equal(await readBrokerRecord(home), null);
    const persisted = await stops.readProviderStop(home);
    if (kind === "restriction") {
      assert.equal(stopWrites, 1);
      assert.equal(persisted?.triggerTurnId, turn.json.id);
      let recoverCalls = 0;
      successor = await startBroker({ home, mode: "tray", runner: {
        async recover() { recoverCalls++; }, async run() { assert.fail("must not run"); },
      } });
      const next = await readBrokerRecord(home);
      assert.equal(recoverCalls, 0);
      assert.equal((await getStatus(next)).json.providerStop?.triggerTurnId, turn.json.id);
      assert.equal((await createTurn(next, { provider: "claude", prompt: "blocked" })).status, 423);
    } else {
      assert.equal(stopWrites, 0);
      assert.equal(persisted, null);
      assert.equal((await results.readResult(home, turn.json.id)).state, "completed");
      const next = await acquireInstanceLock(home);
      assert.ok(next); await next.release();
    }
  });
}

for (const phase of ["journal", "request", "snapshot"]) {
  test(`D17 shutdown interrupts ${phase} admission before scheduling`, { timeout: 25000 }, async t => {
    const home = await mkdtemp(path.join(os.tmpdir(), "wfa-close-admission-"));
    const entered = gate(), release = gate();
    const hold = async () => { entered.resolve(); await release.promise; };
    let broker, admission, runs = 0;
    t.after(async () => { release.resolve(); await admission?.catch(() => {}); await broker?.close(); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
    broker = await startBroker({ home, mode: "tray", runner: { async run() { runs++; return { status: "completed", text: "unexpected" }; } }, deps: {
      journal: { ...journal, async findCommitted(dir, query) { if (phase === "journal") await hold(); return journal.findCommitted(dir, query); } },
      requestStore: { ...requests, async recordRequest(dir, record) { if (phase === "request") await hold(); return requests.recordRequest(dir, record); } },
      turnStore: { ...turns, async recordTurn(dir, turn) { if (phase === "snapshot" && turn.state === "queued") await hold(); return turns.recordTurn(dir, turn); } },
    } });
    const record = await readBrokerRecord(home);
    // The production client times out after five seconds. Keep only this
    // loopback request open past the real shutdown deadline to inspect the
    // server's admission result; do not change production timeouts.
    admission = fetch(`http://127.0.0.1:${record.port}/turns`, {
      method: "POST", headers: { "x-wfa-token": record.token, "content-type": "application/json" },
      body: JSON.stringify({ provider: "chatgpt", prompt: "synthetic admission", requestId: "held" }),
      signal: AbortSignal.timeout(15000),
    }).then(async response => ({ status: response.status, json: await response.json() }));
    admission.catch(() => {});
    await entered.promise;
    const closing = broker.close();
    await delay(5500);
    const held = await ownerHeld(home, record);
    release.resolve();
    const reply = await admission;
    await closing;
    assert.equal(held, true, "instance ownership escaped an admitted create handler");
    assert.equal(runs, 0);
    assert.equal(await readBrokerRecord(home), null);
    if (phase === "journal") {
      assert.equal(reply.status, 503);
      assert.equal(reply.json.code, "BROKER_UNREACHABLE");
      assert.equal(await requests.readRequest(home, "held"), null);
    } else {
      assert.equal(reply.status, 202);
      assert.equal(reply.json.state, "failed");
      const id = reply.json.id;
      assert.equal((await requests.readRequest(home, "held")).turnId, id);
      const persisted = await turns.readTurn(home, id);
      assert.equal(persisted.state, "failed");
      assert.equal(persisted.reason, "broker_shutdown");
      assert.equal(persisted.evidence.submitted, false);
      assert.equal((await results.readResult(home, id)).state, "failed");
    }
  });
}
