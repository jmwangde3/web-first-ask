# Backlog — open defects and planned work

> **Current accepted main baseline:** `cfd0fec68f06c1621ea074220dca68ea6872be5a` (2026-12-01), including stabilization-v2 through v6 and Provider Risk Stop / Gemini Quarantine / CDP adoption.
> The `neon` and `muse` snapshots remain reference-only; current status separates automated coverage from live evidence.
> This document is the source of truth for remaining acceptance work; historical reproduction details are retained.

This is the **wfa-side** list: defects in the native CDP engine (`wfa cdp`), the broker (`wfa broker`) and the
provider adapters. Upstream ask-bridge defects (U1–U19) live in [`known-issues.md`](known-issues.md).

Current main baseline: `cfd0fec68f06c1621ea074220dca68ea6872be5a` (2026-12-01; Node.js >= 22.15, zero runtime dependencies).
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

**D1 idle-lifetime correction (2026-12-02).** The idle predicate omitted authenticated mutations
that had not yet registered a turn and active result persistence after the scheduler released its slot.
Both now pin the broker; terminal state alone does not authorize idle shutdown while a runner task
is still persisting its result/journal. New work invalidates an outstanding idle interval and cannot
release the in-flight idle callback latch. Status polling and unauthorized requests do not pin it.
Four local loopback tests reproduce these gaps using synthetic runners and blocked journal/result
operations. Explicit shutdown, scheduler leases and the provider stop/quarantine gates are unchanged.
Independent Windows offline acceptance (2026-12-02) PASS: 24/24 focused, 29/29 risk-stop/restart,
1015/1015 full suite; exact patch hash and result tree matched. The actual ten-minute provider
generation remains unverified.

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

**D2 late-binding correction (2026-12-02).** The first lookup could lack a target ID while a later
broker or result record supplies one. Previously the strict binding was frozen at the first lookup,
allowing a missing late target to fall back to a same-URL tab, or allowing an already attached former
target to supply the completion. Enforce the acquired binding before further reads. A conflicting
binding returns `task_target_changed` without stale text; a newly bound existing observation tab
requires a fresh completion candidate. A durable result identifying the observation tab as its task
tab must not cause that tab to be closed. Preserve URL fallback for records with no known target,
local completed-result precedence and the existing bounded settle. Seven offline fixture cases cover
these transitions; Windows acceptance and live reload/target-loss verification remain separate.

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

**Stabilization-v4 repair attempt.** ChatGPT image files use a trusted click on the composer attachment
trigger with `Page.setInterceptFileChooserDialog` enabled. WFA subscribes to `Page.fileChooserOpened` before
the click and injects files into the exact `backendNodeId` Chrome reports for the active file chooser. If the
trigger opens a menu, WFA only clicks one unambiguous, explicitly photo-labelled action; it does not guess
among hidden inputs or treat `disabled=false` as proof of activation. Chooser details (file names, mode, frame,
backend node and target input attributes) are retained in turn evidence as `attachmentUpload`.

**Stabilization-v6 live outcome (2026-12-01): still FAIL, safely fail-closed.** PNG, JPG, PNG+JPG and TXT+PNG
all reached the expected `Page.fileChooserOpened` event and `DOM.setFileInputFiles` returned successfully, but
the old text-based verifier found no matching filename text in the composer previews. The reported counts were 4 total / 3 visible preview-like nodes
for one image and 8 / 6 for two images; `chipTexts` were empty and `sendCommittedAt` remained null. DOCX passed
as a control. These counts show repeated DOM layers, not yet a proven one-node-per-file identity mapping.
Neither chooser success, setter success, empty-text nodes nor raw node count is accepted as proof of upload.
**D3 evidence round (2026-12-02): evidence collection PASS, end-to-end acceptance still open.** The captured
ChatGPT DOM has no `ComposerLayoutAttachments` container. Each image has an aria-labelled root and matching
image alt; each document has an aria-labelled overlay inside a visual wrapper with matching filename text.
Both have a distinct associated remove control. Three nested surfaces per file are not three attachments.
The incremental verifier requires a clean initial composer, an exact verified prefix between groups, and an
exact final set of distinct requested basenames and types. Renamed or ambiguous labels are refused. It retains
the send-ready gate and vetoes observed pending state. Image decode and document thumbnail readiness are not
upload receipts; `uploadCompletion` remains unknown without a positive signal. Raw polling captured busy
state before preview appearance, but no positive upload-completion signal. The updated census is read-only,
reports these identity/readiness fields, and excludes conversation history. No live post-submit verification
was authorized or performed for this round.

**Independent Windows pre-submit acceptance (2026-12-02): PASS within the authorized scope.**
Chrome 158.0.8127.37 / Node 26.13.1: 973/973 full suite, 79/79 attachment tests, 26/26 risk-stop tests,
34/34 offline DOM fixture cases. Manual uploads with the read-only production-verifier probe confirmed
all eight positive/baseline cases and refused all six negative cases without mutation. This does not
exercise an actual product submission or establish server upload completion; `uploadCompletion` was unknown.
The original and accepted D3 patches differ only in diff context whitespace after chat rendering; both
produce Git tree `913a373783e0842d52b365a2eb06f2ca686218e9` on the review prerequisite.

**Acceptance.** On an isolated Windows/Chrome test profile, first capture an empty-composer baseline, then
capture the composer after each manually attached or explicitly authorized test file. Establish a stable
active-composer scope and a one-to-one mapping from *new* visible preview cards to the requested files; verify
that pre-existing previews cannot satisfy the delta. After any separately authorized submit, confirm matching
media in the new user turn and the expected image marker. Any missing, hidden, duplicate, ambiguous or
mismatched evidence must remain fail-closed with `sendCommittedAt=null` before submit. Also rerun ChatGPT DOCX
as a control. Gemini PNG/JPG/mixed/DOCX remains blocked until separate user authorization; no Gemini probe is
permitted while its account quarantine is active. Automated tests do not replace these live round-trips.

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

**D4 direct-read correction (2026-12-02).** A URL-matched cached tab previously passed revalidation
when its fresh probe rendered any nonempty answer, even a different or incomplete answer; an unknown
probe also returned the cached completion. Now require two consecutive cached completion identities
(text and turn counts), then a fresh sample on the requested normalized URL with the same identity and
a positive completion verdict. Conflicts, failed reads and unknown evidence within the existing bounded
probe return `cached_answer_unconfirmed` with no stale text; a confirmed landing redirect remains
`conversation_gone`. Intervention is surfaced immediately and the verification tab is retained. The
existing global-stop guard also applies during corroboration, and cancellation prevents completion.
This is offline synthetic evidence, not live DOM completeness, turn-ID proof or real post-submit verification.
ChatGPT stop-button policy, persisted completed results, task-bound target selection and generation wait
logic are unchanged. Independent Windows offline acceptance PASS (2026-12-02): 42/42 read tests,
29/29 risk-stop/restart tests, 1011/1011 full suite, exact prerequisite/result trees and a 6021-character
corroboration fixture. Real provider completion and target loss remain UNVERIFIED.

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

