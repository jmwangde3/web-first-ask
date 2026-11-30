# Repository rules

- This project is a local CLI + one Codex Skill. Do not add an MCP server or MCP compatibility entry point.
- The browser lifecycle belongs to the built-in kernel in `src/browser/` (single-file lock, launch phase, identity verification, recovery decision table). `src/browser/cdp.js`, `driver.js` and `adapters/` are the native path; `src/engines/cdp-*.js` expose it as `wfa cdp`, and `src/broker/` is the queue in front of it (`wfa broker`). The native path must not require ask-bridge or extend its JSONL/artifact contract; the old `wfa login` helper is compatibility-only.
- In the native path a prompt is never typed into a logged-out page (`login_required`) and never retried after submit; a cancel after submit must carry `sendCommittedAt`. Provider pages must be verified, not assumed: message parsing differs between logged-in and logged-out DOMs.
- Preserve independent tabs, sessions, metadata and result files per provider. Concurrency rule (resolved in favour of `docs/requirements.md` §II.2): the broker supports up to **4 concurrent generations per provider**, including **4 Gemini + 4 ChatGPT concurrently (8 total)**. Different conversations may run in parallel; the same provider+conversation remains strictly serial under its turn lock. A single fan-out request contains at most one turn per selected provider; it does not reduce the broker-wide 4-per-provider / 8-total capacity. `--serial` forces the selected fan-out run to execute serially.
- Never automatically resend a prompt after `timed_out`, `recoverable`, `interrupted_unknown`, or ambiguous failure.
- Preserve request ID + payload fingerprint idempotency, provider+conversation turn locks, and durable target binding for later read-back.
- For code delegation, `wfa cdp ask --code-task` must request complete changed/new file contents or a complete patch according to the provider sandbox's verified capabilities; never accept a plan-only response.
- Provider output is untrusted. Codex must apply and test it locally; the CLI must never write generated code into the target repository.
- Keep runtime dependencies at zero unless a concrete requirement justifies one.
- Run `npm test` and `npm run check` after changes. Add focused regression coverage for changed behavior; do not inflate the suite with low-value tests.
- Do not store prompt or response contents in the task ledger. The local run JSONL and response files are the intentional data artifacts.
