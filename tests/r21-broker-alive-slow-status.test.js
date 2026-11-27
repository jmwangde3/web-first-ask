import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { isInstanceAlive } from "../src/broker/lifecycle.js";

// R21 item 3 — regression for the round-20 full-suite flake:
// tests/broker-turn-fields-f1-f4.test.js:102 failed once with
// INVALID_ARGUMENT thrown from client.js:382 (request() record check).
// The payload is valid — turns.createTurn validation is a pure function
// of it — so the throw means discoverBroker returned null for a live,
// just-started broker: isInstanceAlive gave up after two short /status
// attempts (300 ms + 600 ms). Under full-suite parallel load a loopback
// /status round trip was observed at 900-1210 ms and twice exceeded the
// whole 900 ms budget (2 nulls in 1800 discoverBroker calls under
// saturation; see /tmp/r21-stress-discover.mjs). The probe budget is now
// 1000 ms + 2000 ms; these tests fail on the old budget and pass on it.

function slowStatusServer(delays) {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    if (req.url !== "/status" || req.headers["x-wfa-token"] !== "tok") {
      res.writeHead(401);
      res.end();
      return;
    }
    const delay = delays[Math.min(hits, delays.length) - 1];
    setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ instanceId: "slow-inst", pid: process.pid }));
      }
    }, delay);
  });
  return { server, hits: () => hits };
}

async function start(t, delays) {
  const { server, hits } = slowStatusServer(delays);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();
  const record = {
    schema: 1,
    instanceId: "slow-inst",
    pid: process.pid,
    host: "127.0.0.1",
    port,
    token: "tok",
  };
  return { record, hits };
}

test("isInstanceAlive survives a /status slower than the old 300 ms first attempt", async t => {
  // First response at 500 ms: old budget times out attempt 1 (300 ms)
  // and the 1200 ms second response also outruns old attempt 2
  // (600 ms) -> false; new budget answers on attempt 1 (1000 ms).
  const { record } = await start(t, [500, 1200]);
  assert.equal(await isInstanceAlive(record), true);
});

test("isInstanceAlive survives two slow /status responses", async t => {
  // Both responses at 1200 ms: old budget (300 ms + 600 ms) times out
  // twice -> false; new budget times out attempt 1 (1000 ms) but
  // attempt 2 (2000 ms) answers -> true.
  const { record } = await start(t, [1200, 1200]);
  assert.equal(await isInstanceAlive(record), true);
});
