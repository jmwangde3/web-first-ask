import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getStatus, request } from "../src/broker/client.js";
import { reportDirectProviderRestriction } from "../src/broker/direct-provider-stop.js";
import { acquireInstanceLock, readBrokerRecord, writeBrokerRecord } from "../src/broker/lifecycle.js";
import * as stops from "../src/broker/provider-stop-store.js";

const report = {
  provider: "claude",
  restriction: { reason: "provider_rate_limited", category: "rate_limit", signal: "reason" },
  source: "read",
};

async function temp(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-stop-deadline-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return home;
}

async function closedLoopbackPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

test("Broker status and report requests honor a caller-supplied timeout", { timeout: 5000 }, async t => {
  const server = createServer(() => {});
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise(resolve => server.close(() => resolve())));

  const record = {
    host: "127.0.0.1",
    port: server.address().port,
    token: "deadline-fixture",
  };
  await assert.rejects(getStatus(record, { timeoutMs: 40 }), error => {
    assert.equal(error.code, "BROKER_TIMEOUT");
    return true;
  });
  await assert.rejects(request(record, "POST", "/provider-stop/report", {
    provider: "claude",
    restriction: report.restriction,
    source: "read",
  }, { timeoutMs: 40 }), error => {
    assert.equal(error.code, "BROKER_TIMEOUT");
    return true;
  });
});

test("D17 handoff does not begin a report POST when status completes after the deadline", async () => {
  let clock = 100;
  let lockTimeoutMs = null;
  let reportPosts = 0;
  const record = {
    schema: 1, instanceId: "deadline-fixture", pid: process.pid,
    host: "127.0.0.1", port: 43210, token: "deadline-fixture",
  };

  await assert.rejects(reportDirectProviderRestriction({
    ...report,
    home: "unused-fixture-home",
    deps: {
      handoffTimeoutMs: 25,
      handoffPollIntervalMs: 5,
      now: () => clock,
      async acquireInstanceLock(_home, options) {
        lockTimeoutMs = options.timeoutMs;
        return null;
      },
      async readBrokerRecord() { return record; },
      async getStatus(_record, options) {
        assert.equal(options.timeoutMs, 25);
        clock += 26;
        return { status: 200, json: {
          instanceId: record.instanceId,
          pid: record.pid,
          directProviderStopPublication: true,
        } };
      },
      async request() {
        reportPosts++;
        return { status: 200, json: { providerStop: { triggerTurnId: "unexpected" } } };
      },
    },
  }), error => {
    assert.equal(error.code, "PROVIDER_STOP_PUBLICATION_FAILED");
    assert.equal(error.cause?.code, "BROKER_HANDOFF_TIMEOUT");
    return true;
  });

  assert.equal(lockTimeoutMs, 25);
  assert.equal(reportPosts, 0, "no POST may start after the deadline");
});

test("D17 a published live owner with an unreachable listener is never bypassed", { timeout: 5000 }, async t => {
  const home = await temp(t);
  const lock = await acquireInstanceLock(home);
  t.after(() => lock?.release());

  const record = {
    schema: 1,
    instanceId: "synthetic-live-owner",
    pid: process.pid,
    host: "127.0.0.1",
    port: await closedLoopbackPort(),
    token: "synthetic-live-owner",
  };
  await writeBrokerRecord(home, record);

  await assert.rejects(reportDirectProviderRestriction({
    ...report,
    home,
    deps: { handoffTimeoutMs: 150, handoffPollIntervalMs: 10 },
  }), error => {
    assert.equal(error.code, "PROVIDER_STOP_PUBLICATION_FAILED");
    assert.equal(error.cause?.code, "BROKER_HANDOFF_TIMEOUT");
    return true;
  });

  assert.deepEqual(await readBrokerRecord(home), record);
  assert.equal(await stops.readProviderStop(home), null);
});
