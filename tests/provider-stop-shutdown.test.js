import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startBroker } from "../src/broker/server.js";
import { createTurn, getStatus, request } from "../src/broker/client.js";
import { acquireInstanceLock, readBrokerRecord } from "../src/broker/lifecycle.js";
import * as stops from "../src/broker/provider-stop-store.js";

const gate = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const oldStop = { provider: "chatgpt", triggerTurnId: "fixture-old-stop", reason: "provider_rate_limited",
  category: "rate_limit", signal: "fixture", detectedAt: "2026-12-02T00:00:00.000Z" };
const report = { provider: "claude", source: "read", restriction: { reason: "provider_rate_limited", category: "rate_limit", signal: "reason" } };
const runner = { async run() { assert.fail("must not run"); } };

async function fixture(t, { seed = false, store = () => ({}), run = runner } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-stop-shutdown-"));
  let broker;
  const release = gate(), entered = gate();
  t.after(async () => { release.resolve(); await broker?.close(); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  if (seed) await stops.writeProviderStop(home, oldStop);
  broker = await startBroker({ home, mode: "tray", runner: run, deps: { providerStopStore: {
    ...stops, ...store({ entered, release }),
  } } });
  return { home, broker, release, entered, record: await readBrokerRecord(home) };
}

async function assertOwnerHeld(home, record) {
  // A conforming contender must not obtain the instance lock while the
  // old owner still has an accepted stop mutation in flight.
  const contender = await acquireInstanceLock(home);
  if (contender) await contender.release();
  assert.equal(contender, null, "old owner released the instance lock with a stop mutation in flight");
  assert.equal((await readBrokerRecord(home))?.instanceId, record.instanceId);
}

async function startAbortedPost(record, route, body, entered) {
  const abort = new AbortController();
  const response = fetch(`http://127.0.0.1:${record.port}${route}`, {
    method: "POST", headers: { "x-wfa-token": record.token, "content-type": "application/json" },
    body: JSON.stringify(body), signal: abort.signal,
  }).then(() => assert.fail("fixture response must be held"), e => { assert.equal(e.name, "AbortError"); });
  await entered.promise;
  abort.abort();
  await response;
}

for (const kind of ["report", "acknowledgement"]) {
  test(`D17 shutdown retains ownership after a disconnected ${kind} client`, { timeout: 20000 }, async t => {
    const isAck = kind === "acknowledgement";
    const f = await fixture(t, { seed: isAck, store: ({ entered, release }) => isAck ? {
      async clearProviderStop(home, options) { entered.resolve(); await release.promise; return stops.clearProviderStop(home, options); },
    } : {
      async writeProviderStop(home, stop) { entered.resolve(); await release.promise; return stops.writeProviderStop(home, stop); },
    } });
    await startAbortedPost(f.record, isAck ? "/provider-stop/acknowledge" : "/provider-stop/report",
      isAck ? { expectedStop: oldStop } : report, f.entered);
    const closing = f.broker.close();
    // Exceed the real five-second shutdown budget. The client socket is
    // already gone; listener close alone is not handler completion.
    await new Promise(r => setTimeout(r, 5500));
    await assertOwnerHeld(f.home, f.record);
    assert.equal((await stops.readProviderStop(f.home))?.triggerTurnId ?? null, isAck ? oldStop.triggerTurnId : null);
    f.release.resolve();
    await closing;
    const persisted = await stops.readProviderStop(f.home);
    if (isAck) assert.equal(persisted, null);
    else { assert.equal(persisted?.provider, "claude"); assert.match(persisted.triggerTurnId, /^direct-read-/); }
    assert.equal(await readBrokerRecord(f.home), null);
    const successor = await acquireInstanceLock(f.home);
    assert.ok(successor);
    await successor.release();
  });
}

test("D17 shutdown retains ownership for a runner-originated pending stop write", { timeout: 20000 }, async t => {
  const f = await fixture(t, { run: { async run() { return { status: "needs_human", reason: "provider_rate_limited" }; } },
    store: ({ entered, release }) => ({ async writeProviderStop(home, stop) {
      entered.resolve(); await release.promise; return stops.writeProviderStop(home, stop);
    } }) });
  const turn = await createTurn(f.record, { provider: "chatgpt", prompt: "synthetic risk" });
  await f.entered.promise;
  assert.equal((await getStatus(f.record)).json.providerStopPending?.triggerTurnId, turn.json.id);
  const closing = f.broker.close();
  await new Promise(r => setTimeout(r, 5500));
  await assertOwnerHeld(f.home, f.record);
  assert.equal(await stops.readProviderStop(f.home), null);
  f.release.resolve();
  await closing;
  assert.equal((await stops.readProviderStop(f.home))?.triggerTurnId, turn.json.id);
  assert.equal(await readBrokerRecord(f.home), null);
  let recoverCalls = 0;
  const successor = await startBroker({ home: f.home, mode: "tray", runner: { ...runner, async recover() { recoverCalls++; } } });
  try {
    const record = await readBrokerRecord(f.home);
    assert.equal(recoverCalls, 0);
    assert.equal((await getStatus(record)).json.providerStop?.triggerTurnId, turn.json.id);
    assert.equal((await createTurn(record, { provider: "claude", prompt: "blocked" })).status, 423);
  } finally { await successor.close(); }
});
