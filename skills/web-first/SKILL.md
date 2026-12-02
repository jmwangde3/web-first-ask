# Web-First Ask (WFA)

Use WFA when the user explicitly names it or delegates a question or task to ChatGPT, Gemini, or Claude through the browser. When the user names wfa, the local agent must not answer the delegated question itself or second-guess the provider.

## Commands

- `wfa send --provider <chatgpt|gemini|claude> --prompt "<prompt>" --json` — submit once, return a task handle (`id`, `requestId`, `state`, `poll`) without waiting.
- `wfa read --task-id <id> --wait <seconds> --json` — poll the same task; repeat only while the state says to continue.
- `wfa read --url <conversation-url> --wait <seconds> --json` — read an existing conversation without sending anything.
- `wfa cdp ask --provider <chatgpt|gemini|claude> --prompt "<prompt>"` — submit and wait for the blocking result.

## Code tasks

- To have the provider change code, use `--code-task`: wfa packages the working tree fresh at the local HEAD every time. Never send a bare GitHub URL + commit instead — ChatGPT cannot clone and Gemini Chat cannot read GitHub, so the provider would patch against a stale baseline.
- A package older than the local HEAD is refused before any turn is spent (`CODE_TASK_STALE_BASELINE`, naming both HEADs). Pass `--code-task-allow-stale-baseline` only when the old baseline is intentional.
- With no `--code-task`, nothing is bundled or uploaded. A follow-up that is only discussion or confirmation must not attach a package.
- Oversized prompts (round 71): `wfa cdp ask --max-prompt-bytes <n>` (default 120000 UTF-8 bytes, env `WFA_MAX_PROMPT_BYTES`, 0 disables) — when the final prompt exceeds the limit, wfa writes it to `home/tmp-prompts/` and attaches it as a file instead of pasting it, so the provider reads the whole prompt instead of a silently truncated paste. The result reports `promptConvertedToFile`. This is not the `wfa code` `PROMPT_OVERSIZE` refusal — that path fails closed; this CLI path converts and continues.
- Temporary Chat (round 71): `wfa cdp ask --temp-chat` runs a one-shot turn in the provider's native Temporary Chat (ChatGPT: temporary-chat URL; Gemini: toolbar button) and leaves no conversation behind. Default off; cannot combine with `--conversation-id`. A turn that actually ran in temp chat records `evidence.tempChatApplied` and skips the one-off auto-cleanup (`cleanup: skipped / temporary_chat_ephemeral`) — there is nothing to delete.

## Downloads

