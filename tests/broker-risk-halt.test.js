import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { startBroker } from "../src/broker/server.js";
import { writeRiskHalt, readRiskHalt, clearRiskHalt } from "../src/browser/risk-halt.js";
import { writeGeminiQuarantine, readGeminiQuarantine, clearGeminiQuarantine } from "../src/broker/gemini-quarantine-store.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";

test("P57-R1: /risk-halt/clear during pending Trip returns 409 without clearing memory or opening /turns admission", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p57-r1-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  let runnerCalls = 0;
  let writeStartedResolve, releaseWriteResolve;
  const writeStarted = new Promise((r) => { writeStartedResolve = r; });
  const releaseWrite = new Promise((r) => { releaseWriteResolve = r; });

  const broker = await startBroker({
    home,
    mode: "tray",
    runner: {
      async run() {
        runnerCalls += 1;
        return { status: "completed", text: "ok" };
      },
    },
    deps: {
      writeRiskHalt: async (dir, info) => {
        writeStartedResolve();
        await releaseWrite;
        return writeRiskHalt(dir, info);
      },
    },
  });
  t.after(() => broker.close().catch(() => {}));

  const tripPromise = fetch(`${broker.url}/risk-halt/trip`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "chatgpt", reason: "account_restricted" }),
  });
  await writeStarted;

  const clearPromise = fetch(`${broker.url}/risk-halt/clear`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, connection: "close" },
  });
  const turnWhilePending = await fetch(`${broker.url}/turns`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "chatgpt", prompt: "must not slip through" }),
  });
  assert.equal(turnWhilePending.status, 423);

  releaseWriteResolve();
  const [tripRes, clearRes] = await Promise.all([tripPromise, clearPromise]);
  assert.equal(tripRes.status, 200);
  assert.equal(clearRes.status, 409);
  assert.equal(runnerCalls, 0);
  assert.equal((await readRiskHalt(home))?.active, true);
});

test("P57-R4: concurrent forceNewEvent Trips serialize disk writes so memory and disk agree on latest eventId/reason", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p57-r4-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  let firstStartedResolve, releaseFirstResolve;
  const firstStarted = new Promise((r) => { firstStartedResolve = r; });
  const releaseFirst = new Promise((r) => { releaseFirstResolve = r; });
  let writes = 0;

  const broker = await startBroker({
    home,
    mode: "tray",
    runner: { async run() { return { status: "completed", text: "ok" }; } },
    deps: {
      writeRiskHalt: async (dir, info) => {
        writes += 1;
        if (writes === 1) {
          firstStartedResolve();
          await releaseFirst;
        }
        return writeRiskHalt(dir, info);
      },
    },
  });
  t.after(() => broker.close().catch(() => {}));

  const tripA = fetch(`${broker.url}/risk-halt/trip`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "chatgpt", reason: "first_event" }),
  });
  await firstStarted;

  const tripB = fetch(`${broker.url}/risk-halt/trip`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "claude", reason: "second_event", forceNewEvent: true }),
  });
  await new Promise((r) => setTimeout(r, 15));
  releaseFirstResolve();

  const [resA, resB] = await Promise.all([tripA, tripB]);
  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  const statusRes = await fetch(`${broker.url}/status`, {
    headers: { "x-wfa-token": broker.token, connection: "close" },
  });
  const status = await statusRes.json();
  const disk = await readRiskHalt(home);
  assert.equal(status.riskHalt.reason, "second_event");
  assert.equal(disk?.reason, "second_event");
  assert.equal(disk?.eventId, status.riskHalt.eventId);
});

