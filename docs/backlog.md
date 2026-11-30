# Backlog — open defects and planned work

> **Current accepted main baseline:** `1786171f04b65537a98e05f6e80837239c886844` (2026-11-30), including round-2 and round-3 repairs.
> The `neon` and `muse` snapshots remain reference-only; current status separates automated coverage from live evidence.
> This document is the source of truth for remaining acceptance work; historical reproduction details are retained.

This is the **wfa-side** list: defects in the native CDP engine (`wfa cdp`), the broker (`wfa broker`) and the
provider adapters. Upstream ask-bridge defects (U1–U19) live in [`known-issues.md`](known-issues.md).

Current main baseline: `1786171f04b65537a98e05f6e80837239c886844` (2026-11-30; Node.js >= 22.15, zero runtime dependencies).
The initial main patch was based on `db77c09`; round-2 and round-3 fixes are already included in this HEAD.
Automated test results and live Windows/provider evidence are recorded separately below.

## Verified provider sandbox capabilities (2026-11-26)

| Provider / mode | GitHub access | Verified sandbox runtime | Code modification & test capability |
|---|---|---|---|
| **ChatGPT Web** | GitHub API reads files/trees at a commit; **cannot `git clone`** (container cannot resolve `github.com`, forced IP also fails) | Git `2.47.3`, Node `22.16.0`, npm `10.9.2` | Given a `git bundle` or `.git` zip, can clone locally, run `git apply --check` / `--stat`, and run full `npm test` |
| **Gemini Chat** | **Cannot read GitHub** | Python `3.10` only (no `node`, `npm`, `git`, or `patch`) | Can unzip source archive, edit code, and emit `diff -u` patches; **cannot run `npm test`** |
| **Gemini Task** | **Pro accounts can `git clone`**; Free accounts cannot | Node `18.20.4`, npm `9.2.0` (no internet for installing deps) | Can run offline checks in sandbox (note Node 18 vs `>=22.15` engine requirement) |

**Default code-task rule (per invocation):** every provider turn that inspects or modifies code must pass `--code-task` on that exact `wfa cdp ask` or `wfa broker ask` invocation. Repeat it for every code-changing follow-up in the same `--conversation-id`, especially after local `HEAD` changes; a prior turn's repository attachment is stale historical context, not a refreshed snapshot. The generated provider instructions mark each newly attached package as authoritative for that turn and superseding earlier snapshot/commit references. The CLI packages the current checkout only when this flag is explicitly supplied. Without it, a named-conversation reminder may be printed in human mode, but no Git inspection, archive creation or upload occurs. Pure discussion/clarification does not need the flag. `--code-task` is single-provider only (not `--providers` fan-out); use a fresh request ID for a changed payload. Instruct the provider to run `git apply --check` and the checks its sandbox supports, and require the local agent to run the full `npm test`.

The defect descriptions below retain their original reproduction notes. The status section at the end records the
current implementation, independent acceptance evidence, and the live checks that remain blocked or unverified.

## How to validate a fix

```bash
npm test          # run the full current suite; report exact pass/fail/skip counts
npm run check     # syntax check
wfa doctor        # Node / Chrome availability
wfa cdp login --provider chatgpt   # or gemini, visible window for manual login
```

House rules (see [`CONTRIBUTING.md`](../CONTRIBUTING.md)):

- never auto-resend an uncertain prompt;
- keep runtime dependencies at zero;
- add a focused regression test for every behaviour change;
- do not claim live-browser validation unless you actually ran it.

---

## Defects

### D1 — a `--no-wait` turn loses its broker and can never finish (P1)

**Symptom.** `wfa cdp ask --no-wait` returns `state: "running"` and a broker is started, but the broker exits
after its idle timeout while the turn is still running. Nothing advances the turn afterwards.

**Repro.**

```bash
wfa broker stop
wfa cdp ask --provider chatgpt --prompt "reply with one letter: E" --mode background --no-wait --json
# -> { "state": "running", "poll": "wfa read --task-id <id>" }
wfa broker status --json          # after ~30 s: { "running": false }
wfa cdp read --task-id <id> --provider chatgpt --mode background
# -> BROKER_UNREACHABLE: Persisted turn <id> exists, but its broker is not running
#    (submissionState=committed, safeToResend=false)
```

