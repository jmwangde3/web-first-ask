import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RECOVERED_RUNNING_STALE_MS, startBroker } from "../src/broker/server.js";
import { discoverBroker, getTurn } from "../src/broker/client.js";
import { getTurnRecordsDir, pruneTurns, readTurn, recordTurn } from "../src/broker/turn-store.js";

const tempHome = () => mkdtemp(path.join(os.tmpdir(), "wfa-r34-w8-test-"));
const HOUR_MS = 60 * 60 * 1000;

// recordTurn always stamps updatedAt=now, so backdate by rewriting the
// stored record — the same on-disk shape a crashed broker leaves behind.
async function backdateTurn(home, turnId, ageMs) {
  const file = path.join(getTurnRecordsDir(home), `${turnId}.json`);
  const record = JSON.parse(await readFile(file, "utf8"));
  record.updatedAt = new Date(Date.now() - ageMs).toISOString();
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

async function seedTurn(home, { id, provider = "chatgpt", state, ageMs = 0 }) {
  await recordTurn(home, { id, provider, prompt: `seed prompt ${id}`, state });
  if (ageMs) await backdateTurn(home, id, ageMs);
}

const stubRunner = {
  run: async () => ({ status: "completed", text: "unused" }),
  cancel() {},
};

async function startTestBroker(t, home) {
  const server = await startBroker({ home, mode: "tray", runner: stubRunner });
  t.after(async () => { await server.close(); await rm(home, { recursive: true, force: true }); });
  return server;
}

test("R34/W8: stale recovered running turn becomes stalled in memory and on disk; fresh running turn stays running", async t => {
  assert.equal(RECOVERED_RUNNING_STALE_MS, HOUR_MS);
  const home = await tempHome();
  const staleId = "00000000-0000-4000-8000-000000000301";
  const freshId = "00000000-0000-4000-8000-000000000302";
  await seedTurn(home, { id: staleId, state: "running", ageMs: 2 * HOUR_MS });
  await seedTurn(home, { id: freshId, state: "running", ageMs: 10 * 60 * 1000 });

  await startTestBroker(t, home);
  const brokerRecord = await discoverBroker(home);

  const stale = await getTurn(brokerRecord, staleId);
  assert.equal(stale.json.state, "stalled");
  assert.equal(stale.json.reason, "recovered_running_stale");
  assert.ok(stale.json.finishedAt, "stalled turn carries finishedAt");
  assert.equal((await readTurn(home, staleId)).state, "stalled");

  const fresh = await getTurn(brokerRecord, freshId);
  assert.equal(fresh.json.state, "running");
  assert.equal((await readTurn(home, freshId)).state, "running");
});

test("R34/W8: stale turns in other states are untouched by the recovery sweep", async t => {
  const home = await tempHome();
  const ids = {
    completed: "00000000-0000-4000-8000-000000000311",
    failed: "00000000-0000-4000-8000-000000000312",
    needs_human: "00000000-0000-4000-8000-000000000313",
    stalled: "00000000-0000-4000-8000-000000000314",
    queued: "00000000-0000-4000-8000-000000000315",
    takeover: "00000000-0000-4000-8000-000000000316",
  };
  for (const [state, id] of Object.entries(ids)) {
    await seedTurn(home, { id, state, ageMs: 2 * HOUR_MS });
  }

  await startTestBroker(t, home);
  const brokerRecord = await discoverBroker(home);
  for (const [state, id] of Object.entries(ids)) {
    assert.equal((await getTurn(brokerRecord, id)).json.state, state, `${id} stays ${state} in memory`);
    assert.equal((await readTurn(home, id)).state, state, `${id} stays ${state} on disk`);
  }
});

// pruneTurns itself is untouched by R34/W8; pin its 7-day / 500-record
// behaviour so a later sweep change cannot silently alter deletion.
async function writeRecordFile(home, turnId, updatedAt) {
  const dir = getTurnRecordsDir(home);
  await mkdir(dir, { recursive: true });
  const record = {
    schema: 1, kind: "wfa-turn", turnId, requestId: null, provider: "chatgpt",
    conversationId: null, mode: "background", state: "completed",
    conversationUrl: null, targetId: null, reason: null, evidence: null,
    geminiMode: null, downloadDir: null, sendCommittedAt: null,
    createdAt: new Date(Date.now() - 2 * HOUR_MS).toISOString(),
    startedAt: null, finishedAt: null, cooldownWaitMs: null, cooldownWaitAt: null,
    promptPreview: "", downloads: null, updatedAt: new Date(updatedAt).toISOString(),
  };
  await writeFile(path.join(dir, `${turnId}.json`), `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

test("R34/W8: pruneTurns 7-day age rule and 500-record cap are unchanged", async t => {
  const ageHome = await tempHome();
  t.after(() => rm(ageHome, { recursive: true, force: true }));
  const oldId = "00000000-0000-4000-8000-000000000321";
  const freshId = "00000000-0000-4000-8000-000000000322";
  await writeRecordFile(ageHome, oldId, Date.now() - 8 * 24 * HOUR_MS);
  await writeRecordFile(ageHome, freshId, Date.now());
  assert.equal(await pruneTurns(ageHome), 1);
  assert.deepEqual((await readdir(getTurnRecordsDir(ageHome))).sort(), [`${freshId}.json`]);

  const countHome = await tempHome();
  t.after(() => rm(countHome, { recursive: true, force: true }));
  const now = Date.now();
  const ids = [];
  for (let i = 0; i < 501; i += 1) {
    const id = `00000000-0000-4000-8000-${String(1000000000000 + i).slice(1)}`;
    ids.push(id);
    // Staggered updatedAt so the oldest record is deterministic.
    await writeRecordFile(countHome, id, now - i * 1000);
  }
  assert.equal(await pruneTurns(countHome), 1);
  const remaining = await readdir(getTurnRecordsDir(countHome));
  assert.equal(remaining.length, 500);
  assert.equal(remaining.includes(`${ids[500]}.json`), false, "oldest record is pruned");
  assert.equal(remaining.includes(`${ids[0]}.json`), true, "newest record is kept");
});
