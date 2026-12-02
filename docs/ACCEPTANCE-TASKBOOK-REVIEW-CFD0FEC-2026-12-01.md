# WFA main cfd0fec — Independent Review Acceptance Taskbook

Date: 2026-12-01
Base: `cfd0fec68f06c1621ea074220dca68ea6872be5a`
Reference snapshots: `neon` `5592214e252d0ff0a9e40d60ea774e9c67ea017d`; `muse` `b8ae1df05957abf338661c5573cc6831584925a2`
Scope: review patch, background Chrome lifecycle correction, D3 ChatGPT image-preview evidence collection, and regression acceptance.

## 1. Execution boundaries

- Work only from the exact `main` base above. Treat `neon` and `muse` as read-only references; do not merge or cherry-pick either branch wholesale.
- Do not commit, push, publish, deploy, or alter the remote repository.
- Do not edit the desktop CMD file or any existing user Chrome profile as part of this task.
- Preserve Provider Risk Stop, Gemini Quarantine, 4-per-provider / 8-total generation capacity, per-provider submit gates, and the existing fail-closed attachment behavior.
- Do not add stealth flags, anti-throttling flags, humanized typing/cursor paths, challenge bypasses, account switching, or proxy switching.
- No live rate-limit, HTTP 429, CAPTCHA, Cloudflare, identity-verification, or Gemini tests. Gemini remains quarantined; do not open, probe, log in, submit to, read, or clean up a Gemini page.
- The D3 census script is read-only. A live ChatGPT upload for evidence collection requires separate explicit user authorization; do not submit a prompt during the census stage.

## 2. Confirmed source evidence

### 2.1 Background window behavior

The supplied Windows report establishes:

- Background Chrome now starts with `windowState=normal`, `left=-2000`, `top=-2000`, size `1440x1200`; WFA no longer passes `--start-minimized`.
- Adopted-browser execution no longer calls `Browser.getWindowForTarget` / `Browser.setWindowBounds` to minimize the window; anchor-tab keepalive remains.
- Three `wfa cdp open` runs reused the same Chrome PID, CDP port, profile and target; each reported `navigated=false` and `activatedTab=false`.
- The CMD simulation exited while Chrome and Broker remained alive.
- Foreground PID was unchanged during the background operation.

The supplied local fixture also establishes that both off-screen-normal and minimized windows can report `document.visibilityState="hidden"`. Both had a 34x34 trigger rectangle and a successful `elementFromPoint` hit. The fixture did **not** reproduce a 0x0 trigger. Therefore:

- Removing WFA-driven minimization is accepted as the conservative lifecycle correction.
- Do not claim that off-screen pages are `visible`.
- Do not claim that minimization universally causes a 0x0 hit target.
- A prior live ChatGPT observation correlated minimization with a failed photo-menu interaction; treat that as provider-specific evidence, not a general browser invariant.

### 2.2 D3 ChatGPT image upload

The supplied v6 report establishes:

- PNG, JPG, PNG+JPG and TXT+PNG all failed before submit with `ATTACH_UPLOAD_FAILED`.
- `Page.fileChooserOpened` arrived and `DOM.setFileInputFiles` returned successfully.
- One-image cases reported 4 preview-like nodes / 3 visible; the two-image case reported 8 / 6 visible.
- `chipTexts` were empty and `sendCommittedAt=null`.
- DOCX passed as a control.

This does not establish a one-to-one mapping between DOM nodes and files, nor prove that the preview nodes belong to the active composer. Do not treat chooser success, setter success, empty-text nodes, or raw node counts as upload proof. The production verifier must remain fail-closed until both pre-submit and post-submit identity signals are evidenced.

### 2.3 Branch review

`main` is the implementation base. `neon` and `muse` are substantially diverged reference snapshots. Their code and docs were inspected selectively; no wholesale merge is justified. Do not import humanized input, anti-detection behavior, or unrelated refactors.

## 3. Patch contents

The review patch should:

