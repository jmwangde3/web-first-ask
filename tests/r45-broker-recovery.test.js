import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startBroker } from "../src/broker/server.js";
import { discoverBroker, getStatus, getTurn, createTurn as remoteCreateTurn } from "../src/broker/client.js";
import { getTurnRecordsDir, readTurn, recordTurn } from "../src/broker/turn-store.js";
import { hashPrompt, recordCommit } from "../src/broker/journal.js";
import { recordRequest } from "../src/broker/request-store.js";

const tempHome = () => mkdtemp(path.join(os.tmpdir(), "wfa-r45-item9-test-"));
const HOUR_MS = 60 * 60 * 1000;

// recordTurn always stamps updatedAt=now, so backdate by rewriting the
// stored record — the same on-disk shape a crashed broker leaves behind.
async function backdateTurn(home, turnId, ageMs) {
  const file = path.join(getTurnRecordsDir(home), `${turnId}.json`);
  const record = JSON.parse(await readFile(file, "utf8"));
  record.updatedAt = new Date(Date.now() - ageMs).toISOString();
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

async function seedTurn(home, { id, provider = "chatgpt", state, ageMs = 0, ...extra }) {
  await recordTurn(home, { id, provider, prompt: `seed prompt ${id}`, state, ...extra });
  if (ageMs) await backdateTurn(home, id, ageMs);
}

async function seedCommit(home, turnId) {
  await recordCommit(home, {
    turnId,
    provider: "chatgpt",
    promptSha256: hashPrompt(`seed prompt ${turnId}`),
  });
}

const stubRunner = {
  run: async () => ({ status: "completed", text: "unused" }),
  cancel() {},
};

async function startTestBroker(t, home, runner = stubRunner) {
  const server = await startBroker({ home, mode: "tray", runner });
  t.after(async () => { await server.close(); await rm(home, { recursive: true, force: true }); });
  return server;
}

// R45/item 9: a restored queued turn can never run — the turn store keeps
// only promptPreview, not the prompt (restoreTurnFromStore sets prompt:
// ""), so there is nothing to submit — and it never re-enters the
// scheduler, so drain() will never pick it up. It must become terminal
// instead of being reported live forever and blocking idle shutdown.
test("R45/item 9: restored queued turn without submission evidence becomes failed in memory and on disk", async t => {
  const home = await tempHome();
  const freshId = "00000000-0000-4000-8000-000000000401";
  const staleId = "00000000-0000-4000-8000-000000000402";
  await seedTurn(home, { id: freshId, state: "queued" });
  await seedTurn(home, { id: staleId, state: "queued", ageMs: 2 * HOUR_MS });

  await startTestBroker(t, home);
  const brokerRecord = await discoverBroker(home);

  for (const id of [freshId, staleId]) {
    const turn = await getTurn(brokerRecord, id);
    assert.equal(turn.json.state, "failed", `${id} is failed in memory`);
    assert.equal(turn.json.reason, "recovered_queued_no_executor");
    assert.ok(turn.json.finishedAt, "failed turn carries finishedAt");
    const stored = await readTurn(home, id);
    assert.equal(stored.state, "failed", `${id} is failed on disk`);
    assert.equal(stored.reason, "recovered_queued_no_executor");
  }
});

// The one queued shape that is NOT dead: the broker crashed after send
// intent but before the running state was persisted, so the turn-store
// record still says queued while the journal holds the commit. The prompt
// may be live on the provider page, so the turn is an orphan — report it
// running, never failed (a failed replay could make a retry with a new
// requestId duplicate the send).
test("R45/item 9: restored queued turn with a journal commit becomes running (orphan), not failed", async t => {
  const home = await tempHome();
  const id = "00000000-0000-4000-8000-000000000403";
  await seedTurn(home, { id, state: "queued" });
  await seedCommit(home, id);

  await startTestBroker(t, home);
  const brokerRecord = await discoverBroker(home);

  const turn = await getTurn(brokerRecord, id);
  assert.equal(turn.json.state, "running");
  assert.ok(turn.json.startedAt, "orphan carries startedAt");
  const stored = await readTurn(home, id);
  assert.equal(stored.state, "running", "orphan is running on disk too");
});

// sendCommittedAt in the snapshot is the second submission signal: the
// submit landed even though the journal commit is gone.
test("R45/item 9: restored running turn with sendCommittedAt but no journal commit stays running", async t => {
  const home = await tempHome();
  const id = "00000000-0000-4000-8000-000000000404";
  await seedTurn(home, {
    id,
    state: "running",
    ageMs: 10 * 60 * 1000,
    sendCommittedAt: new Date().toISOString(),
  });

  await startTestBroker(t, home);
  const brokerRecord = await discoverBroker(home);

  const turn = await getTurn(brokerRecord, id);
  assert.equal(turn.json.state, "running");
  assert.equal((await readTurn(home, id)).state, "running");
});

// The idempotency half: replaying a restored queued turn that became
// failed must answer 200 with the failed turn (the requestId + fingerprint
// contract) and must never run the runner.
test("R45/item 9: replay of a restored queued turn that became failed returns 200 with the failed turn and never runs the runner", async t => {
  const home = await tempHome();
  const turnId = "00000000-0000-4000-8000-000000000405";
  const prompt = "replay prompt";
  const requestId = "req-r45-queued-replay-1";
  const promptSha256 = hashPrompt(prompt);

  await recordTurn(home, { id: turnId, requestId, provider: "chatgpt", prompt, state: "queued" });
  // Same fingerprint shape as the broker.test.js orphan-replay pin:
  // [provider, promptSha256, conversationId, mode, settleMs,
  //  stallTimeoutMs, hardTimeoutMs, minIntervalMs, geminiMode, downloadDir].
  const { createHash } = await import("node:crypto");
  const requestHash = createHash("sha256")
    .update(JSON.stringify(["chatgpt", promptSha256, null, "background", null, null, null, null, null, null]))
    .digest("hex");
  await recordRequest(home, {
    requestId,
    requestHash,
    turnId,
    createdAt: new Date().toISOString(),
  });

  let runs = 0;
  await startTestBroker(t, home, {
    run: async () => {
      runs++;
      return { status: "completed", text: "must not re-run" };
    },
    cancel() {},
  });
  const record = await discoverBroker(home);

  const replay = await remoteCreateTurn(record, { provider: "chatgpt", prompt, requestId });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.id, turnId);
  assert.equal(replay.json.requestId, requestId);
  assert.equal(replay.json.state, "failed");
  assert.equal(replay.json.reason, "recovered_queued_no_executor");
  assert.equal(runs, 0);
});

// After the R45 restore handling, the only non-terminal turn left in
// /status is the genuine orphan — the dead queued/running turns no longer
// count as work, so they no longer block idle shutdown.
test("R45/item 9: only the genuine orphan stays non-terminal in /status after restore", async t => {
  const home = await tempHome();
  const queuedId = "00000000-0000-4000-8000-000000000406";
  const runningId = "00000000-0000-4000-8000-000000000407";
  const orphanId = "00000000-0000-4000-8000-000000000408";
  await seedTurn(home, { id: queuedId, state: "queued" });
  await seedTurn(home, { id: runningId, state: "running", ageMs: 10 * 60 * 1000 });
  await seedTurn(home, { id: orphanId, state: "running", ageMs: 10 * 60 * 1000 });
  await seedCommit(home, orphanId);

  await startTestBroker(t, home);
  const brokerRecord = await discoverBroker(home);
  const status = await getStatus(brokerRecord);
  assert.equal(status.status, 200);
  const nonTerminal = status.json.turns
    .filter((turn) => !["completed", "failed", "stalled"].includes(turn.state))
    .map((turn) => turn.id);
  assert.deepEqual(nonTerminal, [orphanId]);
});
