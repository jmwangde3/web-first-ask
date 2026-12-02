import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { getHomeDir } from "../paths.js";
import { retryTransientFs } from "../util.js";

export const PROVIDER_STOP_SCHEMA = 1;
export const PROVIDER_STOP_KIND = "wfa-provider-restriction-stop";

export function getProviderStopPath(home) {
  return path.join(home || getHomeDir(), "provider-restriction-stop.json");
}

function isValidProviderStop(record) {
  return Boolean(
    record && typeof record === "object" &&
    record.schema === PROVIDER_STOP_SCHEMA &&
    record.kind === PROVIDER_STOP_KIND &&
    typeof record.provider === "string" && record.provider.trim() &&
    typeof record.triggerTurnId === "string" && record.triggerTurnId.trim() &&
    typeof record.reason === "string" && record.reason.trim() &&
    typeof record.detectedAt === "string" && Number.isFinite(Date.parse(record.detectedAt))
  );
}

export async function readProviderStop(home) {
  let raw;
  try {
    raw = await retryTransientFs(() => readFile(getProviderStopPath(home), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  let record;
  try { record = JSON.parse(raw); } catch {
    const error = new Error("PROVIDER_STOP_STATE_INVALID");
    error.code = "PROVIDER_STOP_STATE_INVALID";
    throw error;
  }
  if (!isValidProviderStop(record)) {
    const error = new Error("PROVIDER_STOP_STATE_INVALID");
    error.code = "PROVIDER_STOP_STATE_INVALID";
    throw error;
  }
  return record;
}

export async function writeProviderStop(home, stop) {
  const record = {
    schema: PROVIDER_STOP_SCHEMA,
    kind: PROVIDER_STOP_KIND,
    provider: stop?.provider,
    triggerTurnId: stop?.triggerTurnId,
    reason: stop?.reason,
    category: stop?.category ?? null,
    signal: stop?.signal ?? null,
    detectedAt: stop?.detectedAt,
    message: typeof stop?.message === "string" ? stop.message.slice(0, 300) : null,
  };
  if (!isValidProviderStop(record)) throw new Error("INVALID_PROVIDER_STOP");

  const target = getProviderStopPath(home);
  await retryTransientFs(() => mkdir(path.dirname(target), { recursive: true }));
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  await retryTransientFs(() => writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, {
    encoding: "utf8", mode: 0o600,
  }));
  try {
    await retryTransientFs(() => rename(temporary, target));
    return record;
  } finally {
    await retryTransientFs(() => rm(temporary, { force: true })).catch(() => {});
  }
}

export async function clearProviderStop(home, { shouldClear = () => true } = {}) {
  return retryTransientFs(() => {
    // Check on every attempt, including after a Windows sharing retry. A
    // synchronous unlink keeps the guard and deletion in one event-loop
    // turn: an admitted replacement report cannot slip between them.
    if (!shouldClear()) return { cleared: false };
    rmSync(getProviderStopPath(home), { force: true });
    return { cleared: true };
  });
}