test("P57-R5: Gemini quarantine Clear serialized against concurrent new Gemini Trip returns 409 and preserves new quarantine on disk", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p57-r5-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  let qClearStartedResolve, releaseQClearResolve;
  const qClearStarted = new Promise((r) => { qClearStartedResolve = r; });
  const releaseQClear = new Promise((r) => { releaseQClearResolve = r; });

  const broker = await startBroker({
    home,
    mode: "tray",
    runner: { async run() { return { status: "completed", text: "ok" }; } },
    deps: {
      writeGeminiQuarantine: async (dir, info) => writeGeminiQuarantine(dir, info),
      clearGeminiQuarantine: async (dir) => {
        qClearStartedResolve();
        await releaseQClear;
        return clearGeminiQuarantine(dir);
      },
    },
  });
  t.after(() => broker.close().catch(() => {}));

  const trip1 = await fetch(`${broker.url}/risk-halt/trip`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "gemini", reason: "account_restricted" }),
  });
  assert.equal(trip1.status, 200);

  const clearQPromise = fetch(`${broker.url}/gemini-quarantine/clear`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, connection: "close" },
  });
  await qClearStarted;

  const trip2Promise = fetch(`${broker.url}/risk-halt/trip`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "gemini", reason: "service_usage_limit", forceNewEvent: true }),
  });
  await new Promise((r) => setTimeout(r, 15));
  releaseQClearResolve();

  const [clearQRes, trip2Res] = await Promise.all([clearQPromise, trip2Promise]);
  assert.equal(clearQRes.status, 409);
  assert.equal(trip2Res.status, 200);

  const qDisk = await readGeminiQuarantine(home);
  assert.ok(qDisk && qDisk.provider === 'gemini');
  assert.equal(qDisk?.reason, "service_usage_limit");
});

test("P57-R6+R7: Gemini quarantine persist failure blocks global Clear so restart keeps Gemini blocked", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p57-r6-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const broker1 = await startBroker({
    home,
    mode: "tray",
    runner: { async run() { return { status: "completed", text: "ok" }; } },
    deps: {
      writeGeminiQuarantine: async () => {
        throw Object.assign(new Error("EACCES: quarantine write denied"), { code: "EACCES" });
      },
    },
  });
  const tripRes = await fetch(`${broker1.url}/risk-halt/trip`, {
    method: "POST",
    headers: { "x-wfa-token": broker1.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "gemini", reason: "account_restricted" }),
  });
  assert.equal(tripRes.status, 200);
  const tripBody = await tripRes.json();
  assert.equal(tripBody.geminiQuarantinePersisted, false);

  const clearRes = await fetch(`${broker1.url}/risk-halt/clear`, {
    method: "POST",
    headers: { "x-wfa-token": broker1.token, connection: "close" },
  });
  assert.equal(clearRes.status, 409);
  await broker1.close();

  // Restart broker: global halt file must still be on disk and block Gemini
  let runnerCalls = 0;
  const broker2 = await startBroker({
    home,
    mode: "tray",
    runner: {
      async run() {
        runnerCalls += 1;
        return { status: "completed", text: "ok" };
      },
    },
  });
  t.after(() => broker2.close().catch(() => {}));

  const turnRes = await fetch(`${broker2.url}/turns`, {
    method: "POST",
    headers: { "x-wfa-token": broker2.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "gemini", prompt: "must still be blocked after restart" }),
  });
  assert.equal(turnRes.status, 423);
  assert.equal(runnerCalls, 0);
});

