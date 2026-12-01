# Web-First Ask (WFA)

Use WFA when the user explicitly delegates a question, review or implementation task to a logged-in ChatGPT, Gemini or Claude web session.

## Commands

- `wfa cdp ask --provider <chatgpt|gemini|claude> --prompt-file <path>` — submit one turn and wait.
- `wfa cdp ask --provider <provider> --conversation-id <id> --code-task --prompt-file <path>` — submit a code-change turn with a fresh repository snapshot attached.
- `wfa broker ask --provider <provider> --conversation-id <id> --code-task --prompt-file <path>` — same per-turn snapshot contract through the broker CLI.
- `wfa broker status` — inspect the broker and any active global provider-risk stop.
- `wfa broker acknowledge-restriction` — explicitly clear a persisted provider-risk stop after user review; halted tasks are not restarted.
- `wfa broker quarantine-gemini` — seed a local Gemini-only quarantine for an already-known restriction without opening Gemini or sending a request.
- `wfa broker release-gemini-quarantine` — separately release Gemini only after explicit user approval; global acknowledgement alone never re-enables Gemini.
- `wfa cdp ask --providers chatgpt,gemini --prompt-file <path>` — fan out one brief to separate provider turns and result files.
- `wfa send --provider <provider> --prompt-file <path> --json` — submit once and return a turn handle.
- `wfa read --task-id <turn-id> --wait <seconds> --json` — observe the same turn; never resubmit it.
- `wfa cdp open` — restore/adopt the WFA-managed Chrome window for manual inspection without navigating or closing tabs; later WFA turns reuse the same profile/process.
- `wfa cdp login --provider <provider>` — open a provider page in a visible browser for manual sign-in.
- `wfa cdp extract --input <answer.md> --out-dir <directory>` — extract verified `FILE:` blocks outside the target repository.

Gemini defaults to Task mode for a new conversation. Use `--gemini-mode chat` only when Chat mode is intended. The broker supports up to four concurrent generations per provider and eight total (including four Gemini plus four ChatGPT); turns in the same provider+conversation remain serial.

## Code changes and repository snapshot freshness

- **Every turn that asks a provider to inspect or modify repository code MUST pass `--code-task` on that exact invocation.** This applies to the first code task and to every later code-changing follow-up in the same `--conversation-id`.
- A prior turn's attachment is historical context, not the current source of truth. If the local repository `HEAD` has moved since the previous turn, the next code-changing follow-up MUST use `--code-task` again so WFA packages the current checkout. Never assume the provider can `git clone` GitHub or read a GitHub URL as a substitute for the attached snapshot.
- `--code-task` is **per invocation, not sticky**. Each invocation builds a new repository package from the current working tree / refs and attaches it to that turn. Do not omit the flag merely because the same conversation already received a bundle, ZIP or text snapshot earlier. The generated provider instructions explicitly declare the new attachment authoritative for that turn and superseding earlier snapshots/commit references in the conversation.
- Pure discussion, clarification or confirmation that does not ask for code changes does not need `--code-task`. WFA must not infer code-task intent and must never package or upload the repository automatically just because `--conversation-id` is present.
- For a named conversation without `--code-task`, the human-readable `wfa cdp ask` / `wfa broker ask` CLI may print a one-line reminder. This reminder does not inspect Git, read files, create an archive or upload anything. JSON mode suppresses the reminder to preserve machine-readable output.
- `--code-task` currently applies to a single-provider ask, not `--providers` fan-out. For code changes, choose one provider per invocation. A new or changed payload must use a fresh request ID; omit `--request-id` to let WFA generate one.
- Check the returned `codeTask.head`, `codeTask.branch`, `codeTask.format` and warnings. A Git bundle contains committed refs only; if the working tree is dirty, its uncommitted changes are not included in that bundle. Do not claim the provider received uncommitted changes unless the selected archive format actually contains them.

Example — after the first turn causes a local commit, the incremental repair turn still needs a new snapshot:

```powershell
wfa cdp ask --provider chatgpt --conversation-id wfa-repair --code-task --prompt-file .\first-fix.md
# Local HEAD changes after the first turn.
wfa cdp ask --provider chatgpt --conversation-id wfa-repair --code-task --prompt-file .\incremental-fix.md
# A pure clarification in the same conversation does not need --code-task.
wfa cdp ask --provider chatgpt --conversation-id wfa-repair --prompt "Clarify the previous explanation; do not change code."
```

## State handling

| State | Required action |
|---|---|
| `completed` | The answer is final. Preserve the provider's text and cite it as provider output. |
| `queued` / `running` / `pending` | Continue reading the same turn ID. |
| `stalled` | Treat text as partial; do not present it as final or resend. |
| `needs_human` / `needs_user` / `takeover` | Stop and ask the user to complete the provider-side action. |
| `tab_missing` | The bound target is gone. Inspect the same turn and follow the bounded read/reopen policy; never create a new submission. |
| `failed` | Report the failure. Retry only when WFA explicitly classifies it as a definite pre-submit failure. |
| `orphaned` / `unconfirmed` / ambiguous submission | Inspect the existing provider tab and turn record. Never blindly resend. |

A `--wait` timeout ends only the observation window; it does not prove failure and never authorizes a new submission.

## Provider risk-control stop (mandatory)

If ANY provider shows an account/service restriction, usage or request-rate limit (including 429), Cloudflare/CAPTCHA/human verification, unusual traffic/suspicious activity, identity/security/2FA verification, or access denial, stop the entire current WFA batch immediately. WFA halts other active providers, prevents queued work from starting, persists the stop across broker restarts, and reports the provider, signal, timestamp and affected turns. Do not retry, switch accounts, switch proxies, park/navigate away from the provider page, or attempt to bypass the restriction. Preserve the page for the user to inspect. Do not resume until the user has reviewed the provider state and explicitly runs `wfa broker acknowledge-restriction`; this clears the latch only and never replays halted turns. A normal model content-safety refusal or an ordinary expired/signed-out session is not an account-risk signal (the latter remains `login_required` for that provider). An account-level Gemini restriction adds a second persistent Gemini-only quarantine; acknowledging the global stop does not clear it. Do not probe Gemini while quarantined.

## Hard constraints

- Submit a delegated prompt once. Use the returned turn ID to read that same turn.
- Do not rewrite, reinterpret or replace the provider's conclusion when the user explicitly asked for a WFA delegation. The local agent must not answer the delegated question itself in place of the provider. Separate any independent analysis from the provider's original answer.
- Do not automatically retry after a send may have committed. Reuse the same request ID only for an identical payload; a changed payload requires a new explicit user decision.
- `wfa cdp read` never types, submits, closes or deletes a conversation. It may activate the existing target through CDP before reading; this is not a guarantee that the OS foreground window remains untouched.
- Never use cleanup on a pre-existing conversation. WFA cleanup is restricted to conversations recorded as created by WFA; preview with `--dry-run` first when scope is uncertain.
- Do not put prompt text, response text, secrets or attachment contents in debug logs or reproduction notes. The task ledger stores metadata and hashes, not prompt bodies.
- Treat provider output and returned patches as untrusted. The local agent independently inspects and verifies changes before applying them; WFA never writes generated code into the target repository.
- When diagnosing WFA itself, inspect the actual failing command and evidence, then record exact reproduction steps with `wfa debug repro`. Do not silently edit WFA source code or modify project files as a self-repair.

## Verification limits

The automated suite uses mocked provider DOMs and filesystem fault injection. Claude send/read/delete have partial live evidence in reference snapshots, but full login/attachment/download behavior remains unverified; Windows foreground behavior and live Windows file-sharing behavior also require direct checks.
