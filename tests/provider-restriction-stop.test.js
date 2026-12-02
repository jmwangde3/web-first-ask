import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { classifyProviderRestriction, providerRestrictionFromResult } from "../src/provider-restrictions.js";
import { startBroker } from "../src/broker/server.js";
import {
  acknowledgeProviderRestriction,
  createTurn as remoteCreateTurn,
  discoverBroker,
  getTurn,
  releaseGeminiQuarantine,
} from "../src/broker/client.js";
import { getProviderStopPath, readProviderStop, writeProviderStop } from "../src/broker/provider-stop-store.js";
import { getGeminiQuarantinePath, readGeminiQuarantine, writeGeminiQuarantine } from "../src/broker/gemini-quarantine-store.js";
import { runBrokerCommand } from "../src/broker/cli.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { readConversation } from "../src/engines/cdp-read.js";
import { readTurnState, waitForCompletion, waitForEditor } from "../src/browser/driver.js";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import { performSessionCleanup, runCdpFanout, retryFanoutProvider, runCdpTurn } from "../src/engines/cdp-engine.js";

const tempHome = () => mkdtemp(path.join(os.tmpdir(), "wfa-provider-stop-"));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function eventually(fn, limitMs = 4000) {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await delay(10);
  }
  assert.fail("Condition was not met");
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

test("provider restriction classifier detects account limits, 429, verification and security challenges, but not normal refusals or UI consent", () => {
  const geminiLimit = classifyProviderRestriction({
    title: "查看服务使用限制",
    url: "https://myaccount.google.com/restrictions/280?continue=https://gemini.google.com/app",
    text: "您对某项服务或功能的使用权限已受到限制。此账号似乎曾试图绕过或规避滥用行为防范措施。整项服务完全无法使用。",
  });
  assert.equal(geminiLimit.category, "account_restriction");
  assert.equal(geminiLimit.reason, "account_restricted");
  assert.equal(classifyProviderRestriction({ text: "You have reached your current usage limit." }).category, "usage_limit");
  assert.equal(classifyProviderRestriction({ reason: "provider_rate_limited" }).category, "rate_limit");
  assert.equal(classifyProviderRestriction({ reason: "UsageLimitExceededError" }).category, "usage_limit");
  assert.equal(classifyProviderRestriction({ reason: "IP_TEMPORARILY_BLOCKED" }).category, "access_restriction");
  assert.equal(classifyProviderRestriction({ title: "Just a moment", hasChallenge: true }).reason, "human_verification_required");
  assert.equal(classifyProviderRestriction({}), null,
    "an ordinary signed-out session is an authentication issue, not a risk-control event");
  assert.equal(classifyProviderRestriction({ reason: "two_factor_required" }).category, "authentication_required");
  assert.equal(classifyProviderRestriction({ text: "Please complete two-step verification to continue." }).category, "security_restriction");
  assert.equal(providerRestrictionFromResult({ status: "needs_human", reason: "login_required" }), null);
  assert.equal(classifyProviderRestriction({ text: "I cannot help with that request." }), null);
  assert.equal(classifyProviderRestriction({ text: "Connect to Workspace to use this extension." }), null);
  assert.equal(classifyProviderRestriction({ title: "Sign in - Google Accounts", url: "https://accounts.google.com/ServiceLogin", text: "Enter your password" }), null);
  assert.equal(classifyProviderRestriction({ reason: "conversation_invalidated", text: "Conversation not found" }), null);
  assert.equal(providerRestrictionFromResult({ status: "needs_human", reason: "provider_waiting_for_input" }), null);
});

test("waitForEditor detects a provider account restriction before waiting for a composer and preserves the page", async () => {
  const calls = [];
  const cdp = {
    send: async (method, params, sessionId) => {
      calls.push({ method, params, sessionId });
      if (method === "Runtime.evaluate") {
        return { result: { value: {
          found: false,
          title: "查看服务使用限制",
          url: "https://myaccount.google.com/restrictions/280?continue=https://gemini.google.com/app",
          bodyText: "您对某项服务或功能的使用权限已受到限制。整项服务完全无法使用。",
          bodyLength: 40,
          hasPassword: false,
        } } };
      }
      return {};
    },
  };
  await assert.rejects(waitForEditor(cdp, "session-g", geminiAdapter, { timeoutMs: 1000 }), (error) => {
    assert.equal(error.code, "PROVIDER_RESTRICTION_DETECTED");
    assert.equal(error.details.providerRestriction.category, "account_restriction");
    assert.equal(error.details.provider, "gemini");
    return true;
  });
  assert.equal(calls.some((call) => call.method === "Page.navigate"), false);
});

test("waitForEditor checks provider restriction alerts even when the composer exists", async () => {
  const cdp = {
    send: async (method) => method === "Runtime.evaluate"
      ? { result: { value: {
          found: true, title: "ChatGPT", url: "https://chatgpt.com/",
          bodyText: "", alertText: "Your account has been temporarily restricted due to unusual activity.",
          bodyLength: 0, hasPassword: false,
        } } }
      : {},
  };
  await assert.rejects(waitForEditor(cdp, "session-alert", chatgptAdapter, { timeoutMs: 1000 }), (error) => {
    assert.equal(error.code, "PROVIDER_RESTRICTION_DETECTED");
    assert.equal(error.details.providerRestriction.category, "account_restriction");
    return true;
  });
});

test("waitForEditor ignores restriction keywords found only in old conversation text", async () => {
  const cdp = {
    send: async (method) => method === "Runtime.evaluate"
      ? { result: { value: {
          found: false,
          title: "ChatGPT",
          url: "https://chatgpt.com/c/existing-conversation",
          bodyText: "Earlier assistant answer: rate limit means a request quota; CAPTCHA is a verification widget.",
          alertText: "",
          bodyLength: 110,
          hasPassword: false,
          loggedOut: false,
        } } }
      : {},
  };
  await assert.rejects(
    waitForEditor(cdp, "session-history", chatgptAdapter, {
      timeoutMs: 15,
      pollIntervalMs: 2,
    }),
    (error) => {
      assert.equal(error.code, "EDITOR_NOT_FOUND");
      assert.equal(error.code === "PROVIDER_RESTRICTION_DETECTED", false);
      return true;
    },
  );
});

