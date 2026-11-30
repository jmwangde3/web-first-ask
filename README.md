# web-first-ask

`web-first-ask` (`wfa`) is a local, zero-runtime-dependency Node.js CLI and Skill for delegating work to the logged-in ChatGPT, Gemini and Claude web applications through Chrome DevTools Protocol (CDP). The native CDP engine and its local broker are the supported execution path; ask-bridge is not required.

- **Node.js:** `>=22.15.0`
- **Browser:** Google Chrome or Chromium with a persistent WFA profile
- **Providers:** ChatGPT and Gemini are the default pair; Claude is optional. Round-2/3 live evidence covers ChatGPT/Gemini 4+4 concurrency and ChatGPT/Gemini/Claude send, read or one-off cleanup paths; the full Claude login/attachment/download matrix remains open
- **Concurrency:** broker limit is **4 generations per provider / 8 total**, so 4 Gemini + 4 ChatGPT can run concurrently
- **Safety:** one turn at a time per provider+conversation; uncertain submissions are never automatically resent

## Install

From a checkout, using PowerShell:

```powershell
npm install -g .
wfa doctor
wfa install-skill
```

`wfa install-skill` installs `skills/web-first/SKILL.md` for Codex by default. Use `--target workbuddy` or `--target <directory>` for another supported Skill location.

## First-time login

Use the native CDP login command. It opens a visible browser so the user can complete sign-in and any required verification:

```powershell
wfa cdp login --provider chatgpt
wfa cdp login --provider gemini
# Optional; Claude's full login/attachment/download matrix remains unverified.
wfa cdp login --provider claude
```

The native browser profile is stored under `WFA_HOME` (or the platform default WFA data directory) and persists between runs. `wfa login` is a legacy ask-bridge command; it is not needed for the native path.

## Common commands

Ask one provider:

```powershell
wfa cdp ask --provider gemini --gemini-mode task --prompt-file .\question.md
```

Ask ChatGPT and Gemini in parallel, saving separate results:

```powershell
wfa cdp ask --providers chatgpt,gemini --prompt-file .\question.md --out-dir .\runs\review-01
```

Ask all supported adapters:

```powershell
wfa cdp ask --providers chatgpt,gemini,claude --prompt-file .\question.md
```

Submit without waiting, then read the same task:

```powershell
wfa send --provider chatgpt --prompt-file .\question.md --json
wfa read --task-id <turn-id> --wait 30 --json
```

Attach files, capture provider downloads, or package the current Git working tree for a code task:

```powershell
wfa cdp ask --provider chatgpt --file .\spec.pdf --download-dir .\downloads --prompt "Review the attached specification."
wfa cdp ask --provider gemini --code-task --workspace . --prompt "Implement the requested change."
```

### Repository snapshots for code tasks

`--code-task` is **per invocation**, not per conversation. Every turn that asks a provider to inspect or modify code must include it, including an incremental repair follow-up in the same `--conversation-id` after local `HEAD` has changed. The flag rebuilds the package from the current checkout for that turn; a snapshot attached to an earlier turn is not refreshed or reused. The generated provider instructions identify the new attachment as authoritative and superseding earlier snapshots and commit references in the conversation.

Pure discussion or clarification does not need `--code-task`. WFA never auto-packages or uploads the repository merely because a named conversation is continued. For a named conversation without the flag, human-readable `cdp ask` and `broker ask` may print a one-line reminder only; they do not inspect Git or create an archive. JSON mode suppresses this reminder. `--code-task` is currently single-provider only, not available for `--providers` fan-out.

```powershell
# First code-change turn
wfa cdp ask --provider chatgpt --conversation-id wfa-repair --code-task --prompt-file .\first-fix.md
# After committing locally, attach a fresh snapshot for the incremental repair
wfa cdp ask --provider chatgpt --conversation-id wfa-repair --code-task --prompt-file .\incremental-fix.md
# Pure discussion: no repository upload
wfa cdp ask --provider chatgpt --conversation-id wfa-repair --prompt "Clarify the previous explanation; do not change code."
```

Extract complete `FILE:` blocks from an answer into a separate output directory (the extractor verifies the result and refuses truncated blocks):

```powershell
wfa cdp extract --input .\answer.md --out-dir .\extracted
```

Inspect the broker and its turns:

```powershell
wfa broker start
wfa broker status
wfa broker turns
wfa broker wait <turn-id> --timeout 900
wfa broker stop
```

Preview or perform cleanup of conversations created by WFA:

```powershell
wfa cdp cleanup --all --dry-run
wfa cdp cleanup --all --keep-unfinished
```

