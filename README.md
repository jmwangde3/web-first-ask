# web-first-ask (`wfa`)

**Standalone native CDP CLI + slim Codex Skill for delegating research, review, and code tasks to ChatGPT, Gemini, and Claude Web.**

Current version: **1.2.0** — standalone native CDP engine (`wfa cdp` / `wfa broker`) with zero runtime npm dependencies. See [docs/implementation-overview.md](docs/implementation-overview.md) and [CHANGELOG.md](CHANGELOG.md).

## Overview

- **Zero external orchestration dependency**: drives a single managed local Chrome/Chromium profile directly over the Chrome DevTools Protocol (`src/browser/*`) through a resident loopback broker (`src/broker/*`).
- **Multi-provider delegation**: supports **ChatGPT Web**, **Gemini Web** (new sessions default to `task` mode), and **Claude Web**. Use `--provider` for one provider or `--providers gemini,chatgpt` to run both in parallel.
- **Heavy CLI, slim Skill**: `skills/web-first/SKILL.md` stays concise (<40 lines, with YAML frontmatter for Codex / skills-manager) so local agents invoke `wfa` directly without burning context tokens.
- **Default-ON debug logging**: failed commands are automatically logged to `<wfa-home>/debug-issues.md` (512 KB rotation; opt out via `--no-debug` or `WFA_DEBUG=0`), and agents can append repro steps via `wfa cdp log-issue --repro "<steps>"`.

## Architecture

```text
Local Agent (Codex / CLI user)
  └─ `wfa` CLI (zero runtime dependencies, Node.js >= 22.15.0)
       ├─ Native CDP Engine & Loopback Broker (primary path: `wfa cdp` / `wfa broker` / `wfa send` / `wfa read`)
       │    ├─ src/broker/*               loopback queue (3/provider, 6 total), journal, idempotency, D17-Lite safety queue
       │    ├─ src/browser/recovery.js    browser.lock state machine (ADOPT / SAFE_START / RECOVERY_REQUIRED)
       │    ├─ src/browser/cdp.js         zero-dependency WebSocket CDP client (no Runtime.enable)
       │    ├─ src/browser/driver.js      page lifecycle, uploads, completion polling, scoped downloads
       │    └─ src/browser/adapters/*     ChatGPT / Gemini / Claude EN+ZH DOM adapters & download-scope LCA
       └─ Legacy `ask-bridge` fallback    optional legacy commands (`wfa ask` / `code` / `compare`; not required)
```

## Requirements

- **Node.js**: `>= 22.15.0`
- **Browser**: local Google Chrome or Chromium (one shared managed profile under `<wfa-home>/chrome-profile`)
- **Zero runtime npm dependencies** (`ask-bridge` is **not** required for the native CDP path)

## Installation

```bash
git clone https://github.com/jmwangde3/web-first-ask.git
cd web-first-ask
npm link
```

Install or sync the Codex Skill:

```bash
# Default Codex skills directory (~/.codex/skills/web-first/SKILL.md)
wfa install-skill

# Or an explicit skills-manager directory
wfa install-skill --target <path-to-skills-dir>
```

Verify environment health:

```bash
wfa cdp doctor
```

## First-Time Login & Visible Browser

Log in once in the managed Chrome profile (persistent cookies survive normal closes and restarts):

```bash
wfa cdp login --provider chatgpt --keep-open
wfa cdp login --provider claude --keep-open
```

To open or inspect the managed browser visibly at any time without starting a resident broker:

```bash
wfa cdp open --mode visible
```

Subsequent commands automatically `ADOPT` the running managed Chrome instance when its profile owner and CDP port verify cleanly.

## Everyday Commands

### 1. Blocking Ask (`wfa cdp ask`)

```bash
# Concurrent multi-provider ask (ChatGPT + Gemini)
wfa cdp ask --providers chatgpt,gemini --prompt "Compare approaches A and B"

# Single provider with explicit code-task repository bundle
wfa cdp ask --provider chatgpt --code-task --prompt "Fix bug X and return a git diff"

# Attach local files or images (repeatable) and auto-download current-turn attachments
wfa cdp ask --provider chatgpt --file ./notes.md --file ./screenshot.png --download-dir ./out --prompt "Review these"

# Continue an existing conversation (keep remote session after completion)
wfa cdp ask --provider chatgpt --conversation-id <id> --no-cleanup --prompt "Follow-up question"
```

- `--code-task` explicitly packages the git repository (`repo.bundle` inside `.zip`) and instructs the provider to run `git apply --check` and full `npm test`. `--file` alone is transport only and does not authorize code-task bundling.
- One-shot new conversations auto-clean up after a verified answer (`--cleanup` default ON; pass `--no-cleanup` to retain). Named/resumed/unfinished conversations are never auto-deleted.

### 2. Non-Blocking Send & Read-Only Poll (`wfa send` / `wfa read`)

```bash
# Submit once, wait for sendCommittedAt, return task handle JSON
wfa send --provider chatgpt --prompt "Long analysis..." --json

# Read-only poll until completed (never types, clicks, submits, or retries)
wfa read --task-id <taskId> --wait 120 --json

# Read an existing conversation URL directly
wfa read --url "https://chatgpt.com/c/..." --wait 60 --out ./answer.md
```

### 3. Download Provider-Produced Attachments (`wfa cdp download`)

