# Backlog — open defects and planned work

This is the **wfa-side** list: defects in the native CDP engine (`wfa cdp`), the broker (`wfa broker`) and the
provider adapters. Upstream ask-bridge defects (U1–U19) live in [`known-issues.md`](known-issues.md).

State of `main` when this list was written: `f3d104e`, `npm test` = **503 tests, 503 pass**, Node.js >= 22.15,
zero runtime dependencies.

Implementation status (2026-11-26, branch `backlog/d1-f9-live-verify`, package 1.2.0):
first round commit `5146c1b` — `npm test` = **657 tests, 655 pass, 1 fail (pre-existing Linux-only
`cdp-stage.test.js:107`), 1 skipped**; fix round merged on top of it (D2, D3, D5, F1, F4, F7, F8
+ 3 side findings, see status lines) — `npm test` = **709 tests, 707 pass, 1 fail (same pre-existing
Linux-only `cdp-stage.test.js:107`), 1 skipped**; `npm run check` green. No live-browser validation
was run on this VM (no logged-in Chrome here) — every item that needs a real browser is marked
**awaiting live verification** below, with the manual command to run on Windows. Per-item status
lines were added under each heading; nothing else in this file was rewritten.

Side findings fixed in the fix round (from branch acceptance REPORT-7b9e1ceb.md): (a) EPIPE crash on
`broker status --json | head` — `process.stdout.on('error', …)` guard in `src/broker/cli.js`;
(b) 409 idempotency ignored `conversationId` — `src/broker/journal.js` now scopes the match per
conversation (unknown/legacy records stay conservative and still block); (c) stale `browser.lock` /
broker record printed as live by `cdp status` — status now verifies pid/port liveness with
`isInstanceAlive` and reports dead records as `alive: false` instead of printing them as live.
F5 was code-reviewed only (no conformance bugs found; all Claude selectors still UNVERIFIED).

Everything below was reproduced on a real Chrome with logged-in ChatGPT and Gemini accounts unless marked
otherwise. Items marked *(unverified)* were reported but not re-confirmed with a controlled experiment.

## Live verification — muse @ `3f59c5f` (2026-11-26 13:30, Windows 11 / Node 26.13.1 / Chrome 158)

Recorded on this branch only (the shared catalogue is on `main`; `neon` keeps its own copy).

`npm test` = **709/709** with `node --test --test-concurrency=1 --test-timeout=20000` (142 s).
The default `node --test` (parallel) **hangs** on this machine (>22 min, no output) — a test-infrastructure
problem, not a product failure; file-by-file runs all exit 0.

| Item | Live result | Detail |
|---|---|---|
| D1 | **pass** | `--no-wait`; broker pid 29816 unchanged at t+35 s; `read --task-id` returned `completed` ("R"). |
| D2 | **pass** | target tab absent → first `read --url` returned `completed` in 7.5 s, 976 chars, `userTurns=2`. |
| D3 | **fail (UI layer)** | `--file d3-attachment.txt` → `ATTACH_UPLOAD_FAILED` in 9.3 s, chip not visible within 7000 ms, diagnostics `{"inputFiles":[],"chipCount":1}`; broker accepted `--file` and created the turn (no more `NO_ATTACHMENT_SEEN`). Root cause still unestablished from code — see the D3 status line for the exact live probe. This round (2026-11-26, fix round 3): the failure is now self-diagnosing (`setterInputFiles` read-back immediately after the setter + full diag in the message) and `scripts/d3-live-probe.mjs` ships the probe. |
| D4 | not run this round | last run on 2026-11-26 11:2x passed (11,909 chars from Gemini). |
| D5 | **pass (a) / not live-verified (b)** | (a) `completed_stale_pending` at **453 s**, 14,385 chars, `pendingCount=368` frozen, `modelTextChars=14397`, stable ~420 s — the stale-pending fix works live. (b) Pause pairing NOT live-verified: the broker was started **without** `WFA_PAUSE_EVENTS_DIR`, so `d5-pauses/` was empty (env is read in the broker process, `cdp-engine.js:1006`); unit tests only. See the D5 status line for the runbook correction. |
| F1 | **fail** | 3/3 `task_mode_placeholder_not_confirmed`. DOM timeline: click succeeds (`aria-pressed` flips at ~2.09 s) but the placeholder shows intermediate "Type @ for connectors, skills and more" 2.4–5.0 s and only becomes "Describe a task" after the ask ends — the 2 s confirm window was too short. **Fix (2026-11-26, fix round 3):** placeholder poll bound 2000 → 5000 ms (100 ms poll, no fixed sleep); intermediate text explicitly never accepted; still fail-closed. Awaiting live re-verification. Caveat: the timeline proves the intermediate persisted *through* 5.0 s, not that it settles *by* 5.0 s. |
| D10 | **awaiting user design decision** | Every launch passes hardcoded `--restore-last-session` (`launch.js:66`); one launch restored 19 tabs (9 Gemini) and every Gemini navigation went to `/sorry`. User counter-evidence (2026-11-26 17:02): a manually launched Chrome **without** the flag still shows ChatGPT logged in — the "removing the flag breaks login" claim is contested. See the D10 status line. |
| F4 | **pass** | `--download-dir` captured `sample.csv` (6 B); turn record carries `downloads[]` with path, size, sha256, provider, downloadedAt. CLI stdout does not print the field. |
| F7 | **pass** | `wfa cdp cleanup --dry-run --json` listed 35 sessions / 2 candidates; filtered dry-run (`--provider gemini --conversation-id d9-muse-20261126`) listed exactly 1; real run deleted it in 2.7 s. |
| F5 / F8 / F9 | not re-run this round | unchanged from the previous round. |

**Gemini bot-check recurrence**: run2 was redirected to `https://www.google.com/sorry/...` after run1's
900 s session. See `reverdict/GEMINI-BOT-CHECK-ANALYSIS.md` — long-task runs must be spaced (≥30 min), and
the restored-tab pile-up must be cleared before each run.

## Live verification — muse @ `e6a8932` (2026-11-26 17:20, Windows 11 / Node 26.13.1 / Chrome 158)

Recorded on this branch only (REPORT-5b3e91ee.md). Broker 31304 on e6a8932 code; Chrome 39236 user-launched
without `--restore-last-session`.

`npm test` = **739 tests / 738 pass / 1 fail** (the fail is the `broker-turn-fields-f1-f4` flake, see below).

| Item | Live result | Detail |
|---|---|---|
| F1 | **mode switch pass, send fail** | 2/2 mode applied (`geminiMode.applied=true`, `placeholderVerified=true`, `placeholder="Describe a task"` — the 5 s poll works). Both asks then ended `send_unconfirmed` after 30 s: editor still held the prompt, `user-query` = 0, `model-response` = 0, send button present and `disabled=false`; CLI warned "prompt was already sent" and `sendCommittedAt` was set, both false. **Fix (2026-11-26, fix round 4):** `submitTurn` now verifies the send landed (editor emptied or new user turn, 5 s bound), one Enter fallback only on a verified no-op click, else `SEND_UNCONFIRMED`; `sendCommittedAt` is stamped only from the verified submit return. Awaiting live re-verification — see the F1 status line. |
| D10 | **pass (code + runtime + manual restarts)** | `buildChromeArgs` has no `--restore-last-session` (`has_restore=false`); user's manual no-flag restarts (normal close + `taskkill /F` force-kill) keep ChatGPT and Google logged in with no dirty-tab restore; real carriers are `__Secure-next-auth.session-token.0/.1` (exp 2027-02-24) and the Google SID family (~2028-01). The closed loop "wfa itself launches Chrome then logs in" was NOT run this round. |
| Flake | **fixed in code (2026-11-26, fix round 5), awaiting Windows re-run** | `tests/broker-turn-fields-f1-f4.test.js` failed 3/5 isolated reruns on Windows (expects `completed`, sees `queued`); 0/25 on Linux. Cause found and proven: `close()` could resolve before a completed turn was persisted — `runTurn` deleted the task from `active` before the persistence awaits (`src/broker/server.js:289-291`), so the post-restart assert could read the `queued` snapshot. **Fix:** `active.delete` / `controllers.delete` moved to *after* the persistence awaits in `runTurn`'s `finally` — the scheduler slot is still released early (so `/status` `runningTotal` is unchanged), but `close()` now waits for in-flight persistence; the idle-timeout path uses the same `close()`, so it is covered too. Regression test with an injected 300 ms slow store asserts `close()` waits (restored turn is `completed`, not `queued`); the test fails on pre-fix code (5/6) and passes with the fix (6/6, 5/5 isolated runs on Linux). Windows check: re-run this file isolated — the 3/5 rate should drop to 0. |
| D4 / D7 / F5 / F8 / F9 | not re-run this round | no code change. |
| D3 / D5 | not re-run this round | D3 only gained diagnostics in round 3 (live probe still pending); D5 not re-run. |

## Live verification — muse @ `613c099` (2026-11-26 18:56–19:12, Windows / Node v26.13.1 / Chrome 158)

Recorded on this branch only (REPORT-c7ec2e6f.md). Worktree `wt-muse-e7fa375`; new broker (pid 19920/31052) took over Chrome. Evidence: `reverdict/live-tests/20261126-1910-muse-613c099/`.

`npm test` = **749 total / 748 pass / 1 fail** (isolated `WFA_HOME`, serial). The 1 fail is `turn-lock-scope.test.js` "actual subprocesses recover a dead owner and never overlap" (`EPERM` rename; isolated reruns 2 pass / 1 fail) — a Windows environment flake unrelated to `613c099`. `npm run check` pass.

| Item | Live result | Detail |
|---|---|---|
| F1 | **pass** | Task send: `status=completed`, `text="TASKMODE_OK_2026"`, `geminiMode.applied=true`, `placeholderVerified=true`, `sendCommittedAt=1795687047485`, `userTurns=1`, 23.1 s. The round-4 send fix is live-verified; F1 is now fully done. |
| D3 | **fail (fail-closed, root cause now established)** | Both paths fail-closed with `ATTACH_UPLOAD_FAILED`, no submission: `inputFiles=[]`, `chipCount=1`, `matched=[false]`, `chipTexts=["TXT\nd3-attachment TXTd3-attachment close d3-attachment"]`, `sendReady=true`, `setterInputFiles=null` — reproducible 2/2 (CDP + broker `--file`; broker `files` reached the turn, so the CLI is exonerated). The chip IS present and its text contains the filename — but WITHOUT the extension, plus a `TXT` type badge — while the matcher required the full basename `d3-attachment.txt`. **Fix (2026-11-26, fix round 7):** stem-aware matching in `buildAttachmentVerifyJs` and `buildAttachmentPostSubmitVerifyJs` (`src/browser/adapters/gemini.js`, `attachmentNameMatchJs`): full basename still matches first; otherwise the stem must appear in the same chip text together with the extension label (case-insensitive), so a same-stem different-extension file cannot impersonate. Fail-closed unchanged. Awaiting re-verification — see the D3 status line. |
| D5 | **pass (a) / partially verified (b)** | (a) `completed_stale_pending`, `lastProgressAgoMs=420296`, `pendingCount=474`, `modelTextChars=17271`. (b) Pause events ARE now recorded for the first time: `d5-pauses/2876e26b….jsonl` exists (457 B). But `pauseSummary={pauseCount:1, completedPauses:0, openPauses:1}` — a completed pause pair (start+end) has still not been observed live; D5 (b) is only partially verified. |
| D4 | **pass** | Same session read: 18,141 chars, `partial=false`, body matches the page. |
| Flake | **pass** | `tests/broker-turn-fields-f1-f4.test.js` 5/5 on `613c099`, plus 10/10 on `dcb0f3b` — the round-5 persistence fix is live-verified on Windows. |
| D10 | **pass (closed loop)** | wfa itself launched Chrome; two logins 10 s apart both returned `logged in as bantams.reddy2h@icloud.com`, no manual login. D10 is now fully closed. |
| F5 / F8 / D7 / D1 / D6 | not run | F5: no Claude login (0 cookies on `claude.ai`). D7: no challenge triggered. D6: not reproduced. F8, D1: time/conditions insufficient. |

Side observation (record, do not fix): the new broker found 49 historical `running` orphan turns triggering the D1 guard (`process_query_failed`, `hasUncollectedWork=true`); `wfa broker clear-orphan` cleared 39, 10 returned `NOT_FOUND`, then ask worked normally.

## Live verification — muse @ `0afc6e0` (2026-11-26 19:33–19:38, Windows / Node v26.13.1 / Chrome 158)

Recorded on this branch only (REPORT-568eea8e.md). Worktree `wt-muse-e7fa375`. Evidence: `reverdict/live-tests/20261126-1935-muse-0afc6e0/`.

`npm test` = **758 total / 757 pass / 1 fail** (isolated `WFA_HOME`, serial). The 1 fail is `broker.test.js` "8 concurrent different turns complete without cross-talk" → `INVALID_ARGUMENT`; that file alone reruns 1 fail / 1 pass — a NEW broker flake (the `613c099` Windows run failed on `turn-lock-scope.test.js` instead). See the watch item below; it is not attributed to round 7 (which touched only the gemini adapter, driver, tests, and docs). `npm run check` pass.