**D5 offline measurement integrity correction (2026-12-02).** The previous FIFO paired events across
runs and across concatenated files, allowing a later orphan end to consume a censored start. Pair
independently by file and provider/mode/task identity; censor open pauses at run_end or replacement
start, reject mismatched timestamped ends, and exclude invalid durations. Pool completed durations
before calculating percentiles. The CLI fails without a summary on unreadable or malformed JSONL
input instead of silently publishing a partial distribution. Liveness decisions describe observations,
not the underlying cause. Historical five-run numbers above are retained as reported, not recomputed
without their raw logs. The 420 s classification boundary, 600 s budget, polling and live acceptance
remain unchanged. Independent Windows offline aggregation acceptance PASS (2026-12-02): 48/48 focused,
29/29 risk-stop/restart, 1055/1055 full suite; exact patch hash and result tree matched. No historical
reaggregation or new live measurement was performed.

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

### D7 — Cloudflare interstitial must stop work without hiding the challenge (P2)

**Symptom.** When a Chrome profile is challenged, `chatgpt.com` may serve a `请稍候…` page or another
human-verification interstitial. Navigating the tab to `about:blank` hides the provider evidence from the user.

**Expected.** Detect the challenge, preserve the provider page for manual inspection, and trip the global
provider-restriction stop. No retry may inherit or interact with the challenged page until the user reviews it.

**Where.** `src/browser/driver.js` page-state detection and `src/broker/server.js` global stop latch.

---

### D8 — background reads must not restore or raise Chrome (P2; CLOSED 2026-11-30)

**Symptom.** An off-screen but non-minimized Chrome window can be raised by a read-time `Target.activateTarget`.

**Expected.** Background Chrome starts normal, non-minimized and off-screen; background reads use the attached
CDP session without implicit tab activation. Off-screen placement can still make `document.visibilityState`
report `hidden`; this mode does not promise a visible page. Explicit activation is opt-in for visible-browser callers.

**Where.** `src/browser/driver.js` read path; `src/browser/launch.js` window placement; `src/broker/client.js` live-page probe.

**Resolution and acceptance.** Background reads no longer activate targets; background one-off cleanup also avoids activation while retaining trusted CDP mouse input. Round-2/3 Windows sampling verified an unchanged unrelated foreground PID throughout the tested ChatGPT, Gemini and Claude cleanup runs. This review removes WFA-driven minimization: the latest Windows run verified a normal off-screen window, stable PID/port/profile/tab reuse, and no focus theft. A local fixture showed both minimized and off-screen windows report `visibilityState=hidden`; neither state produced a zero-sized trigger in that fixture. Do not claim that off-screen pages are visible or that minimization universally causes 0x0 geometry. Visible-mode cleanup still activates explicitly. Reopen only with a new reproducible background-focus trace.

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

**D10/D21 browser adoption identity correction (2026-12-02).** The initial recovery decision now
requires the live browser WebSocket path to agree with `DevToolsActivePort`; a contradictory
successful probe is not a reason to kill or restart Chrome. All adoption phases require a known
matching listening PID. Before rewriting a ready lock, require the second active-port read to
match both verified port and path, and recheck process identity, CDP endpoint and listener.
These are offline recovery checks, not an atomic OS ownership guarantee. Chrome launch flags,
profile contents and session restore behavior are unchanged. Independent Windows offline adoption
acceptance PASS (2026-12-02): 55/55 focused, 29/29 risk-stop/restart, 1047/1047 full suite; exact
patch hash and result tree matched. Post-change live reuse and profile persistence remain unverified;
cold-launch focus remains open.

**D10/D21 cold-launch identity follow-up (2026-12-02).** Before returning a new browser, require
matching process profile/executable metadata, exact active-port WebSocket identity (shared with
adoption), a known matching listener PID and unchanged process creation timestamp. Identity conflicts
fail closed without termination; ordinary startup failure cleanup uses the existing guarded termination
with the verified creation date and profile. A failed launch can leave the launching lock and process
for recovery. This is not an atomic ownership guarantee or a cold-launch focus fix. Windows offline
acceptance PASS (2026-12-02): 122/122 focused, 29/29 risk-stop/restart, 1061/1061 full suite; exact patch
hash and result tree matched. Actual cold launch, profile persistence and post-change reuse remain unverified.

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

**D11/F7 local cleanup plan correction (2026-12-02).** The bulk coordinator previously re-read each
session after browser recovery and could delete URLs that were not in its initial plan. Intersect the
planned URLs with the currently eligible created-by-run targets when the session starts; report removed
eligibility as `no_longer_eligible` rather than silently dropping a planned URL. Within a session, use
canonical URL identity to deduplicate aliases and honor deleted/gone tombstones across query/fragment/
trailing-slash variants. Keep run filters, navigation, pacing, explicit `--url` behavior, and provider gates
unchanged. Offline tests include a 120-URL scoped synthetic session and plan changes at recovery.
Windows offline acceptance PASS (2026-12-02): 44/44 focused, 29/29 risk-stop, 1001/1001 full suite;
120 distinct synthetic URLs used one mock tab, 119 navigations and 120 deletes. Live large-history cleanup
and concurrent changes after the per-session eligibility read remain unverified.

**Cross-key ownership follow-up (2026-12-02).** A canonical URL can be referenced by different stored
conversation keys. Do not automatically delete it when another validated record for the same provider
references it, including retired aliases and tombstones, even if the other key is outside the selected run
or claims identical provenance. Report `cross_key_ownership_conflict` in the initial preview and recheck
at the existing per-session execution boundary. Preserve preview skips in the final session/aggregate.
Unambiguous targets retain the existing plan intersection, pacing and alias handling; explicit `--url`
cleanup is unchanged. This is not a transaction across concurrent store changes or a guarantee about
unreadable/corrupt records omitted by the existing session enumeration. Windows offline acceptance PASS (2026-12-02).

**D11/F7 same-key provenance follow-up (2026-12-02).** Cross-key ownership acceptance passed on Windows NTFS (62/62 focused, 29/29 risk-stop/restart, 1066/1066 full suite; exact patch hash and result tree). A remaining same-key defect allowed an owned candidate to override a pre-existing alias or an alias attributed to another run. Require consistent creation ownership and run provenance across every canonical alias within the key, regardless of run filter; report `same_key_ownership_conflict` and preserve the reason on execution-plan reread. Existing tombstones still take precedence; consistent aliases remain deduplicated. Independent Windows NTFS same-key fixture acceptance PASS (2026-12-02): 67/67 focused, 29/29 risk-stop/restart, 1071/1071 full suite; exact patch hash and result tree. No actual history deletion was performed.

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

**D12 offline correction (2026-12-02).** The opt-in recovery path now rejects email/username sign-in forms and exception-bearing or failed form probes. Login polling stops on explicit restriction/challenge titles before recovery or success, preserving the existing page. Recheck the existing global stop/quarantine gates after browser recovery, throughout polling and before navigation or closing Chrome; an already-published stop cannot be swallowed by the polling catch. Ordinary sign-in and the default passive behavior are preserved. This does not add a direct-login global stop publisher or new network/DOM restriction detection. Windows fixture acceptance pending; actual login and 2FA remain unverified.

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

