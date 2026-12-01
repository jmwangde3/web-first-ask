import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import { cdpVersion, connectCdp, findDevToolsPort } from "../src/browser/cdp.js";
import {
  classifyRunError,
  foldEditorLines,
  isPromptTextMatch,
  isChallengedState,
  openTab,
  readTurnState,
  submitTurn,
  typePrompt,
  waitForCompletion,
  waitForEditor,
} from "../src/browser/driver.js";

class MockWebSocket extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
    this.readyState = 1; // OPEN
    this.sentMessages = [];
  }

  send(data) {
    this.sentMessages.push(data);
  }

  close() {
    this.readyState = 3; // CLOSED
    this.emit("close");
  }

  simulateMessage(msgObj) {
    this.emit("message", { data: JSON.stringify(msgObj) });
  }

  simulateError(err) {
    this.emit("error", err);
  }
}

test("connectCdp: rejects with CDP_TIMEOUT on mismatched response id and CDP_CLOSED on socket drop", async () => {
  let createdWs = null;
  const mockFactory = class extends MockWebSocket {
    constructor(url) {
      super(url);
      createdWs = this;
    }
  };

  const client = await connectCdp("ws://127.0.0.1:9222/devtools/browser/test", {
    wsClass: mockFactory,
    sendTimeoutMs: 100,
  });

  // 1. Mismatched response ID should NOT resolve the command, and it should timeout
  const cmdPromise = client.send("Page.enable", {}, undefined, { timeoutMs: 60 });
  // Send mismatched id 999
  createdWs.simulateMessage({ id: 999, result: {} });

  await assert.rejects(
    cmdPromise,
    (err) => err.code === "CDP_TIMEOUT",
    "Should reject with CDP_TIMEOUT when mismatched id is received"
  );

  // 2. Pending commands reject with CDP_CLOSED when connection drops
  const pendingPromise1 = client.send("Runtime.enable");
  const pendingPromise2 = client.send("Target.getTargets");

  createdWs.close();

  await assert.rejects(
    pendingPromise1,
    (err) => err.code === "CDP_CLOSED",
    "Pending promise 1 should reject with CDP_CLOSED on socket close"
  );
  await assert.rejects(
    pendingPromise2,
    (err) => err.code === "CDP_CLOSED",
    "Pending promise 2 should reject with CDP_CLOSED on socket close"
  );

  // 3. New commands after close should immediately reject with CDP_CLOSED
  await assert.rejects(
    client.send("Page.navigate", { url: "about:blank" }),
    (err) => err.code === "CDP_CLOSED",
    "Subsequent send should reject with CDP_CLOSED"
  );
});

test("waitForEditor: throws EDITOR_NOT_FOUND with document.title on timeout", async () => {
  let virtualTime = 0;
  const mockCdp = {
    send: async (method, params, sessionId) => {
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: {
              found: false,
              title: "ChatGPT - Service Unavailable",
            },
          },
        };
      }
      return {};
    },
  };

  await assert.rejects(
    waitForEditor(mockCdp, "session-1", chatgptAdapter, {
      timeoutMs: 1000,
      pollIntervalMs: 200,
      now: () => virtualTime,
      sleep: async (ms) => {
        virtualTime += ms;
      },
    }),
    (err) => {
      assert.equal(err.code, "EDITOR_NOT_FOUND");
      assert.match(err.message, /ChatGPT - Service Unavailable/);
      assert.equal(err.title, "ChatGPT - Service Unavailable");
      return true;
    }
  );
});

test("waitForEditor: returns true when editor is found before timeout", async () => {
  let virtualTime = 0;
  let calls = 0;
  const mockCdp = {
    send: async (method, params, sessionId) => {
      if (method === "Runtime.evaluate") {
        calls++;
        return {
          result: {
            value: {
              found: calls >= 2,
              title: "ChatGPT",
            },
          },
        };
      }
      return {};
    },
  };

  const result = await waitForEditor(mockCdp, "session-1", chatgptAdapter, {
    timeoutMs: 1000,
    pollIntervalMs: 100,
    now: () => virtualTime,
    sleep: async (ms) => {
      virtualTime += ms;
    },
  });

  assert.equal(result, true);
  assert.equal(calls, 2);
});

test("typePrompt: throws PROMPT_NOT_TYPED on empty string and types successfully otherwise", async () => {
  const sentCommands = [];
  let typedText = "";
  const mockCdp = {
    send: async (method, params, sessionId) => {
      sentCommands.push({ method, params, sessionId });
      if (method === "Input.insertText") {
        typedText = params.text;
      }
      if (method === "Runtime.evaluate") {
        if (params.expression.includes("selectNodeContents") || params.expression.includes("kind:")) {
          return { result: { value: { kind: "editable", replacedChars: 0 } } };
        }
        return { result: { value: typedText } };
      }
      return {};
    },
  };

  // 1. Empty string
  await assert.rejects(
    typePrompt(mockCdp, "session-1", chatgptAdapter, ""),
    (err) => err.code === "PROMPT_NOT_TYPED"
  );

  // 2. Normal string
  const res = await typePrompt(mockCdp, "session-1", chatgptAdapter, "Hello world");
  assert.equal(res.typedChars, 11);
  assert.equal(res.replacedChars, 0);

  const evalCmd = sentCommands.find((c) => c.method === "Runtime.evaluate");
  const insertCmd = sentCommands.find((c) => c.method === "Input.insertText");
  assert.ok(evalCmd, "Should evaluate focus script");
  assert.equal(insertCmd.params.text, "Hello world");
});

test("typePrompt: throws EDITOR_NOT_FOUND if editor cannot be focused", async () => {
  const mockCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        return { result: { value: false } };
      }
      return {};
    },
  };

  await assert.rejects(
    typePrompt(mockCdp, "session-1", chatgptAdapter, "Hello"),
    (err) => err.code === "EDITOR_NOT_FOUND"
  );
});

test("openTab and submitTurn: standard CDP protocol execution", async () => {
  const calls = [];
  const observerOrder = [];
  const mockCdp = {
    send: async (method, params, sessionId) => {
      calls.push({ method, params, sessionId });
      if (method === "Page.navigate") observerOrder.push("navigate");
      if (method === "Target.createTarget") {
        return { targetId: "target-123" };
      }
      if (method === "Target.attachToTarget") {
        return { sessionId: "session-456" };
      }
      return {};
    },
  };

  // Inject a non-Tokyo host timezone so the Asia/Tokyo override path is
  // exercised regardless of the machine running the suite: without it
  // the host timezone comes from Intl (the OS timezone), and on a host
  // already set to Asia/Tokyo attachTab skips the override by design
  // (F13, requirements §三.4), which made the assertion below fail.
  const tab = await openTab(mockCdp, "https://chatgpt.com/", {
    hostTimezone: "America/New_York",
    onAttached: async (attached) => {
      observerOrder.push(`attached:${attached.sessionId}`);
    },
  });
  assert.equal(tab.hostTimezone, "America/New_York");
  assert.equal(tab.timezoneOverridden, true);
  assert.equal(tab.targetId, "target-123");
  assert.equal(tab.sessionId, "session-456");

  const createTargetCall = calls.find((call) => call.method === "Target.createTarget");
  assert.deepEqual(createTargetCall.params, { url: "about:blank", background: true });
  assert.equal(createTargetCall.sessionId, undefined);
  assert.equal(calls.some((call) => call.method === "Target.activateTarget"), false);

  for (const method of ["Page.enable", "Page.navigate"]) {
    const call = calls.find((entry) => entry.method === method);
    assert.ok(call, `${method} must be sent for the new target`);
    assert.equal(call.sessionId, tab.sessionId, `${method} must be scoped to the target session`);
  }

  assert.equal(calls.some((call) => call.method === "Runtime.enable"), false, "Runtime.enable must not be sent");
  const timezoneOverrideCall = calls.find((call) => call.method === "Emulation.setTimezoneOverride");
  const navigateCall = calls.find((call) => call.method === "Page.navigate");
  assert.deepEqual(observerOrder, ["attached:session-456", "navigate"], "the observer must attach before the first navigation");
  assert.ok(timezoneOverrideCall, "timezone override must be sent for the new target");
  assert.deepEqual(timezoneOverrideCall.params, { timezoneId: "Asia/Tokyo" });
  assert.equal(timezoneOverrideCall.sessionId, tab.sessionId, "timezone override must be scoped to the target session");
  assert.ok(
    calls.indexOf(timezoneOverrideCall) < calls.indexOf(navigateCall),
    "timezone override must be sent before Page.navigate"
  );

  const legacyAdapter = { id: "legacy" };
  const submitRes = await submitTurn(mockCdp, tab.sessionId, legacyAdapter);
  assert.ok(typeof submitRes.submittedAt === "number");
  assert.equal(submitRes.method, "enter");

  const keyDown = calls.find((c) => c.method === "Input.dispatchKeyEvent" && c.params.type === "keyDown");
  const keyUp = calls.find((c) => c.method === "Input.dispatchKeyEvent" && c.params.type === "keyUp");
  assert.ok(keyDown && keyUp);
  assert.equal(keyDown.params.windowsVirtualKeyCode, 13);
});

test("waitForCompletion: stalled with send_unconfirmed after 30s without Sent ACK and halts polling", async () => {
  let virtualTime = 0;
  let evaluateCalls = 0;
  let inputCalls = 0;

  const mockCdp = {
    send: async (method, params) => {
      if (method === "Runtime.evaluate") {
        evaluateCalls++;
        return {
          result: {
            value: JSON.stringify({
              userTurns: 0,
              answerTurns: 0,
              answerText: "",
              stopVisible: false,
              editorEmpty: false,
              title: "ChatGPT",
              hasChallenge: false,
            }),
          },
        };
      }
      if (method.startsWith("Input.")) {
        inputCalls++;
      }
      return {};
    },
  };

  const result = await waitForCompletion(mockCdp, "session-1", chatgptAdapter, {
    baselineUserTurns: 0,
    baselineAnswerTurns: 0,
    ackTimeoutMs: 30000,
    pollIntervalMs: 500,
    now: () => virtualTime,
    sleep: async (ms) => {
      virtualTime += ms;
    },
  });

  assert.equal(result.status, "stalled");
  assert.equal(result.reason, "send_unconfirmed");
  assert.ok(result.elapsedMs >= 30000);
  assert.equal(inputCalls, 0, "No Input.* calls should be made after completion/stall");
  assert.ok(evaluateCalls > 0);
  assert.equal(result.evidence.editorEmpty, false);
});