test("readTurnState detects the recorded Gemini /restrictions/280 URL even without an alert banner", async () => {
  const cdp = {
    send: async (method) => method === "Runtime.evaluate"
      ? { result: { value: {
          userTurns: 0, answerTurns: 0, answerText: "", answerActionsVisible: false,
          stopVisible: false, editorEmpty: null, title: "Review service restriction",
          hasChallenge: false, hasPassword: false, loggedOut: false,
          signedIn: false, signedOut: false,
          url: "https://myaccount.google.com/restrictions/280?continue=https://gemini.google.com/app",
          pageError: null,
        } } }
      : {},
  };
  const state = await readTurnState(cdp, "session-g", geminiAdapter);
  assert.equal(state.providerRestriction.category, "account_restriction");
  assert.equal(state.providerRestriction.reason, "account_restricted");
  assert.equal(state.url, "https://myaccount.google.com/restrictions/280?continue=https://gemini.google.com/app");
});

test("identity and two-factor challenge titles trigger the stop even when a stale composer or login control exists", async () => {
  const cdp = {
    send: async (method) => method === "Runtime.evaluate"
      ? { result: { value: {
          found: true,
          title: "Verify it's you",
          url: "https://accounts.google.com/signin/v2/challenge",
          hasPassword: true,
          loggedOut: true,
          bodyLength: 180,
          bodyText: "Complete two-step verification to continue.",
          alertText: "Confirm your identity before continuing.",
        } } }
      : {},
  };
  await assert.rejects(
    waitForEditor(cdp, "session-1", geminiAdapter, { timeoutMs: 100, pollIntervalMs: 1 }),
    (error) => error.code === "PROVIDER_RESTRICTION_DETECTED" &&
      error.details.providerRestriction.category === "security_restriction",
  );
});

test("ordinary password sign-in pages remain login_required and do not trigger the global risk stop", async () => {
  const cdp = {
    send: async (method) => method === "Runtime.evaluate"
      ? { result: { value: {
          found: false,
          title: "Sign in - Google Accounts",
          url: "https://accounts.google.com/ServiceLogin",
          hasPassword: true,
          loggedOut: true,
          bodyText: "Enter your password",
          alertText: "",
          bodyLength: 20,
        } } }
      : {},
  };
  await assert.rejects(waitForEditor(cdp, "session-login", geminiAdapter, { timeoutMs: 1000 }), (error) => {
    assert.equal(error.code, "LOGIN_REQUIRED");
    assert.equal(providerRestrictionFromResult({ status: "needs_human", reason: "login_required" }), null);
    return true;
  });
});

test("readTurnState and waitForCompletion report a provider restriction without parking or continuing", async () => {
  const calls = [];
  const rawState = {
    userTurns: 1, answerTurns: 0, answerText: "", answerActionsVisible: false,
    pendingCount: 1, modelTextChars: 0, stopVisible: true, editorEmpty: true,
    title: "ChatGPT", hasChallenge: false, loggedOut: false,
    pageError: { reason: "provider_rate_limited", message: "HTTP 429: too many requests" },
  };
  const cdp = {
    send: async (method) => {
      calls.push(method);
      if (method === "Runtime.evaluate") return { result: { value: JSON.stringify(rawState) } };
      return {};
    },
  };
  const state = await readTurnState(cdp, "session-c", chatgptAdapter);
  assert.equal(state.providerRestriction.category, "rate_limit");
  assert.equal(state.url, null);
  const result = await waitForCompletion(cdp, "session-c", chatgptAdapter, {
    baselineUserTurns: 0, baselineAnswerTurns: 0, hardTimeoutMs: 1000,
  });
  assert.equal(result.status, "needs_human");
  assert.equal(result.reason, "provider_rate_limited");
  assert.equal(result.evidence.providerRestriction.category, "rate_limit");
  assert.equal(calls.includes("Page.navigate"), false);
});

test("providerStop is not published before its durable write, while the pending latch already rejects new work", async (t) => {
  const home = await tempHome();
  let server;
  const writeStarted = deferred();
  const releaseWrite = deferred();
  t.after(async () => {
    releaseWrite.resolve();
    await server?.close().catch(() => {});
    await rm(home, { recursive: true, force: true });
  });
  server = await startBroker({
    home,
    mode: "tray",
    deps: {
      providerStopStore: {
        readProviderStop: async () => null,
        writeProviderStop: async (targetHome, event) => {
          writeStarted.resolve();
          await releaseWrite.promise;
          return writeProviderStop(targetHome, event);
        },
      },
    },
    runner: {
      async run() {
        return { status: "needs_human", reason: "provider_rate_limited", evidence: { message: "HTTP 429" } };
      },
    },
  });
  const record = await discoverBroker(home);
  const trigger = await remoteCreateTurn(record, { provider: "gemini", prompt: "trigger stop" });
  await writeStarted.promise;

  const pendingStatus = await fetch(`${server.url}/status`, { headers: { "x-wfa-token": server.token } }).then((res) => res.json());
  assert.equal(pendingStatus.providerStop, null, "durable stop must not be published early");
  assert.equal(pendingStatus.providerStopPending.reason, "provider_rate_limited");
  await assert.rejects(readFile(getProviderStopPath(home), "utf8"), { code: "ENOENT" });
  const blocked = await remoteCreateTurn(record, { provider: "chatgpt", prompt: "must be blocked while writing" });
  assert.equal(blocked.status, 423);
  assert.equal(blocked.json.code, "PROVIDER_RESTRICTION_HALT");

  let recoveryCalls = 0;
  await assert.rejects(readConversation({
    home, url: "https://chatgpt.com/c/pending-stop",
    deps: { recoverBrowser: async () => { recoveryCalls++; throw new Error("must not recover"); } },
  }), { code: "PROVIDER_RESTRICTION_HALT" });
  assert.equal(recoveryCalls, 0, "pending stop blocks direct read before any browser interaction");

  releaseWrite.resolve();
  const persistedStatus = await eventually(async () => {
    const status = await fetch(`${server.url}/status`, { headers: { "x-wfa-token": server.token } }).then((res) => res.json());
    return status.providerStop ? status : null;
  });
  assert.equal(persistedStatus.providerStop.reason, "provider_rate_limited");
  assert.equal(persistedStatus.providerStopPending, null);
  assert.ok(await readFile(getProviderStopPath(home), "utf8"));
  const triggerTurn = await getTurn(record, trigger.json.id);
  assert.equal(triggerTurn.json.state, "needs_human");
});

