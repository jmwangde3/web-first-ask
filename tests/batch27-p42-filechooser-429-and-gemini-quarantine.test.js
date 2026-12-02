import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import { createProviderNetworkMonitor, isProviderNetworkUrl } from "../src/browser/provider-network-monitor.js";
import { attachFiles, prepareChatgptImageFileInput } from "../src/browser/driver.js";
import { readGeminiQuarantine } from "../src/broker/gemini-quarantine-store.js";
import { startBroker } from "../src/broker/server.js";
import { runCdpTurn } from "../src/engines/cdp-engine.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";

function createMockStream() {
  let buf = "";
  return { write(s) { buf += String(s); }, get output() { return buf; } };
}

test("P42-1: passive CDP network monitor catches first-party HTTP 429, ignores third-party hosts, and fast-stops runCdpTurn before submit", async (t) => {
  assert.equal(isProviderNetworkUrl("chatgpt", "https://chatgpt.com/backend-api/conversation"), true);
  assert.equal(isProviderNetworkUrl("gemini", "https://gemini.google.com/app"), true);
  assert.equal(isProviderNetworkUrl("chatgpt", "https://analytics.example.com/pixel"), false);

  const ws = new EventEmitter();
  const restrictions = [];
  const sentMethods = [];
  const cdp = {
    ws,
    send: async (method) => {
      sentMethods.push(method);
      if (method === "Runtime.evaluate") return { result: { value: "https://chatgpt.com/" } };
      return {};
    },
    close() {},
  };

  const monitor = createProviderNetworkMonitor({
    cdp,
    provider: "chatgpt",
    onRestriction: (info) => restrictions.push(info),
  });
  const attachRes = await monitor.attach("sess-1");
  assert.equal(attachRes.enabled, true);
  assert.ok(sentMethods.includes("Network.enable"));

  // Third-party 429 must be ignored
  ws.emit("message", JSON.stringify({
    sessionId: "sess-1",
    method: "Network.responseReceived",
    params: { requestId: "req-3p", type: "Fetch", response: { url: "https://thirdparty.example.com/api", status: 429 } },
  }));
  assert.equal(restrictions.length, 0);

  // First-party Fetch 429 triggers restriction once
  ws.emit("message", JSON.stringify({
    sessionId: "sess-1",
    method: "Network.responseReceived",
    params: { requestId: "req-1p", type: "Fetch", response: { url: "https://chatgpt.com/backend-api/f/conversation", status: 429 } },
  }));
  assert.equal(restrictions.length, 1);
  assert.equal(restrictions[0].signal, "network_http_429");
  assert.equal(restrictions[0].httpStatus, 429);
  monitor.dispose();

  // Integration with runCdpTurn: 429 emitted during waitForEditor fast-stops before typePrompt/submitTurn
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p42-net429-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const turnWs = new EventEmitter();
  let typed = 0;
  let submitted = 0;
  const turnRes = await runCdpTurn({
    provider: "chatgpt",
    prompt: "hello",
    home,
    mode: "background",
    deps: {
      recoverBrowser: async () => ({ action: "ADOPT", chrome: { pid: 100, port: 9222 } }),
      connectCdp: async () => ({
        ws: turnWs,
        send: async () => ({ result: { value: "https://chatgpt.com/" } }),
        close() {},
      }),
      driver: {
        openTab: async () => ({ targetId: "t-1", sessionId: "s-429" }),
        closeTab: async () => {},
        waitForEditor: async () => {
          turnWs.emit("message", JSON.stringify({
            sessionId: "s-429",
            method: "Network.responseReceived",
            params: { requestId: "r-429", type: "XHR", response: { url: "https://chatgpt.com/backend-api/init", status: 429 } },
          }));
          return { ready: true };
        },
        readTurnState: async () => ({
          title: "ChatGPT",
          url: "https://chatgpt.com/",
          userTurns: 0,
          answerTurns: 0,
          answerText: "",
          stopVisible: false,
          editorEmpty: true,
          loggedOut: false,
          isChallenge: false,
          pageError: null,
        }),
        typePrompt: async () => { typed += 1; return {}; },
        submitTurn: async () => { submitted += 1; return {}; },
      },
    },
  });

  assert.equal(turnRes.status, "needs_human");
  assert.equal(turnRes.reason, "provider_rate_limited");
  assert.equal(turnRes.evidence?.riskControlDetected, true);
  assert.equal(turnRes.evidence?.networkRestriction?.signal, "network_http_429");
  assert.equal(typed, 0);
  assert.equal(submitted, 0);
});

