import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { getStatus, request, acknowledgeProviderRestriction } from "../src/broker/client.js";
import { isInstanceAlive } from "../src/broker/lifecycle.js";

async function fixture(t, handler, ports = [0]) {
  for (const port of ports) {
    const server = http.createServer(handler);
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
      });
    } catch (error) {
      if (["EADDRINUSE", "EACCES"].includes(error.code) && ports.length > 1) continue;
      throw error;
    }
    t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
    return { host: "127.0.0.1", port: server.address().port, token: "fixture", pid: process.pid, instanceId: "fixture-id" };
  }
  throw new Error("No designated blocked Fetch port available for isolated loopback fixture");
}

function json(res, status, data) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
}

test("broker transport accepts OS-legal ports forbidden by Fetch, including status and bound acknowledgement", async t => {
  const calls = [];
  const pending = { provider: "chatgpt", triggerTurnId: "fixture-turn", detectedAt: "2026-12-02T00:00:00Z" };
  const record = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push([req.method, req.url, req.headers["x-wfa-token"], chunks.length ? JSON.parse(Buffer.concat(chunks)) : null]);
    if (req.method === "GET") json(res, 200, { instanceId: "fixture-id", pid: process.pid, providerStopAcknowledgementBinding: true, providerStop: pending });
    else json(res, 200, { cleared: true });
  }, [6666, 6667, 6668, 6669, 10080]);
  t.diagnostic(`Bound Fetch-forbidden loopback port: ${record.port}`);
  assert.equal(await isInstanceAlive(record), true);
  assert.equal((await getStatus(record)).json.instanceId, record.instanceId);
  assert.deepEqual(await acknowledgeProviderRestriction(record), { status: 200, json: { cleared: true } });
  assert.deepEqual(calls, [
    ["GET", "/status", "fixture", null], ["GET", "/status", "fixture", null],
    ["GET", "/status", "fixture", null], ["POST", "/provider-stop/acknowledge", "fixture", { expectedStop: pending }],
  ]);
});

test("broker transport never follows a redirect or forwards the token", async t => {
  let targetHits = 0;
  const target = await fixture(t, (_req, res) => { targetHits++; json(res, 200, { instanceId: "fixture-id", pid: process.pid }); });
  const record = await fixture(t, (_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${target.port}/target` }); res.end();
  });
  assert.deepEqual(await getStatus(record), { status: 302, json: null });
  assert.equal(await isInstanceAlive(record), false);
  assert.equal(targetHits, 0);
});

test("broker transport preserves non-2xx and malformed JSON response contracts", async t => {
  const record = await fixture(t, (req, res) => {
    if (req.url === "/status") json(res, 423, { code: "PROVIDER_RESTRICTION_HALT" });
    else { res.writeHead(500); res.end("not json"); }
  });
  assert.deepEqual(await getStatus(record), { status: 423, json: { code: "PROVIDER_RESTRICTION_HALT" } });
  assert.deepEqual(await request(record, "GET", "/other"), { status: 500, json: null });
  assert.equal(await isInstanceAlive(record), false);
  await assert.rejects(getStatus({ ...record, host: "localhost" }), { code: "INVALID_ARGUMENT" });
  assert.equal(await isInstanceAlive({ ...record, host: "localhost" }), false);
  await assert.rejects(request(record, "GET", "//other-host/status"), { code: "INVALID_ARGUMENT" });
});

test("broker transport deadline includes an incomplete response body", { timeout: 10000 }, async t => {
  const record = await fixture(t, (_req, res) => { res.writeHead(200); res.write('{"partial":'); });
  await assert.rejects(getStatus(record), { code: "BROKER_TIMEOUT" });
});
