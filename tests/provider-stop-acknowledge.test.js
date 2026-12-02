import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { createServer } from "node:http";
import path from "node:path";
import { startBroker } from "../src/broker/server.js";
import { acknowledgeProviderRestriction, createTurn, getStatus, request } from "../src/broker/client.js";
import * as stops from "../src/broker/provider-stop-store.js";

function gate() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

async function eventually(fn) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail("Condition not reached");
}

test("D17 concurrent acknowledgement cannot clear a later provider stop", { timeout: 15000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-stop-ack-"));
  const entered = gate(), release = gate();
  let broker, firstAck, clears = 0;
  const runs = [];
  t.after(async () => {
    release.resolve();
    await firstAck?.catch(() => {});
    await broker?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  broker = await startBroker({ home, mode: "tray", runner: {
    async run(turn) {
      runs.push(turn.prompt);
      return { status: "needs_human", reason: "provider_rate_limited" };
    },
  }, deps: { providerStopStore: { ...stops, async clearProviderStop(dir, options) {
    if (++clears === 1) { entered.resolve(); await release.promise; }
    return stops.clearProviderStop(dir, options);
  } } } });
  const record = { host: "127.0.0.1", port: broker.port, token: broker.token };
  const risk1 = await createTurn(record, { provider: "chatgpt", prompt: "first synthetic restriction" });
  assert.equal(risk1.status, 202);
  await eventually(async () => (await getStatus(record)).json.providerStop?.triggerTurnId === risk1.json.id);
  firstAck = acknowledgeProviderRestriction(record);
  firstAck.catch(() => {});
  await entered.promise;
  const duplicate = await acknowledgeProviderRestriction(record);
  // Exercise the actual old failure before asserting: if a duplicate
  // prematurely cleared the latch, a new event can be erased by the
  // original, still-blocked clear. The fixed path rejects the duplicate.
  const blocked = await createTurn(record, { provider: "claude", prompt: "second synthetic restriction" });
  if (blocked.status === 202) {
    await eventually(async () => (await getStatus(record)).json.providerStop?.triggerTurnId === blocked.json.id);
  }
  release.resolve();
  assert.equal((await firstAck).status, 200);
  assert.equal(duplicate.status, 409, "overlapping acknowledgement must not perform a second clear");
  assert.equal(duplicate.json.code, "PROVIDER_STOP_ACKNOWLEDGE_IN_PROGRESS");
  assert.equal(blocked.status, 423);
  assert.equal(clears, 1);
  const risk2 = await createTurn(record, { provider: "claude", prompt: "second synthetic restriction" });
  assert.equal(risk2.status, 202);
  await eventually(async () => (await getStatus(record)).json.providerStop?.triggerTurnId === risk2.json.id);
  assert.equal((await stops.readProviderStop(home)).triggerTurnId, risk2.json.id);
  assert.equal((await createTurn(record, { provider: "chatgpt", prompt: "blocked" })).status, 423);
  assert.deepEqual(runs, ["first synthetic restriction", "second synthetic restriction"]);
});

test("D17 failed acknowledgement retains the latch and permits a later explicit acknowledgement", { timeout: 15000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-stop-ack-"));
  let broker, clears = 0;
  t.after(async () => {
    await broker?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  broker = await startBroker({ home, mode: "tray", runner: {
    async run() { return { status: "needs_human", reason: "provider_rate_limited" }; },
  }, deps: { providerStopStore: { ...stops, async clearProviderStop(dir, options) {
    if (++clears === 1) throw Object.assign(new Error("synthetic clear failure"), { code: "EACCES" });
    return stops.clearProviderStop(dir, options);
  } } } });
  const record = { host: "127.0.0.1", port: broker.port, token: broker.token };
  const risk = await createTurn(record, { provider: "chatgpt", prompt: "synthetic restriction" });
  await eventually(async () => (await getStatus(record)).json.providerStop?.triggerTurnId === risk.json.id);
  assert.equal((await acknowledgeProviderRestriction(record)).status, 500);
  assert.equal((await stops.readProviderStop(home)).triggerTurnId, risk.json.id);
  assert.equal((await getStatus(record)).json.providerStop.triggerTurnId, risk.json.id);
  assert.equal((await createTurn(record, { provider: "claude", prompt: "blocked" })).status, 423);
  assert.equal((await acknowledgeProviderRestriction(record)).json.cleared, true);
  assert.equal(clears, 2);
  assert.equal(await stops.readProviderStop(home), null);
  assert.equal((await getStatus(record)).json.providerStop, null);
});

function stopIdentity(stop) {
  return { provider: stop.provider, triggerTurnId: stop.triggerTurnId, detectedAt: stop.detectedAt };
}

async function eventFixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-stop-event-"));
  let broker;
  t.after(async () => {
    await broker?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  broker = await startBroker({ home, mode: "tray", runner: {
    async run() { return { status: "needs_human", reason: "provider_rate_limited" }; },
  } });
  const record = { host: "127.0.0.1", port: broker.port, token: broker.token };
  async function trigger(provider) {
    const response = await createTurn(record, { provider, prompt: "synthetic restriction" });
    assert.equal(response.status, 202);
    return eventually(async () => {
      const stop = (await getStatus(record)).json.providerStop;
      return stop?.triggerTurnId === response.json.id ? stop : null;
    });
  }
  async function assertRetained(stop) {
    assert.deepEqual(stopIdentity(await stops.readProviderStop(home)), stopIdentity(stop));
    assert.deepEqual(stopIdentity((await getStatus(record)).json.providerStop), stopIdentity(stop));
    assert.equal((await createTurn(record, { provider: "chatgpt", prompt: "blocked" })).status, 423);
  }
  return { record, trigger, assertRetained };
}

test("D17 delayed acknowledgement of a cleared event cannot clear a new event", { timeout: 15000 }, async t => {
  const { record, trigger, assertRetained } = await eventFixture(t);
  const first = await trigger("chatgpt");
  assert.equal((await acknowledgeProviderRestriction(record)).json.cleared, true);
  const second = await trigger("claude");
  const stale = await request(record, "POST", "/provider-stop/acknowledge", { expectedStop: stopIdentity(first) });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.code, "PROVIDER_STOP_EVENT_CHANGED");
  await assertRetained(second);
  assert.equal((await acknowledgeProviderRestriction(record)).json.cleared, true);
});

test("D17 acknowledgement of an empty snapshot cannot clear a newly published stop", { timeout: 15000 }, async t => {
  const { record, trigger, assertRetained } = await eventFixture(t);
  assert.equal((await acknowledgeProviderRestriction(record)).json.cleared, false);
  const stop = await trigger("chatgpt");
  const stale = await request(record, "POST", "/provider-stop/acknowledge", { expectedStop: null });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.code, "PROVIDER_STOP_EVENT_CHANGED");
  await assertRetained(stop);
});

test("D17 missing or malformed acknowledgement identity cannot clear an active stop", { timeout: 15000 }, async t => {
  const { record, trigger, assertRetained } = await eventFixture(t);
  const stop = await trigger("chatgpt");
  for (const body of [undefined, {}, { expectedStop: { triggerTurnId: stop.triggerTurnId } }]) {
    const response = await request(record, "POST", "/provider-stop/acknowledge", body);
    assert.equal(response.status, 400);
    await assertRetained(stop);
  }
});


test("D17 new acknowledgement client does not send a clear to an old broker", { timeout: 15000 }, async t => {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ providerStop: { provider: "chatgpt", triggerTurnId: "old", detectedAt: "2026-12-02T00:00:00Z" } }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const record = { host: "127.0.0.1", port: server.address().port, token: "synthetic" };
  const response = await acknowledgeProviderRestriction(record);
  assert.equal(response.status, 409);
  assert.equal(response.json.code, "PROVIDER_STOP_ACKNOWLEDGE_BINDING_UNSUPPORTED");
  assert.deepEqual(calls, ["GET /status"]);
});


test("D17 captured pending stop identity remains valid after durable publication", { timeout: 15000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-stop-pending-ack-"));
  const entered = gate(), release = gate();
  let broker, clears = 0;
  t.after(async () => {
    release.resolve();
    await broker?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  broker = await startBroker({ home, mode: "tray", runner: {
    async run() { return { status: "needs_human", reason: "provider_rate_limited" }; },
  }, deps: { providerStopStore: { ...stops, async writeProviderStop(dir, stop) {
    entered.resolve(); await release.promise;
    return stops.writeProviderStop(dir, stop);
  }, async clearProviderStop(dir, options) { ++clears; return stops.clearProviderStop(dir, options); } } } });
  const record = { host: "127.0.0.1", port: broker.port, token: broker.token };
  const risk = await createTurn(record, { provider: "chatgpt", prompt: "synthetic restriction" });
  await entered.promise;
  const status = (await getStatus(record)).json;
  assert.equal(status.providerStop, null);
  assert.equal(status.providerStopPending.triggerTurnId, risk.json.id);
  const expectedStop = stopIdentity(status.providerStopPending);
  assert.equal(clears, 0);
  release.resolve();
  await eventually(async () => (await getStatus(record)).json.providerStop?.triggerTurnId === risk.json.id);
  const response = await request(record, "POST", "/provider-stop/acknowledge", { expectedStop });
  assert.equal(response.status, 200);
  assert.equal(response.json.previous.triggerTurnId, risk.json.id);
  assert.equal(clears, 1);
  assert.equal(await stops.readProviderStop(home), null);
});


test("D17 acknowledgement client sends the pending event identity from status", { timeout: 15000 }, async t => {
  const pending = { provider: "claude", triggerTurnId: "pending", detectedAt: "2026-12-02T00:00:00Z", reason: "provider_rate_limited" };
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push([req.method, req.url, chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null]);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.method === "GET" ? {
      providerStopAcknowledgementBinding: true, providerStop: null, providerStopPending: pending,
    } : { cleared: true }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const record = { host: "127.0.0.1", port: server.address().port, token: "synthetic" };
  assert.equal((await acknowledgeProviderRestriction(record)).json.cleared, true);
  assert.deepEqual(calls, [
    ["GET", "/status", null],
    ["POST", "/provider-stop/acknowledge", { expectedStop: stopIdentity(pending) }],
  ]);
});
