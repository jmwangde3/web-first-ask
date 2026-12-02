import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readConversation } from "../src/engines/cdp-read.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { startBroker } from "../src/broker/server.js";
import { getStatus, createTurn, request, acknowledgeProviderRestriction } from "../src/broker/client.js";
import { acquireInstanceLock, readBrokerRecord } from "../src/broker/lifecycle.js";
import * as stops from "../src/broker/provider-stop-store.js";
import { reportDirectProviderRestriction } from "../src/broker/direct-provider-stop.js";

const url = "https://chatgpt.com/c/direct-fixture";
const complete = { userTurns: 1, answerTurns: 1, answerText: "fixture", answerActionsVisible: true, readOk: true };
const risk = { ...complete, hasChallenge: true };
const report = { provider: "claude", source: "login", restriction: { reason: "provider_rate_limited", category: "rate_limit", signal: "reason" } };
const gate = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function eventually(fn) {
  for (let i = 0; i < 200; i++) { const value = await fn(); if (value) return value; await new Promise(r => setTimeout(r, 10)); }
  assert.fail("fixture condition not reached");
}
async function temp(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-direct-stop-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return home;
}
async function readFixture(home, { primary = risk, fresh = risk } = {}) {
  let now = 0, opened = 0, closed = 0, samples = 0;
  const result = await readConversation({ home, url, deps: {
    now: () => now, sleep: async ms => { now += ms; },
    recoverBrowser: async () => ({ chrome: { port: 9222 } }),
    connectCdp: async () => ({ close() {}, async send() { closed++; } }),
    driver: {
      listPageTargets: async () => [{ targetId: "main", url }, ...(opened ? [{ targetId: "fresh", url }] : [])],
      attachTab: async () => ({ sessionId: "main" }),
      openTab: async () => { opened++; return { targetId: "fresh", sessionId: "fresh" }; },
      readTurnState: async (_, session) => { samples++; return session === "main" ? primary : fresh; },
    },
  } });
  return { result, opened, closed, samples };
}
async function loginFixture(home, title) {
  const calls = [];
  const sink = { write() {} };
  const outcome = await runCdpCommand(["login", "--provider", "claude", "--timeout", "150", "--recover-off-origin"], {
    home, stdout: sink, stderr: sink,
    recoverBrowser: async () => ({ action: "ADOPT", chrome: { port: 9222 } }),
    connectCdp: async () => ({ close() {}, async send(method) {
      calls.push(method); return { result: { value: { title, offOrigin: true, loggedIn: false } } };
    } }),
    driver: { openTab: async () => ({ targetId: "t", sessionId: "s" }) },
    now: () => 0, sleep: async () => { assert.fail("restriction must stop polling"); },
  });
  return { outcome, calls };
}

test("D17 primary and fresh read restrictions persist locally, retain tabs, and block the next operation", async t => {
  for (const primary of [risk, complete]) {
    const home = await temp(t);
    const r = await readFixture(home, { primary });
    const stop = await stops.readProviderStop(home);
    assert.equal(r.result.status, "needs_user");
    assert.equal(r.result.evidence.providerStop?.triggerTurnId, stop?.triggerTurnId);
    assert.equal(stop?.provider, "chatgpt");
    assert.match(stop.triggerTurnId, /^direct-read-/);
    assert.equal(r.opened, primary === complete ? 1 : 0);
    assert.equal(r.closed, 0);
    await assert.rejects(readConversation({ home, url, deps: { recoverBrowser: async () => assert.fail("must not recover") } }), { code: "PROVIDER_RESTRICTION_HALT" });
    assert.equal(await readBrokerRecord(home), null);
  }
});

test("D17 ordinary login and consent states are not global stops", async t => {
  for (const primary of [{ loggedOut: true }, { completionBlocked: true, extensionConsent: true }]) {
    const home = await temp(t);
    assert.equal((await readFixture(home, { primary })).result.status, "needs_user");
    assert.equal(await stops.readProviderStop(home), null);
  }
});

test("D17 standalone login restriction persists without starting a broker or navigating", async t => {
  const home = await temp(t);
  const r = await loginFixture(home, "Too many requests");
  assert.equal(r.outcome.error?.code, "LOGIN_INTERVENTION_REQUIRED");
  const stop = await stops.readProviderStop(home);
  assert.equal(stop?.provider, "claude");
  assert.match(stop.triggerTurnId, /^direct-login-/);
  assert.equal(stop.reason, "provider_rate_limited");
  assert.equal(r.calls.filter(m => m === "Runtime.evaluate").length, 1);
  assert.ok(r.calls.every(m => ["Browser.getWindowForTarget", "Runtime.evaluate"].includes(m)));
  assert.equal(await readBrokerRecord(home), null);
});