test("broker globally halts active and queued turns, persists the stop, rejects new work, and resumes only after explicit acknowledgement", async (t) => {
  const home = await tempHome();
  let server;
  const activeStarted = deferred();
  const riskStarted = deferred();
  const releaseRisk = deferred();
  const runs = [];
  const runner = {
    async run(turn, signal) {
      runs.push(turn.prompt);
      if (turn.prompt === "active-chatgpt") {
        activeStarted.resolve();
        return await new Promise((resolve) => {
          if (signal.aborted) return resolve({ status: "failed", reason: "cancelled" });
          signal.addEventListener("abort", () => resolve({ status: "failed", reason: "cancelled" }), { once: true });
        });
      }
      if (turn.prompt === "risk-gemini") {
        riskStarted.resolve();
        await releaseRisk.promise;
        return {
          status: "needs_human",
          reason: "provider_rate_limited",
          evidence: { message: "HTTP 429: too many requests" },
        };
      }
      return { status: "completed", text: "unexpected queued run" };
    },
    cancel() {},
  };
  t.after(async () => {
    await server?.close().catch(() => {});
    await rm(home, { recursive: true, force: true });
  });

  server = await startBroker({ home, mode: "tray", maxTotal: 2, maxPerProvider: 2, runner });
  let record = await discoverBroker(home);
  const active = await remoteCreateTurn(record, { provider: "chatgpt", prompt: "active-chatgpt" });
  await activeStarted.promise;
  const risk = await remoteCreateTurn(record, { provider: "gemini", prompt: "risk-gemini" });
  await riskStarted.promise;
  const queued = await remoteCreateTurn(record, { provider: "claude", prompt: "queued-claude" });
  assert.equal(queued.json.state, "queued");
  releaseRisk.resolve();

  const stopStatus = await eventually(async () => {
    const status = await fetch(`${server.url}/status`, { headers: { "x-wfa-token": server.token } });
    const body = await status.json();
    return body.providerStop ? body : null;
  });
  assert.equal(stopStatus.providerStop.provider, "gemini");
  assert.equal(stopStatus.providerStop.reason, "provider_rate_limited");
  assert.equal(stopStatus.providerStopPending, null);
  assert.ok(await readFile(getProviderStopPath(home), "utf8"), "published providerStop must already be durable");
  const settledTurns = await eventually(async () => {
    const riskTurn = (await getTurn(record, risk.json.id)).json;
    const activeTurn = (await getTurn(record, active.json.id)).json;
    const queuedTurn = (await getTurn(record, queued.json.id)).json;
    return riskTurn.state === "needs_human" && activeTurn.state === "needs_human" && queuedTurn.state === "failed"
      ? { riskTurn, activeTurn, queuedTurn }
      : null;
  });
  const { riskTurn, activeTurn, queuedTurn } = settledTurns;
  assert.equal(riskTurn.state, "needs_human");
  assert.equal(activeTurn.state, "needs_human");
  assert.equal(activeTurn.reason, "provider_restriction_halt");
  assert.equal(queuedTurn.state, "failed");
  assert.equal(queuedTurn.reason, "provider_restriction_halt");
  assert.deepEqual(runs.sort(), ["active-chatgpt", "risk-gemini"].sort(), "queued provider work must never start");
  assert.ok(await readFile(getProviderStopPath(home), "utf8"));

  const rejected = await remoteCreateTurn(record, { provider: "chatgpt", prompt: "must-not-run" });
  assert.equal(rejected.status, 423);
  assert.equal(rejected.json.code, "PROVIDER_RESTRICTION_HALT");

  await server.close();
  server = await startBroker({ home, mode: "tray", runner: { run: async () => ({ status: "completed", text: "after ack" }) } });
  record = await discoverBroker(home);
  const restoredStatus = await fetch(`${server.url}/status`, { headers: { "x-wfa-token": server.token } }).then((res) => res.json());
  assert.equal(restoredStatus.providerStop.provider, "gemini", "stop latch survives broker restart");
  const stillRejected = await remoteCreateTurn(record, { provider: "claude", prompt: "still-stopped" });
  assert.equal(stillRejected.status, 423);

  const ack = await acknowledgeProviderRestriction(record);
  assert.equal(ack.status, 200);
  assert.equal(ack.json.cleared, true);
  const resumed = await remoteCreateTurn(record, { provider: "chatgpt", prompt: "after-ack" });
  assert.equal(resumed.status, 202);
  const completed = await eventually(async () => {
    const turn = await getTurn(record, resumed.json.id);
    return turn.json.state === "completed" ? turn.json : null;
  });
  assert.equal(completed.text, "after ack");
});

