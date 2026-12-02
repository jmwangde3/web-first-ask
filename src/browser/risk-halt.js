import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { getHomeDir } from "../paths.js";

export const RISK_CONTROL_REASONS = new Set([
  "human_verification_required",
  "provider_rate_limited",
  "rate_limited",
  "account_restricted",
  "service_usage_limit",
  "provider_limits_page",
  "risk_control_detected",
  "risk_control_halted",
]);

export const RESTRICTION_URL_PATTERN = /(?:myaccount\.google\.com\/restrictions\/|\/restrictions\/\d+|\/account\/restricted|\/service[-_]restriction)/i;
export const RESTRICTION_TITLE_PATTERN = /review service restriction|service usage limit|account restricted|查看服务使用限制|账号受限|服务使用权限.*受限/i;

export function isRiskControlReason(reason) {
  return RISK_CONTROL_REASONS.has(String(reason || "").trim().toLowerCase());
}

export function getRiskHaltPath(home) {
  return path.join(home || getHomeDir(), "risk-control-halt.json");
}

export async function readRiskHalt(home) {
  const filePath = getRiskHaltPath(home);
  let raw;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const error = new Error("RISK_HALT_STATE_INVALID");
    error.code = "RISK_HALT_STATE_INVALID";
    throw error;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const error = new Error("RISK_HALT_STATE_INVALID");
    error.code = "RISK_HALT_STATE_INVALID";
    throw error;
  }
  return parsed.active === false ? null : parsed;
}

export async function writeRiskHalt(home, info = {}) {
  const filePath = getRiskHaltPath(home);
  const dir = path.dirname(filePath);
  const reasonKey = String(info.reason || "risk_control_detected").trim().toLowerCase();
  const recommendedCooldownMinutes = info.recommendedCooldownMinutes !== undefined
    ? info.recommendedCooldownMinutes
    : (reasonKey === "human_verification_required"
      ? 120
      : (["provider_rate_limited", "rate_limited", "service_usage_limit"].includes(reasonKey) ? 300 : null));
  const record = {
    schema: 1,
    active: true,
    eventId: info.eventId ? String(info.eventId) : randomUUID(),
    trippedAt: info.trippedAt || new Date().toISOString(),
    provider: info.provider ? String(info.provider).toLowerCase() : null,
    reason: info.reason ? String(info.reason) : "risk_control_detected",
    recommendedCooldownMinutes,
    turnId: info.turnId || null,
    url: info.url || null,
    title: info.title || null,
    message: info.message || null,
  };
  await mkdir(dir, { recursive: true }).catch(() => {});
  const temp = path.join(dir, `risk-control-halt.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await rename(temp, filePath);
        return record;
      } catch (err) {
        if (!["EPERM", "EBUSY", "EACCES"].includes(err?.code) || attempt === 4) throw err;
        await sleep(15 * (2 ** attempt));
      }
    }
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
  return record;
}

export async function clearRiskHalt(home) {
  const filePath = getRiskHaltPath(home);
  await rm(filePath, { force: true });
  return { cleared: true, path: filePath };
}

export async function readRiskHaltOrFailClosed(home) {
  return readRiskHalt(home).catch((err) => ({
    schema: 1,
    active: true,
    provider: "unknown",
    reason: err?.code || "risk_halt_state_invalid",
    corrupted: true,
  }));
}
