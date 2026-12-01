// Round 71, item 4 (main): passive first-party HTTP 429 monitor.
// The monitor only listens on the work-tab session: a 429 on a
// first-party Document/XHR/Fetch is a restriction signal
// (network_http_429) that DOM detection cannot see; a 429 anywhere
// else is not. Once-only per monitor; best-effort attach.
import assert from "node:assert/strict";
import test from "node:test";
import { createProviderNetworkMonitor } from "../src/browser/network-monitor.js";

function createHarness({ provider = "gemini" } = {}) {
  const restrictions = [];
  let handler = null;
  const sent = [];
  const ws = {
    addEventListener: (type, fn) => { if (type === "message") handler = fn; },
    removeEventListener: (type, fn) => { if (type === "message" && handler === fn) handler = null; },
  };
  const cdp = {
    ws,
    send: async (method) => { sent.push(method); return {}; },
  };
  const monitor = createProviderNetworkMonitor({
    cdp,
    provider,
    onRestriction: (restriction) => restrictions.push(restriction),
  });
  const emit = (message) => {
    // After dispose the handler is gone and emitting is a no-op —
    // that IS the disposal behaviour under test.
    if (!handler) return;
    handler({ data: JSON.stringify({ sessionId: "s1", ...message }) });
  };
  const request = (requestId, url) => emit({
    method: "Network.requestWillBeSent",
    params: { requestId, request: { url } },
  });
  const response = (requestId, { url, status = 200, type = "Document" } = {}) => emit({
    method: "Network.responseReceived",
    params: { requestId, type, response: { url, status } },
  });
  return { monitor, restrictions, sent, emit, request, response, cdp, ws };
}

test("r71 network monitor: first-party Document 429 emits once with the network signal", async () => {
  const h = createHarness();
  const attached = await h.monitor.attach("s1");
  assert.deepEqual(attached, { enabled: true });
  assert.deepEqual(h.sent, ["Network.enable"]);
  h.request("r1", "https://gemini.google.com/_/BardChatUi/data/batchexecute");
  h.response("r1", { url: "https://gemini.google.com/_/BardChatUi/data/batchexecute", status: 429, type: "XHR" });
  assert.equal(h.restrictions.length, 1);
  assert.equal(h.restrictions[0].reason, "provider_rate_limited");
  assert.equal(h.restrictions[0].signal, "network_http_429");
  assert.equal(h.restrictions[0].httpStatus, 429);
  assert.equal(h.restrictions[0].category, "rate_limit");
  // Once-only: a second 429 does not emit again.
  h.request("r2", "https://gemini.google.com/app");
  h.response("r2", { url: "https://gemini.google.com/app", status: 429 });
  assert.equal(h.restrictions.length, 1);
});

test("r71 network monitor: a 200 and a third-party 429 never emit", async () => {
  const h = createHarness();
  await h.monitor.attach("s1");
  h.request("r1", "https://gemini.google.com/app");
  h.response("r1", { url: "https://gemini.google.com/app", status: 200 });
  h.request("r2", "https://example.com/api");
  h.response("r2", { url: "https://example.com/api", status: 429, type: "XHR" });
  h.request("r3", "https://fonts.gstatic.com/s/roboto.woff2");
  h.response("r3", { url: "https://fonts.gstatic.com/s/roboto.woff2", status: 429, type: "Other" });
  assert.equal(h.restrictions.length, 0);
});

test("r71 network monitor: a 429 on an unmonitored resource type never emits", async () => {
  const h = createHarness();
  await h.monitor.attach("s1");
  h.request("r1", "https://gemini.google.com/app/logo.png");
  h.response("r1", { url: "https://gemini.google.com/app/logo.png", status: 429, type: "Image" });
  assert.equal(h.restrictions.length, 0);
});

test("r71 network monitor: ExtraInfo 429 arriving before the response still emits", async () => {
  const h = createHarness();
  await h.monitor.attach("s1");
  h.request("r1", "https://gemini.google.com/app");
  h.emit({
    method: "Network.responseReceivedExtraInfo",
    params: { requestId: "r1", statusCode: 429 },
  });
  assert.equal(h.restrictions.length, 0, "no type known yet — the response decides");
  h.response("r1", { url: "https://gemini.google.com/app", status: 200, type: "Fetch" });
  assert.equal(h.restrictions.length, 1);
  assert.equal(h.restrictions[0].signal, "network_http_429");
});

test("r71 network monitor: messages for another session are ignored", async () => {
  const h = createHarness();
  await h.monitor.attach("s1");
  h.emit({
    sessionId: "other",
    method: "Network.responseReceived",
    params: { requestId: "r1", type: "Document", response: { url: "https://gemini.google.com/app", status: 429 } },
  });
  assert.equal(h.restrictions.length, 0);
});

test("r71 network monitor: dispose stops all further emission", async () => {
  const h = createHarness();
  await h.monitor.attach("s1");
  h.monitor.dispose();
  h.request("r1", "https://gemini.google.com/app");
  h.response("r1", { url: "https://gemini.google.com/app", status: 429 });
  assert.equal(h.restrictions.length, 0);
});

test("r71 network monitor: no ws event stream attaches as disabled, never throws", async () => {
  const monitor = createProviderNetworkMonitor({
    cdp: { send: async () => ({}) },
    provider: "chatgpt",
    onRestriction: () => { throw new Error("must not be called"); },
  });
  const attached = await monitor.attach("s1");
  assert.deepEqual(attached, { enabled: false, reason: "event_stream_unavailable" });
  assert.equal(monitor.enabled, false);
});

test("r71 network monitor: Network.enable failure throws a typed WfaError", async () => {
  const monitor = createProviderNetworkMonitor({
    cdp: {
      ws: { addEventListener: () => {}, removeEventListener: () => {} },
      send: async () => { throw new Error("Network.enable refused"); },
    },
    provider: "claude",
    onRestriction: () => {},
  });
  await assert.rejects(
    () => monitor.attach("s1"),
    (error) => error.code === "CDP_NETWORK_MONITOR_UNAVAILABLE",
  );
});

test("r71 network monitor: first-party host matching covers subdomains and the auth hosts", async () => {
  const h = createHarness({ provider: "chatgpt" });
  await h.monitor.attach("s1");
  h.request("r1", "https://auth.openai.com/oauth/token");
  h.response("r1", { url: "https://auth.openai.com/oauth/token", status: 429, type: "XHR" });
  assert.equal(h.restrictions.length, 1);
  const h2 = createHarness({ provider: "chatgpt" });
  await h2.monitor.attach("s1");
  h2.request("r1", "https://chatgpt.com.evil.example/api");
  h2.response("r1", { url: "https://chatgpt.com.evil.example/api", status: 429, type: "XHR" });
  assert.equal(h2.restrictions.length, 0, "a lookalike host is not first-party");
});