**D14 input verification correction (2026-12-02).** An explicit focus failure previously fell through
to `Input.insertText` even when the existing click-to-focus fallback failed. A successful pointer
click could also collapse the earlier replacement selection. Require positive focus recheck after
the fallback and restore the editable selection before insertion. Do not select on an explicitly
unfocused initial editor. Use rendered `innerText` (including an empty string), rather than falling
back to potentially hidden `textContent`. Reject non-string or exceptional editable readback and
require literal `true` without a CDP exception for the value setter. Preserve the existing single
pre-submit retry, normalization and best-effort mismatch cleanup. The offline fixture models the
focus, selection and readback paths; it does not prove live editor identity across a re-render,
provider acceptance, or exact preservation of whitespace already tolerated by normalization.
Windows offline acceptance PASS (2026-12-02): 111/111 input tests, 29/29 risk-stop tests and
1028/1028 full suite. Live editor variants remain unverified.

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

**D16 ChatGPT target binding correction (2026-12-02).** The old path-prefix check could accept a different
conversation ID, and a unique visible `aria-current` sidebar link could override the requested href.
Require the exact normalized path (trailing slash aliases only) and a visible matching href, including
the legacy fallback. Keep lazy-load scrolling and its existing bounds; stale active rows cannot short
circuit the target search. Offline fake-DOM acceptance covers prefix collisions, stale active rows,
missing and older targets, and trailing-slash aliases. Independent Windows offline acceptance
(2026-12-02) PASS: 54/54 focused, 29/29 restriction/restart and 1033/1033 full suite; exact
patch hash and result tree matched. Real older-history lookup/deletion and DOM changes between
lookup and click remain unverified.

---

### D17 — Any provider restriction must stop all provider work immediately (P1)

**Symptom.** A single provider may display a rate limit, account/service restriction, CAPTCHA/Cloudflare or
security-verification page while other provider turns remain active or queued, allowing the batch to continue
after a risk-control signal has appeared.

**Expected.** Any recognised provider-side risk/control signal trips a persisted global stop: abort all other
running providers, prevent queued and new turns, block automated provider-page login/read/cleanup, preserve the
restricted page and evidence, and report the provider/reason/time/affected turns. Completed local result files
remain readable. Do not retry, switch accounts/proxies or bypass the challenge. Resume only
after explicit user acknowledgement with `wfa broker acknowledge-restriction`; stopped turns are not replayed.
Normal model content refusals and routine signed-out sessions are not global risk-control signals.

**Acceptance.** Exercise rate-limit, account-usage-limit, Cloudflare/CAPTCHA, identity/2FA and access-denied
fixtures; verify one signal stops all active/queued providers, survives broker restart, rejects new turns,
leaves the provider page intact, and resumes only after explicit acknowledgement. Verify normal content refusals,
Workspace consent and ordinary `login_required` do not trip the global latch.

**D17 restart correction (2026-12-02).** Startup previously called the runner's browser recovery even
when a global stop had already been restored from disk. Recovery can start or replace Chrome; skip
this automatic call while the global latch is active, including corrupt stop state and a pending
Gemini quarantine reconstructed as a global stop. Normal startup and explicit inspection are unchanged.
A real multi-process fixture exercises the on-disk stop and quarantine, restored running/queued
snapshots, local completed result, 423 rejection, synthetic acknowledgement, and subsequent restart.
The runner is injected and does not touch Chrome or providers. Independent Windows NTFS acceptance
(2026-12-02): 29/29 focused and 979/979 full-suite tests, all three restart variants passed.
Actual provider-page preservation and power-loss durability are not established.

**D17 direct-read pending latch (2026-12-02).** The broker publishes `providerStopPending` before the durable stop-file write. Direct read previously ignored this field, unlike login/cleanup admission, and could enter browser recovery while that write was blocked. It also could return ordinary partial page text if a stop arrived during a primary sample. Apply the existing pending/durable stop guard to direct reads and recheck after ordinary primary samples, outside the page-probe error handler. Explicit intervention results and local completed-result reads keep their existing semantics. Offline fixtures cover the pending-write window and a stop arriving during a primary sample. Independent Windows acceptance (2026-12-02): 82/82 joint focused and 1072/1072 full suite; exact patch hash and tree match. Publishing a newly detected restriction from independent read/login paths, stopping in-flight CDP requests, and actual provider-page preservation remain outside this correction.

**D17 admission interruption (2026-12-02).** The create-turn POST can await a journal lookup, request-ID write, or queued snapshot after the initial stop check. A stop in those windows previously allowed a new runner to start or an obsolete queued turn to enter the scheduler after being halted. Keep the last stop-event identity across acknowledgement, recheck before registration and before scheduling, and retain a terminal non-submitted record once request-ID persistence may have started. If the queued write finishes after a stop/cancel transition, re-publish the terminal snapshot and do not schedule it. Offline loopback fixtures exercise the three persistence windows and acknowledgement before a blocked journal lookup resumes. Independent Windows acceptance (2026-12-02): 70/70 joint focused, 1076/1076 full suite, exact patch hash and result tree. This is not an atomic multi-process persistence protocol and does not publish independent read/login restrictions.

**D17 overlapping acknowledgement (2026-12-02).** Two authenticated acknowledgement requests could both enter the asynchronous clear path. One could clear the original stop, admit new work, and the delayed second clear could erase a newly published restriction. Reject concurrent acknowledgements with 409 before awaiting persistence; release the in-flight guard in finally, including on failure. The existing acknowledgement and quarantine sequence is otherwise unchanged. Isolated loopback fixtures cover the stale clear and a failed clear followed by a new explicit acknowledgement. Independent Windows acceptance (2026-12-02): 60/60 joint focused, 1078/1078 full suite, exact patch hash and tree. Independent read/login restriction publication remains outside this correction.

---

**D17 acknowledgement event binding (2026-12-02).** A non-overlapping delayed acknowledgement could still clear a newer restriction because the previous request had no event identity. The client snapshots authenticated broker status and sends the provider, trigger turn ID and detection time of the published or pending stop (or explicit null for no stop). The server keeps the overlap guard, validates the body, waits for existing publication, and rejects mismatches with 409 before any clear or quarantine write. Old clients without an identity cannot clear a new broker; the new client refuses to acknowledge a broker which does not advertise support. No automatic retry. This binds the wire request to the status snapshot, not to an earlier manual inspection. Independent Windows acceptance (2026-12-02): 66/66 joint focused, 1084/1084 full suite, exact patch hash and tree. Actual provider-page preservation remains UNVERIFIED.