test("direct provider-page commands consult a live broker latch when stop-file persistence fails", async (t) => {
  const home = await tempHome();
  let server;
  t.after(async () => {
    await server?.close().catch(() => {});
    await rm(home, { recursive: true, force: true });
  });
  const providerStopStore = {
    readProviderStop: async () => null,
    writeProviderStop: async () => { throw Object.assign(new Error("simulated disk failure"), { code: "EIO" }); },
    clearProviderStop: async () => {},
  };
  server = await startBroker({
    home,
    mode: "tray",
    deps: { providerStopStore },
    runner: {
      run: async () => ({
        status: "needs_human",
        reason: "provider_rate_limited",
        evidence: { providerRestriction: { category: "rate_limit", reason: "provider_rate_limited", signal: "network_http_429" } },
      }),
    },
  });
  const record = await discoverBroker(home);
  const turn = await remoteCreateTurn(record, { provider: "chatgpt", prompt: "trigger-memory-latch" });
  await eventually(async () => {
    const status = await fetch(`${server.url}/status`, { headers: { "x-wfa-token": server.token } }).then((response) => response.json());
    return status.providerStop?.persistenceError ? status : null;
  });
  assert.equal(await readProviderStop(home), null, "the simulated disk failure leaves no persisted stop file");

  let recoveryCalls = 0;
  const result = await runCdpCommand(["login", "--provider", "chatgpt"], {
    home,
    stdout: { write() { return true; } },
    stderr: { write() { return true; } },
    recoverBrowser: async () => { recoveryCalls += 1; throw new Error("must not recover"); },
  });
  assert.equal(result.code, 1);
  assert.equal(result.error?.code, "PROVIDER_RESTRICTION_HALT");
  assert.equal(recoveryCalls, 0, "the in-memory broker latch prevents a direct page-operation bypass");
  await assert.rejects(
    readConversation({
      home,
      url: "https://chatgpt.com/c/memory-stop",
      deps: { recoverBrowser: async () => { recoveryCalls += 1; throw new Error("must not recover"); } },
    }),
    (error) => error.code === "PROVIDER_RESTRICTION_HALT",
  );
  assert.equal(recoveryCalls, 0, "read-only page inspection also consults the live broker latch");
  assert.equal((await getTurn(record, turn.json.id)).json.state, "needs_human");
});

test("broker CLI reports a persisted stop while offline and requires explicit acknowledgement", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeProviderStop(home, {
    provider: "gemini", triggerTurnId: "turn-risk", reason: "provider_restriction_detected",
    category: "usage_limit", signal: "usage_limit_text", detectedAt: new Date().toISOString(),
    message: "Usage limit reached",
  });
  const stdout = { value: "", write(text) { this.value += text; return true; } };
  const stderr = { value: "", write(text) { this.value += text; return true; } };
  const status = await runBrokerCommand(["status", "--json"], { home, stdout, stderr, discoverBroker: async () => null });
  assert.equal(status.code, 0);
  assert.equal(JSON.parse(stdout.value).providerStop.provider, "gemini");

  const ackOut = { value: "", write(text) { this.value += text; return true; } };
  const ackErr = { value: "", write(text) { this.value += text; return true; } };
  const ack = await runBrokerCommand(["acknowledge-restriction", "--json"], {
    home, stdout: ackOut, stderr: ackErr,
    ensureBroker: async () => ({ host: "127.0.0.1", port: 12345, token: "test" }),
    acknowledgeProviderRestriction: async () => ({ status: 200, json: { cleared: true } }),
  });
  assert.equal(ack.code, 0);
  assert.equal(JSON.parse(ackOut.value).cleared, true);

  const quarantineOnlyHome = await tempHome();
  t.after(() => rm(quarantineOnlyHome, { recursive: true, force: true }));
  await writeGeminiQuarantine(quarantineOnlyHome, {
    triggerTurnId: "gemini-account-restriction",
    reason: "account_restricted",
    category: "account_restriction",
    signal: "account_restriction_text",
    detectedAt: new Date().toISOString(),
    globalStopPending: true,
  });
  const quarantineStatusOut = { value: "", write(text) { this.value += text; return true; } };
  await runBrokerCommand(["status", "--json"], {
    home: quarantineOnlyHome,
    stdout: quarantineStatusOut,
    stderr: { write() { return true; } },
    discoverBroker: async () => null,
  });
  const quarantineStatus = JSON.parse(quarantineStatusOut.value);
  assert.equal(quarantineStatus.providerStop.provider, "gemini",
    "offline status reconstructs the pending global latch from Gemini quarantine if the stop file is absent");
  assert.equal(quarantineStatus.geminiQuarantine.globalStopPending, true);
});

test("direct fan-out aborts all in-flight providers and does not start remaining providers after a restriction", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const allStarted = deferred();
  const started = new Set();
  const runTurn = async ({ provider, signal }) => {
    started.add(provider);
    if (started.size === 3) allStarted.resolve();
    if (provider === "gemini") {
      await allStarted.promise;
      return { id: "gemini-risk", status: "needs_human", reason: "provider_rate_limited", evidence: { message: "429 too many requests" } };
    }
    return await new Promise((resolve) => {
      if (signal.aborted) return resolve({ status: "failed", reason: "cancelled" });
      signal.addEventListener("abort", () => resolve({ status: "failed", reason: "cancelled" }), { once: true });
    });
  };
  const fanout = await runCdpFanout({
    providers: ["chatgpt", "gemini", "claude"], prompt: "risk stop test", home, runTurn,
  });
  assert.equal(fanout.providerStop.provider, "gemini");
  assert.deepEqual(new Set(fanout.results.map((item) => item.status)), new Set(["needs_human"]));
  assert.equal(fanout.results.find((item) => item.provider === "chatgpt").reason, "provider_restriction_halt");
  assert.equal(fanout.results.find((item) => item.provider === "claude").reason, "provider_restriction_halt");
  assert.equal(fanout.results.find((item) => item.provider === "gemini").reason, "provider_rate_limited");
  const record = JSON.parse(await readFile(path.join(fanout.runDir, "fanout.json"), "utf8"));
  assert.equal(record.providerStop.provider, "gemini");
  await assert.rejects(retryFanoutProvider({
    runDir: fanout.runDir, provider: "chatgpt", prompt: "risk stop test", home,
    runTurn: async () => ({ status: "completed" }),
  }), { code: "FANOUT_PROVIDER_RESTRICTION_HALT" });
});