test("waitForCompletion: normal completion after settleMs and stop button disappearing", async () => {
  let virtualTime = 0;
  let pollCount = 0;

  const mockCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        pollCount++;
        if (pollCount === 1) {
          // Poll 1: ACK via editorEmpty = true
          return {
            result: {
              value: JSON.stringify({
                userTurns: 1,
                answerTurns: 0,
                answerText: "",
                stopVisible: false,
                editorEmpty: true,
                title: "ChatGPT",
              }),
            },
          };
        }
        if (pollCount === 2) {
          // Poll 2: Generating text, stop visible
          return {
            result: {
              value: JSON.stringify({
                userTurns: 1,
                answerTurns: 1,
                answerText: "function hello() { return 'world'; }",
                stopVisible: true,
                editorEmpty: true,
                title: "ChatGPT",
              }),
            },
          };
        }
        // Poll 3+: Stop button disappeared, text stable
        return {
          result: {
              value: JSON.stringify({
                userTurns: 1,
                answerTurns: 1,
                answerText: "function hello() { return 'world'; }",
                answerActionsVisible: true,
                stopVisible: false,
                editorEmpty: true,
                title: "ChatGPT",
              }),
          },
        };
      }
      return {};
    },
  };

  const result = await waitForCompletion(mockCdp, "session-1", chatgptAdapter, {
    baselineUserTurns: 0,
    baselineAnswerTurns: 0,
    settleMs: 4000,
    pollIntervalMs: 500,
    now: () => virtualTime,
    sleep: async (ms) => {
      virtualTime += ms;
    },
  });

  assert.equal(result.status, "completed");
  assert.equal(result.reason, "completed");
  assert.equal(result.text, "function hello() { return 'world'; }");
  assert.equal(result.evidence.answerChars, 36);
  assert.equal(result.evidence.stopVisible, false);
});

test("waitForCompletion: does NOT complete while stopVisible remains true even after settleMs", async () => {
  let virtualTime = 0;
  let pollCount = 0;

  const mockCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        pollCount++;
        return {
          result: {
            value: JSON.stringify({
              userTurns: 1,
              answerTurns: 1,
              answerText: "Generating tokens... " + pollCount,
              stopVisible: true,
              editorEmpty: true,
              title: "ChatGPT",
            }),
          },
        };
      }
      return {};
    },
  };

  const res = await waitForCompletion(mockCdp, "session-1", chatgptAdapter, {
    baselineUserTurns: 0,
    baselineAnswerTurns: 0,
    settleMs: 2000,
    stallTimeoutMs: 10000,
    hardTimeoutMs: 15000,
    pollIntervalMs: 500,
    now: () => virtualTime,
    sleep: async (ms) => {
      virtualTime += ms;
    },
  });

  // Must not declare completed as long as stopVisible is true; eventually hits hardTimeoutMs
  assert.notEqual(res.status, "completed");
  assert.equal(res.status, "needs_human");
  assert.equal(res.reason, "hard_timeout");
});

test("waitForCompletion: continuously outputting does NOT trigger stalled within stallTimeoutMs", async () => {
  let virtualTime = 0;
  let chars = 10;

  const mockCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        if (virtualTime < 10000) {
          chars += 5; // grows every poll while generating
        }
        return {
          result: {
            value: JSON.stringify({
              userTurns: 1,
              answerTurns: 1,
              answerText: "x".repeat(chars),
              answerActionsVisible: true,
              stopVisible: virtualTime < 10000,
              editorEmpty: true,
              title: "ChatGPT",
            }),
          },
        };
      }
      return {};
    },
  };

  const res = await waitForCompletion(mockCdp, "session-1", chatgptAdapter, {
    baselineUserTurns: 0,
    baselineAnswerTurns: 0,
    settleMs: 2000,
    stallTimeoutMs: 5000,
    pollIntervalMs: 500,
    now: () => virtualTime,
    sleep: async (ms) => {
      virtualTime += ms;
    },
  });

  assert.equal(res.status, "completed");
  assert.notEqual(res.status, "stalled");
});

test("waitForCompletion: ChatGPT 缺正面信号时按 B@180 返回 stalled/no_completion_signal", async () => {
  let virtualTime = 0;

  const mockCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        // 正文冻住、动作栏始终不出现（ChatGPT 实测：停止按钮为 0x0 且结束后不翻转，
        // 因此这里 stopVisible 无论真假都不参与判定）
        return {
          result: {
            value: JSON.stringify({
              userTurns: 1,
              answerTurns: 1,
              answerText: "Stuck token...",
              answerActionsVisible: false,
              stopVisible: true,
              editorEmpty: true,
              title: "ChatGPT",
            }),
          },
        };
      }
      return {};
    },
  };

  const res = await waitForCompletion(mockCdp, "session-1", chatgptAdapter, {
    baselineUserTurns: 0,
    baselineAnswerTurns: 0,
    settleMs: 2000,
    stallTimeoutMs: 6000,
    pollIntervalMs: 500,
    now: () => virtualTime,
    sleep: async (ms) => {
      virtualTime += ms;
    },
  });

  assert.equal(res.status, "stalled");
  assert.equal(res.reason, "no_completion_signal");
  assert.equal(res.evidence.completionSignalMissing, true);
  assert.ok(res.elapsedMs >= 6000);
});

test("waitForCompletion: ChatGPT 停止按钮常驻不影响完成，以正面信号为准", async () => {
  let virtualTime = 0;
  const mockCdp = {
    send: async () => ({
      result: {
        value: JSON.stringify({
          userTurns: 1,
          answerTurns: 1,
          answerText: "Answer is complete.",
          answerActionsVisible: true,
          stopVisible: true, // 实测：回答结束后停止方块仍常驻，不得否决完成
          editorEmpty: true,
          title: "ChatGPT",
        }),
      },
    }),
  };

  const res = await waitForCompletion(mockCdp, "session-1", chatgptAdapter, {
    baselineUserTurns: 0,
    baselineAnswerTurns: 0,
    settleMs: 1000,
    pollIntervalMs: 100,
    now: () => virtualTime,
    sleep: async (ms) => {
      virtualTime += ms;
    },
  });

  assert.equal(res.status, "completed");
  assert.equal(res.reason, "completed");
  assert.equal(res.text, "Answer is complete.");
});

test("waitForCompletion: ChatGPT 续聊时轮次未增不得用历史正文判完成", async () => {
  let virtualTime = 0;
  const mockCdp = {
    send: async () => ({
      result: {
        value: JSON.stringify({
          userTurns: 2,
          answerTurns: 1, // baseline 已是 1：新答案尚未出现
          answerText: "OLD-ANSWER",
          answerActionsVisible: true,
          stopVisible: false,
          editorEmpty: true,
          title: "ChatGPT",
        }),
      },
    }),
  };

  const res = await waitForCompletion(mockCdp, "session-1", chatgptAdapter, {
    baselineUserTurns: 1,
    baselineAnswerTurns: 1,
    settleMs: 500,
    hardTimeoutMs: 5000,
    pollIntervalMs: 100,
    now: () => virtualTime,
    sleep: async (ms) => {
      virtualTime += ms;
    },
  });

  assert.notEqual(res.status, "completed");
  assert.equal(res.status, "needs_human");
  assert.equal(res.reason, "hard_timeout");
  assert.equal(res.text, "");
});

test("waitForCompletion: triggers needs_human on challenges.cloudflare.com detection", async () => {
  let virtualTime = 0;

  const mockCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: JSON.stringify({
              userTurns: 0,
              answerTurns: 0,
              answerText: "",
              stopVisible: false,
              editorEmpty: null,
              title: "Just a moment... challenges.cloudflare.com",
              hasChallenge: true,
            }),
          },
        };
      }
      return {};
    },
  };

  const res = await waitForCompletion(mockCdp, "session-1", chatgptAdapter, {
    baselineUserTurns: 0,
    baselineAnswerTurns: 0,
    now: () => virtualTime,
    sleep: async (ms) => {
      virtualTime += ms;
    },
  });

  assert.equal(res.status, "needs_human");
  assert.equal(res.reason, "human_verification_required");
});

test("waitForCompletion: fail-closed with MESSAGE_SELECTOR_UNRESOLVED if answer turn completed but answerText is empty", async () => {
  let virtualTime = 0;

  const mockCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: JSON.stringify({
              userTurns: 1,
              answerTurns: 1,
              answerText: "", // Empty text even though answer turn exists
              answerActionsVisible: true,
              stopVisible: false,
              editorEmpty: true,
              title: "ChatGPT",
            }),
          },
        };
      }
      return {};
    },
  };

  const res = await waitForCompletion(mockCdp, "session-1", chatgptAdapter, {
    baselineUserTurns: 0,
    baselineAnswerTurns: 0,
    settleMs: 2000,
    now: () => virtualTime,
    sleep: async (ms) => {
      virtualTime += ms;
    },
  });

  assert.equal(res.status, "failed");
  assert.equal(res.reason, "MESSAGE_SELECTOR_UNRESOLVED");
});

test("waitForCompletion: delayed first token during unresolvedGraceMs completes successfully without false failure", async () => {
  let virtualTime = 0;

  const mockCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        // First token "ONE" only arrives at virtualTime >= 5000
        const hasToken = virtualTime >= 5000;
        return {
          result: {
            value: JSON.stringify({
              userTurns: 1,
              answerTurns: 1,
              answerText: hasToken ? "ONE" : "",
              answerActionsVisible: hasToken,
              stopVisible: false,
              editorEmpty: true,
              title: "ChatGPT",
            }),
          },
        };
      }
      return {};
    },
  };

  const res = await waitForCompletion(mockCdp, "session-1", chatgptAdapter, {
    baselineUserTurns: 0,
    baselineAnswerTurns: 0,
    settleMs: 4000,
    unresolvedGraceMs: 6000,
    pollIntervalMs: 500,
    now: () => virtualTime,
    sleep: async (ms) => {
      virtualTime += ms;
    },
  });

  // Without unresolvedGraceMs, it would have falsely failed at 4000ms.
  // With 6000ms grace, token arriving at 5000ms settles at 5000 + 4000 = 9000ms.
  assert.equal(res.status, "completed");
  assert.equal(res.reason, "completed");
  assert.equal(res.text, "ONE");
  assert.equal(virtualTime, 9000);
});

test("waitForCompletion: true selector failure past settleMs + unresolvedGraceMs fails with MESSAGE_SELECTOR_UNRESOLVED", async () => {
  let virtualTime = 0;
  let confirmEvalCount = 0;

  const mockCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        confirmEvalCount++;
        return {
          result: {
            value: JSON.stringify({
              userTurns: 1,
              answerTurns: 1,
              answerText: "",
              answerActionsVisible: true,
              stopVisible: false,
              editorEmpty: true,
              title: "ChatGPT",
            }),
          },
        };
      }
      return {};
    },
  };

  const res = await waitForCompletion(mockCdp, "session-1", chatgptAdapter, {
    baselineUserTurns: 0,
    baselineAnswerTurns: 0,
    settleMs: 2000,
    unresolvedGraceMs: 3000,
    pollIntervalMs: 500,
    now: () => virtualTime,
    sleep: async (ms) => {
      virtualTime += ms;
    },
  });

  assert.equal(res.status, "failed");
  assert.equal(res.reason, "MESSAGE_SELECTOR_UNRESOLVED");
  assert.ok(res.elapsedMs >= 5000);
  assert.ok(confirmEvalCount > 0);
});