**D17 direct restriction publication (2026-12-02).** Primary and fresh-corroboration reads and login title/challenge probes previously stopped locally without publishing the restriction to the rest of WFA. Publish only classified restriction evidence (not ordinary login/consent or answer text). A standalone observer with the broker instance lock persists the first stop without starting a broker; an observer without the lock sends one authenticated report to the verified, capable broker, which reuses the pending latch, cancellation and durable publication. Reports during acknowledgement of an active stop are deferred; after a successful old clear a new stop is latched before drain and the acknowledgement reports event changed. If the old stop remains active, the first-stop policy still applies. A publication failure is an explicit error, not proof of global stop. No disk-only fallback for a locked but unavailable/starting/exiting or incompatible broker; such transitions and the clear-to-replacement crash window remain unverified/limited. Independent Windows acceptance (2026-12-02): 94/94 joint focused, 1092/1092 full suite, exact patch hash and tree. No live provider validation.

**D17 startup/exit observer handoff and deadline (2026-12-02).** A direct read/login observer can run while a broker has acquired `broker.lock` but has not yet published `broker.json`, or after its listener has closed but before graceful shutdown releases ownership. The observer waits for a verified `/status` identity and direct-publication capability during startup. It sends at most one authenticated report POST. If that POST is ambiguous or the endpoint becomes unavailable, it waits for the original instance lock to become acquirable; only then does it inspect the durable latch and, if absent, persist the stop locally. A live but unreachable or incompatible owner is never bypassed and causes a bounded 30-second fail-closed error (100 ms polling by default). The remaining budget is passed to lock acquisition and each loopback request; a late status response cannot start a POST after the deadline. Independent Windows acceptance (2026-12-02): 75/75 focused and 1125/1125 full suite, exact patch hash and result tree. This does not cover detached callbacks after handler settlement, process/power-loss durability, missing prior latch, event identity before write, or actual provider-page preservation.

**D17 detached callback ownership (2026-12-02).** Graceful shutdown now waits for tracked asynchronous work that is deliberately detached from its originating request or runner task: `runner.cancel()` from direct restriction handling, explicit turn cancellation, and forced shutdown cancellation; startup result/request/turn pruning; and the asynchronous idle hook. Each promise remains in the broker-owned callback set until settlement. `waitForOwnedWork()` waits for admitted mutation handlers and active runners, then stop publication, then all detached callbacks before clearing `broker.json` or releasing `broker.lock`. Rejected callbacks preserve the prior best-effort behavior and do not become unhandled rejections. Offline fixtures prove lock retention after a stop/cancel handler and runner have settled, during forced shutdown cancellation, during startup pruning, and during an idle hook. No real browser/provider operation is involved. Independent Windows acceptance pending. Process/power-loss durability, event identity before write, missing prior latch, and actual provider detection/page preservation remain outside this increment.

**D17 startup handoff deadline (2026-12-02).** The 30-second handoff deadline was previously checked only after a status/report operation, so a status response arriving after the deadline could still start a report POST; each loopback request also retained the client's fixed five-second timeout. Use a monotonic clock, pass the remaining budget to instance-lock guard acquisition and each status/report request, and check again immediately before the single report POST. If the deadline expires before POST, send none. If a POST has started and its result is ambiguous, never retry it; continue only within the remaining handoff budget and report an explicit failure if no durable result can be confirmed. The deadline bounds waiting, lock contention and HTTP operations; once the observer has acquired the instance lock, an already-authorized local durable write is allowed to finish. Offline fixtures cover caller-bounded GET/POST timeouts, a late status response with no subsequent POST, and a published live owner record whose loopback listener is unreachable (no disk-only bypass). Independent Windows acceptance pending. This does not cover detached callbacks after handler settlement, process/power-loss durability, missing prior latch, event identity before write, or actual provider-page preservation.

**D17 shutdown ownership (2026-12-02).** The bounded five-second shutdown could release the broker instance lock while an admitted report/acknowledgement handler or an already-latched runner restriction was still writing or clearing the shared stop record. A disconnected client does not terminate its handler. Retain the record and instance lock until those critical operations settle, even beyond the ordinary shutdown budget. The usual bounded wait and cancellation for other active tasks remain unchanged. A stuck safety write can intentionally block graceful shutdown; do not forcibly unlock or retry provider work. This does not cover restrictions discovered by an uncooperative runner after the final publication check (including during record/lock release), inaccessible/startup owners, process termination, failed disk persistence or the old-clear-to-replacement crash window. Offline tests exercise disconnected report and acknowledgement clients and a delayed runner stop write. Independent Windows acceptance (2026-12-02): 81/81 joint focused, 1095/1095 full suite, exact patch hash and tree.

**D17 guarded stop replacement (2026-12-02).** When an acknowledgement has an admitted deferred direct report, the old durable stop must remain until the replacement atomic rename. Check a synchronous predicate before each deletion attempt, including transient sharing retries, with no event-loop yield between the check and unlink. If vetoed, publish the deferred report over the old file, preserving a stop if the replacement write fails or the process exits before replacement. This preserves the existence of a durable prior latch, not the new event identity before its write commits, and does not make a missing prior latch durable. The brief synchronous deletion can block the broker's event loop; keep existing bounded transient retry policy. No change to confirmation identity, classification, quarantine policy, or scheduler. Offline fixture includes abrupt child-process exit before replacement write and a subsequent broker restart. Independent Windows acceptance (2026-12-02): 85/85 joint focused and 1099/1099 full suite, exact patch hash and tree. Startup/unreachable owner handoff, power-loss durability and real provider detection remain unverified.

**D17 runner restriction during acknowledgement (2026-12-02).** A runner interrupted by an existing stop can still return or throw fresh restriction evidence while acknowledgement is clearing that stop. Previously its report returned the old event and was lost when clear completed. Use the same first-deferred-report slot and guarded replacement for runner results/exceptions and authenticated direct reports; preserve original trigger and evidence. Do not defer a runner's propagated global-stop halt as a fresh event. Offline tests cover returned and thrown restrictions, an inherited halt and normal completion, including old-file continuity at replacement. Independent Windows acceptance (2026-12-02): 89/89 joint focused and 1103/1103 full suite, exact patch hash and tree. This does not guarantee new identity persistence before the replacement write.


**D17 final shutdown ownership (2026-12-02).** A runner can return new restriction evidence after the five-second cancellation deadline, and a create-turn handler held in persistence can otherwise schedule after closing starts. Retain instance ownership until admitted create handlers and active runner tasks settle; recheck closing alongside the stop gate at each admission boundary. Reject pre-registration shutdown interruptions with 503, and keep a non-submitted failed record (`broker_shutdown`) once request mapping may have been recorded. A real stop still takes precedence. Keep the existing five-second cancellation trigger, but no longer promise bounded graceful ownership release when a runner or admitted request remains pending. Offline fixtures hold runners and admission writes beyond the real deadline; no live validation or forced termination. This does not establish crash durability, cover detached callbacks or all other mutation handlers, or solve inaccessible/startup observer handoff. Windows acceptance pending.

**D17 other authenticated mutation endpoint ownership (2026-12-02).** The final shutdown wait previously
covered provider-stop report/acknowledgement handlers, create-turn admission and active runners, but not other
authenticated POST handlers. A turn cancellation, Gemini quarantine activation/release or browser-show request
could therefore continue asynchronous state or browser mutation after the ordinary shutdown budget while broker
ownership was released. Track every authenticated POST handler admitted before closing and include it in the
same final ownership wait; exclude only `/shutdown`, whose handler schedules close after it returns. This does
not alter route admission, cancellation, provider-stop classification, quarantine policy or browser behavior.
It does not cover detached callbacks after their handler settles, startup/unreachable observer handoff, process
death, power loss or actual provider-page preservation. Windows acceptance pending.