test("D17 direct read reports to live broker, cancels running work and refuses new admissions", { timeout: 15000 }, async t => {
  const entered = gate(), aborted = gate(), release = gate();
  let broker;
  t.after(async () => { release.resolve(); await broker?.close(); });
  const home = await temp(t);
  broker = await startBroker({ home, mode: "tray", runner: { async run(_, signal) {
    signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    entered.resolve(); await release.promise; return { status: "completed" };
  } } });
  const record = await readBrokerRecord(home);
  const turn = await createTurn(record, { provider: "claude", conversationId: "direct-fixture", prompt: "synthetic running" });
  await entered.promise;
  const queued = await createTurn(record, { provider: "claude", conversationId: "direct-fixture", prompt: "synthetic queued" });
  assert.equal(queued.json.state, "queued");
  const r = await readFixture(home);
  assert.equal(r.result.status, "needs_user");
  const state = (await getStatus(record)).json;
  assert.equal(state.providerStop?.provider, "chatgpt");
  await aborted.promise;
  assert.equal(state.turns.find(x => x.id === turn.json.id).state, "needs_human");
  const halted = state.turns.find(x => x.id === queued.json.id);
  assert.equal(halted.state, "failed");
  assert.equal(halted.evidence.submitted, false);
  assert.equal((await createTurn(record, { provider: "chatgpt", prompt: "blocked" })).status, 423);
  assert.equal((await stops.readProviderStop(home)).triggerTurnId, state.providerStop.triggerTurnId);
});

test("D17 instance owner without reachable endpoint refuses local-only publication", async t => {
  let lock;
  t.after(() => lock?.release());
  const home = await temp(t);
  lock = await acquireInstanceLock(home);
  await assert.rejects(reportDirectProviderRestriction({ home, provider: "chatgpt",
    restriction: { reason: "provider_rate_limited", category: "rate_limit", signal: "reason" },
    source: "read", deps: { handoffTimeoutMs: 100, handoffPollIntervalMs: 10 } }),
    { code: "PROVIDER_STOP_PUBLICATION_FAILED" });
  assert.equal(await stops.readProviderStop(home), null);
});

test("D17 report received during old acknowledgement becomes a new stop before work can resume", { timeout: 15000 }, async t => {
  const entered = gate(), release = gate(), deferred = gate();
  let broker, ack, pending;
  t.after(async () => { release.resolve(); await Promise.allSettled([ack, pending]); await broker?.close(); });
  const home = await temp(t);
  broker = await startBroker({ home, mode: "tray", log(event) { if (event === "direct_provider_stop_deferred") deferred.resolve(); },
    runner: { async run() { return { status: "needs_human", reason: "provider_rate_limited" }; } },
    deps: { providerStopStore: { ...stops, async clearProviderStop(dir, options) { entered.resolve(); await release.promise; return stops.clearProviderStop(dir, options); } } } });
  const record = await readBrokerRecord(home);
  const first = await createTurn(record, { provider: "chatgpt", prompt: "first synthetic risk" });
  await eventually(async () => (await getStatus(record)).json.providerStop?.triggerTurnId === first.json.id);
  ack = acknowledgeProviderRestriction(record);
  await entered.promise;
  pending = request(record, "POST", "/provider-stop/report", report);
  // A missing endpoint must fail the old-code check without hanging the fixture.
  const winner = await Promise.race([deferred.promise.then(() => "deferred"), pending.then(() => "returned")]);
  assert.equal(winner, "deferred");
  assert.equal((await createTurn(record, { provider: "claude", prompt: "blocked during clear" })).status, 423);
  release.resolve();
  const [cleared, reported] = await Promise.all([ack, pending]);
  assert.equal(cleared.status, 409);
  assert.equal(cleared.json.code, "PROVIDER_STOP_EVENT_CHANGED");
  assert.equal(reported.status, 200);
  const stop = (await getStatus(record)).json.providerStop;
  assert.equal(stop.provider, "claude");
  assert.match(stop.triggerTurnId, /^direct-login-/);
  assert.equal((await stops.readProviderStop(home)).triggerTurnId, stop.triggerTurnId);
  assert.equal((await createTurn(record, { provider: "chatgpt", prompt: "blocked after clear" })).status, 423);
});


test("D17 failed stop-file write in live broker is reported, while memory remains stopped", async t => {
  let broker;
  t.after(() => broker?.close());
  const home = await temp(t);
  broker = await startBroker({ home, mode: "tray", runner: { async run() { assert.fail("must not run"); } },
    deps: { providerStopStore: { ...stops, async writeProviderStop() { throw Object.assign(new Error("fixture write failure"), { code: "EACCES" }); } } } });
  const record = await readBrokerRecord(home);
  await assert.rejects(readFixture(home, { primary: complete }), { code: "PROVIDER_STOP_PUBLICATION_FAILED" });
  const state = (await getStatus(record)).json;
  assert.equal(state.providerStop?.persistenceError, "EACCES");
  assert.equal(state.providerStop?.provider, "chatgpt");
  assert.equal(await stops.readProviderStop(home), null);
  assert.equal((await createTurn(record, { provider: "claude", prompt: "blocked" })).status, 423);
});

test("D17 local report survives subsequent broker startup without browser recovery", async t => {
  let broker;
  t.after(() => broker?.close());
  const home = await temp(t);
  const r = await loginFixture(home, "CAPTCHA");
  assert.equal(r.outcome.error?.code, "LOGIN_INTERVENTION_REQUIRED");
  const stop = await stops.readProviderStop(home);
  assert.ok(stop);
  broker = await startBroker({ home, mode: "tray", runner: {
    async recover() { assert.fail("stopped startup must not recover browser"); },
    async run() { assert.fail("stopped startup must not run"); },
  } });
  const record = await readBrokerRecord(home);
  assert.equal((await getStatus(record)).json.providerStop.triggerTurnId, stop.triggerTurnId);
  assert.equal((await createTurn(record, { provider: "chatgpt", prompt: "blocked" })).status, 423);
});