test("waitForCompletion: stopVisible resets unresolvedGraceMs timer", async () => {
  let virtualTime = 0;

  const mockCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        // At 0-2000: empty, stopVisible false -> unresolvedCandidate at 2000ms
        // At 3500-4500: stopVisible becomes true -> resets unresolvedSince
        // At 5000+: answerText arrives "Delayed answer", stopVisible false
        const isGenerating = virtualTime >= 3500 && virtualTime < 4500;
        const hasText = virtualTime >= 5000;
        return {
          result: {
            value: JSON.stringify({
              userTurns: 1,
              answerTurns: 1,
              answerText: hasText ? "Delayed answer" : "",
              stopVisible: isGenerating,
              editorEmpty: true,
              title: "ChatGPT",
            }),
          },
        };
      }
      return {};
    },
  };

  // 本用例验证的是「停止按钮参与判定」的旧语义（未声明 requiresCompletionActions 的 provider）。
  // ChatGPT 已按三方裁决退出该路径，故用同一个 adapter 关掉该标志来保留这条契约。
  const legacyStopAdapter = { ...chatgptAdapter, requiresCompletionActions: false };
  const res = await waitForCompletion(mockCdp, "session-1", legacyStopAdapter, {
    baselineUserTurns: 0,
    baselineAnswerTurns: 0,
    settleMs: 2000,
    unresolvedGraceMs: 2500,
    pollIntervalMs: 500,
    now: () => virtualTime,
    sleep: async (ms) => {
      virtualTime += ms;
    },
  });

  assert.equal(res.status, "completed");
  assert.equal(res.reason, "completed");
  assert.equal(res.text, "Delayed answer");
});

test("classifyRunError: classifies errors into needs_human or failed", () => {
  const errCloudflare = new Error("Encountered challenges.cloudflare.com challenge");
  assert.deepEqual(classifyRunError(errCloudflare), {
    state: "needs_human",
    code: "HUMAN_VERIFICATION_REQUIRED",
    detail: errCloudflare.message,
  });

  const errEditor = new Error("Editor not found");
  errEditor.code = "EDITOR_NOT_FOUND";
  assert.deepEqual(classifyRunError(errEditor), {
    state: "failed",
    code: "EDITOR_NOT_FOUND",
    detail: "Editor not found",
  });
});

test("ChatGPT adapter: buildReadStateJs and buildAnswerTextJs in simulated DOM", () => {
  const mockDoc = {
    title: "ChatGPT conversation",
    querySelectorAll(selector) {
      if (selector === "h4") {
        const uH4 = {
          innerText: "你 说:",
          nextElementSibling: { innerText: "User question" },
        };
        const aH4 = {
          innerText: "ChatGPT 说:",
          nextElementSibling: { innerText: "export function solve() { return 42; }" },
        };
        return [uH4, aH4];
      }
      if (selector.includes("article")) {
        return [];
      }
      return [];
    },
    querySelector(selector) {
      if (selector.includes("ProseMirror")) {
        return { innerText: "" };
      }
      if (selector.includes("stop-button")) {
        return {
          disabled: false,
          getBoundingClientRect: () => ({ width: 0, height: 0 }),
        };
      }
      return null;
    },
  };

  const readStateCode = chatgptAdapter.buildReadStateJs();
  const readStateFn = new Function("document", "window", "return " + readStateCode);
  const stateJson = readStateFn(mockDoc, {});
  const state = JSON.parse(stateJson);

  assert.equal(state.userTurns, 1);
  assert.equal(state.answerTurns, 1);
  assert.equal(state.answerText, "export function solve() { return 42; }");
  assert.equal(state.editorEmpty, true);
  assert.equal(state.stopVisible, false);
  assert.equal(state.title, "ChatGPT conversation");
  assert.equal(state.hasProseMirror, true);
  assert.equal(state.hasMobileComposer, false);
  assert.equal(state.loggedOut, false);

  const answerTextCode = chatgptAdapter.buildAnswerTextJs();
  const answerTextFn = new Function("document", "window", "return " + answerTextCode);
  const text = answerTextFn(mockDoc, {});
  assert.equal(text, "export function solve() { return 42; }");
});

test("Gemini adapter: buildReadStateJs and buildAnswerTextJs in simulated DOM", () => {
  const mockDoc = {
    title: "Gemini",
    querySelectorAll(selector) {
      if (selector === "user-query") {
        return [{ innerText: "Hello Gemini" }];
      }
      if (selector === "model-response") {
        return [
          {
            querySelector(sub) {
              return { innerText: "Gemini said: Here is your answer." };
            },
          },
        ];
      }
      return [];
    },
    querySelector(selector) {
      if (selector.includes("rich-textarea") || selector.includes("ql-editor")) {
        return { innerText: "" };
      }
      if (selector.includes("Stop") || selector.includes("stop-button")) {
        return null;
      }
      return null;
    },
  };

  const readStateCode = geminiAdapter.buildReadStateJs();
  const readStateFn = new Function("document", "window", "return " + readStateCode);
  const stateJson = readStateFn(mockDoc, {});
  const state = JSON.parse(stateJson);

  assert.equal(state.userTurns, 1);
  assert.equal(state.answerTurns, 1);
  assert.equal(state.answerText, "Here is your answer.");
  assert.equal(state.editorEmpty, true);
  assert.equal(state.stopVisible, false);
  assert.equal(state.title, "Gemini");
  assert.equal(state.signedIn, false);
  assert.equal(state.signedOut, false);
  assert.equal(state.loggedOut, false);

  const answerTextCode = geminiAdapter.buildAnswerTextJs();
  const answerTextFn = new Function("document", "window", "return " + answerTextCode);
  const text = answerTextFn(mockDoc, {});
  assert.equal(text, "Here is your answer.");
});

test("Gemini adapter: buildReadStateJs evaluates loggedOut heuristic accurately", () => {
  const readStateCode = geminiAdapter.buildReadStateJs();
  assert.ok(readStateCode.includes("signedIn"));
  assert.ok(readStateCode.includes("signedOut"));

  const readStateFn = new Function("document", "window", "return " + readStateCode);

  const makeDoc = ({ userTurns = 0, signedIn = false, signedOut = false } = {}) => ({
    title: "Gemini",
    querySelectorAll(selector) {
      if (selector === "user-query") {
        return Array(userTurns).fill({ innerText: "User query" });
      }
      return [];
    },
    querySelector(selector) {
      if (signedIn && (selector.includes("Google 账号") || selector.includes("Google Account") || selector.includes("SignOutOptions"))) {
        return { nodeName: "BUTTON" };
      }
      if (signedOut && (selector.includes("登录") || selector.includes("Sign in") || selector.includes("ServiceLogin") || selector.includes("AccountChooser"))) {
        return { nodeName: "BUTTON" };
      }
      return null;
    },
  });

  // 1. signedIn true, signedOut false, userTurns 0 -> loggedOut false
  const state1 = JSON.parse(readStateFn(makeDoc({ userTurns: 0, signedIn: true, signedOut: false }), {}));
  assert.equal(state1.signedIn, true);
  assert.equal(state1.signedOut, false);
  assert.equal(state1.userTurns, 0);
  assert.equal(state1.loggedOut, false, "signed-in with 0 user turns must not report loggedOut");

  // 2. signedIn true, signedOut true, userTurns 0 -> loggedOut false (signed-in wins)
  const state2 = JSON.parse(readStateFn(makeDoc({ userTurns: 0, signedIn: true, signedOut: true }), {}));
  assert.equal(state2.signedIn, true);
  assert.equal(state2.signedOut, true);
  assert.equal(state2.userTurns, 0);
  assert.equal(state2.loggedOut, false, "both true must resolve to signed-in (loggedOut false)");

  // 3. signedIn false, signedOut true, userTurns 0 -> loggedOut true
  const state3 = JSON.parse(readStateFn(makeDoc({ userTurns: 0, signedIn: false, signedOut: true }), {}));
  assert.equal(state3.signedIn, false);
  assert.equal(state3.signedOut, true);
  assert.equal(state3.userTurns, 0);
  assert.equal(state3.loggedOut, true, "signedOut true and signedIn false with 0 user turns must report loggedOut");

  // 4. userTurns 1 and signed-out markers present -> loggedOut false
  const state4 = JSON.parse(readStateFn(makeDoc({ userTurns: 1, signedIn: false, signedOut: true }), {}));
  assert.equal(state4.userTurns, 1);
  assert.equal(state4.signedIn, false);
  assert.equal(state4.signedOut, true);
  assert.equal(state4.loggedOut, false, "userTurns > 0 must not report loggedOut even if signed-out markers present");
});

test("ChatGPT adapter: buildReadStateJs emits hasProseMirror and hasMobileComposer evidence", () => {
  const readStateCode = chatgptAdapter.buildReadStateJs();
  assert.ok(readStateCode.includes("hasProseMirror"));
  assert.ok(readStateCode.includes("hasMobileComposer"));

  const readStateFn = new Function("document", "window", "return " + readStateCode);

  const mockLoggedOutDoc = {
    title: "ChatGPT",
    querySelectorAll: () => [],
    querySelector: (sel) => {
      if (sel.includes("mobile-composer-prompt")) return { value: "" };
      return null;
    },
  };
  const state = JSON.parse(readStateFn(mockLoggedOutDoc, {}));
  assert.equal(state.hasProseMirror, false);
  assert.equal(state.hasMobileComposer, true);
  assert.equal(state.loggedOut, true);
});

test("findDevToolsPort: parses DevToolsActivePort file", async () => {
  const tmpDir = path.join(os.tmpdir(), `wfa-cdp-test-${Date.now()}`);
  await mkdir(tmpDir, { recursive: true });
  try {
    const portFile = path.join(tmpDir, "DevToolsActivePort");
    await writeFile(portFile, "9222\n/devtools/browser/uuid-12345\n", "utf8");

    const found = await findDevToolsPort(tmpDir, { timeoutMs: 1000 });
    assert.deepEqual(found, {
      port: 9222,
      wsPath: "/devtools/browser/uuid-12345",
    });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Gemini state with title 'Google Gemini', one editor, hasChallenge false: normal turn completion", async () => {
  let virtualTime = 0;
  const mockCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: JSON.stringify({
              userTurns: 1,
              answerTurns: 1,
              answerText: "Answer from Gemini",
              stopVisible: false,
              editorEmpty: true,
              title: "Google Gemini",
              hasChallenge: false,
            }),
          },
        };
      }
      return {};
    },
  };

  const res = await waitForCompletion(mockCdp, "session-1", geminiAdapter, {
    baselineUserTurns: 0,
    baselineAnswerTurns: 0,
    settleMs: 100,
    now: () => virtualTime,
    sleep: async (ms) => { virtualTime += ms; },
  });

  assert.equal(res.status, "completed");
  assert.equal(res.text, "Answer from Gemini");
});

test("Gemini state with title '请稍候', no editor, hasChallenge true: human_verification_required", async () => {
  let virtualTime = 0;
  const mockCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: JSON.stringify({
              userTurns: 0,
              answerTurns: 0,
              answerText: "",
              stopVisible: false,
              editorEmpty: null,
              title: "请稍候",
              hasChallenge: true,
            }),
          },
        };
      }
      return {};
    },
  };

  const res = await waitForCompletion(mockCdp, "session-1", geminiAdapter, {
    baselineUserTurns: 0,
    baselineAnswerTurns: 0,
    now: () => virtualTime,
    sleep: async (ms) => { virtualTime += ms; },
  });

  assert.equal(res.status, "needs_human");
  assert.equal(res.reason, "human_verification_required");
});

