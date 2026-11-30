# Web-First Ask (WFA)

Use WFA when the user explicitly delegates a question, review or implementation task to a logged-in ChatGPT, Gemini or Claude web session.

## Commands

- `wfa cdp ask --provider <chatgpt|gemini|claude> --prompt-file <path>` — submit one turn and wait.
- `wfa cdp ask --providers chatgpt,gemini --prompt-file <path>` — fan out one brief to separate provider turns and result files.
- `wfa send --provider <provider> --prompt-file <path> --json` — submit once and return a turn handle.
- `wfa read --task-id <turn-id> --wait <seconds> --json` — observe the same turn; never resubmit it.
- `wfa cdp login --provider <provider>` — open a visible browser for manual sign-in.
- `wfa cdp extract --input <answer.md> --out-dir <directory>` — extract verified `FILE:` blocks outside the target repository.

Gemini defaults to Task mode for a new conversation. Use `--gemini-mode chat` only when Chat mode is intended. The broker supports up to four concurrent generations per provider and eight total (including four Gemini plus four ChatGPT); turns in the same provider+conversation remain serial.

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