| Item | Live result | Detail |
|---|---|---|
| D3 | **chip-match fix confirmed; send fails 3/3 with attachment** | The failure point moved from `ATTACH_UPLOAD_FAILED` (attachment verification) to `send_unconfirmed` (send confirmation) on all three paths (CDP #1, CDP #2 after discarding the unsent draft, broker `--file`): `needs_human` / `send_unconfirmed`, `sendOutcome=unknown`, `method=click`, `typedChars=55`, `elapsedMs≈22168` / `22148`. Page state at failure (CDP #1 and broker, identical): editor still holds the full prompt, `user-query = 0`, `model-response = 0`, send button present and `disabled=false`, `sendCommittedAt=null`. No resend attempted; unsent draft tabs closed. **Investigation (2026-11-26, fix round 8):** root cause NOT established from code + this report — see the D3 status line for the (a)–(e) adjudication and the exact live probe (`scripts/d3-send-probe.mjs` + two manual steps). Instrumentation only: the post-fallback `SEND_UNCONFIRMED` error now carries `submitAttempts: ["click", "enter-fallback"]`, surfaced in the terminal evidence (`method: "click"` was hardcoded and proved nothing). D3 closed loop still blocked. |
| Other items | not run this round | — |

Watch item — broker concurrent-turn flake (not chased this round): `tests/broker.test.js` "8 concurrent different turns complete without cross-talk" failed once on Windows (`INVALID_ARGUMENT`) and passed once on isolated rerun. Checked on Linux: the file passes 5/5 (24/24 each). No code path in POST `/turns` can produce a non-deterministic 400 for these 8 valid, distinct specs — `createTurn` validation (`src/broker/turns.js`) is a pure function of the payload, `persistTurnSnapshot` and `requestStore.recordRequest` swallow their own errors, and `parseBody` is deterministic per request — and rounds 5/6/7 did not touch the server create path (round 5 changed `close()` ordering, round 6 only the broker-ask CLI parsing, round 7 only the gemini adapter / driver / tests / docs). If it recurs on Windows, capture the full failure output (which assertion, response status/body) before investigating further.

## Live verification — muse @ `f8e713a` (2026-11-26 19:54–20:03, Windows / Node v26.13.1 / Chrome 158)

Recorded on this branch only (REPORT-28118e56.md). Worktree `wt-muse-e7fa375`. Evidence: `reverdict/live-tests/20261126-1955-muse-f8e713a/`.

| Item | Live result | Detail |
|---|---|---|
| D3 attempt 1 | **TIMEOUT with delivery** | `cdp ask --file d3-attachment.txt` reported `TIMEOUT` at 180 s, but the tab afterwards showed `userTurns=1` and the answer `D3_TOKEN_MUSE_F8E_OK` (the file's content) — the prompt WAS delivered and answered, but the CLI timed out. Do NOT use it as an unsent sample. See the secondary thread below — no code cause established; the exact evidence to capture next time is recorded in the D3 status line. |
| D3 attempt 2 | **send fails, clean reproduction** | New file `d3-attachment-b.txt`: `send_unconfirmed`, `submitAttempts=["click","enter-fallback"]`, `typedChars=55`, `elapsedMs=22171`, draft retained unsent. Broker stopped afterwards; Chrome 42540 alive, `browser.lock.actualDebugPort=7564`, draft tab `6C86CEBDC3F4B232D545362EB822D59E` still holds the unsent draft. |
| D3 send probe | **composer itself refuses** | Probe on the draft tab: `activeIsEditor=true` (focus in the editor, ariaLabel "Enter a prompt for Gemini", text is the prompt); exactly ONE send button (`aria-label="Send message"`, `disabled=false`, `aria-disabled="false"`, visible, rect x=1146,y=662,w=32,h=32); `sendLikeButtons` count 1 (no second submit control); chip `chipCount=1`, `matched=[true]`, text `"TXT\nd3-attachment-b TXTd3-attachment-b close d3-attachment-b"`; `processingIndicators=[]` (no spinner/uploading); `readState`: `userTurns=0`, `editorEmpty=false`, `signedIn=true`, `hasChallenge=false`. Manual (i) CDP `Input.dispatchKeyEvent` Enter: NO response (4 s later users=0, prompt retained, button enabled). Manual (ii) CDP `Input.dispatchMouseEvent` mousePressed/mouseReleased left at the button centre (1162,678): STILL NO response. So: not a missing control, not focus, not a second hidden control, not an unfinished upload — genuine trusted Enter AND genuine trusted mouse click are both silently ignored by the page; the composer itself refuses submission with this attachment present. The remaining cause must be in the page's internal state. **Fix (2026-11-26, fix round 9):** the change-event lead — see the D3 status line. |
| Other items | not run this round | — |

## Live verification — muse @ `078f7bd` (2026-11-26 20:18–20:25, Windows / Node v26.13.1 / Chrome 158)

Recorded on this branch only (REPORT-5848d1b4.md). Worktree `wt-muse-e7fa375`. Evidence: `reverdict/live-tests/20261126-2025-muse-078f7bd/`. The old draft tab was closed before the run; the run used a fresh clean tab; no resend of any delivered prompt.

| Item | Live result | Detail |
|---|---|---|
| D3 probe (first) | **change-event line works** | `setter.ok=true` (`nodePath=nodeId`); `immediate.inputs=[]` (input consumed + unmounted by React); chips were an empty shell first, full chip after 2 s; **`changeEvents=[{ files: ["d3-attachment.txt"] }]` — non-empty**, so React heard the change event; `verifyAfter2s`: `matched=[true]`, chip text `"TXT\nd3-attachment TXTd3-attachment close d3-attachment"`. The round-9 change-event fix is live-confirmed. |
| D3 ask (after) | **send + attachment work; completion detection is the remaining failure** | CLI returned `wfa: TIMEOUT` (turn `f72889a1…`, `state=needs_human`, `reason=hard_timeout`, `finishedAt=null`), but the page afterwards showed `userTurns=1`, `model-response=1`, and `cdp read` returned the file's content `D3_TOKEN_MUSE_078_OK` with `status=streaming` (text already complete). **No `send_unconfirmed` this time: attachment + submission both succeeded, the answer is correct.** The only remaining failure is completion determination / timeout: the 180 s hard timeout fired before the answer settled (still marked streaming at read time). This is 1 successful-send sample on `078f7bd`; stability still needs repeats. **Fix (2026-11-26, fix round 10):** the short-answer stale tier was ATTEMPTED and then REVERTED — the full suite proved it false-completes genuine pauses; see the D3 status line for the refutation and the evidence still needed. |
| Other items | not run this round | No `npm test` run in this report. |

## Live verification — muse @ `b1e1e4a` (2026-11-26 20:58–21:33, Windows / Node v26.13.1 / Chrome 158)

Recorded on this branch only (REPORT-7ca35df0.md round 1/3, REPORT-fc684681.md round 2/3). Worktree `wt-muse-b1e1e4a`. Chrome pid 42540, CDP `127.0.0.1:7564` (`browser.lock.actualDebugPort`; the task book's 4040 had no listener). Broker stopped before each run. The 3rd repeat is still pending at the time of writing.

| Item | Live result | Detail |
|---|---|---|
| D3 round 1/3 | **send_unconfirmed — FALSE NEGATIVE** | `cdp ask --provider gemini --prompt "read the attached file and reply with its exact content" --file <EV>\d3-attachment.txt --json --timeout 900`: CLI `needs_human` / `send_unconfirmed` at 23.4 s, `submitAttempts=["click","enter-fallback"]`, `typedChars=55`, `sendCommittedAt=null`. At that moment the editor still held the full prompt, the chip was complete and rendered, the send button enabled, `user-query=0`, `model-response=0` — read as a send failure in the first report. CORRECTION (21:33, same tab `6A30B0…`): the tab later generated conversation `/app/3d7b028267d5b74e` ("Requesting Exact File Content"); `wfa cdp read --url` returned `completed`, text `D3_TOKEN_MUSE_B1E_R1 \nd3-attachment.txt`; the pending-nodes probe showed `modelResponseCount=1`, `pendingCount=0`, `actionsPresent=true`, `answerActionsVisible=true`. So "prompt not sent" held only inside the 23 s window — the message WAS delivered later and completed. |
| D3 round 2/3 | **send_unconfirmed — FALSE NEGATIVE, caught in the act** | Same command, new token `D3_TOKEN_MUSE_B1E_R2`: CLI `send_unconfirmed` at 24.4 s, same evidence, `sendCommittedAt=null`. But the pending-nodes probe on the same tab showed the page had actually submitted: `userTurns=1`, `editorEmpty=true`, `stopVisible=true`, `modelResponseCount=0` (generation just started), the chip already consumed into the message. After generation, `read` returned `completed`, text `D3_TOKEN_MUSE_B1E_R2 \nd3-attachment.txt`, `userTurns=1`, `answerTurns=1`, `answerActionsVisible=true`, `pendingCount=0`, `stopVisible=false`. Pending-nodes after completion: `modelResponseCount=1`, 54 chars, `pendingCount=0`, `pendingLikeCount=0`, `actionsPresent=true`, readState completed. No resend; `wfa cdp read --task-id` with the broker stopped correctly returned `BROKER_UNREACHABLE ... submissionState=uncertain, safeToResend=false`. |
| D3 conclusions | **ACK false negative is the primary blocker; round-9 fix live-confirmed** | `send_unconfirmed` is a false negative in the ACK confirmation, not a send failure: 2/2 rounds delivered and answered correctly. The round-9 change-event fix is thereby live-confirmed (1 success on `078f7bd` + 2 deliveries on `b1e1e4a`). The pending-nodes probe worked as designed (completed case: `pendingCount=0`, `actionsPresent=true`, no stuck pending nodes). The original `078f7bd` TIMEOUT-despite-answer shape remains a separate, rarer case (1 sample) — its completion gate stays open. **Fix (2026-11-26, fix round 11):** see the D3 status line — the ACK bound and signals, not the send itself. |
| Other items | not run this round | — |

## Live verification — muse @ `4f6577c` (2026-11-27, Windows / Node v26.13.1 / Chrome 158)

Recorded on this branch only (D3-VERIFY-2026-11-27-muse-4f6577c.md, local agent). Worktree `wt-muse-4f6577c`, test branch `test/d3-4f6577c-p18` (local test branch, NOT for landing). Chrome 158.0.8127.37, alt profile (new Gemini account), CDP 8566, UI `zh-CN`. Full suite on Windows: **766/766 pass**.

| Item | Live result | Detail |
|---|---|---|
| D3 round 1/1 | **FAIL — false negative persists** | `cdp ask --provider gemini --prompt "read the attached file and reply with its exact content" --file <EV>\d3-attachment.txt --json --timeout 900`: CLI `needs_human` / `send_unconfirmed` at **74,754 ms**, `submitAttempts=["click","enter-fallback"]`, `typedChars=55`, `sendCommittedAt=null`, `conversationUrl` still `https://gemini.google.com/app`. But a read-only read of the tab showed the submission DID happen and answered correctly: `/app/fac1160ac79563ac`, `userTurns=1` (attachment chip + full prompt), `modelTurns=1`, answer `D3_TOKEN_MUSE_4F6577C_P18_R1D` (39 chars), `stopVisible=false`, `restriction=false`. Round 11's two changes (30 s ACK bound, `stopVisible` as submission evidence) did NOT eliminate the false negative on this path. |
| D3 rounds 2–3 | **not run** | Protocol requires 3 rounds ≥30 min apart; the user limited short-time bulk operations. Only 1 valid round exists, so the test is incomplete. |
| D3 root cause | **not established** | The shape is consistent with "after submission the tab navigates to `/app/<convId>` and the ACK poll cannot read the new state", but there was no per-poll sampling during the ACK wait, so it is unproven. The `SUBMITTED_WITH_UNVERIFIED_ATTACHMENT` branch was not triggered and is unverified. |
| D3 pass items | pass | Attachment upload chain works (chip 1.9 s, filename match 3.4 s); isolated `driver.attachFiles` repro `ok:true`, 3.6 s; prompt delivered with the attachment; Gemini answered correctly. |
| Chinese UI selectors | **BLOCKING — pristine `4f6577c` cannot run D3 on a Chinese UI** | `uploadTriggerSelector` only has English `Upload & tools`; the Chinese UI shows `上传和工具` → `buildUploadJs` returns `upload_trigger_not_found`. After fixing that, the send button is actually `button[aria-label="发送"]` while `sendSelector` only matches `Send message` / `发送消息` → `sendReady=false` → `ATTACH_UPLOAD_FAILED`. Temporary overlay on the test branch only (76b7dee: neon `c14af7b` patch 18's two upload selectors + menu-item text fallback; e8abce9: add `button[aria-label="发送"]`; 6cad467: failure diagnostics, read-only). The verdict above is therefore for **`4f6577c` + Chinese UI selector patches**; the D3 ACK decision code itself was NOT modified. See F12. |
| Enter double-submit | **new risk, unfiled** | After a successful click submit, Enter is still dispatched at 30 s (`submitAttempts=[click, enter-fallback]`). This round `userTurns=1`, no duplicate, but the path itself has double-submit risk — a business bottom-line issue. The Enter fallback fires because the ACK was not seen within 30 s even though the click succeeded. |
| Broker stale code | **procedure, not code** | The broker auto-started by `cdp ask` (pid 25672, started 16:45) kept using old in-memory modules after the code update, causing misleading diagnostics (`sendReady=false`). `broker stop` + re-run fixed it. Every future live verification must stop the broker first. |
| Environment | not wfa | Before verification the alt profile's Gemini tab was CDP-connected but `Runtime.evaluate` returned nothing while the ChatGPT tab in the same browser was normal; no wfa process was running; probes were read-only. The user clicked the tab and it refreshed itself — consistent with Chrome tab freezing/discarding. No evidence points at wfa; the Chrome-side mechanism is unverified. |
| Next (report's suggestion) | adjudication, then re-run | Give "ACK false negative (delivered but `send_unconfirmed`)" and "Chinese send label" separately to three-party adjudication (each side locates the root cause and produces a fix design; do not adopt a single-party design). After finalizing, change `muse` and re-run 3 rounds (≥30 min apart, broker stopped first). |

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

**Status (2026-11-26): done in code, awaiting live verification.** Idle timer now consults
the turn store (`src/broker/server.js` `hasNonTerminalTurn` + 5 s idle grace); a
`needs_human`/restored non-terminal turn pins the broker until terminal or explicit
`wfa broker stop`. Caveat: `wfa broker start` hardcodes `mode: "tray"`, which never idles —
the idle timer only fires in `off` mode, so the 10-minute live run must confirm the
production path.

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

**Status (2026-11-26): fix round done in code, awaiting live verification.** Branch
acceptance FAILED on both paths, so the settle was fixed twice: (a) the `attachTab` branch
now also enters settle (a restored-session shell tab is sampled only after message nodes
render, bounded 10 s); (b) settle completion now requires `answerText.trim().length > 0`,
not just any message node — ChatGPT renders user turns → answer shell/action bar → body
text, and the old `userTurns > 0` condition ended settle while the text was still empty.
A genuinely empty conversation still returns `unconfirmed` after the 10 s bound; no fixed
sleep. Regression tests in `tests/cdp-read-d2-fix.test.js` cover both paths
(`src/engines/cdp-read.js`).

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

**Status (2026-11-26): done in code, awaiting live verification.** Root cause was worse
than stated: Gemini `buildAttachmentVerifyJs` referenced free variables (`sendReady`,
`bases`) so it always threw `ReferenceError` in-page. Fixed (`src/browser/adapters/gemini.js`):
filename-verified chips, selector no longer matches the attach button, fail-closed with
`ATTACH_UPLOAD_FAILED` and no submission. ChatGPT already verified by name (locked by test).

**Follow-up (2026-11-26, branch acceptance FAILED):** the chip is transient — with
`d3b-probe.zip` (421,605 B) the verify passed at the submit moment (`present: true`),
Gemini dropped the zip afterwards, the prompt was submitted anyway (`sendCommittedAt`
written, Gemini answered "No attachment or zip file was provided") and the CLI timed
out after 150 s instead of returning an error. Fix (merged into `backlog/d1-f9-live-verify`):
(1) re-verify at submit time inside the send slot, before any send intent is journaled —
`src/browser/driver.js` `verifyAttachments`, `src/engines/cdp-engine.js` pre-submit
re-check; failure returns `ATTACH_UPLOAD_FAILED` with no submission and no
`sendCommittedAt`. (2) confirm post-submit that every filename is in the newest user
turn (`buildAttachmentPostSubmitVerifyJs` in `gemini.js` / `chatgpt.js` / `claude.js`,
`driver.confirmAttachmentsPostSubmit` with a baseline-user-turns guard, bounded 10 s);
a failed confirmation returns `SUBMITTED_WITH_UNVERIFIED_ATTACHMENT` with the turn
record (`sendCommittedAt` set) instead of waiting out the completion timeout — and
never auto-resends. Filename verification is unchanged and still enforced at all
three checkpoints. Still awaiting live verification on Windows (no logged-in Chrome
on the Linux VM); the post-submit `user-query` filename rendering is the step most
in need of a real-DOM check.

**Neon alignment (2026-11-26, branch `fix/neon-hotfix-align`, from neon `5676132`):**
muse already forwarded `files` through `POST /turns` (`src/broker/server.js:353`,
`src/broker/turns.js`); ported only the missing parts — `createTurn` now validates
`files` as absolute paths, max 20 (`MAX_TURN_FILES`), and the request hash includes
`files` (conditionally, so no-files hashes stay byte-identical and stored orphans
still replay). `wfa broker ask` still has no `--file` support (follow-up, not
covered by neon either).

**Follow-up (2026-11-26, fix round 6, muse only):** `wfa broker ask --file`
is now supported — the gap flagged in round 2 is closed. `src/broker/cli.js`
registers `"file"` as a value flag (repeatable, accumulated like `wfa cdp ask
--file`), expands the inputs with the same `expandAttachmentInputs` (relative
paths resolve against the cwd, directories and globs expand), and forwards the
expanded absolute list into the `POST /turns` `files` field; `createTurn`
validation (absolute, at most 20) and the 400 `INVALID_ARGUMENT` / 409
`REQUEST_ID_CONFLICT` errors apply unchanged server-side. D3 verification can
now also go through the broker:

```powershell
wfa broker ask --provider gemini --prompt "read the attached file and reply with its exact content" --file <EV>\d3-attachment.txt --wait --json --timeout 180
```

Expect the turn to carry `files: [<absolute path>]` and the same two
acceptable D3 outcomes as the CDP path (completed with the file's content, or
fail-closed `ATTACH_UPLOAD_FAILED` with no submission). No change to
`wfa cdp ask --file`, the upload/verify logic, or any other production code.

**Follow-up (2026-11-26, branch `fix/d3-upload-investigate`, live report
REPORT-8ead8b4b.md §5):** `wfa cdp ask --provider gemini --file d3-attachment.txt`
still fails with `ATTACH_UPLOAD_FAILED`, `diagnostics={"inputFiles":[],"chipCount":1}`
— chip not visible within 7000 ms. Code investigation established the following
(file:line on this branch); the UI-layer root cause itself is NOT established
from code alone and still needs the live probe below — no guessed fix was made.

Established from code:
- (a) The failure message discarded the discriminating fields. `verifyAttachments`
  returns `matched` / `chipTexts` / `sendReady` (`src/browser/adapters/gemini.js`
  ~285–305), but `attachFiles` only serialized `{inputFiles, chipCount}`
  (`src/browser/driver.js:678–679`). With `chipCount=1` the message could not
  distinguish “the one matched element is an empty shell with no filename”
  (`matched=[false]`, `chipTexts=[""]`) from “chip matched but send not ready”
  (`sendReady=false`). Fixed: the message now carries the full diag.
- (b) The setter's outcome was never read back. After `DOM.setFileInputFiles`
  succeeds (`src/browser/driver.js:646–657`), nothing read `input.files` until
  the verify poll — up to 7 s later — and the code's own comment
  (`driver.js` ~665–668) says React reads files into state and then clears
  `input.files`. So `inputFiles: []` in the failure diag is consistent with
  both “setter never landed” and “React consumed and cleared”. Fixed: one
  best-effort `Runtime.evaluate` read of `input.files` immediately after the
  setter returns, recorded as `setterInputFiles` in the failure diagnostics
  only — it never participates in the pass/fail decision (React may clear
  within milliseconds; an empty read-back is not failure evidence). A
  failing read-back is swallowed (`null`) and never masks the verify outcome.
  Fail-closed behaviour unchanged (`ATTACH_UPLOAD_FAILED`, no submit).
  Regression tests in `tests/cdp-attach-d3-f4.test.js` (3 new).
- (c) Ruled out as the live cause by the observed error shape: a stale node
  between `DOM.querySelector` and the setter would throw
  `CDP DOM.setFileInputFiles failed` (`driver.js:657`); the live run reached
  chip verification instead, so the setter call returned success at the
  protocol level. Protocol success ≠ files landed in the input — that is
  exactly what `setterInputFiles` now observes.
- (d) `chipCount=1` is consistent with the selector matching an
  always-present empty wrapper: `attachmentChipSelector`
  (`gemini.js:280`) includes the broad `[class*="attachment-preview"]` arm,
  which matches any element whose class contains that string, chip or
  container. Whether such a wrapper exists in the live Gemini DOM cannot be
  established from code — the probe must dump the matched element's HTML.
- (e) Not changed: the 7000 ms / 200 ms poll (`driver.js` verify call),
  `buildUploadJs` trigger/menu/input sequence (`gemini.js:221–268`), the
  pre-submit re-verify and post-submit confirmation paths.

Still awaiting live evidence — run on Windows, in order (do not re-run
blindly; each step's output decides the next):
1. Re-run the exact D3 command with this build and paste the FULL
   `ATTACH_UPLOAD_FAILED` message (now enriched):
   ```powershell
   node bin/wfa.js cdp ask --provider gemini --file <EV>\d3-attachment.txt --prompt "read the attached file and reply with its exact content" --timeout 180 --json
   ```
   Read it as: `setterInputFiles=["d3-attachment.txt"]` + `matched=[false]`,
   `chipTexts=[""]` → setter landed; the matched element is an empty shell —
   fix the chip selector / require non-empty chip text. `setterInputFiles=[]`
   + `matched=[false]` → setter did not land (or React cleared within ms —
   go to step 2). `matched=[true]` + `sendReady=false` → chip fine, send
   button not ready — investigate `sendSelector`.
2. Only if step 1 is still ambiguous, run the probe script against the
   user's already-open logged-in Gemini tab with the broker STOPPED (port
   from `browser.lock` `actualDebugPort`; it never types or submits, the
   chip stays in the composer until the tab is refreshed):
   ```powershell
   node scripts/d3-live-probe.mjs --port 4040 --file <EV>\d3-attachment.txt
   ```
   It replays buildUploadJs → setter → immediate dump of EVERY matching
   input (`accept`, `files`, `isConnected`), whether a `change` event fired,
   the matched chips' `outerHTML`, and the verify diag immediately and after
   2 s. Interpretation: multiple matching inputs with files on a different
   one than the setter targeted → `DOM.querySelector` picks the wrong input;
   `changeEvents=[]` with files present → React never heard about the
   upload; a chip `outerHTML` with no filename → empty-shell selector match.

**Follow-up (2026-11-26, fix round 7, live REPORT-c7ec2e6f.md): root cause
established — the chip-match predicate, not the setter or the upload.**
Both paths (CDP and broker `--file`) fail-closed 2/2 with the same
diagnostics: `inputFiles=[]`, `chipCount=1`, `matched=[false]`,
`chipTexts=["TXT\nd3-attachment TXTd3-attachment close d3-attachment"]`,
`sendReady=true`, `setterInputFiles=null`. The chip IS present and its text
contains the filename `d3-attachment` — twice, plus a `close` label — but
the matcher (`src/browser/adapters/gemini.js` `buildAttachmentVerifyJs`)
required the full basename `d3-attachment.txt`, and Gemini renders the
chip name WITHOUT its extension (the type shows as a separate `TXT`
badge). Fix (`attachmentNameMatchJs`, shared by the pre-submit verify and
the post-submit user-turn verify): full basename still matches first;
otherwise the stem must appear in the same chip text together with the
extension label (case-insensitive), so `foo.md` cannot impersonate
`foo.txt`. The post-submit side uses the same matcher because the
conversation renders the same chip — that half is inferred from the chip
rendering, not directly observed live, and the re-run below confirms it.
Fail-closed unchanged. Regression tests in `tests/cdp-attach-d3-f4.test.js`
(9 new, incl. the exact live chip text; 5 fail on pre-fix code via stash,
4 are guards that also pass pre-fix).

Second finding, same diagnostics: `setterInputFiles=null` is NOT a setter
failure. By the read-back expression's own semantics, `null` means
`document.querySelector` found no input element at read-back time (an
input found with empty files returns `[]`; the setter used the same
selector and succeeded at the protocol level, and the chip then appeared
with the filename, proving the file reached React state). So React
consumed the file and unmounted the transient input within milliseconds
of the setter — for Gemini this read-back can only ever prove whether
the input is still present, never whether the file landed; the chip is
the success signal. The failure diagnostics now also carry
`setterInputFound` (`src/browser/driver.js`): true = read back an array
(input present, files may be empty); false = evaluate ran but the input
was already gone; null = the evaluate itself failed (exception / no
result) and the read-back is unreliable. The read-back stays diagnostic
only and never affects pass/fail.

Re-verification (Windows, either path — both use the shared verify layer):

```powershell
wfa cdp ask --provider gemini --prompt "read the attached file and reply with its exact content" --file <EV>\d3-attachment.txt --json --timeout 180
wfa broker ask --provider gemini --prompt "read the attached file and reply with its exact content" --file <EV>\d3-attachment.txt --wait --json --timeout 180
```

Expect `completed` with the file's content in the answer (the post-submit
confirmation must also pass — a `SUBMITTED_WITH_UNVERIFIED_ATTACHMENT`
ending would mean the user-turn rendering differs from the chip and needs
its own look). Fail-closed `ATTACH_UPLOAD_FAILED` with no submission
remains the acceptable failure outcome; paste the full diagnostics if it
still fails.

**Follow-up (2026-11-26, fix round 8, live REPORT-568eea8e.md): the
chip-match fix works — the failure moved, and the send itself now fails
WITH an attachment, 3/3 on all paths (CDP #1, CDP #2 after discarding the
unsent draft, broker `--file`).** `needs_human` / `send_unconfirmed`,
`sendOutcome=unknown`, `method=click`, `typedChars=55`,
`elapsedMs≈22168` / `22148`. Page state at failure (probed on CDP #1 and
broker, identical): editor still holds the full prompt, `user-query = 0`,
`model-response = 0`, send button present and `disabled=false`,
`sendCommittedAt=null`. No resend attempted; unsent draft tabs closed.
Contrast: WITHOUT an attachment the same Task-mode send PASSED live at
`613c099` (23.1 s, `completed`, `TASKMODE_OK_2026`, `userTurns=1`), and
Chat-mode sends without attachment passed in the D4/D5 runs — so the
attachment's presence is the variable, not the send path itself.

Adjudication from code + this report (file:line on this branch):
- (a) A different send control with an attachment — RULED OUT in its
  strong form. `submitTurn` (`src/browser/driver.js:848+`) clicks only
  when exactly ONE enabled button matches `sendSelector`
  (`button[aria-label="Send message"], button[aria-label="发送消息"]`,
  `gemini.js:19`); two matches throw `SEND_BUTTON_AMBIGUOUS`, zero throw
  `SEND_BUTTON_DISABLED`/`SEND_BUTTON_MISSING`. The observed outcome is
  `SEND_UNCONFIRMED`, which only occurs on the `clicked === true` path —
  so exactly one enabled button matched and was clicked. NOT ruled out:
  the one matched button may not be the real submit control when a chip
  is present (selector checks only the aria-label) — needs the live
  sweep below.
- (b) The ACK check confounded by the attachment — RULED OUT. The ACK is
  `editorEmpty === true || userTurns > baseline`
  (`driver.js`, `isAcked`). At failure time the editor genuinely still
  holds the prompt and `user-query = 0`, so both readings are correct,
  not misreads. Also, `typePrompt` read the editor back and matched the
  55-char prompt exactly (`driver.js` `isPromptTextMatch`) — if the chip
  text lived inside the contenteditable, that read-back would have
  failed. The chip is outside the editable; the ACK works and the send
  genuinely did not happen.
- (c) The Enter fallback — attempted and ALSO failed. The code runs one
  Enter keyDown/keyUp only after a verified no-op click (`clicked:true`
  + first 5 s ACK wait fails, `driver.js` ~1000–1016), then a second 5 s
  ACK wait, then throws. `elapsedMs≈22 s` is consistent with that full
  path (click + 5 s + Enter + 5 s, plus attach / 4–6 s batch pace /
  typing / reverify before it); a throw from the click-evaluation-error
  paths, which skip Enter, would land near 10–12 s. Why Enter failed is
  NOT determinable from code: `Input.dispatchKeyEvent` goes to the
  FOCUSED element, and nothing after `typePrompt` (which focuses the
  editor) moves focus — but that is a code reading, not an observation.
  Separately, `method=click` in the report is HARDCODED
  (`src/engines/cdp-engine.js:1261`) and records nothing about what was
  tried — it says "click" even when Enter ran. Fixed as instrumentation
  this round (not a send fix): the post-fallback `SEND_UNCONFIRMED`
  error now carries `submitAttempts: ["click", "enter-fallback"]`
  (`driver.js`), surfaced in the terminal evidence as `submitAttempts`
  (`cdp-engine.js`); `method` is left unchanged. Regression test in
  `tests/browser-driver.test.js` (fails on pre-fix code via stash).
- (d) A missing attachment-ready wait — REAL GAP, cause NOT
  established. Nothing in the code waits for upload/processing
  completion: `verifyAttachments` (`driver.js:755+`) only checks chip
  text match + `sendReady` (button visible and not disabled), and there
  is no spinner / `aria-busy` / uploading / processing check anywhere
  in `gemini.js`, `driver.js` or `cdp-engine.js` (grep: zero hits). So a
  click during processing may be silently ignored even with
  `disabled=false`. But the timeline argues against it being the whole
  story: attach → 4–6 s batch pace → casual pace → composer-ready →
  typing → casual pace → reverify (≤2 s) → submit is ~10 s after the
  setter for a tiny `.txt` file. Whether processing was still pending
  at click time cannot be established from code or from this report
  (the probe did not capture any processing indicator) — the probe
  below must capture it.
- (e) Chip overlay covering the button — RULED OUT. The click is a JS
  `.click()` on a freshly re-queried node, not coordinate-based, so
  hit-testing / overlay coverage cannot affect it.

No fix was invented: the root cause is NOT established from code +
this report. Live probe (script + manual steps), in order:
1. Reproduce the failure once with the current build (either D3
   command above), leaving the unsent draft in the tab. Stop the
   broker. Run the read-only probe against that tab (port from
   `browser.lock` `actualDebugPort`; it never types, clicks or
   submits):
   ```powershell
   node scripts/d3-send-probe.mjs --port 4040 --file <EV>\d3-attachment.txt
   ```
   It dumps one JSON object: `activeElement` (and whether it is the
   editor), every button matching `sendSelector` (label / disabled /
   rect / visibility), a sweep of all buttons mentioning
   Send/发送/Submit/提交, every matched chip's `outerHTML`, any
   processing indicator inside the composer (spinner / progress /
   `aria-busy` / "上传中" / "处理中"), the editor's `innerHTML` and
   whether the chip sits inside it, plus the adapter's own
   `readState` and the attachment verify diag. Read it as:
   `activeIsEditor=false` → focus moved after typing; Enter had no
   target. A second send-like button, or a matched button whose label
   / rect differs from the real send control → the selector is wrong.
   A processing indicator present → the composer was still processing
   at click time; the fix is a processing-ready wait before submit.
   Chip inside the editor → the ACK read is corrupt (contradicts the
   code reading above; report it verbatim).
2. In the same tab, the OPERATOR does two manual steps, reporting
   each outcome separately: (i) press Enter on the physical keyboard —
   if the prompt submits, the CDP-dispatched Enter was the problem
   (focus or event path); (ii) if Enter does nothing, click the send
   button with the mouse — if that submits, the JS `.click()` was the
   problem; if it also does nothing, the composer itself is refusing
   with an attachment present. The draft was never sent, so either
   manual step is a first submit, not a resend. If either step
   submits, let the answer run and do not re-run wfa against the same
   draft afterwards.
3. Paste the probe JSON + the two manual outcomes. No further code
   change until that evidence lands.

**Follow-up (2026-11-26, fix round 9, live REPORT-28118e56.md): the
probe is decisive — the composer itself refuses, and the change-event
lead is the remaining code-side cause.** Attempt 1 (`cdp ask --file`,
d3-attachment.txt) reported `TIMEOUT` at 180 s but the prompt WAS
delivered and answered (`userTurns=1`, answer `D3_TOKEN_MUSE_F8E_OK`)
— see the secondary thread below. Attempt 2 (new file
d3-attachment-b.txt) is a clean reproduction: `send_unconfirmed`,
`submitAttempts=["click","enter-fallback"]`, `typedChars=55`,
`elapsedMs=22171`, draft retained. Probe on the draft tab:
`activeIsEditor=true`; exactly ONE send button (enabled, visible,
rect 1146,662,32,32); `sendLikeButtons` count 1; chip matched;
`processingIndicators=[]`; `readState` `userTurns=0`,
`editorEmpty=false`, `signedIn=true`, `hasChallenge=false`. Manual
(i) CDP `Input.dispatchKeyEvent` Enter: no response. Manual (ii) CDP
`Input.dispatchMouseEvent` at the button centre (1162,678): still no
response. Round 8's (a)–(e) adjudication now extends: the selector,
focus, second-control, processing-indicator, and JS-vs-real-event
leads are ALL ruled out — the remaining cause is the page's internal
state (framework / upload state / event interception).

Fix (`src/browser/driver.js` `attachFiles`): after
`DOM.setFileInputFiles` wfa dispatched NO DOM event, while a real
file pick fires bubbling `input` then `change` on the input — and the
framework's change handler is the step that registers the file in the
app's internal upload state and arms the submit gate. The chip renders
anyway (a different path reads `input.files`), the button looks
enabled, yet trusted input is silently ignored: exactly the signature
of an app that never heard about the upload. `attachFiles` now
dispatches that pair immediately after the setter read-back and
before the verify poll, on every `input[type="file"]` currently
holding files — the generic selector, not the adapter one, because
the live read-back proved the adapter selector finds no input after
the setter (`setterInputFiles=null`: transient input unmounted, or
class/accept drifted so the selector no longer matches). Same pattern
as `typePrompt`'s value branch (native setter + synthetic `input`
event, `driver.js:522`). Diagnostic only: the failure message now
also carries `changeEventDispatched` (true = dispatched on ≥1 input;
false = the evaluate ran but no input held files; null = the evaluate
itself failed); it never throws and never changes pass/fail, and the
no-attachment path is untouched. Honest caveat, recorded not hidden:
this VM has no browser, so it cannot be verified here whether CDP's
setter already fires these events — if it does, this dispatch is a
duplicate (same files, same handlers), and the live run's chipCount +
submit outcome will decide it. If the next live run reports
`changeEventDispatched=false`, the dispatch never landed (input
already gone) and the next step is `scripts/d3-live-probe.mjs`,
which installs change listeners BEFORE the setter and reports
`changeEvents` — that settles whether a change event fires at all.
Regression tests in `tests/cdp-attach-d3-f4.test.js` (3 new: dispatch
issued after the setter and before verify; no file-holding input →
`changeEventDispatched:false` in the message; a throwing dispatch
never masks the verify outcome; all 3 fail on pre-fix code via stash).

Secondary thread — attempt-1 TIMEOUT with delivery (investigated,
NO code cause established, no fix): the send landed and the answer
was produced, yet `waitForCompletion` never returned `completed`
within the 180 s hard timeout. Gate analysis (`driver.js`
`waitForCompletion`, Gemini does NOT declare
`requiresCompletionActions`, so `requiresActions=false`): completion
needs `belongs && hasAnswer && settled && stopGateSatisfied &&
actionsDone`. `belongs` holds (answerTurns 1 > baseline 0, text
non-empty). `stopGateSatisfied` holds after the stop button goes or
60 s of `stopDegraded`. The two gates that can stay false for 180 s
are `settled` (needs 4 s with no change in answer text, pendingCount,
or page full text — a mutating model-response, e.g. an attachment
upload indicator that never resolves, would refresh it forever) and
`actionsDone` (`isActionsDone`, `driver.js:27-36`: `false` when no
`message-actions` element exists AND `pendingCount > 0` inside the
last `model-response`). The stale-pending rescue cannot help a SHORT
answer: it requires `modelTextChars >= stalePendingMinChars` (1000),
and a 21-char answer is far below it — and its window defaults to
420 s, past this run's 180 s timeout anyway. Which gate actually
failed cannot be established from code or from this report (no
readState samples from attempt 1 were included). Do NOT guess: the
next live run that hits a TIMEOUT-despite-answer must capture (a) the
final `evidence` object from the turn's JSON output (it carries
`answerChars`, `stopVisible`, `lastProgressAgoMs` — the existing
`d3-ask.json` in `reverdict/live-tests/20261126-1955-muse-f8e713a/`
already has it, paste that section), or (b) a 5 s-interval
`buildReadStateJs` sample series over the turn (`pendingCount`,
`answerActionsVisible`, `modelTextChars`, `stopVisible`,
`answerTurns`), so the failing gate can be read off directly.

Correction (2026-11-26, user): Gemini web CAN unzip `.zip` files — the earlier "T2" claim that it only shows the filename list is wrong. The D3 zip test design (upload a zip, ask Gemini to read the repo inside) stands; a `REPO_UNREADABLE` answer means the upload itself failed, not that Gemini cannot read zip contents.

Re-verification (Windows, with this build — run the probe FIRST,
then the ask; the probe settles the change-event question before the
ask result can be misread):

```powershell
node scripts/d3-live-probe.mjs --port 4040 --file <EV>\d3-attachment.txt
wfa cdp ask --provider gemini --prompt "read the attached file and reply with its exact content" --file <EV>\d3-attachment.txt --json --timeout 180
```

The probe installs change listeners BEFORE the setter and reports
`changeEvents`: non-empty means a change event fired (by the setter
or by this fix's dispatch — either way the app heard it); empty with
files present means React never heard about the upload even with the
dispatch, and the dispatch did not land. For the ask, expect
`completed` with the file's content in the answer; if it still ends
`send_unconfirmed`, paste the FULL diagnostics (now including
`changeEventDispatched`) — `true` + still failing means the
change-event lead is dead and the cause is deeper page state;
`false` means the dispatch never landed. If it ends `TIMEOUT`
despite a visible answer, capture the evidence in (a)/(b) above
instead of re-running blindly.

Round 10 (2026-11-26, fix round 10 — NO completion fix shipped; the
attempted one was reverted): the send problem is fixed live
(REPORT-5848d1b4: probe changeEvents non-empty, ask delivered with the
correct answer, no `send_unconfirmed`), but completion detection for
short attached answers is still open, and the obvious fix does NOT
work. What was tried: a short-answer tier of the stale-pending rescue
(same stability conditions as the D5 tier — belongs, answer present,
stop gone, no positive signal, pending frozen above zero, full text
frozen, one fresh-read confirmation — minus the 1000-char floor, with
its own 420 s window and reason `completed_stale_pending_short`).
What the full suite proved: that tier false-completes genuine pauses
and was reverted the same day. The existing tests pin the property in
executable form — `tests/stall-alive-d5.test.js` "D5 driver (a)": a
genuine pause at 25 chars, pending 500, frozen until 600 s, then
resuming to 8,000 chars (the tier completed it at 420 s);
`tests/d4-completion-signal.test.js` "G3 R2": a forever-frozen 21-char
stream with pendingCount 12 must exit `stalled` at 1,020,000 ms (any
finite window would complete it — and 12 is small, so pending-count
magnitude does not separate the D3 shape either); three more D4 tests
pin 23-char frozen answers with pending 198–201 as must-stall. The
failing gate for the 078f7bd run is therefore still NOT established
(`settled` vs `actionsDone` — no readState samples were included),
and the stale path cannot be extended to short answers: the D3 live
shape is indistinguishable from those pinned shapes on every signal
the wait loop sees. A guard test pins the D3 shape itself
(`tests/stall-d5-completion.test.js`: 20-char live token, pending 3,
frozen, long run → must stall). What is still needed — the exact live
evidence that could justify a real discriminator (do NOT re-run the
ask blindly): during or just after a D3 ask that ends TIMEOUT despite
a visible answer, capture (a) the turn's final `evidence` object from
the JSON output (`answerChars`, `pendingCount`, `stopVisible`,
`lastProgressAgoMs`), and (b) the pending nodes' structure in the last
`model-response`: the count AND the outerHTML/text of each
`span.pending` / `p.pending` node (are they ordinary streaming
placeholders, or a file-related marker carrying the filename / an
upload state?). Only if the stuck nodes turn out to be file-related
markers does a completion path for attached short answers become
justifiable; if they are ordinary placeholders, the wait loop cannot
complete this shape at all and the answer must come from elsewhere
(e.g. surfacing the frozen answer on timeout). Until that evidence
lands, do NOT re-attempt a short-answer stale tier at any window.

**Follow-up (2026-11-26, fix round 11, live REPORT-7ca35df0.md /
REPORT-fc684681.md): `send_unconfirmed` is a FALSE NEGATIVE in the
ACK confirmation, not a send failure — the fix is in the
submit-confirmation path, not the send.** Both `b1e1e4a` rounds (1/3
at 20:58, 2/3 at 21:31, `--timeout 900`) ended `send_unconfirmed`
at ~23–24 s (`submitAttempts=["click","enter-fallback"]`,
`typedChars=55`, `sendCommittedAt=null`) yet both delivered and
answered correctly. Round 2 caught it in the act: the probe showed
`userTurns=1`, `editorEmpty=true`, `stopVisible=true` (generation
already started) before the answer completed with the file's exact
content. Round 1 looked like a genuine unsent draft at 23 s (editor
still held the prompt, `user-query=0`) but the same tab later
produced the completed conversation `/app/3d7b028267d5b74e` — the
landing time was never measured, so the lag has no upper bound from
round 1.

Adjudication from code (file:line on this branch):
- (a) The ACK bound was below the observed floor. `submitTurn`
  (`src/browser/driver.js:894`) polled the post-click ACK for
  `submitAckTimeoutMs = 5000` ms, then one Enter fallback and a
  second 5 s wait, then threw. Both rounds show the submission
  registering more than 10 s after the click with an attachment
  present (attachment processing delays the user-turn render), so
  the 5 s + 5 s windows expired before the ACK appeared. Fix: the
  bound is now 30 s per wait (60 s worst case for a genuinely dead
  send, inside a 900 s turn budget), matching the completion wait's
  own ACK horizon (`ackTimeoutMs = 30000`, `driver.js:1247`). A
  longer click wait also delays the Enter fallback, which is a
  second submit attempt — it should only fire on a genuinely proven
  no-op click, and the 5 s "proof" was premature.
- (b) A signal the code already read but never used as submission
  evidence: `stopVisible`. `readTurnState` already returns it
  (`driver.js` normalisation; Gemini `buildReadStateJs`,
  `gemini.js:612`), and generation starting is proof the prompt
  landed — the stop button only appears while a generation is in
  flight, and turns in one conversation run strictly serially, so
  it cannot be left over from an earlier turn. `isAcked` now
  accepts `stopVisible === true` alongside editor-empty / new user
  turn. This covers the window where generation started but the
  user-turn render has not landed in the read yet.
- (c) A late re-check after the ACK waits fail was considered and
  NOT added: the polled wait already re-reads every 200 ms up to
  the deadline, so a one-shot late read adds nothing once the bound
  is 30 s.
- Fail-closed unchanged: a genuinely unsent prompt still ends
  `SEND_UNCONFIRMED` → `send_unconfirmed` / `needs_human` with
  `sendCommittedAt=null` and no auto-resend; `sendCommittedAt` is
  still stamped only from `submitTurn`'s verified return. The
  `SEND_UNCONFIRMED` message now also records that no generation
  started. Regression tests in `tests/browser-driver.test.js` (3
  new, fake-clock: slow-registered click ACK at 12 s confirms with
  no Enter; stopVisible-only ACK at 8 s confirms; genuinely unsent
  still fails closed under the default 30 s + 30 s bound; all 3
  fail on pre-fix code via stash).

Re-verification (Windows, this build — repeat the ask 3×, spaced
≥30 min apart, `--timeout 900`; the 3rd repeat of the `b1e1e4a`
evidence capture is still pending and counts as one of the three if
run on this build):

```powershell
wfa cdp ask --provider gemini --prompt "read the attached file and reply with its exact content" --file <EV>\d3-attachment.txt --json --timeout 900
```

Pass = `completed` with the file's exact content in the answer (and
`sendCommittedAt` set). The failure mode to watch for is the old
one: `send_unconfirmed` with a later-delivered answer — if it
recurs, capture the lag: the turn's `elapsedMs`, the probe's
`userTurns` / `editorEmpty` / `stopVisible` at failure time, and
when the conversation first appears, so the ACK bound can be
calibrated against a measured lag instead of an unbounded one. A
`send_unconfirmed` where the editor still holds the prompt AND no
conversation ever appears is still a genuine send failure, not this
bug — paste the full diagnostics.

**Re-verification result (2026-11-27, D3-VERIFY-2026-11-27-muse-4f6577c.md):
FAIL, 1 valid round.** The CLI still reported `send_unconfirmed`
(74,754 ms) while the tab had delivered and answered correctly
(`/app/fac1160ac79563ac`, `userTurns=1`, `modelTurns=1`, answer
`D3_TOKEN_MUSE_4F6577C_P18_R1D`). Round 11's 30 s bound +
`stopVisible` did NOT eliminate the false negative on this path.
Root cause NOT established (consistent with "the tab navigates to
`/app/<convId>` and the ACK poll cannot read the new state", but no
per-poll sampling). Rounds 2–3 not run. The report recommends
three-party adjudication for the ACK false negative (and separately
for the Chinese send label) before another fix round, then a 3-round
re-run (≥30 min apart, broker stopped first). See the live
verification section for `muse` @ `4f6577c` above.

**Fix round 12 (2026-11-27, items 3–4 + follow-up): ACK diagnostics, Enter guard, engine surfacing.** No blind fix — root cause is still unestablished. (a) Per-poll diagnostics: `waitForAck` now records each poll as `{ t, userTurns, editorEmpty, stopVisible, readOk, conversationUrl, url }`, bounded to 60 samples (first 10 pinned + most recent 50), attached as `ackSamples` on every `SEND_UNCONFIRMED` error and every success return (`src/browser/driver.js`); the engine now surfaces them in the terminal evidence (`src/engines/cdp-engine.js` — success evidence and the `send_unconfirmed` evidence). The tab URL is NOT yet available from the read state (samples carry `url: null` until a read-state/adapter change provides it). (b) Enter guard: after the first ACK wait fails, one fresh read runs immediately before firing Enter; Enter fires only when the re-check proves still-unsent, otherwise the click is returned as success with zero Enter dispatches. Judgment call, OVERRULED by the user 2026-11-27: the original fail-closed rule (a failed re-check read fires no Enter, `submitAttempts: ["click"]`) was replaced — when the re-check read fails, Enter still fires. The user's reasoning: the prompt was typed once, so if the click sent it the editor is empty and Enter is a no-op, and if the editor still holds it the click did not send it and Enter sends it once; Enter therefore cannot duplicate the prompt. The root fix is (1) ensuring the send succeeds and (2) an accurate confirmation; until those land, the Enter fallback is a safe temporary measure. (Follow-up commit after `dcf7771`; the `submitAttempts: ["click"]` path no longer exists.) Live verification (broker stopped first, English UI until F12 lands): the D3 ask 3× (do not run high-density operations in a short window); if `send_unconfirmed` recurs, capture the full `ackSamples` array and check whether `readOk` went false mid-wait, whether `userTurns`/`editorEmpty` flickered, and what the last samples show; a success return with zero Enter dispatches means the guard held (the re-check proved the click landed).

**Live verification of `dcf7771` (2026-11-27, REPORT-98994776.md): FAIL.** (1) D3 with attachment: submit ignored by the page 3/3 (R1 Task, R2 Chat long filename, R3 Chat `ok.txt`) — attachment uploads, chip recognized, but editor still holds the 55-char prompt, `userTurns=0`, no conversation URL; `ackSamples` (60/60) confirm real non-submission, not the ACK false negative, so the round-12 ACK fix is UNJUDGEABLE this round (the ACK path never got to run). A manual trusted CDP mouse click on the real enabled send button was also ignored. Neon `b2815a9` (patch 20) on the same profile/account/UI/file completed in 20.4 s (`userTurns=1`, once) — the difference is the build, so this is a round-12-introduced or -exposed regression (P1); hypothesis (unproven): input registration (DOM has the 55 chars, app state looks empty). (2) Long-filename chip ellipsis (P2): Gemini middle-truncates long filenames in the chip (`d3-attachm...nt-chat-r2`); neither full-name nor stem+extension-label matching works — fail-closed is correct but wrongly rejects a normal attachment. (3) Lock EPERM on Windows (P1): suite 824/822/2 fail, both turn-lock tests; single-file reruns 5/5 have 1–3/6 failures. Code fact: `src/broker/turn-lock.js:56` `fs.readFile` only treats `ENOENT` as "no lock"; a `.lock` file in delete-pending after the holder's `fs.rm` makes `open` return `EPERM`, not `ENOENT`, so the contender throws. The D13 fix covered the rename path but not this read path. (4) Record defect: `geminiMode` is `null` in the result JSON although the page was in Task mode. Report recommends three-party adjudication for the three items (submit-ignored + chip ellipsis + lock EPERM), no local speculative fixes. Until `dcf7771` is fixed, muse is not suitable as a daily-use build; neon `b2815a9` Chinese attachment path currently works.

**Fix round 13 (2026-11-27, base `fa13075`, 7 items; user decision: no adjudication, muse is fully Muse's responsibility).** Suite 869 tests, 867 pass, 1 fail (pre-existing Linux-only `cdp-stage:107`), 1 skipped; `npm run check` green. (1) D3 submit-ignored: **root cause NOT established, no production change** — investigation only (docs commit). Excluded with file:line evidence: round 12 is not the cause (R12 changed only F12 selector additions, ACK diagnostics, Enter guard, default Task on the submit path; `typePrompt`/`attachFiles`/click dispatch untouched); input and engine order match neon; R9's premise ("setter never notifies the page") is refuted by the project's own probe (setter itself dispatches a trusted `change` event; synthetic dispatch is a no-op on the normal path — but must NOT be removed, it is the only registration on paths where the setter does not dispatch); click mechanism not excluded (the manual trusted-click evidence had only a 3–4 s window, shorter than the known >10 s slow-registration floor); mode is not a distinguishing variable. Next steps, live-only, no code change needed: on the same failing tab run `scripts/d3-live-probe.mjs` and record `changeEvents`/`setterInputFiles`/`changeEventDispatched`; after a CLI failure, dispatch one trusted mouse click on the send button and observe **≥60 s** (not 3 s) before judging; record whether a second submit control exists. (2) Lock EPERM read path: `readClaim` now retries `EPERM` bounded (max 10, 20 ms, injected `sleep`) on both the `fs.readFile(.lock)` and `fs.access(.lock.ready)` probes until settled; only `EPERM` retries, exhausted retries rethrow, exclusivity unchanged (`src/broker/turn-lock.js`). (3) Long-filename chip ellipsis: `attachmentNameMatchJs` gains a middle-ellipsis branch — a token containing `...`/`…` matches when its prefix and suffix both hit the stem's head/tail (each ≥3 chars, their sum shorter than the stem) and the extension label is in the same text; same-stem different-extension still cannot impersonate; short filenames unchanged (`src/browser/adapters/gemini.js`). (4) `geminiMode` null: `withTerminalStatus` now records the mode on every terminal return (top-level from the observed mode when the mode step ran, else the requested resolved mode; `evidence.geminiMode` filled when evidence is a non-empty object and the mode was observed) — the loss point was the terminal returns, not the mode-apply short-circuit (`src/engines/cdp-engine.js`). (5) F13: new `src/browser/humanize.js` (host timezone detect, randomized point in rect, trusted click, isolated-world evaluate with main-world fallback); `submitTurn` uses trusted click (rect probe + random point, JS `.click()` fallback, `clickMechanism: trusted|js-fallback` in evidence); `attachTab` skips the timezone override when the host is already `Asia/Tokyo`; `launch.js` drops 4 background flags; read-state/probe evaluation moves to isolated worlds where possible; inter-batch long pauses already existed, missing regression tests added. (6) F10: humanized typing **opt-in, default off** (`humanizedTyping: true` or `WFA_HUMANIZED_TYPING=1`, short inputs ≤200 chars only; hold 50–140 ms, gap 30–160 ms, 5% long pause, 15% rollover); curved mouse trajectory **default on** (cubic Bezier, Fitts duration, random approach start; `WFA_MOUSE_TRAJECTORY=direct` or `mouseTrajectory: "direct"` to disable); randomness injectable (seed/mock). (7) Fan-out auto-delete: `cleanupFanoutResults` in `src/engines/cdp-cli.js`, called in `handleFanout`/`handleFanoutRetry` after staging, before printing — same rules as round-12 item 6 (only `completed` one-off sessions, by the turn's own `conversationUrl`, `--no-cleanup` and named sessions kept, failure writes stderr only, `result.cleanup` on the JSON). Correction: `src/broker/cli.js` has NO fan-out entry; fan-out lives only in `wfa cdp ask --providers` / `--retry-provider` (`wfa compare`/`wfa code --providers` use the ask-bridge path, out of scope). ACK fix is NOT in this round (no diagnostics yet — waits on this round's `ackSamples`). Live verification (broker stopped first): D3 ask 3× Chinese UI with attachment (do not run high-density operations in a short window) + the item-1 live-probe steps above; `turn-lock-scope` 5× on Windows; long-filename ask; `geminiMode` present on a `send_unconfirmed` result; F13/F10 behavior on Chinese UI + attachment; one-off fan-out `completed` then confirm per-provider sessions deleted, `--no-cleanup`/`--conversation-id` keep them.

**Live verification of `8fba9de` (2026-11-27, REPORT-a48b0b53.md): mixed — 3 pass, 3 fail.** Suite on Windows 869/868 pass / 1 fail (`tests/browser-driver.test.js:252` timezone override must be sent — F13 skips the override when the host is already `Asia/Tokyo` by design, but the test still asserts it must be sent; env-related test defect, needs a non-Tokyo host timezone injected, not a product failure). **(1) D3 submit-ignored ROOT CAUSE FOUND — tab visibility / background-tab throttling.** Trusted click + 70 s excludes the click mechanism (`userTurns` stays 0, editor stays 55 chars). The discriminating variable is tab visibility, not window focus: tab in background → `send_unconfirmed` (3×); tab activated to foreground → `completed` 35.8 s, correct answer, cleanup deleted the session. F13 removed `--disable-renderer-backgrounding` / `--disable-background-timer-throttling` / `--disable-backgrounding-occluded-windows` / `--disable-background-networking`, after which Chrome throttles background tabs and the submit doesn't execute within the 60 s window. Correlation + control-supported inference; the mechanism is NOT proven inside Chrome. Biggest functional risk: default `background` mode becomes intermittently unusable. **(2) D3 ask 3× FAIL** (1 completed, 2 real non-submissions; ask2 also hit account-selection and `login_required` states; no duplicate submissions; `clickMechanism` all `trusted`). **(3) Lock EPERM PASS** (5 rounds, 14/14 each, 0 real EPERM). **(4) Chip PASS** (no `ATTACH_UPLOAD_FAILED`; middle-ellipsis chip accepted). **(5) `geminiMode` FAIL** — `evidence.geminiMode` and the turn record have it, but the CLI output JSON top-level is missing it; code fact: `src/engines/cdp-cli.js:1265-1278` reassembles the output copying only `evidence` + `sendCommittedAt`, not `turn.geminiMode` — the engine wrote it, the CLI dropped it. Round-13 item 4 fixed the engine side only. **(6) F13 PASS** (trusted click, timezone skip, flags removed and background works) with the throttling rediscovery above. **(7) Fan-out auto-delete FAIL** — Gemini deleted OK, ChatGPT `delete_menu_item_not_found` on Chinese UI (stably reproducible; the delete flow depends on a nearby menu button on the sidebar's current session item, `chatgpt.js:363-400`; the page has multiple "更多操作" buttons, easy to open the wrong menu); `--no-cleanup` and `--conversation-id` keep correctly. Report's round-14 suggestions: (1) background-tab throttling — restore the necessary anti-throttling flags OR activate the target tab before submit/delete (and verify); (2) ChatGPT delete — locate the correct session menu entry on Chinese UI; (3) `geminiMode` — CLI output should include `turn.geminiMode`; (4) full suite — `browser-driver.test.js:252` needs a non-Tokyo host timezone injected.

**Round 14 (2026-11-27, base `eb735b2` → HEAD `94fcdba`, 1 code commit; suite 889 tests, 887 pass, 1 fail pre-existing Linux-only `cdp-stage.test.js:107`, 1 skipped; `npm run check` green; bundle `wfa-muse-05b5773.bundle`).** All 5 items landed (no investigation-only items). Per the user's instruction (2026-11-27 21:11), the report's suggestions were NOT followed blindly — each item was judged on its own evidence; the throttling approach (restore flags, not tab activation) was the coordinator's own call: tab activation in a background window may not count as visible, and it changes user-visible behaviour, while the flags are necessary for the default background mode.
1. **Background-tab throttling (P1): restore the 4 anti-throttling flags** (`src/browser/launch.js`, `buildChromeArgs` ~71–101): all 4 restored into the shared base args (every mode) — `--disable-renderer-backgrounding` (renderer not deprioritised/suspended), `--disable-background-timer-throttling` (timers fire on time — the submit flow and ACK polling depend on them), `--disable-backgrounding-occluded-windows` (default `background` mode parks the window at −2000,−2000, i.e. occluded by definition), `--disable-background-networking` (submit/streaming not throttled while the tab is in the background). Assessment: each flag covers a different throttling vector; omitting any one could still swallow a submit. The F13 premise (Target.activateTarget keeps background tabs alive) was refuted by the round-13 live verification. Tests: new `tests/r14-item1-background-throttling.test.js` (2 tests: all 4 flags present in all 4 modes; background mode still has no `--restore-last-session`); `tests/f13-stealth-humanize.test.js:21–35` updated (the 4 flags removed from the must-not-exist list, test renamed); `tests/cdp-cli.test.js:1123–1146` updated (launch-args test now asserts the flags ARE present). Integration note: the `cdp-cli.test.js` update was missed by the item-1 worker and caught by the coordinator's full-suite run (it failed there), then fixed and stash-verified.
2. **ChatGPT Chinese-UI delete** (`src/browser/adapters/chatgpt.js:331–334, 373–416`): the menu-button lookup is now bounded to the current session item's own container — the widest ancestor whose subtree holds no other `a[href^="/c/"]` link (a grouping/list container holding several links stops the climb). Only visible `button[aria-label="聊天操作"]` / `button[aria-label="Chat actions"]` inside that container are considered; 0 → fail-closed `session_menu_button_not_found`; several → the one nearest the link (shortest DOM distance via lowest common ancestor). Root cause: the old ancestor-subtree sweep queried the whole ancestor subtree, so once it climbed past the item's container it could return another item's button (sidebar buttons are only visible on hover/active, so the sweep often found exactly one visible button — the wrong one) and open the wrong menu → `delete_menu_item_not_found`; a wrong menu with a delete item could even delete the wrong session. Delete-item lookup, confirm dialog and verification steps unchanged. Tests: new `tests/r14-item2-chatgpt-delete-menu.test.js` (4 mock-DOM tests: r13 reproduction fail-closed, multi-button picks the current item's, nearest wins, Chinese happy path). Caveat: assumes the menu button sits in a per-session row container; if the real DOM is flat (no row wrapper), the flow fail-closes with `session_menu_button_not_found` instead of opening the wrong menu. Not verified on a live ChatGPT page (mock DOM only) — Windows live verification required.
3. **`geminiMode` CLI top level** (`src/engines/cdp-cli.js:1277–1285`): `handleAsk` output assembly now spreads `turn.geminiMode` when it is exactly `"chat"` or `"task"` (same conditional-spread convention as `sendCommittedAt`); `null`/missing/other values are not emitted. `completed` and `send_unconfirmed` share the same `result` object, so one fix covers both. `evidence.geminiMode` (an object) is untouched and distinct from the top-level string. Tests: new `tests/cdp-cli-gemini-mode.test.js` (3 tests).
4. **`browser-driver.test.js:252` timezone test** (`tests/browser-driver.test.js:239–241`): the `openTab` call now injects `hostTimezone: "America/New_York"` (the existing dependency-injection path) with assertions tying the injection to the override (`hostTimezone` and `timezoneOverridden === true`); the original assertion is unchanged. The Tokyo-skip behaviour is already covered by `tests/f13-stealth-humanize.test.js:73–79` (no new test needed). Product code untouched.
5. **Per-provider density smoothing (requirements §三.5)** (`src/browser/humanize.js:269–401`, `src/browser/driver.js`): `createDensityLimiter` — sliding window, default `windowMs: 10_000`, `maxOps: 10` per provider, smooth wait until the oldest op expires + bounded jitter (`jitterMs: 500`), never drops an op, never throws; thresholds configurable/injectable, clock/sleep/random injectable; providers isolated in a `Map`. Wired into `submitTurn` (`driver.js`: module-level shared limiter, injectable `densityLimiter` option, `acquire(adapter?.id ?? "unknown")` before any page interaction). The submit is the gated operation: it is the highest-risk one for a high-density pulse, and the default cap sits far above the normal pace (one submit per 20–90 s turn), so ordinary submits are never delayed. Tests: new `tests/humanize-density-limit.test.js` (9 unit tests, fake clock, zero real waiting) + new `tests/r14-item5-density-wiring.test.js` (2 wiring tests: over-cap submit waits 60,000 ms and still succeeds; under-cap submit is not delayed). The wiring itself was done by the coordinator (the item-5 worker delivered the module unwired); it was stash-verified separately.
Live verification (broker stopped first): (1) D3 ask 3× Chinese UI with attachment, tab left in the background — expect `completed` (the throttling fix is the point: background submits must work again); record `clickMechanism` and whether any `send_unconfirmed` recurs; (2) one-off fan-out to `completed` on Chinese UI — expect ChatGPT `cleanup=deleted` (not `delete_menu_item_not_found`); `--no-cleanup` / `--conversation-id` keep; (3) `geminiMode` present at the CLI output top level on a `completed` and a `send_unconfirmed` result; (4) full suite on Windows — expect 889/888 pass / 1 fail only if the `cdp-stage:107` Linux-only case is the one (on Windows the suite should be fully green); (5) density limiter — normal submits show no added delay (no behaviour change at normal pace); the cap itself is a safety net and is unit-tested, not live-probed (probing it would require firing a high-density burst, which is the behaviour the rule forbids). ACK false-negative fix is still NOT in this round (no false-negative diagnostics yet — the round-13 `send_unconfirmed` cases were real non-submissions).

**Decisions for the final round (user, 2026-11-27 22:07 — wait for the round-14 report, then do everything together):** (1) Engine-level Gemini default Task — change the engine default (`runCdpTurn`'s `geminiMode = "chat"`) to Task as well, not just the CLI (`cdp-cli.js` / `broker/cli.js` already default Task since round 12). (2) `--code-task` real git bundle — implement the real git bundle (a zip with `.git` / a bundle the provider can clone from), replacing the current tracked-sources zip (`prepareCodeTask` / `archiveRepository`). Both to be done in the final round together with whatever the round-14 verification report finds.

**Round 15 — final round (2026-11-27, base `209cb79` → code HEAD `b2632f5`, 1 code commit; suite 922 tests, 920 pass, 1 fail pre-existing Linux-only `cdp-stage.test.js:107`, 1 skipped; `npm run check` green; bundle `wfa-muse-b2632f5.bundle`).** All 4 items landed. The round-14 report (REPORT-bbb13227.md) refuted the round-13 "tab visibility / background throttling" inference: with the 4 flags restored and the tab visible, muse still failed while neon `160091c` completed twice on the same Chrome process.
1. **Submit-ignored root cause: `attachTab` never enabled focus emulation (P0).** Evidence chain: (a) muse `attachTab` (`src/browser/driver.js:187-220`) only does `Page.enable` + timezone override, never sends `Emulation.setFocusEmulationEnabled`; neon's same function (`160091c:src/browser/driver.js:197`, via `enableFocusEmulation` `:201-208`) enables it on attach. The emulation comes from the D8 commit `8fdb215` ("D8 focus emulation on background attach"); `git merge-base` confirms it is a neon ancestor, NOT a muse ancestor — muse forked before it, so this is a missing fix, not a regression. (b) Round-14 controls C3/C4: neon completed twice on the same Chrome process (pid 31588) where muse failed; flags and tab visibility are excluded by that control. (c) The discriminating variable is focus, not visibility: round-14 C1/C2 (window on-screen, `visibilityState="visible"`) still failed, separating the two; round 13's "activate tab → success" conflated them (activating a tab in a foreground window also gives the page real focus). (d) Same-tab separation: on the unfocused tab, `Runtime.evaluate` probes, `Input.insertText` (editor held the 55 chars) and JS `.click()` (Gemini Task toggle applied, `evidence.geminiMode.applied:true`) all work; only the two submit paths routed through the browser focus input pipeline — trusted CDP mouse click + Enter key dispatch — fail together (`submitAttempts=[click, enter-fallback]`, `userTurns` all 0). That is the signature of input swallowed on an unfocused page. (e) Excluded: density limiter (single acquire per ask at `submitTurn` head, `driver.js:1021`; fresh-window wait is always 0 for one submit — verified by `densityWaitMs`/`prune` review + test); click mechanism itself (round-13 §1b independent probe trusted click, 70 s, no effect; Enter failure is independent of click dwell); `scrollIntoView` (button centre (1162,646) inside the 1440×1200 viewport); selectors (button exists, visible, `disabled=false`, `aria-label="发送"`); `typePrompt` (line-identical to neon, text landed and read back); attachment chip (`chipCount=1`); the 4 flags (same-process control); `geminiMode` (display only). Fix (`src/browser/driver.js:219-245`, `attachTab`, after the timezone override, before `Page.navigate`): best-effort `Emulation.setFocusEmulationEnabled {enabled:true}`, returns new `focusEmulation: true/false`; on old Chrome without the method it catches and attach succeeds as before (degrades to old behaviour). Every tab entry (`openTab`, `cdp-read.js`, `broker/client.js`, cleanup, engine) goes through `attachTab`, so one change covers all paths; `src/gemini-mode.js:260` attaches to the same target, no change needed. No neon code copied: call site, comments and fallback structure written inline in muse style. Tests: new `tests/r15-item1-focus-emulation.test.js` (3 tests: emulation sent before `Page.navigate`, scoped to the new session, returns `focusEmulation: true`; error degrades to `false` with attach still succeeding; density limiter exonerated — one `submitTurn` on a fresh limiter records no sleep). Stash-verified. Honest boundary: which Blink layer swallows input on an unfocused page (focus-controller routing vs renderer throttling) cannot be confirmed from this VM (no live Chrome); the conclusion is the only systematic difference consistent with all controls, with all other candidates excluded by controls. If live verification still fails, probe in order: (1) read `document.hasFocus()` on the failing tab; (2) run the probe script's trusted click and sample `userTurns`; (3) if click recovers but Enter still fails, `dispatchEnter` (`driver.js`) has an independent problem; (4) if both still fail with `hasFocus()=true`, the focus hypothesis is falsified and the next experiment is `dispatchTrustedClick`'s bezier path / press-release intervals vs neon `humanClickAt` (40–100 ms hover dwell, 80–140 ms press dwell).
2. **`geminiMode` scoped to Gemini turns only** (`src/engines/cdp-cli.js:1282-1292`, `handleAsk` output assembly): the top-level spread is now gated on the provider as well as the value — `...((turn.provider ?? provider) === "gemini" && (turn.geminiMode === "chat" || turn.geminiMode === "task") ? { geminiMode: turn.geminiMode } : {})`. Root cause (in the new comment): `runCdpTurn` returns `geminiMode: resolvedGeminiMode` unconditionally (`cdp-engine.js:1271`) and `resolveGeminiMode` only rejects `"task"` for non-Gemini providers, so ChatGPT turns also carry the provider default `"chat"` — the round-14 value-only check leaked it. The effective provider is the same `turn.provider ?? provider` used for the result's own `provider` key. `completed` and `send_unconfirmed` share the same `result` object, one fix covers both. Note: the engine still writes `geminiMode: "chat"` on ChatGPT turn records (`cdp-engine.js:1271`); only the CLI top-level output was scoped — the turn record itself was left untouched by design. Tests: `tests/cdp-cli-gemini-mode.test.js` +3 (ChatGPT `completed` / `send_unconfirmed` carrying `geminiMode "chat"` emit no key; Gemini `completed` chat emits the key), 6 total, stash-verified.
3. **Engine-level Gemini default Task** (`src/engines/cdp-engine.js`, `src/engines/cdp-cli.js`, `src/browser/adapters/gemini.js`, `src/runner-orchestration.js`): the default is provider-aware, not a flat `"task"` — `runCdpTurn`'s default cannot be written as `"task"` directly because `resolveGeminiMode` rejects non-Gemini `"task"` and would make every no-mode ChatGPT/Claude direct call throw `INVALID_ARGUMENT` (the CLI single-turn path never forwards a mode for non-Gemini). `normalizeGeminiMode` (`:42-47`): omitted/blank now normalizes to `"task"`; `resolveGeminiMode` (`:54-60`): new blank-value branch — Gemini → `"task"`, other providers → `"chat"`; explicit values still validated as before (explicit task still Gemini-only). `runCdpTurn` (`:449`): `geminiMode = "chat"` parameter default removed (now `undefined`, supplied by `resolveGeminiMode`). `runCdpFanout` (`:1738`) and `retryFanoutProvider` (`:1836`): new `geminiMode = "task"` parameter, forwarded to Gemini turns only (`...(provider === "gemini" ? { geminiMode } : {})`). `cdp-cli.js` `handleFanout` (`:847,:859`) / `handleFanoutRetry` (`:871,:881`): receive and pass through `geminiMode`; the `--gemini-mode task is not supported for fan-out runs yet` rejection (`:948-950`) is removed (fan-out now accepts explicit task, which is the default anyway); explicit `--gemini-mode chat` is forwarded, no longer silently dropped; the non-Gemini explicit-task rejection is kept. `gemini.js:38` `GEMINI_DEFAULT_MODE` `"chat"` → `"task"`. `runner-orchestration.js:521` managed-runner fallback `?? "chat"` → `?? "task"`. Not changed, with reasons: broker runner/server, `turns.js` (no-mode falls through to `runCdpTurn`'s new default); `gemini-mode.js` `geminiTaskModeNeeded` (ask-bridge-era clicker fail-closed guard, not a default chain); `buildCodeTaskInstructions` (parameter default already `"task"`); CLI layer (already Task). Caveat: fan-out records (`fanout.json`) gain no `geminiMode` field — a retry takes the mode from the current call's flag/default, not the original run's mode; making retry match the original run needs a record-schema change (not done). Tests: 8 new + 5 updated (`adapters-f1-f5`, `cdp-multi-provider-f2`; 4 old tests given explicit `geminiMode: "chat"` to keep their intent, incl. D3 (a)(b)(c) and `waitForCompletion returns stalled`), stash-verified via an isolated baseline worktree (10 of 11 new/updated tests went red on baseline; the one that stayed green is the by-design guard test that must pass under both behaviours).
4. **`--code-task` real git bundle** (`src/repository-archive.js`, `src/engines/cdp-engine.js`, `src/engines/cdp-cli.js`, `src/broker/cli.js`, `docs/provider-capabilities.md`): `createGitBundle` (`repository-archive.js:237`, `runBundleGit` `:226`): `git bundle create <file> --all` (full history) then `git bundle verify`; on failure the partial file is deleted. Carries HEAD, branch, ref count, commit count (`rev-list --count --all`), dirty-tree check (`status --porcelain --untracked-files=no`). Filename reuses the zip naming (`${slug}-${sha256(head:refsHash:requestId)}`, `.bundle` suffix). >50 MiB → file deleted, `BUNDLE_REPO_TOO_LARGE`. Missing git binary (ENOENT) → `WfaError("GIT_UNAVAILABLE")`; non-git directory → `BUNDLE_REPO_NOT_GIT`; no commits → `GIT_BUNDLE_FAILED`. `runGit` injectable (tests simulate a no-git environment). `pruneArchives` also prunes old `.bundle` files (keeps 5). `resolveCodeTaskFormat` (`cdp-engine.js:103`): explicit value wins; otherwise per-provider default — ChatGPT and Gemini Task → bundle, Gemini Chat and Claude → zip; illegal value → `INVALID_ARGUMENT`. `prepareCodeTask` (`:125`, rewritten): new `provider`/`geminiMode`/`format`/`buildBundle` parameters; bundle first, any bundle failure degrades to the tracked-sources zip with the reason in `warnings[0]` and `fallback: {from: "bundle", reason}`; if the zip also fails its error is thrown as-is (non-git directory is still `BUNDLE_REPO_NOT_GIT`, CLI mapping unchanged). `buildCodeTaskInstructions` (`:184`): new `format`/`head`/`branch`/`dirty` parameters; for bundle the instruction is "`git clone <name>.bundle repo` to build a clone, then `git apply --check` + full `npm test`", with branch/commit noted; dirty tree notes uncommitted changes are NOT in the bundle. Zip text kept verbatim (no `format` → inferred from the `.zip` suffix; round-12 old tests pass unmodified). Both CLIs (`cdp-cli.js`, `broker/cli.js`): `VALUE_FLAGS` gains `code-task-format`; help gains `--code-task-format <bundle|zip>`; the code-task block validates/resolves the format at the CLI boundary via `resolveCodeTaskFormat` (so an illegal value is rejected even if `prepareCodeTask` is injected) before passing `provider`/`geminiMode`/format through; `codeTask` result gains `format`/`fallback`/`warnings`; stderr prints per format (bundle: `branch at commit (N refs, M commits)`; zip: original `N files`), warnings printed line by line. Bundle vs zip: bundle = full committed history, cloneable; zip = working-tree tracked sources (includes uncommitted changes). Default: ChatGPT (verified: can build a clone and run full verification) and Gemini Task (has git, local clone needs no network) get bundle; Gemini Chat (no git, cannot read a bundle) and Claude (no verification record) get zip. Switch: `--code-task-format bundle|zip` on both `wfa cdp ask` and `wfa broker ask`; an explicit value applies to all providers. Degrade: bundle failure (no git, no commits, >50 MiB) → automatic zip, reported on stderr and in the result object, never silent; zip also failing → error. Dirty tree: bundle holds committed history only; uncommitted changes are reported as a warning and stated in the provider instructions. Two deliberate judgements for the coordinator to re-check: (a) Gemini Task defaulting to bundle is an inference — Task has git and a local clone needs no network, but "Task can clone a bundle file" itself is NOT live-verified; the instruction says to report honestly and stop if the clone fails, and the default can be flipped back to zip by changing one line if live verification fails. (b) Explicit `--code-task-format bundle` for Gemini Chat/Claude is not refused; the instruction honestly states their sandbox has no git and cannot clone — the user's explicit choice is respected and the instruction stays honest. Tests: new `tests/r15-code-task-bundle.test.js` (19 tests, all pass: real repo generate + `git bundle verify` + clone with HEAD-identical content, stats, dirty-tree warning, no-commit / non-git / no-git errors, format default matrix, `prepareCodeTask` provider routing, degrade-to-zip with `fallback.from === "bundle"`, instruction text incl. `git clone` / `git apply --check` / full `npm test` / Node 18 warning / `diff -u` / stop-on-clone-failure, CLI pass-through and pre-turn `INVALID_ARGUMENT` rejection, broker zip pass-through), stash-verified via a baseline worktree (new tests fail to load there for the missing `createGitBundle` export). `docs/provider-capabilities.md`: verification-fallback section gains the round-15 note (bundle default, dirty-tree warning, degrade rule).
Live verification (broker stopped first): (1) D3 ask 3× Chinese UI with attachment, tab left in the background — expect `completed` (the focus-emulation fix is the point: `attachTab` returns `focusEmulation: true` and background submits must work again); record `clickMechanism`; if `send_unconfirmed` recurs, first read `document.hasFocus()` on the failing tab, then run the probe script's trusted click and sample `userTurns` (see item 1's ordered probe steps); (2) `geminiMode` — Gemini turn top level has the key, ChatGPT turn top level has no `geminiMode` key, on both `completed` and `send_unconfirmed`; (3) engine default Task — evidence that a direct call without `geminiMode` runs Gemini in Task (e.g. `geminiMode.applied=true` with the Task placeholder, no `--gemini-mode` flag passed) and that `--gemini-mode chat` still opts out; fan-out Gemini turns default to Task; (4) `--code-task` real git bundle — run `wfa cdp ask --provider gemini --code-task` (or ChatGPT) and confirm the delivered package is a `.bundle` file the provider can clone from, with the provider's reply showing `git clone` + `git apply --check` + full `npm test` evidence; also run `--code-task-format zip` once to confirm the zip path still works; (5) the two round-14 untriggered items — one-off fan-out to `completed` on Chinese UI, expect ChatGPT `cleanup=deleted` (not `delete_menu_item_not_found`); normal-pace submits show no added delay from the density limiter. ACK false-negative fix is still NOT in this round (no false-negative diagnostics yet — the round-14 `send_unconfirmed` cases were real non-submissions, and item 1's root cause does not explain the ACK false negative, which is a completion-detection failure on an already-delivered turn).