The prompt *was* submitted and the provider is still generating; only the local process that would poll the
page is gone. The turn can still be read with `--url` if you know the conversation URL.

**Where.** `src/broker/server.js` idle timer; broker lifecycle in `src/broker/client.js`.

**Expected.** A broker must not idle out while it owns a non-terminal turn. It may exit after the last turn
reaches a terminal state, or on an explicit `wfa broker stop`.

**Acceptance.** Regression test: submit `--no-wait`, wait past the idle threshold, and the turn must still be
readable and reach `completed`. Real-browser run survives a 10-minute generation.

---

### D2 — first read after reopening a tab returns `unconfirmed` (P1)

**Symptom.** Reading a conversation that has no open tab reopens it and samples the page before the message
list has rendered, so the read reports an empty conversation.

**Repro.**

```bash
wfa cdp read --url https://chatgpt.com/c/<conversation-with-no-open-tab> --provider chatgpt --json
# -> userTurns: 0, text: "", status: "unconfirmed", reason: "no_positive_completion_signal"   (3.1 s)
# same URL again, 5 s later
# -> userTurns: 1, text: "<full answer>", status: "completed"
```

**Where.** `src/engines/cdp-read.js` — the reopen branch (`openTab` → immediate sample). Same class of problem
as reading a freshly loaded page after a cold start.

**Expected.** After opening a tab, poll until message nodes appear (or a bounded timeout, ~10 s) before deciding.
A genuinely empty conversation must still return `unconfirmed`.

**Acceptance.** First read of a real conversation returns `completed` with full text; an empty conversation
still returns `unconfirmed`; no fixed `sleep` left in the path.

*(Good first issue — the change is local and the failure is deterministic.)*

---

### D3 — attachment upload is reported as success while nothing was attached (P1)

**Confirmed in stabilization-v2 live acceptance (2026-11-30).** `expandAttachmentInputs` classifies image
extensions into `expanded.images`, but both native `wfa cdp ask --file` and `wfa broker ask --file` forwarded
only `expanded.files`. A `.png` was therefore omitted from the turn payload; ChatGPT and Gemini both submitted
the prompt without the image and returned `completed`. This is a silent loss, not an upload-selector failure.

The same live matrix found a second Gemini-specific fail-closed mismatch: a valid `.docx` chip was visibly
rendered with only its stem (`d3-sample`, plus a duplicate suffix) and no `docx` badge, so the pre-submit
matcher rejected it as `ATTACH_UPLOAD_FAILED`. This did not submit the prompt, but blocked a valid attachment.

**Stabilization-v3 outcome (2026-11-30): FAIL on ChatGPT images; Gemini blocked.** The v3 patch correctly
restored `expanded.images` to both CLI payloads and kept mixed batches grouped, but the live ChatGPT PNG/JPG
and TXT+PNG runs still failed closed. The selected `accept="image/*,video/*"` input remained empty after
`DOM.setFileInputFiles`; the live DOM census also showed a distinct `aria-label="添加照片"` input and two
responsive sets of hidden file inputs. A protocol-success response was therefore not evidence that the active
composer had accepted the file. The same account's Gemini page showed `查看服务使用限制`, so Gemini's live
matrix remained blocked rather than failed.

**Stabilization-v4 repair attempt.** ChatGPT image files now use a trusted click on the composer attachment
trigger with `Page.setInterceptFileChooserDialog` enabled. WFA subscribes to `Page.fileChooserOpened` before
the click and injects files into the exact `backendNodeId` Chrome reports for the active file chooser. If the
trigger opens a menu, WFA only clicks one unambiguous, explicitly photo-labelled action; it does not guess
among hidden inputs or treat `disabled=false` as proof of activation. Successful chooser details (file names,
mode, frame, backend node and target input attributes) are retained in turn evidence as `attachmentUpload`.
If no chooser event arrives, the upload fails closed and diagnostics preserve trigger/menu/event evidence.
Document uploads, Gemini upload flow, DOCX stem matching, and the CLI `expanded.images` transport remain unchanged.