test("automatic one-off cleanup preserves a provider page when its CDP Network monitor sees HTTP 429", async (t) => {
  const home = await tempHome();
  const ws = new (await import("node:events")).EventEmitter();
  const closedTargets = [];
  let deletedMarks = 0;
  const cdp = {
    async send(method, params = {}) {
      if (method === "Target.closeTarget") closedTargets.push(params.targetId);
      return {};
    },
  };
  t.after(() => rm(home, { recursive: true, force: true }));
  const result = await performSessionCleanup({
    driver: {
      openTab: async (_cdp, _url, options) => {
        const tab = { targetId: "cleanup-restriction-tab", sessionId: "cleanup-restriction-session" };
        await options.onAttached(tab);
        ws.emit("message", { data: JSON.stringify({
          method: "Network.responseReceived",
          sessionId: tab.sessionId,
          params: {
            requestId: "cleanup-429", type: "Fetch",
            response: { url: "https://chatgpt.com/backend-api/conversation", status: 429 },
          },
        }) });
        return tab;
      },
      readTurnState: async () => ({ title: "ChatGPT", loggedOut: false }),
    },
    cdp: { ...cdp, ws },
    adapter: chatgptAdapter,
    cleanupTargetUrl: "https://chatgpt.com/c/cleanup-test",
    home,
    provider: "chatgpt",
    conversationId: "cleanup-test",
    conversationStore: { markDeleted: async () => { deletedMarks += 1; } },
    reportError: async () => {},
    signal: new AbortController().signal,
  });
  assert.equal(result.status, "needs_human");
  assert.equal(result.providerRestriction.reason, "provider_rate_limited");
  assert.equal(result.networkMonitor.enabled, true);
  assert.deepEqual(closedTargets, [], "the restricted cleanup tab must remain open");
  assert.equal(deletedMarks, 0, "a restriction must not be treated as a successful/failed delete");
});

test("runCdpTurn preserves a provider restriction page even before prompt submission", async (t) => {
  const home = await tempHome();
  const closedTargets = [];
  const cdp = {
    async send(method, params = {}) {
      if (method === "Target.closeTarget") closedTargets.push(params.targetId);
      return {};
    },
    close() {},
  };
  t.after(() => rm(home, { recursive: true, force: true }));
  const result = await runCdpTurn({
    provider: "chatgpt", prompt: "must not submit", home,
    deps: {
      skipTurnLock: true,
      enforceCooldown: async () => {},
      recordLastTurn: async () => {},
      recoverBrowser: async () => ({ action: "ADOPT", chrome: { pid: 1, port: 9222 } }),
      connectCdp: async () => cdp,
      driver: {
        openTab: async () => ({ targetId: "restricted-tab", sessionId: "restricted-session" }),
        waitForEditor: async () => {
          const error = new Error("Provider account restriction fixture");
          error.code = "PROVIDER_RESTRICTION_DETECTED";
          error.details = { providerRestriction: { category: "account_restriction", reason: "account_restricted", signal: "fixture" } };
          throw error;
        },
      },
    },
  });
  assert.equal(result.status, "needs_human");
  assert.equal(result.reason, "account_restricted");
  assert.deepEqual(closedTargets, [], "the restricted provider tab remains open for inspection");
});

test("runCdpTurn checks for a DOM restriction after typing and before dispatching submit", async (t) => {
  const home = await tempHome();
  const closedTargets = [];
  let stateReads = 0;
  let submitCalls = 0;
  const cdp = {
    async send(method, params = {}) {
      if (method === "Target.closeTarget") closedTargets.push(params.targetId);
      return {};
    },
    close() {},
  };
  t.after(() => rm(home, { recursive: true, force: true }));
  const result = await runCdpTurn({
    provider: "chatgpt", prompt: "must not submit after restriction", home,
    deps: {
      skipTurnLock: true,
      enforceCooldown: async () => {},
      recordLastTurn: async () => {},
      pace: async () => {},
      withSendSlot: async (_provider, submit) => submit(),
      onSendIntent: async () => {},
      onSendAborted: async () => {},
      recoverBrowser: async () => ({ action: "ADOPT", chrome: { pid: 1, port: 9222 } }),
      connectCdp: async () => cdp,
      driver: {
        openTab: async () => ({ targetId: "dom-risk-tab", sessionId: "dom-risk-session" }),
        waitForEditor: async () => true,
        waitForComposerReady: async () => ({ ok: true }),
        readTurnState: async () => {
          stateReads += 1;
          if (stateReads === 1) return {
            userTurns: 0, answerTurns: 0, answerText: "", editorEmpty: true,
            title: "ChatGPT", url: "https://chatgpt.com/", loggedOut: false,
          };
          return {
            userTurns: 0, answerTurns: 0, answerText: "", editorEmpty: true,
            title: "ChatGPT", url: "https://chatgpt.com/", loggedOut: false,
            pageError: { reason: "provider_error", message: "Your account has been temporarily restricted." },
            providerRestriction: { category: "account_restriction", reason: "account_restricted", signal: "fixture" },
          };
        },
        typePrompt: async () => ({ typedChars: 30, replacedChars: 0 }),
        submitTurn: async () => { submitCalls += 1; return { submittedAt: Date.now() }; },
      },
    },
  });
  assert.equal(result.status, "needs_human");
  assert.equal(result.reason, "account_restricted");
  assert.equal(submitCalls, 0, "the restriction is found before any submit event");
  assert.deepEqual(closedTargets, [], "the restricted provider tab remains open");
});