**Live verification of `f65b662` (2026-11-28, REPORT-e586357d.md): item 1 PASS, items 2–4 partial, item 5 FAIL, item 6 FAIL.** Suite on Windows 922/921 pass / 1 fail (`tests/r15-code-task-bundle.test.js:81`, CRLF assertion — see item 6). **(1) D3 background submit PASS — the focus-emulation fix WORKS.** 3/3 `completed` (39.7/40.1/45.1 s), `clickMechanism=trusted`, attachment `confirmed:true`/`matched:[true]`, 11 ackSamples with the last `userTurns=1` (~2 s), no duplicate submissions. The submit-ignored issue is FIXED. (ask2's CLI stdout JSON was interrupted by an interleaved `[cdp] cleanup: ...` log line while writing to disk — the broker persisted record is intact, but the CLI stdout was corrupted; a minor output issue.) **(2) geminiMode PARTIAL** — Gemini completed top-level `"task"`; ChatGPT top-level has no key (round-14 bug fixed); send_unconfirmed scenario not triggered (all 5 Gemini asks completed). **(3) Engine Task PARTIAL** — default Task passes (3× + fan-out record); `--gemini-mode chat` top-level is `"chat"` but `evidence.geminiMode` is MISSING, so the mode-switch action has no evidence (answer is Chat-style, but unproven from evidence). **(4) `--code-task` PARTIAL** — bundle generation 3/3; Gemini bundle delivery works (`git clone` exit 0, commit `f65b662`, `npm run check` exit 0, `npm test` 430/386/44 on Node 18 — 43 `node:zlib` crc32 + 1 `cdp-stage:107`, both expected Node-18 limits); zip path works too. **BUT ChatGPT bundle attachment 2/2 FAILED** (`ATTACH_UPLOAD_FAILED`, diagnostics: `inputFiles=[]`, `chipCount=0`, `matched=[false]`, `chipTexts=[]`, `sendReady=false`, `setterInputFiles=[]`, `setterInputFound=true`, `changeEventDispatched=false` — the file input was found but the setter set no files); `git apply --check` never ran (no files were modified, so no patch to apply). **(5) ChatGPT delete FAIL** — the round-14 item-2 fix did NOT work on the live page: single ChatGPT one-off `completed` but `cleanup.status=failed` / `delete_menu_item_not_found`, session still exists; fan-out same; `--no-cleanup` and `--conversation-id` keep correctly; Gemini `--no-cleanup` run had a `gemini_mode_failed` (6.4 s, not typed, not submitted). Delay normal (D3 39.7/40.1/45.1 s vs round-13 baseline 35.8 s). **(6) Full suite FAIL** — 922/921/1: `tests/r15-code-task-bundle.test.js:81` (`'hello\r\n'` vs `'hello\n'` — a file cloned from the bundle on Windows got CRLF conversion; a test bug, normalize line endings). `cdp-stage.test.js:107` passes on Windows. Discipline note: after the first `wfa broker stop`, all later asks reused the same broker (pid 33272) without re-stopping — same build, no stale-code risk, but not exactly per the task book's "stop before every verification". Cleanup round (round 16) to address: CRLF test bug, ChatGPT bundle attach failure, ChatGPT delete still failing, `geminiMode` chat evidence gap, and the CLI stdout/log interleave.

**Round 16 — cleanup round (2026-11-28, base `ac69516` → code HEAD `d492454`, 1 code commit; suite 946 tests, 944 pass, 1 fail pre-existing Linux-only `cdp-stage.test.js:107`, 1 skipped; `npm run check` green; bundle `wfa-muse-ca2eff1.bundle`).** All 5 items landed. 1. **CRLF test bug** (`tests/r15-code-task-bundle.test.js:81-82`): read-back now normalizes `\r\n` → `\n` before asserting (both `a.txt` and `src/b.js`); test-only change, no product code. Stash verification used a `core.autocrlf=true` gitconfig to simulate Windows (plain Linux stash could not turn red — the failure is Windows-only); the original code reproduced the exact round-15 failure there, the fix passes 19/19. 2. **ChatGPT `.bundle` attach failure — localized to the page's own file-type gate, NOT the setter/input.** Evidence: `DOM.setFileInputFiles` returns OK at the protocol layer (`driver.js:767-778`); the same `.bundle` clones fine on Gemini, so input, setter and file are excluded; `setterInputFound=true` + `setterInputFiles=[]` with `chipCount=0` means React consumed the file within milliseconds and never rendered a chip — the page's change handler rejected it by type. **纠错（Round 18）：本条原写“the same input/mechanism posted `.txt` 3/3 in round 15”——误归因。Round 15 的 `.txt` 3/3 成功是在 Gemini（D3）上，不是 ChatGPT；ChatGPT 网页上至今无任何文件贴上的真机证据。** `accept` is not the cause (the document input carries no `accept` attribute; `DOM.setFileInputFiles` writes File objects directly and bypasses the OS picker, which is all `accept` filters). Size is not the cause (~1.2 MB vs a 512 MB limit; the 9.4/9.7 s failures match the 7 s verify poll exhausting). Deviation from the brief (flagged): no reactive attach-layer retry. Instead `prepareCodeTask` (`cdp-engine.js:128-170`) degrades ChatGPT's *default* bundle to zip up front (`fallback: {from: "bundle", reason}`, `warnings[0]`, same shape as the round-15 generation-failure degrade); `resolveCodeTaskFormat` unchanged (it expresses sandbox capability, and the gate is at the upload, not the sandbox); explicit `--code-task-format bundle` is still honored; Gemini Task default bundle unchanged. Rationale: the failure is deterministic (2/2), so a reactive retry would burn ~9.5 s on a doomed attach every ChatGPT `--code-task` run, and a true attach-layer retry needs broker plumbing across 6 files (`createTurn` field → server allowlist → runner → `runCdpTurn` + prompt rewrite). CLI boundary (`cdp-cli.js:1117-1124`, `broker/cli.js:734-735`) now passes the raw option through so `prepareCodeTask` can tell default from explicit. Tests: new `tests/r16-chatgpt-bundle-attach-degrade.test.js` (7 tests); 122/122 across the 7 related files. Honest boundary: this VM has no live ChatGPT, so the `accept`-less input and the silent-drop inference rest on third-party records plus diagnostics, not a live DOM read. **Open risk: there is NO live evidence that `.zip` attaches on ChatGPT web** (all zip-attach evidence in-repo is Gemini-side; D3 used `.txt`; public sources disagree on .zip) — round-16 live verification must run one ChatGPT `--code-task` and confirm the chip appears and the provider reads the zip; if zip is also rejected, ChatGPT code-task needs a different package format. 3. **ChatGPT delete still failing — localization corrected.** The round-15 reason was `delete_menu_item_not_found`, which can only occur *after* the menu button was found and clicked (`menuBtn.click()` :419, `delete_menu_item_not_found` :434; `session_menu_button_not_found` is the :418 branch) — so the round-14 container logic did NOT fail closed on the live page; it returned *some* button. Most likely cause (a): the climb only counts `a[href^="/c/"]` descendants and never verifies the button belongs to the current session item, so a button in the same single-link subtree that carries no session link itself (group menu, non-`/c/` row, second action button in the row) passes straight through (:398 filters only by `aria-label`). Alternative cause (b): the menu-item lookup misses downstream (`[role="menuitem"]` + first-line text exactly `删除/Delete/删除聊天/Delete chat`; a missing role, `删除对话/Delete conversation` wording, or a Radix menu stuck at `opacity:0` in a background tab filtered by `isVisible` all yield the same error). The flat-DOM caveat (backlog :775) is NOT the round-15 cause (it would report `session_menu_button_not_found`). Fix (`chatgpt.js`, +103/−18): round-14 main lookup kept as-is; fallback 1 re-searches the *same* itemRoot for the wider label set `聊天操作/Chat actions/更多操作/More actions`, accepting only a uniquely strictly-nearest hit (ties fail closed); fallback 2 dispatches one `mouseover`/`mouseenter` on the link (sidebar "…" buttons only appear on hover/active, and delete runs in a just-opened background tab that never hovered), then re-polls the main lookup + fallback 1. Guardrail (deliberately narrowed from a first draft): a document-level "nearest visible button" version was discarded in self-test — a visible button of *another* session in an adjacent branch passed all guards — so **buttons outside the container are never accepted**, however close; in flat/branch layouts the flow fail-closes with `session_menu_button_not_found` rather than guessing a pairing. Tests: new `tests/r16-item3-chatgpt-delete-fallback.test.js` (9 mock-DOM tests, incl. flat-DOM fail-closed and cross-session button never accepted); 13/13 with the round-14 file. Honest boundary: causes (a)/(b) cannot be distinguished without a live ChatGPT page; this round hardens only the button side. If live verification still reports `delete_menu_item_not_found`, the prime suspect becomes (b) — the task book asks the verifier to capture the real menu DOM immediately after opening the menu (`[role="menuitem"]` role/text/visibility, menu container selector, the button's real `aria-label`/`title`) before guessing further. 4. **`--gemini-mode chat` evidence gap** (`cdp-engine.js`): chat's state read was one-shot — `buildGeminiModeStateJs()` returns `{mode: "unknown", controlFound: false}` while the Task control has not rendered yet (`gemini.js:207-236`, control renders after `waitForEditor`, `taskModeControlTimeoutMs = 5000` exists for exactly this), and the chat branch never polled, so `geminiModeResult` stayed `null` and both `withTerminalStatus` (:600-601) and the completion path (:1371) skipped the fill; the top-level `"chat"` came from the :597 fallback and the :1364 explicit assignment. Fix: the chat observation branch now polls on `"unknown"` (max 10 × 500 ms, ~5 s, matching the toggle bound; empty/missing state is not retried), and `withTerminalStatus` backfills `evidence.geminiMode` for Gemini turns when absent (observed record if any, else an honest synthesized record `{applied:false, already:null, mode:resolvedGeminiMode, step:"requested", ...}` — `step:"requested"` marks it as unobserved); scoped to Gemini so ChatGPT/Claude evidence never gains a `geminiMode` object. Tests: new `tests/r16-item4-gemini-mode-evidence.test.js` (5 tests); existing geminiMode-related suites 59/59. 5. **CLI stdout corrupted by cleanup log** (`cdp-cli.js`): two causes, both confirmed by reproduction — (1) in `--json` mode the `[cdp] cleanup: ...` line was written to stderr on every completed one-off ask just before the JSON went to stdout, so any merged capture (`2>&1`) put the line inside the JSON file; (2) stdout writes to a file/pipe are async and chunked while stderr writes are synchronous, so a later stderr line can land mid-JSON (reproduced: a 40-turn warning landed at byte 131153 inside a 200 KB JSON). Fix: new `writeJson(stdout, value)` (:119-130) builds the full JSON string first, writes once, and awaits the flush on real `process.stdout` before returning; all 13 `--json` output points now use it; in `--json` mode the cleanup deleted/failed lines are no longer emitted (single ask :1421-1436, fan-out :850-863) — the outcome is already in the JSON payload (`result.cleanup` / per-provider `cleanup`); human-readable mode still logs. Tests: new `tests/r16-stdout-json-atomic.test.js` (3 tests, merged-capture mock stream); 81/81 across the 4 related files. Known limitation (out of scope, recorded): other `--json`-mode stderr diagnostics (code-task, cooldown, repo-fallback, stage-skipped, 40-turn warning) can still break a merged capture, and `wfa broker ask --wait` has the same pattern (`[broker] cleanup:` after the JSON); the thorough fix is split-stream capture, not more suppression. ACK false-negative fix is still NOT in this round (no false-negative diagnostics yet — the round-15 `send_unconfirmed` cases were real non-submissions).
Live verification (broker stopped first): (1) full suite on Windows — expect 946/946 pass (the Linux-only `cdp-stage:107` passes on Windows; `r15-code-task-bundle` green); (2) ChatGPT `--code-task` — confirm the delivered package is a `.zip` (bundle degraded by default), the chip appears, and the provider's reply carries `git apply --check` + `npm test` evidence; also run one explicit `--code-task-format bundle` to confirm it still builds a bundle and the failure is reported honestly; (3) ChatGPT delete — one-off `completed` then `cleanup=deleted` (single provider and fan-out); `--no-cleanup` / `--conversation-id` keep; if `delete_menu_item_not_found` recurs, capture the real menu DOM immediately after opening the menu (role/text/visibility of `[role="menuitem"]`, menu container selector, the button's real `aria-label`/`title`); (4) `--gemini-mode chat` completed — `evidence.geminiMode` present with `mode:"chat"` and matching top level; task mode unchanged; (5) CLI stdout — run an ask with `--json` redirecting merged output (`> file 2>&1`) and confirm the file parses as JSON with `cleanup.status` present.

**Live verification of `ca2eff1` (2026-11-28, REPORT-4f8f8db5.md): items 1, 4, 5 PASS; items 2, 3 FAIL.** Suite on Windows 946/946 pass / 0 fail / 0 skipped — fully green. **(1) Full suite PASS.** The round-15 CRLF failure now passes; `cdp-stage:107` passes on Windows. **(2) ChatGPT `--code-task` FAIL — `.zip` is ALSO rejected by ChatGPT.** The bundle→zip degrade + warning worked as implemented (stderr shows the zip attached + the warning with the live-verification reason), but the result was `ATTACH_UPLOAD_FAILED` 2/2 (9575/9164 ms, zip generated fine, 185 files); explicit `--code-task-format bundle` also `ATTACH_UPLOAD_FAILED` with an honest error. So ChatGPT web accepts NEITHER `.bundle` NOR `.zip` — the provider never read the code package, no `git apply --check`/`npm test` evidence. **Gap: the failure JSON has `warnings`/`fallback` both `null`** — the degrade reason only appears in stderr, not in the result JSON (the attach-failure error path drops the codeTask info). **(3) ChatGPT delete FAIL — but the real menu DOM is now captured, and it CONFIRMS cause (b).** Single provider + fan-out both `delete_menu_item_not_found`; keep modes work. Real menu DOM (read-only probe after opening the menu): session row container `class=" touch-pan-y"`, two visible buttons (`置顶聊天` and `聊天操作` 20×20 at x=304,y=392); clicking `button[aria-label="聊天操作"]` opens a visible `[role="menu"]` with 7 items in order `置顶 P` / `重命名 R` / `分享` / `锁定` / `移至项目` / `归档 A` / `删除`; there are **31 `[role="menu"]` nodes** on the page (most invisible); the visible menu container class starts with `flex max-h-[min(350px,calc(100dvh_-_16px))] flex-col overflo…`; **menu items have role `BUTTON` (not `menuitem`!)**, class `no-drag rounded-xl text-start select-none itemBase`; the `删除` item exists and is visible. So the `[role="menuitem"]` selector never matches — the lookup must accept role `button` (and `menuitem`) within the VISIBLE menu container. **(4) geminiMode evidence PASS** — chat `mode:"chat"` (applied:false, placeholder `问问 Gemini`), task `mode:"task"` (applied:true, placeholder `描述任务`), both consistent with the top level. **(5) CLI stdout JSON PASS** — merged redirect parses as JSON with `cleanup.status=deleted`; non-json mode stderr still has the cleanup log. Discipline note: only one `wfa broker stop` before the first round; all later asks reused the same broker (same build, no stale-code risk). Round 17 to address: (1) ChatGPT code-task — archives are rejected, use a single concatenated text file (all tracked sources with file-path headers, `.txt` attaches fine per D3) for ChatGPT by default, and surface `warnings`/`fallback` in the failure JSON; (2) ChatGPT delete — fix the menu-item lookup to accept role `button` within the visible `[role="menu"]`, using the captured real DOM.

