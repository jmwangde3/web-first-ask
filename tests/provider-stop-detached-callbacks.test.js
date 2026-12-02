import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startBroker } from "../src/broker/server.js";
import { createTurn } from "../src/broker/client.js";
import { acquireInstanceLock, readBrokerRecord } from "../src/broker/lifecycle.js";
import * as results from "../src/broker/result-store.js";

const gate = () => {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
};
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function eventually(fn, message = "fixture condition not reached") {
  for (let i = 0; i < 300; i++) {
    const value = await fn();
    if (value) return value;
    await delay(10);
  }
  assert.fail(message);
}

async function ownerHeld(home, record) {
  const contender = await acquireInstanceLock(home);
  if (contender) await contender.release();
  return !contender && (await readBrokerRecord(home))?.instanceId === record.instanceId;
}

async function post(record, pathname, body = {}) {
  const response = await fetch(`http://127.0.0.1:${record.port}${pathname}`, {
    method: "POST",
    headers: { "x-wfa-token": record.token, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

async function runningFixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-detached-callback-"));
  const runEntered = gate();
  const runReturned = gate();
  const cancelEntered = gate();
  const releaseCancel = gate();
  let cancelSettled = false;
  let broker;

  broker = await startBroker({
    home,
    mode: "tray",
    runner: {
      async run(_turn, signal) {
        runEntered.resolve();
        await new Promise(resolve => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", resolve, { once: true });
        });
        runReturned.resolve();
        return { status: "failed", reason: "cancelled" };
      },
      async cancel() {
        cancelEntered.resolve();
        await releaseCancel.promise;
        cancelSettled = true;
      },
    },
  });
  const record = await readBrokerRecord(home);
  const turn = await createTurn(record, { provider: "chatgpt", prompt: "synthetic cancellation fixture" });
  await runEntered.promise;

  t.after(async () => {
    releaseCancel.resolve();
    await broker?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  return {
    home, broker, record, turn: turn.json, runReturned, cancelEntered, releaseCancel,
    get cancelSettled() { return cancelSettled; },
  };
}

async function waitForResult(home, id) {
  await eventually(() => results.readResult(home, id), "runner result was not persisted");
  // runTurn removes itself from `active` immediately after the result write.
  await delay(25);
}

async function assertCloseWaitsForDetachedCancel(f) {
  let closed = false;
  const closing = f.broker.close().then(() => { closed = true; });
  await delay(75);
  assert.equal(closed, false, "broker close completed while runner.cancel was still pending");
  assert.equal(await ownerHeld(f.home, f.record), true,
    "instance lock was released while a detached runner.cancel callback was pending");
  assert.equal(f.cancelSettled, false);
  f.releaseCancel.resolve();
  await closing;
  assert.equal(f.cancelSettled, true);
  assert.equal(await readBrokerRecord(f.home), null);
  const successor = await acquireInstanceLock(f.home);
  assert.ok(successor, "ownership should transfer after detached cancellation settles");
  await successor.release();
}

test("D17 provider-stop handler settlement does not release ownership before detached runner.cancel", { timeout: 15000 }, async t => {
  const f = await runningFixture(t);
  const reply = await post(f.record, "/provider-stop/report", {
    provider: "claude",
    source: "read",
    restriction: { reason: "provider_rate_limited", category: "rate_limit", signal: "reason" },
  });
  assert.equal(reply.status, 200);
  await f.cancelEntered.promise;
  await f.runReturned.promise;
  await waitForResult(f.home, f.turn.id);
  await assertCloseWaitsForDetachedCancel(f);
});

test("D17 explicit cancel handler settlement does not release ownership before detached runner.cancel", { timeout: 15000 }, async t => {
  const f = await runningFixture(t);
  const reply = await post(f.record, `/turns/${f.turn.id}/cancel`);
  assert.equal(reply.status, 200);
  await f.cancelEntered.promise;
  await f.runReturned.promise;
  await waitForResult(f.home, f.turn.id);
  await assertCloseWaitsForDetachedCancel(f);
});

test("D17 shutdown's forced runner.cancel callback retains instance ownership", { timeout: 20000 }, async t => {
  const f = await runningFixture(t);
  let closed = false;
  const closing = f.broker.close().then(() => { closed = true; });
  await f.cancelEntered.promise;
  await f.runReturned.promise;
  await waitForResult(f.home, f.turn.id);
  await delay(75);
  assert.equal(closed, false, "close completed while its detached cancellation callback was pending");
  assert.equal(await ownerHeld(f.home, f.record), true);
  f.releaseCancel.resolve();
  await closing;
  assert.equal(f.cancelSettled, true);
  assert.equal(await readBrokerRecord(f.home), null);
});

test("D17 shutdown retains ownership until detached startup pruning settles", { timeout: 12000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-detached-prune-"));
  const pruneEntered = gate();
  const releasePrune = gate();
  let broker;
  t.after(async () => {
    releasePrune.resolve();
    await broker?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  broker = await startBroker({
    home,
    mode: "tray",
    runner: { async run() { assert.fail("no turn should run"); } },
    deps: {
      resultStore: {
        ...results,
        async pruneResults(dir) {
          pruneEntered.resolve();
          await releasePrune.promise;
          return results.pruneResults(dir);
        },
      },
    },
  });
  const record = await readBrokerRecord(home);
  await pruneEntered.promise;

  let closed = false;
  const closing = broker.close().then(() => { closed = true; });
  await delay(75);
  assert.equal(closed, false, "broker close completed while startup pruning was still pending");
  assert.equal(await ownerHeld(home, record), true);
  releasePrune.resolve();
  await closing;
  assert.equal(await readBrokerRecord(home), null);
  const successor = await acquireInstanceLock(home);
  assert.ok(successor);
  await successor.release();
});


test("D17 shutdown retains ownership until an in-flight idle hook settles", { timeout: 12000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-detached-idle-"));
  const idleEntered = gate();
  const releaseIdle = gate();
  let broker;
  t.after(async () => {
    releaseIdle.resolve();
    await broker?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  broker = await startBroker({
    home,
    mode: "off",
    idleTimeoutMs: 10,
    idleGraceMs: 0,
    onIdle: async () => {
      idleEntered.resolve();
      await releaseIdle.promise;
    },
    runner: { async run() { assert.fail("no turn should run"); } },
  });
  const record = await readBrokerRecord(home);
  await idleEntered.promise;

  let closed = false;
  const closing = broker.close().then(() => { closed = true; });
  await delay(75);
  assert.equal(closed, false, "broker close completed while the idle hook was still pending");
  assert.equal(await ownerHeld(home, record), true);
  releaseIdle.resolve();
  await closing;
  assert.equal(await readBrokerRecord(home), null);
  const successor = await acquireInstanceLock(home);
  assert.ok(successor);
  await successor.release();
});