**Acceptance.** On Windows/Chrome, verify ChatGPT `.png` and `.jpg` individually, then TXT+PNG mixed upload.
For every image, capture the trusted click, `Page.fileChooserOpened` mode/frame/backendNodeId, the exact
`DOM.setFileInputFiles` target, visible pre-submit chip, new user-turn attachment evidence, and a provider
answer demonstrating the image was received. Confirm a missing chooser event never submits the prompt and
never reports `completed`. Also rerun ChatGPT DOCX as a control; Gemini PNG/JPG/mixed/DOCX remains a separate
live matrix once the account usage-limit page clears. Automated tests do not replace these live round-trips.

---

### D4 — `wfa cdp read` returns only the first line of long answers (P1)

**Symptom.** For long provider answers the CLI returns a fragment — typically the first line — while the page
contains the full text.

**Measured.**

| Case | CLI returned | Page contained |
|---|---|---|
| Gemini answer during a long turn | 30–35 chars | 600+ chars in `model-response` |
| ChatGPT 39 KB patch answer | 13 diff sections | 14 diff sections |

**Where.** The read extraction path in `src/engines/cdp-read.js` / the provider adapters, when the answer is
still streaming (`pending > 0`) or when the body is long.

**Expected.** Return the full answer text; if a partial read is unavoidable, mark it explicitly instead of
returning a short string that looks complete.

**Acceptance.** For a 5 000+ character answer, the CLI output matches the DOM text; existing short-answer
behaviour is unchanged.

---

### D5 — Gemini long answers pause for five minutes or more in background mode (P1; measurement collected, decision provisional)

**Measured 2026-11-25.** With the window hidden (`visibility=hidden`):

- `.pending` stayed at 378 for more than five minutes with no text change;
- the answer then completed with 7 803 characters;
- the same kind of task in `visible` mode finished in 41 s.

**Why it matters.** `stallTimeoutMs` now defaults to 420 s. If the pause exceeds that, a healthy turn is
declared `stalled`. The default was raised from 180 s because of this behaviour, but the distribution is still
unknown.

**Measurement (2026-11-30 stabilization-v2).** Five distinct sequential background Gemini tasks completed.
The official pause logs recorded 20 events: 9 pauses (6 completed, 3 open/censored), 0 timed out; completed
pause p50 was 91,417 ms and p90/max was 145,432 ms. No completed pause exceeded 420 s, and no stall decision
was recorded. The 420 s threshold therefore remains **PROVISIONAL**; five runs are evidence, not a guarantee
for all long tasks.

**Remaining task.** Keep collecting pause logs during ordinary long Gemini tasks. Revisit the threshold only
if a pause approaches/exceeds 420 s, a turn is classified stalled while the page remains alive, or broader
measurement materially changes the distribution.

---

### D6 — continuation blocked by a composer stop-state (P2, intermittent)

**Symptom.** After an answer finishes, the composer can stay in a stop-state for up to ~45 s; a continuation
sent in that window is rejected with `PROMPT_NOT_TYPED` / `composer_stop_state`.

**Current state.** The composer gate only requires *editable + visible + no active stop button*. A continuation
sent on 2026-11-26 succeeded, and the long stop-state did not reproduce. The underlying cause is still unknown.

**Where.** `src/browser/driver.js` composer gate (`ready = editorEditable && editorVisible && !stopActive`).

**What is needed.** A capture from a real occurrence: DOM dump of the stop control, its attributes and how long
it stays. Without that, any change is guesswork.

---

### D7 — Cloudflare interstitial is not parked immediately (P2)

**Symptom.** When a Chrome profile is challenged, `chatgpt.com` serves a `请稍候…` page with an empty body. The
engine reports `human_verification_required`, but the challenged tab is left in place.

**Expected.** Detect the interstitial, switch the tab to `about:blank`, and report the state so a retry does not
inherit the challenged page.

**Where.** `src/browser/driver.js` page-state detection; `src/browser/launch.js`.

*(Good first issue — detection is already implemented elsewhere, this is about parking the tab.)*

---

### D8 — background reads must not restore or raise Chrome (P2; CLOSED 2026-11-30)

**Symptom.** An off-screen but non-minimized Chrome window can be raised by a read-time `Target.activateTarget`.

**Expected.** Background Chrome starts minimized and off-screen; background reads use the attached CDP session
without implicit tab activation. Explicit activation is opt-in for visible-browser callers.

**Where.** `src/browser/driver.js` read path; `src/browser/launch.js` window placement; `src/broker/client.js` live-page probe.