**Round 17 — (2026-11-28, base `cfe8e51` → code HEAD `8cc46de`, 1 code commit; suite 972 tests, 970 pass, 1 fail pre-existing Linux-only `cdp-stage.test.js:107`, 1 skipped; `npm run check` green; bundle `wfa-muse-740996b.bundle`).** Both items landed. 1. **ChatGPT `--code-task` — archives rejected, now a single concatenated text file.** New `createTextBundle` (`repository-archive.js:256`) reuses a shared `readSelectedSources` (extracted from `archiveRepository`, selection/caps/secret-scan behavior verbatim) and packs the tracked sources into one `.txt`: every file under a `===== <path> =====` header, sorted by path, with a one-line summary up front (file count, HEAD short hash, branch, dirty note). Binary files are skipped and named, never embedded; over 5 MiB the bundle is still produced whole with a warning naming size and file count — never silently truncated; the 50 MiB attachment ceiling still applies. `pruneArchives` also cleans old `.txt` code packages, but only names the bundler itself mints (`<slug>-<15 hex>.txt`), so other `.wfa` text files are never touched. `resolveCodeTaskFormat` (`cdp-engine.js:107`): explicit `bundle|zip|text` all supported (invalid value still `INVALID_ARGUMENT`); defaults are ChatGPT → `text`, Gemini Task → `bundle`, Gemini Chat/Claude → `zip` (the two verified paths untouched). `prepareCodeTask` (`:141`): the round-16 ChatGPT bundle→zip pre-degrade is deleted (superseded — the zip is rejected too); the degrade chain keeps its general shape (bundle creation failure → zip, text creation failure → zip, reason in `warnings[0]` + `fallback: {from, reason}`); explicit formats are always honored as-is. `buildCodeTaskInstructions` (`:245-257`): new `textLine` — the provider splits on the path headers, writes the files out, then runs `git apply --check` + full `npm test` ("There is no repository to clone and nothing to unzip"); zip wording verbatim. Also fixed the round-16 gap: the failure JSON dropped codeTask info because `wfa broker ask --wait --json` printed the raw turn JSON (`broker/cli.js` internal `waitForTurn` never saw `codeTask` — `cdp-cli.js:1345` already spread it); `waitForTurn` now takes an optional `extra` and `handleBrokerAsk` passes `extra: {codeTask}` when present (:523, :546, :555, :874), so attach failures keep `warnings`/`fallback`/`format` in the result JSON. CLI help updated to three formats on both CLIs; the `code-task: attached ...` line prints `N files, M bytes` for text. Tests: new `tests/r17-code-task-text.test.js` (19 tests); r15/r16 assertions that contradicted the new default updated in place (ChatGPT default bundle→text, bundle→zip degrade removed; injected degrade tests kept). 2. **ChatGPT delete — menu items are BUTTONs, not menuitems (round-16 cause (b) CONFIRMED).** The verifier's live DOM (REPORT-4f8f8db5.md §4) showed menu items are `<button>`s with role `button`, class `no-drag rounded-xl text-start select-none itemBase`, in a visible `[role="menu"]` (31 menu nodes on the page, most invisible; visible container class starts `flex max-h-[min(350px,calc(100dvh_-_16px))] flex-col overflo…`; 7 items in order `置顶 P` / `重命名 R` / `分享` / `锁定` / `移至项目` / `归档 A` / `删除`). Fix (`chatgpt.js:511-534`, +37/−18): the menu-item lookup now searches only inside a VISIBLE `[role="menu"]` / `[data-radix-popper-content-wrapper]` container and accepts `[role="menuitem"]`, `[role="button"]` or a bare `<button>` with first-line text exactly `删除`/`Delete`/`删除聊天`/`Delete chat`; several visible menus → last in document order wins (the just-opened menu is appended last); no delete item in any visible menu → fail-closed `delete_menu_item_not_found`. The old document-wide `[role="menuitem"]` fallback is deleted (it was a cross-menu grab); `[data-state="open"]` is no longer a container selector (it sits on triggers and other non-menu nodes). The round-14/16 menu-button lookup is untouched; the round-16 guardrail stands (buttons outside the container are never accepted, however near). `删除对话` is not a delete item and must not match. Tests: new `tests/r17-chatgpt-delete-menu-role.test.js` (7 mock-DOM tests: 31-menu real shape, `删除对话` never matches, old menuitem structure still works, bare button, two visible menus → last wins, no delete item fail-closed); 20/20 with the r14 (4) + r16 (9) files. ACK false-negative fix is still NOT in this round (no false-negative diagnostics yet).

Live verification (broker stopped first): (1) full suite on Windows — expect 972/972 pass (the Linux-only `cdp-stage:107` passes on Windows; `r17-code-task-text` and `r17-chatgpt-delete-menu-role` green); (2) ChatGPT `--code-task` — default delivers a `.txt` concatenated file, the chip appears, and the provider's reply shows it split the file on the path headers, wrote the files out, and ran `git apply --check` + full `npm test`; the result JSON carries `warnings`/`fallback` when a degrade happened; also run one explicit `--code-task-format bundle` to confirm it still builds a bundle and the attach failure is reported honestly (with `warnings`/`fallback` in the JSON); (3) ChatGPT delete — one-off `completed` then `cleanup=deleted` (single provider and fan-out); `--no-cleanup` / `--conversation-id` keep; if `delete_menu_item_not_found` recurs, capture the real menu DOM immediately after opening the menu (roles/texts/visibility of the items, menu container selector).

**Live verification of `740996b` (2026-11-28, REPORT-a8db03b6.md): item 1 PASS; items 2, 3 FAIL.** Suite on Windows 972/972 pass / 0 fail / 0 skipped — fully green (second consecutive fully-green suite). **(1) Full suite PASS.** **(2) ChatGPT `--code-task` FAIL — the `.txt` ALSO fails to attach.** Default text (187 files, 2,557,000 bytes) → `ATTACH_UPLOAD_FAILED` 9872 ms, identical diagnostics (`setterInputFound=true`, `setterInputFiles=[]`, `chipCount=0`); explicit bundle → same failure 9526 ms. The round-17 `codeTask`-in-JSON fix works (result JSON now has `codeTask: {format:"text", head, branch, verification, archiveFile}`); `warnings`/`fallback` null (no degrade this time). **Key open question: size vs mechanism.** The failing .txt is 2.56 MB; the D3 .txt that attached was 33 bytes — but that was on GEMINI, not ChatGPT. There is NO live evidence that ANY file attaches to ChatGPT via wfa (bundle, zip, text all fail identically). The report explicitly notes the size hypothesis is untested ("未验证更小体积的 text 包能否贴上"). So the failure could be a size limit OR the attach mechanism itself not working on ChatGPT's input. **(3) ChatGPT delete FAIL — still `delete_menu_item_not_found`, despite the role fix.** Single provider + fan-out both fail; keep modes work. **New detail: the round-17 probe reports the menu items as `role="menuitem"` AND `tagName=BUTTON`** (round 16 reported role `BUTTON` — that was the tagName, not the ARIA role). So the items DO have `role="menuitem"`, which the OLD code already accepted — the selector was not (or not only) the problem. Likely remaining causes: (a) the menu hasn't rendered when the one-shot lookup runs (timing — the code doesn't wait/poll for the menu to appear after clicking the button); (b) the button lookup clicked the wrong button (it was untouched in round 17). Real menu DOM re-captured (same probe, target `/c/6b09b44a-…`): row container `class=" touch-pan-y"`, buttons `置顶聊天` and `聊天操作` (20×20, x=304,y=392); visible `[role="menu"]` 7 items in order `置顶 P` / `重命名 R` / `分享` / `锁定` / `移至项目` / `归档 A` / `删除`; 31 `[role="menu"]` nodes total (rest invisible); visible container class prefix `flex max-h-[min(350px,calc(100dvh_-_16px))] flex-col overflo…`. Also note: the bundle's HEAD is `refs/tags/tmp-r17-bundle`, not `HEAD` — the first `git fetch ... HEAD:` failed with `couldn't find remote ref HEAD`, and the verifier fetched via the tag ref instead (bundle-creation quirk, not a code issue). Round 18 to address: (1) ChatGPT delete — poll/wait for the menu to appear after clicking the button + distinguish "menu never opened" from "item not found"; (2) ChatGPT code-task attach — investigate the attach mechanism (compare ChatGPT vs Gemini attach paths, find why `DOM.setFileInputFiles` produces no chip on ChatGPT) and add diagnostics; the size-vs-mechanism question needs a live probe (small .txt on ChatGPT) if the code comparison finds no difference.

**Round 18 (2026-11-28, base `a50bf9b` → code HEAD `a570845`, 1 code commit; suite 991 tests, 989 pass, 1 fail pre-existing Linux-only `cdp-stage:107`, 1 skipped; `npm run check` green; bundle `wfa-muse-786bb5b.bundle`).** Both items landed. 1. **ChatGPT delete — menu timing + error distinction** (`chatgpt.js`, +76/−0, menu-button lookup untouched): after clicking the menu button, poll up to 5 s at 250 ms for a newly visible `[role="menu"]` holding a delete item; no visible menu in the window → new error `delete_menu_not_opened` with diagnostics `{detail: "按钮已点击但无可见菜单", menuButton: {tag, ariaLabel, text}, waitedMs: 5000}`; visible menu without the item → still `delete_menu_item_not_found`, now with `diagnostics.menuItems` (each visible menu's item first-line texts). A guardrail added in testing: pre-click visible menus are snapshotted (`preVisibleMenus`) and excluded from the poll, so a stale menu from another session cannot be mistaken for the target — only menus that become visible after the click count; Radix's "node exists beforehand but invisible" shape is unaffected. Round-16/17 guardrails stay (visible-menu container only, last in document order wins, no button outside the container, fail-closed). **Premise correction (honest): the old lookup was ALREADY a `waitFor` poll (4000 ms / 150 ms interval), not one-shot** — proven in stash verification (a 600 ms-delayed-menu test passes on old code too). So "the menu renders a few hundred ms late" does NOT explain the round-17 live failure; the timing change is effectively 4 s → 5 s plus the pre-visible exclusion. **This item's real value is the error distinction + diagnostics**: next live failure reports either `delete_menu_not_opened` (the menu never opened — button side still suspect) or `delete_menu_item_not_found` with the opened menu's item texts (which menu opened, what it holds). Tests: new `tests/r18-chatgpt-delete-menu-timing.test.js` (4 tests: delayed menu success, never-opens → new error + diagnostics, menu-without-item → old error + item list, stale visible menu ignored); 24/24 with the r16 (9) + r17 (7) + r14 (4) files. **Coordinator integration: the adapter's delete diagnostics now pass through both cleanup layers into the output** (`cdp-cleanup.js` `del` + `deleteOneOffConversation`, `cdp-engine.js` `performSessionCleanup` — failure returns now carry `diagnostics` when present, so `result.cleanup.diagnostics` / `evidence.sessionCleanup.diagnostics` hold the button info and menu item texts; without diagnostics the key is absent, no null noise). Tests: new `tests/r18-cleanup-diagnostics.test.js` (3 tests) + 1 engine-path test in `tests/cdp-engine-conversation.test.js`; stash-verified (3 red without the passthrough). 2. **ChatGPT code-task attach — mechanism investigation + diagnostics, NO mechanism fix found from code** (`driver.js`, +259/−3; success判定 untouched; a failing diagnostic snapshot always returns `null` and never changes the result). Comparison of ChatGPT vs Gemini attach paths (10 items): setter — same `DOM.setFileInputFiles` call, no protocol difference; change-event补派发 — same code, no-op in both observed failure shapes; verify window — same 7000 ms, engine does not vary by provider; `accept` — already excluded (r16: no `accept` attr, setter bypasses the picker); file-name matching — ChatGPT full-basename `includes`, Gemini stem+extension-label — a long filename could false-negative on ChatGPT, but r17 was `chipCount=0` so the matcher never ran, not the current blocker. Two real structural differences, neither proven as the cause: (a) Gemini has an upload pre-action (`buildUploadJs`: click trigger → menu → wait for a freshly mounted input), ChatGPT returns `null` and uses the static input — r17 evidence (`setterInputFound=true`) proves an input exists, not that React listens to it; the head suspect, but unconfirmable without a live DOM, so no invented "click the attach button first" pre-action was added; (b) ChatGPT's input selector is Chinese-only (`input[type="file"][aria-label="附加文件"]`) — a known fragility (backlog: needs a live English-UI probe), but NOT the r17 cause (the selector hit an input, or the error would have been `File input element not found`, not a chip timeout). New diagnostics in every `ATTACH_UPLOAD_FAILED` message: `inputDesc` (setter-before) and `inputDescAfter` (on failure): selector, `matchedCount` (inputs matching the adapter selector, shadow DOM counted via `el.matches`), `totalFileInputs`, target `{tag, type, accept, multiple, disabled, visible, rect, inShadowRoot, shadowHost, filesCount, filesNames}`, first 5 inputs, `iframeCount`, `iframeFileInputs` (0 when none, `null` when all cross-origin unreadable); `pollState` (snapshot at chip timeout): `fileNameSeenCount`/`fileNameSeenTexts`, `attachmentLikeCount`/`attachmentLikeClasses`, `uploadIndicators` (`Uploading/正在上传/上传中/处理中/Processing`), `fileInputs`, `inputStillPresent`; `pollCount`, `maxChipCount` (chip flashed then vanished vs never appeared). Side finding (test-confirmed): if several inputs share the same `aria-label` (incl. inside shadow DOM), `matchedCount` > 1 while `DOM.querySelector` takes only the document-first — the setter may hit the wrong input; the new diagnostics expose this directly. **Docs correction (Round 18): r16/r17 docs misattributed D3's `.txt` 3/3 success to ChatGPT — it was on Gemini; there is NO live evidence of any file attaching on ChatGPT web** (`docs/provider-capabilities.md` Round 16/17 entries + backlog Round 16 record corrected). **Honest boundary: size vs mechanism is UNDECIDED** — the failing .txt is 2.56 MB, D3's 33-byte success was Gemini-side; neither is excluded. Next live probe (task book §6.12): (1) attach the small 33-byte D3 token `.txt` on ChatGPT first — if it attaches, it's a size threshold (then decide the text split strategy + whether the verify window should scale with size); if it doesn't, it's a mechanism problem needing a redesigned attach approach; (2) capture the input list before/after opening the attach menu (count, aria-label, accept, same node?, shadow DOM?) and, if a chip appears, its real class. `docs/provider-capabilities.md` adds the Round 18 record. Tests: new `tests/r18-attach-diagnostics.test.js` (11 tests, incl. 4 fake-DOM executions of the new page JS on a stub document); 106/106 with the related files. One unlocated flake: one of the three full-suite runs during round 18 showed 2 failures (984/2) and the rerun showed only the known 1 (985/1); the extra failure's name was not captured and it did not reproduce; no test asserts that reason code or timeout, all delete-related files are green alone and together — watch for it in the next full run.
Live verification (broker stopped first): (1) full suite on Windows — expect 991/991 pass (the Linux-only `cdp-stage:107` passes on Windows); (2) ChatGPT delete — one-off `completed` then `cleanup=deleted` (single provider and fan-out); `--no-cleanup` / `--conversation-id` keep; if it still fails, record the NEW reason code (`delete_menu_not_opened` = menu never opened, `delete_menu_item_not_found` = menu opened but no item) AND the `cleanup.diagnostics` (button info / visible menu item texts); (3) ChatGPT `--code-task` live probe — first attach the small 33-byte D3 token `.txt` on ChatGPT and record whether the chip appears (size vs mechanism); then run the default `--code-task` text package and record the new diagnostics fields in full. ACK false-negative fix is still NOT in this round (no false-negative diagnostics yet).

**Live verification of `786bb5b` (2026-11-28, report pasted in chat): item 1 PASS; items 2, 3 FAIL.** Suite on Windows 991/991 pass / 0 fail / 0 skipped — fully green (third consecutive fully-green suite). **(1) Full suite PASS.** **(2) ChatGPT delete FAIL — error type changed to `delete_menu_not_opened`.** Single provider one-off `completed` 21112 ms, `cleanup: {status:"failed", reason:"delete_menu_not_opened", diagnostics:{detail:"按钮已点击但无可见菜单", menuButton:{tag:"BUTTON", ariaLabel:"聊天操作", text:""}, waitedMs:5000}}`; fan-out same (ChatGPT `delete_menu_not_opened`, Gemini `gemini_mode_failed` 6080 ms); `--no-cleanup` and `--conversation-id` keep correctly for ChatGPT. The error distinction works as designed: this round it's "menu never opened", not "no delete item in menu". **(3) ChatGPT attach FAIL — MECHANISM, not size (decisive).** The 33-byte `.txt` (D3 token file) also fails to attach, `maxChipCount=0`, chip never appeared; default text package also `ATTACH_UPLOAD_FAILED`. **The diagnostics are the smoking gun: the target input is `disabled: true` and `visible: false` at setter time.** `inputDesc.target`: `input[type="file"][aria-label="附加文件"]`, `matchedCount:1`, `totalFileInputs:4`, `disabled:true`, `visible:false`, `rect:{width:0,height:0}`, `filesCount:0`. `inputDescAfter`: `disabled:false` (became enabled after), still `visible:false`, `filesCount:0`. Independent DOM probe (same page): 4 `input[type=file]`, ALL `visible=false`, `filesCount=0` — (1) `aria-label="拍照"` `accept="image/*"`; (2) `aria-label="附加照片或视频"` `accept="image/*,video/*"`; (3) `aria-label="添加照片"` `accept="image/*"`; (4) `aria-label="附加文件"` `accept=null` (the wfa target). Attach button `aria-label="添加文件等内容"`; the only attachment container is `ComposerLayoutAttachments-bG080e`. **Root cause (round 19): the ChatGPT file input is DISABLED when wfa sets files on it, because wfa never performs the pre-action that activates the attachment UI.** Gemini has a pre-action (click trigger → menu → wait for input to mount); ChatGPT returns `null` and uses the static input directly — but that static input is disabled until the user clicks the attach trigger. Fix: ChatGPT needs a pre-action like Gemini's — click `aria-label="添加文件等内容"`, wait for the file input to become enabled (poll `disabled:false` / a new input to mount), then set files. **Side finding: Gemini `gemini_mode_failed` in all three fan-out runs this round** (6080 ms) — recorded but not investigated in this round; needs a look in round 19 (mode application failing in fan-out). Round 19 to address: (1) ChatGPT attach pre-action (click attach trigger, wait for input enabled); (2) ChatGPT delete — the menu button was clicked but no menu opened (needs the click mechanism investigated: JS `.click()` vs trusted CDP click, or the button needs a real hover first); (3) Gemini `gemini_mode_failed` in fan-out (investigate).
**Round 19 (2026-11-28, base `4e985a2` → code HEAD `19f2940`, 1 code commit; suite 1001 tests, 999 pass, 1 fail pre-existing Linux-only `cdp-stage.test.js:107`, 1 skipped; `npm run check` green; bundle `wfa-muse-a5fb416.bundle`).** Three items. 1. **ChatGPT attach pre-action — the round-18 root cause, now fixed in code** (`chatgpt.js` `buildUploadJs`, +99/−1; `driver.js` pre-action failure line; `tests/cdp-attach.test.js:11` assertion updated). Root cause (round-18 live evidence): the target input `input[type="file"][aria-label="附加文件"]` is `disabled:true`, `visible:false`, rect 0×0 at setter time — React does not listen to it until the user clicks the attach trigger; the old comment ("directly usable document-wide input, no menu needed", `chatgpt.js:16-20`) is refuted and rewritten. New `buildUploadJs()` (mirrors Gemini's structure, same `sleep`/`isVisible`/`waitFor` helpers): find trigger `button[aria-label="添加文件等内容"]` (confirmed on Chinese UI in the round-18 probe) with English candidate `button[aria-label="Add files"]` (UNVERIFIED on live, noted in the comment; a wrong English selector is caught by the not-found fallback, no regression); trigger missing/invisible → `{success:true, step:"trigger_not_found"}` (fall back to the static input, other UI shapes unbroken); click trigger, wait ~2 s for the target input to become `disabled===false` → `{success:true, step:"trigger_enabled_input"}`; still disabled → click a visible menu item/button containing 「附加文件」/「上传文件」/"Upload", wait ~4 s → `{success:true, step:"menu_enabled_input"}`; never enabled → `{success:false, reason:"file_input_still_disabled", diagnostics:{input:{disabled,visible,rect,filesCount}, totalFileInputs, triggerClicked:true, menuItemClicked}}`. Driver: pre-action failure message now appends `diagnostics=${JSON.stringify(resVal.diagnostics)}` when present. Tests: new `tests/r19-chatgpt-attach-preaction.test.js` (6 tests, F12 fake-DOM mode with an `onClick` hook flipping the fixture input's `disabled`); 115/115 with the related files; stash-verified (6/6 red without the change). Honest boundary: the pre-action is verified on mock DOM only; live ChatGPT may render a different trigger/menu shape, and the English selector is unverified — if live still reports `file_input_still_disabled`, the diagnostics will show whether the trigger was clicked and what the input looked like. 2. **ChatGPT delete — full mouse-event sequence instead of a bare click** (`chatgpt.js` `buildDeleteConversationJs` only; +63-line `clickButton` helper + call-site change; polling, error distinction, guardrails untouched). Root cause (round-18 live evidence): the button was found and clicked (`BUTTON` / `ariaLabel=聊天操作`) but no visible menu appeared within 5 s (`delete_menu_not_opened`) — a bare `menuBtn.click()` dispatches only a `click` event, while Radix menu triggers open on the pointer sequence (pointerdown/mousedown) and sidebar "…" buttons only interact on hover/active. New `clickButton(btn)`: dispatch `mouseover`/`mouseenter` on the button (build hover; round 16's hover was on the link, the button itself may never have been hovered), `focus()`, then `pointerover` → `pointerdown` → `mousedown` → `pointerup` → `mouseup` (rect-centre coordinates, `bubbles/cancelable/view/clientX/clientY`; `PointerEvent` with `MouseEvent` fallback; each dispatch individually try/caught; whole sequence falling back to bare `btn.click()` on error), then the final click is delivered as `btn.click()`. Deviation from the brief (documented): the brief said to synthesize a click event too, but the r14–r18 fake-DOM harnesses open the menu in `.click()`'s `onClick`, which `dispatchEvent` never triggers, so a synthesized click would fail every old test unless 4 harness files were rewritten; on a real browser `btn.click()` dispatches a real click event with the same observable effect, and delivering exactly one click avoids double-toggling a toggle-type trigger. Comment notes synthetic events are untrusted (isTrusted:false) but React/Radix read event types, not isTrusted; if live still reports `delete_menu_not_opened`, the next step is a driver-side trusted CDP click (`dispatchTrustedClick`, needs the delete flow split into multiple steps, out of scope). Tests: new `tests/r19-chatgpt-delete-click.test.js` (4 tests: full sequence order + rect-centre coordinates, Radix fixture that opens only on pointerdown, MouseEvent fallback without PointerEvent, a throwing dispatch step does not abort the sequence); 28/28 with the r18 (4) + r17 (7) + r16 (9) + r14 (4) files; stash-verified (0/4 on old code). 3. **Gemini fan-out `gemini_mode_failed` — investigated, NOT fixed.** 6080 ms is the whole turn's `elapsedMs`, not the toggle's own time (cooldown, lock, recover, tab build, navigation, `waitForEditor`, `readTurnState` take ~1–3 s first), so the toggle itself took ~3–5 s — consistent with a single 5 s poll timeout, most likely `task_mode_control_not_found` (`gemini.js:169`), second `task_mode_not_confirmed` (`:199`); the two cannot be distinguished by timing alone. Excluded: post-click `task_mode_placeholder_not_confirmed` (needs two polls, ~8 s+ per turn) and the already-branch placeholder timeout (new tabs default to Chat, never take the already branch); mode mismatch is a fast path and unlikely. Premise correction: the failure is NOT fan-out-specific — round-15 live had a single-provider Gemini `gemini_mode_failed` (6.4 s) while round-15 fan-out Gemini passed, and round-16 live Task was `applied:true`; the pattern is intermittent on both paths. Not a regression: `gemini.js` unchanged since `b2632f5` (round 15), `cdp-engine.js` task branch untouched since then, `driver.js` only touched `attachFiles`/`typePrompt` — the same code passed round-15/16 live and failed 3/3 in round 18, pointing at session/page-side factors. Background-throttling hypothesis does not hold (4 anti-throttling flags + focus emulation already on; page polls use wall-clock deadlines). Inner-reason loss chain located: `applyGeminiMode` throws with the specific reason → `runCdpTurn` catch stores it in `evidence.message` → `makeBrokerRunTurn` (`cdp-cli.js:767-776`) returns only 7 fields, dropping `evidence` → `fanoutEnvelope` (`cdp-engine.js:1753`) doesn't retain it → `printFanout` prints only `provider: status (reason)`. The inner reason IS recoverable from the broker's persisted record (`%LOCALAPPDATA%\web-first-ask\turns\results\<turnId>.json`, `evidence.message`; `turnId` from `fanout.json`). No code changed; baseline 64/64 across the 5 Gemini-mode test files. Next live probe (task book §6.13): paste back the full `evidence.message` + `evidence.geminiMode` + started/finished times from the persisted record, run one single-provider Gemini Task to test whether it reproduces outside fan-out, record whether the Gemini tab was in the foreground during fan-out, and run the DOM probe (segmented-button `data-value`/`aria-pressed`, placeholder value, `visibilityState`/`hasFocus`) on the failing tab. Suggested follow-up (not this round): pass the inner reason through the fan-out envelope and CLI print. `docs/provider-capabilities.md` adds the Round 19 record. ACK false-negative fix is still NOT in this round (no false-negative diagnostics yet).

**Live verification of `a5fb416` (2026-11-28, report pasted in chat): item 1 PASS; item 2 PARTIAL; item 3 FAIL; item 4 inner reason retrieved.** Suite on Windows 1001/1001 pass / 0 fail / 0 skipped — fully green (fourth consecutive fully-green suite). **(1) Full suite PASS.** **(2) ChatGPT `--code-task` PARTIAL PASS — the attach pre-action WORKS.** Attachment chip now appears on the page (screenshot `item2-conversation.png`), prompt submitted; tool reports `SUBMITTED_WITH_UNVERIFIED_ATTACHMENT` (elapsed 34587 ms), and the ChatGPT page finally shows 「分析出错」 (analysis error), no verification result produced. Session `/c/6b09d3df-…` ("Verify repository bundle"), user message has the chip `wt-m-3be9809993d360a.txt` (文档) with the CODE TASK instructions. So the file IS in the conversation, but the tool's post-submit verification couldn't confirm it — likely a false negative (the rendered user turn truncates the long archive filename with middle ellipsis, and `buildAttachmentPostSubmitVerifyJs` uses plain `text.includes(fullName)`; the r13 ellipsis-tolerant matcher was only applied to the pre-submit chip check, never to the post-submit check). The 「分析出错」 is a ChatGPT-side analysis failure (2.5 MB concatenated text file) — needs a retry / smaller-file probe to tell transient from size-related. **(3) ChatGPT delete FAIL — still `delete_menu_not_opened`.** Single provider one-off `completed` 19939 ms, `cleanup: {status:"failed", reason:"delete_menu_not_opened", diagnostics:{detail:"按钮已点击但无可见菜单", menuButton:{tag:"BUTTON", ariaLabel:"聊天操作", text:""}, waitedMs:5000}}`; fan-out same (ChatGPT `delete_menu_not_opened`, Gemini `completed` + `deleted`); `--no-cleanup` and `--conversation-id` keep correctly. **The full synthetic event sequence (r19 item 2) did NOT open the menu** — synthetic events, even the full pointer/mouse sequence, don't trigger the Radix menu. Next step (round 20): a trusted CDP mouse click (`dispatchTrustedClick`) on the menu button, which requires splitting the delete flow into phases (find button → return rect → trusted click from driver → re-evaluate to poll menu). **(4) Gemini fan-out probe — inner reason retrieved: `task_mode_placeholder_not_confirmed`.** 3 fan-out runs: 1 failed, 2 passed; single provider also failed (5982 ms) → NOT fan-out related. Inner reason from broker persisted record (`turns/results/22253ed1-….json`): `message: "Gemini task mode could not be selected: task_mode_placeholder_not_confirmed"`, `geminiMode: {applied:false, already:null, mode:"task", step:"requested", typedBeforeClick:null, placeholderVerified:false, placeholder:null}`. Failing-tab DOM probe: the segment button EXISTS (`gem-segmented-button[data-value="40"] button[aria-pressed]` → true), `data-value="40"` (Task) has `aria-pressed=true` (already Task at probe time), but the composer's `data-placeholder` is **null**; `document.visibilityState="hidden"`, `document.hasFocus()=false`. So the toggle DID flip `aria-pressed` to Task, but the placeholder never became "Describe a task" / "描述任务" within the 5 s placeholder timeout — the placeholder confirmation is too strict (it demands a placeholder text that the page doesn't render, at least not in a background/hidden tab). Fix (round 20): accept the `aria-pressed` flip as the primary evidence; treat the placeholder as secondary (record `placeholderVerified:false` but don't fail the toggle when `aria-pressed` is correct). Round 20 to address: (1) post-submit attachment confirmation false negative (ellipsis-tolerant matching + diagnostics); (2) ChatGPT delete trusted CDP click (split delete flow into phases); (3) Gemini placeholder confirmation leniency.

**Round 20 (2026-11-28, base `5d03b72` → code HEAD `11afeea`, 1 code commit; suite 1037 tests, 1035 pass, 1 fail pre-existing Linux-only `cdp-stage.test.js:107`, 1 skipped; `npm run check` green; bundle `wfa-muse-a9fae08.bundle`).** Three items. 1. **Post-submit attachment confirmation false negative — the round-19 partial-pass root cause, now fixed in code** (`chatgpt.js` `buildAttachmentPostSubmitVerifyJs` + shared matcher; `driver.js` `confirmAttachmentsPostSubmit` passthrough). Root cause (round-19 live evidence): the file IS in the conversation (chip `wt-m-3be9809993d360a.txt` visible in the screenshot, prompt submitted), but the post-submit check used bare `text.includes(fullName)` on the rendered user turn, which truncates the 24-char archive name with middle ellipsis — the r13 ellipsis-tolerant matcher was only ever applied to the pre-submit chip check. New shared `attachmentNameMatchJs` (`chatgpt.js:129`, same semantics as `gemini.js`: full name → stem + extension tag → middle-ellipsis `prefix...suffix` with both affixes matching) is now inlined by both `buildAttachmentVerifyJs` (which previously used bare `includes`) and `buildAttachmentPostSubmitVerifyJs`, so the two checks cannot drift apart. The post-submit return adds `turnTextPreview` (first 300 chars of the latest user turn) and per-file `matched`; `confirmAttachmentsPostSubmit` passes `turnTextPreview` through on both the success and failure paths (`driver.js:1256,1271`); `cdp-engine.js` already writes the whole `attachmentPostSubmit` object into evidence on both paths, so no engine change was needed. Timeout stays 10 s, failure stays fail-closed (`SUBMITTED_WITH_UNVERIFIED_ATTACHMENT`, never auto-resent). Tests: new `tests/r20-post-submit-attach-verify.test.js` (10 tests: r19 long name middle-ellipsis confirms, TXT-tag truncation confirms, full name confirms, truly-no-attachment stays unconfirmed, same-stem different-suffix/extension does not confirm, diagnostic preview exists and is 300 chars, chip shares the same matcher, driver end-to-end passthrough success/failure, timeout stays `user_turn_not_rendered`); stash-verified (6/10 red without the change). The 「分析出错」 on the ChatGPT page (2.5 MB concatenated text file) is a ChatGPT-side analysis failure, NOT a wfa bug — no code change addresses it; round-20 verification runs a small-file code-task control (33-byte D3 token `.txt`) to tell size/content from transient/format. 2. **ChatGPT delete — trusted CDP mouse click, two-phase split** (`chatgpt.js` restructure + `cdp-cleanup.js` `del` orchestration + `driver.js` re-export). Root cause (round-19 live evidence): the full synthetic event sequence (r19 item 2) did NOT open the menu — synthetic events, even the full pointer/mouse sequence, don't trigger the Radix menu; the submit path already proved trusted clicks work (round 15). New adapter functions: `buildDeleteMenuButtonJs(targetUrl)` (:814, phase 1 — reuses the existing menu-button lookup verbatim: container, labels, hover fallback, fail-closed guardrails; returns the button's rect (centre) + button info + a per-round token, and NEVER clicks) and `buildDeleteMenuPollJs(targetUrl, preClickMenuToken, menuButton)` (:860, phase 2 — the existing poll-from-visible-menu logic verbatim: r18 5 s poll, error distinction, `delete_menu_item_not_found` with item list, delete-item click, confirm dialog, verification; delete-item and confirm clicks still use JS `.click()`, which has always worked once the menu is open). `del` (`cdp-cleanup.js:74-172`) drives phase 1 → `randomPointInRect` → `driver.dispatchTrustedClick` (same Bezier trajectory + `randomApproachStart` + `WFA_MOUSE_TRAJECTORY` switch as the submit path) → phase 2. Cross-evaluate stale-menu exclusion: the old `preVisibleMenus` Set cannot cross two evaluates, so phase 1 stamps already-visible menus with a per-round token via an expando property `__wfaPreClickMenuToken` (a data attribute was tried first and broke the r18 stale-menu test in fake DOM, which lacks `setAttribute`); phase 2 excludes stamped menus. Fallbacks (all in comments + tests): no two-phase functions on the adapter (Gemini/Claude keep the existing single-evaluate path), trusted-click dispatch throws, phase-1 evaluate throws, or degenerate rect → fall back to the old single-evaluate path; phase 1 reporting button-not-found returns that reason directly (the old path's identical lookup would fail the same way); phase-2 evaluate throwing after the trusted click landed reports failure and does NOT re-run the old path (a second click could toggle the just-opened menu closed, outcome unknown). `driver.js` re-exports `dispatchTrustedClick` from `humanize.js` (:21) — it was only imported for internal use, so the injected driver could not reach it (caught by tests; an initially dropped `createDensityLimiter` import was also caught by tests). Tests: new `tests/r20-chatgpt-delete-trusted-click.test.js` (18 tests: phase 1 returns rect/info/token without clicking, stamping, button-not-found/target-mismatch keep old reasons; phase 2 completes a delete with the menu open without touching the button, token-excluded stale menus, no-token fail-closed, menu-never-opens still `delete_menu_not_opened` with phase-1 button info in diagnostics; `del` end-to-end with real adapter JS + fake DOM and a mock trusted click opening the menu, click point exactly the rect centre, stale-menu end-to-end, trusted-click-throws fallback, token passthrough, phase-1-failure direct return, degenerate-rect fallback, no-two-phase-adapter old path, no-`dispatchTrustedClick` driver old path, phase-2-failure passthrough); r14–r19 delete tests 28/28 pass. Stash-verified (16/18 red without the change; the 2 passing are the fallback-path tests, which pass by design on old code). 3. **Gemini Task mode placeholder demoted to secondary evidence** (`gemini.js` `buildTaskModeJs` only; `applyGeminiMode` untouched). Root cause (round-19 live evidence, inner reason retrieved): `task_mode_placeholder_not_confirmed` — the toggle DID flip `aria-pressed` to Task (`data-value="40"` `aria-pressed=true` at probe time) but the placeholder never became "Describe a task" / "描述任务" within 5 s (composer `data-placeholder` is **null** — the page doesn't render a placeholder at all, at least in a background/hidden tab). The placeholder poll still runs its full 5 s bound (not lengthened, not shortened) and still returns `placeholderVerified:true` when the placeholder appears; on timeout it now re-checks `aria-pressed` — already the target mode → success (`success:true`, `step` `"already"`/`"clicked"` per existing semantics, `mode` the target mode, `placeholderVerified:false`, `placeholder` the actually-seen value or null); `aria-pressed` not flipped → still fails (`task_mode_not_confirmed`). `task_mode_placeholder_not_confirmed` no longer occurs as a return value in `src/` (only in comments as history). `success:true + placeholderVerified:false` means "mode switched, placeholder unseen", strictly distinct from "mode not switched" (`success:false`). `cdp-engine.js` comment at :290 updated by the coordinator to match (toggle verifies aria-pressed primarily, placeholder secondarily); `applyGeminiMode`'s mode-mismatch check unchanged (verified: it only checks `toggle.success` and the final mode, so a `placeholderVerified:false` success passes through). Tests: new `tests/r20-gemini-mode-placeholder.test.js` (8 tests: clicked + placeholder always null → success `placeholderVerified:false`; already + null → success without click; placeholder normal → `placeholderVerified:true`; placeholder stuck on wrong text ("Ask Gemini") → success with the value recorded; `aria-pressed` never flips → still `task_mode_not_confirmed`; switch back to chat → success; already on chat → success; `applyGeminiMode` passes a `placeholderVerified:false` success through with no engine change). 4 pre-existing tests in `tests/adapters-f1-f5.test.js` asserted the old behaviour (placeholder timeout fails) and were updated to the new behaviour (marked R20); the 5 Gemini-mode test files now total 72/72 (baseline 64 + new 8). Stash-verified (3/8 red without the change — the three "placeholder times out but aria-pressed correct still succeeds" cases). One mid-round suite interference noted (not a product issue): a full-suite run showed 19 failures while the item-2 executor had `driver.js` in a half-finished state (`createDensityLimiter is not defined`, import temporarily removed); after its fix the suite returned to the single pre-existing failure. ACK false-negative fix is still NOT in this round (no false-negative diagnostics yet).

**Live verification of `a9fae08` (2026-11-28, report pasted in chat): item 1 PASS (one flake); item 2 FAIL; item 3 SPLIT (single-provider FAIL, fan-out PASS); item 4 PASS.** **(1) Full suite PASS with one flake** — first run 1036/1037 (1 fail: `tests/broker-turn-fields-f1-f4.test.js:102` "F1+F4: POST /turns without geminiMode/downloadDir keeps the old defaults", `INVALID_ARGUMENT`, stack top `src/broker/client.js:382`); second run 1037/1037 all pass; single-file runs pass (6/6, 75/75). Looks like a test-ordering/shared-state flake, needs investigation in round 21. **(2) ChatGPT `--code-task` FAIL — `user_turn_not_rendered`, `userTurns=0`.** Tool reports `SUBMITTED_WITH_UNVERIFIED_ATTACHMENT` (elapsed 35942 ms); inner `{"confirmed":false,"reason":"user_turn_not_rendered","userTurns":0,"baselineUserTurns":0,"matched":[false],"fileNames":["wt-m-e8defdc8c3ba108.txt"],"turnTextPreview":""}`. **Not a filename-matching problem — zero user turns counted.** Page probe (CDP read-only): chip exists (`span.truncate` text `wt-m-e8defdc8c3ba108.txt`), text exists (page contains `R20_CODETASK`); structure counts: `[data-testid^="conversation-turn"]`=0, `article`=0, `[data-message-author-role]`=0, `[data-turn]`=0; only 3 `[data-testid]` on the whole page. **The actual user message container is `div.group/user-message`** (chip ancestor chain: `span.truncate` → `span.flex` → `span.group/resource-card` → `div.group/user-message`). **Root cause: ChatGPT changed its conversation DOM structure** — user messages are now `div.group/user-message`, NOT `article[data-message-author-role="user"]`; the page has ZERO `<article>` elements. The post-submit verification (`buildAttachmentPostSubmitVerifyJs`, `chatgpt.js:217`) counts ONLY `article[data-message-author-role="user"]`, so it finds 0 turns. The r20 ellipsis fix never got a chance to run (no turns to match against). Fix (round 21): update the ChatGPT turn selectors to the new DOM (`div.group/user-message` for user turns, with the `article` selector as fallback for the old DOM; same for `buildReadStateJs` user-turn counting). The assistant-turn container was NOT captured by the probe — the round-21 task book must ask the verifier to capture it (the likely pattern is `div.group/assistant-message`, but that is UNVERIFIED and must not be hard-coded without live evidence). **Provider side (good news):** the page first showed 「分析出错」, then completed the analysis and gave a full answer — restored 195 files, file count check passed, no patch for `git apply --check`; `npm test` 1035 PASS / 1 FAIL / 1 SKIP (failure is `cdp-stage.test.js:107`, judged a Linux case-sensitivity path issue); `npm run check` PASS. So the code package DOES verify on ChatGPT when the analysis runs; the tool just couldn't confirm the attachment (and didn't read the provider's answer, having returned at 35.9 s). **Small-file control (33 bytes): NOT completed** — turn stuck in `state=running`, tab shows `ERR_CONNECTION_TIMED_OUT` (chatgpt.com response timed out); after 15 min the operator aborted. At the same time `fetch('https://chatgpt.com/backend-api/me')` from inside Chrome returned 200 (browser network OK); PowerShell direct to `https://chatgpt.com/` timed out in 25 s. Not a product-behaviour judgment (a connectivity incident, not a wfa bug). **(3) ChatGPT delete SPLIT — single provider 2/2 FAIL, fan-out 2/2 PASS.** Single-provider one-off #1 `delete_menu_not_opened` (20207 ms, `clickMechanism=trusted`); #2 same (50552 ms); fan-out #1 ChatGPT `completed` 21251 ms `cleanup.status=deleted`; fan-out #2 same (20780 ms, `deleted`); `--no-cleanup` and `--conversation-id` keep correctly. All four on the same broker, same Chrome, 50–60 s apart. **The trusted-click two-phase flow works in fan-out but fails in one-off.** The code path is identical (`del` + two-phase trusted click), so the difference is in the tab/page state, not the delete logic. Key code fact: `del` NEVER activates the tab (`activateTab` is never called in `cdp-cleanup.js`/`cdp-engine.js`); `openTab` creates the target with `background: true`, so the delete tab stays in the background (focus emulation only). Candidates for round 21: (a) the delete tab needs to be activated to the foreground before the trusted click (the fan-out tab may happen to be foreground/active while the one-off tab is not); (b) the page/sidebar needs more time to settle before the click (the one-off delete runs immediately after the turn, in a freshly navigated tab); (c) the button rect captured in phase 1 is stale by the time the Bezier mouse move completes (sidebar still shifting). Round 21 to: activate the delete tab to the foreground before the trusted click (best-effort, using the existing `activateTab` helper), and record the tab's `visibilityState`/`hasFocus()` at delete time so the next verification can confirm or refute the foreground hypothesis. **(4) Gemini Task PASS** — single provider + fan-out (1 single + 2 fan-out) all `completed`, `placeholderVerified=true`, no `gemini_mode_failed`. The r20 placeholder leniency wasn't exercised (placeholder DID render), but the mode path is green. Round 21 to address: (1) ChatGPT turn selectors for the new DOM (`div.group/user-message`); (2) delete tab foreground activation + diagnostics; (3) the `broker-turn-fields-f1-f4.test.js:102` flake investigation.

**Round 21 (2026-11-28, base `6c96f2e` → code HEAD `d0ec48b`, 1 code commit; suite 1064 tests, 1062 pass, 1 fail pre-existing Linux-only `cdp-stage.test.js:107`, 1 skipped; `npm run check` green; bundle `wfa-muse-f863275.bundle`).** Three items. 1. **ChatGPT turn selectors for the new DOM** (`chatgpt.js` +102/−10). Root cause (round-20 live evidence): ChatGPT changed its conversation DOM — user messages are `div.group/user-message`, page has ZERO `<article>` elements; the post-submit check counted only `article[data-message-author-role="user"]`, so `userTurns=0` (`user_turn_not_rendered`) and the r20 ellipsis fix never ran. `buildAttachmentPostSubmitVerifyJs` now queries `div[class~="group/user-message"]` first (class name contains a slash, so the attribute-token selector `[class~=...]` is required, not a class selector), falling back to `article` when empty; r20 ellipsis-tolerant matching and text reading unchanged. `buildReadStateJs` keeps h4 priority, then group, then article for user turns. Assistant container is UNCONFIRMED (the r20 probe captured only the user container) — no guessed class is hard-coded (`div.group/assistant-message` is explicitly not used); instead a shared `assistantSiblingFallbackJs(target)` helper takes the last non-user, non-empty-text sibling after the last user-message div (used by both `buildAnswerTextJs` and `buildReadStateJs`, so the two cannot drift), running only when h4 and article both yield nothing; `buildReadStateJs` also counts such siblings (deduplicated via Set) when both selectors are 0. Honest boundary (in comments): the fallback can mistake date separators / banners for answers, so it must be replaced by a real selector once the verifier captures the assistant container class. Tests: new `tests/r21-chatgpt-turn-selectors.test.js` (15: new-DOM confirm + match, new-DOM ellipsis-truncated match, old-DOM article confirm, new-DOM preferred when both exist, neither → `user_turn_not_rendered`, driver-layer new-DOM confirm / empty-DOM `user_turn_not_rendered`, readState new-DOM 2/2 count + text, dedup, empty-sibling skip, old-DOM article, h4 priority unchanged, empty page all-zero, answerText new/old/neither); 256/256 with 13 related files; stash-verified (8 new-DOM tests red without the change, 7 old-DOM/empty tests green). 2. **ChatGPT delete — foreground activation + tab-state diagnostics** (`cdp-cleanup.js` + `chatgpt.js` phase 1 + `conversation-store.js` bulk passthrough). Root cause hypothesis (round-20 live evidence): single-provider 2/2 FAIL, fan-out 2/2 PASS on the identical code path, so the difference is tab/page state — `del` never activated the tab and `openTab` creates it with `background: true`, so the delete tab stays in the background. `del` now best-effort activates the tab once before the trusted click (`driver.activateTab(cdp, tab.targetId)`, `Target.activateTarget`, default 15 s timeout; swallowed on failure, never a delete failure; drivers without `activateTab` skip it — same shape as the existing driver.js call sites). Phase 1 (`buildDeleteMenuButtonJs`) defensively reads `document.visibilityState` / `document.hasFocus()` before the click and returns them on success and on `eval_error` (early returns from the shared fragment — target mismatch / link not found / button not found — do not carry them, by design: the task said not to touch the shared fragment; the key path phase-1 success → click → phase-2 `delete_menu_not_opened` is fully diagnosed). `del` merges the phase-1 tab state into every failure's diagnostics (a value's own tab state wins, otherwise the phase-1 capture is reused; no new diagnostics key when there is no tab state, r18 behaviour preserved). Coordinator integration: the bulk path `cleanupCreatedConversations` (`conversation-store.js:474`) dropped diagnostics from its `failed` entries and `onResult` entries even though the one-off path already passed them through — now passed through when present (no new key when absent), with a new test in `tests/pacing-cleanup-f6-f7-f9.test.js` (failed entry + onResult entry carry diagnostics; the existing partial test asserts the bare shape without diagnostics). Tests: new `tests/r21-chatgpt-delete-activate.test.js` (9: activation order phase 1 → activate → click → phase 2 exactly once with `(cdp, "tab-1")`, activation failure still completes the delete, driver without activateTab still deletes, phase-2 `delete_menu_not_opened` diagnostics carry `visibilityState:"hidden"` / `hasFocus:false` + `waitedMs`, button-not-found with tab state passes through without activation/click, phase-2 evaluate failure passes through, no tab state adds no key); 58/58 with r14–r20 delete files, 65/65 adjacent files; stash-verified via a pristine worktree (7 red / 2 green by design — the two green are the守恒 tests that pass on old code too). 3. **Flake `broker-turn-fields-f1-f4.test.js:102` — ROOT CAUSE FOUND and fixed (product code, not a test-ordering issue).** `isInstanceAlive` (`src/broker/lifecycle.js:83`) gave a live broker only two `/status` attempts with a 300 ms + 600 ms = 900 ms budget; under full-suite parallel load a loopback `/status` round trip was observed at 900–1210 ms and twice exceeded the whole budget, so `discoverBroker` returned null and the next `request()` threw `INVALID_ARGUMENT` (`client.js:382`) for a broker that was alive and listening. Excluded: test-ordering/shared state (the test uses a fresh `mkdtemp` home, fresh broker, unique `requestId`; the server-side `createTurn` validation is a pure function of a payload that is always valid). Reproduced directly with a stress script (`/tmp/r21-stress-discover.mjs`): 8 CPU-loaded + 12 workers × 150 iterations (1800 samples) → 2 `DISCOVER_NULL` at 1093/1040 ms on old code; 0 null after the fix (max discover latency 1917 ms, inside the new budget). Fix: probe budget `[300, 600]` → `[1000, 2000]` (dead pid still returns false immediately; non-200 fast path kept; worst case only delays the "pid alive but HTTP unresponsive" verdict to ~3 s). Tests: new `tests/r21-broker-alive-slow-status.test.js` (2: slow `/status` — first 500 ms / second 1200 ms, and both 1200 ms — must return true); `tests/broker.test.js:399` retry test delay 450 ms → 1200 ms (still exercises the retry branch under the new 1000 ms first budget); 32/32 with the broker files, 99/99 across 8 broker files; stash-verified (0/2 on old code). Three serial full-suite runs after the fix: 1063/1061/1/1 each time (the extra tests are the other r21 agents' new files + this item's 2), target test passing (26/32/23 ms). This also explains the previously unexplained `broker.test.js` "8 concurrent turns → INVALID_ARGUMENT" watch item (same signature, previously mis-attributed to the D13 lock rename). ACK false-negative fix is still NOT in this round (no false-negative diagnostics yet).

**Live verification of `f863275` (2026-11-28, report pasted in chat): item 1 PASS; item 2 PASS (tool side); item 3 FAIL; item 4 PASS.** **(1) Full suite PASS — 1064/1064, 0 fail, 0 skipped, fully green on Windows** (fifth consecutive fully-green suite; 288.7 s). The r20 flake `broker-turn-fields-f1-f4.test.js:102` did NOT reappear. **(2) ChatGPT `--code-task` PASS (tool side) — the turn-selector fix WORKS.** `status=completed`, `elapsedMs=368943` (6 min 09 s), `text` 574 chars; `attachmentPostSubmit: {confirmed:true, userTurns:2, matched:[true], fileNames:["wt-m-092c3f85e258830.txt"], turnTextPreview:"R21_CODETASK: Verify this repository bundle. ..."}` (real user-message text). Same page: `div[class~="group/user-message"]`=2, `article`=0. Provider side: recovered 198 files from the attachment (no network clone, no unzip); `npm run check` PASS; `npm test` truncated by the provider's 300 s execution limit (first run 406 items ok, 0 fail; `--test-force-exit` and `--test-concurrency=1 --test-force-exit` also timed out, serial 208 items ok, 0 fail); `git apply --check` N/A (no patch). Provider's own conclusion: "files restored, syntax check passed, but full tests not yet verified, cannot mark fully green". **Assistant message container — real class captured (task-book request fulfilled).** Walking up 8 levels from the answer text block (CDP probe, not guessed): (1) `div.DilRenderer-temL23 DilResponseRoot-fdCmoC Reveal-eHl_0F`; (2) `div.relative PortalBoundary-TFj9W2 Renderer-ojZscX`; (3) `div.[--entity-prose-inset:0px]`; (4) `div.my-4 first:mt-0 last:mb-0 empty:hidden`; (5) `div.MarkdownRoot-rZKhxa [&>*:first-child]:mt-0 …`; (6) `div.group flex min-w-0 flex-col`; (7) `div` (empty class); (8) `div` (empty class). No `data-testid`, `role`, or `data-message-author-role` on that chain; only 3 `[data-testid]` on the whole page. **The assistant container has NO clean stable selector** — no `data-testid`/`role`/`group/assistant-message` class; the distinctive classes (`DilResponseRoot-fdCmoC`, `DilRenderer-temL23`) carry hashed build suffixes that may change between ChatGPT builds. The r21 sibling fallback stands; do NOT hard-code a hashed class. **(3) ChatGPT delete FAIL — 1/5 `deleted`, 4/5 `delete_menu_not_opened`.** Five calls with cleanup (55 s apart, same broker, same Chrome): `--code-task` cleanup `delete_menu_not_opened`; one-off #1 (17.8 s) same; one-off #2 (16.8 s) **`deleted`**; fan-out #1 (15.9 s) same; fan-out #2 (16.7 s) same. Failure diagnostics (all four identical): `{"detail":"按钮已点击但无可见菜单","menuButton":{"tag":"BUTTON","ariaLabel":"聊天操作","text":""},"waitedMs":5000,"visibilityState":"visible","hasFocus":true}`. **The r20 "tab in background" hypothesis is REFUTED** — every failure sample has `visibilityState=visible`, `hasFocus=true`: the tab IS in the foreground with focus at delete time. And r20's split (single-provider 0/2, fan-out 2/2) has flipped: r21 single-provider 1/2, fan-out 0/2. **Both call shapes have seen success and failure — not a stable branch difference; the failure is intermittent (~1/3 success across r20+r21).** The button is found, the trusted click is dispatched, the tab is foreground + focused, but the menu doesn't open 4/5 times. Most likely remaining cause: a **timing/hydration race** — the delete runs immediately after `Page.navigate` returns (navigation initiated, not page loaded/hydrated); the button is rendered (found by phase 1) but its React event handlers may not be attached yet (hydration gap), OR the layout is still shifting (rect stale by the time the Bezier mouse move completes). Round 22: wait for the button's rect to be stable before phase 1 (poll until stable over two consecutive reads, bounded), and record timing/rect-stability diagnostics to confirm or refute the race. Leftover sessions from failed cleanups: `/c/6b09f1a6-…`, `/c/6b09f3c5-…`, `/c/6b09f4a8-…`, `/c/6b09f52d-…`. The single `deleted` sample (one-off #2) left no extra timing/state data; menu-open latency was not measured. **(4) Gemini Task PASS** — single provider + 2 fan-out all `completed` + `deleted`, `placeholderVerified=true`, no `gemini_mode_failed`. Round 22 to address: (1) delete settle-wait + diagnostics; (2) the provider-side `npm test` 300 s truncation — task book to accept a smaller scope (see below). **Provider-side `npm test` scope decision (user asked 2026-11-28, answered in the round-22 reply): YES, give a smaller scope in the task book.** The provider's 300 s execution limit cannot fit the full suite (~290 s locally, slower in the provider env). The full suite is already the authoritative local Windows run (1064/1064). The provider-side check becomes: `npm run check` PASS + `npm test` on a bounded subset (or a partial run with 0 failures in the completed portion counts as PASS for the provider-side check). Do NOT change `buildCodeTaskInstructions` to ask for less — the provider still attempts the full suite; only the task book's acceptance criterion is narrowed.

**Round 22 (2026-11-28, base `7fba60b` → code HEAD `b329031`, 1 code commit; suite 1076 tests, 1074 pass, 1 fail pre-existing Linux-only `cdp-stage.test.js:107`, 1 skipped; `npm run check` green; bundle `wfa-muse-b32a0d7.bundle` — bundle name to be corrected to the docs HEAD by the follow-up fix commit).** Two items. 1. **ChatGPT delete — settle wait + diagnostics** (`cdp-cleanup.js` `del` + `chatgpt.js` `buildDeleteButtonRectJs`). Root cause (most likely, still unproven): a **timing/hydration race** — the delete runs immediately after `Page.navigate` returns (navigation initiated, not page loaded/hydrated); the button is rendered (phase 1 finds it) but its React event handlers may not be attached yet (hydration gap), OR the layout is still shifting (rect stale by the time the Bezier mouse move completes). Round-21 live evidence: 1/5 `deleted`, 4/5 `delete_menu_not_opened`, all failures `visibilityState=visible`, `hasFocus=true` — the r20 "tab in background" hypothesis is refuted, and the failure is intermittent (~1/3 success across r20+r21, both call shapes have seen success and failure). `del` now waits for the menu button's rect to be stable after opening/navigating the delete tab and before phase 1: new adapter function `buildDeleteButtonRectJs(targetUrl)` (`chatgpt.js:957-1005`) reuses the phase-1 lookup fragments (`deleteMenuButtonLookupHeadJs` / `deleteMenuButtonLookupBodyJs`) and returns only `{success, rect}` — no stamping (no `deletePreClickMenuStampJs`, so it cannot stamp a visible menu with a token phase 1 doesn't know), no clicking; the lookup timeouts in `deleteMenuButtonLookupBodyJs` are now parameterised (`{linkTimeoutMs=10000, buttonTimeoutMs=4000}`, defaults unchanged) so the probe can use 500/500 ms waits — a probe reusing the original hard-coded 10 s + 4 s waits could take 14 s and blow the 5 s settle budget; phase 1 passes no arguments, and its generated JS was verified byte-identical to before. `del` (`cdp-cleanup.js:38-45` constants `SETTLE_TIMEOUT_MS=5000`, `SETTLE_INTERVAL_MS=500`, `SETTLE_MAX_READS=11`; settle loop `:188-238`) polls the probe until two consecutive reads 500 ms apart return the same rect (x/y/width/height), bounded at 5 s; timeout or probe errors fall through to phase 1 unchanged — the settle never blocks the delete. Order: navigate → settle → phase 1 → activate (r21) → trusted click → phase 2. Two-phase flow, fallback paths, guardrails, error distinction, r21 activation untouched; Gemini/Claude legacy path untouched; adapters without `buildDeleteButtonRectJs` skip the settle. Failure diagnostics carry `diagnostics.settle = {settleMs (from navigation), settled, rectChanged, lastRect, phase1Rect (when phase 1 captured a rect)}` — minted only when the settle observed at least one rect, otherwise no key (r18/r21 "no diagnostics when no signal" behaviour preserved); merged via `settleDiagnostics()` the same way as `phase1TabState`, including on the phase-2 evaluate-throws branch. Reading the diagnostics next round: still failing with `rectChanged=true` means the layout is still moving; stable rect + still failing excludes layout and points at hydration. Tests: new `tests/r22-chatgpt-delete-settle.test.js` (12: probe returns rect / doesn't click / doesn't stamp visible menus; button-not-found and target-mismatch reasons; probe short waits vs phase-1 long waits; `del` call order openTab → settle×2 → phase1 → activate → click → phase2; rect changes → keep polling until stable (3 reads); settle timeout (11 reads) → still enters phase 1 and succeeds; probe throws → delete not blocked; phase-2 failure with stable rect carries settle diagnostics (`settled:true, rectChanged:false`); phase-2 failure with moving rect carries `settled:false, rectChanged:true, lastRect`; settle never seeing the button → failure carries no diagnostics key; adapter without probe function skips settle). Delete-related files 111/111; `tests/r20-chatgpt-delete-trusted-click.test.js` and `tests/r21-chatgpt-delete-activate.test.js` needed minimal mock updates (the scripted mocks assert exact evaluate-call sequences, and the settle adds probe calls before phase 1 — mock gains a `"settle probe"` classification defaulting to a stable rect; "button never exists" scenarios pass `settle: null`; all original result assertions unchanged, and the guarded behaviours — activate exactly once, tab-state merge, no-key-when-no-signal — are unchanged). Stash-verified (20/39 red without the `src/` change: 12 r22 + 8 updated r20/r21 expectations). 2. **Provider-side `npm test` scope adjustment (docs only, no code change).** The provider's 300 s execution limit cannot fit the full suite (~290 s locally, slower in the provider env): r21 truncated twice (406 items ok, 0 fail; serial 208 items ok, 0 fail). The full suite is already the authoritative local Windows run (1064/1064). Task-book acceptance for ChatGPT `--code-task` is now: `npm run check` must PASS; provider `npm test` truncated by the 300 s limit with 0 failures in the completed portion counts as provider-side PASS (evidence: number of completed items + 0 fail must be pasted back); any `npm test` failure is a FAIL with the failing items pasted back. `buildCodeTaskInstructions` is NOT changed — the provider still attempts the full suite; only the task book's acceptance criterion is narrowed. Recorded in task book §6.16 and here. **Assistant container evidence (r21 probe, recorded here per the round-22 brief; no code change).** Walking up 8 levels from the answer text block: (1) `div.DilRenderer-temL23 DilResponseRoot-fdCmoC Reveal-eHl_0F`; (2) `div.relative PortalBoundary-TFj9W2 Renderer-ojZscX`; (3) `div.[--entity-prose-inset:0px]`; (4) `div.my-4 first:mt-0 last:mb-0 empty:hidden`; (5) `div.MarkdownRoot-rZKhxa [&>*:first-child]:mt-0 …`; (6) `div.group flex min-w-0 flex-col`; (7) `div` (empty class); (8) `div` (empty class). No `data-testid`, `role`, or `data-message-author-role` on that chain. **The assistant container has NO clean stable selector** — the distinctive classes (`DilResponseRoot-fdCmoC`, `DilRenderer-temL23`) carry hashed build suffixes that may change between ChatGPT builds. The r21 sibling fallback (`assistantSiblingFallbackJs`) stands; do NOT hard-code a hashed class. ACK false-negative fix is still NOT in this round (no false-negative diagnostics yet).