test("runCdpTurn turns a first-party CDP HTTP 429 into a preserved provider stop", async (t) => {
  const home = await tempHome();
  const ws = new (await import("node:events")).EventEmitter();
  const closedTargets = [];
  const cdp = {
    ws,
    async send(method, params = {}) {
      if (method === "Target.closeTarget") closedTargets.push(params.targetId);
      return {};
    },
    close() {},
  };
  t.after(() => rm(home, { recursive: true, force: true }));
  const result = await runCdpTurn({
    provider: "gemini", prompt: "must stop on 429", home,
    deps: {
      skipTurnLock: true,
      enforceCooldown: async () => {},
      recordLastTurn: async () => {},
      recoverBrowser: async () => ({ action: "ADOPT", chrome: { pid: 1, port: 9222 } }),
      connectCdp: async () => cdp,
      driver: {
        openTab: async () => ({ targetId: "rate-limited-tab", sessionId: "rate-limited-session" }),
        waitForEditor: async () => {
          ws.emit("message", { data: JSON.stringify({
            method: "Network.responseReceived",
            sessionId: "rate-limited-session",
            params: {
              requestId: "429-request", type: "Fetch",
              response: { url: "https://gemini.google.com/_/BardChatUi/data", status: 429 },
            },
          }) });
          return true;
        },
      },
    },
  });
  assert.equal(result.status, "needs_human");
  assert.equal(result.reason, "provider_rate_limited");
  assert.equal(result.evidence.providerRestriction.signal, "network_http_429");
  assert.deepEqual(closedTargets, [], "a network-triggered restriction must preserve its tab");
});

test("runCdpTurn retains the last current-turn partial answer when a Network 429 interrupts streaming", async (t) => {
  const home = await tempHome();
  const ws = new (await import("node:events")).EventEmitter();
  const closedTargets = [];
  const cdp = {
    ws,
    async send(method, params = {}) {
      if (method === "Target.closeTarget") closedTargets.push(params.targetId);
      return {};
    },
    close() {},
  };
  t.after(() => rm(home, { recursive: true, force: true }));
  const result = await runCdpTurn({
    provider: "chatgpt", prompt: "stream this", home,
    deps: {
      skipTurnLock: true,
      enforceCooldown: async () => {},
      recordLastTurn: async () => {},
      pace: async () => {},
      withSendSlot: async (_provider, submit) => submit(),
      onSendIntent: async () => {},
      onSendAborted: async () => {},
      recoverBrowser: async () => ({ action: "ADOPT", chrome: { pid: 1, port: 9222 } }),
      connectCdp: async () => cdp,
      driver: {
        openTab: async () => ({ targetId: "stream-risk-tab", sessionId: "stream-risk-session" }),
        waitForEditor: async () => true,
        waitForComposerReady: async () => ({ ok: true }),
        readTurnState: async () => ({
          userTurns: 0, answerTurns: 0, answerText: "", editorEmpty: true,
          title: "ChatGPT", url: "https://chatgpt.com/", loggedOut: false,
        }),
        typePrompt: async () => ({ typedChars: 11, replacedChars: 0 }),
        submitTurn: async () => ({ submittedAt: 123456789 }),
        waitForCompletion: async (_cdp, _sessionId, _adapter, options) => {
          options.onState({
            userTurns: 1, answerTurns: 1, answerText: "partial answer before limit",
            editorEmpty: false, title: "ChatGPT", url: "https://chatgpt.com/",
          });
          ws.emit("message", { data: JSON.stringify({
            method: "Network.responseReceived",
            sessionId: "stream-risk-session",
            params: {
              requestId: "stream-429", type: "Fetch",
              response: { url: "https://chatgpt.com/backend-api/conversation", status: 429 },
            },
          }) });
          await new Promise((resolve, reject) => {
            options.signal.addEventListener("abort", () => {
              const error = new Error("Operation cancelled");
              error.code = "CANCELLED";
              reject(error);
            }, { once: true });
            if (options.signal.aborted) {
              const error = new Error("Operation cancelled");
              error.code = "CANCELLED";
              reject(error);
            }
          });
        },
      },
    },
  });
  assert.equal(result.status, "needs_human");
  assert.equal(result.reason, "provider_rate_limited");
  assert.equal(result.text, "partial answer before limit");
  assert.equal(result.sendCommittedAt, 123456789);
  assert.equal(result.evidence.partialAnswerChars, "partial answer before limit".length);
  assert.deepEqual(closedTargets, [], "the provider page remains open for inspection");
});

test("runCdpTurn does not mislabel the previous answer as partial output after a new turn is submitted", async (t) => {
  const home = await tempHome();
  const ws = new (await import("node:events")).EventEmitter();
  const cdp = { ws, async send() { return {}; }, close() {} };
  t.after(() => rm(home, { recursive: true, force: true }));
  const previousAnswer = "answer from the previous turn";
  const result = await runCdpTurn({
    provider: "chatgpt", prompt: "new turn", home,
    deps: {
      skipTurnLock: true,
      enforceCooldown: async () => {},
      recordLastTurn: async () => {},
      pace: async () => {},
      withSendSlot: async (_provider, submit) => submit(),
      onSendIntent: async () => {},
      onSendAborted: async () => {},
      recoverBrowser: async () => ({ action: "ADOPT", chrome: { pid: 1, port: 9222 } }),
      connectCdp: async () => cdp,
      driver: {
        openTab: async () => ({ targetId: "stale-answer-tab", sessionId: "stale-answer-session" }),
        waitForEditor: async () => true,
        waitForComposerReady: async () => ({ ok: true }),
        readTurnState: async () => ({
          userTurns: 0, answerTurns: 1, answerText: previousAnswer, editorEmpty: true,
          title: "ChatGPT", url: "https://chatgpt.com/", loggedOut: false,
        }),
        typePrompt: async () => ({ typedChars: 8, replacedChars: 0 }),
        submitTurn: async () => ({ submittedAt: 123456789 }),
        waitForCompletion: async (_cdp, _sessionId, _adapter, options) => {
          options.onState({
            userTurns: 1, answerTurns: 1, answerText: previousAnswer,
            editorEmpty: false, title: "ChatGPT", url: "https://chatgpt.com/",
          });
          ws.emit("message", { data: JSON.stringify({
            method: "Network.responseReceived", sessionId: "stale-answer-session",
            params: { requestId: "stale-429", type: "Fetch", response: { url: "https://chatgpt.com/backend-api/conversation", status: 429 } },
          }) });
          await new Promise((resolve, reject) => {
            options.signal.addEventListener("abort", () => {
              const error = new Error("Operation cancelled");
              error.code = "CANCELLED";
              reject(error);
            }, { once: true });
            if (options.signal.aborted) {
              const error = new Error("Operation cancelled");
              error.code = "CANCELLED";
              reject(error);
            }
          });
        },
      },
    },
  });
  assert.equal(result.status, "needs_human");
  assert.equal(result.reason, "provider_rate_limited");
  assert.equal(result.text, "", "the unchanged prior answer is not presented as current-turn partial output");
  assert.equal(result.evidence.partialAnswerChars, undefined);
});

