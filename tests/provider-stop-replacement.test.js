import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startBroker } from "../src/broker/server.js";
import { createTurn, getStatus, request } from "../src/broker/client.js";
import * as stops from "../src/broker/provider-stop-store.js";

const oldStop = { provider: "chatgpt", triggerTurnId: "fixture-old-stop", reason: "provider_rate_limited",
  category: "rate_limit", signal: "fixture", detectedAt: "2026-12-02T00:00:00.000Z" };
const report = { provider: "claude", source: "read", restriction: { reason: "provider_rate_limited", category: "rate_limit", signal: "reason" } };
const gate = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function temp(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-stop-replacement-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  await stops.writeProviderStop(home, oldStop);
  return home;
}

test("D17 guarded clear retains the old record when vetoed", async t => {
  const home = await temp(t);
  let checks = 0;
  assert.deepEqual(await stops.clearProviderStop(home, { shouldClear: () => { checks++; return false; } }), { cleared: false });
  assert.equal(checks, 1);
  assert.equal((await stops.readProviderStop(home))?.triggerTurnId, oldStop.triggerTurnId);
  assert.deepEqual(await stops.clearProviderStop(home, { shouldClear: () => true }), { cleared: true });
  assert.equal(await stops.readProviderStop(home), null);
});

for (const failWrite of [false, true]) {
  test(`D17 deferred report retains durable stop until replacement ${failWrite ? "fails" : "commits"}`, { timeout: 15000 }, async t => {
    let broker, ack, pending;
    const entered = gate(), release = gate(), deferred = gate(), writing = gate(), commit = gate();
    t.after(async () => { release.resolve(); commit.resolve(); await Promise.allSettled([ack, pending]); await broker?.close(); });
    const home = await temp(t);
    broker = await startBroker({ home, mode: "tray", log(event) { if (event === "direct_provider_stop_deferred") deferred.resolve(); },
      runner: { async run() { assert.fail("must not run"); } }, deps: { providerStopStore: {
        ...stops,
        async clearProviderStop(dir, options) { entered.resolve(); await release.promise; return stops.clearProviderStop(dir, options); },
        async writeProviderStop(dir, stop) {
          writing.resolve(); await commit.promise;
          if (failWrite) throw Object.assign(new Error("fixture replacement failure"), { code: "EACCES" });
          return stops.writeProviderStop(dir, stop);
        },
      } } });
    const record = { host: "127.0.0.1", port: broker.port, token: broker.token };
    ack = request(record, "POST", "/provider-stop/acknowledge", { expectedStop: oldStop });
    await entered.promise;
    pending = request(record, "POST", "/provider-stop/report", report);
    await deferred.promise;
    release.resolve();
    await writing.promise;
    assert.equal((await stops.readProviderStop(home))?.triggerTurnId, oldStop.triggerTurnId, "old stop must survive until replacement commit");
    assert.equal((await getStatus(record)).json.providerStopPending?.provider, "claude");
    assert.equal((await createTurn(record, { provider: "chatgpt", prompt: "blocked" })).status, 423);
    commit.resolve();
    const [acknowledged, reported] = await Promise.all([ack, pending]);
    assert.equal(acknowledged.status, 409);
    assert.equal(acknowledged.json.code, "PROVIDER_STOP_EVENT_CHANGED");
    assert.equal(reported.status, failWrite ? 507 : 200);
    const state = (await getStatus(record)).json.providerStop;
    assert.equal(state.provider, "claude");
    const persisted = await stops.readProviderStop(home);
    assert.equal(persisted?.triggerTurnId, failWrite ? oldStop.triggerTurnId : state.triggerTurnId);
    if (failWrite) assert.equal(state.persistenceError, "EACCES");
    assert.equal((await createTurn(record, { provider: "chatgpt", prompt: "still blocked" })).status, 423);
  });
}

// The child exits abruptly inside the replacement write, before it creates
// a new stop file. This is an OS-process boundary, not a graceful close.
test("D17 interrupted replacement leaves a restart-visible stop", { timeout: 30000 }, async t => {
  const home = await temp(t);
  const source = file => JSON.stringify(new URL(`../src/${file}`, import.meta.url).href);
  const child = `
import { startBroker } from ${source("broker/server.js")};
import { request } from ${source("broker/client.js")};
import * as stops from ${source("broker/provider-stop-store.js")};
const home = process.argv[1];
const gate = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const entered = gate(), release = gate(), deferred = gate();
const broker = await startBroker({ home, mode: 'tray', log(event) { if (event === 'direct_provider_stop_deferred') deferred.resolve(); },
  runner: { async run() { throw Error('must not run'); } }, deps: { providerStopStore: { ...stops,
    async clearProviderStop(dir, options) { entered.resolve(); await release.promise; return stops.clearProviderStop(dir, options); },
    async writeProviderStop() { process.exit(73); },
  } } });
const record = { host: '127.0.0.1', port: broker.port, token: broker.token };
const ack = request(record, 'POST', '/provider-stop/acknowledge', { expectedStop: ${JSON.stringify(oldStop)} });
await entered.promise;
const report = request(record, 'POST', '/provider-stop/report', ${JSON.stringify(report)});
await deferred.promise;
release.resolve();
await Promise.all([ack, report]);
throw Error('expected injected exit');
`;
  await assert.rejects(promisify(execFile)(process.execPath, ["--input-type=module", "-e", child, home], {
    timeout: 15000, windowsHide: true, env: { ...process.env, WFA_HOME: home },
  }), { code: 73 });
  assert.equal((await stops.readProviderStop(home))?.triggerTurnId, oldStop.triggerTurnId);
  let recoverCalls = 0;
  const successor = await startBroker({ home, mode: "tray", runner: {
    async recover() { recoverCalls++; }, async run() { assert.fail("must not run"); },
  } });
  try {
    const record = { host: "127.0.0.1", port: successor.port, token: successor.token };
    assert.equal(recoverCalls, 0);
    assert.equal((await getStatus(record)).json.providerStop?.triggerTurnId, oldStop.triggerTurnId);
    assert.equal((await createTurn(record, { provider: "claude", prompt: "blocked after abrupt exit" })).status, 423);
  } finally { await successor.close(); }
});