### D18 — Gemini account-level restriction quarantine (P1)

**Symptom.** Google returned an account-level `/restrictions/280` page stating that Gemini service access had
been restricted. This is distinct from an ordinary quota/rate-limit event and remained present in a separate
Chrome instance using the same account.

**Expected.** A classified Gemini account-level restriction creates a durable Gemini-only quarantine in
addition to the global stop. Global-stop acknowledgement may allow ChatGPT/Claude to resume but must not
release Gemini. All Gemini page operations are refused before CDP/browser interaction until the user explicitly
runs `wfa broker release-gemini-quarantine` after independently reviewing the account state. Completed local
result artifacts remain readable.

**Acceptance.** Fixture-driven account-restriction detection; quarantine persistence across restart; all Gemini
ask/read/login/cleanup/broker/fan-out entry points blocked; non-Gemini providers remain available after global
acknowledgement; only explicit quarantine release re-enables Gemini. No live Gemini probing.

---

### D19 — Remove stealth and background-throttling launch behavior (P1)

**Symptom.** Chrome launch arguments hid the automation indicator and disabled normal background throttling;
optional human-like typing and curved cursor paths were also retained as anti-detection techniques. Background
mode also actively minimized the WFA Chrome window.

**Expected.** Keep CDP as the current local implementation, but do not conceal automation or bypass provider
controls. Remove `AutomationControlled` and anti-throttling switches; use direct CDP input; leave normal Chrome
background scheduling enabled. Background Chrome must remain a normal, non-minimized off-screen window and
must not activate provider tabs. Off-screen placement may still yield `document.visibilityState="hidden"`;
WFA must not spoof a visible state. Pacing/density controls are workload controls, not a claim of human behavior.

**Acceptance.** Assert the stealth/anti-throttling flags are absent in every browser mode, background launch has
no `--start-minimized`, adopted-browser execution does not call `Browser.setWindowBounds(...minimized)`, direct
input remains functional under fixtures, and no live provider restriction is deliberately provoked.

**Cold-launch focus acceptance (2026-12-02).** Independent Windows 11 Pro / Chrome 158.0.8127.37
acceptance passed the real cold-launch probe: the unrelated baseline Notepad PID `32380` remained the sole
foreground PID across 314 samples; Chrome PID `34660` never became foreground. Chrome used
`--no-startup-window`, created only an unnavigated `about:blank` target, and retained a normal off-screen
1440x1200 window at (-2000,-2000). Provider requests were zero and the uniquely owned Chrome process exited
during cleanup. Focused tests passed 123/123 and the Windows full suite passed 1115/1115. D19 is PASS.
This does not claim universal behavior under every desktop state; no provider page or restriction was tested.

---

### D20 — Apply the provider send gate to restored conversations (P1)

**Symptom.** Existing conversation turns bypassed the per-provider submission stagger. Parallel tasks using
different conversations could therefore submit in the same short time window even though new conversations
used the shared send gate.

**Expected.** Every submit, including a restored conversation continuation, uses the same per-provider gate.
Only the submission attempt is serialized; generations continue to use the existing 4-per-provider / 8-total
scheduler capacity. No automatic retries are added.

**Acceptance.** Deterministic tests verify same-provider new and restored conversations are spaced by the same
gate, different providers remain independent, cancellation does not let later submissions overtake, and the
4+4 generation scheduler limits remain unchanged.

---


### D21 — Keep manually inspected CDP Chrome reusable by WFA (P1)

**Symptom.** A desktop script or a user may open Chrome manually with the WFA profile and CDP enabled. If `browser.lock` is missing, recovery currently treats the held profile as an unknown owner; a separate direct Chrome launch can also bypass WFA's broker/profile lifecycle. A manual inspection should not force a new browser or lose the existing tabs.

**Expected.** `wfa cdp open` ensures a persistent broker, adopts the existing WFA Chrome when its profile owner, active-port file, CDP endpoint and listening PID are all verified, and restores the window for inspection without navigating, activating a tab or closing Chrome. The desktop CMD calls this command instead of constructing a Chrome command line. The broker and browser remain available after the CMD exits, and later WFA commands reuse the same process/profile. If the user closes all Chrome windows, a later command may relaunch the same persistent profile; it must not claim to reuse the terminated process. Ambiguous or unverifiable processes remain untouched and produce `RECOVERY_REQUIRED`.

**Acceptance.** Fixture tests cover verified manual adoption, wrong-port owner, missing CDP endpoint, ambiguous process and visible-window restoration. Verify no `Page.navigate`, `Target.activateTarget`, `Page.bringToFront` or `Browser.close` is issued by `cdp open`; verify repeated opens and subsequent WFA turns reuse the same PID/port. Run a Windows test with the supplied CMD and a dedicated WFA profile.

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

**F2 retry-safety correction (2026-12-02).** A definite pre-submit reason alone previously
permitted retry even with `safeToResend=false` or an uncertain/committed submission diagnosis.
Reject these contradictions and provider-stop/restriction markers. An F8 bundle fallback replaces
the visible child result, so a failed child without a send timestamp could previously make the
already-submitted original brief retryable. Refuse original-brief retry for attempted bundle
fallback history (including old records); preserve the parent timestamp separately from the
child. Human CLI retry suggestions now use the same eligibility gate. Existing definite pre-submit
failure records without a diagnosis remain eligible, subject to the existing broker gates.
Offline fixtures cover rejection without runner calls or sibling artifact mutation and positive
legacy eligibility. Independent Windows acceptance (2026-12-02): 31/31 F2/F8, 29/29 risk-stop/restart,
996/996 full suite, matching exact patch and result Git tree. No scheduler or concurrency changes;
live retry/failure acceptance remains BLOCKED and F8 live fallback remains UNVERIFIED.

### F3 — extract `FILE:` blocks from answers to disk (P2)

Answers frequently contain complete file contents in fenced blocks. Turn that into files on disk, with an
integrity self-check (block counts, fence pairing, hunk line counts) so a truncated answer cannot be written as
a valid file.

**F3 extraction correction (2026-12-02).** The parser already accepts multiple ANCHOR/REPLACE hunks
under a FILE declaration, but the integrity verifier previously compared the number of parsed hunks
with the number of FILE declarations. Count declarations and additional hunks separately. Apply
subsequent hunks to the prepared content, matching staging semantics; repeated FILE declarations
previously silently discarded earlier edits. Reserve the root `manifest.json` path (including case
variants and descendants) before writing, because the extractor's own manifest otherwise overwrites
provider content. Keep the existing fence, exact-anchor and path guards. The offline CLI fixture
extracts a synthetic unified diff, compares exact UTF-8 bytes and manifest hashes, and independently
runs `git apply --check` against a temporary repository without applying it. The extractor does not
certify arbitrary patch syntax or detect content omitted inside a syntactically complete answer.
Independent Windows offline CLI acceptance (2026-12-02) PASS: exact patch bytes and Git apply-check,
44/44 focused and 985/985 full suite. Live provider-generated FILE extraction remains BLOCKED
(no provider submission authorized); F4 live download remains unverified.