test("Gemini quarantine store persists independently and runCdpTurn refuses before browser recovery", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const quarantine = await writeGeminiQuarantine(home, {
    triggerTurnId: "gemini-account-restriction",
    reason: "account_restricted",
    category: "account_restriction",
    signal: "account_restriction_text",
    detectedAt: new Date().toISOString(),
    globalStopPending: false,
  });
  assert.equal((await readGeminiQuarantine(home)).triggerTurnId, quarantine.triggerTurnId);

  let recoveryCalled = false;
  const result = await runCdpTurn({
    home,
    provider: "gemini",
    prompt: "must not reach Gemini",
    deps: { recoverBrowser: async () => { recoveryCalled = true; throw new Error("must not be called"); } },
  });
  assert.equal(result.status, "needs_human");
  assert.equal(result.reason, "gemini_quarantined");
  assert.equal(result.evidence.submitted, false);
  assert.equal(recoveryCalled, false, "quarantine check must run before Chrome/CDP work");
});

test("broker quarantine-gemini command seeds the existing incident locally without contacting Gemini", async (t) => {
  const home = await tempHome();
  let server;
  let runnerCalls = 0;
  t.after(async () => {
    await server?.close().catch(() => {});
    await rm(home, { recursive: true, force: true });
  });
  server = await startBroker({
    home,
    mode: "tray",
    runner: { run: async () => { runnerCalls += 1; return { status: "completed", text: "unexpected" }; } },
  });
  const record = await discoverBroker(home);
  const stdout = { value: "", write(value) { this.value += value; return true; } };
  const command = await runBrokerCommand(["quarantine-gemini"], {
    home,
    ensureBroker: async () => record,
    stdout,
    stderr: { write() { return true; } },
  });
  assert.equal(command.code, 0);
  assert.match(stdout.value, /no Gemini page was opened and no Gemini request was sent/i);
  const quarantine = await readGeminiQuarantine(home);
  assert.equal(quarantine.reason, "account_restricted");
  assert.equal(quarantine.signal, "user_declared_quarantine");
  assert.equal(quarantine.globalStopPending, false);
  const status = await fetch(`${server.url}/status`, { headers: { "x-wfa-token": server.token } }).then((response) => response.json());
  assert.equal(status.providerStop, null, "a Gemini-only quarantine does not silently create or clear a global stop");
  const rejected = await remoteCreateTurn(record, { provider: "gemini", prompt: "must remain quarantined" });
  assert.equal(rejected.status, 423);
  assert.equal(rejected.json.code, "GEMINI_QUARANTINED");
  assert.equal(runnerCalls, 0);
});

test("quarantine-gemini does not start a broker or Chrome when no broker is running", async (t) => {
  const home = await tempHome();
  const stdout = { value: "", write(value) { this.value += value; return true; } };
  const stderr = { value: "", write(value) { this.value += value; return true; } };
  let ensureCalls = 0;
  t.after(() => rm(home, { recursive: true, force: true }));
  const command = await runBrokerCommand(["quarantine-gemini"], {
    home,
    stdout,
    stderr,
    discoverBroker: async () => null,
    readBrokerRecord: async () => null,
    ensureBroker: async () => { ensureCalls += 1; throw new Error("must not start a broker"); },
  });
  assert.equal(command.code, 0);
  assert.equal(ensureCalls, 0);
  assert.equal((await readGeminiQuarantine(home)).provider, "gemini");
  assert.match(stdout.value, /No broker or Chrome was started/);
  assert.equal(stderr.value, "");
});

test("release-gemini-quarantine is local when no broker is running and refuses while a global stop exists", async (t) => {
  const home = await tempHome();
  const stdout = { value: "", write(value) { this.value += value; return true; } };
  const stderr = { value: "", write(value) { this.value += value; return true; } };
  let ensureCalls = 0;
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeGeminiQuarantine(home, {
    triggerTurnId: "manual-test",
    reason: "account_restricted",
    category: "account_restriction",
    signal: "user_declared_quarantine",
    detectedAt: new Date().toISOString(),
    globalStopPending: false,
  });
  const released = await runBrokerCommand(["release-gemini-quarantine"], {
    home, stdout, stderr,
    discoverBroker: async () => null,
    readBrokerRecord: async () => null,
    ensureBroker: async () => { ensureCalls += 1; throw new Error("must not start broker"); },
  });
  assert.equal(released.code, 0);
  assert.equal(ensureCalls, 0);
  assert.equal(await readGeminiQuarantine(home), null);
  assert.match(stdout.value, /No broker or Chrome was started/);

  await writeGeminiQuarantine(home, {
    triggerTurnId: "manual-test-2",
    reason: "account_restricted",
    category: "account_restriction",
    signal: "user_declared_quarantine",
    detectedAt: new Date().toISOString(),
    globalStopPending: false,
  });
  await writeProviderStop(home, {
    provider: "gemini", triggerTurnId: "global-stop", reason: "account_restricted",
    category: "account_restriction", signal: "fixture", detectedAt: new Date().toISOString(),
  });
  const blocked = await runBrokerCommand(["release-gemini-quarantine"], {
    home,
    stdout: { write() { return true; } },
    stderr: { value: "", write(value) { this.value += value; return true; } },
    discoverBroker: async () => null,
    readBrokerRecord: async () => null,
    ensureBroker: async () => { ensureCalls += 1; throw new Error("must not start broker"); },
  });
  assert.equal(blocked.code, 1);
  assert.equal(blocked.error.code, "PROVIDER_RESTRICTION_HALT_ACTIVE");
  assert.ok(await readGeminiQuarantine(home), "the quarantine remains while the global stop is active");
  assert.equal(ensureCalls, 0);
});