test("P42-2: ChatGPT image upload uses Page.fileChooserOpened + backendNodeId and fails closed if chooser never opens", async () => {
  const ws = new EventEmitter();
  const cdpCalls = [];
  const cdp = {
    ws,
    send: async (method, params) => {
      cdpCalls.push({ method, params });
      if (method === "Runtime.evaluate") {
        const expr = String(params?.expression || "");
        if (expr.includes("chipCount") || expr.includes("expected")) {
          return { result: { value: { present: true, chipCount: 1, chipTexts: ["sample.png"], matched: ["sample.png"], sendReady: true } } };
        }
        if (expr.includes("querySelectorAll") && !expr.includes("添加照片")) {
          return { result: { value: { count: 1, x: 120, y: 640 } } };
        }
        return { result: { value: { matchCount: 0, match: null } } };
      }
      if (method === "Input.dispatchMouseEvent" && params?.type === "mouseReleased") {
        setImmediate(() => {
          ws.emit("message", JSON.stringify({
            sessionId: "s-img",
            method: "Page.fileChooserOpened",
            params: { frameId: "frame-1", mode: "selectSingle", backendNodeId: 8877 },
          }));
        });
      }
      return {};
    },
  };

  const res = await attachFiles(cdp, "s-img", chatgptAdapter, ["/tmp/sample.png"], {
    sleep: async () => {},
  });
  assert.equal(res.uploadEvidence?.method, "Page.fileChooserOpened");
  assert.equal(res.uploadEvidence?.backendNodeId, 8877);
  const setFilesCall = cdpCalls.find((c) => c.method === "DOM.setFileInputFiles");
  assert.deepEqual(setFilesCall?.params, { files: ["/tmp/sample.png"], backendNodeId: 8877 });
  const disableCall = cdpCalls.filter((c) => c.method === "Page.setInterceptFileChooserDialog").pop();
  assert.deepEqual(disableCall?.params, { enabled: false });

  // Fail closed when chooser never fires
  const silentWs = new EventEmitter();
  const silentCdp = {
    ws: silentWs,
    send: async (method, params) => {
      if (method === "Runtime.evaluate") {
        const expr = String(params?.expression || "");
        if (!expr.includes("添加照片")) return { result: { value: { count: 1, x: 120, y: 640 } } };
        return { result: { value: { matchCount: 0, match: null } } };
      }
      return {};
    },
  };
  await assert.rejects(
    () => prepareChatgptImageFileInput(silentCdp, "s-img2", chatgptAdapter, ["/tmp/sample.png"], {
      sleep: async () => {},
      chooserTimeoutMs: 30,
      menuWaitMs: 20,
      menuPollIntervalMs: 10,
    }),
    (err) => err?.code === "ATTACH_UPLOAD_FAILED",
  );
});

test("P42-3: independent Gemini quarantine survives global reset-risk-halt and clears only via reset-gemini-quarantine", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p42-gq-"));
  let calls = 0;
  const broker = await startBroker({
    home,
    maxPerProvider: 1,
    maxTotal: 2,
    runner: {
      run: async (turn) => {
        calls += 1;
        if (calls === 1) {
          return {
            status: "needs_human",
            text: "",
            reason: "account_restricted",
            evidence: { title: "查看服务使用限制", url: "https://myaccount.google.com/restrictions/280" },
          };
        }
        return { status: "completed", text: `ok-${turn.provider}` };
      },
    },
  });
  t.after(async () => {
    await broker.close();
    await rm(home, { recursive: true, force: true });
  });

  const headers = { "content-type": "application/json", "x-wfa-token": broker.token, connection: "close" };
  const r1 = await fetch(`${broker.url}/turns`, {
    method: "POST",
    headers,
    body: JSON.stringify({ provider: "gemini", prompt: "trigger restriction" }),
  });
  assert.equal(r1.status, 202);
  const t1 = await r1.json();

  // Wait for turn 1 to settle and quarantine to persist
  for (let i = 0; i < 50; i += 1) {
    const st = await (await fetch(`${broker.url}/status`, { headers })).json();
    if (st.geminiQuarantine && !st.geminiQuarantine.pending) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  const qFile = await readGeminiQuarantine(home);
  assert.equal(qFile?.provider, "gemini");
  assert.equal(qFile?.reason, "account_restricted");

  // Clear GLOBAL risk halt -> ChatGPT resumes, but Gemini MUST remain quarantined!
  const resetGlobal = await runCdpCommand(["reset-risk-halt", "--json"], {
    home,
    stdout: createMockStream(),
    stderr: createMockStream(),
    discoverBroker: async () => ({ host: "127.0.0.1", port: broker.port, token: broker.token }),
  });
  assert.equal(resetGlobal.code, 0);

  const rChatgpt = await fetch(`${broker.url}/turns`, {
    method: "POST",
    headers,
    body: JSON.stringify({ provider: "chatgpt", prompt: "chatgpt should run" }),
  });
  assert.equal(rChatgpt.status, 202);

  const rGeminiBlocked = await fetch(`${broker.url}/turns`, {
    method: "POST",
    headers,
    body: JSON.stringify({ provider: "gemini", prompt: "gemini still quarantined" }),
  });
  assert.equal(rGeminiBlocked.status, 423);
  const jGemini = await rGeminiBlocked.json();
  assert.equal(jGemini.code, "GEMINI_QUARANTINED");

  // CLI open --provider gemini is also blocked while quarantined
  const openRes = await runCdpCommand(["open", "--provider", "gemini", "--json"], {
    home,
    stdout: createMockStream(),
    stderr: createMockStream(),
  });
  assert.equal(openRes.code, 1);

  // Explicit reset-gemini-quarantine clears both disk and live broker
  const resetGqOut = createMockStream();
  const resetGq = await runCdpCommand(["reset-gemini-quarantine", "--json"], {
    home,
    stdout: resetGqOut,
    stderr: createMockStream(),
    discoverBroker: async () => ({ host: "127.0.0.1", port: broker.port, token: broker.token }),
  });
  assert.equal(resetGq.code, 0);
  assert.equal(JSON.parse(resetGqOut.output).brokerCleared, true);
  assert.equal(await readGeminiQuarantine(home), null);

  const rGeminiAfter = await fetch(`${broker.url}/turns`, {
    method: "POST",
    headers,
    body: JSON.stringify({ provider: "gemini", prompt: "after explicit quarantine reset" }),
  });
  assert.equal(rGeminiAfter.status, 202);
});