### F4 — download attachments produced by providers (P2)

The native download path is implemented: configure CDP download behavior, capture landed files, and
record size/SHA-256. The 2026-12-02 F4 local correction rejects unreadable directory baselines instead
of treating them as empty. Require two consecutive matching size/mtime observations (a missing file
or failed stat resets its stability history). Propagate cancellation through setup, fallback, click
boundaries, polling and hashing so an observed stop does not initiate a later click or report a new
capture. A click or CDP request already in flight cannot be undone; existing browser transfers are
not cancelled by this helper. The offline fixture does not establish browser/provider attribution,
server-side completeness or safe concurrent downloads into shared directories. Windows offline
acceptance and live download round-trip remain separate. Independent Windows NTFS offline capture
acceptance (2026-12-02) PASS: 92/92 download/attachment focused, 29/29 risk-stop and restart,
992/992 full suite; exact patch hash and result tree matched. Live download and attribution,
including shared-directory concurrent capture, remain UNVERIFIED.

*Upload (D3, D4) and download are separate paths; do not merge them.*

### F5 — Claude web adapter (P3)

Login flow plus a DOM adapter, following the existing provider adapter interface.

### F6 — workload pacing and provider submission gate (P3)

Configurable delays between local actions and batches, plus one shared per-provider submission gate for every
turn (new or restored conversation). The gate serializes only the submit attempt; generation remains concurrent.
These are workload controls, not human imitation or a guarantee against provider enforcement.

### F7 — clean up conversations created by a run (P3)

Delete only the conversations this tool created, never pre-existing ones. Requires the adapter to track the
conversation it opened.

### F8 — GitHub read failure fallback (P3)

The original automatic fallback requirement is superseded by the explicit per-invocation code-task
rule above. Native CDP must not probe or package the checkout, or create another turn, in response to
`REPO_UNREADABLE`. A completed, unambiguous unreadable answer is retained, with an advisory to explicitly
start a new single-provider `--code-task` invocation and fresh request ID if needed. If the parent already
requested a code-task snapshot, advise inspection instead; do not implicitly resend it. The
`bundle-already-sent` reason means a snapshot was requested on that invocation, not proof of upload
completion. No advisory to resend is generated for a non-completed or restriction-marked result. The
legacy manual fallback planner and historical fan-out records/retry veto remain intact. Offline tests
cover the actual default single-provider, fan-out and retry-provider CLI paths, including no second turn
and no fallback archive, plus a side-effect-free advisor fixture. Windows offline acceptance PASS (2026-12-02): 92/92 focused, 29/29 risk-stop/restart, 1036/1036 full suite;
no real provider submission is authorized.

### F9 — Skill slimming (P3)

The packaged Skill carries a large instruction document. Reduce it to what changes behaviour, and stop the agent
from over-thinking when the user explicitly names `wfa`.

### F10 — Humanized keystroke timing & curved mouse trajectories (rejected)

Do not implement. Human-like key timing and curved cursor paths are not used to conceal automation or evade
provider abuse controls. Production sends use the verified direct CDP input path.

### F11 — Default-ON debug issue logging & repro-only Skill rule (P2)

Enable a default-ON debug mode (opt-out via CLI flag or env var) that records failed `wfa` commands with bounded
log size/rotation and provides a command for local agents to append reproduction steps. Update the Skill so
local agents only record how to reproduce `wfa` issues and never modify or fix `wfa` itself.

**F11 bounded-log correction (2026-12-02).** The old pruning loop retained a single entry even when
its serialized size exceeded the entire 256 KiB budget, evicting prior records and violating the cap.
Reject that entry before taking the debug lock or replacing the file, including UTF-8 multibyte payloads.
Keep the existing entry cap, oldest-first pruning, opt-out and independent `debug.lock`. The new local
4-process test writes 480 entries in three phases to verify lossless writes below both caps, count rotation,
UTF-8 byte rotation, per-writer ordering, valid JSONL and no leftover lock/temp files. Independent
Windows NTFS acceptance (2026-12-02) PASS: 13/13 focused, 26/26 risk-stop, 976/976 full suite,
480 writes, 160 below cap, 200 count rotation, 42 byte-rotation entries / 256410 bytes. The accepted
patch SHA-256 and resulting Git tree matched exactly. No provider was accessed; F11 is closed for the
specified workload, not an indefinite endurance claim.

### F12 — Bilingual EN/ZH web UI support for ChatGPT and Gemini (P2)

Ensure all core interactions on ChatGPT and Gemini (send, stop, readback, file upload, Gemini Chat/Task mode
switching, login detection, and conversation deletion) work consistently on both English and Chinese web UIs.

### F13 — Browser reliability hardening (P2)

Keep the reliable pieces only: auto-detect host timezone (skip override when already `Asia/Tokyo`), use trusted
CDP clicks inside verified target bounds, evaluate DOM probes in isolated worlds where possible, and keep bounded
inter-batch workload pauses. Do not hide automation indicators or alter provider-visible browser signals.

---

## Out of scope

- Adding an MCP server or a Codex compatibility layer.
- Copying or vendoring ask-bridge browser-control code.
- Adding a second browser automation engine.
- Auto-resending an uncertain prompt.
- Writing provider-generated code directly into a user's repository without an explicit apply step.

## Main branch implementation and acceptance status (2026-12-01; source bundle HEAD `cfd0fec`; independent review run completed)

