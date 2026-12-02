import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { getHomeDir } from "../paths.js";

export const GEMINI_QUARANTINE_SCHEMA = 1;
export const GEMINI_QUARANTINE_KIND = "wfa-gemini-quarantine";
const TRANSIENT_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

async function retryTransientFs(fn, attempts = 5) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await fn();
    } catch (err) {
      if (!TRANSIENT_FS_CODES.has(err?.code) || i === attempts - 1) throw err;
      await sleep(15 * (2 ** i));
    }
  }
}

export function getGeminiQuarantinePath(home) {
  return path.join(home || getHomeDir(), "gemini-quarantine.json");
}

function isValidGeminiQuarantine(record) {
  return Boolean(
    record && typeof record === "object" &&
    record.schema === GEMINI_QUARANTINE_SCHEMA &&
    record.kind === GEMINI_QUARANTINE_KIND &&
    record.provider === "gemini" &&
    typeof record.triggerTurnId === "string" && record.triggerTurnId.trim() &&
    typeof record.reason === "string" && record.reason.trim() &&
    typeof record.detectedAt === "string" && Number.isFinite(Date.parse(record.detectedAt))
  );
}

export async function readGeminiQuarantine(home) {
  let raw;
  try {
    raw = await retryTransientFs(() => readFile(getGeminiQuarantinePath(home), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    const error = new Error("GEMINI_QUARANTINE_STATE_INVALID");
    error.code = "GEMINI_QUARANTINE_STATE_INVALID";
    throw error;
  }
  if (!isValidGeminiQuarantine(record)) {
    const error = new Error("GEMINI_QUARANTINE_STATE_INVALID");
    error.code = "GEMINI_QUARANTINE_STATE_INVALID";
    throw error;
  }
  return record;
}

export async function writeGeminiQuarantine(home, quarantine = {}) {
  const record = {
    schema: GEMINI_QUARANTINE_SCHEMA,
    kind: GEMINI_QUARANTINE_KIND,
    eventId: quarantine?.eventId ? String(quarantine.eventId) : randomUUID(),
    provider: "gemini",
    triggerTurnId: String(quarantine?.triggerTurnId || quarantine?.turnId || "unknown"),
    reason: String(quarantine?.reason || "account_restricted"),
    category: quarantine?.category ?? "account_restriction",
    signal: quarantine?.signal ?? "account_restriction_text",
    detectedAt: quarantine?.detectedAt ?? new Date().toISOString(),
    url: typeof quarantine?.url === "string" ? quarantine.url : null,
    title: typeof quarantine?.title === "string" ? quarantine.title : null,
    message: typeof quarantine?.message === "string" ? quarantine.message.slice(0, 300) : null,
  };
  if (!isValidGeminiQuarantine(record)) throw new Error("INVALID_GEMINI_QUARANTINE");

  const target = getGeminiQuarantinePath(home);
  await retryTransientFs(() => mkdir(path.dirname(target), { recursive: true }));
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  await retryTransientFs(() => writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  }));
  try {
    await retryTransientFs(() => rename(temporary, target));
    return record;
  } finally {
    await retryTransientFs(() => rm(temporary, { force: true })).catch(() => {});
  }
}

export async function clearGeminiQuarantine(home) {
  await retryTransientFs(() => rm(getGeminiQuarantinePath(home), { force: true }));
  return { cleared: true, path: getGeminiQuarantinePath(home) };
}

export async function readGeminiQuarantineOrFailClosed(home) {
  return readGeminiQuarantine(home).catch((err) => ({
    provider: "gemini",
    reason: err?.code || "gemini_quarantine_state_invalid",
    corrupted: true,
  }));
}