The cleanup command never targets pre-existing conversations. One-off `cdp ask` and fan-out runs automatically delete their newly created conversations after a completed result unless `--no-cleanup` is supplied; named/continued conversations and non-completed turns are retained.

## Concurrency and isolation

The broker scheduler enforces:

- At most **4 running turns per provider** and **8 total**.
- ChatGPT and Gemini can each have four independent generations in flight at the same time.
- Different conversations can run in parallel. The same provider+conversation is serialized by its conversation-scoped turn lock.
- A single fan-out request submits one turn per selected provider. `--serial` makes only that fan-out invocation sequential; it does not change broker-wide limits.

The resolution of the concurrency wording conflict is explicit: `docs/requirements.md` §II.2 prevails over the older one-per-provider wording in `AGENTS.md`. `AGENTS.md` now records the 4-per-provider / 8-total limit.

## Completion, recovery and data handling

- Gemini new conversations default to **Task** mode. `--gemini-mode chat` selects Chat; `--mode background|visible|headless` controls the browser window, not the Gemini page mode.
- The broker uses request-ID + payload-fingerprint idempotency. A replay with the same request and payload returns the existing turn; a changed payload under the same request ID is rejected.
- A committed or ambiguous send is never blindly retried. Use the existing turn ID to inspect it. Only a proven pre-submit failure is eligible for a retry.
- Gemini's 420-second stall boundary is a classification point, not an automatic failure. A responsive page with `pendingCount > 0` remains alive and continues within a bounded wait budget; a positive pending count is never treated as completion. The hard timeout remains the final bound.
- Cloudflare / human-verification pages are detected and parked for manual intervention. WFA does not attempt to solve challenges.
- Background reads do not implicitly activate their target. Round-2/3 Windows sampling also verified that background one-off cleanup leaves the WFA Chrome window minimized and the unrelated foreground application unchanged. Visible-mode cleanup intentionally retains explicit activation.
- Off-origin login recovery is opt-in (`--recover-off-origin`). Without it, WFA does not redirect a tab away from an authentication or 2FA flow.
- Prompt and response bodies are not written to the task ledger. The ledger stores identifiers, hashes, provider state and paths; answer text is kept only in result artifacts. Automatic debug entries store error codes and safe static summaries, not raw exception messages that could contain prompt or response fragments.

## Cleanup and interaction pacing

Bulk cleanup uses one provider tab and navigates it between eligible WFA-created conversations instead of opening one tab per item. It applies randomized short pauses between actions/deletions and a longer pause between batches. `--dry-run` does not open a browser. `--keep-unfinished` protects conversations with queued, running, `needs_human` or `takeover` turns.

Provider interaction uses randomized action delays, a per-provider new-session stagger, a density limiter, randomized click points inside verified button bounds, and trusted CDP mouse events. F10-style humanized keystroke timing and curved mouse trajectories remain opt-in/deferred; direct trusted clicks are the default.

## Diagnostics

Debug logging is enabled by default. Failed commands record a timestamp, command category, error code and a safe summary. Use:

```powershell
wfa debug show --limit 20
wfa debug repro --task-id <turn-id> --step "Describe the exact reproduction steps."
```

Disable automatic logging for a command with `--no-debug-log`, or set `WFA_DEBUG_LOG=0`. Do not put prompts, responses, secrets or attachment contents in reproduction notes.

`wfa doctor` checks the Node/Chrome environment and reports a missing legacy ask-bridge binary as a warning; that binary is not required by the native CDP path.

## Development and verification

```powershell
npm run check
npm test
```

The automated suite uses mocked CDP/provider DOMs and filesystem fault injection. It does not replace live acceptance checks against real provider pages, real downloads, long Gemini pauses, or Windows file-sharing semantics. Background read/one-off-cleanup focus isolation passed the round-2/3 Windows sampling; the full Claude login/attachment/download matrix, D5 pause distribution, and D13 Windows lock-contention run remain open.

## Project structure

- `src/browser/`: Chrome lifecycle/recovery, CDP transport, provider adapters, conversation state and browser interaction
- `src/engines/`: `wfa cdp` ask/read/cleanup/extract flows, fan-out, staging and repository fallback
- `src/broker/`: authenticated loopback queue, turn scheduler, idempotency, persistence and recovery
- `src/task-protocol.js`: durable request identity and target binding for safe read-back
- `src/stall-alive.js`, `src/stall-measurement.js`: bounded long-generation liveness policy and pause measurements
- `skills/web-first/SKILL.md`: agent-facing operating rules
- `docs/requirements.md`, `docs/backlog.md`, `docs/known-issues.md`: product requirements, defect catalogue and outstanding verification