```bash
# Download all visible attachments from an existing conversation (defaults to <wfa-home>/downloads)
wfa cdp download --url "https://chatgpt.com/c/..." --json

# Restrict to the latest turn only and/or filter by filename substring
wfa cdp download --url "https://chatgpt.com/c/..." --last-turn --match ".patch" --download-dir ./out --json
```

- `ask --download-dir` defaults to `current_turn` scope via `src/browser/adapters/download-scope.js` (fail-closed `download_scope_unavailable` when 0 user markers exist).
- Standalone `wfa cdp download` defaults to full-page + `--match` with `--last-turn` opt-in, controls-first hydration polling, a bounded 3 s late-button grace window, CDP browser-cancel fast-fail, `mtimeMs` same-name overwrite detection, and SHA-256 verification.

### 4. Extract `FILE:` Blocks (`wfa cdp extract`)

```bash
wfa cdp extract --task-id <taskId> --out-dir ./staged
```

Rejects unclosed code fences and malformed diff hunks before writing files.

### 5. Clean Up `wfa`-Created Conversations (`wfa cdp cleanup`)

```bash
# Delete completed wfa-created sessions while keeping unfinished/named ones
wfa cdp cleanup --keep-unfinished --keep-named

# Delete a specific task or URL, or dry-run first
wfa cdp cleanup --task-id <taskId>
wfa cdp cleanup --all --dry-run
```

Record-based cleanup requires `createdByWfa === true` by default. To clean up a reviewed list of specific conversations, put one HTTPS conversation URL per line in a UTF-8 text file. Use one provider per file. Blank lines and duplicate URLs are ignored.

```bash
wfa cdp cleanup --url-file reviewed-urls.txt --provider gemini --dry-run --json
wfa cdp cleanup --url-file reviewed-urls.txt --provider gemini --json
```

Review the preview first. Explicit URL lists can include conversations missing from local WFA records, so list only conversations you intend to delete. Cleanup skips URLs already marked deleted and conversations recorded as preexisting. The batch reuses one working tab, with randomized 4–6 second gaps and a randomized 60–180 second pause after every 15 items by default. Verified results are recorded in `cleanup-deleted.json`.

### 6. Safety Recovery & Debug Logging

```bash
# Reset safety latches ONLY after explicitly confirming recovery
wfa cdp reset-risk-halt
wfa cdp reset-gemini-quarantine

# Record reproduction steps for a wfa issue
wfa cdp log-issue --repro "Steps to reproduce..."
```

## Concurrency, Anti-Risk-Control & Safety Model

- **Broker scheduler**: defaults to **3 concurrent turns per provider / 6 total** (configurable up to 4+4), strictly serial within the same conversation and parallel across independent conversations.
- **Anti-burst pacing & humanization**:
  - `1–2 s` casual spacing, `4–6 s` batch spacing, `60–180 s` batch pauses (`src/browser/pacer.js`);
  - Per-provider 5-minute sliding-window density guard, default 12 submissions / 5 min (`src/browser/density-guard.js`);
  - `3–5 s` same-provider submit stagger and `5–8 s` tab-open stagger (`src/browser/stagger.js`);
  - Curved Bezier/Fitts mouse paths and character-by-character typing for short single-line prompts (`<= 120` chars; `src/browser/humanize.js`);
  - Positive on-screen cold-launch + `sinkWindowToBottom` for background non-interference, WebRTC non-proxied UDP leak protection, and `Asia/Tokyo` timezone consistency.
- **Global `risk-halt` + independent `gemini-quarantine`**:
  - Any risk-control, account/service restriction, anti-bot challenge (`/sorry`, Cloudflare, CAPTCHA), or rate/usage limit immediately latches persistent fail-closed stops (`risk-control-halt.json`, plus `gemini-quarantine.json` for Gemini restrictions), aborts queued/active turns, and rejects new `/turns` with HTTP `423`.
  - Broker serializes safety-state disk mutations (`runSafetyMutation`), enforces a final zero-`await` `/turns` admission gate, persists UUID `eventId` on both latches, verifies `expectedEventId` on resets, blocks global clear if Gemini quarantine failed to persist, and refuses offline CLI deletes when a live broker PID exists (`BROKER_ALIVE_UNREACHABLE`).
- **No blind resends**: committed turns are journaled; lost connections report `409 previously_submitted_uncertain` rather than auto-retrying.

## Legacy `ask-bridge` Fallback

The older `wfa ask` / `wfa code` / `wfa compare` commands remain available as a legacy fallback if `ask-bridge` is installed on `PATH`, but are no longer required or extended. Historical `ask-bridge` 0.4.0 defects (U1–U19) are archived in [docs/known-issues.md](docs/known-issues.md).

## Documentation

| Document | Purpose |
|---|---|
| [docs/implementation-overview.md](docs/implementation-overview.md) | Requirement-to-implementation mapping, added features, and command cheat sheet |
| [docs/requirements.md](docs/requirements.md) | Product requirements baseline and operational constraints |
| [docs/backlog.md](docs/backlog.md) | Feature status, P49–P58 closeout summary, and deferred enhancements |
| [docs/provider-capabilities.md](docs/provider-capabilities.md) | Verified ChatGPT / Gemini Chat / Gemini Task sandbox environments |
| [docs/SECURITY.md](docs/SECURITY.md) | Local state directory (`<wfa-home>`), permissions, and privacy guardrails |
| [docs/known-issues.md](docs/known-issues.md) | Historical archive of legacy `ask-bridge` defects (U1–U19) |
| [CHANGELOG.md](CHANGELOG.md) | Release history |

## Development

```bash
npm run check
npm test
```
