// Round 71 (main): passive first-party HTTP 429 monitor — an
// additional F14 restriction-signal source.
//
// Muse's DOM detection (limits title on 2 consecutive polls, the
// account-restriction redirect) cannot see a 429 that never renders a
// visible page — e.g. a rate-limited XHR behind a spinner, or a 429 on
// a background data endpoint while the composer still loads. This
// monitor only LISTENS: it enables the Network domain on the work-tab
// session and watches first-party Document/XHR/Fetch responses for an
// HTTP 429. It never reads request/response bodies and never changes
// requests.
//
// Under muse's F14 turn-level semantics (round 59) the signal fails
// THIS turn fast before submit; fan-out siblings continue only if
// unaffected; there is no latch, no global halt, and no new recovery
// command. That is the deliberate difference from main, where the same
// signal feeds a global stop + persisted latch. The monitor is also
// best-effort: if it cannot attach (no ws event stream, Network.enable
// refused), the turn continues with DOM-only detection.
//
// One emission per monitor instance: a turn that already recorded a
// 429 does not need a second one. A 429 on a third-party host, or on
// any other resource type, is not a provider restriction signal and
// never fires. A background-endpoint 429 can still fail a turn that
// would have recovered — the same tradeoff main made globally; muse's
// scope is narrower (pre-submit only, no latch), and the signal rides
// in the turn evidence (signal network_http_429) so a live run can
// tell a network-detected restriction from a DOM-detected one.
import { WfaError } from "../errors.js";

const PROVIDER_HOSTS = Object.freeze({
  chatgpt: ["chatgpt.com", "auth.openai.com"],
  gemini: ["gemini.google.com", "accounts.google.com", "myaccount.google.com"],
  claude: ["claude.ai", "auth.claude.ai"],
});

const MONITORED_RESOURCE_TYPES = new Set(["Document", "XHR", "Fetch"]);
const MAX_TRACKED_REQUESTS = 512;

function isProviderUrl(provider, value) {
  let parsed;
  try { parsed = new URL(value); } catch { return false; }
  if (parsed.protocol !== "https:") return false;
  const hosts = PROVIDER_HOSTS[provider] || [];
  return hosts.some((host) => parsed.hostname === host || parsed.hostname.endsWith(`.${host}`));
}

function addBounded(map, key, value) {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_TRACKED_REQUESTS) {
    map.delete(map.keys().next().value);
  }
}

function messageText(event) {
  const raw = event && typeof event === "object" && "data" in event ? event.data : event;
  if (typeof raw === "string") return raw;
  return raw?.toString?.() || "";
}

export function createProviderNetworkMonitor({ cdp, provider, onRestriction } = {}) {
  const ws = cdp?.ws;
  let sessionId = null;
  let enabled = false;
  let disposed = false;
  let emitted = false;
  const requests = new Map();
  const earlyExtraInfo = new Map();

  const emitRateLimit = (requestId, meta) => {
    if (emitted || !meta || !isProviderUrl(provider, meta.url)) return;
    if (meta.type && !MONITORED_RESOURCE_TYPES.has(meta.type)) return;
    emitted = true;
    try {
      onRestriction?.({
        category: "rate_limit",
        reason: "provider_rate_limited",
        signal: "network_http_429",
        httpStatus: 429,
        requestId: String(requestId || ""),
      });
    } catch {}
  };

  const onMessage = (event) => {
    if (disposed || !sessionId) return;
    const raw = messageText(event);
    if (!raw) return;
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (message?.sessionId !== sessionId || typeof message?.method !== "string") return;

    const params = message.params || {};
    const requestId = params.requestId;
    if (typeof requestId !== "string" || !requestId) return;

    if (message.method === "Network.requestWillBeSent") {
      const url = params.request?.url;
      if (typeof url === "string") {
        addBounded(requests, requestId, { url, type: null });
      }
      return;
    }

    if (message.method === "Network.responseReceived") {
      const url = params.response?.url || requests.get(requestId)?.url;
      const type = typeof params.type === "string" ? params.type : null;
      const meta = { url: typeof url === "string" ? url : "", type };
      addBounded(requests, requestId, meta);
      if (Number(params.response?.status) === 429 || earlyExtraInfo.get(requestId) === 429) {
        emitRateLimit(requestId, meta);
      }
      earlyExtraInfo.delete(requestId);
      return;
    }

    // ExtraInfo can arrive before responseReceived (and carries the
    // status when responseReceived does not); remember it until the
    // matching response arrives, or discard it there.
    if (message.method === "Network.responseReceivedExtraInfo" && Number(params.statusCode) === 429) {
      const meta = requests.get(requestId);
      if (meta?.type) emitRateLimit(requestId, meta);
      else addBounded(earlyExtraInfo, requestId, 429);
    }
  };

  return {
    get enabled() { return enabled; },
    async attach(nextSessionId) {
      if (disposed) throw new WfaError("CDP_NETWORK_MONITOR_CLOSED", "Provider network monitor is already closed");
      if (typeof nextSessionId !== "string" || !nextSessionId) {
        throw new WfaError("CDP_NETWORK_MONITOR_SESSION_REQUIRED", "A CDP session is required for provider network monitoring");
      }
      if (!ws || (typeof ws.addEventListener !== "function" && typeof ws.on !== "function")) {
        return { enabled: false, reason: "event_stream_unavailable" };
      }
      sessionId = nextSessionId;
      if (typeof ws.addEventListener === "function") ws.addEventListener("message", onMessage);
      else ws.on("message", onMessage);
      try {
        await cdp.send("Network.enable", {}, sessionId);
        enabled = true;
        return { enabled: true };
      } catch (cause) {
        this.dispose();
        throw new WfaError("CDP_NETWORK_MONITOR_UNAVAILABLE", "Could not enable passive provider HTTP status monitoring before navigation", { cause });
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (typeof ws?.removeEventListener === "function") ws.removeEventListener("message", onMessage);
      else if (typeof ws?.off === "function") ws.off("message", onMessage);
      else if (typeof ws?.removeListener === "function") ws.removeListener("message", onMessage);
      requests.clear();
      earlyExtraInfo.clear();
    },
  };
}

export function isProviderNetworkUrl(provider, url) {
  return isProviderUrl(provider, url);
}
