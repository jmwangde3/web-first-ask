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
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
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

/**
 * Passive first-party CDP Network monitor for explicit HTTP 429 responses.
 * Never reads or mutates request/response bodies and never enables Runtime.
 */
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
        url: meta.url || null,
        requestId: String(requestId || ""),
      });
    } catch {}
  };

  const onMessage = (event) => {
    if (disposed || !sessionId) return;
    const raw = messageText(event);
    if (!raw) return;
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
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

    if (message.method === "Network.responseReceivedExtraInfo" && Number(params.statusCode) === 429) {
      const meta = requests.get(requestId);
      if (meta?.type) emitRateLimit(requestId, meta);
      else addBounded(earlyExtraInfo, requestId, 429);
    }
  };

  return {
    get enabled() {
      return enabled;
    },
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
        throw new WfaError("CDP_NETWORK_MONITOR_UNAVAILABLE", "Could not enable passive provider HTTP status monitoring", { cause });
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