test("Gemini state with title 'Google Gemini', editor present, hasChallenge true (racy/stale probe): turn proceeds, not human_verification_required", async () => {
  let virtualTime = 0;
  const mockCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: JSON.stringify({
              userTurns: 1,
              answerTurns: 1,
              answerText: "Proceeded successfully",
              stopVisible: false,
              editorEmpty: true,
              title: "Google Gemini",
              hasChallenge: true,
            }),
          },
        };
      }
      return {};
    },
  };

  const res = await waitForCompletion(mockCdp, "session-1", geminiAdapter, {
    baselineUserTurns: 0,
    baselineAnswerTurns: 0,
    settleMs: 100,
    now: () => virtualTime,
    sleep: async (ms) => { virtualTime += ms; },
  });

  assert.notEqual(res.status, "needs_human");
  assert.equal(res.status, "completed");
  assert.equal(res.text, "Proceeded successfully");
});

test("ChatGPT state with title 'ChatGPT', hasProseMirror true, hasChallenge true: proceeds", async () => {
  let virtualTime = 0;
  const mockCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: JSON.stringify({
              userTurns: 1,
              answerTurns: 1,
              answerText: "ChatGPT proceeds",
              answerActionsVisible: true,
              stopVisible: false,
              editorEmpty: null,
              hasProseMirror: true,
              title: "ChatGPT",
              hasChallenge: true,
            }),
          },
        };
      }
      return {};
    },
  };

  const res = await waitForCompletion(mockCdp, "session-1", chatgptAdapter, {
    baselineUserTurns: 0,
    baselineAnswerTurns: 0,
    settleMs: 100,
    now: () => virtualTime,
    sleep: async (ms) => { virtualTime += ms; },
  });

  assert.notEqual(res.status, "needs_human");
  assert.equal(res.status, "completed");
  assert.equal(res.text, "ChatGPT proceeds");
});

test("Login probe still treats 'sign in' / '登录' titles as not logged in yet", () => {
  assert.ok(geminiAdapter.challengeTitlePattern.test("登录到您的 Google 账号"));
  assert.ok(geminiAdapter.challengeTitlePattern.test("Sign in - Google Accounts"));
  assert.ok(chatgptAdapter.challengeTitlePattern.test("人机验证 - 请稍候"));

  // While turnChallengeTitlePattern must NOT include sign-in words
  assert.equal(geminiAdapter.turnChallengeTitlePattern.test("登录"), false);
  assert.equal(geminiAdapter.turnChallengeTitlePattern.test("Sign in"), false);
  assert.equal(chatgptAdapter.turnChallengeTitlePattern.test("Sign in"), false);
});

test("Gemini adapter stopSelector and buildReadStateJs scoping contracts", () => {
  // 真机核实（2026-11-24）：停止按钮在 <main> 之外，main 前缀会让 stopVisible 恒为 false。
  assert.ok(geminiAdapter.stopSelector.includes('button[aria-label="Stop response"]'));
  assert.equal(geminiAdapter.stopSelector.includes('main button[aria-label="Stop response"]'), false);
  assert.equal(/(^|,)\s*button\[aria-label\*="停止"\]/.test(geminiAdapter.stopSelector), false);

  const readStateCode = geminiAdapter.buildReadStateJs();
  assert.ok(readStateCode.includes('button[aria-label=\\"Stop response\\"]') || readStateCode.includes('button[aria-label="Stop response"]'));
  assert.equal(/(^|,|["'`\s])button\[aria-label\*="停止"\]/.test(readStateCode), false);

  assert.ok(chatgptAdapter.stopSelector.includes('button[aria-label="停止"]'));
  assert.equal(chatgptAdapter.stopSelector.includes('main button[aria-label="停止生成"]'), false);
  const chatgptReadCode = chatgptAdapter.buildReadStateJs();
  assert.ok(chatgptReadCode.includes('button[aria-label=\\"停止\\"]') || chatgptReadCode.includes('button[aria-label="停止"]'));
});

function createMockGeminiDocForStop(elements = []) {
  return {
    title: "Google Gemini",
    querySelectorAll(selector) {
      if (selector === "user-query") return [{ innerText: "Hello" }];
      if (selector === "model-response") return [{ querySelector: () => ({ innerText: "Answer" }) }];
      return [];
    },
    querySelector(selector) {
      if (selector.includes("rich-textarea") || selector.includes("ql-editor")) {
        return { innerText: "" };
      }
      if (selector.includes("Google 账号") || selector.includes("SignOutOptions")) {
        return { nodeName: "BUTTON" };
      }
      const subSelectors = selector.split(",").map((s) => s.trim());
      for (const el of elements) {
        for (const sel of subSelectors) {
          if (sel === ".stop-button" && el.className?.includes("stop-button")) {
            return el;
          }
          if (sel.startsWith("main button[")) {
            if (el.parentTag === "main" && el.tagName === "BUTTON") {
              const exactLabel = sel.match(/aria-label="([^"]+)"/)?.[1];
              if (exactLabel && el.ariaLabel === exactLabel) return el;
            }
          }
          if (sel.startsWith("conversation-container button[")) {
            if (el.parentTag === "conversation-container" && el.tagName === "BUTTON") {
              const subLabel = sel.match(/aria-label\*="([^"]+)"/)?.[1];
              if (subLabel && el.ariaLabel?.includes(subLabel)) return el;
            }
          }
          if (sel.startsWith("button[aria-label=") && !sel.includes("*=")) {
            if (el.tagName === "BUTTON") {
              const exactLabel = sel.match(/aria-label="([^"]+)"/)?.[1];
              if (exactLabel && el.ariaLabel === exactLabel) return el;
            }
          }
          if (sel.startsWith("button[aria-label*=")) {
            if (el.tagName === "BUTTON") {
              const subLabel = sel.match(/aria-label\*="([^"]+)"/)?.[1];
              if (subLabel && el.ariaLabel?.includes(subLabel)) return el;
            }
          }
        }
      }
      return null;
    },
  };
}

test("Gemini state with sidebar button with 'More options for 停止生成测试' and no generation control: stopVisible false", () => {
  const sidebarBtn = {
    tagName: "BUTTON",
    parentTag: "aside",
    ariaLabel: "More options for 停止生成测试",
    getBoundingClientRect: () => ({ width: 32, height: 32 }),
    disabled: false,
  };
  const mockDoc = createMockGeminiDocForStop([sidebarBtn]);
  const readStateCode = geminiAdapter.buildReadStateJs();
  const readStateFn = new Function("document", "window", "return " + readStateCode);
  const state = JSON.parse(readStateFn(mockDoc, {}));

  assert.equal(state.stopVisible, false);
});

test("Gemini state with stop button present (真机：按钮不在 main 内): stopVisible true", () => {
  const mainStopBtn = {
    tagName: "BUTTON",
    parentTag: "main",
    ariaLabel: "Stop response",
    getBoundingClientRect: () => ({ width: 32, height: 32 }),
    disabled: false,
  };
  const mockDoc = createMockGeminiDocForStop([mainStopBtn]);
  const readStateCode = geminiAdapter.buildReadStateJs();
  const readStateFn = new Function("document", "window", "return " + readStateCode);
  const state = JSON.parse(readStateFn(mockDoc, {}));

  assert.equal(state.stopVisible, true);
});

test("Gemini state with generation control inside conversation-container: stopVisible true", () => {
  const containerStopBtn = {
    tagName: "BUTTON",
    parentTag: "conversation-container",
    ariaLabel: "停止回答",
    getBoundingClientRect: () => ({ width: 32, height: 32 }),
    disabled: false,
  };
  const mockDoc = createMockGeminiDocForStop([containerStopBtn]);
  const readStateCode = geminiAdapter.buildReadStateJs();
  const readStateFn = new Function("document", "window", "return " + readStateCode);
  const state = JSON.parse(readStateFn(mockDoc, {}));

  assert.equal(state.stopVisible, true);
});

test("waitForCompletion: stopVisible persisting past stopGraceMs (60s) completes with completed_stop_signal_unreliable", async () => {
  let virtualTime = 0;
  const mockCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: JSON.stringify({
              userTurns: 1,
              answerTurns: 1,
              answerText: "Final answer from model",
              stopVisible: true,
              editorEmpty: true,
              title: "Google Gemini",
            }),
          },
        };
      }
      return {};
    },
  };

  const res = await waitForCompletion(mockCdp, "session-1", geminiAdapter, {
    baselineUserTurns: 0,
    baselineAnswerTurns: 0,
    settleMs: 2000,
    stopGraceMs: 60000,
    stallTimeoutMs: 120000,
    hardTimeoutMs: 150000,
    pollIntervalMs: 500,
    now: () => virtualTime,
    sleep: async (ms) => {
      virtualTime += ms;
    },
  });

  assert.equal(res.status, "completed");
  assert.equal(res.reason, "completed_stop_signal_unreliable");
  assert.equal(res.text, "Final answer from model");
  assert.equal(res.evidence.stopSignalDegraded, true);
  assert.ok(res.evidence.stopVisibleForMs >= 60000);
});

test("typePrompt: pre-existing draft text is measured and replaced, not appended", async () => {
  let typedText = "";
  const mockCdp = {
    send: async (method, params) => {
      if (method === "Input.insertText") {
        typedText = params.text;
      }
      if (method === "Runtime.evaluate") {
        if (params.expression.includes("selectNodeContents") || params.expression.includes("kind:")) {
          return { result: { value: { kind: "editable", replacedChars: 18 } } };
        }
        return { result: { value: typedText } };
      }
      return {};
    },
  };

  const res = await typePrompt(mockCdp, "session-1", chatgptAdapter, "Reply with exactly: RETRY");
  assert.equal(res.typedChars, 25);
  assert.equal(res.replacedChars, 18);
});

test("submitTurn: polls sendSelector and clicks enabled button", async () => {
  let clickTriggered = false;
  const mockCdp = {
    send: async (method, params) => {
      if (method === "Runtime.evaluate") {
        if (params.expression.includes("btn.click()")) {
          clickTriggered = true;
          return { result: { value: { clicked: true } } };
        }
        if (params.expression.includes("userTurns")) {
          // Post-click ACK read: the page clears the editor and renders
          // the user turn once the click lands.
          return { result: { value: JSON.stringify({ userTurns: clickTriggered ? 1 : 0, answerTurns: 0, answerText: "", stopVisible: false, editorEmpty: clickTriggered }) } };
        }
        return { result: { value: { exists: true, visible: true, disabled: false } } };
      }
      return {};
    },
  };

  const res = await submitTurn(mockCdp, "session-1", chatgptAdapter, { sendButtonTimeoutMs: 500, pollIntervalMs: 50 });
  assert.equal(res.method, "click");
  assert.equal(clickTriggered, true);
  assert.ok(typeof res.submittedAt === "number");
});

test("submitTurn: throws SEND_BUTTON_MISSING when sendSelector does not match", async () => {
  const mockCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        return { result: { value: { exists: false, visible: false, disabled: true } } };
      }
      return {};
    },
  };

  await assert.rejects(
    submitTurn(mockCdp, "session-1", chatgptAdapter, { sendButtonTimeoutMs: 200, pollIntervalMs: 50 }),
    (err) => err.code === "SEND_BUTTON_MISSING"
  );
});