| Item | Main patch status | Remaining acceptance gap |
|---|---|---|
| D1 | Broker stays alive for non-terminal turns, authenticated mutations and active result persistence; stale idle callbacks cannot close a new idle interval | PASS: Windows offline admission/persistence/callback fixture (2026-12-02); live 10-minute no-wait generation unverified |
| D2 | Task read reuses the bound target and bounded reopen/settle flow; late binding is enforced, conflicting target reads fail closed | PASS: Windows offline late-binding fixture (2026-12-02), 52/52 focused, 29/29 risk-stop and 1022/1022 full suite; live read after provider-page reload / target loss remains unverified |
| D3 | CLI transport and chooser implemented; live DOM evidence collected; incremental exact-set ChatGPT pre-submit verifier and read-only census implemented | Windows manual-upload pre-submit verifier acceptance PASS (2026-12-02); upload completion unknown; post-submit new-turn media/marker verification not authorized; Gemini quarantined |
| D4 | Implemented split settle/stall timing and provider completion gates; cached direct URL read now requires fresh matching completion evidence | PASS: Windows offline corroboration fixture (2026-12-02); live short-answer, long-answer completeness and action-bar disappearance checks remain open |
| D5 | Implemented 420 s alive/dead classification, 600 s bounded continued wait and opt-in pause-event logging; offline summary preserves file/run boundaries | PASS: Windows offline multi-log aggregation (2026-12-02); historical five-run report (not recomputed): 9 pauses, 6 completed/3 censored, p50 91,417 ms, p90/max 145,432 ms, 0 timed out; `STALL_TIMEOUT_DECISION` remains PROVISIONAL |
| D6 | Composer-state capture is diagnostic only; it does not infer completion | Original live failure is not reproduced; reopen only with a captured trace |
| D7 | Challenge detection reports the restriction and preserves the provider page for manual inspection; no automatic navigation to `about:blank` | No live Cloudflare / human-verification page exercised; do not intentionally provoke a challenge |
| D8 | Closed for focus isolation: background reads/cleanup do not activate tabs or steal foreground; this review removes WFA-driven minimization | Off-screen normal pages still report `visibilityState=hidden`; reopen only with a new reproducible focus trace; visible mode is intentionally foreground |
| D9 | Closed as not reproducible from controlled evidence | Reopen only with a new same-key reuse trace |
| D10 | `--restore-last-session` removed from native Chrome launch | PASS: Windows offline adoption identity fixture under D21 (2026-12-02); live profile persistence and restart behavior remain unverified |
| D11 | Scoped bulk cleanup uses reusable tabs and bounded pacing; initial plan cannot expand on per-session reread; canonical alias deduplication and tombstones; cross-key URL conflicts and inconsistent same-key provenance veto store-based deletion | PASS: Windows offline plan/120-URL and cross-key ownership fixtures (2026-12-02); same-key ownership fixture also PASS on Windows (67/67 focused, 1071/1071 full suite); live large-history bulk cleanup remains unverified |
| D12 | Off-origin recovery is opt-in; email/username/sign-in/2FA and unknown form probes veto recovery; login polling honors existing stop/quarantine gates and stops on explicit restriction/challenge titles | PASS: Windows offline login-guard fixture (2026-12-02), 58/58 focused, 29/29 risk-stop and 1042/1042 full suite; live manual login/2FA remains unverified; standalone stop publication covered by D17 Windows offline acceptance (1092/1092 full suite) |
| D13 | Unique ready-file publication, guarded broker-owner replacement and bounded transient filesystem retries implemented | PASS: Windows 11 Pro / NTFS `H:`, 25/25 × 3 consecutive lock-suite runs; no `EPERM`, `EBUSY`, malformed JSON, duplicate owners or leaked locks |
| D14 | Multiline/whitespace/linkification normalization retained; explicit focus failure blocks insertion, successful focus click restores selection, rendered readback and value setter require valid responses | PASS: Windows offline input verification fixture (2026-12-02); live editor variants remain unverified |
| D15 | Missing/outdated ask-bridge is a doctor warning, not a native-path blocker | Round-2 doctor exited 0 with the legacy warning only |
| D16 | Bounded sidebar scrolling and URL/account-path normalization implemented; ChatGPT target path and sidebar href binding tightened | PASS: Windows offline target-identity and older-row fixture (2026-12-02); live older-session lookup and large-history cleanup remain unverified |
| D17 | Global provider-risk stop, passive first-party CDP HTTP 429 monitor, persisted broker latch, queued/running cancellation, status reporting and explicit acknowledgement implemented; graceful shutdown retains ownership across authenticated mutation handlers and tracked detached callbacks; direct observers use bounded startup/exit handoff | PASS: Windows startup/exit handoff and deadline refinement accepted (1125/1125 full suite); detached callback ownership is pending this increment's independent Windows acceptance. Broader crash/power-loss durability, new event identity before write, missing prior latch, actual provider detection and provider-page preservation remain UNVERIFIED |
| D18 | Gemini account-level quarantine is persisted separately and survives global acknowledgement/restart; independent-process fixture covers retained quarantine and pending-global-stop reconstruction | PASS: Windows NTFS independent-process quarantine/reconstruction fixture (2026-12-02); live Gemini remains BLOCKED by the recorded account restriction; do not probe until separate user authorization |
| D19 | Stealth/anti-throttling flags and humanized input are absent; WFA no longer minimizes background Chrome or adopted windows; off-screen GUI launches use `--no-startup-window` and create the first page through background CDP | PASS: Windows 11 Pro cold-launch foreground probe (314 samples; only baseline Notepad PID 32380, no Chrome foreground), normal off-screen window, `about:blank` only, zero provider requests; 123/123 focused and 1115/1115 full suite; no provider or challenge/rate-limit tests |
| D20 | Per-provider submit gate now applies to restored conversations as well as new conversations; generation concurrency unchanged | Deterministic spacing tests pass; no live burst/rate-limit test is permitted |
| D21 | `wfa cdp open` restores/adopts the managed Chrome without provider navigation; missing-lock manual CDP sessions are adopted only after PID/profile/port verification; desktop CMD uses the CLI; adoption rechecks the exact active port/path, process and listening PID before lock publication; cold launch also requires matching endpoint and listener identity | PASS: Windows offline adoption identity fixture (2026-12-02), 55/55 focused, 29/29 risk-stop/restart, 1047/1047 full suite, exact patch hash and tree; cold-launch identity fixture PASS on Windows (122/122 focused, 1061/1061 full suite); actual cold launch and post-change live reuse remain unverified. Prior isolated-profile PASS: 3 repeated opens reused PID/port/profile/target; CMD exit left Chrome and broker alive; no navigation/tab activation/provider turn; separate stale `_wfa-alt-home` lock was not touched |
| F1 | Gemini Task mode remains the default; stabilization-v3 accepts the Task placeholder as positive mode evidence when Gemini hides the switch on an existing conversation | Same-conversation Task follow-up live regression must pass; generic/Chat placeholder must continue to fail closed |
| F2 | Independent provider fan-out implemented; round-2 real 4 Gemini + 4 ChatGPT run passed with eight distinct conversations and answers; retry gate now vetoes negative submission evidence and attempted fallback history, with consistent human hints | PASS: Windows offline retry-safety fixture (2026-12-02); live retry/failure matrix BLOCKED; re-run capacity only after scheduler/runtime changes |
| F3 | Integrity-checked `FILE:` extraction implemented; multi-hunk counting, cumulative replacements and manifest path reservation corrected; offline CLI patch-byte fixture added | PASS: Windows offline CLI patch-byte acceptance (2026-12-02); live provider-generated FILE extraction BLOCKED |
| F4 | Provider download capture uses size/hash checks; reject unknown baseline, require consecutive size/mtime stability, honor cancellation | PASS: Windows offline capture (2026-12-02); live provider download, attribution and shared-directory concurrent capture UNVERIFIED |
| F5 | Claude adapter registered; live send/read evidence and round-3 one-off cleanup passed | Full Claude login, attachment and download matrix remains unverified |
| F6 | Bounded local workload pacing and a shared per-provider submit gate for new/restored conversations implemented; generation remains concurrent | Live provider rate-limit behavior is intentionally untested; no live burst test is permitted |
| F7 | WFA-created-only one-off automatic cleanup passed for ChatGPT, Gemini and Claude in round 3 | Manual/bulk cleanup is tracked under D11 and remains unverified at large-history scale |
| F8 | Native CDP sentinel is advisory only; automatic packaging and second turn removed to honor explicit `--code-task`; historical fallback records and legacy manual planner retained | PASS: Windows offline single/fan-out/retry authorization fixture (2026-12-02), 92/92 focused, 29/29 risk-stop and 1036/1036 full suite; live provider unreadable-answer and explicit follow-up remain unverified/blocked |
| F9 | Skill reduced to operating contract and safe recovery rules | No additional acceptance gap recorded |
| F10 | Deferred/opt-in; not part of the default path | Keystroke timing and curved mouse trajectories remain deferred |
| F11 | Default-on bounded debug logging with safe summaries and repro-only Skill rule implemented; reject oversized singleton records; 4-process rotation regression added | PASS on Windows NTFS, 480-write regression (2026-12-02); closed for specified workload |
| F12 | Bilingual ChatGPT/Gemini selectors and regression coverage added | Full live Chinese/English core-interaction matrix remains open |
| F13 | Timezone-aware launch, isolated-world probes, trusted randomized clicks and density limiting implemented | Background read/cleanup focus isolation passed round 2/3; automation-detection and sustained pacing effects remain unverified |

