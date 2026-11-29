import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { discoverBroker } from "../src/broker/client.js";
import { readBrokerRecord, writeBrokerRecord } from "../src/broker/lifecycle.js";
import { startBroker } from "../src/broker/server.js";
import { runBrokerCommand } from "../src/broker/cli.js";

const tempHome = () => mkdtemp(path.join(os.tmpdir(), "wfa-r45-item8-test-"));
// 2147483647 can never be a live pid on this platform; broker.test.js
// uses it as a dead pid too.
const DEAD_PID = 2147483647;

function createMockStream() {
  let content = "";
  return {
    write: (chunk) => {
      content += chunk;
      return true;
    },
    get output() {
      return content;
    },
  };
}

async function writeRecord(home, { pid = DEAD_PID, port = 45991 } = {}) {
  await writeBrokerRecord(home, {
    schema: 1,
    instanceId: "stale-instance",
    pid,
    host: "127.0.0.1",
    port,
    token: "stale-token",
    startedAt: new Date().toISOString(),
    mode: "off",
    chrome: null,
  });
}

// A port nothing listens on, for the live-PID-but-unreachable case.
async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

test("R45/item 8: discoverBroker removes a dead-PID broker.json and returns null", async t => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeRecord(home);

  assert.equal(await discoverBroker(home), null);
  assert.equal(await readBrokerRecord(home), null);
  await assert.rejects(readFile(path.join(home, "broker.json"), "utf8"), { code: "ENOENT" });

  // The cleanup is idempotent: a second discover still returns null.
  assert.equal(await discoverBroker(home), null);
});

test("R45/item 8: discoverBroker keeps the record of a live broker", async t => {
  const home = await tempHome();
  let server;
  t.after(async () => { await server?.close(); await rm(home, { recursive: true, force: true }); });
  server = await startBroker({
    home,
    mode: "tray",
    runner: { run: async () => ({ status: "completed", text: "unused" }), cancel() {} },
  });

  const record = await discoverBroker(home);
  assert.ok(record, "live broker is discovered");
  assert.equal(record.instanceId, server.instanceId);
  const stored = await readBrokerRecord(home);
  assert.equal(stored?.instanceId, server.instanceId);
});

test("R45/item 8: discoverBroker keeps a record whose PID is alive but whose broker is unreachable", async t => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  // Our own pid is alive, but nothing listens on the recorded port.
  await writeRecord(home, { pid: process.pid, port: await freePort() });

  assert.equal(await discoverBroker(home), null);
  const stored = await readBrokerRecord(home);
  assert.equal(stored?.instanceId, "stale-instance");
  assert.equal(stored?.pid, process.pid);
});

test("R45/item 8: broker status with a dead-PID record reports not running and removes the stale file", async t => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeRecord(home);
  const stdout = createMockStream();
  const stderr = createMockStream();

  // No discoverBroker dep injected: the real discoverBroker runs.
  const res = await runBrokerCommand(["status"], { home, stdout, stderr });

  assert.equal(res.code, 0);
  assert.equal(stdout.output, "broker: not running\n");
  assert.equal(await readBrokerRecord(home), null);
});
