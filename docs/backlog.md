# Backlog — open defects and planned work

This is the **wfa-side** list: defects in the native CDP engine (`wfa cdp`), the broker (`wfa broker`) and the
provider adapters. Upstream ask-bridge defects (U1–U19) live in [`known-issues.md`](known-issues.md).

Branch state: **`main` (promoted from `neon`, P49–P58)** (2026-12-03), Node.js >= 22.15, zero runtime dependencies.
Requirements baseline lives in [`requirements.md`](requirements.md); feature implementation overview lives in
[`implementation-overview.md`](implementation-overview.md); verified provider sandbox runtimes live in
[`provider-capabilities.md`](provider-capabilities.md).

## Status summary on `neon` (2026-11-30)

| ID | Summary | Status on `neon` | Notes |
|---|---|---|---|
| **D1** | `--no-wait` broker idle exit | **Live pass** | Broker stays alive past idle window; `read --task-id` returns `completed` |
| **D2** | First read after reopen returns `unconfirmed` | **Live pass** | Bounded hydration poll; first read returns `completed` |
| **D3** | Attachment upload false positive / broker drop / zh-CN send button | **Live pass (ChatGPT `0f33f71` + Gemini zh-CN patch 28)** | Fixed broker `POST /turns` `files` forwarding, Gemini zh-CN `aria-label="发送"` (`20`), ChatGPT upload trigger + fresh `nodeId` one-shot retry (`24–25`), and `(n)` dedup filename normalization (`26`); ChatGPT `.txt` 3/3 & `--code-task` `.zip` 2/2 live pass |
| **D4** | Long answer truncated to first line | **Live pass** | `div.collapsible-content-wrapper` `textContent` fallback; complete head-to-tail readback |
| **D5** | Gemini background multi-minute pause | **Root cause merged into D4** | Stale-pending fallback added (`1bb6b7b`) |
| **D6** | Continuation `composer_stop_state` | **Diagnostics added (`73b417b`)** | Preserves G1 R2 gate and captures `stopDiagnostics` |
| **D7** | Cloudflare / Google `/sorry` interstitial | **Unit pass + `/sorry` fast-fail live** | Parks challenged tab to `about:blank` |
| **D8** | Background tab hang / focus steal | **Live pass** | `Emulation.setFocusEmulationEnabled` + activate fallback |
| **D9** | Gemini ignores reused `--conversation-id` | **Closed (not reproduced)** | Verified twice on same URL (`userTurns` 1->2) |
| **D10** | `--restore-last-session` triggers `/sorry` | **Live pass (`ddd1acd`)** | Flag removed; persistent cookies survive normal close and hard termination |
| **D11** | Bulk cleanup opens one tab per conversation | **Live pass (single tab) + hardened (`66461bc`, `0fc8a08`)** | Reuses 1 tab via `Page.navigate` + strict `waitForNavigationReady`, `batch` 4-6 s + `batch_pause` 60-180 s, multi-store dedupe, strict `createdByWfa === true` default, `--limit`/`--dry-run` |
| **D12** | `wfa cdp login` 45 s off-origin redirect interrupts manual login | **Fixed (`66461bc`, unit pass)** | Off-origin redirect disabled by default; opt-in via `--recover-off-origin` |
| **D13** | Windows lock `fs.rename` `EPERM (-4048)` under concurrency | **Fixed (`53be560`, unit/stress pass; Windows full-suite pending)** | Separate `.choosing` marker eliminates overwrite-rename on `.lock`; bounded transient FS retry in `turn-lock.js` & `lifecycle.js` |
| **F1** | Gemini Task mode over CDP | **Live pass** | `gemini-mode` added to `VALUE_FLAGS`; new Gemini sessions default to `task` |
| **F2** | Concurrent multi-provider runs | **Live pass** | `--providers chatgpt,gemini` (default when `--provider` omitted) |
| **F3** | Extract `FILE:` blocks with integrity check | **Live pass (`6d04c26`)** | `wfa cdp extract` rejects unclosed fences / bad diff hunks |
| **F4** | Download provider-produced attachments | **ChatGPT live pass (P47–P53); P54–P58 unit-verified (cold-cache & Gemini/Claude scope UNVERIFIED)** | `ask --download-dir` defaults to current-turn scope via `download-scope.js` (`muse` R77–R81, fail-closed `download_scope_unavailable` when 0 markers); standalone `wfa cdp download (--url\|--task-id)` keeps full-page default + `--match` with `--last-turn` opt-in per user decision, `<home>/downloads` default, controls-first hydration poll, CDP cancel/timeout diagnostics, and mtime overwrite detection; plus `gpt` D17 bounded broker shutdown safety-write ownership, `gpt` D20 unified submit stagger, and D17-Lite serialized safety-state mutation queue (global risk-halt + Gemini quarantine), final `/turns` admission gate, broker-owned CLI reset, and bounded 3 s late-hydration grace window (`current_turn` and `all`) (cold-launch keeps positive on-screen `sinkWindowToBottom` without `--no-startup-window`; default concurrency 3/6 per user decision; restriction scope keeps global `risk-halt` + independent Gemini quarantine) |
| **F5** | Claude web adapter | **Live pass (patches 28–30)** | `src/browser/adapters/claude.js`: login/ask live pass, `.sr-only` prefix stripped from `answerText`, `buildDeleteConversationJs` via `session-title-menu` + `delete-session-trigger` + `alertdialog` |
| **F6** | Configurable human-like pacing & burst-density guard | **Unit pass (`0fc8a08`, patch 21); live pending** | 1-2 s `casual`, 4-6 s `batch`, 60-180 s `batch_pause`, plus per-provider 5-min sliding-window density guard (`density-guard.js`, default 12/5min) |
| **F7** | Clean up `wfa`-created conversations | **Live pass + hardened (`500db76`, patch 28)** | One-shot `--cleanup` default ON (`23`), ChatGPT lazy-loaded sidebar bounded scroll (`27`, 8/8 older sessions live pass), Gemini `/u/<n>/app/<id>` + zh-CN/sidebar-row fallback & menu-open retry (`28`), persistent deleted-URL ledger `cleanup-deleted.json` (`28`), and pre-submit failed tab close (`28`) |
| **F8** | `REPO_UNREADABLE` fallback & `--code-task` | **ChatGPT live pass (`0f33f71`)** | `--fallback-bundle` + `--code-task` wraps `repo.bundle` inside `.zip` (`23`) with `git apply --check` / `npm test` directive; ChatGPT 2/2 live pass |
| **F9** | Skill slimming | **Static pass (patch 34)** | `skills/web-first/SKILL.md` (28 lines <= 120); includes Q&A, fresh code-bundle on same-conversation follow-ups, and debug repro-only rules |
| **F10** | Humanized keystroke timing & curved mouse trajectories | **Live pass (`bc0c273`)** | `src/browser/humanize.js`: cubic-Bezier/Fitts' law mouse paths in `humanClickAt` + char-by-char typing for short single-line prompts (<=120 chars; long prompts paste in bulk) |
| **F11** | Default-ON debug issue logging & repro-only Skill rule | **Live verified (`66461bc`)** | Default ON (`--no-debug` / `WFA_DEBUG=0` opt-out); `debug-issues.md` 512 KB `.1` rotation; `wfa cdp log-issue` |
| **F12** | Bilingual EN/ZH web UI support | **Live pass (`c14af7b`) + zh-CN send fix (`b2815a9`)** | ChatGPT & Gemini EN/ZH uploads, mode switch, login probe, and Gemini zh-CN `发送` button |
| **F13** | Stealth & humanization hardening | **Live pass (`308bdcf`, patches 31–33)** | Patches 31–33 hardened W1 multi-line/URL prompt verify, W7 `doctor` without `ask-bridge`, W4 dead-PID `broker.json` cleanup, W8 orphan-aware turn reconcile, fan-out per-provider `--request-id` & `safeToResend`, shifted send-button rect recheck, slow-vs-stuck send diagnostics, Windows lock/ledger rename retries, landing-URL read guard (#5), and stale deleted-tab reload/cleanup (#15) |

## Post-Merge Closeout & Deferred Backlog (Post-P58)

Completed in the P53–P58 stabilization cycle on `main`:
- Broker-internal serialized safety-state mutation queue (`runSafetyMutation`) covering both global `risk-halt` and independent `gemini-quarantine` trips/clears, with persisted `eventId` on both stores and `expectedEventId` verification across CLI, Broker, and offline resets.
- Final zero-`await` `/turns` admission gate, shared concurrent-trip persistence outcome (`507`), unpersisted-quarantine global-clear guard (`409`), hung-broker live-PID guard refusing offline clear (`BROKER_ALIVE_UNREACHABLE`), and unified notify-first cleanup trip handling.
- F4 `current_turn` fail-closed scope (`download_scope_unavailable`), scope-aware hydration with bounded 3 s late-button grace window (`current_turn` & `all`), and behavior-named test files (`tests/broker-risk-halt.test.js`, `tests/download-scope.test.js`).

Accepted future enhancements intentionally deferred out of P49–P58:

| Item | Origin | Status | Scope / Notes |
|---|---|---|---|
| **Turn-path fail-closed (`provider_fail_closed`)** | `muse` | Deferred | Abort queued same-provider / fan-out siblings after provider-UI failures (e.g. `ATTACH_UPLOAD_FAILED`) while keeping global `risk-halt` + independent Gemini quarantine |
| **Restriction surfacing (`RESTRICTION:` block)** | `muse` | Deferred | Add prominent human-readable restriction banner and normalized reason mapping on affected turns |
| **Post-submit attachment confirmation** | `muse` | Deferred | Confirm attached files are actually present in the submitted turn (`confirmAttachmentsPostSubmit`) |
| **Human downloads block in ask path** | `muse` | Deferred | Print concise `[cdp] downloads:` / `[broker] downloads:` summary in non-JSON ask output |
| **N1 task protocol (`src/task-protocol.js`)** | `gpt` / `muse` | Deferred | Unify journal/orphan reconciliation under a dedicated task-protocol module |
| **D19 focus-isolation probe script** | `gpt` | Deferred | Port the standalone focus-isolation probe script into `scripts/` for repeatable Windows focus verification |
| **Download default scope review** | `muse` | Deferred (kept full-page) | `wfa cdp download` keeps full-page default + `--last-turn` opt-in per user decision; revisit if real usage favors `--last-turn` by default |
| **>15s Windows AV shutdown stress** | D17-Lite | Deferred | Stress-test >15s Windows AV safety-write shutdown behavior (15 s bounded drain + timeout log retained to avoid permanent lock wedge) |
| **Live cold-cache download & D19 Windows focus re-check** | Live QA | Deferred (`UNVERIFIED`) | Run real cold-cache `--last-turn` download check on ChatGPT/Claude and Windows foreground-focus sampling (keep Gemini quarantined) |
| **Structural cleanup** | Maintenance | Deferred | Extract `runCdpDownload` out of `cdp-cli.js` and unify `risk-halt` / `gemini-quarantine` JSON store plumbing |

Everything below was reproduced on a real Chrome with logged-in ChatGPT and Gemini accounts unless marked
otherwise. Items marked *(unverified)* were reported but not re-confirmed with a controlled experiment.

## Branch verification — `neon` (Batch 1 + Batch 2 patch bundle)

This file is the `neon` branch's copy: only results produced on this branch are recorded here.
The shared defect catalogue lives on `main`; the `muse` fix round records its own results in its own copy.

### Historical baseline — Batch 1 + Batch 2 patch bundle (superseded by commits `1bb6b7b`..`b2815a9`)

The patch bundle (`01-batch1-d4-d3-d1-d2.patch` + `02-batch2-d8-d7-f1.patch`, baseline `4001f14`) was applied
on a fresh local branch `neon` as two commits — `6457aa3` (D4/D3/D1/D2) and `8fdb215` (D8/D7/F1).
`npm run check` green, `npm test` = **514/514** (11 new tests included).

| Item | Live result | Notes |
|---|---|---|
| D1 | **pass** | after `--no-wait`, the broker pid was unchanged at t+35 s and `read --task-id` returned `completed` ("M" / "K") in two independent runs. The baseline returned `BROKER_UNREACHABLE(committed, safeToResend=false)`. |
| D3 | **fail (new root cause)** | `--file` is dropped at the broker boundary — see "Broker drops `files`" below. The chip verification added by this patch is fine; it is simply never reached. |
| D4 | **pass** | 49.8 s, 17,688 chars, complete head-to-tail; DOM `innerText` 17,676 chars (0.07% delta); no 420 s `stalled`. Baseline returned a 25-char title line and stalled. |
| F1 | **fail (arg parsing)** | `--gemini-mode task` becomes boolean `true` because `gemini-mode` is missing from `VALUE_FLAGS`; the CLI throws `INVALID_ARGUMENT` before any broker call. |
| D2 / D7 / D8 | not run on `neon` | unit-tested only in this round. |

### Broker drops `files` on `POST /turns` (P1, D3's real root cause)

`wfa cdp ask --file <path>` never attaches anything when the turn goes through the broker:

| Location | Behaviour |
|---|---|
| `src/engines/cdp-cli.js:543-545` | expands attachments correctly (`expandAttachmentInputs` returns the 421,605 B zip) |
| `src/engines/cdp-cli.js:628` | puts them in the HTTP body: `{ files: attachedFiles }` |
| `src/broker/server.js:303-315` | `createTurn({...})` copies an allowlist of fields — **no `files`** |
| `src/broker/turns.js:24-61` | `createTurn` neither accepts nor returns `files` |
| `src/broker/runner.js:209` | reads `turn?.files` — always `undefined` |

Consequence: `cdp-engine.js:551` (`files.length > 0`) is always false, `attachFiles` is never called, and the
prompt is submitted bare. Three live runs (background, background+`--no-wait`, visible) all ended with Gemini
answering "there is no attached zip" and **no** `ATTACH_UPLOAD_FAILED`.

This also corrects the earlier G4/D3 attribution: an isolated probe that calls the same adapter code
(`buildUploadJs` + `DOM.setFileInputFiles` + `buildAttachmentVerifyJs`) on the same page shows the real chip at
4.9 s (`uploader-file-preview.file-preview-chip`, 112x112, text `d3-probe.zip`) and `present=true`. The adapter is
healthy; the transport is not.

Fix: move `files` through `server.js` → `turns.js` (with absolute-path and size/count validation) and add a broker
test asserting `runCdpTurn` receives the array.

### `--gemini-mode` missing from `VALUE_FLAGS` (P1, F1's root cause)

`src/engines/cdp-cli.js` defines its own `VALUE_FLAGS` set (line 24) and `gemini-mode` is absent from it, so
`--gemini-mode task` is parsed as a boolean flag and `task` becomes a positional argument. The validation added in
this patch then rejects `true`:

```text
wfa: INVALID_ARGUMENT: Invalid --gemini-mode: true. Must be chat or task.
```

The page itself is ready — the probe read `[{"txt":"Chat","pressed":"true"},{"txt":"Task","pressed":"false"}]` and
placeholder `Ask Gemini`, so once the flag is parsed the mode switch can be verified.

Fix: add `"gemini-mode"` to `VALUE_FLAGS`; add a parser-level test (current tests cover `createTurn`/engine but not
argument parsing); audit other documented flags (`--download-dir`, `--providers`) for the same omission.

### Google bot-check interstitial during this round (03:39–12:5x, resolved)

From 2026-11-26 03:39 (UTC+8) every Gemini tab in the wfa Chrome profile was redirected to
`https://www.google.com/sorry/index?continue=https://gemini.google.com/app&q=…` — 9 of 9 existing tabs and a
freshly opened tab alike. The `/sorry` page has no editor, so `waitForEditor` (bounded by `hardTimeoutMs`) waits
until the CLI timeout; this explains the two 240 s / 122 s timeouts with `sendCommittedAt: null` recorded earlier
in the day. The interstitial cleared by 12:49 and all four items above were then re-run successfully.

Timeline: on 11-25 18:00–22:00 Gemini produced text normally but stalled mid-answer; after 22:00 the CLI began
timing out; on 11-26 03:39 the hard interstitial appeared. **The D5 result above (5/5 background runs stalled
after 38–52 s) sits inside that same window and may be compounded by provider throttling. Re-measure at least one
visible + two background runs before changing `stallTimeoutMs`.**


## How to validate a fix

```bash
npm test          # 503 tests, must stay green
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

**Symptom.** `wfa cdp ask --file <archive>` passes the attachment check, the prompt is submitted, but the
provider receives no file. Gemini answers `REPO_UNREADABLE`; ChatGPT has historically answered
"No file is attached".

**Repro.** On Gemini with a ~400 KB zip:

```bash
wfa cdp ask --provider gemini --file ./bundle.zip --prompt "The repository is in the attachment. Read it." --json
```

Then inspect the conversation: the file chip list is empty and the answer is `REPO_UNREADABLE`.

**Where.** `src/browser/adapters/gemini.js` — `attachmentChipSelector` and the `present` check
(around lines 88–104). The check is `chips.length > 0 && sendReady`; it does not verify the file name, and the
selector `[data-testid*="attachment"]` can match the attach button itself.

**Expected.** Verify the uploaded file by name in the conversation's attachment list. If it is missing, fail
closed with an explicit error and do not submit the prompt.

**Acceptance.** Upload assertion checks the filename; a failed upload produces a distinct error code and no
provider submission; a real upload round-trip is covered by a manual check.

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

### D5 — Gemini long answers pause for five minutes or more in background mode (P1, needs measurement)

**Measured 2026-11-25.** With the window hidden (`visibility=hidden`):

- `.pending` stayed at 378 for more than five minutes with no text change;
- the answer then completed with 7 803 characters;
- the same kind of task in `visible` mode finished in 41 s.

**Why it matters.** `stallTimeoutMs` now defaults to 420 s. If the pause exceeds that, a healthy turn is
declared `stalled`. The default was raised from 180 s because of this behaviour, but the distribution is still
unknown.

**Task.** Measure pause length across several long background runs; decide whether background mode needs a
longer stall window, or whether a "paused but not dead" signal can be read from the page.

**Acceptance.** A documented measurement, plus either a code change or a recorded decision that 420 s is
sufficient.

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

### D8 — reading a background tab can hang until the tab is activated (P2)

**Symptom.** A background tab can be throttled or frozen by Chrome, so a read hangs or returns stale state
until the tab is activated.

**Expected.** Activate the tab before reading (or use a CDP call that does not require foreground), and keep the
window from stealing focus — the window layer is what is currently unverified.

**Where.** `src/browser/driver.js` read path; `src/browser/launch.js` window placement.

---

### D9 — Gemini may ignore a reused conversation key (P2, unverified)

**Symptom reported earlier:** passing the same conversation identifier on consecutive turns produced a new
conversation each turn instead of continuing the stored one.

**Important context.** `--conversation-id` is a **local key**, not a cloud conversation id. The first use opens
a new conversation and stores its URL; later uses with the *same key* reuse that URL. On ChatGPT this works:
two consecutive `ask` calls with the same key returned `userTurns: 2` and kept the conversation title. The
Gemini case has not been re-tested with this same-key method.

**Next step.** Run the two-ask test against Gemini before treating this as a defect.

---

### D10 — Chrome launch restores every historical tab and can trigger Google `/sorry` (P1, resolved 2026-11-26)

**Symptom.** Every Chrome launch passes `--restore-last-session` (`src/browser/launch.js:66`). On this machine
one launch restored **19 tabs, 9 of them Gemini**, all loading concurrently. Immediately afterwards every new
Gemini navigation — the landing page and a concrete `/app/<id>` conversation — was redirected to
`https://www.google.com/sorry/…`, blocking live testing until Google's risk control cleared.

**Observed on this branch.** 2026-11-26 15:24 the `neon` verification launch restored 19 tabs (9 Gemini);
15:25–15:31 every new Gemini navigation (landing and `/app/ceeb4b6cc5ca503d`) hit `/sorry`. The D7 fast-fail
added by `5676132` fired at 3.6 s and parked the tab.

**Why it matters.** There is no supported opt-out: the switch is hardcoded, `config.json` has no browser-args
key, and `tests/cdp-cli.test.js:1081` asserts the flag in every mode. Clearing `Default/Sessions/*` before a
launch did **not** prevent the restore in practice (cleared at 15:22, the next launch at 15:24 still restored
19 tabs), so the documented workaround is unreliable. `README.md:378-388` explains why the switch exists
(ChatGPT cookie), but not this cost.

**Impact.** Any Chrome restart can burn tens of minutes of Gemini quota and invalidate live runs; repeated
broker restarts amplify it.

**Evidence (2026-11-26).** The 15:24 verification launch restored 19 tabs (9 Gemini); `ask` runs at 15:25:5x and
15:30:5x plus probes at 15:31 were redirected to `/sorry` (landing page and `/app/ceeb4b6cc5ca503d` alike).
`Default/Sessions/*` cleared at 15:22 was followed by that same 19-tab restore. The D7 fast-fail added by
`5676132` fired at 3.6 s and parked the tab. Run record:
`reverdict/live-tests/20261126-1520-neon-hotfix/REPORT.md`.

**Resolution (2026-11-26).** Controlled restarts without `--restore-last-session` across both clean
`Browser.close` (`exit_type=Normal`) and `taskkill /F /T` confirmed that both ChatGPT
(`__Secure-next-auth.session-token.0/.1`, `oai-asli = 0`) and Google
(`SID`/`HSID`/`SSID`/`APISID`/`SAPISID`/`__Secure-1PSID`/`__Secure-3PSID`) persist login via persistent cookies
while restoring zero historical tabs. Removed `--restore-last-session` from `src/browser/launch.js` and updated
`src/engines/cdp-cli.js`, `tests/cdp-cli.test.js`, and `README.md`.

---

---

### D11 — `wfa cdp cleanup` opens one new tab per conversation (P1, resolved on `neon` `66461bc` / `0fc8a08`)

Bulk cleanup now reuses a single tab via `Page.navigate`, waits strictly for `location.pathname` and
`document.readyState !== "loading"`, paces deletions with `batch` (4-6 s) and `batch_pause` (60-180 s every
`--batch-size` items), deduplicates across `turns/results`, `turns/records`, `conversations/`, and `sessions.json`,
and enforces `createdByWfa === true` by default (`--include-unknown` for legacy unknown records, never deleting
`createdByWfa === false`).

---

### D12 — `wfa cdp login` off-origin redirect interrupts manual login (P2, resolved on `neon` `66461bc`)

Disabled the 45 s off-origin `Page.navigate` redirect by default so human sign-in / 2FA is never interrupted;
gated behind explicit `--recover-off-origin`.

---

### D13 — Windows concurrent lock publication fails with `fs.rename` `EPERM (-4048)` (P1, fixed on `neon` `53be560`)

Split `src/broker/turn-lock.js` choosing phase into a separate `.lock.choosing` marker so `fs.rename(.lock.ready, .lock)`
never overwrites an open `.lock` file, and added bounded transient FS retries (`EPERM`/`EBUSY`/`EACCES`, max 8 attempts,
rethrown on exhaustion) in `turn-lock.js` and `lifecycle.js` with `tests/batch14-lock-windows-eperm.test.js`.

---

## Planned work

### F1 — Gemini "Task" mode over CDP (P1)

The Gemini web UI has a Task mode that runs code in a sandbox with Node.js and `git apply --check`. The CDP path
only ever reaches Chat mode, so the CLI cannot use that capability. The old `gemini-mode` command has been
removed; the CDP path needs the mode toggle in the page plus adapter state for it.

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

### F10 — Humanized keystroke timing & curved mouse trajectories (P3, implemented on `neon` patch 22)

Add optional human-like per-keystroke timing distributions (hold duration / rollover) for short inputs and curved
mouse trajectories (Fitts' law / Bezier path) before CDP clicks. Deferred because long code/context prompts are
naturally pasted in bulk and randomized bounding-box CDP `Input.dispatchMouseEvent` clicks + inter-batch pauses
cover the primary anti-bot signal first.

### F11 — Default-ON debug issue logging & repro-only Skill rule (P2, implemented on `neon` `66461bc`)

`src/debug-log.js` logs failed `wfa cdp` commands by default to `<home>/debug-issues.md` (512 KB rotation to `.1`;
disable via `--no-debug` or `WFA_DEBUG=0`), `wfa cdp log-issue` records agent reproduction steps, and `SKILL.md`
forbids agents from modifying or fixing `wfa` itself.

### F12 — Bilingual EN/ZH web UI support (P2, implemented on `neon` `c14af7b`, `b2815a9`)

ChatGPT and Gemini selectors cover both English and Chinese UIs for uploads, Gemini Chat/Task mode switching,
login probes, and Gemini's zh-CN send button (`aria-label="发送"`).

### F13 — Stealth & humanization hardening (P2, implemented on `neon` `0fc8a08`, patch 21)

Prevent short-window burst density while allowing concurrent big tasks: auto-detect host timezone (skip
`Emulation.setTimezoneOverride` when host is already `Asia/Tokyo`), subtract unnecessary Chrome launch flags
(`--disable-background-networking`), use CDP `Input.dispatchMouseEvent` with randomized bounding-box points for
submit clicks, run DOM probes in `Page.createIsolatedWorld`, add inter-batch long pauses (`batch_pause`), and
enforce a per-provider 5-minute sliding-window burst-density guard (`src/browser/density-guard.js`).

---

## Out of scope

- Adding an MCP server or a Codex compatibility layer.
- Copying or vendoring ask-bridge browser-control code.
- Adding a second browser automation engine.
- Auto-resending an uncertain prompt.
- Writing provider-generated code directly into a user's repository without an explicit apply step.

## Related documents

- [`implementation-overview.md`](implementation-overview.md) — requirement-to-implementation mapping, added features, and command cheat sheet.
- [`known-issues.md`](known-issues.md) — historical archive of legacy ask-bridge defects (U1–U19).
- [`../CONTRIBUTING.md`](../CONTRIBUTING.md) — scope, test expectations, upstream change procedure.
