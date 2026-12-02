import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startBroker } from "../src/broker/server.js";
import { acquireInstanceLock, readBrokerRecord } from "../src/broker/lifecycle.js";
import * as quarantineStore from "../src/broker/gemini-quarantine-store.js";

const gate = () => {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
};
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function ownerHeld(home, record) {
  const contender = await acquireInstanceLock(home);
  if (contender) await contender.release();
  return !contender && (await readBrokerRecord(home))?.instanceId === record.instanceId;
}

test("D17 shutdown retains ownership for quarantine and browser-show mutations", { timeout: 25000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-stop-mutation-owner-"));
  const quarantineEntered = gate();
  const showEntered = gate();
  const releaseQuarantine = gate();
  const releaseShow = gate();
  let broker;
  let activation;
  let showing;
  let closing;
  t.after(async () => {
    releaseQuarantine.resolve();
    releaseShow.resolve();
    await Promise.allSettled([activation, showing]);
    await closing?.catch(() => {});
    await broker?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  broker = await startBroker({
    home,
    mode: "tray",
    runner: {
      async run() { assert.fail("no provider turn should run"); },
      async show() {
        showEntered.resolve();
        await releaseShow.promise;
        return { status: "shown" };
      },
    },
    deps: {
      geminiQuarantineStore: {
        ...quarantineStore,
        async writeGeminiQuarantine(dir, value) {
          quarantineEntered.resolve();
          await releaseQuarantine.promise;
          return quarantineStore.writeGeminiQuarantine(dir, value);
        },
      },
    },
  });

  const record = await readBrokerRecord(home);
  const base = `http://127.0.0.1:${record.port}`;
  const headers = { "x-wfa-token": record.token, "content-type": "application/json" };
  activation = fetch(`${base}/gemini-quarantine/activate`, {
    method: "POST", headers, body: "{}",
  }).then(async response => ({ status: response.status, json: await response.json() }));
  showing = fetch(`${base}/browser/show`, {
    method: "POST", headers, body: "{}",
  }).then(async response => ({ status: response.status, json: await response.json() }));
  await Promise.all([quarantineEntered.promise, showEntered.promise]);

  let closed = false;
  closing = broker.close().then(() => { closed = true; });
  // Let the ordinary five-second HTTP shutdown budget expire. The two
  // handlers remain pending, so only the final ownership wait can retain lock.
  await delay(5500);
  const held = await ownerHeld(home, record);
  const closedEarly = closed;

  releaseQuarantine.resolve();
  releaseShow.resolve();
  const [activationReply, showReply] = await Promise.all([activation, showing]);
  await closing;

  assert.equal(held, true, "instance lock was released while a non-stop mutation was still pending");
  assert.equal(closedEarly, false, "broker close completed before admitted mutations settled");
  assert.equal(activationReply.status, 201);
  assert.equal(showReply.status, 200);
  assert.equal(showReply.json.status, "shown");
  assert.equal((await quarantineStore.readGeminiQuarantine(home))?.provider, "gemini");
  assert.equal(await readBrokerRecord(home), null);
  const successor = await acquireInstanceLock(home);
  assert.ok(successor, "ownership should transfer after all mutation handlers settle");
  await successor.release();
});