test("P57-R8+R9: CLI reset does NOT fall back to local delete when live broker record exists and fetch fails or returns 500", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p57-r8-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeRiskHalt(home, { provider: "chatgpt", reason: "account_restricted" });
  await writeGeminiQuarantine(home, { triggerTurnId: "t1", reason: "account_restricted" });

  // ECONNREFUSED on risk-halt reset -> exit 1, file untouched
  let out = "";
  const rConn = await runCdpCommand(["reset-risk-halt", "--json"], {
    home,
    stdout: { write: (s) => { out += s; } },
    stderr: { write: () => {} },
    discoverBroker: async () => ({ host: "127.0.0.1", port: 19999, token: "tok" }),
    fetch: async () => { throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }); },
  });
  assert.equal(rConn.code, 1);
  assert.equal(JSON.parse(out).cleared, false);
  assert.equal((await readRiskHalt(home))?.active, true);

  // HTTP 500 on risk-halt reset -> exit 1, file untouched
  out = "";
  const r500 = await runCdpCommand(["reset-risk-halt", "--json"], {
    home,
    stdout: { write: (s) => { out += s; } },
    stderr: { write: () => {} },
    discoverBroker: async () => ({ host: "127.0.0.1", port: 19999, token: "tok" }),
    fetch: async () => ({ ok: false, status: 500, json: async () => ({ code: "RISK_HALT_CLEAR_FAILED", error: "disk error" }) }),
  });
  assert.equal(r500.code, 1);
  assert.equal(JSON.parse(out).cleared, false);
  assert.equal((await readRiskHalt(home))?.active, true);

  // HTTP 500 on gemini-quarantine reset -> exit 1, quarantine file untouched
  out = "";
  const rGq500 = await runCdpCommand(["reset-gemini-quarantine", "--json"], {
    home,
    stdout: { write: (s) => { out += s; } },
    stderr: { write: () => {} },
    discoverBroker: async () => ({ host: "127.0.0.1", port: 19999, token: "tok" }),
    fetch: async () => ({ ok: false, status: 500, json: async () => ({ code: "GEMINI_QUARANTINE_CLEAR_FAILED" }) }),
  });
  assert.equal(rGq500.code, 1);
  assert.equal(JSON.parse(out).cleared, false);
  assert.ok(await readGeminiQuarantine(home));
});

test("P58-R2: expectedEventId mismatch returns 409 on both /risk-halt/clear and /gemini-quarantine/clear without touching disk", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p58-r2-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const broker = await startBroker({
    home,
    mode: "tray",
    runner: { async run() { return { status: "completed", text: "ok" }; } },
  });
  t.after(() => broker.close().catch(() => {}));

  const trip1 = await fetch(`${broker.url}/risk-halt/trip`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "gemini", reason: "account_restricted" }),
  });
  assert.equal(trip1.status, 200);
  const oldHalt = await readRiskHalt(home);
  const oldQuarantine = await readGeminiQuarantine(home);
  assert.ok(oldHalt?.eventId);
  assert.ok(oldQuarantine?.eventId);

  const trip2 = await fetch(`${broker.url}/risk-halt/trip`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ provider: "gemini", reason: "service_usage_limit", forceNewEvent: true }),
  });
  assert.equal(trip2.status, 200);

  // Stale reset carrying old eventId must be rejected with 409 and preserve newer disk files
  const staleHaltClear = await fetch(`${broker.url}/risk-halt/clear`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ expectedEventId: oldHalt.eventId }),
  });
  assert.equal(staleHaltClear.status, 409);
  assert.equal((await readRiskHalt(home))?.reason, "service_usage_limit");

  const staleQClear = await fetch(`${broker.url}/gemini-quarantine/clear`, {
    method: "POST",
    headers: { "x-wfa-token": broker.token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ expectedEventId: oldQuarantine.eventId }),
  });
  assert.equal(staleQClear.status, 409);
  assert.equal((await readGeminiQuarantine(home))?.reason, "service_usage_limit");
});

test("P58-R5: CLI reset refuses offline delete when broker PID is alive but HTTP status is unreachable", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p58-r5-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeRiskHalt(home, { provider: "chatgpt", reason: "account_restricted" });

  let out = "";
  const res = await runCdpCommand(["reset-risk-halt", "--json"], {
    home,
    stdout: { write: (s) => { out += s; } },
    stderr: { write: () => {} },
    discoverBroker: async () => null,
    readBrokerRecord: async () => ({ pid: process.pid, host: "127.0.0.1", port: 19999, token: "tok" }),
  });
  assert.equal(res.code, 1);
  const parsed = JSON.parse(out);
  assert.equal(parsed.cleared, false);
  assert.equal(parsed.code, "BROKER_ALIVE_UNREACHABLE");
  assert.equal((await readRiskHalt(home))?.active, true);
});
