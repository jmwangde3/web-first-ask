import test from "node:test";
import assert from "node:assert/strict";
import { retryTransientFs } from "../src/util.js";

test("retryTransientFs retries only transient Windows sharing codes and returns the successful value", async () => {
  let attempts = 0;
  const delays = [];
  const result = await retryTransientFs(async () => {
    attempts += 1;
    if (attempts < 3) {
      const error = new Error("temporary sharing violation");
      error.code = attempts === 1 ? "EPERM" : "EBUSY";
      throw error;
    }
    return "written";
  }, { sleep: async (ms) => delays.push(ms) });
  assert.equal(result, "written");
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [10, 20]);
});

test("retryTransientFs fails closed on persistent transient errors after a fixed attempt budget", async () => {
  let attempts = 0;
  const delays = [];
  await assert.rejects(retryTransientFs(async () => {
    attempts += 1;
    const error = new Error("still locked");
    error.code = "EPERM";
    throw error;
  }, { sleep: async (ms) => delays.push(ms) }), (error) => error?.code === "EPERM");
  assert.equal(attempts, 8);
  assert.equal(delays.length, 7);
  assert.ok(delays.reduce((sum, value) => sum + value, 0) < 1000);
});

test("retryTransientFs does not retry missing files or unrelated errors", async () => {
  let attempts = 0;
  const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
  await assert.rejects(retryTransientFs(async () => { attempts += 1; throw missing; }, { sleep: async () => {} }), (error) => error === missing);
  assert.equal(attempts, 1);
});
