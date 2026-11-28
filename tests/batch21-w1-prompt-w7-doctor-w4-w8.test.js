import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { foldEditorLines, isPromptTextMatch, typePrompt } from "../src/browser/driver.js";
import { discoverBroker } from "../src/broker/client.js";
import { getBrokerPaths } from "../src/broker/lifecycle.js";
import { recordTurn, readTurn, reconcileStaleActiveTurns } from "../src/broker/turn-store.js";

test("W1: foldEditorLines ignores trailing spaces and whitespace-only blank lines while preserving leading indentation", () => {
  const expected = "# Title  \n   \n- item 1 \n\t \n- item 2";
  const observed = "# Title\n\n\n- item 1\n\n\n- item 2";
  assert.equal(isPromptTextMatch(expected, observed), true);
  assert.equal(foldEditorLines(expected), "# Title\n- item 1\n- item 2");
  // Leading indentation in code blocks is still preserved
  assert.equal(isPromptTextMatch("{\n    const x\n}", "{\n const x\n}"), false);
  // ProseMirror linkification newline before https:// URL is accepted symmetrically
  const urlExpected = "anytls 全超时\n- doh https://1.1.1.1/dns-query：全可用，8";
  const urlObserved = "anytls 全超时\n- doh\nhttps://1.1.1.1/dns-query：全可用，8";
  assert.equal(isPromptTextMatch(urlExpected, urlObserved), true);
  // Truncated URL text still fails
  assert.equal(isPromptTextMatch(urlExpected, "anytls 全超时\n- doh\nhttps://1.1.1.1"), false);
});

test("W1: typePrompt performs one read-only settle recheck and clears editor + reports diff details on real mismatch", async () => {
  const adapter = { id: "chatgpt", editorSelector: "#prompt-textarea" };

  // Case 1: first readback partial, second readback (after settle) complete -> succeeds with 1 insertText
  let evalCount = 0;
  let insertCount = 0;
  const cdpSettle = {
    async send(method, params) {
      if (method === "Input.insertText") { insertCount += 1; return {}; }
      if (method === "Runtime.evaluate") {
        evalCount += 1;
        if (evalCount === 1) return { result: { value: { kind: "editable", replacedChars: 0 } } };
        if (evalCount === 2) return { result: { value: "line1" } }; // first readback mid-flush
        return { result: { value: "line1\n\nline2" } }; // settle re-read matches
      }
      return {};
    },
  };
  const ok = await typePrompt(cdpSettle, "s1", adapter, "line1\nline2");
  assert.equal(ok.typedChars, 11);
  assert.equal(insertCount, 1);

  // Case 2: real truncation -> clears editor and throws PROMPT_NOT_TYPED with diff details
  let evals = [];
  const cdpMismatch = {
    async send(method, params) {
      if (method === "Input.insertText") return {};
      if (method === "Runtime.evaluate") {
        evals.push(params.expression);
        if (evals.length === 1) return { result: { value: { kind: "editable", replacedChars: 0 } } };
        if (evals.length <= 3) return { result: { value: "hello" } }; // truncated
        return { result: { value: true } }; // clearExpr
      }
      return {};
    },
  };
  await assert.rejects(
    () => typePrompt(cdpMismatch, "s2", adapter, "hello world"),
    (err) => {
      assert.equal(err.code, "PROMPT_NOT_TYPED");
      assert.equal(err.details?.firstDiffOffset, 5);
      assert.equal(err.details?.foldedObservedLength, 5);
      assert.equal(err.details?.foldedExpectedLength, 11);
      return true;
    },
  );
  assert.equal(evals.length, 4);
  assert.match(evals[3], /execCommand\("delete"/);
});

test("W4: discoverBroker auto-clears stale broker.json when PID is dead", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-stale-broker-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const paths = getBrokerPaths(home);
  await writeFile(paths.brokerJson, JSON.stringify({
    schema: 1,
    kind: "wfa-broker",
    instanceId: "dead-inst-1",
    pid: 999999,
    host: "127.0.0.1", port: 59999,
    token: "tok",
    mode: "tray",
    startedAt: new Date().toISOString(),
  }), "utf8");

  const found = await discoverBroker(home);
  assert.equal(found, null);
  await assert.rejects(() => readFile(paths.brokerJson, "utf8"), { code: "ENOENT" });
});

test("W8: reconcileStaleActiveTurns marks dead-broker running->stalled and queued->failed without touching completed", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-reconcile-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await recordTurn(home, { id: "t-run", provider: "chatgpt", state: "running", conversationUrl: "https://chatgpt.com/c/1" });
  await recordTurn(home, { id: "t-q", provider: "gemini", state: "queued" });
  await recordTurn(home, { id: "t-done", provider: "chatgpt", state: "completed" });

  await recordTurn(home, { id: "t-orphan", provider: "chatgpt", state: "running" });
  const count = await reconcileStaleActiveTurns(home, { excludeTurnIds: new Set(["t-orphan"]) });
  assert.equal(count, 2);
  assert.equal((await readTurn(home, "t-orphan")).state, "running");

  const r1 = await readTurn(home, "t-run");
  const r2 = await readTurn(home, "t-q");
  const r3 = await readTurn(home, "t-done");
  assert.equal(r1.state, "stalled");
  assert.equal(r1.reason, "broker_terminated");
  assert.equal(r1.conversationUrl, "https://chatgpt.com/c/1");
  assert.equal(r2.state, "failed");
  assert.equal(r2.reason, "broker_terminated");
  assert.equal(r3.state, "completed");
});

test("W7: src/cli.js doctor() does not require ask-bridge binary", async () => {
  const cliSrc = await readFile(path.resolve("src/cli.js"), "utf8");
  const docStart = cliSrc.indexOf("async function doctor(");
  const docEnd = cliSrc.indexOf("export async function main(");
  const docBody = cliSrc.slice(docStart, docEnd);
  assert.equal(docBody.includes("checkAskBridge("), false);
  assert.match(docBody, /native CDP/);
});