**Independent acceptance evidence (reports supplied with this workstream):**
- Review patch run in this environment (Linux, Node v22.16.0): `npm run check` PASS; `npm test -- --test-concurrency=8` 970 total / 969 pass / 0 fail / 1 skipped (the Windows-only case-insensitive include test). The focused D3/F4 file passes 68/68; the combined eight-file regression set passes 184/184.
- Supplied Windows review report: patch applied byte-for-byte on detached `cfd0fec`; `npm run check` PASS; three full-suite runs reported 969/969 PASS; Windows lifecycle/focus checks passed on the isolated review profile. The separate geometry fixture corrects the minimization/visibility causal claim.
- Round 2: PASS WITH BLOCKERS; 901/901 tests, `npm run check` clean, real broker conversation-lock behavior verified, and real 4+4 concurrency reached `runningTotal=8` with no cross-talk. Live Gemini Workspace-consent reproduction remained blocked.
- Round 3: PASS; 903/903 tests, `npm run check` clean, ChatGPT/Gemini/Claude background one-off cleanup all deleted successfully, 784/779/901 Windows samples respectively showed zero restorations, and visible-mode cleanup preserved activation.
- Stabilization-v2: FAIL; Windows full suite 909/909, D13 NTFS lock publication 25/25 × 3, D5 five-run pause measurement and ChatGPT per-turn snapshot freshness passed. Live D3 found `.png` silently omitted on ChatGPT and Gemini, Gemini `.docx` stem-only chip rejected, and Gemini Task same-conversation follow-up failed with `task_mode_control_not_found`. Stabilization-v3 repaired the CLI image transport and Gemini DOCX/Task automated paths, but round-3 live acceptance still found ChatGPT PNG/JPG/mixed image uploads failing closed; Gemini remained blocked by the account usage-limit page. Stabilization-v4 switches ChatGPT images to the trusted file-chooser event path; live acceptance is still required.

The round-2 D-1/D-2/D-3 acceptance findings and round-3 P2 cleanup-focus finding are closed by commits `572a1f7` and `1786171`. Those acceptance labels are distinct from backlog items D1/D2/D3 above. The automated suite still does not replace the remaining live checks. Claude must not be described as fully production-conformant until its complete login/attachment/download matrix passes.

## Related documents

- [`known-issues.md`](known-issues.md) — upstream ask-bridge defects (U1–U19) with wfa-side workarounds.
- [`UPSTREAM.md`](UPSTREAM.md) — reviewed ask-bridge commit and interface contract.
- [`../CONTRIBUTING.md`](../CONTRIBUTING.md) — scope, test expectations, upstream change procedure.
- [`ACCEPTANCE-TASKBOOK-REVIEW-CFD0FEC-2026-12-01.md`](ACCEPTANCE-TASKBOOK-REVIEW-CFD0FEC-2026-12-01.md) — independent review, local/Windows acceptance steps, D3 evidence gate and Codex handoff.


## Main review update — latest all-branches bundle `cfd0fec` (2026-12-01)

The bundle contains three independent snapshots: `main` (`cfd0fec68f06c1621ea074220dca68ea6872be5a`),
`neon` (`5592214e252d0ff0a9e40d60ea774e9c67ea017d`) and `muse`
(`b8ae1df05957abf338661c5573cc6831584925a2`). `neon` and `muse` are reference branches, not merge targets.
They diverge from main and were reviewed selectively; unrelated refactors, anti-detection/humanized input, and
provider-specific automation shortcuts were not imported.

### Implemented from this review

- Removed `--start-minimized` from background Chrome launch and removed the run-time minimize call for adopted Chrome; the window remains normal and off-screen, anchor-tab keepalive remains, and tabs are not activated.
- Corrected the causal wording: both minimized and off-screen states can report `document.visibilityState="hidden"`; the local fixture did not reproduce a zero-sized trigger. The patch removes WFA's minimize action but does not make an off-screen page visible.
- Added launch/adopted-browser regression assertions and a read-only ChatGPT preview census for the unresolved D3 evidence gap.

### Still open / requires separate acceptance

- D3: the 2026-12-02 evidence collection established distinct image/document identity channels. The incremental exact-set verifier passed live manual-upload pre-submit acceptance (2026-12-02); separately authorized post-submit media/marker verification remains open. Do not infer upload completion from decoded previews, thumbnail readiness or setter success.
- D14/D16: live multiline editor variants and older-history cleanup at scale remain unverified.
- D17/D18: Windows NTFS independent-process restart and quarantine persistence fixtures PASS (2026-12-02). Actual provider-page preservation remains UNVERIFIED; Gemini remains BLOCKED until explicit user authorization.
- D19: WFA-driven minimization is removed. The latest local fixture confirms off-screen normal and minimized windows both report `visibilityState=hidden`, with normal 34x34 trigger geometry in both; this does not establish a universal provider-menu cause. Repeated Windows open/reuse passed without navigation or focus change. The subsequent Windows A/B report found cold background launch steals foreground on both bare cfd0fec and the reviewed tree. Cold-launch isolation is a separate open defect and is not changed by D3.
- D21: Windows lifecycle/reuse was independently verified in the supplied report on an isolated profile (same PID/port/target across three opens; CMD exit left Chrome/Broker alive; no navigation or tab activation). The unrelated `_wfa-alt-home` stale lock was not modified.
- F12: full live Chinese/English UI matrix remains unverified.

### Branch comparison decisions

- Absorbed the evidence-backed D19 correction (do not minimize background Chrome) and corrected its documentation to avoid claiming off-screen pages are visible or that 0x0 geometry is universally caused by minimization.
- Did not wholesale cherry-pick muse/neon because they diverged substantially and contain changes outside the current main acceptance scope.
- Did not import humanized keystrokes/cursor trajectories or any restriction-evasion behavior.
- Kept Gemini quarantined and did not probe provider pages. The ChatGPT D3 census is read-only; no provider prompt was submitted during this review.
