import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startBroker } from "../src/broker/server.js";
import { createTurn, getStatus, request } from "../src/broker/client.js";
import * as stops from "../src/broker/provider-stop-store.js";

const gate = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const firstReport = { provider: "chatgpt", source: "read", restriction: { reason: "provider_rate_limited", category: "rate_limit", signal: "reason" } };

for (const kind of ["result", "throw", "inherited", "completed"]) {
  test(`D17 runner ${kind} during acknowledgement ${["result", "throw"].includes(kind) ? "retains a new stop" : "does not create a new event"}`, { timeout: 15000 }, async t => {
    const home = await mkdtemp(path.join(os.tmpdir(), "wfa-runner-ack-"));
    const entered = gate(), release = gate(), returned = gate(), clearing = gate(), clear = gate();
    let broker, ack, oldStop, aborted = false, runs = 0, writes = [], priorAtReplacement = null;
    t.after(async () => {
      release.resolve(); clear.resolve(); await Promise.allSettled([ack]);
      await broker?.close(); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    broker = await startBroker({ home, mode: "tray", runner: { async run(_turn, signal) {
      runs++;
      signal.addEventListener("abort", () => { aborted = true; }, { once: true });
      entered.resolve(); await release.promise;
      returned.resolve();
      if (kind === "throw") throw Object.assign(new Error("synthetic restriction"), { code: "human_verification_required" });
      if (kind === "result") return { status: "needs_human", reason: "provider_rate_limited", evidence: { message: "synthetic late limit" } };
      if (kind === "inherited") return { status: "needs_human", reason: "provider_restriction_halt", evidence: { providerStop: oldStop } };
      return { status: "completed", text: "synthetic completion" };
    } }, deps: { providerStopStore: { ...stops,
      async clearProviderStop(dir, options) { clearing.resolve(); await clear.promise; return stops.clearProviderStop(dir, options); },
      async writeProviderStop(dir, stop) {
        if (writes.length) priorAtReplacement = await stops.readProviderStop(dir);
        writes.push(stop); return stops.writeProviderStop(dir, stop);
      },
    } } });
    const record = { host: "127.0.0.1", port: broker.port, token: broker.token };
    const victim = await createTurn(record, { provider: "claude", prompt: "synthetic running" });
    await entered.promise;
    const first = await request(record, "POST", "/provider-stop/report", firstReport);
    assert.equal(first.status, 200);
    oldStop = first.json.providerStop;
    assert.equal(aborted, true);
    ack = request(record, "POST", "/provider-stop/acknowledge", { expectedStop: oldStop });
    await clearing.promise;
    release.resolve(); await returned.promise;
    // The runner's return/throw continuation reaches the stop arbitration
    // before the next event-loop turn; clear is still explicitly held.
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await stops.readProviderStop(home)).triggerTurnId, oldStop.triggerTurnId);
    assert.equal((await createTurn(record, { provider: "chatgpt", prompt: "blocked during acknowledgement" })).status, 423);
    clear.resolve();
    const response = await ack;
    const current = (await getStatus(record)).json.providerStop;
    const persisted = await stops.readProviderStop(home);
    if (["result", "throw"].includes(kind)) {
      assert.equal(response.status, 409);
      assert.equal(response.json.code, "PROVIDER_STOP_EVENT_CHANGED");
      assert.equal(current.provider, "claude");
      assert.equal(current.triggerTurnId, victim.json.id);
      assert.equal(current.reason, kind === "throw" ? "human_verification_required" : "provider_rate_limited");
      assert.equal(persisted.triggerTurnId, current.triggerTurnId);
      assert.equal(writes.length, 2);
      assert.equal(priorAtReplacement?.triggerTurnId, oldStop.triggerTurnId);
      if (kind === "result") assert.equal(current.message, "synthetic late limit");
      assert.equal((await createTurn(record, { provider: "chatgpt", prompt: "still blocked" })).status, 423);
    } else {
      assert.equal(response.status, 200);
      assert.equal(response.json.cleared, true);
      assert.equal(current, null);
      assert.equal(persisted, null);
      assert.equal(writes.length, 1);
    }
    assert.equal(runs, 1);
  });
}
