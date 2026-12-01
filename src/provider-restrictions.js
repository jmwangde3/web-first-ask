const REASON_CATEGORIES = new Map([
  ["provider_restriction_detected", "provider_restriction"],
  ["provider_rate_limited", "rate_limit"],
  ["rate_limited", "rate_limit"],
  ["rate_limit_exceeded", "rate_limit"],
  ["http_429", "rate_limit"],
  ["human_verification_required", "human_verification"],
  ["cloudflare_blocked", "human_verification"],
  ["captcha_detected", "human_verification"],
  ["two_factor_required", "authentication_required"],
  ["two_step_verification_required", "authentication_required"],
  ["identity_verification_required", "security_restriction"],
  ["security_challenge_required", "security_restriction"],
  ["suspicious_activity", "security_restriction"],
  ["abuse_detected", "security_restriction"],
  ["captcha_required", "human_verification"],
  ["cloudflare_challenge", "human_verification"],
  ["account_restricted", "account_restriction"],
  ["account_suspended", "account_restriction"],
  ["account_rejected", "account_restriction"],
  ["account_untrusted", "account_restriction"],
  ["usage_limit_reached", "usage_limit"],
  ["usage_limit_exceeded", "usage_limit"],
  ["usage_limit_exceeded_error", "usage_limit"],
  ["ip_temporarily_blocked", "access_restriction"],
  ["temporarily_blocked", "access_restriction"],
  ["temporarily_blocked_error", "access_restriction"],
  ["provider_access_restricted", "access_restriction"],
  ["provider_restriction_halt", "provider_restriction"],
]);

const ACCOUNT_RESTRICTION_PATTERNS = [
  /\/restrictions(?:\/|$|\?)/i,
  /\baccount (?:has been |was )?(?:temporarily )?(?:restricted|suspended|disabled|locked)\b/i,
  /\baccess to this service has been restricted\b|\bservice (?:is )?restricted for your account\b/i,
  /\bthis account appears to have (?:attempted|tried) to (?:bypass|circumvent)\b/i,
  /使用权限已受到限制|查看服务使用限制|整项服务完全无法使用|此账号似乎曾试图(?:绕过|规避)|账号已(?:停用|封禁|锁定|限制)|账户已(?:停用|封禁|锁定|限制)/i,
];

const RATE_LIMIT_PATTERNS = [
  /\b(?:HTTP|error|status(?: code)?)\s*429\b|\b429\s*(?:too many requests|rate limit)\b/i,
  /\btoo many requests\b|\brate[ -]?limit(?:ed|ing)?\b/i,
];

const USAGE_LIMIT_PATTERNS = [
  /\btoo many requests\b/i,
  /\brate[ -]?limit(?:ed|ing)?\b/i,
  /\b(?:you(?:'|’)ve|you have) (?:hit|reached) (?:your )?(?:current )?(?:daily |weekly |monthly )?(?:usage |message |request )?limit\b/i,
  /\b(?:usage|message|request|quota) limit (?:has been )?(?:reached|exceeded)\b/i,
  /\b(?:you(?:'|’)ve|you have) run out of (?:messages|requests|quota)\b|\bno (?:messages|requests) remaining\b/i,
  /\btemporarily unavailable due to (?:high demand|rate limiting)\b/i,
  /达到(?:使用|请求|消息|次数)?限制|请求过于频繁|超出.{0,12}限制|额度已用完/i,
];

const HUMAN_VERIFICATION_PATTERNS = [
  /\bcloudflare\b|\bturnstile\b|\bcaptcha\b/i,
  /\bverify you are human\b|\bhuman verification\b|\bsecurity check\b/i,
  /\/sorry(?:\/|$|\?)/i,
  /人机验证|验证您是真人/i,
];

const SECURITY_PATTERNS = [
  /\bunusual traffic\b|\bsuspicious activity\b|\bautomated requests?\b/i,
  /\baccess denied\b|\bnot allowed to access this service\b/i,
  /\bconfirm your identity\b|\bverify your account\b|\bidentity verification required\b/i,
  /\btwo[- ]factor(?: authentication)?\b|\btwo[- ]step verification\b|\b2[- ]step verification\b|\bverify it(?:'|’)s you\b/i,
  /\bverify (?:your )?identity\b|\bsecurity verification\b/i,
  /异常流量|可疑活动|访问被拒绝|验证您的身份|两步验证|双重验证|二次验证/i,
];

function normalizedReason(value) {
  return String(value ?? "").trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[ -]+/g, "_");
}

export function classifyProviderRestriction({
  reason = null,
  title = "",
  url = "",
  text = "",
  hasChallenge = false,
} = {}) {
  const reasonKey = normalizedReason(reason);
  const combined = [title, url, text].filter(Boolean).join("\n").slice(0, 12000);
  // Prefer the most specific visible state over a generic adapter/HTTP
  // reason. This keeps an account restriction distinct from a generic
  // challenge or rate-limit label when both appear on the same page.
  if (ACCOUNT_RESTRICTION_PATTERNS.some((pattern) => pattern.test(combined))) {
    return { category: "account_restriction", reason: "account_restricted", signal: "account_restriction_text" };
  }
  if (reasonKey === "provider_rate_limited" || reasonKey === "rate_limited" ||
      RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(combined))) {
    return { category: "rate_limit", reason: "provider_rate_limited", signal: reasonKey ? "reason" : "rate_limit_text" };
  }
  if (USAGE_LIMIT_PATTERNS.some((pattern) => pattern.test(combined))) {
    return { category: "usage_limit", reason: "provider_restriction_detected", signal: "usage_limit_text" };
  }
  if (SECURITY_PATTERNS.some((pattern) => pattern.test(combined))) {
    return { category: "security_restriction", reason: "provider_restriction_detected", signal: "security_text" };
  }
  if (HUMAN_VERIFICATION_PATTERNS.some((pattern) => pattern.test(combined))) {
    return { category: "human_verification", reason: "human_verification_required", signal: "human_verification_text" };
  }
  const knownCategory = REASON_CATEGORIES.get(reasonKey);
  if (knownCategory) {
    return { category: knownCategory, reason: reasonKey, signal: "reason" };
  }
  if (hasChallenge) {
    return { category: "human_verification", reason: "human_verification_required", signal: "challenge_state" };
  }
  return null;
}

export function providerRestrictionFromResult(result = {}) {
  const evidence = result?.evidence && typeof result.evidence === "object" ? result.evidence : {};
  const existing = evidence.providerRestriction;
  if (existing && typeof existing === "object" && typeof existing.reason === "string") {
    return existing;
  }
  if (evidence.providerStop && typeof evidence.providerStop === "object") {
    return {
      category: "provider_restriction",
      reason: "provider_restriction_halt",
      signal: "global_stop_latch",
    };
  }
  return classifyProviderRestriction({
    reason: result?.reason ?? result?.code,
    title: evidence.title ?? evidence.providerTitle,
    url: evidence.url ?? evidence.providerUrl,
    text: evidence.message ?? evidence.pageError?.message ?? result?.message,
    hasChallenge: evidence.challenge === true || evidence.hasChallenge === true,
  });
}

export function isGeminiAccountRestriction(provider, restriction) {
  return String(provider ?? "").toLowerCase() === "gemini" && restriction?.category === "account_restriction";
}
