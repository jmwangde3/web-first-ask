import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { getHomeDir } from "../paths.js";
import { retryTransientFs } from "../util.js";

export const GEMINI_QUARANTINE_SCHEMA = 1;
export const GEMINI_QUARANTINE_KIND = "wfa-gemini-quarantine";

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
    typeof record.detectedAt === "string" && Number.isFinite(Date.parse(record.detectedAt)) &&
    typeof record.globalStopPending === "boolean"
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
  try { record = JSON.parse(raw); } catch {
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

export async function writeGeminiQuarantine(home, quarantine) {
  const record = {
    schema: GEMINI_QUARANTINE_SCHEMA,
    kind: GEMINI_QUARANTINE_KIND,
    provider: "gemini",
    triggerTurnId: String(quarantine?.triggerTurnId || "unknown"),
    reason: String(quarantine?.reason || "account_restricted"),
    category: quarantine?.category ?? "account_restriction",
    signal: quarantine?.signal ?? "account_restriction_text",
    detectedAt: quarantine?.detectedAt ?? new Date().toISOString(),
    globalStopPending: quarantine?.globalStopPending === true,
    message: typeof quarantine?.message === "string" ? quarantine.message.slice(0, 300) : null,
  };
  if (!isValidGeminiQuarantine(record)) throw new Error("INVALID_GEMINI_QUARANTINE");

  const target = getGeminiQuarantinePath(home);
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

export async function clearGeminiQuarantine(home) {
  await retryTransientFs(() => rm(getGeminiQuarantinePath(home), { force: true }));
  return { cleared: true };
}

export function makeGeminiQuarantine({ triggerTurnId, reason, category, signal, detectedAt, message, globalStopPending = false } = {}) {
  return {
    schema: GEMINI_QUARANTINE_SCHEMA,
    kind: GEMINI_QUARANTINE_KIND,
    provider: "gemini",
    triggerTurnId: String(triggerTurnId || "direct-turn"),
    reason: String(reason || "account_restricted"),
    category: category || "account_restriction",
    signal: signal || "account_restriction_text",
    detectedAt: detectedAt || new Date().toISOString(),
    globalStopPending: globalStopPending === true,
    message: typeof message === "string" ? message.slice(0, 300) : null,
  };
}