1. Remove `--start-minimized` from background Chrome launch.
2. Remove WFA's run-time minimize call for adopted Chrome while retaining anchor-tab keepalive.
3. Update D8/D19 documentation to distinguish minimized state from off-screen state and state that off-screen pages may remain `hidden`.
4. Correct stale baseline/status text in `docs/backlog.md` and record the v6 D3 failure accurately.
5. Add `buildAttachmentPreviewCensusJs()` and `scripts/d3-chatgpt-preview-census.mjs`. These collect structure/geometry/metadata only; they do not alter attachment verification or send behavior.
6. Add regression coverage proving the census expression contains the required diagnostic anchors and no click, dispatch, upload, navigation, or fetch action.

No runtime dependency is added. The D3 verifier itself is deliberately unchanged.

## 4. Local acceptance — required before any Windows/live check

Run from a clean checkout at the base commit:

```powershell
git status --short
git rev-parse HEAD
git apply --check .\wfa-main-cfd0fec-complete-review.patch
git apply .\wfa-main-cfd0fec-complete-review.patch
git diff --check
node --version
npm run check
npm test -- --test-concurrency=8
node --test tests/cdp-cli.test.js tests/cdp-engine-conversation.test.js tests/cdp-read.test.js tests/cdp-attach-d3-f4.test.js tests/r15-item1-focus-emulation.test.js tests/r34-login-background.test.js tests/cdp-read-d2-fix.test.js tests/r46-claude-read-clean.test.js
node scripts/d3-chatgpt-preview-census.mjs --help
```

Acceptance expectations:

- `HEAD` remains the exact base until the user separately authorizes a commit.
- `git apply --check` and `git diff --check` pass.
- `npm run check` exits 0.
- Full suite has no failures; on non-Windows hosts, the Windows-only case-insensitive include test may be skipped.
- Focused regression set passes.
- The census `--help` path exits without opening CDP.
- `git diff` contains only the intended patch files and this taskbook.

Reference result from this review environment: Linux / Node v22.16.0; syntax check PASS; full suite 970 total, 969 pass, 0 fail, 1 Windows-only skip; focused eight-file set 184/184 PASS.

## 5. Windows background lifecycle acceptance

Use a dedicated, disposable `WFA_HOME` and a dedicated profile. Do not use the unrelated `_wfa-alt-home` profile or its stale lock.

1. Start a background-mode Chrome through WFA.
2. Verify the window is `normal`, not minimized, with the expected off-screen bounds.
3. Verify no `--start-minimized` argument and no minimize `Browser.setWindowBounds` call.
4. Record `document.visibilityState`; `hidden` is an expected possible result for off-screen placement and is not a failure by itself.
5. Run `wfa cdp open` three times. Verify same PID, port, profile and target; `navigated=false`; `activatedTab=false`.
6. Verify the unrelated foreground process remains foreground.
7. Close the invoking CMD/terminal. Verify Chrome and Broker remain alive and a later WFA command can reuse the same process/profile.
8. Do not navigate to a provider or submit a prompt for this lifecycle test.

PASS only if the browser remains reusable and no tab navigation/activation/focus theft occurs. Do not claim that the off-screen page is visible.

## 6. D3 evidence collection — gated, read-only census

This stage does not change production upload acceptance. Run only after the user separately authorizes a test ChatGPT upload, and only in an isolated test profile with no real user attachments or unsent content.

1. Confirm the selected CDP target is the intended ChatGPT test tab. If more than one ChatGPT page is open, pass the exact `--target-id`.
2. With an empty composer, run:

   ```powershell
   node scripts/d3-chatgpt-preview-census.mjs --port <CDP-port> --target-id <target-id> > d3-empty-composer.json
   ```

3. Manually attach one known, non-sensitive test PNG through the ChatGPT UI. Do not submit a prompt.
4. Run the same census again to `d3-one-image.json`.
5. If authorized, repeat with two test images and save `d3-two-images.json`; clear the test composer manually between cases.
6. Compare:
   - visible editor count and active composer resolution;
   - `ComposerLayoutAttachments` container count;
   - candidate and `composer-attachment-surface` counts;
   - unique visible surface rectangles;
   - ancestor/child class structure and rectangle grouping;
   - image source scheme and natural dimensions (URLs and contents are intentionally omitted);
   - file-input `accept`, `multiple`, `disabled`, and `filesCount`;
   - new user-turn media structure only if a separate authorized send test is later approved.

