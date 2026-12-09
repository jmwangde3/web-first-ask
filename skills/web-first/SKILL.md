---
name: web-first
description: Delegate questions, research, and code tasks to ChatGPT, Gemini, or Claude Web via the local wfa CLI (`wfa cdp` / `wfa broker`). Use whenever the user names `wfa` or asks to consult web AI providers.
---

# Web-First Ask (WFA)

When the user names `wfa` (or delegates to ChatGPT / Gemini / Claude via browser), invoke `wfa` directly without over-thinking: the local agent must not answer the delegated question itself or replace the provider's conclusion.

## Commands

- `wfa cdp ask (--provider <chatgpt|gemini|claude> | --providers <csv>) [--gemini-mode task|chat] [--code-task] [--file <path>] [--download-dir <dir>] [--cleanup | --no-cleanup] [--fallback-bundle] [--no-debug] --prompt "<prompt>"` — blocking ask. Choose one provider with `--provider` or a comma-separated provider list with `--providers` (for example, `--providers gemini,chatgpt`). The list accepts ChatGPT, Gemini, and Claude. New Gemini sessions default to `task`.
- `wfa send --provider <chatgpt|gemini|claude> --prompt "<prompt>" --json` — submit once to one provider. Read `id` from the JSON handle, then pass it to `wfa read --task-id <id>`.
- `wfa read --task-id <id> --wait <seconds> --json` — read-only poll until `completed`.
- `wfa read --url <conversation-url> --wait <seconds> --json` — read an existing conversation without sending.
- `wfa cdp open --mode visible` — open/adopt managed Chrome visibly without a resident broker (`login --keep-open` keeps Chrome open after login).
- `wfa cdp extract (--input <file> | --task-id <id>) --out-dir <dir>` — integrity-checked `FILE:` extraction.
- `wfa cdp download (--url <url> | --task-id <id>) [--download-dir <dir>] [--match <substr>] [--last-turn]` — download attachments from an existing conversation with CDP cancel/timeout diagnostics and SHA-256.
- `wfa cdp cleanup (--task-id <id> | --all | --keep-unfinished [--keep-named])` — delete conversations created by `wfa` (reuses a single tab).
- `wfa cdp cleanup --url-file <file> --provider <chatgpt|gemini|claude> [--dry-run] [--json]` — batch-delete reviewed HTTPS URLs (one per line, UTF-8). Preview with `--dry-run` first. Explicit URLs may be absent from local records; uses one working tab with 4–6 s random pacing and a 60–180 s pause every 15 items.
- `wfa cdp log-issue --repro "<steps>" [--command "<cmd>"] [--provider <p>] [--task-id <id>]` — append reproduction steps to `<wfa-home>/debug-issues.md`.

## States

- `completed`: final answer; return faithfully.
- `pending` / `queued` / `running` / `thinking` / `streaming` / `stalled`: keep calling `wfa read --task-id <id>`; never treat partial text or `--wait` timeout as failure or resend authorization.
- `unconfirmed` / `tab_missing` / `failed` / `needs_user` / `needs_human`: stop and report; never auto-resend.

## Hard Rules

- **Multi-provider default = single concurrent call**: when asking 2+ providers the same prompt, run one `wfa cdp ask --providers <csv>` call. Each provider has its own tab or session and artifact files. A shared browser does not share provider answers. Follow the risk-control stop rule below if any provider reports a restriction. Do **not** split into sequential `--provider` calls unless a workflow specifically requires single-provider async (`wfa send` + `wfa read`).
- **Risk-control / usage-limit immediate stop**: whenever **any** provider triggers **any** risk control, account/service restriction, anti-bot challenge, CAPTCHA, Cloudflare, `/sorry`, or rate/usage limit (`account_restricted`, `risk_control_halted`, `human_verification_required`, `provider_rate_limited`, `riskControlDetected: true`, `stopImmediately: true`, "Review service restriction" / "查看服务使用限制"), **stop ALL `wfa` operations immediately** (never retry, probe, switch commands, or run `wfa cdp reset-risk-halt` without explicit user confirmation) and **report to the user right away**.
- **Submit once; never auto-resend**: poll with the returned handle `id`; `read` is strictly read-only (no typing, clicking, submitting, closing tabs, deleting conversations, or retrying).
- **Code-modification bundle rule**: for any task that modifies code—**including same-conversation (`--conversation-id`) follow-ups whenever local `HEAD` has moved**—**always attach a fresh repository bundle** via explicit `--code-task` (`--file` alone is transport only and does not authorize code-task bundling) rather than pasting only a GitHub URL/commit, and instruct the provider to run `git apply --check` and full `npm test` (see `docs/provider-capabilities.md`).
- **Debug mode is ON by default**: whenever `wfa` fails or behaves unexpectedly, record **only how to reproduce it** via `wfa cdp log-issue --repro "<steps>"` (saved to `<wfa-home>/debug-issues.md`; failed commands auto-log unless `--no-debug` / `WFA_DEBUG=0`). **Do not attempt to fix or modify `wfa` itself.**
- **Local context & attribution**: if a provider asks about local context, the local agent answers it first (ask the user instead of guessing when uncertain); clearly separate any requested local analysis from the provider's original answer.