**Live verification of `b32a0d7` (2026-11-28, report pasted in chat): ALL FOUR ITEMS PASS — first fully-green round since the delete issue started.** **(1) Full suite PASS — 1076/1076, 0 fail, 0 skipped, fully green on Windows** (sixth consecutive fully-green suite; 294.2 s). **(2) ChatGPT delete PASS — the settle wait FIXED it.** One-off 2/2 `deleted` (16.5 s, 17.9 s), fan-out 2/2 `deleted` (ChatGPT 15.5 s / 16.6 s, Gemini 23.8 s / 23.9 s); **no `delete_menu_not_opened` this round**. Compared to r21 (same conditions: individual asks + 55 s intervals, 4/5 failed), r22 is 4/4 success. The settle wait (wait for the button rect to stabilize before phase 1) is the fix — the hydration/layout-settle race hypothesis is now supported by the outcome (though the failure path was not exercised, so the settle diagnostics themselves have no samples). **No `diagnostics.settle` samples were produced** (the failure branch was not triggered). **(3) ChatGPT `--code-task` PASS.** `status=completed`, `elapsedMs=282058` (4 min 42 s), `cleanup=deleted`; `attachmentPostSubmit: {confirmed:true, userTurns:2, matched:[true]}`; other evidence: `{userTurns:1, answerTurns:1, answerChars:1005, stopVisible:false, editorEmpty:true, pageError:null, lastProgressAgoMs:4135, stopVisibleForMs:0, stopSignalDegraded:false, replacedChars:0, clickMechanism:"trusted"}`. Provider side (per the §6.16 new acceptance criterion): recovered 199 files, baseline `b32a0d70b20e`, Node v22.16.0 / npm 10.9.2, Linux; `npm run check` PASS; **`npm test` ran the FULL suite this time** (1076 total / 1074 pass / 1 fail / 1 skip, 99,688.59 ms, exit 1) — the only failure is `cdp-stage.test.js:107` (known Linux-only; the provider's own attribution matches: `src/stage.js:114` only folds case on Windows). So the provider's environment DID fit the full suite this time (99.7 s, well under 300 s); the r21 truncation was likely environmental slowness that day. No patch, `git apply --check` N/A, no source files modified. **(4) Gemini Task PASS** — single provider + 2 fan-out all `completed` + `deleted`, `placeholderVerified=true`, no `gemini_mode_failed`. **Explicitly NOT covered this round:** the delete failure path (`delete_menu_not_opened`) and its settle diagnostics (4/4 success, failure branch not triggered); retention modes (`--no-cleanup`, `--conversation-id`) — the r22 task book did not list them, not run. **Round 23 is a verification-only round (no code changes)** targeting the same HEAD `b32a0d7` (bundle already in hand, no new bundle). Task book §6.17 covers: full suite; delete (one-off 2× + fan-out 2× + retention modes + a bounded extra attempt for settle samples — see below); code-task (same acceptance criterion); Gemini. **Settle-diagnostics minimal reproduction (user asked 2026-11-28, answered in the round-23 reply):** run the standard delete verification first (2 one-off + 2 fan-out); if all 4 succeed, run up to 4 ADDITIONAL one-off deletes (same 55 s spacing), for a total of 8 delete attempts; if any fails, record the full `cleanup.diagnostics` including `diagnostics.settle` — that is the sample. If all 8 succeed, STOP — do NOT run more deletes, do NOT throttle the browser, do NOT artificially degrade. Record "delete failure path: 未触发 (8/8 deleted)". The settle diagnostics are a diagnostic aid, not a feature needing live verification; their absence on a green round is expected and acceptable, because the fix's purpose is to PREVENT failures and a failure not occurring is the expected outcome.

**Live verification of `b32a0d7` — round 23 confirmation round (2026-11-28, report pasted in chat): ALL FIVE ITEMS PASS (with one natural failure sample captured).** **(1) Full suite PASS — 1076/1076, 0 fail, 0 skipped, fully green on Windows** (seventh consecutive fully-green suite; 291.4 s). **(2) ChatGPT delete PASS — standard 4× all `deleted`** (one-off 16.1 s / 16.7 s, fan-out ChatGPT 16.2 s / 16.1 s, Gemini 23.6 s / 21.5 s); retention modes `--no-cleanup` and `--conversation-id r23-named` each 1×, both retained correctly (r22 gap closed). **(3) Settle-diagnostics bounded attempt — NOT triggered in the 8 attempts** (4 additional one-off deletes, all `deleted`; 8/8 success, stopped per task book, no throttling or degradation). **(4) ChatGPT `--code-task` PASS (per §6.16 criterion).** `status=completed`, `elapsedMs=189964` (3 min 10 s), `cleanup=deleted`; `attachmentPostSubmit: {confirmed:true, userTurns:2, matched:[true]}`. Provider side: recovered 199 files, baseline `b32a0d70b20e`, Node v22.16.0 / npm 10.9.2; `npm run check` PASS; `npm test` truncated twice (first 120 s limit, ≥406 items; second 360 s limit, 399 items, `PASS 399 / FAIL 0`, no final TAP summary) — 0 FAIL before truncation, so PASS per the §6.16 criterion; provider itself stated "cannot conclude full tests passed", recorded. `git apply --check` not run (no patch, archive is not a Git repo); no source files modified. **(5) Gemini Task PASS** — single provider `completed` 23.9 s + `deleted`; fan-out Gemini `completed` 24.0 s + `deleted`; no `gemini_mode_failed`. **The natural failure sample (item 5, `R23_FANOUT_3`, the 9th delete — NOT artificially constructed):** ChatGPT cleanup failed with `delete_menu_not_opened`, diagnostics `{"detail":"按钮已点击但无可见菜单","menuButton":{"tag":"BUTTON","ariaLabel":"聊天操作","text":""},"waitedMs":5000,"visibilityState":"visible","hasFocus":true,"settle":{"settleMs":1935,"settled":true,"rectChanged":false,"lastRect":{"x":304,"y":381.609375,"width":20,"height":20},"phase1Rect":{"x":304,"y":381.609375,"width":20,"height":20}}}`. **This is the FIRST settle-diagnostics sample on the failure path, and it EXCLUDES layout and foreground:** `settled=true`, `rectChanged=false`, `lastRect` == `phase1Rect` (identical), `visibilityState=visible`, `hasFocus=true`. The ask itself `completed` (17.1 s); same fan-out's Gemini `completed` + `deleted`. **Root-cause judgment (round 24): the button is rendered and stable but not yet interactive — a hydration/hover-state timing gap.** The settle wait guarantees layout stability, not React hydration: the button exists in the DOM (SSR-rendered) and its rect is stable, but its event handlers may not be attached yet, OR the button only becomes interactive after hover and the click arrives before React processes the hover state. Round 24 fix: hover + dwell before the trusted click (move the mouse to the button center via trusted move, wait ~500 ms for the hover state to apply, then dispatch the trusted click), and record `document.readyState` at phase 1 in the diagnostics to confirm/refute hydration in future failures. The delete-success path's "click-to-menu-open latency" was not measured (tool does not output that metric; only ask total time and settleMs). Round 24 to address: (1) delete hover+dwell + hydration diagnostic; task book §6.18.

**Round 24 (2026-11-28, base `41cd6ab` → code HEAD `fb960b4`, 1 code commit; suite 1093 tests, 1091 pass, 1 fail pre-existing Linux-only `cdp-stage.test.js:107`, 1 skipped; `npm run check` green; bundle `wfa-muse-c352005.bundle`).** One item. 1. **ChatGPT delete — hover + dwell + hydration diagnostic** (`cdp-cleanup.js` `del` + `chatgpt.js` phase 1 / new hover-check probe + `humanize.js` shared mouse move). Root cause (r23 live evidence, first settle-diagnostics sample on the failure path, `R23_FANOUT_3`): `delete_menu_not_opened` with `settle={settleMs:1935, settled:true, rectChanged:false, lastRect==phase1Rect}` on a `visibilityState=visible`, `hasFocus=true` tab — layout and foreground are both excluded, so the button is rendered and stable but **not yet interactive: a hydration / hover-state timing gap**. The settle wait guarantees layout stability, not React hydration: the button exists in the DOM (SSR-rendered) and its rect is stable, but its event handlers may not be attached yet, OR the button only becomes interactive after hover and the click arrives before React processes the hover state. `del` (`cdp-cleanup.js:54` constant `HOVER_DWELL_MS=500`; hover block `:320-360`) now, after phase 1 and the r21 tab activation and before the trusted click, moves the mouse to the button centre over the same Bezier path the click uses and dwells ~500 ms so the hover state can apply, then dispatches the trusted click. Order: navigate → settle (r22) → phase 1 → activate (r21) → hover + dwell → hover check → trusted click → phase 2. Hover uses the new shared `moveMouseTo` helper (`humanize.js:73`, the move half extracted from `dispatchTrustedClick`, `:107-118` now calls it then presses/releases — no second Bezier copy; `driver.js:23` re-exports it alongside `dispatchTrustedClick` so the injected driver can reach it). The click after a successful hover goes in place (`from: point`) instead of travelling away and back — a fresh approach would re-enter the button and the click could again land before React processes the hover state; without a hover (driver without `moveMouseTo`, or a throwing hover move) the click keeps the old Bezier approach from a random start point. A failed hover move is swallowed and never a delete failure; the dwell uses the injected `sleep`, like the settle wait. Hydration diagnostics: phase 1 now returns `document.readyState` (`loading` / `interactive` / `complete`, `chatgpt.js:933`) and the pre-hover `:hover` baseline (`:952-956`, `menuBtn.matches(":hover")`, null when the page has no `matches` — phase 1's catch return carries `readyState` + `hovered: null`, `:975`); new adapter probe `buildDeleteHoverCheckJs(targetUrl)` (`chatgpt.js:1040`) reuses the phase-1 lookup fragments with the probe's short 500/500 ms waits, never clicks, never stamps a menu, and returns `{success, readyState, hovered}` read after the hover + dwell and before the click. `del` merges them into failure diagnostics as `diagnostics.hydration` (`cdp-cleanup.js:153-166` `pickHydration` / `hydrationDiagnostics`, `:199-204` in `failResult`, `:396` on the phase-2 evaluate-throws branch — same only-when-real-values rule as `phase1TabState` / `settle`: nulls never mint the key; the hover check's `hovered` wins over phase 1's pre-hover baseline, and it fills `readyState` when phase 1 had none). Reading the diagnostics next round: still failing with `readyState=complete` + `hovered=true` excludes hydration and points at the click landing / occlusion instead; `hovered=false` after a hover + dwell says the hover never took effect. Two-phase flow, fallback paths, guardrails, error distinction, r21 activation and r22 settle untouched; Gemini/Claude legacy path untouched; drivers without `moveMouseTo` and adapters without `buildDeleteHoverCheckJs` keep the old order exactly. Tests: new `tests/r24-chatgpt-delete-hover.test.js` (17: `moveMouseTo` Bezier moves only / direct is a single mouseMoved / `dispatchTrustedClick` still moves then presses/releases; phase 1 returns `readyState` + `hovered` incl. hovered-true case; phase 1 without `readyState` / `matches` reports nulls; hover check returns `readyState` + `hovered`, never clicks/stamps, button-not-found and target-mismatch reasons, short waits; `del` call order openTab → settle×2 → phase1 → activate → hover → hovercheck → click → phase2 with sleeps `[500, 500]` (settle interval + dwell) and click `from == point`; throwing hover move still clicks (click keeps the old approach); throwing hover check never blocks the click; driver without `moveMouseTo` keeps the old order and sleeps `[500]`; adapter without the hover-check function hovers but skips the check; phase-2 failure carries `hydration={readyState:"complete", hovered:true}` + settle; phase-1 failure carries `hydration={readyState:"loading"}` with no `hovered` key; no hydration data anywhere mints no `hydration` key). Stash-verified (test file fails to load without the `src/` change — `moveMouseTo` export missing — so the new tests depend on the change; r20/r21/r22 + f13/f10 delete-related files 82/82 pass with it). ACK false-negative fix is still NOT in this round (no false-negative diagnostics yet).

**Live verification of `c352005` — round 24 (2026-11-28, report pasted in chat): ALL FOUR ITEMS PASS.** **(1) Full suite PASS — 1093/1093, 0 fail, 0 skipped, fully green on Windows** (eighth consecutive fully-green suite; 294.5 s). **(2) ChatGPT delete PASS — 6 delete calls all `deleted`** (one-off 18.2 s / 23.9 s, fan-out ChatGPT 16.7 s / 15.6 s, Gemini 25.2 s / 22.5 s); retention modes `--no-cleanup` and `--conversation-id r24-named` each 1×, both retained correctly. **No `delete_menu_not_opened` this round, so no `diagnostics.hydration` failure sample was produced** — the hover+dwell failure path was not triggered. **(3) ChatGPT `--code-task` PASS (per §6.16 criterion).** `status=completed`, `elapsedMs=342192` (5 min 42 s), `cleanup=deleted`; `attachmentPostSubmit: {confirmed:true, userTurns:2, matched:[true]}`. Provider side: recovered 200 files, baseline `c352005f0849`, Node v22.16.0 / npm 10.9.2; `npm run check` PASS; **`npm test` ran the FULL suite this time** (1093 total / 1091 pass / 1 fail / 1 skip, 102.94 s) — the only failure is `cdp-stage.test.js:107` (known Linux-only); `git apply --check` not run (no patch), per the corrected §6.18 wording recorded as "未执行、无补丁", not scored; no source files modified. **(4) Gemini Task PASS** — single provider `completed` 24.9 s + `deleted`; fan-out Gemini `completed` 23.6 s + `deleted`; no `gemini_mode_failed`. Bundle verified by the verifier (SHA-256 matches); bundle does NOT contain `f56cf7c` (docs-only fill-in commit; code identical to `fb960b4`). **§6.18 code-task correction (user's B choice, 2026-11-28):** the chat-sent §6.18 wrongly required provider `git apply --check` evidence; the file was already fixed ("`git apply --check` 仅在 provider 真改了代码并给出补丁时才适用；本次默认 .txt 拼接包无补丁可 apply（r23 同样未执行，仍按 §6.16 通过），不执行、不计分，只需如实记录。"); code-task had already run by then, so no separate correction was sent to the local agents — recorded per r23 handling as "未执行、无补丁". **Round 25 is a confirmation round (no code changes, target stays `c352005`, task book §6.19):** the user asked whether to confirm or keep bounded probing; judgment: confirm — the hydration diagnostics are a diagnostic aid, not a feature needing live verification by forced failure; the standard delete set plus the same bounded extra-delete provision (up to 4 additional, total 8, stop on all-success) gives more samples, and any natural failure yields the hydration sample. If round 25 comes back clean, muse is complete (all backlog items implemented and live-verified except the live-only items: F5 needs Claude login, F8 auto-fallback end-to-end, D7 re-run, D1 production-path check, D6 not reproduced, ACK false negative needs a reproduced false-negative's `ackSamples`).

**Live verification of `c352005` — round 25 confirmation round (2026-11-28, report pasted in chat): ALL FIVE ITEMS PASS — and the bounded hydration attempt CAPTURED a failure sample.** **(1) Full suite PASS — 1093/1093, 0 fail, 0 skipped, fully green on Windows** (ninth consecutive fully-green suite; 291.1 s). **(2) ChatGPT delete PASS — standard 4× all `deleted`** (one-off 15.9 s / 17.2 s, fan-out ChatGPT 16.3 s / 18.3 s, Gemini 25.0 s / 24.1 s); retention modes `--no-cleanup` and `--conversation-id r25-named` each 1×, both retained correctly. **(3) Hydration-diagnostics bounded attempt — SAMPLE CAPTURED on the 6th delete** (`R25_DELETE_4`, ask `completed` 18.8 s; stopped after the sample, did not run the full 8): `delete_menu_not_opened`, diagnostics `{"detail":"按钮已点击但无可见菜单","menuButton":{"tag":"BUTTON","ariaLabel":"聊天操作","text":""},"waitedMs":5000,"visibilityState":"visible","hasFocus":true,"settle":{"settleMs":2903,"settled":true,"rectChanged":false,"lastRect":{"x":304,"y":381.609375,"width":20,"height":20},"phase1Rect":{"x":304,"y":381.609375,"width":20,"height":20}},"hydration":{"readyState":"complete","hovered":false}}`. **This is the FIRST `diagnostics.hydration` sample on the failure path, and it REFUTES the r24 assumption that the hover takes effect:** `readyState=complete` (document loaded, NOT a hydration-incomplete case), `hovered=false` (the hover did NOT take effect — not "hover took effect but still failed"), settle stable, tab foreground + focused. The button rect is the SAME as the r23 sample (x:304, y:381.609375, 20×20). **Root-cause judgment (round 26): the trusted hover move does not reliably put the button into hover state.** Either the mouse missed the button (rect shifted after phase 1, or the move didn't land where intended), or something covers the button at its center (hover and click both hit the covering element), or the CDP mouse events aren't registering as hover. The r24 code swallows hover-move errors silently and clicks regardless of the hover-check result, so a missed hover gives no signal before the click. Round 26 fix: (1) if the hover check reads `hovered=false`, re-locate the button (fresh phase-1 lookup) and retry the hover once before clicking; (2) before the trusted click, read `document.elementFromPoint` at the button center to check whether the button (or a descendant) is the topmost element — if not, record what IS on top (tag, class, aria-label) in the diagnostics, so future failures show what the click actually hit; (3) record whether the hover move threw (currently swallowed silently). **(4) ChatGPT `--code-task` PASS (per §6.16 criterion).** `status=completed`, `elapsedMs=246097` (4 min 06 s), `cleanup=deleted`; `attachmentPostSubmit: {confirmed:true, userTurns:2, matched:[true]}`. Provider side: recovered 200 files, baseline `c352005f0849`, Node v22.16.0 / npm 10.9.2; `npm run check` PASS; `npm test` terminated after 240 s (≥119 passed before truncation, no failures seen), so PASS per §6.16; provider itself stated "完整测试尚未验证成功", recorded. `git apply --check` not run (no patch), recorded "未执行、无补丁". **(5) Gemini Task PASS** — single provider `completed` 22.8 s + `deleted`; fan-out Gemini `completed` 30.0 s + `deleted`; no `gemini_mode_failed`. Delete-failure rate since the settle-wait fix (rounds 22–25): 25 attempts, 2 failures (~8%) — the r25 sample came on the 6th attempt, sooner than the ~20-attempt average estimated in the round-25 decision; the bounded-probing judgment stands (no artificial degradation), the sample arrived naturally. Round 26 to address: (1) delete hover robustness (re-locate + retry once on `hovered=false`) + click-point (`elementFromPoint`) diagnostics + hover-move error recording; task book §6.20.

**Round 26 (2026-11-28, base `e7d5be1` → code HEAD `d40aea0`, 1 code commit; suite 1108 tests, 1106 pass, 1 fail pre-existing Linux-only `cdp-stage.test.js:107`, 1 skipped; `npm run check` green; bundle `wfa-muse-8c8cc37.bundle`).** One item. 1. **ChatGPT delete — hover retry + click-point diagnostics** (`cdp-cleanup.js` `del` + `chatgpt.js` new click-point probe). Root cause (r25 live evidence, first `diagnostics.hydration` sample on the failure path, `R25_DELETE_4`): `delete_menu_not_opened` with `hydration={readyState:"complete", hovered:false}`, `settle={settleMs:2903, settled:true, rectChanged:false, lastRect==phase1Rect}` on a `visibilityState=visible`, `hasFocus=true` tab — layout, foreground AND hydration are all excluded, and the r24 assumption that the hover takes effect is REFUTED: the trusted hover move does not reliably put the button into hover state. Three possible causes: (a) the mouse missed the button (rect drifted after phase 1, or the move did not land where intended); (b) something covers the button at its centre (hover and click both hit the covering element); (c) the CDP mouse events are not registering as hover. The r24 code swallowed hover-move errors silently and clicked regardless of the hover-check result, so a missed hover gave no signal before the click. `del` now: (1) **hover retry** — when the hover check reads `hovered=false`, re-locate the button (a fresh `buildDeleteMenuButtonJs` lookup — fresh rect, fresh menu token, fresh tab/hydration state) and hover + dwell (~500 ms) once more, then re-read the hover state; at most one retry, and a still-false hover never blocks the click. The hover + dwell + check is now a shared `hoverAndCheck` closure in `del` so the first hover and the retry cannot drift (same move, same dwell, same check). A retry phase 1 that fails (or a degenerate fresh rect) keeps the original phase 1 / point and the delete proceeds unchanged; phase 2 is called with the token of the phase 1 that ran last, so the menus stamped by the retry are the excluded ones (re-stamping is safe: each phase 1 mints a fresh token and stamps all currently-visible menus with it). (2) **click-point probe** — new adapter function `buildDeleteClickPointJs(targetUrl, point)` (`chatgpt.js`, after `buildDeleteHoverCheckJs`) reuses the phase-1 lookup fragments with the probe's short 500/500 ms waits, never clicks, never stamps a menu, and returns `{success, topmost: {tag, class, ariaLabel} | null, isButton}` for `document.elementFromPoint` at the ACTUAL click point del computed from the phase-1 rect (a random point inside the rect — the question is what THIS click will hit, not the button centre in the abstract). `isButton` is true when the topmost element is the button itself or one of its descendants (e.g. an icon inside the button — the click lands on the button either way). `del` runs the probe just before the trusted click (adapter-gated, best-effort, never blocks the click) and mints `diagnostics.clickPoint` (`cdp-cleanup.js` `pickClickPoint`, merged in `failResult` and on the phase-2 evaluate-throws branch) only when a real topmost element is NOT the button/descendant — a page without `elementFromPoint` reports topmost null, which is also no signal (same only-when-real-values rule as `phase1TabState` / `settle` / `hydration`). (3) **hover-move error recording** — a throwing hover move is no longer fully silent: `hoverMoveError` (error message) is recorded and merged into `diagnostics.hydration` (`cdp-cleanup.js` `hydrationDiagnostics`, only when a move actually threw); still never a delete failure. Order: navigate → settle (r22) → phase 1 → activate (r21) → hover + dwell → hover check → (retry: phase 1 → hover + dwell → hover check) → click-point probe → trusted click → phase 2. Two-phase flow, fallback paths, guardrails, error distinction, r21 activation, r22 settle and r24 hover+dwell order untouched; Gemini/Claude legacy path untouched; drivers without `moveMouseTo` and adapters without `buildDeleteHoverCheckJs` / `buildDeleteClickPointJs` keep the old order exactly (the probe needs no driver mouse capability — it is a page-side read — so it still runs for a driver without `moveMouseTo`). Tests: new `tests/r26-chatgpt-delete-hover-retry.test.js` (15: click-point probe returns button / descendant / overlay / no-API nulls, button-not-found and target-mismatch reasons, short waits, never clicks/stamps; `del` retry order with a fresh rect + fresh token (phase 2 carries the retry token, not the stale first one), second `hovered=false` still clicks, failing retry phase 1 keeps the original rect/token, occluder recorded as `clickPoint` with tag/class/aria-label, button-topmost and null-topmost mint no `clickPoint` key, throwing hover move recorded as `hoverMoveError` and still clicks, adapter without the probe skips it). Stash-verified (12/15 red without the `src/` change; the 3 passing are conservation tests that do not depend on the new behaviour). Mock updates (r22 precedent — the new probe adds one evaluate call before the click): `clickpoint` classification added to the r20/r21/r22/r24 scripted mocks, and the exact call/event sequences updated in r20 (2), r21 (4), r22 (4) and r24 (4: the throwing-hover-move test now also expects the retry steps phase1 → hover → hovercheck before the click); all original result assertions unchanged; r20/r21/r22/r24 delete files 56/56 with the change. ACK false-negative fix is still NOT in this round (no false-negative diagnostics yet).

**Live verification of `8c8cc37` (2026-11-28, report pasted in chat): FULL SUITE + DELETE + GEMINI PASS; CODE-TASK SPLIT (attempt 1 failed, retry passed). New diagnostics NOT triggered.** **(1) Full suite PASS — 1108/1108, 0 fail, 0 skipped, fully green on Windows** (tenth consecutive fully-green suite; 292.8 s, Node v22.16.0, no flakes). **(2) ChatGPT delete PASS — 4 delete requests, 6 sessions, 6/6 `deleted`** (one-off 17.0 s / 16.8 s, fan-out ChatGPT 17.1 s / 15.8 s, Gemini 27.8 s / 21.1 s). No `delete_menu_not_opened`, no menu-open retries — so the new r26 diagnostics (`diagnostics.clickPoint`, `diagnostics.hydration.hoverMoveError`) were NOT triggered and have no live samples yet. Retention modes both `completed` with `cleanup=null` (correct), BUT **both records have `conversationUrl: null`** — and at round end only 1 session tab was still open ("Exact reply request", the `--conversation-id r26-named` one, `https://chatgpt.com/c/6b0a2e66-...`); the `--no-cleanup` tab ("Exact reply instruction") was gone and the verifier did not check upstream history, so whether that session still exists is UNVERIFIED. **(3) ChatGPT `--code-task` SPLIT.** Attempt 1: `status=failed`, `reason=ATTACH_UPLOAD_FAILED` (10067 ms, text empty, never submitted — no conversationUrl, no sendCommittedAt, no new session). **The failure is a FALSE NEGATIVE in the attach verification:** diagnostics show the chip WAS in the DOM with the matching filename — `chipCount=4`, `matched=[true]`, chipTexts contains "wt-m-8910dcbf5fdeb4a.txt" (twice) + 2 empty strings, `pollState.fileNameSeenCount=1`, `fileNameSeenTexts=["wt-m-8910dcbf5fdeb4a.txt"]`, `attachmentLikeCount=5` — yet the tool judged "Attachment chip not visible within 7000ms" (`sendReady=false`; `inputDesc.target.filesCount=0`, all 4 file inputs `filesCount=0`; `iframeCount` 0 → 1). The verification logic and the diagnostics disagree on what "visible" means. **Second gap: the leftover chip was NOT cleaned up** — it stayed in the composer and the verifier had to manually click its "移除" button (then confirmed chips=[] / fileNameEls=[]). No prompt was re-sent (the attempt never submitted). Attempt 2 (same command, new archive): `status=completed`, answerChars=776, 323320 ms, `cleanup=deleted`; `attachmentPostSubmit.confirmed=true`, userTurns=2, matched=[true]. Provider side: recovered 201 files, baseline `8c8cc3769fac`, Node v22.16.0 / npm 10.9.2; `npm run check` PASS; `npm test` 1106 pass / 1108, 1 fail (`cdp-stage.test.js:107`, known Linux-only), 1 skip, 99.15 s; `git apply --check` not run (no patch). Local vs provider counts differ by 2 (1 fail + 1 skip, both sandbox environment). The attempt-1 failure appeared once and was not reproduced (no third run), so stable-defect vs transient is UNDECIDED — but the verification/diagnostics contradiction is real either way. **(4) Gemini Task PASS** — single provider `completed` 26047 ms + `deleted` (geminiMode task, applied=true, step=clicked); fan-out both `completed` + `deleted`, attempts=[] (no retries), no `gemini_mode_failed`. **Root-cause judgments (round 27): (1) attach false negative — the `verifyAttachments` "visible" predicate disagrees with the diagnostics' presence/match check; the chip can be present + matched yet judged invisible (likely a zero-rect / hidden / different-selector gap, or a transient render state inside the 7000 ms window). Round 27: unify the predicates (verification and diagnostics use the same visibility check) and record the chip's visibility details (rect, computed display/visibility) in the failure diagnostics so the next failure shows WHY it was judged invisible; on attach failure, remove the leftover chip from the composer. (2) retention `conversationUrl: null` — the result assembly does not capture the conversation URL in `--no-cleanup` / `--conversation-id` mode (r23–r25 reports showed URLs, but those may have come from the verifier reading the open tab, not the tool). Round 27: capture and record the conversation URL in the result regardless of cleanup mode. Round 27 to address: (1) attach verification false negative + leftover-chip cleanup; (2) retention-mode conversation URL recording; task book §6.21.

**Round 27 (2026-11-28, base `261fd33` → code HEAD `f469b73`, 1 code commit; suite 1126 tests, 1124 pass, 1 fail pre-existing Linux-only `cdp-stage.test.js:107`, 1 skipped; `npm run check` green; bundle `wfa-muse-f2b6e6c.bundle`).** Two items. 1. **Attach verification false negative + leftover-chip cleanup** (`driver.js` `verifyAttachments`/`attachFiles` + the three adapters' `buildAttachmentVerifyJs` + `cdp-engine.js` re-verify path). Root cause (r26 live evidence, attempt 1: `ATTACH_UPLOAD_FAILED` with `chipCount=4`, `matched=[true]`, `fileNameSeenCount=1` yet "Attachment chip not visible within 7000ms", `sendReady=false`): reading the code showed the old `buildAttachmentVerifyJs` (chatgpt/gemini/claude) did NO visibility check on the chip at all — it counted DOM nodes + filename match only — and folded `sendReady` into the same verdict, so r26's visible chip with a not-ready send button was misreported as "chip not visible", and conversely a zero-rect / display:none matched chip could PASS when `sendReady` was true. The three possible causes from the brief collapse to this: the predicate and the diagnostics simply measured different things (presence/match vs visibility), with `sendReady` mixed into the same message. All three adapters now share one visibility predicate (exists + filename match via each adapter's unchanged `nameMatches`, ellipsis-tolerant + rect non-zero + computed style visible: display≠none, visibility≠hidden/collapse, opacity≠0; `getComputedStyle` unavailable → style half unknown, rect only, so stub-DOM/old harnesses do not false-fail; `inViewport` is diagnostics-only, never part of `present`) used by BOTH the verdict and the diagnostics. New return fields: `visibleMatched[]` (per-filename visible match), `chipVisibleCount`, `chipVisibility[]` (per chip: rect x/y/w/h, display/visibility/opacity, inViewport, visible). Failure diagnostics in the `attachFiles` failure branch (`driver.js`) now carry `attachFailureReason` / `visibleMatched` / `chipVisibility` / `chipVisibleCount` / `leftoverCleanup`, and the three terminal messages are split instead of sharing "chip not visible": `chip_matched_not_visible` (filename in DOM but no visible chip), `send_button_not_ready` (chip visible but send button not ready — r26's true shape), `chip_not_matched_or_absent` (old wording kept verbatim; old/canned diags without `visibleMatched` also take this path, no guessing). Still fail-closed: no submit, no prompt resend. Leftover-chip cleanup: new `buildRemoveAttachmentChipsJs(fileNames)` in all three adapters (claude's selectors still marked UNVERIFIED, predicate only synced); `driver.js` new exported `removeLeftoverAttachmentChips()` (best-effort: no remover / evaluate failure / abnormal return → null, never a new failure) removes only chips matching THIS attempt's filenames (same `nameMatches`) — first clicks the chip's own remove control (aria-label/text containing 移除/Remove/close/关闭/删除/Delete), else `el.remove()`; other chips never touched. `attachFiles` calls it after the failure snapshot (`inputDescAfter`/`pollState`, so the diagnostics keep the pre-cleanup page state) and before throwing, recording `leftoverCleanup{removed, removedFileNames, remainingMatched}`; the re-verify failure path (`cdp-engine.js:1129`) carries the same visibility fields into evidence and best-effort cleans (skipped when the mock driver lacks the function). Residual uncertainty (recorded, not hidden): `remainingMatched` counted immediately after cleanup may still count a chip React unmounts asynchronously (diagnostics only, never a verdict input); mock DOM removes synchronously, verified 0. Whether r26's attempt-1 failure is a stable defect or transient is STILL undecided (single occurrence, retry passed) — this round fixes the verification/diagnostics contradiction itself; the next failure's `chipVisibility` + `attachFailureReason` will locate it directly. Tests: new `tests/r27-attach-verify-visibility.test.js` (15: visible chip passes; zero-rect / display:none / opacity:0 fail with rect/style detail in the diagnostics; visible chip + disabled send button gives `visibleMatched=[true]` and `sendReady=false`; mock-DOM failure removes the target chip and keeps the others; cleanup failure is silent — still the original `ATTACH_UPLOAD_FAILED` with `leftoverCleanup=null`; cleanup only by this attempt's filenames; no remover / evaluate failure returns null). Stash-verified (new tests fail to load without the `src/` change — `driver.js` missing the `removeLeftoverAttachmentChips` export — then 15/15 on restore); attach-related old files (`cdp-attach-d3-f4`, `cdp-attach`, r18, adapters-f12, adapters-f1-f5, r20) 130/130. 2. **Retention-mode `conversationUrl`** (`src/engines/cdp-cli.js` `handleAsk` result reassembly, ~:1352-1362, +11). Root cause confirmed: the drop point is exactly `handleAsk` — the engine → runner → broker turn-record chain already carries the URL (`cdp-engine.js` `withTerminalStatus`, broker `runner.js:238`, `server.js:263-265`, `client.js:311`, and the auto-delete block reads `turn.conversationUrl` directly, proving the value is present), but `handleAsk` reassembled the result copying only `sendCommittedAt`/`geminiMode`, dropping `conversationUrl` — the same drop pattern as the round-14 geminiMode loss. Only this one place fixed: the result now records `conversationUrl` from `turn.conversationUrl` (non-empty string, else honest `null`, never fabricated) in every cleanup mode — `--no-cleanup`, `--conversation-id` and default share the one assembly point, so all are covered; `cleanup=null` semantics unchanged. Leftover neighbour (NOT fixed, recorded for a later round): `handleAsk`'s `--no-wait` branch returns a submission handle (`id/requestId/state/poll/provider`) that also lacks `conversationUrl` — out of scope by the "fix only the one drop point" constraint (it is a submission receipt, not an ask completion result, and outside the r26 evidence); a later small item can add it. Tests: new `tests/r27-retention-conversation-url.test.js` (3, real broker + stub runner through the full CLI path: `--no-cleanup` result carries `conversationUrl` and has no `cleanup` key; `--conversation-id r27-named` result `conversationUrl` is `https://chatgpt.com/c/r27-named`, matching conversationId, no `cleanup` key; unsubmitted ask → `conversationUrl` null, not fabricated). Stash-verified (0/3 with only the `src/` change stashed, 3/3 on restore). ACK false-negative fix is still NOT in this round (no false-negative diagnostics yet).

**Live verification of `f2b6e6c` (2026-11-28, report pasted in chat): ALL FIVE ITEMS PASS (item 5 partial — conversationUrl fixed, "two tabs open" not achieved).** **(1) Full suite PASS — 1126/1126, 0 fail, 0 skipped, fully green on Windows** (eleventh consecutive fully-green suite; 295.6 s, exit 0, no flakes). **(2) ChatGPT delete PASS — 4 delete requests, 6 sessions, 6/6 `deleted`** (one-off 21.8 s / 17.7 s, fan-out ChatGPT 17.0 s / 16.2 s, Gemini 24.1 s / 22.3 s). No `delete_menu_not_opened`; `clickPoint`, `hoverMoveError`, `hydration`, `settle` — no samples. **Menu-open latency NOT RECORDED (tool doesn't provide the field):** the cleanup record has only status/provider/conversationUrl — no click-to-menu-open latency field (also not found in `src/engines/cdp-cleanup.js`, no menuOpen/clickToMenu fields). The task book has asked for this since r22; the tool never output it. **(3) ChatGPT `--code-task` PASS (per §6.16 criterion).** First attempt succeeded (287.5 s, `cleanup=deleted`); `attachmentPostSubmit.confirmed=true`, userTurns=2, matched=[true]. **r26's `ATTACH_UPLOAD_FAILED` did NOT reproduce** — so the new r27 diagnostic fields (`attachFailureReason`, `chipVisibility`, `leftoverCleanup`) have no samples, and no leftover chip in the composer. Provider side: recovered 203 files, baseline `f2b6e6c457e5`, Node v22.16.0 / npm 10.9.2; `npm run check` PASS; `npm test` completed 406 items before truncation (406 pass / 0 fail / 0 skip), then **the Node test process did not exit within the 360 s limit** — provider terminated it and declared INCOMPLETE; provider noted the process did not exit after `cdp-engine-conversation.test.js`. Per §6.16, provider side PASS (0 fail before truncation); full suite covered by local Windows 1126/1126. `git apply --check` not run (no patch). **(4) Gemini Task PASS** — single provider `completed` 23.3 s + `deleted`; fan-out both `completed` + `deleted`, attempts=[] (no retries), no `gemini_mode_failed`. **(5) Retention-mode conversationUrl — PARTIAL PASS (fix works; "two tabs open" not achieved).** `--no-cleanup`: `conversationUrl = https://chatgpt.com/c/6b0a39cb-...` (non-null, fix works); `--conversation-id r27-named`: `conversationUrl = https://chatgpt.com/c/6b0a3a26-...` (non-null, fix works), conversationId echoed r27-named. BUT only 1 session tab was open at check time (the named one) — background mode reuses the same managed tab, so the later ask navigated the earlier tab away (same as r26). Upstream verification (task book's allowed alternative): both sessions exist upstream with correct content (opened `https://chatgpt.com/c/6b0a39cb-...`, title "Reply exactly R27_NOCLEAN", page contains the prompt and "ChatGPT 说：R27_NOCLEAN"; named session verified in its tab). **The "two tabs open simultaneously" condition is not achievable in background mode — task-book correction for round 28: drop that requirement, upstream verification is the acceptance.** **Assistant's own check (2026-11-28, before briefing round 28): `tests/cdp-engine-conversation.test.js` in isolation on this Linux VM — 20/20 pass, exit 0, BUT 51.5 s wall time with only 0.4 s CPU (I/O-wait-bound, not CPU-bound); the file itself has no `setTimeout`/`sleep`/`setInterval` (21 `test(` calls). So the file is NOT a hang in isolation here — the process exits. The provider's "did not exit" is likely slowness (provider did 406 items in 360 s vs local 1126 in ~295 s) or a hang that only manifests in the full-suite/provider context. Round 28 to investigate: what the file waits on, and whether something keeps the process alive in the full-suite/provider context. Round 28 to address: (1) investigate the provider-reported non-exit after `cdp-engine-conversation.test.js` (hang vs slowness; fix any resource leak found); (2) add a menu-open latency field to the cleanup result (`menuOpenMs`, time from trusted click dispatch to menu visible); task book §6.22.** Note: the r26 `ATTACH_UPLOAD_FAILED` is still unreproduced (stable vs transient undecided); the r27 diagnostic fields have no live samples yet (expected on a green round).

**Round 28 (2026-11-28, base `77d5a07` → code HEAD `9cbd272`, 1 code commit; suite 1136 tests, 1134 pass, 1 fail pre-existing Linux-only `cdp-stage.test.js:107`, 1 skipped; `npm run check` green; bundle `wfa-muse-c647f94.bundle` — bundle name to be filled in by the follow-up fix commit).** Two items. 1. **Provider-side `npm test` non-exit — investigated, NOT a hang, no leak, no fix.** `tests/cdp-engine-conversation.test.js` in isolation on this Linux VM: 20/20 pass, exit 0, wall 52.9 s, CPU 0.5 s — the process exits immediately after the last test, no lingering. The 52 s is precisely attributed (probe `/tmp/r28-probe.mjs`, deleted): first new-session submit 9 ms (first slot, no wait); the immediately following second new-session submit **4606 ms** — `src/browser/stagger.js` `withSendSlot`, new-session submits spaced 3–5 s random stagger, module-level `providerQueues` shared across tests, chained waits; a continuation with initial turn counts 0/0 **3209 ms** — `src/engines/cdp-engine.js:884-900` history-stability polling, one sample per 400 ms, 3 s cap, mock `readTurnState` always returns 0/0 so it always waits the full 3 s. The file has 20 tests with 23 `runEngine`/`runCdpTurn` calls; stagger chains + 3 s polls accumulate to the 52 s. CPU 0.5 s confirms the whole time is spent waiting on timers. Every wait on this path is bounded: stagger ≤5 s per slot (the `for(;;)` computes remaining time against a fixed deadline, time passing ends it), history poll 3 s cap, Gemini observe 10×500 ms cap, cancel race 450 ms cap. Full-repo sweep: `setInterval` in only three places — `src/util.js:108` heartbeat already `unref()`d and not on this path; `src/broker/server.js:585` idleTimer cleared in `close()` (this file starts no real server); `src/runner-stall.js:166` not on the cdp-engine path. `http.createServer` only inside the broker server, closed normally with `server.close()`. After the probe, `process._getActiveHandles()` showed only 2 stdio Sockets (process stdio, not a leak) and 1 active request; the probe process exited. The provider's 360 s / 406 items is explained by slowness, not a hang: `npm test` is `node --test`, multi-file parallel, each file its own child process, and the runner must wait for the remaining files — "a file finished but the process did not exit" is normal. Local full suite 1126 items takes 295 s; the provider did 406 items in 360 s (~3.5× slower), and this one file alone takes ~52 s locally (nearly 1/5 of the local suite, all timer waits); 20 test files import `cdp-engine.js`/`stagger.js`, so the same waits are spread across the repo — that is the structural reason for the r27 406-item truncation, not one file hanging. No code change, no new test (no leak to assert — a test would be fake, and the brief forbids it). The brief's ban on shortening waits to make it "fast" stands: stagger/polling are deliberate human-pacing and anti-misjudgement design (F6, three-party adjudication); if the provider limit is still too small, the correct direction is to widen the provider-side timeout or accept truncation per §6.16, not to change product wait logic. 2. **Cleanup `menuOpenMs` — menu-open latency field** (`cdp-cleanup.js` `del` + `chatgpt.js` phase-2 poll + `conversation-store.js` bulk passthrough). Root cause: the cleanup record never had the field — no menuOpen/clickToMenu field anywhere in `cdp-cleanup.js`; the task book has asked for it since r22. `del` alone cannot know when the menu becomes visible — phase 2 is one opaque `Runtime.evaluate` that polls the menu, clicks the delete item, waits for the confirm dialog, clicks confirm, and waits for verification; taking the evaluate-return time minus the click time would also count confirm + verification (up to 13 s), not click → menu visible. So: the adapter's phase-2 poll stamps `menuSeenAt` (page `Date.now()` — browser and Node run on the same machine, same wall clock, directly subtractable) on the first poll read that sees a visible menu (`chatgpt.js` `deleteMenuPollAndConfirmJs`: `let menuSeenAt = null` at :885, stamped at :928 first-sighting only, carried on all 5 phase-2 returns — success, `delete_menu_not_opened` null, `delete_menu_item_not_found` / `confirm_button_not_found` / `delete_unverified` timestamped; shared fragment only, legacy inline copy untouched); `del` records `clickDispatchedAt` immediately before `dispatchTrustedClick` (:481) and flips `trustedClickDispatched` only after the dispatch actually went out (:494), and computes `menuOpenMs = menuSeenAt - clickDispatchedAt` via the `menuOpenMs(phase2Value)` helper (:197-200) — null when no trusted click went out or phase 2 never saw/reported a menu, never fabricated. The clock starts at dispatch, so settle / hover / dwell time is excluded by construction (all of it precedes the dispatch). `del` returns `{ success: true, menuOpenMs }` on success (:538) and `failResult` carries it on every two-phase failure (:259); the phase-2 evaluate-throws branch returns `menuOpenMs: null` (:530). `deleteOneOffConversation` carries it on both outcomes (`outcome?.menuOpenMs ?? null`, :625/628) — the r27 record had only status / provider / conversationUrl, now four fields. Bulk `cleanupCreatedConversations` (`conversation-store.js:475/489-491`) passes it through on per-URL entries (failed + onResult) under the only-when-present rule; `result.deleted` stays bare URL strings (see gap below). Only the field added; delete logic, error distinction, fallback paths untouched; timing uses `Date.now()`, consistent with `del`'s existing `navigatedAt` / `settleMs`. Tests: new `tests/r28-chatgpt-delete-menu-open-ms.test.js` (10: menu opens ~120 ms after the click → `menuOpenMs` ≈120 — the key test runs a REAL sleep through settle 500 ms + dwell 500 ms and measures ~120 not ~1120, proving settle/hover time is excluded; menu never opens → null; menu opens but delete item missing → still a number ~80; phase-1 failure → null with no click; phase-2 evaluate throws → null; real adapter script: menu open → `menuSeenAt` a number, menu not open → null; one-off record carries a number / legacy path records null; bulk failed/onResult passthrough). Stash-verified (all 10 red with the `src/` change stashed, 157/157 green on restore). Existing assertions updated: r20/r21/r22/r24/r26 `deepEqual(res, {success: true})` now expect `{success: true, menuOpenMs: null}` (the honest value when a scripted phase 2 reports no `menuSeenAt`); 2 phase-1 failure assertions likewise; r20's two `evaluatingCdp` real-adapter tests now assert `menuOpenMs` is a number ≥0; legacy fallback's 4 r20 tests keep the bare `{success: true}`. Regression: r20/r21/r22/r24/r26/r27/r28 + pacing-cleanup + r12 + r18-cleanup-diagnostics + cdp-cleanup-f7-f8 + r14-item2 + r17 + r18-timing, 157/157; full suite 1136 tests, 1134 pass, 1 fail (pre-existing Linux-only `cdp-stage:107`), 1 skipped. **Gaps (recorded, NOT silently expanded):** (1) bulk `result.deleted` / `aggregate.deleted` / `session.deleted` stay bare URL strings — a URL cannot carry `menuOpenMs`; the latency of already-deleted sessions is invisible in the `wfa cdp cleanup` aggregate output; making it visible needs `deleted` changed from `string[]` to an object array, a breaking shape change — left for a later round's decision. (2) Legacy path unmeasured: `runLegacy` success still returns bare `{success: true}` (its click is an in-page synthetic sequence with no del-side dispatch timestamp; returning null would falsely claim "menu never opened"); legacy failures get `menuOpenMs: null` via `failResult`. Gemini/Claude (no two-phase functions) and the engine's own `performSessionCleanup` (legacy evaluate in `cdp-engine.js`) likewise carry no field. (3) `deleteOneOffConversation` `skipped` records (invalid provider/URL, delete never attempted), `del`'s outer catch and the `adapter_delete_not_supported` early return keep their bare shapes — all "delete never attempted", not "delete failed". ACK false-negative fix is still NOT in this round (no false-negative diagnostics yet).

**Live verification of `c647f94` (2026-11-28, report `workspace/user/files/REPORT-95758209.md`): ALL FIVE ITEMS PASS (code-task attempt 1 failed, attempt 2 passed).** **(1) Full suite PASS — 1136/1136, 0 fail, 0 skipped, fully green on Windows** (twelfth consecutive fully-green suite; 315 s, exit 0, no flakes). **(2) ChatGPT delete PASS — 4 delete requests, 6 sessions, 6/6 `deleted`** (one-off 17.1 s / 23.4 s, fan-out ChatGPT 19.9 s / 18.7 s, Gemini 25.8 s / 29.2 s). **menuOpenMs WORKS live: 452 / 451 / 454 / 455 ms on the 4 ChatGPT deletes (+ 423 ms on the fan-out 3 ChatGPT side); Gemini side null as designed.** No `delete_menu_not_opened`; `clickPoint`, `hoverMoveError`, `hydration`, `settle` — no samples. **(3) ChatGPT `--code-task` PASS (per §6.16).** Attempt 1 `failed`, `ATTACH_UPLOAD_FAILED` (9495 ms, never submitted) — **and the r27 diagnostics got their FIRST live sample and worked exactly as designed:** `attachFailureReason=send_button_not_ready` (correctly distinguished from `chip_matched_not_visible` — the chip WAS visible: `chipVisibleCount=3`, `matched=[true]`, `visibleMatched=[true]`, 3 chips rect 122x122 opacity 1 inViewport true; 1 chip opacity 0 invisible), `sendReady=false` across 34 polls in 7000 ms; **leftover cleanup worked live: `leftoverCleanup.removed=2`, `remainingMatched=0`** (composer cleared). Verifier followed the task book (recorded diagnostics first, confirmed composer clear, waited 90 s, ran attempt 2). Attempt 2 `completed` (369.4 s, `cleanup=deleted`, `menuOpenMs=487`); `attachmentPostSubmit.confirmed=true`, userTurns=2, matched=[true]. Provider side: recovered 204 files, baseline `c647f946efdf`, Node v22.16.0 / npm 10.9.2; `npm run check` PASS; **`npm test` ran the FULL suite this time (1134 pass / 1 fail / 1 skip / 1136 total, 98,649 ms, completed AND exited — NOT truncated)**; only failure `cdp-stage.test.js:107` (known Linux-only). **This CONFIRMS the r28 investigation conclusion (slow, not a hang):** the provider was fast enough this time (98.6 s vs the 360 s limit). `git apply --check` not run (no patch). **(4) Gemini Task PASS** — single provider `completed` 22.5 s + `deleted`; fan-out both `completed` + `deleted`, attempts=[] (no retries), no `gemini_mode_failed`. **(5) Retention mode PASS (corrected r28 criterion).** Both `conversationUrl` non-null (real URLs); upstream verification (no longer requiring two tabs open simultaneously): both sessions exist upstream with correct content (`cdp read` confirmed R28_NOCLEAN and R28_NAMED). **Cleanup/dry-run note:** `wfa cdp cleanup --dry-run` showed 21 session records, 18 URLs would be deleted by default (all leftovers from earlier rounds, not new this round); r28-named in the list (intentionally retained, skipped with `--keep-named`); no real bulk cleanup executed. **Judgment on the attempt-1 failure:** same baseline, one failure one success — a reproducible occasional occurrence, NOT a stable-defect form; `send_button_not_ready` (chip visible, send button not ready within 7 s) is now the second occurrence of this shape (r26's was misreported as "chip not visible"; r28's is correctly diagnosed). Whether the 7 s send-ready window is too short for a 3 MB attachment is an open question for a possible round 29. Round 28 items now all live-verified; muse is essentially complete on the verification loop except the live-only items (F5 Claude login, F8, D7, D1, D6, ACK false negative) and small gaps (`--no-wait` submission handle lacks `conversationUrl`; bulk `deleted` menuOpenMs invisible).

**Round 29 (2026-11-28, base `4a61c13` → code HEAD `38f0ae4`, 1 code commit; suite 1146 tests, 1144 pass, 1 fail pre-existing Linux-only `cdp-stage.test.js:107`, 1 skipped; `npm run check` green; bundle `wfa-muse-38f0ae4.bundle` — bundle name to be filled in by the follow-up fix commit).** Two items, small close-out round. 1. **`--no-wait` submission handle `conversationUrl`** (`src/engines/cdp-cli.js` `handleAsk` `--no-wait` branch, handle ~:1250-1268, +12). Root cause (located in r27, left unfixed by the "fix only the one drop point" constraint): the submission handle (`id/requestId/state/poll/provider`) dropped the turn's `conversationUrl` even though the engine already publishes it with the submission signal. Source tracing: `created` (POST /turns) has NO `conversationUrl` — `src/broker/turns.js` `createTurn` builds the initial record without that field (only an idempotent replay returning an existing turn's `publicView` could carry one, and a new turn never takes that path); `submittedTurn` from `waitForSubmission` (GET /turns/:id polling) DOES have it — the engine calls `onProgress({conversationUrl, targetId, sendCommittedAt})` in the same patch as `sendCommittedAt` (`src/engines/cdp-engine.js:1282`), and the broker's `updateProgress` (`src/broker/server.js`) merges the patch into the turn record, so the poll that sees `sendCommittedAt` already sees `conversationUrl` in the same record. Corroboration: the fan-out no-wait branch (`cdp-cli.js:763`) already copies `submitted?.conversationUrl` — only `handleAsk`'s `--no-wait` missed it; `tests/broker-no-wait.test.js:196` already asserts the submission-signal patch carries `conversationUrl` (`https://chatgpt.com/`). Honest timing difference (recorded, not hidden): a NEW conversation at submission time only knows the adapter landing URL (ChatGPT `https://chatgpt.com/`, `src/browser/adapters/chatgpt.js:2`); the real `https://chatgpt.com/c/<id>` only lands after completion when the engine reads the current URL and `onProgress`es it (`cdp-engine.js:1397–1400`) — the `--no-wait` handle cannot have it, and must not wait for it or fabricate it. Named/continued conversations have the real URL from the start (`restoreUrl`). Change: the handle now carries `conversationUrl: typeof submittedTurn?.conversationUrl === "string" && submittedTurn.conversationUrl ? submittedTurn.conversationUrl : null` (same non-empty-string-or-null shape as the r27 result assembly, ~:1358-1362); non-JSON `Submitted ...` print untouched; cleanup semantics, other branches, and the `--no-wait` wait logic untouched. Tests: new `tests/r29-no-wait-conversation-url.test.js` (3, real broker + stub runner, full CLI path; the stub calls `onProgress({conversationUrl, sendCommittedAt})` first and completes only 800 ms later, forcing the CLI to return via `--no-wait` while the turn is still running — proving the URL comes from the submission-time record, not a completion-time merge: named session → real `/c/` URL; new session → landing URL; unknown (empty string) → `null`). Stash-verified (0/3 with only `src/engines/cdp-cli.js` stashed — the named/new cases miss the URL and the unknown case gets `undefined` vs expected `null`, proving the field was absent without the fix — 3/3 on restore). Related files (r29, r27, `cdp-cli`, `cdp-ask-broker`, `broker-no-wait`, `broker`, `cdp-cli-stage`, `cdp-cli-gemini-mode`) 93/93. **Integration catch (coordinator, first full-suite run): the run showed 2 failures, not 1 — `tests/cdp-read.test.js:746` ("wfa cdp ask --no-wait waits for sendCommittedAt before returning five fields") does an exact `deepEqual` on the handle plus an exact `Object.keys` check, and the new sixth field broke it.** That file was not in item 1's related set, which is why the worker missed it. The coordinator updated the test to six fields with `conversationUrl: null` (the mock's submitted turn carries none — the honest value; the positive path is covered by the new r29 file); the file now passes 27/27. Full suite after the fix: 1146 tests, 1144 pass, 1 fail (pre-existing), 1 skipped. 2. **Send-ready 7 s window — investigated, FIXED with a bounded grace** (`src/browser/driver.js` only, +63/−5). Investigation conclusions. What `sendReady` checks (the three adapters' `buildAttachmentVerifyJs`, `chatgpt.js:228`, `gemini.js:468`, `claude.js:106`, same predicate): `sendBtns.some((b) => isVisible(b) && !b.disabled && b.getAttribute("aria-disabled") !== "true")` — at least one send button visible (non-zero rect), not `disabled`, and `aria-disabled` not `"true"`. ChatGPT's button selectors (`chatgpt.js:12`): `form:has([contenteditable="true"], textarea) button[type="submit"], button[data-testid="send-button"], button[type="submit"][aria-label="发送"], button[type="submit"][aria-label="Send"]`; Gemini three `aria-label`s (Send message / 发送消息 / 发送), Claude `Send message` / `Send` / `button[type="submit"]`. Window and polling: `attachFiles` (`driver.js:883-884`) defaults `attachmentVerifyTimeoutMs = 7000`, `attachmentVerifyIntervalMs = 200`; `verifyAttachments` (~:1216) is ONE poll loop with two conjunctive conditions, not two steps — every 200 ms it evaluates `present = chips.length > 0 && visibleMatched.every(Boolean) && sendReady`, all three must be true to stop. r28's pollCount=34 ≈ 7000/200, consistent. The 7 s basis: ZERO margin — from 2026-11-24 `ec3b8b1`, commit message verbatim: "chip appears at T+0 but the send button stays disabled until ~T+7s" — the window was set to the observed latency itself. A timeout equal to a single observed value is itself evidence the window sits inside the latency distribution rather than above it. What the r28 diagnostics say: `setterInputFiles=[]` + `setterInputFound=true` and `filesCount` all 0 is NOT a setter failure — per the D3 comment (`driver.js` ~:1015-1030) React reads the file into state within milliseconds and clears `input.files`; empty reads are the normal post-consumption state, and the chip rendering with the matching filename proves the file entered page state — the chip is not a hollow shell. `changeEventDispatched=false` — no file-holding input to dispatch on, consistent (and probes proved `DOM.setFileInputFiles` itself fires a trusted change event). `iframeCount` 0→1 — no evidence links it to the send gate, no conclusion drawn. `pollState.uploadIndicators=[]` — no "Uploading/正在上传/上传中/处理中/Processing" text at failure time, so "upload still in progress" gets no positive support (but is not excluded — ChatGPT's upload progress may not use those words). `sendReady=false` across all 34 polls + the same file succeeding on retry: latency varies per attempt and crosses the 7 s line. Why fix rather than "transient, don't touch": three checkable facts, not guesses — (a) the window was calibrated at a single observed latency with zero margin; (b) 2 of the 4 live ChatGPT attaches of a ~3 MB / 200-file archive (r26 + r28 attempt 1) hit exactly this shape — a 50% hit rate, same shape; (c) same-file retry succeeds, proving the latency varies and crosses the 7 s line. NOT proven: "the button becomes ready within 7–15 s" — no live sample ever observed ready-after-7 s, so "slow, not stuck" remains a hypothesis. Hence the fix shape: only widen the chip-visible half, bounded and measurable — if the next live run becomes ready inside the grace, the hypothesis is confirmed; if it is still not ready at 15 s, that proves a stuck state, and the grace is harmless (only 8 s more waiting, still fail-closed, no submit, no resend). Change: `attachFiles` gains option `attachmentSendReadyGraceMs = 8000` (`driver.js:885-888`); total attach wait at most 7000 + 8000 = **15000 ms**. `verifyAttachments` gains option `sendReadyGraceMs = 0` (default 0; callers that don't pass it keep the old behaviour — the engine pre-submit re-verify's 2000 ms path is unaffected) (~:1219-1270): at the `timeoutMs` deadline, if the chip half is satisfied (`chipCount > 0` and `visibleMatched` all true; without `visibleMatched`, fall back to `matched` all true — the same leniency the failure branch uses when naming the reason) but `sendReady === false`, it polls up to `sendReadyGraceMs` more; the return gains `waitedMs` (actual ms spent) and `sendReadyGraceUsed`. `attachFiles` failure branch (`driver.js:1146-1156`): the `send_button_not_ready` failure head now names the actual waited window (`within 15000ms` when the grace ran, else `within 7000ms`); the diagnostics JSON gains `waitedMs` and `sendReadyGraceUsed`. No timeout shortened, no auto-retry; chip invisible/unmatched still fails at 7 s; the window is not unconditionally lengthened. Tests: new `tests/r29-send-ready-window.test.js` (7, fake-clock-driven send button `readyAt`: ready inside the grace → pass (`waitedMs=1400` on test scale — main 1000 ms + grace 800 ms); never ready inside the grace → still fails with `attachFailureReason=send_button_not_ready`, diagnostics `waitedMs=1800`, `sendReadyGraceUsed=true`, head "within 1800ms"; chip invisible (zero rect, and invisible + send never ready) → old path (`chip_matched_not_visible`, 7 s scale 1000 ms, no grace); ready inside the main window → grace not triggered; grace option not passed → late ready still fails (engine re-verify path unchanged)). Stash-verified (0/7 with only `src/browser/driver.js` stashed, 7/7 on restore; honest note: of the 7 red, 2 are behavioural (grace pass, 1800 ms failure head), the other 5 partly because they assert the new `waitedMs`/`sendReadyGraceUsed` fields the old code lacks). Related attach files (`cdp-attach`, `cdp-attach-d3-f4`, `r18-attach-diagnostics`, `r19-chatgpt-attach-preaction`, `r20-post-submit-attach-verify`, `r27-attach-verify-visibility`, `attachments`, `r16-chatgpt-bundle-attach-degrade`, `r17-code-task-text`, `adapters-f12-bilingual` + new file) 146/146. **Verification commands:** full suite `WFA_HOME=$(mktemp -d) node --test --test-concurrency=1 --test-timeout=20000 "tests/*.test.js"` (1146 tests, 1144 pass, 1 fail pre-existing Linux-only `cdp-stage:107`, 1 skipped) + `npm run check` green. ACK false-negative fix is still NOT in this round (no false-negative diagnostics yet). Bulk `deleted` `menuOpenMs` (r28 gap, breaking shape change) is out of this round's scope, untouched.

**Live verification of `c352005` (2026-11-28, report pasted in chat): ALL FOUR ITEMS PASS.** **(1) Full suite PASS — 1093/1093, 0 fail, 0 skipped, fully green on Windows** (eighth consecutive fully-green suite; 294.5 s). **(2) ChatGPT delete PASS — 6 delete calls all `deleted`** (one-off 18.2 s / 23.9 s, fan-out ChatGPT 16.7 s / 15.6 s, Gemini 25.2 s / 22.5 s); retention modes `--no-cleanup` and `--conversation-id r24-named` each 1×, both retained correctly. **No `delete_menu_not_opened` this round, so no `diagnostics.hydration` failure sample was produced** — the hover+dwell failure path was not triggered. **(3) ChatGPT `--code-task` PASS (per §6.16 criterion).** `status=completed`, `elapsedMs=342192` (5 min 42 s), `cleanup=deleted`; `attachmentPostSubmit: {confirmed:true, userTurns:2, matched:[true]}`. Provider side: recovered 200 files, baseline `c352005f0849`, Node v22.16.0 / npm 10.9.2; `npm run check` PASS; **`npm test` ran the FULL suite this time** (1093 total / 1091 pass / 1 fail / 1 skip, 102.94 s) — the only failure is `cdp-stage.test.js:107` (known Linux-only); `git apply --check` not run (no patch), per the corrected §6.18 wording recorded as "未执行、无补丁", not scored; no source files modified. **(4) Gemini Task PASS** — single provider `completed` 24.9 s + `deleted`; fan-out Gemini `completed` 23.6 s + `deleted`; no `gemini_mode_failed`. Bundle verified by the verifier (SHA-256 matches); bundle does NOT contain `f56cf7c` (docs-only fill-in commit; code identical to `fb960b4`). **§6.18 code-task correction (user's B choice, 2026-11-28):** the chat-sent §6.18 wrongly required provider `git apply --check` evidence; the file was already fixed ("`git apply --check` 仅在 provider 真改了代码并给出补丁时才适用；本次默认 .txt 拼接包无补丁可 apply（r23 同样未执行，仍按 §6.16 通过），不执行、不计分，只需如实记录。"); code-task had already run by then, so no separate correction was sent to the local agents — recorded per r23 handling as "未执行、无补丁". **Round 25 is a confirmation round (no code changes, target stays `c352005`, task book §6.19):** the user asked whether to confirm or keep bounded probing; judgment: confirm — the hydration diagnostics are a diagnostic aid, not a feature needing live verification by forced failure; the standard delete set plus the same bounded extra-delete provision (up to 4 additional, total 8, stop on all-success) gives more samples, and any natural failure yields the hydration sample. If round 25 comes back clean, muse is complete (all backlog items implemented and live-verified except the live-only items: F5 needs Claude login, F8 auto-fallback end-to-end, D7 re-run, D1 production-path check, D6 not reproduced, ACK false negative needs a reproduced false-negative's `ackSamples`).

**Live verification of `b32a0d7` (2026-11-28, report pasted in chat): ALL FOUR ITEMS PASS — first fully-green round since the delete issue started.** **(1) Full suite PASS — 1076/1076, 0 fail, 0 skipped, fully green on Windows** (sixth consecutive fully-green suite; 294.2 s). **(2) ChatGPT delete PASS — the settle wait FIXED it.** One-off 2/2 `deleted` (16.5 s, 17.9 s), fan-out 2/2 `deleted` (ChatGPT 15.5 s / 16.6 s, Gemini 23.8 s / 23.9 s); **no `delete_menu_not_opened` this round**. Compared to r21 (same conditions: individual asks + 55 s intervals, 4/5 failed), r22 is 4/4 success. The settle wait (wait for the button rect to stabilize before phase 1) is the fix — the hydration/layout-settle race hypothesis is now supported by the outcome (though the failure path was not exercised, so the settle diagnostics themselves have no samples). **No `diagnostics.settle` samples were produced** (the failure branch was not triggered). **(3) ChatGPT `--code-task` PASS.** `status=completed`, `elapsedMs=282058` (4 min 42 s), `cleanup=deleted`; `attachmentPostSubmit: {confirmed:true, userTurns:2, matched:[true]}`; other evidence: `{userTurns:1, answerTurns:1, answerChars:1005, stopVisible:false, editorEmpty:true, pageError:null, lastProgressAgoMs:4135, stopVisibleForMs:0, stopSignalDegraded:false, replacedChars:0, clickMechanism:"trusted"}`. Provider side (per the §6.16 new acceptance criterion): recovered 199 files, baseline `b32a0d70b20e`, Node v22.16.0 / npm 10.9.2, Linux; `npm run check` PASS; **`npm test` ran the FULL suite this time** (1076 total / 1074 pass / 1 fail / 1 skip, 99,688.59 ms, exit 1) — the only failure is `cdp-stage.test.js:107` (known Linux-only; the provider's own attribution matches: `src/stage.js:114` only folds case on Windows). So the provider's environment DID fit the full suite this time (99.7 s, well under 300 s); the r21 truncation was likely environmental slowness that day. No patch, `git apply --check` N/A, no source files modified. **(4) Gemini Task PASS** — single provider + 2 fan-out all `completed` + `deleted`, `placeholderVerified=true`, no `gemini_mode_failed`. **Explicitly NOT covered this round:** the delete failure path (`delete_menu_not_opened`) and its settle diagnostics (4/4 success, failure branch not triggered); retention modes (`--no-cleanup`, `--conversation-id`) — the r22 task book did not list them, not run. **Round 23 is a verification-only round (no code changes)** targeting the same HEAD `b32a0d7` (bundle already in hand, no new bundle). Task book §6.17 covers: full suite; delete (one-off 2× + fan-out 2× + retention modes + a bounded extra attempt for settle samples — see below); code-task (same acceptance criterion); Gemini. **Settle-diagnostics minimal reproduction (user asked 2026-11-28, answered in the round-23 reply):** run the standard delete verification first (2 one-off + 2 fan-out); if all 4 succeed, run up to 4 ADDITIONAL one-off deletes (same 55 s spacing), for a total of 8 delete attempts; if any fails, record the full `cleanup.diagnostics` including `diagnostics.settle` — that is the sample. If all 8 succeed, STOP — do NOT run more deletes, do NOT throttle the browser, do NOT artificially degrade. Record "delete failure path: 未触发 (8/8 deleted)". The settle diagnostics are a diagnostic aid, not a feature needing live verification; their absence on a green round is expected and acceptable, because the fix's purpose is to PREVENT failures and a failure not occurring is the expected outcome.

**Live verification of `05b5773` (2026-11-27, REPORT-bbb13227.md): item 1 FAIL, item 3 partial, item 4 PASS, items 2 & 5 not triggered.** Suite on Windows 889/889 pass / 0 fail / 0 skipped (the Linux-only `cdp-stage:107` passes on Windows; 0 skipped). **(1) Background throttling FAIL — flag restoration did NOT fix submit-ignored.** D3 ask 3× all `send_unconfirmed` (126.8/129.6/130.1 s), `userTurns` all 0, editor still holds 55 chars, `submitAttempts=[click, enter-fallback]`, `clickMechanism` all `trusted`. **Decisive controls**: window moved on-screen + `/app` tab activated to foreground + probe confirms `visibilityState="visible"` → muse still `send_unconfirmed` (C1, 130191 ms); single `/app` tab activated, empty editor re-typed → muse still `send_unconfirmed` (C2, 126837 ms); **same Chrome, same profile, same attachment/prompt, neon `160091c` CLI → `completed` twice** (C3 19442 ms, C4 19187 ms, correct answer). Same Chrome process (pid 31588, port 35721, muse SAFE_START 22:14:41) reused; its command line contains the 4 restored flags. Conclusion: the difference is in the CLI/engine build, not the flags or tab visibility — the round-13 "tab visibility / background throttling is the root cause" inference is refuted (or at least insufficient). **(2) ChatGPT delete NOT TRIGGERED** (no run reached `completed`, cleanup never executed; fan-out itself failed with both providers `send_unconfirmed`). **(3) geminiMode PARTIAL** — Gemini 5 failed results have top-level `"geminiMode":"task"`; completed scenario not triggered; **ChatGPT turn top-level has `"geminiMode":"chat"`** (new bug from round-14 item 3: the fix copies `turn.geminiMode` whenever it is a `"chat"`/`"task"` string, but ChatGPT turns also carry `geminiMode="chat"` as a default — must scope it to Gemini turns only). **(5) Density limiter NOT TRIGGERED** (no successful submission to measure delay against). Environment events: clearing the last tab exited Chrome; a hand-written `browser.lock` missing `brokerPid`/`brokerInstanceId`/`brokerStartedAt` returned `lock_corrupt` until the lock was deleted and CLI used SAFE_START. Final round (round 15) to address: (1) submit-ignored root cause (diff muse vs neon, P0), (2) geminiMode scoped to Gemini turns, (3) engine-level Gemini default Task, (4) `--code-task` real git bundle.

**Round 13, item 1 — investigation (2026-11-27, code-only, no live browser): root cause NOT established; no production code changed.** The submit-ignored failure was compared muse `fa13075` vs neon `b2815a9` (read-only diff, no merge/port) and against the round-12 diff (`150dfd4` → `fa13075`). Elimination evidence: (1) Round 12 cannot be the cause on the code: the round-12 diff on `src/browser/driver.js`, `src/browser/adapters/gemini.js` and `src/engines/cdp-engine.js` touches nothing in `typePrompt` / `attachFiles` / the click dispatch — only F12 selector additions (`gemini.js:22` `sendSelector` gains `button[aria-label="发送"]`, without which the zh-CN button is not found at all), ACK per-poll diagnostics, the Enter guard, the default-Task mode, and code-task + `ackSamples` surfacing. "Round-12-introduced" is unsupported; "round-12-exposed" (same latent failure as round 8, which predates round 12) fits better. (2) `typePrompt` is behaviourally identical to neon's (same focus/select, `Input.insertText` at `driver.js:488`, same read-back; same `editorSelector`), and the engine order is identical in both (attach → `waitForComposerReady` → type → pre-submit re-verify → submit). (3) `attachFiles` differs from neon ONLY by the setter read-back (read-only) and the round-9 synthetic `input` + `change` dispatch (`driver.js:730-744`). The dispatch cannot be the poison: `scripts/d3-live-probe.mjs` performs the setter with NO synthetic dispatch and still observed a native `change` event (`changeEvents=[{ files: ["d3-attachment.txt"] }]`) with the input already consumed (`immediate.inputs=[]`) — i.e. `DOM.setFileInputFiles` itself fires a trusted `change` event and React consumes the file synchronously, so in the normal path the synthetic dispatch finds no file-holding input (`dispatched: 0`) and is a no-op. Corollary: the round-9 premise ("the setter alone never tells the page", `tests/cdp-attach-d3-f4.test.js:489`) is refuted by the project's own probe evidence, and the four post-round-9 deliveries (`078f7bd`, `b1e1e4a` ×2, `4f6577c`) correlate with the dispatch but do not prove it caused them. Removing the dispatch is NOT justified either: on any path where the setter does not fire, it is the only registration mechanism. (4) The click mechanism is not established either way: muse's `btn.click()` (`driver.js:1068`) delivered 4× on `078f7bd`/`b1e1e4a`/`4f6577c`, while neon uses a trusted `humanClickAt` (`neon driver.js:984`). The manual-trusted-click exoneration (REPORT-98994776 R3, round-8 probe) rests on a 3–4 s observation window, shorter than the known >10 s slow-registration floor (the `b1e1e4a` rounds delivered after the 23 s ACK window) — it rules out a fast submission, not the click mechanism. Switching to trusted clicks would be a blind fix and a neon port; forbidden without a discriminating live experiment. (5) Mode is not the discriminator: the pre-round-12 default was Chat (`150dfd4:src/engines/cdp-cli.js:803`, engine `geminiMode = "chat"`), and Chat-mode runs show both outcomes under that same default (round 8 fail 3/3; `078f7bd`/`b1e1e4a`/`4f6577c` success 4/4; `dcf7771` R3 fail); the neon control ran with no mode toggle (`geminiMode = null`, page default Chat). (6) What remains is Gemini-internal or server-side and unobservable from this VM (no browser, no live Gemini): app-internal upload-commit state (chip visible but attachment not committed), prompt-model desync, server-side risk control (see the round-13 direction: 2026-11-26 muse testing triggered `/sorry`). None has `file:line` evidence; none is testable here. Next live probe (no code change needed): on the SAME tab that fails, (a) run `scripts/d3-live-probe.mjs` and record `changeEvents` plus `setterInputFiles` / `changeEventDispatched` (attach success currently drops these diagnostics — they only appear in the `ATTACH_UPLOAD_FAILED` message); (b) after the CLI fails, dispatch ONE trusted mouse click on the send button and observe ≥60 s (not 3 s) before declaring it ignored, then read `userTurns` / `editorEmpty`; (c) record whether a second submit control exists. If the trusted click + 60 s still shows `userTurns=0` with the prompt retained, the click mechanism is excluded and the cause is in the pre-submit app state; if it delivers, the cause is the click mechanism and the fix is a muse-native trusted-click path, to be designed then — not ported from neon. Baseline suite on this branch (Linux, isolated `WFA_HOME`, serial): 824 tests, 822 pass, 1 fail (`cdp-stage.test.js:107`, the known Windows-only case), 1 skipped; `npm run check` green. No production files touched by this item.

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

**Status (2026-11-26): done at the read layer, awaiting live verification.** `pending > 0`
now blocks `completed` (returns `streaming` + `partial: true`); a `completed` candidate
must be confirmed by a second identical sample (bounded 2 s); every result carries
`partial: true/false` (`src/engines/cdp-read.js`). Caveat: adapter node-selection itself
was not touched — if live testing shows the DOM text handed to this layer is already
truncated, the remaining fix is in the adapter.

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

**Status (2026-11-26): measurement harness built, decision recorded as PROVISIONAL, awaiting
live measurement runs.** `src/stall-measurement.js` + `scripts/summarize-pauses.mjs` record
pause distribution; the tracker is wired into the completion poll loop
(`src/browser/driver.js` `pauseTracker`, `src/engines/cdp-engine.js`) and is opt-in via
`WFA_PAUSE_EVENTS_DIR` (or `deps.pauseEventsDir`), writing `<dir>/<requestId>.jsonl` and a
`pauseSummary` in turn evidence. 420 s is kept **provisionally** — one sample cannot
establish a distribution; revisit if p90 or any completed pause exceeds 420 s.

**Status (2026-11-26, fix merged, awaiting live verification): alive/dead stall
strategy implemented, 420 s is now a classification boundary, not a stall declaration.**
`src/stall-alive.js` (`createAliveStallPolicy`, `continuedWaitBudgetMs` default 600 s,
capped by `hardTimeoutMs`) is wired into `waitForCompletion` (`src/browser/driver.js`):
at the 420 s boundary a turn is declared `stalled` only if dead (page not answering reads
— `readTurnState` now reports `readOk` — or `pendingCount` 0 with no completion signal);
a paused-but-alive turn (page responsive, `pendingCount > 0`, no text growth) keeps
waiting and is re-classified every poll until progress resumes, the page goes dead,
the budget runs out, or the hard timeout hits. Decisions are recorded as `stall_*`
events in the same pause log (`recordDecision` in `src/stall-measurement.js`, printed by
`scripts/summarize-pauses.mjs`) and in turn evidence (`evidence.stallDecision` /
`evidence.stallDecisions`). ChatGPT keeps its existing `no_completion_signal` branch
unchanged. Still awaiting live runs to tell throttling from freeze — and the classifier
cannot tell server-side throttling from client-side background throttling; only the
recorded decisions plus later completion can separate them (see the procedure in
`src/stall-alive.js`). Branch acceptance that motivated this (Windows 2026-11-26):
5/5 background runs paused 38–52 s in, openPause 249–269 s at the 300 s cutoff, and the
visible control also timed out at 422.9 s — with a same-day throttling confound, so no
single cause is attributed.

**Status (2026-11-26, fix on `fix/d5-completion-detection`, awaiting live verification):
completion detection fixed for the stale-pending shape.** Live run1 (REPORT-02360b8c)
reproduced the failure the alive/dead strategy could not save: the page held 29,970
chars with no stop button, but the engine saw `answerChars` 43 and `pendingCount` 666
until the 900 s hard timeout, and the last `pause_start` sat unpaired for 828,596 ms.
Root causes, both fixed: (1) a merely present `pendingCount` refreshed `lastActivityAt`
on every poll, so `settled` could never become true while pending was stuck — activity
now means a change (answer text, pending count, or page-level full text); a missing
actions field now counts as "done" only when nothing is pending (`isActionsDone` in
`src/browser/driver.js`), matching the real Gemini adapter contract (null exactly when
pending is 0). (2) The adapter's `innerText` extraction lags in a background tab, so
`buildReadStateJs` (`src/browser/adapters/gemini.js`) now also reports `modelTextChars`
and `answerTextFull` (textContent-based); when the pending count and the full text are
both frozen for `stalePendingMs` (default: the 420 s stall boundary, NOT raised), the
stop button is gone, and no positive completion signal has appeared, the turn completes
as `completed_stale_pending` with the full text — confirmed by one fresh read (which
also re-activates the tab) before completing. A frozen full text below
`stalePendingMinChars` (default 1000) never completes through this path: observed
genuine thinking pauses all stuck at 18–25 chars. Residual risk is recorded in the
code: a genuine pause past 420 s with a long partial answer and no stop button cannot
be told apart from a completed-but-unfinalised one. (3) `createPauseTracker`
(`src/stall-measurement.js`) force-closes a pause open for `maxOpenPauseMs` (default
600 s) with a paired `pause_end` (`reason: "pause_timeout"`, `timedOut: true`);
timed-out pauses are counted separately and excluded from the duration percentiles
(`summarizePauses`, `scripts/summarize-pauses.mjs`). `stallTimeoutMs` default (420 s)
unchanged. D4 read-layer behaviour (`src/engines/cdp-read.js`: partial marking,
two-sample confirmation) untouched; regression tests in
`tests/stall-d5-completion.test.js` (15 tests, incl. both run1 halves and the
small-text / stop-visible negatives). Live re-verification: single run after ≥30 min
cooldown with restored tabs cleared, D4 re-verified in the same round, serial.

**Status (2026-11-26, live result REPORT-8ead8b4b): (a) PASS, (b) not live-verified
— runbook correction, no code change.** (a) The stale-pending fix works live:
`completed_stale_pending` at 453 s, 14,385 chars, `pendingCount=368` frozen,
`modelTextChars=14397`, stable ~420 s. (b) Pause pairing was NOT live-verified:
the broker was started **without** `WFA_PAUSE_EVENTS_DIR`, so `d5-pauses/` was
empty and no pause events were recorded — the env is read in the **broker**
process (`src/engines/cdp-engine.js:1006`), so exporting it only in the shell
that runs `wfa cdp ask` does nothing if the broker was already started
elsewhere. Runbook correction for the next live run: start (or restart) the
broker itself with `WFA_PAUSE_EVENTS_DIR` set, e.g.
`$env:WFA_PAUSE_EVENTS_DIR = "<EV>/d5-pauses"; wfa broker start`, and confirm
`<EV>/d5-pauses/<requestId>.jsonl` exists before the run; then run
`node scripts/summarize-pauses.mjs d5-pauses\*.jsonl` and check no open pause
exceeds 600 s and any timed-out pause appears as a paired `pause_end` with
`reason: "pause_timeout"`. (b) remains unit-test-only until that run.

**Status (2026-11-26, live result REPORT-c7ec2e6f.md): (b) partially
verified.** Pause events are now recorded for the first time
(`d5-pauses/2876e26b….jsonl`, 457 B; `completed_stale_pending`,
`lastProgressAgoMs=420296`, `pendingCount=474`, `modelTextChars=17271`),
but `pauseSummary={pauseCount:1, completedPauses:0, openPauses:1}` — a
completed pause pair (start+end) has still not been observed live. D5 (b)
stays open until a run records a completed pair.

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

**Status (2026-11-26): capture wired, gate unchanged, awaiting a real capture.** The
composer gate was NOT changed (no guessed fix). `src/browser/composer-capture.js` dumps
the stop control DOM + attributes + stop-state duration; the engine calls it when the
composer gate rejects with a stop-state reason or `typePrompt` throws `PROMPT_NOT_TYPED`
(`src/engines/cdp-engine.js`), writing `<home>/composer-captures/<requestId>.jsonl`
best-effort. No live occurrence was captured here.

**Symptom.** After an answer finishes, the composer can stay in a stop-state for up to ~45 s; a continuation
sent in that window is rejected with `PROMPT_NOT_TYPED` / `composer_stop_state`.

**Current state.** The composer gate only requires *editable + visible + no active stop button*. A continuation
sent on 2026-11-26 succeeded, and the long stop-state did not reproduce. The underlying cause is still unknown.

**Where.** `src/browser/driver.js` composer gate (`ready = editorEditable && editorVisible && !stopActive`).

**What is needed.** A capture from a real occurrence: DOM dump of the stop control, its attributes and how long
it stays. Without that, any change is guesswork.

---

### D7 — Cloudflare interstitial is not parked immediately (P2)

**Status (2026-11-26): done in code, awaiting live verification.** Detection reused
(`isChallengedState`, same condition as `waitForCompletion`); `parkChallengedTab`
navigates the tab to `about:blank` and reports `parked` in all three driver decision
points (`src/browser/driver.js`). A failed park never masks the
`human_verification_required` report.

**Neon alignment (2026-11-26, branch `fix/neon-hotfix-align`, from neon `5676132`):**
`waitForEditor` now also fast-fails on Google `/sorry` URLs
(`sorryUrlPattern = /\/sorry(?:\/|$|\?)/i` on the probe's `location.href`,
same 2-consecutive-polls threshold, same `parkChallengedTab` to `about:blank`
with `HUMAN_VERIFICATION_REQUIRED`) instead of waiting out `hardTimeoutMs`.
Cloudflare/title/password handling unchanged. Awaiting live verification: do
not loop-retry Gemini while the interstitial persists.

**Symptom.** When a Chrome profile is challenged, `chatgpt.com` serves a `请稍候…` page with an empty body. The
engine reports `human_verification_required`, but the challenged tab is left in place.

**Expected.** Detect the interstitial, switch the tab to `about:blank`, and report the state so a retry does not
inherit the challenged page.

**Where.** `src/browser/driver.js` page-state detection; `src/browser/launch.js`.

*(Good first issue — detection is already implemented elsewhere, this is about parking the tab.)*

---

### D8 — reading a background tab can hang until the tab is activated (P2)

**Status (2026-11-26): done in code (tab activation), awaiting live verification; window
focus explicitly UNVERIFIED.** `Target.activateTarget` (not `Page.bringToFront`) runs once
before the first read/wait poll and in the broker live-page probe
(`src/browser/driver.js`, `src/broker/client.js`). Background windows already start
off-screen (`--window-position=-2000,-2000`), but whether Chrome raises/focuses the
window on tab activation was not verified on Windows — if the live run shows focus
theft, that needs a window-layer follow-up.

**Symptom.** A background tab can be throttled or frozen by Chrome, so a read hangs or returns stale state
until the tab is activated.

**Expected.** Activate the tab before reading (or use a CDP call that does not require foreground), and keep the
window from stealing focus — the window layer is what is currently unverified.

**Where.** `src/browser/driver.js` read path; `src/browser/launch.js` window placement.

---

### D9 — Gemini may ignore a reused conversation key (P2, unverified)

**Status (2026-11-26): no code changed (unverified report), test procedure + harness
written, awaiting the live run.** `docs/gemini-conversation-reuse-test.md` (two-ask
procedure, pass/fail criteria, what to capture on failure) and
`scripts/gemini-conversation-reuse.mjs` (manual-run-only harness, requires explicit
`--key --prompt1 --prompt2`). Run it before treating this as a defect.

**Symptom reported earlier:** passing the same conversation identifier on consecutive turns produced a new
conversation each turn instead of continuing the stored one.

**Important context.** `--conversation-id` is a **local key**, not a cloud conversation id. The first use opens
a new conversation and stores its URL; later uses with the *same key* reuse that URL. On ChatGPT this works:
two consecutive `ask` calls with the same key returned `userTurns: 2` and kept the conversation title. The
Gemini case has not been re-tested with this same-key method.

**Next step.** Run the two-ask test against Gemini before treating this as a defect.

---

### D10 — Chrome launch restores every historical tab and can trigger Google `/sorry` (P1, 2026-11-26)

**Status (2026-11-26): removed in code, awaiting live verification.** `--restore-last-session` is gone from
`src/browser/launch.js`; the `oai-asli` justification is disproven (verified live 2026-11-26: a manually
launched Chrome without the switch, startup NOT "Continue where you left off", and no `oai-asli` cookie still
shows chatgpt.com logged in). Live re-verification: `wfa cdp login --provider chatgpt`, clean exit and
relaunch, `fetch('/api/auth/session')` still returns the user, and the launch no longer restores historical
tabs. User live verification (2026-11-26 17:21, manual no-flag `.cmd` launch, same profile): normal
`Browser.close` exit (`exit_type=Normal`) → restart pid 3320, no flag on the command line,
`gemini.google.com/app` composer=true/signin=false, 3 tabs, no history restore; force-kill (`taskkill /F /T`)
→ restart pid 39236, 3 tabs, no dirty-tab restore, chatgpt.com still logged in, 23 cookies, `oai-asli` = 0.
Real carriers: ChatGPT `__Secure-next-auth.session-token.0/.1` (persistent, exp 2027-02-24,
`hasAccessToken=true`); Google `SID`/`HSID`/`SSID`/`APISID`/`SAPISID`/`__Secure-1PSID`/`__Secure-3PSID`
(persistent, ~2028-01, unchanged by the kill). The closed loop "wfa itself launches Chrome then logs in"
was NOT run in REPORT-5b3e91ee.md — code + runtime (`buildChromeArgs` `has_restore=false`) + these manual
restarts verify the mechanism; the wfa-launched closed loop is still pending.

**Status (2026-11-26, live result REPORT-c7ec2e6f.md): closed loop PASS, D10
fully done.** wfa itself launched Chrome; two logins 10 s apart both returned
`logged in as bantams.reddy2h@icloud.com`, no manual login.

**Symptom.** Every Chrome launch passes `--restore-last-session` (`src/browser/launch.js:66`) so ChatGPT's
non-persistent `oai-asli` cookie survives a restart. On this machine one launch restored **19 tabs, 9 of them
Gemini**, all loading concurrently. Immediately afterwards every new Gemini navigation — the landing page and a
concrete `/app/<id>` conversation — was redirected to `https://www.google.com/sorry/…`, blocking live testing
until Google's risk control cleared.

**Observed while testing this branch.** 2026-11-26 14:37 the D5 run2 tab was redirected to `/sorry`; the relaunch
that followed restored 19 tabs (9 Gemini). The defect lives in `launch.js` and is shared by all branches.

**Why it matters.** There is no supported opt-out: the switch is hardcoded, `config.json` has no browser-args
key, and `tests/cdp-cli.test.js:1081` asserts the flag in every mode. Clearing `Default/Sessions/*` before a
launch did **not** prevent the restore in practice (cleared at 15:22, the next launch at 15:24 still restored
19 tabs), so the documented workaround is unreliable. `README.md:378-388` explains why the switch exists
(ChatGPT cookie), but not this cost.

**Impact.** Any Chrome restart can burn tens of minutes of Gemini quota and invalidate live runs; repeated
broker restarts amplify it.

**Evidence (2026-11-26).** 14:37 the D5 run2 tab was redirected to `/sorry`; the relaunch that followed restored
19 tabs (9 Gemini). On the same profile, `Default/Sessions/*` cleared at 15:22 was followed by a 15:24 launch
that still restored 19 tabs, and `ask` runs at 15:25:5x / 15:30:5x plus probes at 15:31 were redirected to
`/sorry` (landing page and `/app/ceeb4b6cc5ca503d` alike). Run record:
`reverdict/live-tests/20261126-1520-neon-hotfix/REPORT.md`.

---

### D11 — `wfa cdp cleanup` opens one new tab per conversation (P1, 2026-11-26)

Filed on `main` @ `aff0446`; recorded here for round 12. **Status (2026-11-27, fix round 12): done in code, awaiting live verification.** Bulk mode reuses ONE provider tab — navigating it to each conversation URL (the adapters' delete scripts are URL-specific, with a fresh-tab fallback if a navigate fails) — with randomized 4–6 s spacing between deletes and a 10–20 s pause between sessions; `--all` / `--keep-unfinished` / `--keep-named` implemented (`src/engines/cdp-cli.js` → `src/engines/cdp-cleanup.js`). `--keep-unfinished` consults the turn store (fail-closed toward keeping); `--keep-named` keeps stored sessions, which on this branch are all named continue-chat sessions. Per-branch reality was verified on `muse` before the change: the flags did NOT exist here either (same gap as `neon`), so this round implemented them rather than assuming main's F7 row. Live verification: bulk-delete a set of wfa-created conversations and confirm exactly one tab is used, only `createdByWfa === true` sessions are deleted, and the counts (deleted/failed/skipped) are reported honestly.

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

**Note (2026-11-27, verified on `main` @ `25db73c`).** Main's status-table F7 row says "Live pass" listing
`--task-id` / `--all` / `--keep-unfinished` / `--keep-named` and "one-shot asks auto-clean on `completed`",
while D11's text says those flags are not implemented in the `neon` tree — the two disagree. Round 12 must
verify per-branch reality on `muse` before touching cleanup code.

---

### D12 — `wfa cdp login` off-origin redirect interrupts manual login (P2, 2026-11-26)

Filed on `main` @ `c30a5d6`; recorded here for round 12. **Status (2026-11-27, fix round 12): done in code, awaiting live verification.** Default leaves the tab alone — manual login is never interrupted. With `--recover-off-origin` the 45 s / max-2 redirect still runs, but only after an in-page check finds no sign-in/2FA form (a probe failure fails closed, i.e. no redirect). The Chrome-close-on-exit issue is untouched (out of scope for D12). Live verification: start `wfa cdp login`, go through a slow manual login (password manager + 2FA, >45 s off-origin) and confirm the tab is never navigated back; then repeat with `--recover-off-origin` and confirm the redirect only fires off-form.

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
Verified on `muse` (`cdp-cli.js:345`, `:438`; `tests/cdp-cli.test.js:1280`, `:1340`).

**Evidence.** Manual login attempt on 2026-11-26: the command was interrupted while the user was signing in; the
45 s redirect path is the designed behavior. A separate issue (the command closing the Chrome it launched on exit)
is not covered by this item.

---

### D13 — Windows concurrent lock publication fails with `fs.rename` `EPERM (-4048)` (P1, 2026-11-27)

Filed on `main` @ `57bc092`; recorded here for round 12. **Status (2026-11-27, fix round 12): done in code, awaiting Windows live verification.** The `.ready` file is now the choosing marker itself (`src/broker/turn-lock.js`): the complete record is written into `.ready` and renamed onto a `.lock` pathname that does not exist — atomic on Windows, structurally incapable of the EPERM-from-overwriting-an-open-file failure. Contenders treat `*.lock.ready` as choosing (never parsed); the `.ready`-first probe order closes the straddle hole. `broker.lock` (`src/broker/lifecycle.js`) is unlinked under the reclamation guard first, then the temp file is renamed onto the absent pathname. No EPERM swallowed, no unbounded retries, no global serialization; exclusivity preserved. This Linux VM cannot reproduce the Windows EPERM — proof is the mechanism + Windows-semantics mock tests (fail on pre-fix) + repeated concurrency runs. Live verification (Windows, repeated 5× each): `node --test --test-concurrency=1 --test-timeout=20000 tests\turn-lock-scope.test.js tests\instance-lock-stale.test.js` plus the broker 8-concurrent test; expect no `EPERM (-4048)` and no `INVALID_ARGUMENT`.

**Read-path follow-up (2026-11-27, round 13 item 2, REPORT-98994776 §2):** round 12 fixed only the rename path. The read path in the same file (`readClaim`: `fs.readFile` on the `.lock`, `fs.access` on the `.lock.ready` probe) threw on any non-`ENOENT` error, but on Windows a file in delete-pending after the holder's `fs.rm` opens with `EPERM`, not `ENOENT` — the 824-test Windows run failed exactly the two turn-lock tests on this, and single-file reruns failed 5/5. Fix: both probes retry `EPERM` only, at most 10 attempts 20 ms apart (attempt-counted bound, using the injected `sleep`), until the read settles (record present, or `ENOENT` = no lock); a persistent `EPERM` still throws, so a genuine permission error is never swallowed and exclusivity is unchanged. Covered by three Windows-semantics mock tests in `tests/turn-lock-scope.test.js` (transient EPERM retried; persistent EPERM on the lock read and on the `.ready` probe still throws, bounded) — all three fail on pre-fix code (stash-verified) and pass after. Same Windows live-verification command as above; expect no `EPERM` in the turn-lock tests.

**Symptom.** Under 8-way concurrent contention (`tests/instance-lock-stale.test.js` and `tests/broker.test.js`),
`fs.rename('.../*.lock.ready', '.../*.lock')` in `src/broker/turn-lock.js` (and `broker.lock` overwrite-rename in
`src/broker/lifecycle.js`) intermittently fails on Windows with `EPERM (-4048)`. Changing `TEMP`/`TMP` drive
does not eliminate the failure.

**Expected.** Concurrent lock acquisition on Windows must preserve strict single-owner exclusivity and atomic
complete JSON publication without intermittent `EPERM` failures, without ignoring `EPERM`, without unbounded
retries, and without global serialization.

**Code fact (2026-11-27).** `src/broker/turn-lock.js` creates an empty `.lock` placeholder and then overwrites
it via `fs.rename(readyPath, lockPath)` while competing contenders poll `fs.readFile(lockPath)`. On Windows
NTFS, overwriting an existing file that another handle or scanner has open returns `EPERM`. `src/broker/lifecycle.js`
similarly overwrites `broker.lock` via `fs.rename(temp, lockPath)` while unguarded optimistic reads occur.

**Note (2026-11-27).** This is the likely root cause of the Windows flakes already seen on `muse` builds:
`turn-lock-scope.test.js` EPERM rename (2 pass / 1 fail isolated) and `tests/broker.test.js` "8 concurrent
different turns complete without cross-talk" → `INVALID_ARGUMENT` (isolated 1 fail / 1 pass on Windows; 5/5 pass
on this Linux VM). Both were recorded as watch items; D13 now names the mechanism.

---

## Planned work

### F1 — Gemini "Task" mode over CDP (P1)

**Status (2026-11-26): done in code, awaiting live DOM verification.** `--gemini-mode
chat|task` (separate flag; `--mode` stays the window mode), toggle in the Gemini adapter
(selectors carried over from the removed `gemini-mode.js`, `aria-pressed` as state signal),
mode recorded on the turn (`geminiMode`, `evidence.geminiMode`), fail-closed with
`GEMINI_MODE_FAILED` before typing. Broker passthrough wired by the coordinator
(`src/broker/turns.js` accepts `geminiMode`, runner forwards it). **Fix round:** the
`POST /turns` allowlist in `src/broker/server.js` was dropping `geminiMode` (branch
acceptance: `--gemini-mode task` silently ran as Chat), so it is now passed through,
persisted/restored, included in the request hash, and accepted by `wfa broker ask`
(`src/broker/cli.js`); broker-layer regression tests in
`tests/broker-turn-fields-f1-f4.test.js`. **Fix round 2 (2026-11-26, branch
`fix/f1-task-mode-poll`):** live verification found the toggle failing in 0.7–3 s
with `task_mode_control_not_found` — the Task control renders after
`waitForEditor` and the toggle checked only once. `buildTaskModeJs`
(`src/browser/adapters/gemini.js`) now polls for the control, bounded to 5 s
at a 100 ms interval (segment selector first, then
`button.gem-segmented-button-action` with Task text, then the label
fallback), and for task mode verifies `aria-pressed="true"` plus the
composer placeholder becoming `Describe a task` (new distinct reason
`task_mode_placeholder_not_confirmed` if it never does); still fail-closed
with `GEMINI_MODE_FAILED` before typing when the control never appears.
Regression tests in `tests/adapters-f1-f5.test.js` (late control, action
selector, never-appears, placeholder-unconfirmed, already-pressed).
Selectors are UNVERIFIED against the current Gemini DOM.

**Fix round 4 (2026-11-26, branch `fix/f1-task-mode-send`):** live re-verification
(REPORT-5b3e91ee.md) showed the mode switch passing 2/2 but both asks ending
`send_unconfirmed` after 30 s — the editor still held the prompt, `user-query` = 0,
yet `sendCommittedAt` was set and the CLI warned "prompt was already sent". Two
defects: (1) `submitTurn` (`src/browser/driver.js`) treated a dispatched `.click()`
as proof of submission with zero verification; (2) `sendCommittedAt` was stamped at
send-intent time in `src/engines/cdp-engine.js` before the send. Now `submitTurn`
polls the completion wait's own ACK (editor emptied or a new user turn) for up to
5 s after a click; on a verified no-op click only it tries exactly one Enter
keyDown/keyUp and re-checks; otherwise it throws `SEND_UNCONFIRMED`.
`sendCommittedAt` is stamped only from `submitTurn`'s verified return. The 5 s
placeholder poll and mode-switch code are unchanged. (Fix round 11, 2026-11-26:
the ACK bound is now 30 s per wait, raised from 5 s — D3 live evidence showed
attachment submissions registering after 10 s — and a visible stop button now
also counts as ACK; see the D3 status line.) Regression tests in
`tests/browser-driver.test.js` (fake Task-mode composer: click no-op, Enter
submits; both no-op fails closed) and `tests/adapters-f1-f5.test.js` (no
`sendCommittedAt` on `SEND_UNCONFIRMED`, intent journal kept). Awaiting live
re-verification: `wfa cdp ask --provider gemini --gemini-mode task --prompt
"reply with one word: TASKMODE_OK_2026" --json` — pass requires turn `completed`,
Task `aria-pressed="true"`, placeholder `Describe a task`, `sendCommittedAt`
non-empty, AND a user turn visible on the page (not `send_unconfirmed`). If it
still shows `send_unconfirmed`, it now fails fast (≤ ~10 s) with no
`sendCommittedAt` — capture the live probe instead of retrying: at three moments
(before mode click / after placeholder confirms / after the failed submit) list
all `button[aria-label*="Send"], button[aria-label*="发送"],
button[type="submit"]` with `aria-label`, `disabled`, `isConnected`, bounding
rect, and whether each is inside `rich-textarea`'s composer vs another composer
instance (count `rich-textarea` / `[contenteditable="true"]` elements); the Task
composer's submit control if any with a different label; editor `innerText`,
`user-query` count, and whether a real Enter keypress in the focused editor
submits.

**Fix round 12 (2026-11-27): default is now Task.** Per requirements §一.3, `wfa cdp ask` and `wfa broker ask` now default `geminiMode` to `task` for new Gemini sessions; `--gemini-mode chat` is the opt-out and is now forwarded explicitly. Non-Gemini and fan-out runs are unaffected (the mode is never forwarded there). The engine default (`runCdpTurn`) stays `chat` for turns created without a mode — direct API turns without `geminiMode` still run Chat. One test update outside the mode files (`tests/broker-turn-fields-f1-f4.test.js:245`). Live re-verification: the same `TASKMODE_OK_2026` ask WITHOUT `--gemini-mode` must now run in Task mode.

**Fix round 7 (2026-11-26): live-verified PASS, F1 fully done.** Live run on
`muse` @ `613c099` (REPORT-c7ec2e6f.md §6.1): `status=completed`,
`text="TASKMODE_OK_2026"`, `geminiMode.applied=true`,
`placeholderVerified=true`, `sendCommittedAt=1795687047485`, `userTurns=1`,
23.1 s. The round-4 send fix works live; no further F1 work is open.

The Gemini web UI has a Task mode that runs code in a sandbox with Node.js and `git apply --check`. The CDP path
only ever reaches Chat mode, so the CLI cannot use that capability. The old `gemini-mode` command has been
removed; the CDP path needs the mode toggle in the page plus adapter state for it.

### F2 — concurrent multi-provider runs with per-provider artifacts (P2)

**Status (2026-11-26): done in code, awaiting live verification.** `wfa cdp ask
--providers chatgpt,gemini` (no new verb — `wfa compare` does not exist on this branch),
per-provider `<runDir>/<provider>/response.md` + `fanout.json`, `--serial` forces global
serial, retry via `--retry-provider` only for definite pre-submit failures with
`sendCommittedAt == null` (never an uncertain auto-resend). Engine cap: 1 in-flight per
provider, at most 2 across providers. Note: broker queue defaults in code are 4/8 vs
README's stated 1/2 — pre-existing inconsistency, not changed here.

Send the same brief to several providers in parallel, write each answer to its own file, and allow retrying a
single failed provider without touching the others. Must compose with the existing per-provider and global
scheduling limits.

### F3 — extract `FILE:` blocks from answers to disk (P2)

**Status (2026-11-26): done in code, including the CLI consumer.** Integrity self-check
(block counts, fence pairing, hunk line counts) in `src/stage.js`
(`verifyFileBlockIntegrity` / `extractFileBlocksToDisk`); truncated input is refused
before anything is written, output inside a repo is refused, writes are hash-verified
with a `manifest.json`. CLI wired by the coordinator: `wfa cdp extract --input
<answer.md> --out-dir <dir> [--json]`.

Answers frequently contain complete file contents in fenced blocks. Turn that into files on disk, with an
integrity self-check (block counts, fence pairing, hunk line counts) so a truncated answer cannot be written as
a valid file.

### F4 — download attachments produced by providers (P2)

**Status (2026-11-26): done in code, awaiting live verification.** `src/browser/downloads.js`
(`Page.setDownloadBehavior` with `Browser.setDownloadBehavior` fallback, size-stable
wait, SHA-256 verification, distinct fail-closed codes) + download-click hooks in both
adapters + engine wiring by the coordinator: `wfa cdp ask --download-dir <dir>` captures
after a completed turn and records `downloads[]` on the turn (broker copies it through).
**Fix round:** the `POST /turns` allowlist in `src/broker/server.js` was dropping
`downloadDir` (branch acceptance: `--download-dir` never reached the capture), so it is
now passed through, persisted/restored, and accepted by `wfa broker ask`; broker-layer
regression tests in `tests/broker-turn-fields-f1-f4.test.js`.
Download-control selectors are best-effort and UNVERIFIED against the live DOM.

Currently there is no download capability at all: no `Page.setDownloadBehavior`, and the `downloads` field in
turn records is always `null`. Collecting an attachment a provider produced requires clicking the download and
capturing it, with size/hash verification.

*Upload (D3, D4) and download are separate paths; do not merge them.*

### F5 — Claude web adapter (P3)

**Status (2026-11-26): partially done — adapter + full gating wired, awaiting live DOM
verification.** `src/browser/adapters/claude.js` implements the provider interface
(login probe, answer/read state, filename-verified attach, download hook, delete hook)
and is registered in engine, CLI, broker turn validation, turn store, conversation
store and read path (coordinator wiring). All Claude selectors are UNVERIFIED against
the live Claude DOM. Fan-out stays `chatgpt,gemini` for now. **Fix round:** code-level
review only — all 14 shared adapter exports present with correct shapes, no D3-style
free-variable bug, registration complete in all 14 places; no conformance fix was
needed. One flag for the live run: `editorSelector = 'div[contenteditable="true"]'` is
extremely broad and may match a non-composer node — only a live DOM inspection can pick
the right hook.

Login flow plus a DOM adapter, following the existing provider adapter interface.

### F6 — human-like pacing (P3)

**Status (2026-11-26): done in code, awaiting a live timing check.** Pacer/stagger/
cooldown are configurable (`resolvePaceConfig`, `resolveStaggerConfig`,
`resolveMinIntervalMs`; defaults unchanged 1–2 s per action, 4–6 s per batch) and the
config is threaded: `pace` in `DEFAULT_CONFIG`, validated in `loadConfig`, loaded by
the broker starter and passed to `runCdpTurn` via `deps.config`
(`src/engines/cdp-engine.js`). `WFA_NO_PACE=1` still disables pacing.

Configurable delays between actions (1–2 s per action, 4–6 s per batch, randomised) to reduce the chance of
rate limiting.

### F7 — clean up conversations created by a run (P3)

**Status (2026-11-26): done — explicit trigger implemented.** The store records
`createdByRun`/`createdRunId` and `cleanupCreatedConversations` deletes exactly
that set (never pre-existing; idempotent; dry-run/missing-hook report
`wouldDelete`); the engine flags a newly opened conversation at save time
(`src/engines/cdp-engine.js`). The trigger is now the explicit user-invoked
`wfa cdp cleanup` command (`src/engines/cdp-cli.js` → `src/engines/cdp-cleanup.js`,
`--provider`/`--conversation-id`/`--run-id`/`--dry-run`/`--json`); a dry run
lists `wouldDelete` without opening a browser, a real run opens Chrome once
only when there is something to delete. **Fix round 12 (2026-11-27, item 6 — #22 auto-cleanup): automatic post-run deletion is now wired.** A one-off session (no `--conversation-id`) is deleted from the provider and its tab closed once the turn `completed` and the result is persisted; named continue-chat sessions, non-completed turns, `--no-wait` runs, and `--no-cleanup` are always kept, and a cleanup failure never fails the ask. One-off runs never write a conversation-store record, so the delete goes by the turn's own `conversationUrl`. Works on both `wfa cdp ask` and `wfa broker ask --wait`. Live verification: run a one-off ask to `completed`, confirm the conversation is deleted and the tab closed; repeat with `--no-cleanup` and with `--conversation-id` and confirm both are kept. **Fix round 13 (2026-11-27, item 7 — fan-out auto-cleanup gap):** item 6 wired only single-provider asks; fan-out runs left their one-off sessions behind. The same rule now applies per provider in `src/engines/cdp-cli.js` (`cleanupFanoutResults`, after staging, before printing) to `wfa cdp ask --providers` and `--retry-provider`: only `completed` one-off turns, by the turn's own `conversationUrl`, `--no-cleanup` and named (`<conversation-id>:<provider>`) sessions kept, cleanup failure never fails the ask. (Fan-out lives only in `wfa cdp ask`; `src/broker/cli.js` has no fan-out entry.) Live verification: run a one-off fan-out to `completed`, confirm each provider conversation is deleted; repeat with `--no-cleanup` and with `--conversation-id` and confirm both are kept.

Delete only the conversations this tool created, never pre-existing ones. Requires the adapter to track the
conversation it opened.

### F8 — GitHub read failure fallback (P3)

**Status (2026-11-26): done — CDP path wired; ask-bridge unchanged.**
`classifyProviderError` detects `REPO_UNREADABLE` (sentinel before
the completed-response guard), `selectRepoFallbackTransport` prefers attached archive
over inline bundle, `decideRepoFallback`/`recordRepoFallback` (`src/repo-fallback.js`)
produce a deterministic follow-up turn (new request id, bundled input, never the
original prompt). The CDP path now calls them: `wfa cdp ask` (`src/engines/cdp-cli.js`
→ `src/engines/cdp-repo-fallback.js`) detects the sentinel on the completed turn
and submits exactly one follow-up turn through the broker (same conversation,
new request id, attached archive or inline bundle). The broker POST /turns
allowlist now forwards `files` (`src/broker/server.js`, `src/broker/turns.js`) so
the attached archive actually reaches the runner. The ask-bridge path still only records
the manual command. Live-run validation still outstanding.

**Fix round 12 (2026-11-27, items 9 + 11): `--code-task` and the verification fallback.** `wfa cdp ask --code-task` (and `wfa broker ask --code-task`) auto-packages the working tree with the existing `--bundle-repo=zip` path (`archiveRepository`), attaches the archive, and appends verification instructions scoped to the provider's verified sandbox ability: ChatGPT runs `git apply --check` + full `npm test` itself; Gemini Chat (no git/node) and Claude (unverified) deliver a `diff -u` patch for the local agent to apply, check and test; Gemini Task (Node 18 < >=22.15) checks what it can and still hands over a patch. The local apply/check/test is execution, not thinking (rule #11). Rule recorded in `docs/provider-capabilities.md` (§验证兜底). Live verification: run a `--code-task` ask on ChatGPT and confirm the bundle attaches and the provider reports apply-check + full test results; run the same on Gemini Chat and confirm a `diff -u` patch is delivered with no claim of having run checks.

When a provider cannot read the referenced repository, fall back to an inline source bundle or an attached
archive automatically instead of returning `REPO_UNREADABLE` and stopping.

### F9 — Skill slimming (P3)

**Status (2026-11-26): done.** `skills/web-first/SKILL.md` 41 → 32 lines: state table
10 rows → 5 grouped rows, `wfa send` paragraph folded into the command line, added the
missing never-write-generated-code-into-repo rule, pointer to `README.md` /
`wfa cdp --help` instead of inlined reference. Every command/state was verified
against the real CLI. Note (pre-existing, outside this change): `README.md:27` still
says code is written via `wfa apply --confirm`, but `wfa apply` is in the
`LEGACY_REMOVED` set in `src/cli.js`.

The packaged Skill carries a large instruction document. Reduce it to what changes behaviour, and stop the agent
from over-thinking when the user explicitly names `wfa`.

### F10 — Humanized keystroke timing & curved mouse trajectories (P3, deferred)

Filed on `main` @ `57bc092`. Add optional human-like per-keystroke timing distributions (hold duration /
rollover) for short inputs and curved mouse trajectories (Fitts' law / Bezier path) before CDP clicks. Deferred
as lower priority than randomized CDP mouse clicks, isolated-world evaluation, and inter-batch pacing.

**Status (2026-11-27, fix round 13, item 6): done in code, awaiting live verification.** `src/browser/humanize.js`:
`planKeystrokes` (hold 50–140 ms, gap 30–160 ms, 5% long pause, 15% rollover — pure function of a seeded
random), `typeHumanizedKeys` (real `Input.dispatchKeyEvent` pairs, rollover defers keyUp past the next keyDown),
`computeBezierPath` (cubic, randomized perpendicular control offsets), `fittsDuration` (a=60, b=140, clamped
80–900 ms), `randomApproachStart` (150–400 px away). Defaults: keystroke timing is OPT-IN (`humanizedTyping`
option or `WFA_HUMANIZED_TYPING=1`) and short inputs only (≤200 chars, longer silently uses the bulk path);
curved trajectory is DEFAULT-ON for the trusted click (the backlog marks only the keystroke timing
"optional"), kill-switch `WFA_MOUSE_TRAJECTORY=direct` or `mouseTrajectory: "direct"`. `typePrompt` returns
`humanized: true|false`; the read-back verification is identical on both paths, and the value-kind editor
selects all before typing (the bulk setter path is untouched when not opted in). Live verification needed:
humanized typing on both editor kinds (contenteditable + textarea) on a zh-CN UI — key-event insertion is
the real-user path but unproven against the React registration issue behind round-12 D3; Bezier approach
timing on a real send click.

### F11 — Default-ON debug issue logging & repro-only Skill rule (P2)

Filed on `main` @ `57bc092` (requirements §一.4). Enable a default-ON debug mode (opt-out via CLI flag or env
var) that records failed `wfa` commands with bounded log size/rotation and provides a command for local agents
to append reproduction steps. Update the Skill so local agents only record how to reproduce `wfa` issues and
never modify or fix `wfa` itself.

**Status (2026-11-27, fix round 12): done in code.** Default-ON debug log (`<WFA_HOME>/debug.log`, JSONL, max 200 entries / 256 KiB, atomic temp-file + rename, oldest pruned first) records failed `wfa` commands automatically; opt-out via `--no-debug-log` or `WFA_DEBUG_LOG=0`. `wfa debug show [--limit N] [--json]` views entries; `wfa debug repro --task-id <id> --step "..."` appends reproduction steps. The log never records prompt/response contents (argv sanitized to flag names + an allowlist of values). Skill gained one line (32 → 33 lines): local agents only record how to reproduce a `wfa` issue and never modify or fix `wfa` itself. Caveat (by design): concurrent `wfa` processes appending simultaneously can lose an entry (read-modify-write race); the store lock was deliberately not reused.

### F12 — Bilingual EN/ZH web UI support for ChatGPT and Gemini (P2)

Filed on `main` @ `57bc092` (requirements §三.6). Ensure all core interactions on ChatGPT and Gemini (send,
stop, readback, file upload, Gemini Chat/Task mode switching, login detection, and conversation deletion) work
consistently on both English and Chinese web UIs.

**Note (2026-11-27, live verification of `4f6577c`).** Pristine `4f6577c` cannot run D3 on a Chinese UI at
all: `uploadTriggerSelector` only has English `Upload & tools` (Chinese UI shows `上传和工具`) and
`sendSelector` only matches `Send message` / `发送消息` while the button is actually
`button[aria-label="发送"]`. The verification ran on temporary patches taken from `neon` `c14af7b` (patch 18),
which are NOT in `muse`'s code. A `muse`-native bilingual implementation is still missing; see
`BUG-2026-11-27-GEMINI-ZH-SEND-SELECTOR.md`.

**Status (2026-11-27, fix round 12): done in code, awaiting live verification on a zh-CN UI.** Implemented natively on `muse` (no neon port): Gemini `sendSelector` gained `button[aria-label="发送"]` (`gemini.js:22`); `uploadTriggerSelector` gained `button[aria-label="上传和工具"]` (`gemini.js:235`); the upload menu lookup gained a text fallback (`Upload files` or `上传`); the Gemini login probe gained `Google Account` / `Profile` variants (`gemini.js:460,462`). Audit: Gemini stop/Task/download/challenge/read-state/delete selectors and ChatGPT's selectors were already bilingual — no change there. Two gaps remain: (1) the `cdp login` fallback probe in `src/engines/cdp-cli.js` (used only when an adapter lacks `buildLoginProbeJs`) gained the same two EN variants in a follow-up commit, but the live EN-UI login path still needs a real check; (2) ChatGPT `fileInputSelector` is Chinese-only (`input[type="file"][aria-label="附加文件"]`) — the English literal is ungrounded, so it needs a live EN-UI probe before it can be fixed. Live verification (zh-CN UI, `broker stop` first): the D3 ask must reach `completed` with no `upload_trigger_not_found` / `ATTACH_UPLOAD_FAILED`; also capture the exact live Gemini upload-menu text (if it is `上传文件`, add it as a literal).

### F13 — Stealth & humanization hardening (P2)

Filed on `main` @ `57bc092` (requirements §三.4, §三.5). Reduce automation detection surface while keeping
`background` mode non-intrusive: auto-detect host timezone (skip timezone override when host is already
`Asia/Tokyo`), subtract unnecessary Chrome launch flags, use trusted CDP mouse clicks with randomized target
points, evaluate DOM probes in isolated worlds where possible, and add randomized inter-batch long pauses for
bulk operations.

**Status (2026-11-27, fix round 13, item 5): done in code, awaiting live verification.** `src/browser/humanize.js`
(new): `resolveHostTimezone`/`shouldOverrideTimezone` (Intl host detection; override skipped only when the host
is already `Asia/Tokyo`), `randomPointInRect` (seeded, 15% inset), `dispatchTrustedClick` (move/press/release via
`Input.dispatchMouseEvent`), `evaluatePage`/`ensureIsolatedWorld` (`Page.createIsolatedWorld` with transparent
main-world fallback on unsupported/stale worlds). `attachTab` returns `{ hostTimezone, timezoneOverridden }`;
`submitTurn` clicks via the trusted path with a JS `.click()` fallback when no usable rect comes back, and
reports `clickMechanism: "trusted" | "js-fallback"` (return `method` stays `"click"`); a trusted click that
throws mid-sequence reports `SEND_UNCONFIRMED` and never falls back. Launch flags removed:
`--disable-background-networking`, `--disable-background-timer-throttling`,
`--disable-backgrounding-occluded-windows`, `--disable-renderer-backgrounding` (background-tab liveness stays
with `Target.activateTarget`, D8). Inter-batch pauses were already implemented (10–20 s between cleanup
sessions, 4–6 s between deletes); this round adds the missing regression test. ACK判定、fail-closed 原则、Enter
fallback 均未动；`typePrompt`/`attachFiles` 的求值路径未动（D3 敏感路径）。Live verification needed: trusted
click on zh-CN UI with attachment (round-12 D3 submit-ignored was on JS click; a trusted click may behave
differently), background-tab behaviour without the four flags, and timezone skip on a Tokyo host.

---

## Out of scope

- Adding an MCP server or a Codex compatibility layer.
- Copying or vendoring ask-bridge browser-control code.
- Adding a second browser automation engine.
- Auto-resending an uncertain prompt.
- Writing provider-generated code directly into a user's repository without an explicit apply step.

## Related documents

- [`known-issues.md`](known-issues.md) — upstream ask-bridge defects (U1–U19) with wfa-side workarounds.
- [`UPSTREAM.md`](UPSTREAM.md) — reviewed ask-bridge commit and interface contract.
- [`../CONTRIBUTING.md`](../CONTRIBUTING.md) — scope, test expectations, upstream change procedure.