test("pre-existing Gemini quarantine blocks only Gemini in direct fan-out and blocks its retry", async (t) => {
  const home = await tempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeGeminiQuarantine(home, {
    triggerTurnId: "gemini-account-restriction",
    reason: "account_restricted",
    category: "account_restriction",
    signal: "account_restriction_text",
    detectedAt: new Date().toISOString(),
    globalStopPending: false,
  });
  const invoked = [];
  const fanout = await runCdpFanout({
    providers: ["chatgpt", "gemini"],
    prompt: "independent provider test",
    home,
    runTurn: async ({ provider }) => {
      invoked.push(provider);
      return { status: "completed", text: `${provider} completed` };
    },
  });
  assert.deepEqual(invoked, ["chatgpt"]);
  assert.equal(fanout.providerStop, undefined);
  assert.equal(fanout.results.find((item) => item.provider === "gemini").reason, "gemini_quarantined");
  assert.equal(fanout.results.find((item) => item.provider === "chatgpt").status, "completed");
  await assert.rejects(retryFanoutProvider({
    runDir: fanout.runDir,
    provider: "gemini",
    prompt: "independent provider test",
    home,
    runTurn: async () => ({ status: "completed" }),
  }), { code: "GEMINI_QUARANTINED" });
});

test("Gemini account restriction creates a durable quarantine that survives global acknowledgement and restart", async (t) => {
  const home = await tempHome();
  let server;
  t.after(async () => {
    await server?.close().catch(() => {});
    await rm(home, { recursive: true, force: true });
  });

  server = await startBroker({
    home,
    mode: "tray",
    runner: {
      async run(turn) {
        if (turn.provider === "gemini") {
          return {
            status: "needs_human",
            reason: "account_restricted",
            evidence: {
              providerRestriction: { category: "account_restriction", reason: "account_restricted", signal: "account_restriction_text" },
              message: "Google account service restriction",
            },
          };
        }
        return { status: "completed", text: "other provider works" };
      },
    },
  });
  let record = await discoverBroker(home);
  const trigger = await remoteCreateTurn(record, { provider: "gemini", prompt: "captured restriction fixture" });
  const stopped = await eventually(async () => {
    const status = await fetch(`${server.url}/status`, { headers: { "x-wfa-token": server.token } }).then((res) => res.json());
    const persistedQuarantine = await readGeminiQuarantine(home).catch(() => null);
    return status.providerStop && status.geminiQuarantine && persistedQuarantine ? { ...status, persistedQuarantine } : null;
  });
  assert.equal(stopped.providerStop.category, "account_restriction");
  assert.equal(stopped.geminiQuarantine.globalStopPending, true);
  assert.equal(stopped.persistedQuarantine.triggerTurnId, trigger.json.id);
  assert.ok(await readFile(getGeminiQuarantinePath(home), "utf8"));

  const ack = await acknowledgeProviderRestriction(record);
  assert.equal(ack.status, 200);
  assert.equal(ack.json.cleared, true);
  assert.equal(ack.json.geminiQuarantine.globalStopPending, false);

  const geminiRejected = await remoteCreateTurn(record, { provider: "gemini", prompt: "must remain quarantined" });
  assert.equal(geminiRejected.status, 423);
  assert.equal(geminiRejected.json.code, "GEMINI_QUARANTINED");
  const chatgptAccepted = await remoteCreateTurn(record, { provider: "chatgpt", prompt: "other provider continues" });
  assert.equal(chatgptAccepted.status, 202);

  await server.close();
  server = await startBroker({ home, mode: "tray", runner: { run: async () => ({ status: "completed", text: "after restart" }) } });
  record = await discoverBroker(home);
  const statusAfterRestart = await fetch(`${server.url}/status`, { headers: { "x-wfa-token": server.token } }).then((res) => res.json());
  assert.equal(statusAfterRestart.providerStop, null, "global stop was acknowledged separately");
  assert.equal(statusAfterRestart.geminiQuarantine.reason, "account_restricted", "Gemini quarantine survives broker restart");

  const blockedRelease = await releaseGeminiQuarantine(record);
  assert.equal(blockedRelease.status, 200);
  assert.equal(blockedRelease.json.cleared, true);
  const released = await remoteCreateTurn(record, { provider: "gemini", prompt: "after explicit quarantine release" });
  assert.equal(released.status, 202);
});

test("unreadable Gemini quarantine fails closed for Gemini but does not block other providers", async (t) => {
  const home = await tempHome();
  let server;
  t.after(async () => {
    await server?.close().catch(() => {});
    await rm(home, { recursive: true, force: true });
  });
  await import("node:fs/promises").then(({ writeFile }) => writeFile(getGeminiQuarantinePath(home), "{not-json", "utf8"));
  server = await startBroker({ home, mode: "tray", runner: { run: async () => ({ status: "completed", text: "allowed" }) } });
  const record = await discoverBroker(home);
  const status = await fetch(`${server.url}/status`, { headers: { "x-wfa-token": server.token } }).then((res) => res.json());
  assert.equal(status.geminiQuarantine.reason, "gemini_quarantine_state_unreadable");
  const geminiRejected = await remoteCreateTurn(record, { provider: "gemini", prompt: "must not run" });
  assert.equal(geminiRejected.status, 423);
  assert.equal(geminiRejected.json.code, "GEMINI_QUARANTINED");
  const chatgptAccepted = await remoteCreateTurn(record, { provider: "chatgpt", prompt: "allowed" });
  assert.equal(chatgptAccepted.status, 202);
});