**Resolution and acceptance.** Background reads no longer activate targets; background one-off cleanup also avoids activation while retaining trusted CDP mouse input. Round-2/3 Windows sampling verified `IsIconic=True` and an unchanged unrelated foreground PID throughout the tested ChatGPT, Gemini and Claude cleanup runs. Visible-mode cleanup still activates explicitly. Reopen only with a new reproducible background-focus trace.

---

### D9 — Gemini may ignore a reused conversation key (P2, unverified)

**Symptom reported earlier:** passing the same conversation identifier on consecutive turns produced a new
conversation each turn instead of continuing the stored one.

**Important context.** `--conversation-id` is a **local key**, not a cloud conversation id. The first use opens
a new conversation and stores its URL; later uses with the *same key* reuse that URL. On ChatGPT this works:
two consecutive `ask` calls with the same key returned `userTurns: 2` and kept the conversation title. The
Gemini case has not been re-tested with this same-key method.

**Status (2026-11-26).** Closed (not reproduced). Controlled two-ask runs with the same local key
(`live-d9-test-1` and `d9-neon-2601`) on Gemini both stayed on the same `conversationUrl`, incremented
`userTurns` 1→2, and recalled the round-1 token accurately (matching ChatGPT).

---

### D10 — Chrome launch restores every historical tab and can trigger Google `/sorry` (P1, 2026-11-26)

**Symptom.** Every Chrome launch passes `--restore-last-session` (`src/browser/launch.js:66`). On this machine
one launch restored **19 tabs, 9 of them Gemini**, all loading concurrently. Immediately afterwards every new
Gemini navigation — the landing page and a concrete `/app/<id>` conversation — was redirected to
`https://www.google.com/sorry/…`, blocking live testing until Google's risk control cleared.

**Status (2026-11-26 17:10).** The premise for the switch — that ChatGPT's non-persistent `oai-asli` cookie
would be dropped without it — was tested and disproven on this profile. After a normal exit and again after
`taskkill /F`, relaunching **without** `--restore-last-session` kept ChatGPT signed in
(`__Secure-next-auth.session-token.0/.1`, persistent, expiry 2027-02-24; `oai-asli` count 0) and Gemini signed
in; no historical tabs were restored. Evidence:
`reverdict/live-tests/20261126-1657-no-restore-session/REPORT.md`.

**Why it matters.** There is no supported opt-out: the switch is hardcoded, `config.json` has no browser-args
key, and `tests/cdp-cli.test.js:1081` asserts the flag in every mode. Clearing `Default/Sessions/*` before a
launch did **not** prevent the restore in practice (cleared at 15:22, the next launch at 15:24 still restored
19 tabs), so the documented workaround is unreliable. `README.md:378-388` explains why the switch exists
(ChatGPT cookie), but not this cost.

**Impact.** Any Chrome restart can burn tens of minutes of Gemini quota and invalidate live runs; repeated
broker restarts amplify it.

**Evidence (2026-11-26).** `Default/Sessions/*` cleared at 15:22; the 15:24 launch still restored 19 tabs (9
Gemini). `ask` runs at 15:25:5x and 15:30:5x and read-only probes at 15:31 were all redirected to `/sorry` —
landing page and `/app/ceeb4b6cc5ca503d` alike. Run record:
`reverdict/live-tests/20261126-1520-neon-hotfix/REPORT.md`.

**Resolution on `neon` (2026-11-26).** Removed `--restore-last-session` from `src/browser/launch.js`. Live checks
after both clean `Browser.close` and `taskkill /F /T` confirmed persistent cookies keep ChatGPT and Gemini signed
in while restoring zero historical tabs.

---

### D11 — `wfa cdp cleanup` opens one new tab per conversation (P1, 2026-11-26)

**Symptom.** Bulk cleanup of wfa-created conversations opens a fresh tab for every URL
(`handleCleanup` → `driver.openTab(cdp, targetUrl)`), evaluates the delete script, then closes it. Deleting N
conversations therefore creates N transient tabs. That is not how a real user deletes chats, and it produces a
large number of useless tabs while the batch runs.

**Expected.** A bulk mode should open one provider tab (conversation list / sidebar) and perform the deletions
sequentially inside that same tab, with randomized 4–6 s spacing between actions and a longer pause between
batches. It must still delete only conversations created by wfa (`createdByWfa === true`) and never touch
pre-existing chats.

