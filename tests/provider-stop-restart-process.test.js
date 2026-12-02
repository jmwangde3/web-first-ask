import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const run = promisify(execFile);
const source = (file) => JSON.stringify(new URL(`../src/${file}`, import.meta.url).href);
// Every stage is a fresh OS process using the real stores and loopback
// broker. The runner is synthetic: no Chrome, CDP, or provider connection.
const childScript = `
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { startBroker } from ${source("broker/server.js")};
import { createTurn, getTurn, acknowledgeProviderRestriction, request } from ${source("broker/client.js")};
import { writeProviderStop, readProviderStop, getProviderStopPath } from ${source("broker/provider-stop-store.js")};
import { writeGeminiQuarantine, readGeminiQuarantine } from ${source("broker/gemini-quarantine-store.js")};
import { recordTurn } from ${source("broker/turn-store.js")};
import { recordResult } from ${source("broker/result-store.js")};
const [home, phase, variant] = process.argv.slice(1);
const stop = { provider: 'chatgpt', triggerTurnId: 'fixture-stop', reason: 'provider_rate_limited', category: 'rate_limit', signal: 'fixture', detectedAt: new Date().toISOString() };
if (phase === 'seed') {
  if (variant === 'normal') await writeProviderStop(home, stop);
  if (variant === 'corrupt') await writeFile(getProviderStopPath(home), '{invalid');
  await writeGeminiQuarantine(home, { triggerTurnId: 'fixture-quarantine', globalStopPending: variant === 'quarantine-only' });
  // Model on-disk snapshots left by an interrupted process, not a live turn.
  await recordTurn(home, { id: '00000000-0000-4000-8000-000000000001', provider: 'chatgpt', state: 'running', targetId: 'fixture-target', sendCommittedAt: new Date().toISOString() });
  await recordTurn(home, { id: '00000000-0000-4000-8000-000000000002', provider: 'claude', state: 'queued' });
  await recordResult(home, { id: '00000000-0000-4000-8000-000000000003', provider: 'chatgpt', state: 'completed', text: 'fixture-local-result' });
} else {
  let recoverCalls = 0;
  const runs = [];
  const server = await startBroker({ home, mode: 'tray', runner: {
    async recover() { recoverCalls++; },
    async run(turn) { runs.push(turn.prompt); return { status: 'completed', text: 'synthetic result' }; },
  }});
  try {
    const record = { host: '127.0.0.1', port: server.port, token: server.token };
    const status = async () => (await request(record, 'GET', '/status')).json;
    const initial = await status();
    assert.equal(initial.pid, process.pid);
    assert.equal(initial.scheduler.runningTotal, 0);
    assert.equal(initial.scheduler.queued.length, 0);
    assert.deepEqual(runs, []);
    assert.ok(initial.geminiQuarantine);
    const running = (await getTurn(record, '00000000-0000-4000-8000-000000000001')).json;
    const queued = (await getTurn(record, '00000000-0000-4000-8000-000000000002')).json;
    assert.equal(running.state, 'needs_human');
    assert.equal(running.reason, 'provider_restriction_halt');
    assert.equal(running.targetId, 'fixture-target');
    assert.ok(running.sendCommittedAt);
    assert.equal(queued.state, 'failed');
    assert.equal(queued.reason, 'provider_restriction_halt');
    assert.equal((await getTurn(record, '00000000-0000-4000-8000-000000000003')).json.text, 'fixture-local-result');
    if (phase === 'stopped') {
      assert.ok(initial.providerStop);
      assert.equal(recoverCalls, 0, 'restored global stop must prevent automatic browser recovery');
      const expectedReason = variant === 'corrupt' ? 'provider_stop_state_unreadable' : variant === 'quarantine-only' ? 'account_restricted' : stop.reason;
      assert.equal(initial.providerStop.reason, expectedReason);
      for (const provider of ['chatgpt', 'claude', 'gemini']) {
        const rejected = await createTurn(record, { provider, prompt: 'must not run' });
        assert.equal(rejected.status, 423);
        assert.equal(rejected.json.code, 'PROVIDER_RESTRICTION_HALT');
      }
      assert.deepEqual(runs, []);
      assert.equal(recoverCalls, 0);
      if (variant === 'quarantine-only') assert.ok(await readProviderStop(home));
      const ack = await acknowledgeProviderRestriction(record);
      assert.equal(ack.status, 200);
      assert.equal(ack.json.cleared, true);
      assert.equal(await readProviderStop(home), null);
      assert.equal((await readGeminiQuarantine(home)).globalStopPending, false);
      assert.equal(recoverCalls, 0, 'acknowledgement alone must not recover browser');
      assert.deepEqual(runs, []);
    } else {
      assert.equal(initial.providerStop, null);
      assert.equal(recoverCalls, 1, 'normal startup remains unchanged after explicit acknowledgement');
      assert.equal(initial.geminiQuarantine.globalStopPending, false);
      const rejected = await createTurn(record, { provider: 'gemini', prompt: 'synthetic denied request' });
      assert.equal(rejected.status, 423);
      assert.equal(rejected.json.code, 'GEMINI_QUARANTINED');
      const accepted = await createTurn(record, { provider: 'chatgpt', prompt: 'new synthetic work' });
      assert.equal(accepted.status, 202);
      const deadline = Date.now() + 10000;
      while ((await getTurn(record, accepted.json.id)).json.state !== 'completed') {
        assert.ok(Date.now() < deadline, 'synthetic runner did not complete');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.deepEqual(runs, ['new synthetic work']);
    }
  } finally { await server.close(); }
}
console.log(JSON.stringify({ phase, variant, pid: process.pid }));
`;

for (const variant of ["normal", "quarantine-only", "corrupt"]) {
  test(`D17/D18 independent process restart: ${variant}`, async (t) => {
    const home = await mkdtemp(path.join(os.tmpdir(), "wfa-stop-restart-"));
    t.after(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const stages = [];
    for (const phase of ["seed", "stopped", "acknowledged"]) {
      const { stdout } = await run(process.execPath, ["--input-type=module", "-e", childScript, home, phase, variant], {
        env: { ...process.env, WFA_HOME: home }, timeout: 60000, windowsHide: true,
      });
      const evidence = JSON.parse(stdout.trim());
      assert.equal(evidence.phase, phase);
      assert.equal(evidence.variant, variant);
      stages.push(evidence);
    }
    t.diagnostic(JSON.stringify(stages));
  });
}