test("submitTurn: throws SEND_BUTTON_DISABLED when button stays disabled", async () => {
  const mockCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        return { result: { value: { exists: true, visible: true, disabled: true } } };
      }
      return {};
    },
  };

  await assert.rejects(
    submitTurn(mockCdp, "session-1", chatgptAdapter, { sendButtonTimeoutMs: 200, pollIntervalMs: 50 }),
    (err) => err.code === "SEND_BUTTON_DISABLED"
  );
});

test("readTurnState: parses pageError when alert element exists", async () => {
  const mockCdp = {
    send: async () => ({
      result: {
        value: JSON.stringify({
          userTurns: 1,
          answerTurns: 0,
          answerText: "",
          pageError: {
            reason: "provider_rate_limited",
            message: "You've hit the rate limit. Please try again later.",
          },
        }),
      },
    }),
  };

  const state = await readTurnState(mockCdp, "session-1", chatgptAdapter);
  assert.deepEqual(state.pageError, {
    reason: "provider_rate_limited",
    message: "You've hit the rate limit. Please try again later.",
  });
});

test("waitForCompletion: fast-fails immediately on pageError when !hasAnswer", async () => {
  let virtualTime = 0;
  const mockCdp = {
    send: async () => ({
      result: {
        value: JSON.stringify({
          userTurns: 0,
          answerTurns: 0,
          answerText: "",
          editorEmpty: false,
          pageError: {
            reason: "provider_rate_limited",
            message: "Too many requests",
          },
        }),
      },
    }),
  };

  const res = await waitForCompletion(mockCdp, "session-1", chatgptAdapter, {
    baselineUserTurns: 0,
    baselineAnswerTurns: 0,
    pollIntervalMs: 100,
    now: () => virtualTime,
    sleep: async (ms) => {
      virtualTime += ms;
    },
  });

  assert.equal(res.status, "needs_human");
  assert.equal(res.reason, "provider_rate_limited");
  assert.deepEqual(res.evidence.pageError, {
    reason: "provider_rate_limited",
    message: "Too many requests",
  });
});

test("waitForCompletion: does not abort on pageError if hasAnswer is already true", async () => {
  let virtualTime = 0;
  let poll = 0;
  const mockCdp = {
    send: async () => {
      poll++;
      return {
        result: {
          value: JSON.stringify({
            userTurns: 1,
            answerTurns: 1,
            answerText: "Here is the complete solution.",
            answerActionsVisible: true,
            stopVisible: false,
            editorEmpty: true,
            pageError: {
              reason: "provider_error",
              message: "Some non-blocking toast warning",
            },
          }),
        },
      };
    },
  };

  const res = await waitForCompletion(mockCdp, "session-1", chatgptAdapter, {
    baselineUserTurns: 0,
    baselineAnswerTurns: 0,
    settleMs: 500,
    pollIntervalMs: 100,
    now: () => virtualTime,
    sleep: async (ms) => {
      virtualTime += ms;
    },
  });

  assert.equal(res.status, "completed");
  assert.equal(res.text, "Here is the complete solution.");
});

test("classifyRunError: classifies send button and prompt typing errors as needs_human", () => {
  assert.equal(classifyRunError({ code: "SEND_BUTTON_MISSING" }).state, "needs_human");
  assert.equal(classifyRunError({ code: "SEND_BUTTON_DISABLED" }).state, "needs_human");
  assert.equal(classifyRunError({ code: "PROMPT_NOT_TYPED" }).state, "needs_human");
});

test("waitForCompletion: pre-ACK history answer does not block rate-limit fast-fail", async () => {
  let virtualTime = 0;
  const mockCdp = {
    send: async () => ({
      result: {
        value: JSON.stringify({
          userTurns: 1, // baseline was 1, not yet acked
          answerTurns: 1, // baseline was 1, previous history answer
          answerText: "History turn 1 answer",
          editorEmpty: false,
          pageError: {
            reason: "provider_rate_limited",
            message: "Rate limit reached",
          },
        }),
      },
    }),
  };

  const res = await waitForCompletion(mockCdp, "session-1", chatgptAdapter, {
    baselineUserTurns: 1,
    baselineAnswerTurns: 1,
    pollIntervalMs: 100,
    now: () => virtualTime,
    sleep: async (ms) => {
      virtualTime += ms;
    },
  });

  assert.equal(res.status, "needs_human");
  assert.equal(res.reason, "provider_rate_limited");
});

test("waitForCompletion: any visible rate-limit signal stops even if a current-turn answer is present", async () => {
  let virtualTime = 0;
  const mockCdp = {
    send: async () => ({
      result: {
        value: JSON.stringify({
          userTurns: 2,
          answerTurns: 2, // baseline was 1, grew to 2 -> current turn answer!
          answerText: "Fresh current turn response",
          answerActionsVisible: true,
          stopVisible: false,
          editorEmpty: true,
          pageError: {
            reason: "provider_rate_limited",
            message: "Late banner after generation",
          },
        }),
      },
    }),
  };

  const res = await waitForCompletion(mockCdp, "session-1", chatgptAdapter, {
    baselineUserTurns: 1,
    baselineAnswerTurns: 1,
    settleMs: 500,
    pollIntervalMs: 100,
    now: () => virtualTime,
    sleep: async (ms) => {
      virtualTime += ms;
    },
  });

  assert.equal(res.status, "needs_human");
  assert.equal(res.reason, "provider_rate_limited");
  assert.equal(res.text, "Fresh current turn response");
});

test("T3: submitTurn handles hidden vs visible buttons and rejects SEND_BUTTON_AMBIGUOUS when multiple enabled", async () => {
  // Case 1: First hidden, second visible & enabled -> only second clicked
  let clickCount = 0;
  const mockCdp1 = {
    send: async (method, params) => {
      if (method === "Runtime.evaluate") {
        if (params.expression.includes("btn.click()")) {
          clickCount++;
          return { result: { value: { clicked: true } } };
        }
        if (params.expression.includes("userTurns")) {
          return { result: { value: JSON.stringify({ userTurns: clickCount > 0 ? 1 : 0, answerTurns: 0, answerText: "", stopVisible: false, editorEmpty: clickCount > 0 }) } };
        }
        return { result: { value: { exists: true, visible: true, disabled: false } } };
      }
      return {};
    },
  };

  const res1 = await submitTurn(mockCdp1, "session-1", chatgptAdapter, { sendButtonTimeoutMs: 500, pollIntervalMs: 50 });
  assert.equal(res1.method, "click");
  assert.equal(clickCount, 1);

  // Case 2: Two enabled buttons -> SEND_BUTTON_AMBIGUOUS, 0 clicks
  let ambClickCount = 0;
  const mockCdp2 = {
    send: async (method, params) => {
      if (method === "Runtime.evaluate") {
        if (params.expression.includes("btn.click()")) {
          ambClickCount++;
          return { result: { value: { clicked: false, reason: "ambiguous" } } };
        }
        return { result: { value: { exists: true, visible: true, disabled: false } } };
      }
      return {};
    },
  };

  await assert.rejects(
    submitTurn(mockCdp2, "session-1", chatgptAdapter, { sendButtonTimeoutMs: 500, pollIntervalMs: 50 }),
    (err) => {
      assert.equal(err.code, "SEND_BUTTON_AMBIGUOUS");
      return true;
    }
  );
  assert.equal(ambClickCount, 1, "Only one probe-click attempted before aborting on ambiguous");
});

test("T4 & 3b invariant: CDP click failure throws SEND_UNCONFIRMED with no Enter fallback and exactly 1 click attempt", async () => {
  let clickEvaluations = 0;
  let keyEventsDispatched = 0;

  const mockCdp = {
    send: async (method, params) => {
      if (method === "Input.dispatchKeyEvent") {
        keyEventsDispatched++;
        return {};
      }
      if (method === "Runtime.evaluate") {
        if (params.expression.includes("btn.click()")) {
          clickEvaluations++;
          // Simulate network drop / timeout during click evaluation
          throw new Error("CDP connection timed out waiting for click response");
        }
        return { result: { value: { exists: true, visible: true, disabled: false } } };
      }
      return {};
    },
  };

  await assert.rejects(
    submitTurn(mockCdp, "session-1", chatgptAdapter, { sendButtonTimeoutMs: 1000, pollIntervalMs: 50 }),
    (err) => {
      assert.equal(err.code, "SEND_UNCONFIRMED");
      return true;
    }
  );

  assert.equal(clickEvaluations, 1, "Click expression must be executed at most once (no retry on failure)");
  assert.equal(keyEventsDispatched, 0, "No Enter fallback dispatch when click fails");
});

test("T5: typePrompt value branch with only zero-width space \\u200b yields replacedChars 0", async () => {
  const mockCdp = {
    send: async (method, params) => {
      if (method === "Runtime.evaluate") {
        if (params.expression.includes("kind:")) {
          // Focus script simulated on a textarea with only zero-width spaces
          // If cleaned.length === 0, replacedChars is 0
          return { result: { value: { kind: "value", replacedChars: 0 } } };
        }
        if (params.expression.includes("el.value ===")) {
          return { result: { value: true } };
        }
      }
      return {};
    },
  };

  const res = await typePrompt(mockCdp, "session-1", chatgptAdapter, "Hello world");
  assert.equal(res.typedChars, 11);
  assert.equal(res.replacedChars, 0);
});

test("T5-eval: focusExpr regex escape in template literal correctly strips whitespace and \\u200b on textarea", () => {
  const valOnlyBlanks = "   \u200b\u00a0\n\t  ";
  const snippet1 = `const cleaned = (${JSON.stringify(valOnlyBlanks)}).replace(/[\\s\\u00a0\\u200b]/g, ""); cleaned.length;`;
  assert.equal(eval(snippet1), 0, "All whitespace, non-breaking and zero-width spaces must be stripped");

  const valWithText = "   \u200bhello  ";
  const snippet2 = `const cleaned = (${JSON.stringify(valWithText)}).replace(/[\\s\\u00a0\\u200b]/g, ""); cleaned.length;`;
  assert.equal(eval(snippet2), 5, "Real text characters must remain");
});

test("ChatGPT adapter: sendSelector matches single submit button in composer form", async () => {
  assert.equal(typeof chatgptAdapter.sendSelector, "string");
  assert.ok(chatgptAdapter.sendSelector.includes('form:has([contenteditable="true"], textarea) button[type="submit"]'));
  assert.ok(chatgptAdapter.sendSelector.includes('button[type="submit"][aria-label="发送"]'));
  assert.ok(chatgptAdapter.sendSelector.includes('button[type="submit"][aria-label="Send"]'));

  let clickTriggered = false;
  const mockCdp = {
    send: async (method, params) => {
      if (method === "Runtime.evaluate") {
        if (params.expression.includes("btn.click()")) {
          clickTriggered = true;
          return { result: { value: { clicked: true } } };
        }
        if (params.expression.includes("userTurns")) {
          return { result: { value: JSON.stringify({ userTurns: clickTriggered ? 1 : 0, answerTurns: 0, answerText: "", stopVisible: false, editorEmpty: clickTriggered }) } };
        }
        assert.ok(params.expression.includes(JSON.stringify(chatgptAdapter.sendSelector)));
        return { result: { value: { exists: true, visible: true, disabled: false, enabledCount: 1 } } };
      }
      return {};
    },
  };

  const res = await submitTurn(mockCdp, "session-1", chatgptAdapter, { sendButtonTimeoutMs: 500, pollIntervalMs: 50 });
  assert.equal(res.method, "click");
  assert.equal(clickTriggered, true);
  assert.ok(typeof res.submittedAt === "number");
});

