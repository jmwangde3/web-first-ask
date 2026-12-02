import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readConversation } from "../src/engines/cdp-read.js";

const url = "https://chatgpt.com/c/d2-binding-fixture";
const page = { userTurns: 1, answerTurns: 1, answerText: "fixture answer", answerActionsVisible: true, stopVisible: false, readOk: true, url };
const turn = (fields = {}) => ({ id: "task", provider: "chatgpt", state: "running", ...fields });

async function fixture(t, { initial, later, targets, recordAt = () => null, readPage = () => page }) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-d2-binding-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  let time = 0;
  let lookups = 0;
  const calls = { attaches: [], opens: [], reads: [], closes: [], disconnected: false };
  const cdp = {
    async send(method, params) {
      assert.equal(method, "Target.closeTarget");
      calls.closes.push(params.targetId);
      return { success: true };
    },
    close() { calls.disconnected = true; },
  };
  const result = await readConversation({ home, taskId: "task", wait: 3000, deps: {
    now: () => time,
    sleep: async (ms) => { assert.ok(ms > 0 && ms <= 500); time += ms; },
    readResult: async () => recordAt(time),
    readTurn: async () => null,
    readCommit: async () => null,
    discoverBroker: async () => ({ host: "127.0.0.1", port: 1, token: "fixture" }),
    getTurn: async () => ({ status: 200, json: lookups++ === 0 ? initial : later }),
    recoverBrowser: async () => ({ chrome: { port: 9222 } }),
    connectCdp: async () => cdp,
    driver: {
      listPageTargets: async () => [...targets.map((targetId) => ({ targetId, url })), ...calls.opens.map((targetId) => ({ targetId, url }))],
      attachTab: async (_cdp, id) => { calls.attaches.push(id); return { targetId: id, sessionId: id }; },
      openTab: async () => { const id = `opened-${calls.opens.length + 1}`; calls.opens.push(id); return { targetId: id, sessionId: id }; },
      readTurnState: async (_cdp, id) => { calls.reads.push(id); return readPage(id, time); },
    },
  } });
  assert.equal(calls.disconnected, true);
  return { result, calls, time };
}

test("D2 late missing broker target never falls back to a same-URL tab", async (t) => {
  const { result, calls } = await fixture(t, {
    initial: turn(), later: turn({ targetId: "missing", conversationUrl: url }), targets: ["other"],
  });
  assert.equal(result.status, "tab_missing");
  assert.equal(result.reason, "SESSION_TAB_MISSING");
  assert.equal(result.targetId, "missing");
  assert.deepEqual(calls.attaches, []);
  assert.deepEqual(calls.opens, []);
  assert.deepEqual(calls.reads, []);
  assert.deepEqual(calls.closes, []);
});

test("D2 late binding to a different target invalidates an already attached URL fallback", async (t) => {
  const { result, calls } = await fixture(t, {
    initial: turn({ conversationUrl: url }), later: turn({ conversationUrl: url, targetId: "bound" }), targets: ["other", "bound"],
  });
  assert.equal(result.status, "unconfirmed");
  assert.equal(result.reason, "task_target_changed");
  assert.equal(result.targetId, "bound");
  assert.equal(result.text, "");
  assert.equal(result.partial, false);
  assert.deepEqual(calls.attaches, ["other"]);
  assert.deepEqual(calls.reads, ["other"]);
  assert.deepEqual(calls.opens, []);
  assert.deepEqual(calls.closes, []);
});

test("D2 binding to the same attached target resets the completion candidate", async (t) => {
  const { result, calls, time } = await fixture(t, {
    initial: turn({ conversationUrl: url }), later: turn({ conversationUrl: url, targetId: "bound" }), targets: ["bound"],
  });
  assert.equal(result.status, "completed");
  assert.equal(result.targetId, "bound");
  assert.equal(result.text, page.answerText);
  assert.deepEqual(calls.attaches, ["bound"]);
  assert.deepEqual(calls.reads, ["bound", "bound", "bound"]);
  assert.deepEqual(calls.opens, []);
  assert.deepEqual(calls.closes, []);
  assert.equal(time, 1000);
});

test("D2 changed existing broker binding cannot confirm an answer from the former target", async (t) => {
  const { result, calls } = await fixture(t, {
    initial: turn({ conversationUrl: url, targetId: "former" }), later: turn({ conversationUrl: url, targetId: "bound" }), targets: ["former", "bound"],
  });
  assert.equal(result.status, "unconfirmed");
  assert.equal(result.reason, "task_target_changed");
  assert.equal(result.targetId, "bound");
  assert.equal(result.text, "");
  assert.deepEqual(calls.reads, ["former"]);
  assert.deepEqual(calls.opens, []);
  assert.deepEqual(calls.closes, []);
});

test("D2 late local result binding also rejects a missing target", async (t) => {
  const { result, calls } = await fixture(t, {
    initial: turn(), later: turn(), targets: ["other"],
    recordAt: (time) => time ? { ...turn({ targetId: "missing", conversationUrl: url }), turnId: "task" } : null,
  });
  assert.equal(result.status, "tab_missing");
  assert.equal(result.targetId, "missing");
  assert.deepEqual(calls.attaches, []);
  assert.deepEqual(calls.opens, []);
  assert.deepEqual(calls.reads, []);
});

test("D2 a late live target with no earlier attached session is read normally", async (t) => {
  const { result, calls } = await fixture(t, {
    initial: turn(), later: turn({ targetId: "bound", conversationUrl: url }), targets: ["other", "bound"],
  });
  assert.equal(result.status, "completed");
  assert.equal(result.targetId, "bound");
  assert.deepEqual(calls.attaches, ["bound"]);
  assert.deepEqual(calls.reads, ["bound", "bound"]);
  assert.deepEqual(calls.opens, []);
});

test("D2 a durable completed result never closes its newly identified task tab", async (t) => {
  const { result, calls } = await fixture(t, {
    initial: turn({ conversationUrl: url }), later: turn({ conversationUrl: url }), targets: [],
    recordAt: (time) => time ? { ...turn({ targetId: "opened-1", conversationUrl: url, state: "completed", text: "durable answer" }), turnId: "task" } : null,
  });
  assert.equal(result.source, "result-store");
  assert.equal(result.text, "durable answer");
  assert.deepEqual(calls.opens, ["opened-1"]);
  assert.deepEqual(calls.closes, []);
});
