import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startBroker } from "../src/broker/server.js";
import { createTurn, getTurn } from "../src/broker/client.js";
import * as journal from "../src/broker/journal.js";
import * as results from "../src/broker/result-store.js";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function gate() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
async function eventually(fn, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await sleep(10);
  }
  assert.fail("Condition not reached");
}
async function fixture(t, options, release = []) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-d1-idle-"));
  let broker;
  t.after(async () => {
    for (const g of release) g.resolve();
    await broker?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  broker = await startBroker({ home, mode: "off", idleTimeoutMs: 100, idleGraceMs: 0,
    runner: { run: async () => ({ status: "completed", text: "synthetic answer" }) }, ...options });
  const record = { host: "127.0.0.1", port: broker.port, token: broker.token };
  return { home, broker, record };
}

test("D1 pending POST admission pins the broker before turn registration", async t => {
  const entered = gate(), release = gate();
  let idleCalls = 0, runs = 0;
  const { home, broker, record } = await fixture(t, {
    onIdle: async () => { idleCalls++; },
    runner: { run: async () => { runs++; return { status: "completed", text: "admitted" }; } },
    deps: { journal: { ...journal, findCommitted: async () => { entered.resolve(); await release.promise; return null; } } },
  }, [release]);
  const post = createTurn(record, { provider: "chatgpt", prompt: "synthetic admission" });
  // Observe rejection even if an assertion fails before awaiting the POST.
  post.catch(() => {});
  await entered.promise;
  await sleep(350);
  assert.equal(idleCalls, 0, "idle callback while POST admission is in flight");
  assert.equal(runs, 0);
  release.resolve();
  const response = await post;
  assert.equal(response.status, 202);
  await eventually(async () => (await results.readResult(home, response.json.id))?.state === "completed");
  assert.equal(runs, 1);
  await eventually(() => idleCalls === 1);
  await broker.closed;
});

test("D1 terminal turn persistence pins the broker after another turn finishes", async t => {
  const entered = gate(), release = gate();
  let idleCalls = 0;
  const { home, broker, record } = await fixture(t, {
    onIdle: async () => { idleCalls++; },
    deps: { resultStore: { ...results, recordResult: async (dir, turn) => {
      if (turn.text === "held") { entered.resolve(); await release.promise; }
      return results.recordResult(dir, turn);
    } } },
    runner: { run: async turn => ({ status: "completed", text: turn.prompt }) },
  }, [release]);
  const first = await createTurn(record, { provider: "chatgpt", prompt: "held" });
  assert.equal(first.status, 202);
  await entered.promise;
  const second = await createTurn(record, { provider: "claude", prompt: "second" });
  assert.equal(second.status, 202);
  await eventually(async () => (await results.readResult(home, second.json.id))?.state === "completed");
  assert.equal(await results.readResult(home, first.json.id), null);
  await sleep(350);
  assert.equal(idleCalls, 0, "idle callback while terminal result persistence is in flight");
  const held = await getTurn(record, first.json.id);
  assert.equal(held.status, 200);
  assert.equal(held.json.state, "completed");
  release.resolve();
  await eventually(async () => (await results.readResult(home, first.json.id))?.text === "held");
  await eventually(() => idleCalls === 1);
  await broker.closed;
});

test("D1 idle callback cannot close the broker using an obsolete idle interval", async t => {
  const entered = gate(), release = gate();
  let idleCalls = 0;
  const { home, broker, record } = await fixture(t, {
    idleTimeoutMs: 500,
    onIdle: async () => { if (++idleCalls === 1) { entered.resolve(); await release.promise; } },
  }, [release]);
  await entered.promise;
  const response = await createTurn(record, { provider: "chatgpt", prompt: "new work" });
  assert.equal(response.status, 202);
  await eventually(async () => (await results.readResult(home, response.json.id))?.state === "completed");
  release.resolve();
  // A new idle interval must be observed before a new callback can close.
  await eventually(() => idleCalls === 2);
  await broker.closed;
});

test("D1 idle callbacks do not overlap while new work starts and finishes", async t => {
  const entered = gate(), release = gate();
  let idleCalls = 0;
  const { home, broker, record } = await fixture(t, {
    onIdle: async () => { if (++idleCalls === 1) { entered.resolve(); await release.promise; } },
  }, [release]);
  await entered.promise;
  const response = await createTurn(record, { provider: "chatgpt", prompt: "short work" });
  assert.equal(response.status, 202);
  await eventually(async () => (await results.readResult(home, response.json.id))?.state === "completed");
  await sleep(350);
  assert.equal(idleCalls, 1, "overlapping onIdle callback");
  release.resolve();
  await broker.closed;
});