test("Gemini adapter: sendSelector targets the aria-labelled send button", async () => {
  // 真机核实（2026-11-24）：改版后发送按钮为 aria-label="Send message"，旧的 gem-icon-button 已失效。
  assert.ok(geminiAdapter.sendSelector.includes('button[aria-label="Send message"]'));
  assert.ok(geminiAdapter.sendSelector.includes('button[aria-label="发送消息"]'));
  // F12 (2026-11-27, live zh-CN UI): the current Chinese send button is
  // aria-label="发送"; "发送消息" is gone but kept for older UIs.
  assert.ok(geminiAdapter.sendSelector.includes('button[aria-label="发送"]'));
  assert.equal(geminiAdapter.sendSelector.includes("gem-icon-button"), false);

  let clickTriggered = false;
  const mockCdp = {
    send: async (method, params) => {
      if (method === "Runtime.evaluate") {
        if (params.expression.includes("btn.click()")) {
          clickTriggered = true;
          return { result: { value: { clicked: true } } };
        }
        if (params.expression.includes("userTurns")) {
          return { result: { value: JSON.stringify({ userTurns: clickTriggered ? 1 : 0, answerTurns: 0, answerText: "", stopVisible: false, editorEmpty: clickTriggered }) } };
        }
        assert.ok(params.expression.includes(JSON.stringify(geminiAdapter.sendSelector)));
        return { result: { value: { exists: true, visible: true, disabled: false, enabledCount: 1 } } };
      }
      return {};
    },
  };

  const res = await submitTurn(mockCdp, "session-1", geminiAdapter, { sendButtonTimeoutMs: 500, pollIntervalMs: 50 });
  assert.equal(res.method, "click");
  assert.equal(clickTriggered, true);
  assert.ok(typeof res.submittedAt === "number");
});

test("F1 Task mode: a no-op send-button click falls back to Enter and the user turn appears", async () => {
  // Live 2026-11-26 (REPORT-5b3e91ee.md): Task mode applied (aria-pressed
  // + "Describe a task"), the send button existed and was enabled, yet the
  // editor still held the prompt and user-query stayed 0 after the click —
  // pre-fix submitTurn still returned success. The fake reproduces that:
  // .click() on the matched button is a no-op, Enter in the editor submits.
  let clicks = 0;
  let keyEvents = 0;
  let userTurns = 0;
  let editorEmpty = false;
  const mockCdp = {
    send: async (method, params) => {
      if (method === "Input.dispatchKeyEvent") {
        keyEvents++;
        if (params.type === "keyDown" && params.key === "Enter") {
          userTurns = 1;
          editorEmpty = true;
        }
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expression = String(params.expression || "");
        if (expression.includes("btn.click()")) {
          clicks++;
          return { result: { value: { clicked: true } } }; // dispatched, no-op
        }
        if (expression.includes("userTurns")) {
          return { result: { value: JSON.stringify({ userTurns, answerTurns: 0, answerText: "", stopVisible: false, editorEmpty }) } };
        }
        return { result: { value: { exists: true, visible: true, disabled: false } } };
      }
      return {};
    },
  };
  const res = await submitTurn(mockCdp, "session-1", geminiAdapter, {
    sendButtonTimeoutMs: 500, pollIntervalMs: 50,
    submitAckTimeoutMs: 300, submitAckPollIntervalMs: 50,
  });
  assert.equal(clicks, 1, "exactly one click attempt");
  assert.equal(keyEvents, 2, "one Enter keyDown + keyUp fallback");
  assert.equal(userTurns, 1, "a user turn appears after send");
  assert.equal(editorEmpty, true);
  assert.equal(res.method, "enter-fallback");
  assert.ok(typeof res.submittedAt === "number");
});

test("F1 Task mode: click no-op and Enter no-op fails closed with SEND_UNCONFIRMED, no second submit", async () => {
  // Neither submit mechanism lands the prompt: the turn must fail closed
  // (never a second click, never a second Enter) instead of reporting success.
  let clicks = 0;
  let keyEvents = 0;
  const mockCdp = {
    send: async (method, params) => {
      if (method === "Input.dispatchKeyEvent") {
        keyEvents++;
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expression = String(params.expression || "");
        if (expression.includes("btn.click()")) {
          clicks++;
          return { result: { value: { clicked: true } } }; // dispatched, no-op
        }
        if (expression.includes("userTurns")) {
          return { result: { value: JSON.stringify({ userTurns: 0, answerTurns: 0, answerText: "", stopVisible: false, editorEmpty: false }) } };
        }
        return { result: { value: { exists: true, visible: true, disabled: false } } };
      }
      return {};
    },
  };
  await assert.rejects(
    submitTurn(mockCdp, "session-1", geminiAdapter, {
      sendButtonTimeoutMs: 500, pollIntervalMs: 50,
      submitAckTimeoutMs: 300, submitAckPollIntervalMs: 50,
    }),
    (err) => err.code === "SEND_UNCONFIRMED"
  );
  assert.equal(clicks, 1, "exactly one click attempt");
  assert.equal(keyEvents, 2, "exactly one Enter keyDown + keyUp fallback");
});

test("D3 send failure: SEND_UNCONFIRMED after the Enter fallback carries submitAttempts [click, enter-fallback]", async () => {
  // Live 2026-11-26 (REPORT-568eea8e.md): D3 failed 3/3 with
  // send_unconfirmed and the terminal evidence hardcoded method "click",
  // so the report could not tell whether the Enter fallback ran at all.
  // The error thrown after the fallback must name both attempts, so the
  // next live report distinguishes "click only" from "click + Enter".
  // Same fake as the test above: click dispatches but is a no-op, Enter
  // is a no-op, nothing ever ACKs.
  let clicks = 0;
  let keyEvents = 0;
  const mockCdp = {
    send: async (method, params) => {
      if (method === "Input.dispatchKeyEvent") {
        keyEvents++;
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expression = String(params.expression || "");
        if (expression.includes("btn.click()")) {
          clicks++;
          return { result: { value: { clicked: true } } }; // dispatched, no-op
        }
        if (expression.includes("userTurns")) {
          return { result: { value: JSON.stringify({ userTurns: 0, answerTurns: 0, answerText: "", stopVisible: false, editorEmpty: false }) } };
        }
        return { result: { value: { exists: true, visible: true, disabled: false } } };
      }
      return {};
    },
  };
  await assert.rejects(
    submitTurn(mockCdp, "session-1", geminiAdapter, {
      sendButtonTimeoutMs: 500, pollIntervalMs: 50,
      submitAckTimeoutMs: 300, submitAckPollIntervalMs: 50,
    }),
    (err) => err.code === "SEND_UNCONFIRMED" &&
      Array.isArray(err.submitAttempts) &&
      err.submitAttempts.length === 2 &&
      err.submitAttempts[0] === "click" &&
      err.submitAttempts[1] === "enter-fallback"
  );
  assert.equal(clicks, 1, "exactly one click attempt");
  assert.equal(keyEvents, 2, "exactly one Enter keyDown + keyUp fallback");
});

test("D3 ACK false negative: a click whose submission registers after 5 s is confirmed, no Enter fallback", async () => {
  // Live 2026-11-26 (REPORT-7ca35df0.md / REPORT-fc684681.md): both
  // b1e1e4a rounds ended send_unconfirmed at ~23–24 s with the prompt
  // actually delivered — the submission registered more than 10 s after
  // the click, past the old 5 s + 5 s ACK windows. The fake clock makes
  // the late registration observable without a real 12 s wait: the read
  // state shows no ACK until fake t=12000 ms, then userTurns=1 with the
  // editor empty. The fix (30 s bound) confirms on the click; pre-fix
  // code gives up at 5 s, fires Enter, and throws SEND_UNCONFIRMED.
  let fakeNow = 0;
  let clicks = 0;
  let keyEvents = 0;
  const ackAt = 12000;
  const mockCdp = {
    send: async (method, params) => {
      if (method === "Input.dispatchKeyEvent") {
        keyEvents++;
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expression = String(params.expression || "");
        if (expression.includes("btn.click()")) {
          clicks++;
          return { result: { value: { clicked: true } } }; // dispatched; lands late
        }
        if (expression.includes("userTurns")) {
          const acked = fakeNow >= ackAt;
          return { result: { value: JSON.stringify({ userTurns: acked ? 1 : 0, answerTurns: 0, answerText: "", stopVisible: false, editorEmpty: acked }) } };
        }
        return { result: { value: { exists: true, visible: true, disabled: false } } };
      }
      return {};
    },
  };
  const res = await submitTurn(mockCdp, "session-1", geminiAdapter, {
    sendButtonTimeoutMs: 500, pollIntervalMs: 50,
    now: () => fakeNow,
    sleep: async (ms) => { fakeNow += ms; },
  });
  assert.equal(res.method, "click", "late-registered click confirms without fallback");
  assert.equal(clicks, 1, "exactly one click attempt");
  assert.equal(keyEvents, 0, "no Enter fallback once the click ACKs");
  assert.ok(typeof res.submittedAt === "number");
});

test("D3 ACK false negative: a visible stop button alone confirms the submission", async () => {
  // Same live shape (REPORT-fc684681.md round 2): generation had started
  // (stopVisible=true) while the ACK windows were still running. The
  // stop button only appears while a generation is in flight, and turns
  // in one conversation run strictly serially, so it is proof this
  // prompt landed — even when the user-turn render has not reached the
  // read yet (userTurns stays 0, editor not empty here). The fake clock
  // flips stopVisible at t=8000 ms, past the old 5 s bound.
  let fakeNow = 0;
  let clicks = 0;
  let keyEvents = 0;
  const ackAt = 8000;
  const mockCdp = {
    send: async (method, params) => {
      if (method === "Input.dispatchKeyEvent") {
        keyEvents++;
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expression = String(params.expression || "");
        if (expression.includes("btn.click()")) {
          clicks++;
          return { result: { value: { clicked: true } } };
        }
        if (expression.includes("userTurns")) {
          return { result: { value: JSON.stringify({ userTurns: 0, answerTurns: 0, answerText: "", stopVisible: fakeNow >= ackAt, editorEmpty: false }) } };
        }
        return { result: { value: { exists: true, visible: true, disabled: false } } };
      }
      return {};
    },
  };
  const res = await submitTurn(mockCdp, "session-1", geminiAdapter, {
    sendButtonTimeoutMs: 500, pollIntervalMs: 50,
    now: () => fakeNow,
    sleep: async (ms) => { fakeNow += ms; },
  });
  assert.equal(res.method, "click", "stopVisible alone is submission proof");
  assert.equal(clicks, 1, "exactly one click attempt");
  assert.equal(keyEvents, 0, "no Enter fallback once generation started");
  assert.ok(typeof res.submittedAt === "number");
});

