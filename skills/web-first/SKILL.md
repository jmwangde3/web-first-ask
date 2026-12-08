---
name: web-first
description: Delegate questions, research, and code tasks to ChatGPT, Gemini, or Claude Web via the local wfa CLI (`wfa cdp` / `wfa broker`). Use whenever the user names `wfa` or asks to consult web AI providers.
---

# Web-First Ask (WFA)

When the user names `wfa` (or delegates to ChatGPT / Gemini / Claude via browser), invoke `wfa` directly without over-thinking: the local agent must not answer the delegated question itself or replace the provider's conclusion.

## Commands

- `wfa send --provider <chatgpt|gemini|claude> --prompt "<prompt>" --json` — submit once, return task handle.
- `wfa read --task-id <id> --wait <seconds> --json` — read-only poll until `completed`.
- `wfa read --url <conversation-url> --wait <seconds> --json` — read an existing conversation without sending.
- `wfa cdp ask [--provider <chatgpt|gemini|claude> | --providers chatgpt,gemini] [--gemini-mode task|chat] [--code-task] [--file <path>] [--download-dir <dir>] [--cleanup | --no-cleanup] [--fallback-bundle] [--no-debug] --prompt "<prompt>"` — blocking ask (omitting `--provider` defaults to `chatgpt,gemini`; new Gemini sessions default to `task`).
- `wfa cdp extract (--input <file> | --task-id <id>) --out-dir <dir>` — integrity-checked `FILE:` extraction.
- `wfa cdp download (--url <url> | --task-id <id>) [--download-dir <dir>] [--match <substr>] [--last-turn]` — download attachments from an existing conversation with CDP cancel/timeout diagnostics and SHA-256.
- `wfa cdp cleanup (--task-id <id> | --all | --keep-unfinished [--keep-named])` — delete conversations created by `wfa` (reuses a single tab).
- `wfa cdp cleanup --url-file <file> --provider <chatgpt|gemini|claude> [--dry-run] [--json]` — one reviewed HTTPS conversation URL per line in a UTF-8 file. Preview with `--dry-run` first. Explicit URLs may be absent from local records. Use one batch call to reuse a single working tab and retain WFA’s random 4–6 second pacing and default 60–180 second pause every 15 items.
- `wfa cdp log-issue --repro "<steps>" [--command "<cmd>"] [--provider <p>] [--task-id <id>]` — append reproduction steps to `<wfa-home>/debug-issues.md`.

## States

- `completed`: final answer; return faithfully.
- `pending` / `queued` / `running` / `thinking` / `streaming` / `stalled`: continue calling `wfa read --task-id <id>`; never treat partial text or `--wait` timeout as failure or resend authorization.
- `unconfirmed` / `tab_missing` / `failed` / `needs_user` / `needs_human`: stop and report; never auto-resend.

## Hard Rules

- **Risk-control / usage-limit immediate stop**: whenever **any** provider triggers **any** risk control, account/service restriction, anti-bot challenge, CAPTCHA, Cloudflare, `/sorry`, or rate/usage limit (`account_restricted`, `risk_control_halted`, `human_verification_required`, `provider_rate_limited`, `riskControlDetected: true`, `stopImmediately: true`, "Review service restriction" / "查看服务使用限制"), **stop ALL `wfa` operations immediately** (never retry, probe, switch commands, or run `wfa cdp reset-risk-halt` without explicit user confirmation) and **report to the user right away**.
- **Debug mode is ON by default**: whenever `wfa` fails or behaves unexpectedly, record **only how to reproduce it** via `wfa cdp log-issue --repro "<steps>"` (saved to `<wfa-home>/debug-issues.md`; failed commands are also auto-logged unless `--no-debug` / `WFA_DEBUG=0`). **Do not attempt to fix or modify `wfa` itself.**
- For any task that modifies code—**including same-conversation (`--conversation-id`) follow-ups for incremental fixes whenever local `HEAD` has moved**—**always attach a fresh repository bundle** (must pass explicit `--code-task`; `--file` alone is transport only and does not authorize code-task bundling) rather than pasting only a GitHub URL/commit, and instruct the provider to run `git apply --check` and full `npm test` (see `docs/provider-capabilities.md`).
- Submit once; poll by returned `taskId`.
- `read` is strictly read-only (no typing, clicking, submitting, closing tabs, deleting conversations, or retrying).
- If a provider asks about local context, the local agent answers it first; if a decision is uncertain, ask the user instead of guessing.
- Clearly separate any requested local analysis from the provider's original answer.
- `wfa cdp open --mode visible` — open/adopt managed Chrome visibly without a resident broker (`login --keep-open` keeps Chrome open after login).
