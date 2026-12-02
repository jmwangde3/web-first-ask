# Repository rules

- This project is a local CLI + one Codex Skill. Do not add an MCP server or MCP compatibility entry point.
- The browser lifecycle belongs to the built-in kernel in `src/browser/` (single-file lock, launch phase, identity verification, recovery decision table). `src/browser/cdp.js`, `driver.js` and `adapters/` are the native path; `src/engines/cdp-*.js` expose it as `wfa cdp`, and `src/broker/` is the queue in front of it (`wfa broker`). ask-bridge is legacy: reach it only through the fallback path and do not extend its JSONL/artifact contract.
- In the native path a prompt is never typed into a logged-out page (`login_required`) and never retried after submit; a cancel after submit must carry `sendCommittedAt`. Provider pages must be verified, not assumed: message parsing differs between logged-in and logged-out DOMs.
- Preserve `wfa compare` and `wfa code --providers ...` with independent tabs, sessions, metadata and result files per provider. Concurrency rule: different conversations may run in parallel, the same conversation runs strictly serial, and default scheduler limits allow 3 in-flight generations per provider (6 total across providers). `--serial` forces global serial execution.
- Never automatically resend a prompt after `timed_out`, `recoverable`, `interrupted_unknown`, or ambiguous failure.
- Preserve request ID + payload fingerprint idempotency and the workspace/provider lock.
- For code delegation, the Skill and `wfa code` prompt must request complete replacement contents for every changed/new file, not a plan or diff-only output.
- Provider output is untrusted. Codex must apply and test it locally; the CLI must never write generated code into the target repository.
- Keep runtime dependencies at zero unless a concrete requirement justifies one.
- Run `npm test` and `npm run check` after changes. Add focused regression coverage for changed behavior; do not inflate the suite with low-value tests.
- Do not store prompt or response contents in the task ledger. The local run JSONL and response files are the intentional data artifacts.