test("D3 ACK false negative: a genuinely unsent prompt still fails closed under the longer bound", async () => {
  // Guard for the new default: the state never ACKs (no user turn,
  // editor holds the prompt, no generation), so the longer wait must
  // still end SEND_UNCONFIRMED with submitAttempts [click,
  // enter-fallback], exactly one click and one Enter — never a second
  // submit. The fake clock proves the default bound was actually
  // exercised (30 s + 30 s of fake time), not a short explicit bound.
  let fakeNow = 0;
  let clicks = 0;
  let keyEvents = 0;
  const mockCdp = {
    send: async (method, params) => {
      if (method === "Input.dispatchKeyEvent") {
        keyEvents++;
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expression = String(params.expression || "");
        if (expression.includes("btn.click()")) {
          clicks++;
          return { result: { value: { clicked: true } } }; // dispatched, no-op
        }
        if (expression.includes("userTurns")) {
          return { result: { value: JSON.stringify({ userTurns: 0, answerTurns: 0, answerText: "", stopVisible: false, editorEmpty: false }) } };
        }
        return { result: { value: { exists: true, visible: true, disabled: false } } };
      }
      return {};
    },
  };
  await assert.rejects(
    submitTurn(mockCdp, "session-1", geminiAdapter, {
      sendButtonTimeoutMs: 500, pollIntervalMs: 50,
      now: () => fakeNow,
      sleep: async (ms) => { fakeNow += ms; },
    }),
    (err) => err.code === "SEND_UNCONFIRMED" &&
      Array.isArray(err.submitAttempts) &&
      err.submitAttempts.length === 2 &&
      err.submitAttempts[0] === "click" &&
      err.submitAttempts[1] === "enter-fallback"
  );
  assert.equal(clicks, 1, "exactly one click attempt");
  assert.equal(keyEvents, 2, "exactly one Enter keyDown + keyUp fallback");
  assert.ok(fakeNow >= 60000, `default ACK bound must be exercised: fake clock at ${fakeNow} ms, expected >= 60000 ms (30 s click wait + 30 s Enter wait)`);
});

test("R12 item 3: ACK diagnostics are recorded per poll, bounded to 60, decision unchanged", async () => {
  // The 4f6577c FAIL (D3-VERIFY-2026-11-27-muse-4f6577c.md §3.3) left the
  // ACK false-negative root cause unestablished because the wait
  // discarded every read. Each poll must now be sampled onto the error,
  // capped so the stored set cannot grow unboundedly (a 30 s wait at
  // 200 ms is ~150 polls; here 3000 ms at 20 ms is 150 polls per wait,
  // two waits + the guard re-check = 301 samples, capped to 60), while
  // the decision itself stays SEND_UNCONFIRMED with exactly one click
  // and one Enter.
  let fakeNow = 0;
  let clicks = 0;
  let keyEvents = 0;
  const mockCdp = {
    send: async (method, params) => {
      if (method === "Input.dispatchKeyEvent") {
        keyEvents++;
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expression = String(params.expression || "");
        if (expression.includes("btn.click()")) {
          clicks++;
          return { result: { value: { clicked: true } } }; // dispatched, no-op
        }
        if (expression.includes("userTurns")) {
          return { result: { value: JSON.stringify({ userTurns: 0, answerTurns: 0, answerText: "", stopVisible: false, editorEmpty: false }) } };
        }
        return { result: { value: { exists: true, visible: true, disabled: false } } };
      }
      return {};
    },
  };
  let caught = null;
  await assert.rejects(
    submitTurn(mockCdp, "session-1", geminiAdapter, {
      sendButtonTimeoutMs: 500, pollIntervalMs: 50,
      submitAckTimeoutMs: 3000, submitAckPollIntervalMs: 20,
      now: () => fakeNow,
      sleep: async (ms) => { fakeNow += ms; },
    }),
    (err) => { caught = err; return err.code === "SEND_UNCONFIRMED"; }
  );
  assert.equal(clicks, 1, "exactly one click attempt");
  assert.equal(keyEvents, 2, "exactly one Enter keyDown + keyUp fallback");
  assert.deepEqual(caught.submitAttempts, ["click", "enter-fallback"]);
  assert.ok(Array.isArray(caught.ackSamples), "samples attached to the error");
  assert.equal(caught.ackSamples.length, 60, "samples capped at 60 despite 301 polls");
  assert.equal(caught.ackSamples[0].t, 0, "pinned head keeps the first poll after the click");
  assert.equal(caught.ackSamples[59].t, 5980, "tail keeps the last poll before the timeout");
  for (let i = 1; i < caught.ackSamples.length; i++) {
    assert.ok(caught.ackSamples[i].t >= caught.ackSamples[i - 1].t, "samples stay in poll order");
  }
  for (const sample of caught.ackSamples) {
    assert.equal(sample.userTurns, 0);
    assert.equal(sample.editorEmpty, false);
    assert.equal(sample.stopVisible, false);
    assert.equal(sample.readOk, true, "every read succeeded; nothing was ACKed");
    assert.equal(sample.conversationUrl, null, "read state carries no conversation URL today");
    assert.equal(sample.url, null, "read state carries no tab URL today");
  }
});

test("R12 item 4: click lands after the ACK wait — guard re-check sees it, Enter is NOT fired", async () => {
  // Live 2026-11-27 (verification report §4.2): the click had landed
  // (userTurns=1) but the ACK poll missed it, and Enter was still
  // dispatched at 30 s — a double-submit risk. The fake clock lands the
  // submission exactly at the first wait's deadline (t=1000 ms), so
  // every poll inside the wait sees "unsent" and only the guard
  // re-check sees the landing. Pre-fix code fires Enter here and
  // returns method "enter-fallback"; fixed code returns success on the
  // click with zero Enter dispatches.
  let fakeNow = 0;
  let clicks = 0;
  let keyEvents = 0;
  const ackAt = 1000;
  const mockCdp = {
    send: async (method, params) => {
      if (method === "Input.dispatchKeyEvent") {
        keyEvents++;
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expression = String(params.expression || "");
        if (expression.includes("btn.click()")) {
          clicks++;
          return { result: { value: { clicked: true } } }; // dispatched; lands at the deadline
        }
        if (expression.includes("userTurns")) {
          const acked = fakeNow >= ackAt;
          return { result: { value: JSON.stringify({ userTurns: acked ? 1 : 0, answerTurns: 0, answerText: "", stopVisible: false, editorEmpty: acked }) } };
        }
        return { result: { value: { exists: true, visible: true, disabled: false } } };
      }
      return {};
    },
  };
  const res = await submitTurn(mockCdp, "session-1", geminiAdapter, {
    sendButtonTimeoutMs: 500, pollIntervalMs: 50,
    submitAckTimeoutMs: 1000, submitAckPollIntervalMs: 50,
    now: () => fakeNow,
    sleep: async (ms) => { fakeNow += ms; },
  });
  assert.equal(res.method, "click", "the click landed; the ACK poll just missed it");
  assert.equal(clicks, 1, "exactly one click attempt");
  assert.equal(keyEvents, 0, "no Enter fallback once the guard re-check sees the landing");
  assert.ok(typeof res.submittedAt === "number");
  assert.ok(Array.isArray(res.ackSamples), "samples attached to the success return");
  const last = res.ackSamples[res.ackSamples.length - 1];
  assert.equal(last.userTurns, 1, "the guard re-check sample records the landing");
  assert.equal(last.editorEmpty, true);
});

test("R12 item 4: a genuinely unsent prompt still gets exactly one Enter and fails closed", async () => {
  // Guard for the item-4 change: when the re-check confirms the prompt
  // is still unsent (editor holds it, no new user turn, no generation),
  // the single Enter fallback must still fire and the turn must fail
  // closed — never a second submit, never a success claim. Short bounds
  // (300 ms at 50 ms) give 6 polls per wait plus the re-check sample.
  let fakeNow = 0;
  let clicks = 0;
  let keyEvents = 0;
  const mockCdp = {
    send: async (method, params) => {
      if (method === "Input.dispatchKeyEvent") {
        keyEvents++;
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expression = String(params.expression || "");
        if (expression.includes("btn.click()")) {
          clicks++;
          return { result: { value: { clicked: true } } }; // dispatched, no-op
        }
        if (expression.includes("userTurns")) {
          return { result: { value: JSON.stringify({ userTurns: 0, answerTurns: 0, answerText: "", stopVisible: false, editorEmpty: false }) } };
        }
        return { result: { value: { exists: true, visible: true, disabled: false } } };
      }
      return {};
    },
  };
  let caught = null;
  await assert.rejects(
    submitTurn(mockCdp, "session-1", geminiAdapter, {
      sendButtonTimeoutMs: 500, pollIntervalMs: 50,
      submitAckTimeoutMs: 300, submitAckPollIntervalMs: 50,
      now: () => fakeNow,
      sleep: async (ms) => { fakeNow += ms; },
    }),
    (err) => { caught = err; return err.code === "SEND_UNCONFIRMED"; }
  );
  assert.equal(clicks, 1, "exactly one click attempt");
  assert.equal(keyEvents, 2, "exactly one Enter keyDown + keyUp fallback");
  assert.deepEqual(caught.submitAttempts, ["click", "enter-fallback"]);
  assert.ok(Array.isArray(caught.ackSamples), "samples attached to the error");
  assert.equal(caught.ackSamples.length, 13, "6 polls + guard re-check + 6 polls");
  for (const sample of caught.ackSamples) {
    assert.equal(sample.userTurns, 0);
    assert.equal(sample.editorEmpty, false);
    assert.equal(sample.stopVisible, false);
    assert.equal(sample.readOk, true);
  }
});

test("R12 item 4: guard re-check read fails — Enter still fires (user decision 2026-11-27), submitAttempts [click, enter-fallback]", async () => {
  // Edge of the guard rule, decided by the user 2026-11-27: the
  // re-check read itself throws, so the landing is unknown — but
  // Enter still fires, because the prompt was typed once: if the
  // click sent it the editor is empty and Enter is a no-op, and if
  // the editor still holds it the click did not send it and Enter
  // sends it once. The turn then fails closed with submitAttempts
  // ["click", "enter-fallback"] (the second ACK wait also sees no
  // landing), and the samples show the failed reads so the next live
  // report can tell this apart from "click + Enter, both no-op".
  let fakeNow = 0;
  let clicks = 0;
  let keyEvents = 0;
  const mockCdp = {
    send: async (method, params) => {
      if (method === "Input.dispatchKeyEvent") {
        keyEvents++;
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expression = String(params.expression || "");
        if (expression.includes("btn.click()")) {
          clicks++;
          return { result: { value: { clicked: true } } }; // dispatched, no-op
        }
        if (expression.includes("userTurns")) {
          if (fakeNow >= 300) throw new Error("CDP read failed");
          return { result: { value: JSON.stringify({ userTurns: 0, answerTurns: 0, answerText: "", stopVisible: false, editorEmpty: false }) } };
        }
        return { result: { value: { exists: true, visible: true, disabled: false } } };
      }
      return {};
    },
  };
  let caught = null;
  await assert.rejects(
    submitTurn(mockCdp, "session-1", geminiAdapter, {
      sendButtonTimeoutMs: 500, pollIntervalMs: 50,
      submitAckTimeoutMs: 300, submitAckPollIntervalMs: 50,
      now: () => fakeNow,
      sleep: async (ms) => { fakeNow += ms; },
    }),
    (err) => { caught = err; return err.code === "SEND_UNCONFIRMED"; }
  );
  assert.equal(clicks, 1, "exactly one click attempt");
  assert.equal(keyEvents, 2, "one Enter keyDown + keyUp fallback");
  assert.deepEqual(caught.submitAttempts, ["click", "enter-fallback"]);
  assert.ok(Array.isArray(caught.ackSamples), "samples attached to the error");
  assert.equal(caught.ackSamples.length, 13, "6 polls + the failed guard re-check + 6 polls of the second ACK wait");
  const last = caught.ackSamples[caught.ackSamples.length - 1];
  assert.equal(last.readOk, false, "the failed reads are recorded");
  assert.equal(last.userTurns, null);
});

