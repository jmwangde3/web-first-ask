import { matchRepoUnreadable } from "../repository.js";
import { providerRestrictionFromResult } from "../provider-restrictions.js";

// Native CDP F8 is advisory only. The explicit per-invocation --code-task
// contract supersedes the older automatic bundle fallback. Do not probe
// Git, package a checkout, or create another turn from a provider answer.
// The existing explicit code-task path owns repository packaging.
export async function maybeRepoFallback({ turn, bundleAlreadyUsed = false } = {}) {
  if (turn?.state !== "completed" || turn.providerStop || turn.providerRestriction ||
      providerRestrictionFromResult(turn) || !matchRepoUnreadable(turn.text)) {
    return { attempted: false };
  }
  const reason = bundleAlreadyUsed ? "bundle-already-sent" : "explicit-code-task-required";
  const recoveryHint = bundleAlreadyUsed
    ? "Inspect the existing turn and supplied snapshot. No automatic repository resend was attempted."
    : "If code inspection or changes are required, explicitly start a new single-provider invocation with --code-task and a fresh request ID. No repository was automatically packaged or resent.";
  return { attempted: false, detected: true, decision: { action: "none", reason, recoveryHint } };
}
