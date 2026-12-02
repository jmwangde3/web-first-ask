import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startBroker } from "../src/broker/server.js";
import { createTurn, getStatus, getTurn, acknowledgeProviderRestriction } from "../src/broker/client.js";
import * as journal from "../src/broker/journal.js";
import * as requests from "../src/broker/request-store.js";
import * as turns from "../src/broker/turn-store.js";
import * as results from "../src/broker/result-store.js";
import * as stops from "../src/broker/provider-stop-store.js";

function gate() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

async function eventually(fn) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail("Condition not reached");
}

for (const phase of ["journal", "request", "snapshot", "journal-after-ack"]) {
  test(`D17 stop during ${phase} admission cannot start a runner`, { timeout: 15000 }, async t => {
    const home = await mkdtemp(path.join(os.tmpdir(), "wfa-stop-admission-"));
    const entered = gate(), release = gate(), stopEntered = gate(), stopRelease = gate();
    const runs = [];
    let broker, admission;
    t.after(async () => {
      release.resolve(); stopRelease.resolve();
      await admission?.catch(() => {});
      await broker?.close();
      await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    const hold = async () => { entered.resolve(); await release.promise; };
    const victim = "held admission";
    broker = await startBroker({ home, mode: "tray", runner: {
      async run(turn) {
        runs.push(turn.prompt);
        if (turn.prompt === "risk") return { status: "needs_human", reason: "provider_rate_limited" };
        return { status: "completed", text: "synthetic" };
      },
    }, deps: {
      journal: { ...journal, async findCommitted(dir, query) {
        if (phase.startsWith("journal") && query.promptSha256 === journal.hashPrompt(victim)) await hold();
        return journal.findCommitted(dir, query);
      } },
      requestStore: { ...requests, async recordRequest(dir, record) {
        if (phase === "request" && record.requestId === "victim") await hold();
        return requests.recordRequest(dir, record);
      } },
      turnStore: { ...turns, async recordTurn(dir, turn) {
        if (phase === "snapshot" && turn.prompt === victim && turn.state === "queued") await hold();
        return turns.recordTurn(dir, turn);
      } },
      providerStopStore: { ...stops, async writeProviderStop(dir, stop) {
        stopEntered.resolve(); await stopRelease.promise;
        return stops.writeProviderStop(dir, stop);
      } },
    } });
    const record = { host: "127.0.0.1", port: broker.port, token: broker.token };
    admission = createTurn(record, { provider: "chatgpt", prompt: victim, requestId: "victim" });
    admission.catch(() => {});
    await entered.promise;
    const risk = await createTurn(record, { provider: "claude", prompt: "risk" });
    assert.equal(risk.status, 202);
    await stopEntered.promise;
    const pending = (await getStatus(record)).json;
    assert.equal(pending.providerStop, null);
    assert.equal(pending.providerStopPending.reason, "provider_rate_limited");
    if (phase === "snapshot") {
      // Ensure the stop's terminal snapshot landed BEFORE the original
      // queued write resumes, so the fixture proves stale-write repair.
      const id = (await requests.readRequest(home, "victim")).turnId;
      await eventually(async () => (await turns.readTurn(home, id))?.state === "failed");
    }
    if (phase === "journal-after-ack") {
      stopRelease.resolve();
      assert.equal((await acknowledgeProviderRestriction(record)).json.cleared, true);
    }
    release.resolve();
    const reply = await admission;
    assert.deepEqual(runs, ["risk"], "interrupted admission ran after the stop");
    if (phase.startsWith("journal")) {
      assert.equal(reply.status, 423);
      assert.equal(reply.json.code, "PROVIDER_RESTRICTION_HALT");
      assert.equal(await requests.readRequest(home, "victim"), null);
    } else {
      assert.equal(reply.status, 202);
      assert.equal(reply.json.state, "failed");
      const id = reply.json.id;
      const persisted = await turns.readTurn(home, id);
      assert.equal(persisted.state, "failed");
      assert.equal(persisted.reason, "provider_restriction_halt");
      assert.equal(persisted.evidence.submitted, false);
      assert.equal((await results.readResult(home, id)).state, "failed");
      assert.equal((await requests.readRequest(home, "victim")).turnId, id);
      assert.equal((await getTurn(record, id)).json.state, "failed");
    }
    const scheduler = (await getStatus(record)).json.scheduler;
    assert.equal(scheduler.queued.length, 0);
    assert.equal(scheduler.runningByProvider.chatgpt ?? 0, 0);
    stopRelease.resolve();
    if (phase !== "journal-after-ack") assert.equal((await acknowledgeProviderRestriction(record)).json.cleared, true);
    // Explicit acknowledgement permits only genuinely new work.
    const next = await createTurn(record, { provider: "chatgpt", prompt: "new after ack" });
    assert.equal(next.status, 202);
    await eventually(() => runs.length === 2);
    assert.deepEqual(runs, ["risk", "new after ack"]);
  });
}