**Code fact (2026-11-26).** `src/engines/cdp-cli.js` `handleCleanup` supports only `--task-id` or `--url`; there is
no batch/`--all` mode. The F7 status row above and the Skill line mention `--all` / `--keep-unfinished` /
`--keep-named`, but those flags are not implemented in the current `neon` tree — verify before relying on them.

**Evidence.** Live cleanup test on 2026-11-26: each `wfa cdp cleanup --url ...` opened a new tab, returned
`status=attempted`, and the conversation was gone afterwards (read-back `userTurns=0`). Candidate list for a full
cleanup: 109 Gemini + 113 ChatGPT wfa conversations.
`reverdict/live-tests/20261126-cleanup-batch1/` (candidate list, pacing script, logs).

---

### D12 — `wfa cdp login` off-origin redirect interrupts manual login (P2, 2026-11-26)

**Symptom.** `wfa cdp login` opens the provider URL and polls. If the tab stays off the provider origin (for
example Google's sign-in or 2FA pages) for 45 seconds, the command navigates it back to the provider URL
(`Page.navigate`), up to two times. A human login can easily take longer than 45 seconds (password manager, 2FA,
phone approval), so the redirect destroys an in-progress login.

**Expected.** Manual/interactive login must never be interrupted. The redirect should be opt-in (for example
`--recover-off-origin`), or only fire after a much longer idle window (5–10 minutes) with no page changes, and it
must not fire while a sign-in / 2FA form is present. The default should be to leave the tab alone.

**Code fact (2026-11-26).** `src/engines/cdp-cli.js` `handleLogin`: `offOriginThresholdMs` defaults to 45 s and
calls `Page.navigate` back to the provider URL, max 2 attempts. The behavior is codified in
`tests/cdp-cli.test.js` ("off-origin ticks ..."), so a fix must update that test. There is no CLI flag to disable it.

**Evidence.** Manual login attempt on 2026-11-26: the command was interrupted while the user was signing in; the
45 s redirect path is the designed behavior. A separate issue (the command closing the Chrome it launched on exit)
is not covered by this item.

---

### D13 — Windows concurrent lock publication fails with `fs.rename` `EPERM (-4048)` (P1, 2026-11-27)

**Symptom.** Under 8-way concurrent contention (`tests/instance-lock-stale.test.js` and `tests/broker.test.js`),
`fs.rename('.../*.lock.ready', '.../*.lock')` in `src/broker/turn-lock.js` (and `broker.lock` overwrite-rename in
`src/broker/lifecycle.js`) intermittently fails on Windows with `EPERM (-4048)`. Changing `TEMP`/`TMP` drive
does not eliminate the failure.

**Expected.** Concurrent lock acquisition on Windows must preserve strict single-owner exclusivity and atomic
complete JSON publication without intermittent `EPERM` failures, without ignoring `EPERM`, without unbounded
retries, and without global serialization.

**Historical root cause (2026-11-27; fixed in current main).** The old turn-lock path published by overwriting an
existing `.lock` file while contenders could have it open; the old broker lifecycle path similarly overwrote
`broker.lock` while readers performed optimistic reads. On Windows this could fail with `EPERM (-4048)`.

**Current implementation.** Turn-lock contenders publish a complete record by renaming a unique `.ready` file
onto an absent `.lock` path. Broker-instance replacement is serialized by the same guard protocol; a stale owner
is removed under the guard before the temporary record is renamed onto the absent `broker.lock` path. Only
transient `EPERM` / `EBUSY` / `EACCES` operations receive bounded retries.

**Windows acceptance (2026-11-30).** The stabilization-v2 independent run passed the targeted lock suite
25/25 × 3 consecutive times on Windows 11 Pro / NTFS `H:`. Eight-subprocess `broker.lock` publication and
turn-lock scope tests completed without `EPERM`, `EBUSY`, malformed JSON, duplicate owners or leaked locks.
D13 is closed for this acceptance environment; reopen only with a new reproducible Windows lock failure.

---

### D14 — Multi-line prompts fail `PROMPT_NOT_TYPED` on editor whitespace / URL linkification (P1)

**Symptom.** Direct `--prompt-file` submission of multi-line prompts fails read-back verification with
`PROMPT_NOT_TYPED` even though the full text is present in the editor, leaving leftover text behind.

**Observed causes.** Rich-text editors (e.g. ChatGPT ProseMirror) expand newlines into paragraphs, strip
trailing line spaces or whitespace-only blank lines, and insert a line break immediately before auto-linkified
`http(s)://` URLs.

**Expected.** Read-back verification tolerates editor whitespace and URL-linkification line breaks while still
catching genuine truncation or content loss, and clears leftover editor text on a real mismatch.

---

### D15 — `wfa doctor` fails when legacy `ask-bridge` binary is absent (P2)

**Symptom.** `wfa doctor` exits non-zero with `ASK_BRIDGE_NOT_FOUND` on installations without `ask-bridge`,
even though `wfa cdp` and `wfa broker` do not depend on `ask-bridge`.

**Expected.** `wfa doctor` validates Node.js, Chrome/CDP availability, and local store health without failing on
a missing or outdated legacy `ask-bridge` binary.

---

### D16 — Cleanup fails to find older conversations outside the initial sidebar page (P2)

**Symptom.** Deleting older conversations returns `current_session_link_not_found` because provider sidebars
lazy-load only the most recent ~20 sessions on initial render; multi-account URL prefixes (e.g. Gemini
`/u/0/app/<id>` vs `/app/<id>`) can also trigger false `target_url_mismatch`.

**Expected.** Cleanup scrolls the sidebar boundedly to locate older target conversations (never deleting a
different session and never waiting unboundedly) and normalizes equivalent account-prefixed conversation paths.

---

## Planned work

### F1 — Gemini "Task" mode over CDP (P1)

Task mode is implemented and remains the default. Stabilization-v2 live acceptance found that a same-
`--conversation-id` follow-up on an existing Gemini Task conversation can fail with
`gemini_mode_failed: task_mode_control_not_found`: Gemini hides the Chat/Task switch after the conversation
has started. The repair recognizes the Task-specific composer placeholder as positive evidence only when the
switch is absent; if neither the switch nor the Task placeholder is present, the turn still fails closed.

**Acceptance.** On a fresh Task conversation, submit a first turn and then a second turn with the same local
conversation ID. Verify both turns use the same Gemini URL, the follow-up does not attempt to click a missing
mode control, and the second answer completes in Task mode. Also verify that a generic Chat placeholder with
no mode control still fails closed, and that explicit Chat mode behavior is unchanged.

### F2 — concurrent multi-provider runs with per-provider artifacts (P2)

Send the same brief to several providers in parallel, write each answer to its own file, and allow retrying a
single failed provider without touching the others. Must compose with the existing per-provider and global
scheduling limits.

### F3 — extract `FILE:` blocks from answers to disk (P2)

Answers frequently contain complete file contents in fenced blocks. Turn that into files on disk, with an
integrity self-check (block counts, fence pairing, hunk line counts) so a truncated answer cannot be written as
a valid file.

### F4 — download attachments produced by providers (P2)

Currently there is no download capability at all: no `Page.setDownloadBehavior`, and the `downloads` field in
turn records is always `null`. Collecting an attachment a provider produced requires clicking the download and
capturing it, with size/hash verification.

*Upload (D3, D4) and download are separate paths; do not merge them.*

### F5 — Claude web adapter (P3)

Login flow plus a DOM adapter, following the existing provider adapter interface.

### F6 — human-like pacing (P3)

Configurable delays between actions (1–2 s per action, 4–6 s per batch, randomised) to reduce the chance of
rate limiting.

### F7 — clean up conversations created by a run (P3)

Delete only the conversations this tool created, never pre-existing ones. Requires the adapter to track the
conversation it opened.

### F8 — GitHub read failure fallback (P3)

When a provider cannot read the referenced repository, fall back to an inline source bundle or an attached
archive automatically instead of returning `REPO_UNREADABLE` and stopping.

### F9 — Skill slimming (P3)

The packaged Skill carries a large instruction document. Reduce it to what changes behaviour, and stop the agent
from over-thinking when the user explicitly names `wfa`.

### F10 — Humanized keystroke timing & curved mouse trajectories (P3, deferred)

Add optional human-like per-keystroke timing distributions (hold duration / rollover) for short inputs and curved
mouse trajectories (Fitts' law / Bezier path) before CDP clicks. Deferred as lower priority than randomized
CDP mouse clicks, isolated-world evaluation, and inter-batch pacing.

### F11 — Default-ON debug issue logging & repro-only Skill rule (P2)

Enable a default-ON debug mode (opt-out via CLI flag or env var) that records failed `wfa` commands with bounded
log size/rotation and provides a command for local agents to append reproduction steps. Update the Skill so
local agents only record how to reproduce `wfa` issues and never modify or fix `wfa` itself.

### F12 — Bilingual EN/ZH web UI support for ChatGPT and Gemini (P2)

Ensure all core interactions on ChatGPT and Gemini (send, stop, readback, file upload, Gemini Chat/Task mode
switching, login detection, and conversation deletion) work consistently on both English and Chinese web UIs.

### F13 — Stealth & humanization hardening (P2)

Reduce automation detection surface while keeping `background` mode non-intrusive: auto-detect host timezone
(skip timezone override when host is already `Asia/Tokyo`), subtract unnecessary Chrome launch flags, use
trusted CDP mouse clicks with randomized target points, evaluate DOM probes in isolated worlds where possible,
and add randomized inter-batch long pauses for bulk operations.

---

## Out of scope

- Adding an MCP server or a Codex compatibility layer.
- Copying or vendoring ask-bridge browser-control code.
- Adding a second browser automation engine.
- Auto-resending an uncertain prompt.
- Writing provider-generated code directly into a user's repository without an explicit apply step.

## Main branch implementation and acceptance status (2026-11-30; HEAD `1786171`)

| Item | Main patch status | Remaining acceptance gap |
|---|---|---|
| D1 | Implemented; broker stays alive while non-terminal turns exist | Live 10-minute no-wait provider generation and broker survival still need a fresh run |
| D2 | Implemented; task read reuses the bound target and bounded reopen/settle flow | Live read after provider-page reload / target loss remains unverified |
| D3 | v2 restores image-classified payloads; v3 live ChatGPT media-input attempt failed closed; v4 uses a trusted chooser event and Chrome-reported backendNodeId for ChatGPT images while preserving the Gemini DOCX repair | v4 automated regressions must pass; live ChatGPT PNG/JPG/mixed receipt matrix is still required, and Gemini remains blocked until the account usage-limit page clears |
| D4 | Implemented split settle/stall timing and provider completion gates | Live short-answer, long-answer completeness and action-bar disappearance checks remain open |
| D5 | Implemented 420 s alive/dead classification, 600 s bounded continued wait and opt-in pause-event logging | Five-run live measurement collected: 9 pauses, 6 completed/3 censored, p50 91,417 ms, p90/max 145,432 ms, 0 timed out; `STALL_TIMEOUT_DECISION` remains PROVISIONAL |
| D6 | Composer-state capture is diagnostic only; it does not infer completion | Original live failure is not reproduced; reopen only with a captured trace |
| D7 | Challenge detection and best-effort tab parking implemented | No live Cloudflare / human-verification page exercised; do not intentionally provoke a challenge |
| D8 | Closed: background reads and one-off cleanup keep Chrome minimized without foreground theft in round-2/3 Windows sampling | Reopen only with a new reproducible background-focus trace; visible mode is intentionally foreground |
| D9 | Closed as not reproducible from controlled evidence | Reopen only with a new same-key reuse trace |
| D10 | `--restore-last-session` removed from native Chrome launch | Live profile persistence and restart behavior still need a Windows check |
| D11 | Scoped bulk cleanup uses one reusable provider tab and bounded pacing; round 3 verified one-off cleanup on all three providers | Large-history bulk cleanup and exact deleted/skipped counts remain unverified |
| D12 | Off-origin recovery is opt-in and suppressed during sign-in/2FA forms | Live manual login and 2FA sequence remains unverified |
| D13 | Unique ready-file publication, guarded broker-owner replacement and bounded transient filesystem retries implemented | PASS: Windows 11 Pro / NTFS `H:`, 25/25 × 3 consecutive lock-suite runs; no `EPERM`, `EBUSY`, malformed JSON, duplicate owners or leaked locks |
| D14 | Multiline/whitespace/linkification normalization implemented; diagnostics store lengths/offsets only | Live ChatGPT/Gemini editor variants remain to be checked |
| D15 | Missing/outdated ask-bridge is a doctor warning, not a native-path blocker | Round-2 doctor exited 0 with the legacy warning only |
| D16 | Bounded sidebar scrolling and URL/account-path normalization implemented | Live older-session lookup and large-history cleanup remain unverified |
| F1 | Gemini Task mode remains the default; stabilization-v3 accepts the Task placeholder as positive mode evidence when Gemini hides the switch on an existing conversation | Same-conversation Task follow-up live regression must pass; generic/Chat placeholder must continue to fail closed |
| F2 | Independent provider fan-out implemented; round-2 real 4 Gemini + 4 ChatGPT run passed with eight distinct conversations and answers | Re-run only after scheduler/runtime changes; retry/failure fan-out matrix remains separate |
| F3 | Integrity-checked `FILE:` extraction implemented; truncated blocks are refused | No live provider-generated patch extraction has been accepted in this stabilization round |
| F4 | Provider download capture uses size/hash checks | Live ChatGPT/Gemini download round-trip remains unverified |
| F5 | Claude adapter registered; live send/read evidence and round-3 one-off cleanup passed | Full Claude login, attachment and download matrix remains unverified |
| F6 | Randomized action/batch pacing and new-session staggering implemented | One 4+4 run had no rate limiting; sustained rate-limit behavior is not established |
| F7 | WFA-created-only one-off automatic cleanup passed for ChatGPT, Gemini and Claude in round 3 | Manual/bulk cleanup is tracked under D11 and remains unverified at large-history scale |
| F8 | One bounded repository-bundle fallback after `REPO_UNREADABLE` implemented | Live provider GitHub-read failure/fallback path not exercised |
| F9 | Skill reduced to operating contract and safe recovery rules | No additional acceptance gap recorded |
| F10 | Deferred/opt-in; not part of the default path | Keystroke timing and curved mouse trajectories remain deferred |
| F11 | Default-on bounded debug logging with safe summaries and repro-only Skill rule implemented | Log rotation under sustained Windows load remains unverified |
| F12 | Bilingual ChatGPT/Gemini selectors and regression coverage added | Full live Chinese/English core-interaction matrix remains open |
| F13 | Timezone-aware launch, isolated-world probes, trusted randomized clicks and density limiting implemented | Background read/cleanup focus isolation passed round 2/3; automation-detection and sustained pacing effects remain unverified |

**Independent acceptance evidence (reports supplied with this workstream):**
- Round 2: PASS WITH BLOCKERS; 901/901 tests, `npm run check` clean, real broker conversation-lock behavior verified, and real 4+4 concurrency reached `runningTotal=8` with no cross-talk. Live Gemini Workspace-consent reproduction remained blocked.
- Round 3: PASS; 903/903 tests, `npm run check` clean, ChatGPT/Gemini/Claude background one-off cleanup all deleted successfully, 784/779/901 Windows samples respectively showed zero restorations, and visible-mode cleanup preserved activation.
- Stabilization-v2: FAIL; Windows full suite 909/909, D13 NTFS lock publication 25/25 × 3, D5 five-run pause measurement and ChatGPT per-turn snapshot freshness passed. Live D3 found `.png` silently omitted on ChatGPT and Gemini, Gemini `.docx` stem-only chip rejected, and Gemini Task same-conversation follow-up failed with `task_mode_control_not_found`. Stabilization-v3 repaired the CLI image transport and Gemini DOCX/Task automated paths, but round-3 live acceptance still found ChatGPT PNG/JPG/mixed image uploads failing closed; Gemini remained blocked by the account usage-limit page. Stabilization-v4 switches ChatGPT images to the trusted file-chooser event path; live acceptance is still required.

The round-2 D-1/D-2/D-3 acceptance findings and round-3 P2 cleanup-focus finding are closed by commits `572a1f7` and `1786171`. Those acceptance labels are distinct from backlog items D1/D2/D3 above. The automated suite still does not replace the remaining live checks. Claude must not be described as fully production-conformant until its complete login/attachment/download matrix passes.

## Related documents

- [`known-issues.md`](known-issues.md) — upstream ask-bridge defects (U1–U19) with wfa-side workarounds.
- [`UPSTREAM.md`](UPSTREAM.md) — reviewed ask-bridge commit and interface contract.
- [`../CONTRIBUTING.md`](../CONTRIBUTING.md) — scope, test expectations, upstream change procedure.
