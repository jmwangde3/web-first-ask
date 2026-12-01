import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createProviderNetworkMonitor, isProviderNetworkUrl } from "../src/browser/provider-network-monitor.js";

function event(ws, method, sessionId, params) {
  ws.emit("message", { data: JSON.stringify({ method, sessionId, params }) });
}

function fixture(provider = "gemini") {
  const ws = new EventEmitter();
  const calls = [];
  const cdp = {
    ws,
    async send(method, params, sessionId) {
      calls.push({ method, params, sessionId });
      return {};
    },
  };
  const restrictions = [];
  const monitor = createProviderNetworkMonitor({
    cdp,
    provider,
    onRestriction: (restriction) => restrictions.push(restriction),
  });
  return { ws, calls, restrictions, monitor };
}

test("provider Network monitor enables before navigation observers and detects first-party HTTP 429", async () => {
  const { ws, calls, restrictions, monitor } = fixture("gemini");
  await monitor.attach("session-g");
  assert.equal(monitor.enabled, true);
  assert.deepEqual(calls[0], { method: "Network.enable", params: {}, sessionId: "session-g" });

  event(ws, "Network.requestWillBeSent", "session-g", {
    requestId: "request-1", request: { url: "https://gemini.google.com/_/BardChatUi/data" },
  });
  event(ws, "Network.responseReceived", "session-g", {
    requestId: "request-1", type: "Fetch",
    response: { url: "https://gemini.google.com/_/BardChatUi/data", status: 429 },
  });
  event(ws, "Network.responseReceived", "session-g", {
    requestId: "request-2", type: "XHR",
    response: { url: "https://gemini.google.com/another", status: 429 },
  });

  assert.equal(restrictions.length, 1, "one turn is interrupted once even if multiple requests return 429");
  assert.deepEqual(restrictions[0], {
    category: "rate_limit",
    reason: "provider_rate_limited",
    signal: "network_http_429",
    httpStatus: 429,
    requestId: "request-1",
  });
  monitor.dispose();
  assert.equal(ws.listenerCount("message"), 0);
});

test("extra-info 429 is correlated with its response type regardless of event order", async () => {
  const { ws, restrictions, monitor } = fixture("chatgpt");
  await monitor.attach("session-c");
  event(ws, "Network.requestWillBeSent", "session-c", {
    requestId: "request-extra", request: { url: "https://chatgpt.com/backend-api/conversation" },
  });
  event(ws, "Network.responseReceivedExtraInfo", "session-c", {
    requestId: "request-extra", statusCode: 429,
  });
  assert.equal(restrictions.length, 0, "extra-info waits until the response type is known");
  event(ws, "Network.responseReceived", "session-c", {
    requestId: "request-extra", type: "XHR",
    response: { url: "https://chatgpt.com/backend-api/conversation", status: 200 },
  });
  assert.equal(restrictions.length, 1);
  assert.equal(restrictions[0].signal, "network_http_429");

  monitor.dispose();

  const late = fixture("chatgpt");
  await late.monitor.attach("session-late");
  event(late.ws, "Network.requestWillBeSent", "session-late", {
    requestId: "request-extra-late", request: { url: "https://chatgpt.com/backend-api/conversation" },
  });
  event(late.ws, "Network.responseReceived", "session-late", {
    requestId: "request-extra-late", type: "XHR",
    response: { url: "https://chatgpt.com/backend-api/conversation", status: 200 },
  });
  event(late.ws, "Network.responseReceivedExtraInfo", "session-late", {
    requestId: "request-extra-late", statusCode: 429,
  });
  assert.equal(late.restrictions.length, 1, "late extra-info is also correlated by requestId");
  late.monitor.dispose();
});

test("Network monitor ignores other providers, unrelated hosts, 401 and 403", async () => {
  const { ws, restrictions, monitor } = fixture("gemini");
  await monitor.attach("session-g");
  for (const [requestId, url, status] of [
    ["other-provider", "https://chatgpt.com/backend-api/conversation", 429],
    ["third-party", "https://fonts.googleapis.com/css", 429],
    ["unauthorized", "https://gemini.google.com/_/api", 401],
    ["forbidden", "https://gemini.google.com/_/api", 403],
  ]) {
    event(ws, "Network.responseReceived", "session-g", {
      requestId, type: "Fetch", response: { url, status },
    });
  }
  event(ws, "Network.responseReceived", "another-session", {
    requestId: "wrong-session", type: "Fetch",
    response: { url: "https://gemini.google.com/_/api", status: 429 },
  });
  assert.equal(restrictions.length, 0);
  monitor.dispose();
});

test("provider URL scope uses the provider application host only", () => {
  assert.equal(isProviderNetworkUrl("gemini", "https://gemini.google.com/app"), true);
  assert.equal(isProviderNetworkUrl("gemini", "https://sub.gemini.google.com/api"), true);
  assert.equal(isProviderNetworkUrl("gemini", "https://accounts.google.com/ServiceLogin"), true);
  assert.equal(isProviderNetworkUrl("gemini", "https://myaccount.google.com/restrictions/280"), true);
  assert.equal(isProviderNetworkUrl("gemini", "http://gemini.google.com/app"), false);
  assert.equal(isProviderNetworkUrl("chatgpt", "https://claude.ai/"), false);
});