Do not infer “one file” from “three visible nodes” until the DOM hierarchy proves those nodes are repeated layers of one card. Do not use a count delta unless the active composer scope, pre-existing attachment baseline, exact per-file mapping, and post-submit new-user-turn receipt are all deterministic. If any signal is missing or ambiguous, leave D3 open and preserve `ATTACH_UPLOAD_FAILED` / `SUBMITTED_WITH_UNVERIFIED_ATTACHMENT` behavior.

The census must not print prompt text, file names, image URLs, image contents or alt text. It must not click, type, select files, submit, navigate, activate a tab, or send network requests.

## 7. Provider Risk Stop / Gemini Quarantine acceptance

Use existing local fixtures and test files only. Do not create a real restriction event.

- Verify rate-limit, account/usage-limit, human-verification, identity/security and access-denied fixtures classify to a stop signal.
- Verify one provider signal aborts active turns, prevents queued/new turns, preserves the provider page, persists the stop across Broker restart, and does not replay stopped turns.
- Verify explicit global acknowledgement is required before non-Gemini providers can resume.
- Verify Gemini quarantine survives global acknowledgement and restart; no Gemini page operation is allowed while quarantined.
- Verify normal content refusals and ordinary login-required states do not trip the global restriction latch.

Any real provider restriction, limit, HTTP 429, CAPTCHA, Cloudflare, unusual-traffic, identity-verification or access-denied signal encountered during any authorized work is an immediate stop condition: stop all provider activity and report the provider/reason/time. Do not retry, switch accounts/proxies, bypass, or continue the batch.

## 8. Remaining acceptance gaps — not silently closed by this patch

| Item | Current state | Required next evidence |
|---|---|---|
| D3 | Open; image cases still fail closed | Active-composer preview identity/count mapping plus post-submit new-user-turn receipt and correct image marker |
| D14 | Open | Live ChatGPT/Gemini multiline editor variants, only when safe and authorized |
| D16 | Open | Older-session lookup and large-history cleanup with exact deleted/skipped counts |
| D17 | Implemented; local fixtures covered | Windows NTFS stop-state restart/preservation check; no live restriction test |
| D18 | Quarantined | No probe until separate explicit user authorization and independently resolved account restriction |
| F4 | Implemented | Live ChatGPT download round-trip when separately authorized; no Gemini while quarantined |
| F5 | Partially accepted | Full Claude login/attachment/download matrix |
| F11 | Implemented | Sustained Windows log-rotation check |
| F12 | Implemented selectors/tests | Full live Chinese/English core-interaction matrix |
| F13 | Implemented | Background read/cleanup focus is accepted; automation-detection and sustained pacing remain unverified |

Do not mark any row closed from unit tests alone.

## 9. Final deliverables

- Applied patch with exact base recorded.
- `npm run check`, full-suite and focused-suite logs.
- Windows lifecycle evidence (if run).
- D3 empty/one/two-image census JSON files only if the gated test was authorized and performed.
- Updated backlog status with PASS / FAIL / BLOCKED and exact evidence; do not change provider safety gates to obtain a PASS.

## 10. Codex handoff prompt

```text
Repository: jmwangde3/web-first-ask
Base branch: main
Required base commit: cfd0fec68f06c1621ea074220dca68ea6872be5a

Apply the supplied review patch and follow docs/ACCEPTANCE-TASKBOOK-REVIEW-CFD0FEC-2026-12-01.md exactly.
First verify the local branch, HEAD, and working tree. Do not assume the remote or local checkout matches the supplied bundle. Do not commit, push, publish, deploy, or edit the desktop CMD file.

Keep neon and muse as read-only references. Preserve Provider Risk Stop, Gemini Quarantine, 4-per-provider / 8-total scheduling, and all fail-closed attachment gates. Do not perform live Gemini work or provoke any provider restriction. The ChatGPT D3 census is read-only; do not upload or submit to a live provider unless the user separately authorizes that exact test.

Run the required syntax, full-suite, focused-suite, and patch-application checks. Report exact commands, exit codes, test totals, skipped tests, and changed files. If D3 preview identity or post-submit receipt remains ambiguous, leave D3 open; do not weaken verification. Return the final diff, test evidence, and any BLOCKED acceptance items. Do not claim unexecuted Windows or live-provider checks passed.
```