- `wfa cdp ask --download-dir <dir>` captures the files a completed turn's answer produces (size + SHA-256 verified) and records them on the turn as `downloads[]` (file name, path, size, hash); the human output prints one line per file, the `--json` output carries the array. A capture failure never fails an already-completed turn — it is recorded as `downloadError` and any files that did land are kept.
- The download click hook only acts on the current turn: the shared outer turn container — the lowest common ancestor of the last user message and the last visible download control (round 79 corrected round 77's "marker + following siblings", which was wrong on the live ChatGPT DOM: the marker's nextElementSibling is null and the cards sit in a different branch under the same turn container). Round 81 corrected the round-79 guard the same way: each user message is TWO NESTED markers (outer wrapper + inner content), so the guard uses containment collapse — a marker inside the LCA counts as another turn only when it is NOT contained in the last marker's outermost marker ancestor (the whole user message, attachment block included); a genuinely historical latest control still yields an empty scope. Historical message cards are never clicked, so the number of files waited for no longer varies with the number of cards on the page. Live evidence exists only for ChatGPT; Gemini/Claude share the rule unverified.
- `wfa cdp download --url <conversation-url>` fetches an existing conversation's downloads without running a new turn (provider inferred from the URL host; default directory `<home>/downloads`). Nothing is typed or submitted; the tab it opens is closed afterwards.
- `wfa cdp download` waits for the conversation to hydrate before looking the controls up (round 83, predicate corrected round 85): after the editor wait it polls (250 ms interval, bounded by the remaining `--timeout`) until a visible download control is present — markers alone do NOT satisfy the wait (round 84 live: on a cold cache markers render at ~3 s, controls only at ~6 s, and the round-83 "markers OR controls" rule judged the page hydrated at 459 ms and found no controls). If markers are present and markers + body length stay unchanged across 8 consecutive polls (2 s) with controls still 0, the page is settled with no controls: the wait returns and the click lookup fails honestly as `DOWNLOAD_CONTROL_NOT_FOUND` with the hydration evidence — never a hydration timeout, and without burning the whole budget. A page that never renders fails as `DOWNLOAD_HYDRATION_TIMEOUT` with the last probe state in `evidence.hydration`; the click hook never runs on an unrendered page. A failed probe counts as not-ready and breaks the stable run. The ask path needs no such wait — the turn itself takes ~27–35 s, so the page has long since hydrated by capture time. Round 82 verified the ask path live (scoped hook captures only the latest turn's file; human `Downloads:` output with the file on disk); round 84 verified the subcommand on a warm-cache session; the cold-cache case is round 86's job.

## Failure reasons

- `provider_limits_page`: the provider showed a usage-limits page instead of a composer; wfa fails fast. Do not resend — it is persistent account state, not a transient failure.
- `provider_restricted`: the provider showed an account-restriction signal (e.g. an account-restriction redirect); wfa stops before submit and reports it at once. Do not resend — it is persistent account state, not a transient failure.
- Restriction rule (any provider, any signal): `provider_limits_page`, `provider_restricted`, `provider_rate_limited`, `human_verification_required` all mean the same thing — stop immediately, never retry, never resend, and surface the restriction to the user at once (provider, signal, evidence title/URL). A fan-out sibling continues only if unaffected, and the restriction is flagged at the top of the overall result. `login_required` is not a restriction — log in, then retry. A `provider_rate_limited` can also come from a passive first-party HTTP 429 the DOM never shows (round 71, signal `network_http_429`): same stop-before-submit rule, no latch, no global halt.
- `login_required`: the provider page is logged out — wfa fails fast during the editor wait (round 75, ~2 s after the page settles) instead of waiting out the timeout; log in, then retry. It is not a restriction and never fail-closes the provider.
- `DOWNLOAD_CANCELED` (round 77): the browser canceled a download (e.g. the file arrived in full, then the download was canceled and nothing landed on disk) — wfa fails the capture fast instead of burning the poll timeout as `DOWNLOAD_TIMEOUT`. It is not a restriction and never fail-closes the provider; a partial capture keeps the files that did land.
- `DOWNLOAD_HYDRATION_TIMEOUT` (round 83, predicate corrected round 85): `wfa cdp download` opened an existing conversation but its content never rendered within the remaining `--timeout` — wfa fails diagnosably with the last probe state in `evidence.hydration` instead of the misleading `DOWNLOAD_CONTROL_NOT_FOUND`. It is not a restriction and never fail-closes the provider; the click hook never runs on an unrendered page. If the page DID render and there is simply no control, the code is still `DOWNLOAD_CONTROL_NOT_FOUND`: the wait returns once markers are present and markers + body length stay unchanged across 8 consecutive polls (2 s) with controls still 0 — the hydration evidence is what tells the two apart. Markers alone never satisfy the wait (round 84: markers render ~3 s before the controls on a cold cache).
- Fail-closed after a provider-UI failure (round 61, D17): a turn ending `gemini_mode_failed` or `attach_upload_failed` stops the batch — no repo-fallback turn starts, queued same-provider turns fail with `provider_fail_closed`, and later turns for that provider are failed at submission. Other providers are unaffected. Restarting the broker clears the fail-closed flag.
- One in-flight turn per provider, at most two across providers (round 61, D17): the broker scheduler queues turns past the limit, never fails them. A direct turn that finds the provider slot busy fails fast with `PROVIDER_TURN_IN_FLIGHT` — wait for the running turn instead of retrying immediately. Verify the limits from `wfa broker status --json` (`scheduler.maxPerProvider` / `maxTotal`, round 65).
- `BROKER_LOCKED`: another broker still owns the instance lock (e.g. just after `wfa broker stop`); wait a few seconds and retry. It is not `BROKER_TIMEOUT`.

## Browser lifecycle

- The managed browser is long-lived: `wfa cdp login` never closes it, and it stays open after the login command exits — no broker needs to keep running for that. Later commands reuse it from the lock (round 67, D20).
- A Chrome opened manually against the managed profile is discovered and adopted: recovery reads the debug port from the profile owner's command line, verifies it, and repairs the lock. A stale or missing lock no longer needs manual handling — unless the owner is ambiguous, has no usable port, or the lock itself is corrupt, in which case wfa still fails closed and asks a human.

## States

| State | Action |
|---|---|
| `completed` | Final. Use the returned text. |
| `pending` / `queued` / `running` / `thinking` / `streaming` / `stalled` | Keep reading the same task; `stalled` text is not final. |
| `unconfirmed` | Stop. Do not present the text as final. |
| `needs_user` / `needs_human` | Ask the user to act, or stop for human intervention. |
| `tab_missing` / `failed` | Report the failure. Do not resend. |

A `--wait` timeout only ends the current observation window. It never means the provider failed and never authorizes resubmission.

## Hard constraints

- Submit a prompt once; use the returned task ID with `wfa read`. Never auto-resend after any failure, timeout, or ambiguous outcome.
- `read` is read-only: do not type, click, submit, activate or close a tab, delete a conversation, retry, or switch conversations.
- Only `completed` is a final answer. Never treat partial, `stalled`, or `unconfirmed` text as complete.
- Preserve the provider's answer faithfully. Separate any requested independent analysis from the provider's original answer.
- Never write provider-generated code into the repository yourself.
- If `wfa` itself fails or misbehaves, only record how to reproduce it (`wfa debug repro --task-id <id> --step "..."`). Never modify or fix `wfa` itself. Failures are also recorded automatically in the default-ON debug log (`<WFA_HOME>/debug.log`; opt out with `--no-debug-log` or `WFA_DEBUG_LOG=0`); concurrent appends are serialized through the store lock, so no entry is lost.
- Input-event evidence (round 65, F10, diagnostic only): with `WFA_INPUT_TRACE=1`, a turn records per-char keydown and mouse samples from the work tab into the turn evidence (`evidence.inputTrace`) — use it when a send went unconfirmed and you need to know whether the keystrokes and the click actually reached the page. Off by default; never on for routine turns.

Full command reference: `README.md`; `wfa cdp --help`.
