import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { WfaError } from "../errors.js";
import { classifyProviderRestriction, isGeminiAccountRestriction } from "../provider-restrictions.js";
import { acquireInstanceLock, readBrokerRecord } from "./lifecycle.js";
import { getStatus, request } from "./client.js";
import { readProviderStop, writeProviderStop } from "./provider-stop-store.js";
import { readGeminiQuarantine, writeGeminiQuarantine, makeGeminiQuarantine } from "./gemini-quarantine-store.js";

const DEFAULT_HANDOFF_TIMEOUT_MS = 30000;
const DEFAULT_HANDOFF_POLL_INTERVAL_MS = 100;

function coded(code, message = code, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Only ESRCH proves the recorded process is gone. Permission and
    // unexpected process-probe errors must not authorize a local write.
    return error?.code !== "ESRCH";
  }
}

// Only positive page restriction signals are eligible; ordinary sign-in,
// extension consent and answer text are not restriction evidence.
export function directPageRestriction(page) {
  const explicit = page?.providerRestriction;
  const classified = classifyProviderRestriction({
    reason: explicit?.reason ?? page?.pageError?.reason,
    hasChallenge: page?.hasChallenge === true,
  });
  if (!classified) return null;
  return explicit && typeof explicit.category === "string" && typeof explicit.signal === "string"
    ? explicit : classified;
}

async function persistWithoutBroker({ home, provider, restriction, source, deps }) {
  const readRecord = deps.readBrokerRecord || readBrokerRecord;
  const readStop = deps.readProviderStop || readProviderStop;
  const writeStop = deps.writeProviderStop || writeProviderStop;
  const readQuarantine = deps.readGeminiQuarantine || readGeminiQuarantine;
  const writeQuarantine = deps.writeGeminiQuarantine || writeGeminiQuarantine;
  const makeQuarantine = deps.makeGeminiQuarantine || makeGeminiQuarantine;

  // The instance lock is held by this observer. A live broker record beside
  // an acquired lock is inconsistent; never overwrite state in that case.
  const record = await readRecord(home);
  if (record && pidIsAlive(record.pid)) {
    throw coded("BROKER_OWNER_INCONSISTENT");
  }

  const previous = await readStop(home);
  if (previous) return previous;

  const stop = {
    provider,
    triggerTurnId: `direct-${source}-${randomUUID()}`,
    reason: restriction.reason,
    category: restriction.category,
    signal: restriction.signal,
    detectedAt: new Date().toISOString(),
  };
  if (isGeminiAccountRestriction(provider, restriction)) {
    const quarantine = await readQuarantine(home);
    if (!quarantine || !quarantine.globalStopPending) {
      await writeQuarantine(home, makeQuarantine({ ...stop, globalStopPending: true }));
    }
  }
  return writeStop(home, stop);
}

export async function reportDirectProviderRestriction({ home, provider, restriction, source, deps = {} }) {
  const failure = (error) => new WfaError("PROVIDER_STOP_PUBLICATION_FAILED",
    `Provider restriction detected (${provider}: ${restriction.reason}), but global stop publication could not be confirmed (${error?.code || error?.message || "unknown error"}). Stop all WFA work and inspect manually; do not retry or acknowledge automatically.`,
    { cause: error, details: { provider, restriction, source } });

  const acquireLock = deps.acquireInstanceLock || acquireInstanceLock;
  const readRecord = deps.readBrokerRecord || readBrokerRecord;
  const statusBroker = deps.getStatus || getStatus;
  const requestBroker = deps.request || request;
  const now = deps.now || (() => performance.now());
  const wait = deps.sleep || sleep;
  const timeoutMs = deps.handoffTimeoutMs ?? DEFAULT_HANDOFF_TIMEOUT_MS;
  const pollIntervalMs = deps.handoffPollIntervalMs ?? DEFAULT_HANDOFF_POLL_INTERVAL_MS;

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 ||
      !Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw failure(coded("INVALID_ARGUMENT", "Invalid broker handoff timeout"));
  }

  const deadline = now() + timeoutMs;
  let lastError = null;
  const remainingMs = () => deadline - now();
  const handoffTimeout = () => coded("BROKER_HANDOFF_TIMEOUT",
    reportAttempted
      ? "The report was attempted once, but the broker retained ownership without a verifiable durable result"
      : "The broker retained ownership without exposing a verified publication endpoint",
    lastError);
  const requireRemainingMs = () => {
    const remaining = remainingMs();
    if (remaining <= 0) throw handoffTimeout();
    return Math.max(1, Math.ceil(remaining));
  };
  // A POST whose response is lost may already have committed the stop. Never
  // send it twice. Once attempted, wait for owner release and inspect the
  // durable latch under the instance lock before deciding whether to write.
  let reportAttempted = false;

  try {
    while (true) {
      const lockTimeoutMs = requireRemainingMs();
      let lock = null;
      try {
        lock = await acquireLock(home, { timeoutMs: lockTimeoutMs });
      } catch (error) {
        if (error?.code !== "CONCURRENT_TURN_BUSY") throw error;
        lastError = error;
      }

      if (lock) {
        try {
          return await persistWithoutBroker({ home, provider, restriction, source, deps });
        } finally {
          await lock.release();
        }
      }

      requireRemainingMs();
      if (!reportAttempted) {
        const record = await readRecord(home);
        if (record) {
          let status = null;
          try {
            status = await statusBroker(record, { timeoutMs: requireRemainingMs() });
          } catch (error) {
            lastError = error;
          }

          if (status?.status === 200) {
            const identityMatches = status.json?.instanceId === record.instanceId &&
              status.json?.pid === record.pid;
            if (!identityMatches) {
              lastError = coded("BROKER_PUBLICATION_UNAVAILABLE", "Broker status identity did not match its record");
            } else if (status.json?.directProviderStopPublication !== true) {
              lastError = coded("BROKER_PUBLICATION_UNAVAILABLE", "Broker does not support direct provider-stop publication");
            } else {
              // A status response can arrive at the deadline boundary. Do not
              // begin a report POST unless the handoff budget still remains.
              const requestTimeoutMs = requireRemainingMs();
              reportAttempted = true;
              let response = null;
              try {
                response = await requestBroker(record, "POST", "/provider-stop/report", {
                  provider, restriction, source,
                }, { timeoutMs: requestTimeoutMs });
              } catch (error) {
                lastError = error;
              }

              if (response?.status === 200 && response.json?.providerStop &&
                  !response.json.providerStop.persistenceError) {
                return response.json.providerStop;
              }
              if (response?.status === 507 || response?.json?.providerStop?.persistenceError) {
                throw coded("BROKER_PUBLICATION_UNCONFIRMED", "Broker reported that the provider-stop latch was not persisted");
              }
              if (response && response.status >= 400 && response.status < 500 && response.status !== 503) {
                throw coded(response.json?.code || "BROKER_PUBLICATION_UNCONFIRMED");
              }
              if (response) {
                lastError = coded(response.json?.code || "BROKER_PUBLICATION_UNCONFIRMED");
              }
            }
          } else if (status) {
            lastError = coded("BROKER_PUBLICATION_UNAVAILABLE", `Broker status returned HTTP ${status.status}`);
          }
        }
      }

      const remaining = remainingMs();
      if (remaining <= 0) throw handoffTimeout();
      await wait(Math.min(pollIntervalMs, Math.max(1, remaining)));
    }
  } catch (error) {
    throw failure(error);
  }
}