test("isPromptTextMatch: collapses ProseMirror multi-newline expansion while preserving exact line content", () => {
  // 1. Real markdown with innerText expansion (\n\n expanded to \n\n\n\n\n) -> true
  const expectedMd = "# Heading\n\nFirst paragraph...\n\n- item one\n- item two\n\n```js\n  const y = 2;\n```";
  const observedMd = "# Heading\n\n\n\n\nFirst paragraph...\n\n\n\n\n- item one\n\n- item two\n\n\n\n```js\n  const y = 2;\n```";
  assert.equal(isPromptTextMatch(expectedMd, observedMd), true);

  // 2. Short prompt exact match -> true
  assert.equal(isPromptTextMatch("Reply with exactly: PING", "Reply with exactly: PING"), true);
  assert.equal(isPromptTextMatch("Say OK5", "Say OK5"), true);

  // 3. Code indentation fully preserved -> true
  const codePrompt = "function test() {\n  const y = 2;\n    const z = 3;\n}";
  const codeObserved = "function test() {\n\n  const y = 2;\n\n    const z = 3;\n\n}";
  assert.equal(isPromptTextMatch(codePrompt, codeObserved), true);

  // 4. Truncated tail / missing last lines -> false
  const truncatedTail = "# Heading\n\nFirst paragraph...";
  assert.equal(isPromptTextMatch(expectedMd, truncatedTail), false);

  // 5. Missing head / missing initial line -> false
  const truncatedHead = "First paragraph...\n\n- item one\n- item two";
  assert.equal(isPromptTextMatch(expectedMd, truncatedHead), false);

  // 6. Missing words / 20 chars missing inside -> false
  const missingWords = "# Heading\n\nFirst...\n\n- item one\n- item two";
  assert.equal(isPromptTextMatch(expectedMd, missingWords), false);

  // 7. Lines merged (missing newline, e.g. 'const x = 1;\nconst y = 2;' merged to 'const x = 1; const y = 2;') -> false
  const twoLines = "const x = 1;\nconst y = 2;";
  const mergedLine = "const x = 1; const y = 2;";
  assert.equal(isPromptTextMatch(twoLines, mergedLine), false);

  // 8. Word spaces stripped ('const x = 1;' -> 'constx=1;') -> false
  assert.equal(isPromptTextMatch("const x = 1;", "constx=1;"), false);

  // 9. Indentation altered in code block ('{\n    const x\n}' -> '{\n const x\n}') -> false
  assert.equal(isPromptTextMatch("{\n    const x\n}", "{\n const x\n}"), false);

  // 10. Code indentation fully preserved ('{\n  const y = 2;\n}') -> true
  assert.equal(isPromptTextMatch("{\n  const y = 2;\n}", "{\n\n  const y = 2;\n\n}"), true);
});

test("typePrompt: multi-line markdown with ProseMirror newline expansion passes validation in editable editor", async () => {
  const prompt = "# Title\n\nParagraph one\n\n- list item 1\n- list item 2\n\n```js\n  const x = 1;\n```";
  // Simulate DOM innerText expansion with 5 newlines between paragraphs
  const domInnerText = "# Title\n\n\n\n\nParagraph one\n\n\n\n\n- list item 1\n\n- list item 2\n\n\n\n```js\n  const x = 1;\n```";

  const mockCdp = {
    send: async (method, params) => {
      if (method === "Input.insertText") {
        return {};
      }
      if (method === "Runtime.evaluate") {
        if (params.expression.includes("selectNodeContents") || params.expression.includes("kind:")) {
          return { result: { value: { kind: "editable", replacedChars: 0 } } };
        }
        // Return expanded innerText
        return { result: { value: domInnerText } };
      }
      return {};
    },
  };

  const res = await typePrompt(mockCdp, "session-1", chatgptAdapter, prompt);
  assert.equal(res.typedChars, prompt.length);
  assert.equal(res.replacedChars, 0);
});

test("typePrompt: truncated text in editable editor throws PROMPT_NOT_TYPED", async () => {
  const prompt = "# Title\n\nParagraph one\n\nImportant instructions that must not be lost";
  const truncatedText = "# Title\n\nParagraph one";

  const mockCdp = {
    send: async (method, params) => {
      if (method === "Input.insertText") return {};
      if (method === "Runtime.evaluate") {
        if (params.expression.includes("selectNodeContents") || params.expression.includes("kind:")) {
          return { result: { value: { kind: "editable", replacedChars: 0 } } };
        }
        return { result: { value: truncatedText } };
      }
      return {};
    },
  };

  await assert.rejects(
    typePrompt(mockCdp, "session-1", chatgptAdapter, prompt),
    (err) => {
      assert.equal(err.code, "PROMPT_NOT_TYPED");
      assert.match(err.message, /Prompt text mismatch in editor/);
      return true;
    }
  );
});



test("Gemini readState rebuilds code fences from pre blocks (staging prerequisite)", () => {
  const code = "console.log('hi');";
  const body = {
    innerText: "FILE: src/x.js\n" + code + "\n",
    textContent: "",
    querySelectorAll: (sel) => (sel.indexOf("pre") !== -1 ? [{ innerText: code, textContent: code, parentElement: null }] : []),
  };
  const last = { querySelector: () => body };
  const doc = {
    title: "Google Gemini",
    querySelectorAll(sel) {
      if (sel === "user-query") return [{ innerText: "Hello" }];
      if (sel === "model-response") return [last];
      return [];
    },
    querySelector(sel) {
      if (sel.includes("rich-textarea") || sel.includes("ql-editor")) return { innerText: "" };
      if (sel.includes("Google 账号") || sel.includes("SignOutOptions")) return { nodeName: "BUTTON" };
      return null;
    },
  };
  const fn = new Function("document", "window", "return " + geminiAdapter.buildReadStateJs());
  const state = JSON.parse(fn(doc, {}));
  assert.ok(state.answerText.includes("```\n" + code + "\n```"), state.answerText);
});


// === 续聊读旧答案 bug 回归（三方裁决 2026-11-24，见 wfa-resume-bug-verdict.md）===
function staleState({ userTurns = 2, answerTurns = 1, answerText = "OLD-ANSWER", stopVisible = false } = {}) {
  return JSON.stringify({
    userTurns,
    answerTurns,
    answerText,
    stopVisible,
    editorEmpty: true,
    answerActionsVisible: true,
  });
}

test("resume bug: answerTurns unchanged + same baseline text never completes with stale answer", async () => {
  let virtualTime = 0;
  const mockCdp = { send: async () => ({ result: { value: staleState() } }) };
  const res = await waitForCompletion(mockCdp, "s", chatgptAdapter, {
    baselineUserTurns: 1,
    baselineAnswerTurns: 1,
    baselineAnswerText: "OLD-ANSWER",
    settleMs: 200,
    stallTimeoutMs: 1000,
    hardTimeoutMs: 3000,
    pollIntervalMs: 50,
    now: () => virtualTime,
    sleep: async (ms) => { virtualTime += ms; },
  });
  assert.notEqual(res.status, "completed");
  assert.equal(res.text, "", "stale answer must never be returned");
});

test("resume bug: hard_timeout also clears stale answer text", async () => {
  let virtualTime = 0;
  const mockCdp = { send: async () => ({ result: { value: staleState() } }) };
  const res = await waitForCompletion(mockCdp, "s", chatgptAdapter, {
    baselineUserTurns: 1,
    baselineAnswerTurns: 1,
    baselineAnswerText: "OLD-ANSWER",
    settleMs: 200,
    stallTimeoutMs: 5000,
    hardTimeoutMs: 600,
    pollIntervalMs: 50,
    now: () => virtualTime,
    sleep: async (ms) => { virtualTime += ms; },
  });
  assert.equal(res.reason, "hard_timeout");
  assert.equal(res.text, "");
});

test("resume bug: new answer completes normally", async () => {
  let virtualTime = 0;
  let n = 0;
  const mockCdp = { send: async () => ({ result: { value: staleState({
    answerTurns: n++ === 0 ? 1 : 2,
    answerText: n <= 1 ? "OLD-ANSWER" : "NEW-ANSWER",
  }) } }) };
  const res = await waitForCompletion(mockCdp, "s", chatgptAdapter, {
    baselineUserTurns: 1,
    baselineAnswerTurns: 1,
    baselineAnswerText: "OLD-ANSWER",
    settleMs: 200,
    stallTimeoutMs: 5000,
    hardTimeoutMs: 5000,
    pollIntervalMs: 50,
    now: () => virtualTime,
    sleep: async (ms) => { virtualTime += ms; },
  });
  assert.equal(res.status, "completed");
  assert.equal(res.text, "NEW-ANSWER");
});

test("resume bug: in-place rewrite (answerTurns unchanged, text changes) still completes", async () => {
  let virtualTime = 0;
  let n = 0;
  const mockCdp = { send: async () => ({ result: { value: staleState({
    answerTurns: 1,
    answerText: n++ === 0 ? "OLD-ANSWER" : "REWRITTEN-ANSWER",
  }) } }) };
  const res = await waitForCompletion(mockCdp, "s", chatgptAdapter, {
    baselineUserTurns: 1,
    baselineAnswerTurns: 1,
    baselineAnswerText: "OLD-ANSWER",
    settleMs: 200,
    stallTimeoutMs: 5000,
    hardTimeoutMs: 5000,
    pollIntervalMs: 50,
    now: () => virtualTime,
    sleep: async (ms) => { virtualTime += ms; },
  });
  assert.equal(res.status, "completed");
  assert.equal(res.text, "REWRITTEN-ANSWER");
});

test("resume bug: no auto resend - completion helpers never call submit", async () => {
  let virtualTime = 0;
  let submitCount = 0;
  const mockCdp = { send: async () => ({ result: { value: staleState() } }) };
  await waitForCompletion(mockCdp, "s", chatgptAdapter, {
    baselineUserTurns: 1,
    baselineAnswerTurns: 1,
    baselineAnswerText: "OLD-ANSWER",
    settleMs: 100,
    stallTimeoutMs: 400,
    hardTimeoutMs: 800,
    pollIntervalMs: 50,
    now: () => virtualTime,
    sleep: async (ms) => { virtualTime += ms; },
    onSubmitIntent: async () => { submitCount += 1; },
  });
  assert.equal(submitCount, 0, "waitForCompletion must never resend");
});


test("a visible provider challenge is not ignored when a stale composer remains in the DOM", () => {
  assert.equal(isChallengedState({ hasChallenge: true, title: "Just a moment", editorEmpty: true }, chatgptAdapter), true);
  assert.equal(isChallengedState({ hasChallenge: false, hasPassword: true, title: "ChatGPT", editorEmpty: true }, chatgptAdapter), false,
    "a password field alone is not a challenge signal");
});
