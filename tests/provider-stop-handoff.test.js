import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { reportDirectProviderRestriction } from "../src/broker/direct-provider-stop.js";
import { startBroker } from "../src/broker/server.js";
import { getStatus, request } from "../src/broker/client.js";
import { acquireInstanceLock, readBrokerRecord } from "../src/broker/lifecycle.js";
import * as stops from "../src/broker/provider-stop-store.js";
import * as quarantine from "../src/broker/gemini-quarantine-store.js";

const report = {
  home: null,
  provider: "claude",
  restriction: { reason: "provider_rate_limited", category: "rate_limit", signal: "reason" },
  source: "read",
};
const gate = () => {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
};
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function temp(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-stop-handoff-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return home;
}

function requestReport(home, deps = {}) {
  return reportDirectProviderRestriction({ ...report, home, deps: {
    handoffTimeoutMs: 8000,
    handoffPollIntervalMs: 10,
    ...deps,
  } });
}

test("D17 startup handoff waits for the owning broker to publish its endpoint", { timeout: 12000 }, async t => {
  const home = await temp(t);
  const entered = gate(), release = gate();
  let broker;
  const starting = startBroker({ home, mode: "tray", runner: {
    async recover() { entered.resolve(); await release.promise; },
    async run() { assert.fail("a direct stop must block turns"); },
  } }).then(value => { broker = value; return value; });
  t.after(async () => { release.resolve(); await starting.catch(() => {}); await broker?.close(); });

  await entered.promise;
  const publishing = requestReport(home);
  await delay(50);
  assert.equal(await readBrokerRecord(home), null, "startup has not published the endpoint yet");
  assert.equal(await stops.readProviderStop(home), null, "observer must not write around the startup owner");

  release.resolve();
  await starting;
  const stop = await publishing;
  const record = await readBrokerRecord(home);
  assert.equal((await getStatus(record)).json.providerStop.triggerTurnId, stop.triggerTurnId);
  assert.equal((await stops.readProviderStop(home)).triggerTurnId, stop.triggerTurnId);
});

test("D17 failed startup releases ownership for one local durable handoff", { timeout: 12000 }, async t => {
  const home = await temp(t);
  const entered = gate(), release = gate();
  const starting = startBroker({ home, mode: "tray", runner: {
    async recover() { entered.resolve(); await release.promise; throw Object.assign(new Error("synthetic startup failure"), { code: "FIXTURE_START_FAILED" }); },
    async run() { assert.fail("failed startup cannot run turns"); },
  } });
  starting.catch(() => {});
  await entered.promise;
  const publishing = requestReport(home);
  await delay(50);
  assert.equal(await stops.readProviderStop(home), null);
  release.resolve();
  await assert.rejects(starting, { code: "FIXTURE_START_FAILED" });
  const stop = await publishing;
  assert.equal(stop.provider, "claude");
  assert.match(stop.triggerTurnId, /^direct-read-/);
  assert.equal((await stops.readProviderStop(home)).triggerTurnId, stop.triggerTurnId);
  assert.equal(await readBrokerRecord(home), null);
});

test("D17 graceful exit hands off locally only after an admitted mutation releases ownership", { timeout: 12000 }, async t => {
  const home = await temp(t);
  const entered = gate(), release = gate();
  let broker;
  t.after(async () => { release.resolve(); await broker?.close(); });
  broker = await startBroker({ home, mode: "tray", runner: {
    async run() { assert.fail("no turn should run"); },
  }, deps: { geminiQuarantineStore: {
    ...quarantine,
    async writeGeminiQuarantine(dir, value) {
      entered.resolve();
      await release.promise;
      return quarantine.writeGeminiQuarantine(dir, value);
    },
  } } });
  const record = await readBrokerRecord(home);
  const mutation = request(record, "POST", "/gemini-quarantine/activate");
  await entered.promise;

  const closing = broker.close();
  const publishing = requestReport(home);
  await delay(100);
  assert.equal(await stops.readProviderStop(home), null, "observer must not write while shutdown owner is held");
  assert.equal((await readBrokerRecord(home))?.instanceId, record.instanceId);

  release.resolve();
  await mutation;
  await closing;
  const stop = await publishing;
  assert.equal(stop.provider, "claude");
  assert.equal((await stops.readProviderStop(home)).triggerTurnId, stop.triggerTurnId);
  assert.equal(await readBrokerRecord(home), null);
});

test("D17 a status-to-report shutdown race sends one POST then waits for local handoff", { timeout: 12000 }, async t => {
  const home = await temp(t);
  let broker;
  t.after(async () => { await broker?.close(); });
  broker = await startBroker({ home, mode: "tray", runner: { async run() { assert.fail("no turn should run"); } } });
  const entered = gate(), release = gate();
  let reportPosts = 0;
  const publishing = requestReport(home, {
    async getStatus(record) {
      const status = await getStatus(record);
      entered.resolve();
      await release.promise;
      return status;
    },
    async request(...args) {
      if (args[1] === "POST" && args[2] === "/provider-stop/report") reportPosts++;
      return request(...args);
    },
  });
  await entered.promise;
  const closing = broker.close();
  release.resolve();
  const stop = await publishing;
  await closing;
  assert.equal(reportPosts, 1, "an ambiguous report request must never be retried");
  assert.equal((await stops.readProviderStop(home)).triggerTurnId, stop.triggerTurnId);
  assert.equal(await readBrokerRecord(home), null);
});

test("D17 a live but unreachable owner times out without a disk-only bypass", async t => {
  const home = await temp(t);
  const owner = await acquireInstanceLock(home);
  t.after(() => owner?.release());
  await assert.rejects(requestReport(home, { handoffTimeoutMs: 100, handoffPollIntervalMs: 10 }), error => {
    assert.equal(error.code, "PROVIDER_STOP_PUBLICATION_FAILED");
    assert.equal(error.cause?.code, "BROKER_HANDOFF_TIMEOUT");
    return true;
  });
  assert.equal(await stops.readProviderStop(home), null);
});

test("D17 an ambiguous response after a committed report reuses the existing latch after owner release", { timeout: 12000 }, async t => {
  const home = await temp(t);
  let broker;
  t.after(async () => { await broker?.close(); });
  broker = await startBroker({ home, mode: "tray", runner: { async run() { assert.fail("no turn should run"); } } });
  const committed = gate(), releaseResponse = gate();
  let reportPosts = 0;
  const publishing = requestReport(home, {
    async request(...args) {
      if (args[1] === "POST" && args[2] === "/provider-stop/report") {
        reportPosts++;
        const response = await request(...args);
        committed.resolve(response.json.providerStop);
        await releaseResponse.promise;
        throw Object.assign(new Error("synthetic response lost after commit"), { code: "BROKER_UNREACHABLE" });
      }
      return request(...args);
    },
  });
  const committedStop = await committed.promise;
  assert.equal((await stops.readProviderStop(home)).triggerTurnId, committedStop.triggerTurnId);
  const closing = broker.close();
  releaseResponse.resolve();
  const returnedStop = await publishing;
  await closing;
  assert.equal(reportPosts, 1, "the ambiguous report must not be sent twice");
  assert.equal(returnedStop.triggerTurnId, committedStop.triggerTurnId, "the existing durable event identity must be reused");
  assert.equal((await stops.readProviderStop(home)).triggerTurnId, committedStop.triggerTurnId);
  assert.equal(await readBrokerRecord(home), null);
});
