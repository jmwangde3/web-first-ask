# Changelog

## 1.2.0 - Unreleased (backlog/d1-f9-live-verify)

Backlog D1–D9 / F1–F9 (`docs/backlog.md`). No live-browser validation was run
for this branch — every item that needs a real Chrome is marked awaiting live
verification in the backlog, with the manual command to run on Windows.
`npm test`: 709 tests, 707 pass, 1 fail (pre-existing Linux-only
`cdp-stage.test.js:107`), 1 skipped. Zero runtime dependencies, unchanged.

Fix rounds 49–55 (2026-11-30–2026-12-01 — code-task freshness, limits-page
fast-fail, lock-cause surfacing, debug-log locking, Skill/help sync):

- D14: a `--code-task` package older than the local HEAD is refused before
  any turn is spent (`CODE_TASK_STALE_BASELINE`, naming both HEADs);
  `--code-task-allow-stale-baseline` explicitly allows an intentional old
  baseline. With no `--code-task`, nothing is bundled or uploaded.
- D14 follow-up: bundle HEAD resolution also accepts a single-ref bundle
  with no HEAD ref (the delivery-bundle format).
- D15: a provider usage-limits page fails fast (`provider_limits_page`)
  instead of waiting out `--timeout`.
- D16: a spawn-time instance-lock conflict surfaces as `BROKER_LOCKED`
  (retry in a few seconds) instead of bare `BROKER_TIMEOUT`.
- F11: concurrent debug-log appends are serialized through the store lock;
  no entry is lost.
- Skill (`skills/web-first/SKILL.md`) and CLI help (`wfa --help`,
  `wfa cdp --help`, `wfa broker --help`) updated for the above.

Fix round 59 (2026-12-01 — provider-restriction rule, F14):

- When ANY provider shows ANY risk-control or restriction signal, the
  affected turn fails fast before submit — no submit, no retry, no resend —
  and the restriction is reported to the user at once: a prominent
  `RESTRICTION` block in CLI output (provider, signal, evidence title/URL),
  a top-level `restriction`/`restrictions` in `--json` results, and an entry
  in the default-ON debug log (failed turns now return an error object, so
  they are recorded — previously only thrown errors were). Fan-out flags
  restricted providers at the top of the overall result and never suggests
  a retry for them; unaffected siblings continue.
- New signal: an account-restriction redirect
  (`myaccount.google.com/restrictions`) fails fast as `provider_restricted`.
  The restriction family is `provider_limits_page`, `provider_restricted`,
  `provider_rate_limited`, `human_verification_required` — all persistent
  account/provider state, none retryable. `login_required` is not in the
  family (log in, then retry).
- Skill (`skills/web-first/SKILL.md`) and CLI help (`wfa cdp --help`,
  `wfa broker --help`) updated for the above.

Fix round 63 (2026-12-01 — fixed-port cold start, D18; window position pick-once-keep-fixed; `pickDebugPort` test portability; F1 hotfix test):

- Cold start with a fixed debug port works again: Chrome 158 does not write
  `DevToolsActivePort` for an explicit non-zero `--remote-debugging-port`
  (round-62 live verification: the port IS listening, the file never
  appears), so `launchChrome` no longer waits on that file alone — it polls
  `http://127.0.0.1:<port>/json/version` for `webSocketDebuggerUrl` as well
  as the file, and when the probe wins it writes the file itself so recovery,
  the broker client, and `findDevToolsPort` keep finding the browser. The
  fixed-port design is unchanged (9222 upward, next free fixed port on
  collision, never port 0 — port 0 itself makes native `navigator.webdriver`
  true). The launch result carries `startupSignal` (`"cdp-probe"` |
  `"port-file"`).
- Window position is pick-once-keep-fixed (user decision 2026-12-01): derived
  deterministically from the profile path's SHA-256 hash into the same
  x 60–140 / y 40–100 range — the same profile keeps the same position on
  every launch, different profiles/machines differ. Round 61's per-launch
  jitter is gone (a real user's position is stable). The background-mode
  one-time sink is unchanged.
- `pickDebugPort` tests no longer assume 9222 is free (round-62 live: it was
  held by WorkBuddy.exe): they use an injected `createServer` and an
  OS-assigned bound port. `pickDebugPort` itself was correct and is unchanged.
- The F1 hotfix test (`tests/hotfix-neon-align.test.js`) no longer launches a
  real browser: the ask flow's post-turn one-off cleanup is mocked, so the
  test cannot hang on the startup wait again.
- Requirements, backlog (new D18 cold-start record), CLI help (`wfa cdp
  --help` `--mode` line) updated in the same round. The Skill needed no
  change (it describes no launch/window internals). No Gemini live
  verification of any kind until the account is clearly recovered (standing
  no-probing rule); rounds 57+59+61+63 are verified together in round 64.

Fix round 65 (2026-12-01 — background minimize removed, D19; r63 smoke cleanup EBUSY retry; lock `requestedDebugPort`; scheduler limits in `/status`; F10 input trace):

- Background mode no longer minimizes the window (D19, round-64 live FAIL 1): the R37 minimize put `screenX/screenY` at -25600 during the turn, so the provider page still saw off-screen coordinates — the very fingerprint the round-61/63 on-screen window goal was meant to remove. The minimize block and its window lookup are deleted from `runCdpTurn`; foreground protection is now the round-61 sink's job alone (HWND_BOTTOM + focus restore, live-verified on Windows). The window stays at its fixed per-profile position even if the sink fails. ADOPT was never minimized and still is not. The login-flow window move (`cdp-cli.js`, to 100,100 `normal`) is untouched.
- The r63 real-Chrome smoke test's teardown retries the profile removal with backoff (round-64 live FAIL 2): on Windows a Chrome child can still hold `en-US-10-2.bdic` after the main pid exits, so an immediate `rm` fails EBUSY. 8 attempts over ~3.9 s for EPERM/EBUSY/EACCES; the retry lives in the test teardown, not in `terminateProcessAndWait`.
- `browser.lock` no longer reports `requestedDebugPort: 0` after a launch: the ready lock now carries the port `launchChrome` actually picked (`debugPort`, falling back to `actualDebugPort`); adopting a browser repairs a stored 0 to the actual port. The launching-phase write stays 0 — the port is picked after that write.
- `/status` now exposes the scheduler limits (`scheduler.maxPerProvider` / `maxTotal`, 1/2 by default), so pacing is verifiable from the status alone instead of reading the source constants.
- F10 input-event trace (diagnostic, opt-in): with `WFA_INPUT_TRACE=1`, a turn installs an input-event listener on the work tab's session right after `openTab` (before navigation) and reads the samples back into the turn evidence (`evidence.inputTrace`: per-char keydown, mouse trajectory sampled 1-in-5, capped). Off by default; best-effort, never fails the turn. It also covers the `send_unconfirmed` path, so those samples can settle the ACK question.
- Requirements, backlog (new D19 item; D18 → closed live round 64), Skill updated in the same round. CLI help unchanged (no new flags; the `/status` addition is JSON-only). F13 stays held; no `--lang` option added (pending user decision); no Gemini live verification of any kind (standing no-probing rule); rounds 57+59+61+63+65 are verified together in round 66.

Fix round 71 (2026-12-01 — selective sync from main/neon, user-authorized; Gemini busy signals; prompt-size guard; passive 429 monitor; temp chat):

- Gemini busy-signal detection (neon patch 39, D5/D6 area): a Gemini still thinking — model thoughts open, or a tool call in progress — shows no stop button, so the stop check alone read it as done. `buildReadStateJs` now also checks `model-thoughts[aria-busy="true"]`, `.thinking-indicator`, and tool-call card/status elements; each match must be genuinely busy and visible, and the kinds that matched are reported as `busySignals` in the read state. A busy turn keeps waiting; it is not a stalled turn.
- Prompt-size guard (neon): `wfa cdp ask --max-prompt-bytes <n>` (default 120000 UTF-8 bytes, env `WFA_MAX_PROMPT_BYTES`, 0 disables). When the final prompt (after `--code-task` rewrites it) exceeds the limit, the full prompt is written to `home/tmp-prompts/prompt-<ts>-<rand>.txt`, attached as a file, and replaced with an instruction to read it; the temp file is deleted when the turn reaches a terminal state (and on turn-creation failure), stale files older than 24 h are pruned on the next conversion, and the result reports `promptConvertedToFile`. This is distinct from the `wfa code` `PROMPT_OVERSIZE` block, which fails closed instead of converting.
- Passive first-party HTTP 429 monitor (main): an additional F14 restriction-signal source under turn-level semantics only. The monitor listens on the work-tab session (before first navigation) for HTTP 429 on first-party Document/XHR/Fetch responses, which DOM detection cannot see; the turn checks it after `waitForEditor` and right before submit, failing fast with `provider_rate_limited` (signal `network_http_429`). No latch, no global halt, no new recovery command; a background-endpoint 429 can fail a turn that might have recovered (same tradeoff main made globally, narrower scope here).
- Temporary Chat (neon, opt-in `--temp-chat`, default off, cannot combine with `--conversation-id`): a one-shot turn in the provider's native Temporary Chat, leaving no conversation behind. ChatGPT navigates to its temporary-chat URL; Gemini enables the toolbar button (trusted click when a rect is available, in-page click only as fallback). `tempChatApplied` rides the turn evidence; the one-off auto-cleanup is skipped for temp-chat turns (`cleanup: skipped / temporary_chat_ephemeral`); the broker forwards `tempChat` like `geminiMode`, and the request fingerprint only changes for `tempChat: true`, so stored request records keep replaying.
- Neon stagger DROPPED: muse already has `withSendSlot` (3–5 s) and the broker serializes same-provider turns, so the start slot adds no distinct layer. Main's D5 pause measurements are recorded in the backlog D5 row as corroborating evidence only (docs, no classifier change). Deliberately NOT ported: scheduler capacity 4+4, either restriction latch/halt design, either launch policy, F13 (held), the D7 direction change, the neon density guard, the neon cleanup ledger, main's Gemini quarantine; D-numbering left as-is.
- Backlog (round-71 record + D5 evidence row), requirements (§二.4 prompt-size guard + F14 429 signal, §三.1 busy signals, §五.2 temp chat), Skill, and CLI help updated in the same round. F13 stays held; no `--lang` option added (pending user decision); no Gemini live verification of any kind (standing no-probing rule); round 71 is verified live in round 72.

Fix round 73 (2026-12-01 — r71 prompt-guard Windows path assertion, test-only; r71-engine flake root cause: store lock stale-own-pid reclaim):

- The r71 prompt-guard test matched the tmp-prompts file path against a POSIX-only regex; on Windows the path uses backslashes and the assertion never matched (round 72's only FAIL). The assertion now normalizes separators with `path.sep` before matching. Same class as the round-69 r67 fix. No other POSIX-only path assumptions in the r71 test files. Test-only fix; no product behavior changed.
- `Store.withLock` now reclaims a lock file whose owner pid is our own pid when this process does not currently hold that lock — a leftover from our own earlier release (the release only waits 1.5 s for the unlink; on Windows a filter driver/AV can hold the file far longer). This was the round-72 r71-engine flake: test 1's `recordLastTurn` left `last-turn.lock` behind and tests 2–7 each waited the full 60 s lock wait, killed at the 20 s test timeout. A lock genuinely held by a concurrent `withLock` in this process is never reclaimed. The r71-engine tests also run in per-test temp homes now, so the file no longer shares WFA_HOME with other files. Two new `store.test.js` regression tests pin both behaviors.
- Backlog (round-73 record) and CHANGELOG updated in the same round. Requirements, Skill, and CLI help unchanged (no behavior changed). F13 stays held; no `--lang` option added (pending user decision); no Gemini live verification of any kind (standing no-probing rule); round 73 is verified live in round 74.

Fix round 85 (2026-12-02 — hydration predicate corrected for `wfa cdp download`, F4; round 84 was a partial pass on the predicate):

- The round-83 hydration rule ("markers > 0 OR controls > 0") was satisfied too early on a cold cache: round 84's render-timing probe shows markers render first (3 s — markers 4, controls 0, body 276) and controls later (6 s — markers 4, controls 2, body 508), so the wait saw markers 4 at 459 ms, judged the page hydrated, and looked the controls up immediately — controls 0, `DOWNLOAD_CONTROL_NOT_FOUND`. The warm-cache session succeeded only because controls were already 6 when the poll ran at 1,520 ms. The corrected rule (`src/browser/downloads.js` `waitForDownloadHydration`): controls > 0 is ready immediately (a warm cache lands here on the first probe); markers > 0 with markers + bodyLength unchanged across 8 consecutive polls (2 s at the 250 ms default, `DOWNLOAD_HYDRATION_SETTLE_POLLS`) and controls still 0 is settled — the page rendered, there are no controls, so the wait returns and the click lookup fails honestly as `DOWNLOAD_CONTROL_NOT_FOUND` with the hydration evidence attached, never a hydration timeout and without burning the whole budget. A page that never renders still fails as `DOWNLOAD_HYDRATION_TIMEOUT`. The 2 s window is sized from the live evidence: the markers→controls gap is ~3 s and bodyLength was still growing across it (276 → 508), so settling requires the page to stop changing for two-thirds of the observed gap; residual risk, accepted and documented: a mid-render plateau longer than 2 s with controls still pending would misreport `DOWNLOAD_CONTROL_NOT_FOUND`. readyState is deliberately not part of the rule — the warm-cache session had controls 6 while readyState was still "interactive". A failed evaluate counts as not-ready and resets the stable run. The return shape is unchanged (`{...last, waitedMs}`) — the error code distinguishes the cases. The ask path is untouched.
- Tests: 6 net new tests (68 total in `tests/r77-downloads.test.js`): the probe states replay the round-84 live numbers (cold cache: unrendered → markers 4 / controls 0 / body 276 → growing body → controls 2 / body 508; warm cache: markers 8 / controls 6 / body 1607 / readyState "interactive"). Unit tests cover delayed controls, genuinely-no-controls settling (returns in 2 s, never a timeout), warm-cache first-probe readiness, and failed-evaluate resetting the stable run; engine tests cover delayed-controls wait-then-capture (5 probes) and settled-no-controls reporting `DOWNLOAD_CONTROL_NOT_FOUND` with hydration evidence (9 probes). Stash-verified: downloads.js stashed (round-83 predicate) → 5 of the 6 new tests fail (only warm-cache passes, by design — controls > 0 on the first probe behaves identically under both predicates); popped → 68/68.
- Backlog (round-85 record + F4 row), CHANGELOG, requirements (§四 download behaviour), and Skill (Downloads section + `DOWNLOAD_HYDRATION_TIMEOUT` in Failure reasons) updated in the same round. CLI help unchanged (no flag or subcommand behaviour changed). F13 stays held; no `--lang` option added (pending user decision); no Gemini live verification of any kind (standing no-probing rule); round 85 is verified live in round 86.

Fix round 83 (2026-12-02 — hydration wait for `wfa cdp download`, F4; round 82 was a partial pass on timing):

- `wfa cdp download` looked the download controls up right after the editor wait (~3.4 s) and failed `DOWNLOAD_CONTROL_NOT_FOUND` for a page that simply had not rendered yet: round 82's render-timing probe shows 3 s after opening the tab — markers 0, controls 0, body 56 — and 6 s — markers 4, controls 2, body 482. The download command now waits for hydration first (`src/browser/downloads.js` `waitForDownloadHydration`, called from `runCdpDownload` after the editor wait, bounded by the REMAINING `--timeout` budget): poll until at least one user-turn marker OR one visible download control is present (250 ms interval; the marker selector is the adapter's `downloadTurnMarkerSelector`, falling back to `userMessageSelector`; a failed evaluate counts as not-ready, never as a failure). A page that never renders fails diagnosably as `DOWNLOAD_HYDRATION_TIMEOUT` with the last probe state in `evidence.hydration` (markers/controls/bodyLength/waitedMs) — never as the misleading `DOWNLOAD_CONTROL_NOT_FOUND`; the click hook never runs on an unrendered page. The hydration state is also recorded in `evidence.hydration` on the completed and no-files returns, so a live run can tell a hydrated page from an unrendered one. The ask path needs no such wait — the turn itself takes ~27–35 s, so the page has long since hydrated by capture time; round 82 closed the ask path live (scoped hook captures only the latest turn's file; human `Downloads:` output with the file on disk). The mechanism matches neon's P48 hydration polling in spirit (bounded poll until content renders, verified read-only from `origin/neon` `src/engines/cdp-read.js` — `reopenHydrateTimeoutMs`, 500 ms interval); no neon code was copied — muse's probe (markers/controls counts via `Runtime.evaluate`, remaining-`--timeout` budget, 250 ms poll) is its own.
- Tests: 10 net new tests (62 total in `tests/r77-downloads.test.js`): the probe states replay the live render-timing numbers (3 s zeros, 6 s markers 4 / controls 2); unit tests cover delayed hydration, never-renders timeout, controls-only readiness, failed-evaluate tolerance, and an adapter without a marker selector; engine tests cover the delayed-hydration wait-then-capture, the never-hydrates diagnosable failure (capture never attempted), and the hydration evidence on the no-files path. Stash-verified both ways (engine stashed → the 3 new engine tests fail; downloads.js stashed → the file fails to load).
- Backlog (round-83 record + F4 row), CHANGELOG, requirements (§四 download behaviour), and Skill (Downloads section + `DOWNLOAD_HYDRATION_TIMEOUT` in Failure reasons) updated in the same round. CLI help unchanged (no flag or subcommand behaviour changed — `--timeout` already bounds the editor wait, and the hydration wait consumes the same remaining budget). F13 stays held; no `--lang` option added (pending user decision); no Gemini live verification of any kind (standing no-probing rule); round 83 is verified live in round 84.

Fix round 81 (2026-12-02 — download guard corrected for nested markers, F4; round 80 failed on the round-79 guard):

- The round-79 LCA guard was wrong on the live DOM too: its premise ("another marker inside the LCA = a different, historical turn") is false, because each user message is TWO NESTED markers — an outer wrapper (`group/user-message flex flex-col items-end gap-2`) containing an inner content marker (`group/user-message flex w-full flex-col gap-1`) — and an attachment turn adds an attachment-block marker inside the same wrapper. Round 80 proved both shapes (dom-nesting-*.json + dom-probe-*.json): a one-turn session whose two markers have IDENTICAL text with the first CONTAINING the last, and an older session whose LCA holds the attachment block and the same message's text block — both probes report `scopeWouldBeEmpty: true` under the round-79 guard, so the scope was ALWAYS empty on the live DOM and every `wfa cdp download` failed `DOWNLOAD_CONTROL_NOT_FOUND`. The guard now uses CONTAINMENT COLLAPSE (`src/browser/adapters/download-scope.js`, shared by all three adapters): a marker inside the LCA counts as "another turn" only when it is NOT contained in the last marker's outermost marker ancestor (the whole user message — attachment block + text block included); the guard still fails closed (empty scope, history never clicked) when the latest control is genuinely historical. Known limitation, documented: with a single turn in the conversation, marker evidence cannot distinguish "inside the turn" from "in page chrome after the conversation" — a stray download control in page chrome would be collected with the turn's own controls; none has ever been observed live (rounds 78/80: pageControls always equaled the latest turn's controls); a depth bound was considered and rejected as arbitrary. Live evidence exists only for ChatGPT; Gemini/Claude share the container rule unverified.
- Test fidelity, third iteration: round 77 mocked the assistant as the marker's sibling, round 79 mocked one flat marker per turn — the live DOM has nested markers per message. The mock in `tests/r77-downloads.test.js` was rewritten AGAIN to the nested shape built from the live evidence, with regression tests for both live shapes (pure-text turn with identical nested markers; attachment turn with attachment + text markers in one LCA) plus the still-required historical-turn guard case and the one-turn new-session shape; 13 net new tests (52 total in the file, was 39). Stash-verified: round-79 guard stashed → 19 fail / 33 pass (all 9 new R81 tests that depend on the nested shape fail, plus the 10 R79 tests whose mocks are now nested; the historical-guard test passes either way, by design); popped → 52/52.
- Backlog (round-81 record + F4 row), CHANGELOG, requirements (§四 download behaviour), and Skill (Downloads section) updated in the same round. CLI help unchanged (no flag or subcommand behaviour changed). F13 stays held; no `--lang` option added (pending user decision); no Gemini live verification of any kind (standing no-probing rule); round 81 is verified live in round 82.

Fix round 79 (2026-12-02 — download scope computation corrected to the live DOM, F4; round 78 failed on the round-77 rule):

- The download click hook's scope root is now the SHARED OUTER TURN CONTAINER: the lowest common ancestor of the last user message marker and the last visible download control (`src/browser/adapters/download-scope.js`, shared by all three adapters; `buildScopeRootsJs` now takes the trigger selector as well). Round 77 took "the last marker + its following siblings", but ChatGPT's live DOM (round 78, dom-ancestry.json) has the last marker's `nextElementSibling` null and the marker and the download buttons in different branches under one turn container (`div.flex.flex-col.eQ550zsq…`, kids 3) — the sibling walk found zero controls while the real buttons were excluded (`scopeControls: 0`, `pageControls: 2`, `excludedCount: 2`), so every `wfa cdp download` failed `DOWNLOAD_CONTROL_NOT_FOUND`. The guard: the LCA must contain no user marker other than the last one, otherwise the latest control is historical and the scope comes back empty — history is never clicked. R45 multi-file behaviour and the named-label filter are preserved within the turn; the no-markers document-wide fallback (`scoped:false`) is unchanged; the click result still carries `scoped` + `excludedCount`. Live evidence exists only for ChatGPT; Gemini/Claude share the container rule unverified.
- Test fidelity (as important as the code fix): round 77's mock turn structure (assistant as the marker's sibling) differed from the live DOM, so 34/34 green tests missed the bug — the same class of lesson as the round-49/51 bundleHead fixtures. The mock in `tests/r77-downloads.test.js` was rewritten to the real shared-container shape (marker `nextElementSibling` null, marker and cards in sibling branches under one turn container), and a regression test reproduces the round-78 failure shape (2 "下载文件" buttons in the latest turn, historical cards elsewhere); it fails 12/39 with the old scope logic stashed. Five net new tests (39 total in the file, was 34).
- Round-78 live-DOM selector probe recorded as CLOSED in the F4 row (round-77 item 5): 4 branches — `button[aria-label*="Download"]`=0, `button[aria-label*="下载"]`=2, `a[download]`=0, `[data-testid*="download"]`=0; both buttons aria "下载文件", title/download/testid null, all visible, all in the latest turn. The other three branches remain best-effort without live evidence.
- Backlog (round-79 record + F4 row), CHANGELOG, requirements (§四 download behaviour), and Skill (Downloads section) updated in the same round. CLI help unchanged (no flag or subcommand behaviour changed). F13 stays held; no `--lang` option added (pending user decision); no Gemini live verification of any kind (standing no-probing rule); round 79 is verified live in round 80.

Fix round 77 (2026-12-02 — the five download-chain gaps, F4, user-approved):

- The download click hook is scoped to the current turn: it clicks only the controls in the last user message and its following siblings until the next user message (new shared helper `src/browser/adapters/download-scope.js`, reusing each adapter's existing user-turn marker), so historical message cards are never clicked and `clickedCount` — hence how many files the caller waits for — no longer varies with the number of cards on the page. R45 multi-file behaviour is preserved within the current turn; named downloads still filter by label, within the turn only. No user markers: document-wide fallback, flagged `scoped:false` so evidence can tell; the click result now carries `scoped` + `excludedCount`.
- A browser-canceled download fails fast with `DOWNLOAD_CANCELED` instead of burning the whole poll timeout as `DOWNLOAD_TIMEOUT` (live case: a .md file received its full 9145 bytes, then `state: canceled`, no file on disk — directory polling can never see that). `connectCdp` now routes method-only CDP messages to `onEvent`/`offEvent` listeners, and `createDownloadCancelWatcher` tracks download guids via `Browser.downloadWillBegin`/`downloadProgress`; a `canceled` event for a tracked guid fails the wait fast. Directory polling stays the fallback (events may not fire on all Chrome versions, and a cancel whose events never arrived still degrades to the timeout). A canceled download is non-fatal and additive like a timeout: the turn still completes, partial records are kept with the `DOWNLOAD_CANCELED` code.
- Human CLI output now prints `downloads[]`: `wfa cdp ask` (both the staged and plain branches) and `wfa broker ask --wait` print a `Downloads:` block, one line per file (name, size, path), only when downloads were actually captured. (Correction: the `--json` path already printed it since round 45 — only the human output was missing.)
- New `wfa cdp download --url <conversation-url>` captures an existing conversation's downloads without running a new turn: the provider is inferred from the URL host (`--provider` must match when given), downloads land in `--download-dir` (default `<home>/downloads`), nothing is typed or submitted, and the tab opened for the download is closed afterwards. A logged-out page returns `needs_human`/`login_required` (round-75 fast-fail reused); zero landed files is `failed`; a partial capture is `completed` with `downloadError`. No broker-side download command: a download is a direct CDP operation on an existing conversation, like `wfa cdp read`, not a turn, so it needs no broker queueing. Thirty-four new `r77-downloads.test.js` tests pin the scoping (mock DOM with historical + current-turn cards, all three adapters), the cancel watcher (tracked-guid only, completed untracks, landed-before-cancel wins), the event routing, the human output on both CLIs, and the new subcommand (engine + CLI + help); stash-verified.
- Backlog (round-77 record + F4 row), CHANGELOG, requirements (§四 download behaviour), and Skill (new Downloads section + `DOWNLOAD_CANCELED`) updated in the same round; CLI help gained the `download` subcommand. F13 stays held; no `--lang` option added (pending user decision); no Gemini live verification of any kind (standing no-probing rule); round 77 is verified live in round 78.

Fix round 75 (2026-12-02 — login-wall fast-fail in waitForEditor, user-approved):

- A logged-out provider page no longer burns the whole turn timeout in the editor wait: `waitForEditor` now reuses the adapter's own loggedOut computation (its `buildReadStateJs` expression) on a settled page — 2 consecutive polls, armed only after a 2 s settle so a slow-mounting editor never false-positives — and fast-fails with `LOGIN_REQUIRED` in ~2 s instead of failing `EDITOR_NOT_FOUND` after 900 s. The engine's loggedOut check only ran after the editor was found, so a logged-out page with no matching editor never reached it (round-74 report §4.2: a bare prompt waited 901 s; the big-prompt turn returned `login_required` in 1,038 ms only because ChatGPT's editor selector matches the logged-out landing page's mobile composer). Precedence is unchanged: challenge > restriction > limits > login. `LOGIN_REQUIRED` classifies as `needs_human` (same shape as the upfront check); it is not an F14 restriction (no RESTRICTION block, no top-level `restriction`) and not a fail-closed reason. Nine new `r75-login-wall.test.js` tests pin the fast-fail, the settle gate, the precedence, the timeout backstop, and the legacy-adapter fallback; stash-verified.
- Backlog (round-75 record), CHANGELOG, requirements (§二.4 login-wall fast-fail), and Skill (Failure reasons) updated in the same round. CLI help unchanged (no new flag or error text). F13 stays held; no `--lang` option added (pending user decision); no Gemini live verification of any kind (standing no-probing rule); round 75 is verified live in round 76.

Fix round 69 (2026-12-01 — r67 test Windows path assertion; .cmd re-delivered as GBK + CRLF, D20):

- The r67 lifecycle test compared the repaired lock's `userDataDir` against the POSIX fixture literal `/tmp/wfa-fake/chrome-profile`; on Windows the product writes `path.resolve(paths.profileDir)`, which gains the drive letter (`H:\tmp\wfa-fake\chrome-profile` in round 68). The assertion now compares against `path.resolve(profileDir)` — the exact computation the product performs — so both sides agree on every platform. No other POSIX-only assumptions in the r67 file. Test-only fix; no product behavior changed.
- The revised desktop script `fresh_WFA-CDP-Chrome.cmd` is re-delivered as GBK + CRLF (817 bytes, was 802 bytes UTF-8 without BOM + LF): under `chcp 936` cmd.exe misread the UTF-8 bytes of the Chinese path `H:\AI工作区\ChatGPT测试区\_wfa-alt-home` and could not parse the file. Content otherwise identical (GBK-decode round-trip reproduces the original byte-for-byte). The installed-version part of D20-4 is not a code change: the script points at the installed `node_modules/web-first-ask`, which resolves when the user installs the round-67-or-later build at that path.
- Backlog (D20 status + round-69 record) and CHANGELOG updated in the same round. Requirements, Skill, and CLI help unchanged (no behavior changed). F13 stays held; no `--lang` option added (pending user decision); no Gemini live verification of any kind (standing no-probing rule); round 69 is verified live in round 70.

Fix round 67 (2026-12-01 — browser lifecycle + adoptability, D20):

- `wfa cdp login` never closes the browser on success anymore: the old broker-gated `Browser.close` is deleted from the login flow. Chrome is spawned detached + unref'd and survives the login process exiting; the broker's presence only ever suppressed the close, which is why the desktop script needed a resident broker. On success the command prints that the browser stays open and later runs reuse it (no broker needed). `wfa broker stop` never touches the browser.
- Recovery now discovers a running profile owner and adopts it: when the lock is missing/stale and the profile is held, or the `DevToolsActivePort` file port is stale, the decision table takes the owner from `findProfileOwner`, reads the debug port from the owner's command line, verifies it with a CDP probe + listener-pid check, and ADOPTs (`discovered_profile_owner`), repairing the lock from the owner. Fail-closed: ambiguous owner, no/non-zero port, unanswering port, listener mismatch, or a corrupt lock all keep the original `RECOVERY_REQUIRED` — discovery never guesses.
- Desktop script revised (`fresh_WFA-CDP-Chrome.cmd`, delivered with the round): drops `broker start --detach` and the ping wait; same `WFA_HOME`/`NODE`/`WFA` paths and failure diagnostics.
- Requirements, backlog (new D20 item + round-67 record), Skill updated in the same round. CLI help unchanged (no help text described the close). F13 stays held; no `--lang` option added (pending user decision); no Gemini live verification of any kind (standing no-probing rule); round 67 is verified live in round 68.

Fix round 61 (2026-12-01 — Gemini account-restriction incident mitigations, D17):

- The AutomationControlled flag is removed; Chrome launches on a fixed debug
  port (9222 upward, next free fixed port on collision, never port 0 — port 0
  itself makes native `navigator.webdriver` true). No stealth plugins, JS
  webdriver patches, or patched drivers were added to compensate.
- Background/headful Chrome no longer parks off-screen at `-2000,-2000` (the
  position was itself a fingerprint): it starts on-screen (x 60–140, y 40–100,
  jittered) and, in background mode only, is sunk once to the bottom of the
  window stack (Windows `SetWindowPos` HWND_BOTTOM + focus restore to the
  pre-launch foreground window). A failed sink logs and continues visible,
  never back to `-2000`. `Target.activateTarget` is kept and does not raise
  the window (live-verified on Windows 2026-12-01).
- Trusted clicks (`Input.dispatchMouseEvent`, `isTrusted: true`) for the Gemini
  mode switch and the attach/upload trigger buttons; `.click()` stays as the
  last-resort fallback with diagnostics (`modeClickMechanism` /
  `uploadClickMechanism` in turn evidence).
- Per-provider serialization enforced: broker scheduler defaults 4/8 → 1/2
  (one in-flight turn per provider, at most two across providers — the repo
  AGENTS.md phase-one rule), plus a per-provider in-flight slot in
  `runCdpTurn` that fails fast with `PROVIDER_TURN_IN_FLIGHT`.
- Fail closed after a provider-UI failure (`gemini_mode_failed`,
  `attach_upload_failed`): the fan-out repo fallback is suppressed and the
  broker fail-closes the provider (`provider_fail_closed` in `/status`,
  cleared by restarting the broker), failing queued same-provider turns
  instead of starting them. Other providers are unaffected.
- Anti-throttling flags are unchanged (round 14 proved removing them breaks
  background submits).
- Requirements, backlog (new D17 incident record), Skill, CLI help, and README
  updated in the same round. No Gemini live verification of any kind until the
  account is clearly recovered (standing no-probing rule); rounds 57+59 are
  verified together with round 61 in round 62.

Fix round 57 (2026-12-01 — f1-f4 test hang + ENOTEMPTY race, ChatGPT EN UI
selectors):

- Test teardown order: `tests/broker-turn-fields-f1-f4.test.js` removed the
  temp home before closing the broker, so in-flight turn persistence could
  recreate `turns/records/*.json` mid-`rm` (ENOTEMPTY on Windows) and the
  thrown `rm` skipped `server.close()` — node:test runs `t.after` hooks in
  registration order and a throwing hook skips the rest — stranding the
  listening server so the test child never exited and the standard
  full-suite command hung. One after-hook now closes every server first
  (close() waits for in-flight persistence) and only then removes the home.
- ChatGPT EN UI selectors (live literals, round-56 capture): the attach
  trigger is `Add files and more` (the old `Add files` candidate never
  matched); the general file input is `Attach files` (empty accept) — the
  other three EN inputs are photo/video-only and are never the attach
  target. No other English literal guessed; the EN attach-menu item texts
  were not captured and the menu fallback is unchanged.
- No Skill/help/requirements change: the Skill (44 lines) and the CLI help
  contain no selector or test-command text, and `docs/requirements.md`
  describes neither the teardown nor the selectors.

Fix round (branch acceptance REPORT-7b9e1ceb.md, 2026-11-26 — all code-done,
awaiting Windows re-verification):

- D2: the `attachTab` branch now also enters the settle, and settle completion
  requires non-empty `answerText` (not just any message node); empty
  conversations still return `unconfirmed` after the 10 s bound.
- D3: attachment is re-verified at submit time (fail-closed `ATTACH_UPLOAD_FAILED`,
  no submission) and confirmed post-submit by filename in the newest user turn
  (failure after submit is `SUBMITTED_WITH_UNVERIFIED_ATTACHMENT`, never a
  silent timeout); filename verification unchanged.
- D5: 420 s is now a stall-classification boundary, not a stall declaration
  (`src/stall-alive.js`): a paused-but-alive turn (page responsive,
  `pendingCount > 0`) keeps waiting under a 600 s continued-wait budget capped
  by the hard timeout; a dead turn still stalls. Decisions are recorded in the
  pause log and turn evidence. Cannot distinguish server throttling from
  background throttling — only the recorded decisions can.
- F1/F4: `POST /turns` now passes `geminiMode` and `downloadDir` through
  (they were silently dropped, so `--gemini-mode task` ran as Chat and
  `--download-dir` never captured); also accepted by `wfa broker ask`,
  persisted/restored, and included in the request hash.
- F7: explicit `wfa cdp cleanup` command (`--provider`/`--conversation-id`/
  `--run-id`/`--dry-run`/`--json`); deletes only created-by-run conversations,
  idempotent; no automatic post-run deletion wired.
- F8: the CDP path now detects `REPO_UNREADABLE` and submits exactly one
  fallback follow-up turn (new request id, bundled input, never the original
  prompt); broker `POST /turns` now also forwards `files` so the attached
  archive reaches the runner.
- Side findings: EPIPE guard on broker stdout/stderr; 409 idempotency now
  scoped by `conversationId` (unknown/legacy records stay conservative);
  `cdp status` verifies broker-record liveness and reports dead records as
  `alive: false`. F5: code review only — no conformance bugs found; all
  Claude selectors still unverified.

Fix round 5 (broker close-before-persist race, 2026-11-26 — user-approved
follow-up to the round-4 flake investigation; code-done, awaiting Windows
re-run of the flake file):

- `close()` now waits for in-flight result persistence: `runTurn`'s `finally`
  (`src/broker/server.js`) keeps the task in `active` until
  `persistTurnSnapshot` / `persistTurnResult` have landed, instead of deleting
  it first. The scheduler slot is still released early, so `/status`
  `runningTotal` and the idle-timeout path (same `close()`) are unchanged.
  Regression test with an injected 300 ms slow store asserts a restarted
  broker restores the turn as `completed`, not the POST-time `queued`
  snapshot; it fails on pre-fix code and passes 6/6, 5/5 isolated runs.
  `npm test`: 743 tests, 741 pass, 1 fail (pre-existing Linux-only
  `cdp-stage.test.js:107`), 1 skipped.

Fix round 7 (D3 chip-match predicate + setter read-back, 2026-11-26 — live
REPORT-c7ec2e6f.md established the root cause; code-done, awaiting Windows
re-verification of D3 via either path):

- D3: Gemini renders the attachment chip name WITHOUT its extension (live
  chip text `"TXT\nd3-attachment TXTd3-attachment close d3-attachment"`
  for `d3-attachment.txt`), so the old `text.includes(fullBasename)`
  matcher always said `matched=[false]`. `buildAttachmentVerifyJs` and
  `buildAttachmentPostSubmitVerifyJs` (`src/browser/adapters/gemini.js`,
  shared `attachmentNameMatchJs`) now match the full basename first, else
  the stem together with the extension label in the same chip text
  (case-insensitive), so a same-stem different-extension file cannot
  impersonate. Fail-closed unchanged.
- D3 diagnostics: `setterInputFiles=null` in the live run means React had
  already consumed the file and unmounted the transient input by read-back
  time — not a setter failure (same selector, protocol-level success, chip
  then appeared with the filename). The failure diagnostics now also carry
  `setterInputFound` (`src/browser/driver.js`): true = array read back,
  false = evaluate ran but the input was gone, null = the evaluate itself
  failed. The read-back stays diagnostic-only. 9 new tests in
  `tests/cdp-attach-d3-f4.test.js` (exact live chip text, same-stem
  different-extension guard, full-basename and extensionless regressions,
  post-submit stem matching, read-back true/false/null); 5 fail on pre-fix
  code, 4 are guards that also pass pre-fix.
- Live results recorded (REPORT-c7ec2e6f.md, `muse` @ `613c099`): F1 Task
  send PASS (fully done); D5 (a) PASS, (b) pause events recorded for the
  first time but no completed pause pair yet; D4 PASS; flake file 5/5 PASS;
  D10 closed loop PASS (fully done). Not run: F5 (no Claude login), F8, D7,
  D1, D6.

Fix round 8 (D3 send failure investigation, 2026-11-26 — live
REPORT-568eea8e.md; no send fix invented, probe shipped, awaiting the
live probe evidence):

- D3: the round-7 chip-match fix works live — the failure moved from
  `ATTACH_UPLOAD_FAILED` to `send_unconfirmed`, and the send itself now
  fails WITH an attachment, 3/3 on CDP and broker paths
  (`elapsedMs≈22 s`, editor still holds the prompt, `user-query = 0`,
  send button present and `disabled=false`). Adjudication from code +
  report (see the D3 status line): a different send control is ruled
  out in its strong form (exactly one enabled button matched, else the
  error would be `SEND_BUTTON_AMBIGUOUS`/`DISABLED`/`MISSING`); the ACK
  check is ruled out as confounded (the editor genuinely still holds
  the prompt, and `typePrompt`'s read-back matched the 55-char prompt,
  proving the chip is outside the contenteditable); the Enter fallback
  was attempted and also failed (the ~22 s elapsed is consistent with
  click + 5 s ACK + Enter + 5 s ACK, plus the preceding attach/pace/
  type steps); a missing attachment-ready wait is a real gap (no
  spinner / `aria-busy` / processing check anywhere) but not an
  established cause (about 10 s pass between the setter and the click
  for a tiny `.txt`); a chip overlay cannot matter (JS `.click()` is
  not coordinate-based). Root cause NOT established — no guessed fix.
- New read-only probe `scripts/d3-send-probe.mjs` (broker stopped, run
  against the tab holding the unsent draft): dumps `activeElement` and
  whether it is the editor, every send-selector button, a sweep of all
  Send/发送/Submit/提交 buttons, every matched chip's `outerHTML`, any
  processing indicator in the composer, the editor structure and
  whether the chip sits inside it, plus the adapter's own read state
  and the attachment verify diag. The backlog D3 status line gives the
  two manual steps that follow (physical Enter, then a mouse click on
  the send button) and how to read the probe output.
- Instrumentation only: the `SEND_UNCONFIRMED` error thrown after the
  Enter fallback now carries `submitAttempts: ["click",
  "enter-fallback"]` (`src/browser/driver.js`), surfaced in the
  terminal evidence (`src/engines/cdp-engine.js`) — the old hardcoded
  `method: "click"` proved nothing about what was tried. 1 new test in
  `tests/browser-driver.test.js` (fails on pre-fix code via stash).
- Watch item: `tests/broker.test.js` "8 concurrent different turns
  complete without cross-talk" failed once on Windows
  (`INVALID_ARGUMENT`, 1 fail / 1 pass isolated) and passes 5/5 on
  Linux (24/24 each). No code path in POST `/turns` can produce a
  non-deterministic 400 for valid distinct specs, and rounds 5/6/7 did
  not touch the server create path — recorded, not chased.
- Live results recorded (REPORT-568eea8e.md, `muse` @ `0afc6e0`): D3
  send failure 3/3 as above; no other items run this round.
  `npm test`: 759 tests (see below).

Fix round 9 (D3 change-event dispatch + attempt-1 TIMEOUT analysis,
2026-11-26 — live REPORT-28118e56.md; code-done, awaiting Windows
re-verification with the probe first, then the ask):

- D3 probe is decisive: the composer itself refuses submission with
  an attachment present — exactly one enabled send button, focus in
  the editor, chip matched, no processing indicator, and genuine
  trusted Enter AND genuine trusted mouse click both silently ignored.
  Selector, focus, second-control, processing-indicator, and
  JS-vs-real-event leads are all ruled out; the remaining cause is
  the page's internal state.
- Fix (`src/browser/driver.js` `attachFiles`): after
  `DOM.setFileInputFiles` wfa dispatched no DOM event, while a real
  file pick fires bubbling `input` then `change` on the input — and
  the framework's change handler is the step that registers the file
  in the app's internal upload state and arms the submit gate. The
  dispatch is now done right after the setter read-back and before
  the verify poll, on every `input[type="file"]` currently holding
  files (generic selector, because the live read-back proved the
  adapter selector finds no input after the setter). Diagnostic only:
  the failure message now also carries `changeEventDispatched`
  (true / false / null); it never throws and never changes pass/fail,
  and the no-attachment path is untouched. 3 new tests in
  `tests/cdp-attach-d3-f4.test.js` (all fail on pre-fix code via
  stash). Caveat recorded in the backlog: this VM cannot verify
  whether CDP's setter already fires these events — if it does, this
  dispatch is a duplicate, decided by the live run.
- Secondary thread: attempt 1 reported `TIMEOUT` at 180 s although
  the prompt was delivered and answered (`D3_TOKEN_MUSE_F8E_OK`).
  Gate analysis in the backlog (`waitForCompletion`): `belongs` and
  the stop gate hold, so the failing gate is `settled` (needs 4 s
  with no change in text/pending/page full text) or `actionsDone`
  (`false` when no `message-actions` exists and `pendingCount > 0`);
  the stale-pending rescue cannot help a 21-char answer (its floor
  is 1000 chars, its window 420 s). No code cause established, no
  fix — the next TIMEOUT-despite-answer must capture the turn's
  final `evidence` object or a 5 s-interval read-state series.
- Live results recorded (REPORT-28118e56.md, `muse` @ `f8e713a`):
  attempt-1 TIMEOUT with delivery; attempt-2 clean `send_unconfirmed`;
  probe + both manual steps with no response. `npm test`: 762 tests,
  760 pass, 1 fail (pre-existing Linux-only
  `cdp-stage.test.js:107`), 1 skipped.

Fix round 10 (D3 short-answer completion — attempted and REVERTED,
2026-11-26 — live REPORT-5848d1b4.md; no completion fix shipped):

- Live result that motivated it (`muse` @ `078f7bd`): probe first —
  `changeEvents` non-empty, so React heard the change event and the
  round-9 fix is live-confirmed; ask after — CLI `TIMEOUT` at 180 s,
  but the page afterwards showed `userTurns=1`, `model-response=1`,
  and `cdp read` returned the file's content `D3_TOKEN_MUSE_078_OK`
  with `status=streaming` (text already complete). No
  `send_unconfirmed`: attachment + submission both succeeded; only
  completion detection failed. 1 successful-send sample; stability
  still needs repeats.
- What was tried and why it was reverted: a short-answer tier of the
  stale-pending rescue (same stability conditions as the D5 tier
  minus the 1000-char floor, own 420 s window, reason
  `completed_stale_pending_short`). The full suite refuted it the
  same day — 5 existing tests fail with the tier, because they pin
  the exact property it violates: `tests/stall-alive-d5.test.js`
  "D5 driver (a)" proves a genuine 25-char pause can last 600 s and
  then resume to 8,000 chars (the tier completed it at 420 s);
  `tests/d4-completion-signal.test.js` "G3 R2" pins a forever-frozen
  21-char stream with pendingCount 12 as must-stall (any finite
  window would complete it); three more D4 tests pin 23-char frozen
  answers with pending 198–201 as must-stall. The D3 live shape is
  indistinguishable from those pinned shapes on every signal the
  wait loop sees, so the stale path cannot be extended to short
  answers — the window is not the discriminator. The tier (option,
  validation, candidate, confirm changes) was reverted in full; the
  failing gate for the 078f7bd run remains unestablished (`settled`
  vs `actionsDone`, no readState samples).
- What round 10 does ship: one guard test in
  `tests/stall-d5-completion.test.js` pinning the D3 shape itself
  (20-char live token, pending 3, frozen, long run → must stall),
  so a future short-answer tier cannot be re-added silently; and
  the exact live evidence still needed, recorded in the backlog D3
  status line — the turn's final `evidence` object plus the pending
  nodes' structure in the last `model-response` (count and
  outerHTML/text of each `span.pending` / `p.pending` node: ordinary
  streaming placeholders, or a file-related marker?). Only a
  file-related marker would justify a completion path for attached
  short answers. `npm test`: 763 tests, 761 pass, 1 fail
  (pre-existing Linux-only `cdp-stage.test.js:107`), 1 skipped.

Fix round 6 (`wfa broker ask --file`, 2026-11-26 — closes the gap flagged in
round 2; code-done, awaiting Windows re-verification of D3 via broker ask):

- `wfa broker ask` now accepts repeatable `--file <path>`: registered as a
  value flag in `src/broker/cli.js`, expanded with the same
  `expandAttachmentInputs` as `wfa cdp ask --file` (relative paths resolve
  against the cwd, directories and globs expand), and forwarded into the
  `POST /turns` `files` field. `createTurn` validation (absolute paths, at
  most 20) and the 400 `INVALID_ARGUMENT` / 409 `REQUEST_ID_CONFLICT` errors
  apply unchanged server-side; a missing path fails before `createTurn` with
  `ATTACHMENT_NOT_FOUND`. Help text documents `--file`. 6 new tests in
  `tests/broker-cli.test.js` (single file, repeatable + order, relative-path
  resolution, missing path, 21 files surfacing the broker 400, help text);
  all 6 fail on pre-fix code. No change to `wfa cdp ask --file`, the
  upload/verify logic, or any other production code.

Fix round 4 (live re-verification REPORT-5b3e91ee.md, 2026-11-26 — all code-done,
awaiting Windows re-verification):

- F1: `submitTurn` no longer treats a dispatched send-button click as proof
  of submission — it now verifies the send landed (editor emptied or a new
  user turn, 5 s bound), tries exactly one Enter fallback only on a verified
  no-op click, and otherwise throws `SEND_UNCONFIRMED`; `sendCommittedAt`
  is stamped only from the verified submit return, never from send-intent
  time. The 5 s placeholder poll and mode-switch code are unchanged.
- Flake (investigation-only, no fix): `tests/broker-turn-fields-f1-f4.test.js`
  fails 3/5 isolated reruns on Windows (0/25 on Linux) because `close()` can
  resolve before a completed turn is persisted — `runTurn` deletes the task
  from `active` before the persistence awaits (`src/broker/server.js:289-291`).
  No test fix applied; the production fix (`close()` must wait for in-flight
  persistence) is a follow-up, not part of this round.

First round:

- D1: broker no longer idles out while it owns a non-terminal turn
  (`hasNonTerminalTurn` + idle grace in `src/broker/server.js`).
- D2: first read after reopening a tab polls until message nodes appear
  (bounded 10 s, no fixed sleep); empty conversations still `unconfirmed`.
- D3: Gemini attachment verification now checks the filename (it previously
  threw `ReferenceError` in-page and could match the attach button);
  fail-closed with `ATTACH_UPLOAD_FAILED`, no submission.
- D4: `pending > 0` blocks `completed`; a `completed` candidate needs a
  second identical sample; every read result carries `partial: true/false`.
- D5: pause-measurement harness (`src/stall-measurement.js`,
  `scripts/summarize-pauses.mjs`), wired into the completion poll loop
  (opt-in via `WFA_PAUSE_EVENTS_DIR`); 420 s stall default kept
  provisionally pending distribution data.
- D6: composer stop-state capture (`src/browser/composer-capture.js`) wired
  at the composer-gate and `PROMPT_NOT_TYPED` call sites; gate unchanged.
- D7: Cloudflare interstitial tabs are parked to `about:blank` and reported
  (`parkChallengedTab`).
- D8: background tabs are activated (`Target.activateTarget`, not
  `Page.bringToFront`) before reading; window focus behaviour unverified.
- D9: two-ask Gemini conversation-reuse test procedure + harness
  (`docs/gemini-conversation-reuse-test.md`,
  `scripts/gemini-conversation-reuse.mjs`); no code changed.
- F1: Gemini Task mode over CDP (`--gemini-mode chat|task`, adapter toggle
  + turn state, fail-closed `GEMINI_MODE_FAILED`); selectors unverified.
- F2: `wfa cdp ask --providers chatgpt,gemini` fan-out with per-provider
  artifacts and single-provider retry (`--retry-provider`); 1 in-flight
  per provider, at most 2 across providers.
- F3: `FILE:` block extraction with integrity self-check
  (`src/stage.js`) + `wfa cdp extract` CLI; truncated answers refused.
- F4: provider-download capture (`src/browser/downloads.js`, size + SHA-256
  verified) via `wfa cdp ask --download-dir <dir>`, recorded as
  `downloads[]` on the turn.
- F5: Claude web adapter (`src/browser/adapters/claude.js`) registered
  end-to-end (engine, CLI, broker, turn store, conversation store, read);
  selectors unverified against the live Claude DOM.
- F6: configurable human-like pacing (`pace` in `DEFAULT_CONFIG` /
  `loadConfig`, broker starter passes `deps.config`).
- F7: created-by-run conversation tracking (`createdByRun`/`createdRunId`)
  + store-level cleanup of exactly that set; trigger decided in the fix
  round — explicit `wfa cdp cleanup` command, no auto-delete.
- F8: `REPO_UNREADABLE` classification + fallback decision/record
  (`src/repo-fallback.js`, archive preferred); automatic submit wired in
  the fix round (CDP path only).
- F9: packaged Skill slimmed 41 → 32 lines.

## 1.0.0 - Unreleased

First stable release. The native CDP engine (`wfa cdp`) and its front-end queue
(`wfa broker`) are now the default browser path, with `ask-bridge` retained only
as a legacy fallback for `wfa ask` / `code` / `compare`. This release hardens the
CDP turn lifecycle end to end:

- Prompt typing selects and replaces existing draft content with read-back
  validation (`PROMPT_NOT_TYPED`); sends go through scoped `sendSelector` clicks
  with single-fire semantics (`SEND_BUTTON_*`, `SEND_UNCONFIRMED`), no Enter
  fallback and no automatic retry.
- Page-level rate limit / provider errors fast-fail with an `answerTurns`-guarded
  check; a per-provider cooldown (`last-turn.json`, cross-process lock) is
  enforced by both `cdp ask` and `broker`, with `--min-interval`.
- `waitForCompletion` adds `unresolvedGraceMs` so fast short answers are not
  falsely failed by an empty first read, with a second confirmation before
  `MESSAGE_SELECTOR_UNRESOLVED`.
- Broker journals committed prompts; a broker that dies after send reports its
  turn as orphaned and refuses a blind resend with 409
  `previously_submitted_uncertain`, surfaced clearly by the CLI in text and JSON.
- Send selectors aligned to current ChatGPT/Gemini DOM. 364 tests pass.

## 0.2.10 - 2026-11-22

0.2.9 fixed `--detach` locking the workspace by treating two empty batch logs as
"nothing was ever submitted". That judgement was backwards on the default path:
`wfa ask` runs a serial worker, the worker captures ask-bridge with
`inherit: false`, and `batch.stdout.log` stays at zero bytes for the whole run
even after the prompt reached a page. A worker killed after submission was then
declared safe to resend.

### Fixed
- `failed_before_start` now requires the absence of every submission artifact
  (`metadata.json`, `threadUrl`, `resultPath`, `completionProof`), not just
  empty logs. Any artifact leaves the job `interrupted_unknown`, which keeps the
  workspace locked until `wfa resolve`.
- A trusted `completed` result can correct an earlier `failed_before_start`, so
  a response that lands after the worker died is still collected.
- The detached serial worker forwards provider output and the `still waiting`
  heartbeat to its own stdout, so detached batch logs are no longer always
  empty and U17's heartbeat also works under `--detach`.

### Changed
- Gemini Task is pressed even when the composer already holds text. The switch
  is page state and keeps the composer content until something is submitted, so
  the click is safe; the report records `typedBeforeClick` and `wfa status`
  prints the count as a timing observation, not a failure.
- Gemini page matching accepts `/app/`, `/app/<id>`, `/u/<n>/app` and their
  query forms. `handled` is recorded only after the switch reports pressed, a
  failed page is retried up to three times, every CDP command has a 5 s timeout,
  and a closed socket rejects all pending commands instead of hanging.
- `defaultCompareProviders` matches `defaultProviders` (`gemini, chatgpt`).
- Attachment-refusal detection also matches "cannot read/access/open the
  uploaded file". Code results that admit the attachment was unreadable are
  refused at stage/apply when the task had attachments.
- `managed-runner.js`, `policy-store.js` and `stall-watch.js` are gone. Their
  behaviour now lives in `runner-orchestration.js`, `runner-stall.js` and
  `runner-retry.js`: one public `executeTask`, one place that decides what a
  child state means (`state.js`), and the follow-up authorisation passed
  explicitly instead of through a `Store` subclass that rewrote parents inside
  every transaction. Deleting them had removed three post-write checks, which
  are restored: a foreground run now ends with `refreshTask`, so
  `REPO_UNREADABLE`, stall promotion and session rollback apply before the CLI
  returns; a `guardedBatch` stall is saved as `stalled` instead of being
  overwritten by the `in_progress` metadata; and a serial batch that may still be
  alive leaves the untouched provider `interrupted_unknown` rather than
  `failed_before_start`.
- `request_id` identity is the request, not its packaging: the intent hash no
  longer includes the session policy or the scratch path of a temporary archive,
  so a replay with `--continue-session` or a re-packed repository recovers the
  original task instead of returning `IDEMPOTENCY_CONFLICT`.
- Repository archives keep the 20-character stem limit but add a random half, so
  two archives of the same tree no longer overwrite each other; a caller that
  supplies `request_id` still gets a deterministic name and can replay.

### Added
- **The delegation rule is now written into the Skill and README as a hard
  rule.** Every code problem — bug, failing test, refactor, feature, review —
  goes to `wfa` with both providers and comes back as complete files or an exact
  patch. The local agent integrates the patch, runs the tests and reports; it
  does not diagnose first and does not type the fix itself. The only exception
  is an explicit user instruction that the request must not use agents.

### Optimization review of 2026-11-22

Three request batches from the external review were each answered by the
gemini/chatgpt pair and integrated here; the local agent only applied, tested
and committed the returned files.

- Gemini Task failures now name a reason: the click window records its last
  failure, an exhausted page replays it, and `stop()` falls back to the page URL
  it actually visited, so `NOT applied` is no longer bare.
- `--limit` rejects non-integers and non-positive values instead of returning an
  empty list; `status`/`list` print `killedStalledPids` when a read command
  terminated a stalled child.
- `stall-watch` re-parses `metadata.json` only when its mtime changes; job
  metadata is read once per pass; Chrome profile discovery is cached and the
  cache is invalidated on login. The metadata cache keys on mtime, size and inode
  and is dropped when the file disappears, so a terminal rewrite that lands on
  the same mtime (common on Windows) is still seen.
- Attachment hashes are computed once per pass, repository bundling appends
  bytes instead of re-encoding, and archive deflate drops to level 6 while still
  storing incompressible entries.
- Gemini polls `/json/list` every 500 ms and rechecks the model switch every
  150 ms, both bounded by the remaining click window.
- Captured stdout/stderr keep the newest bytes instead of the oldest.
- Attachment globs compile once per request and share one `stat`; the sensitive
  scan walks the shared prompt once and each provider delta separately, keeping
  per-provider sources and line numbers.
- Inline bundles, ZIP archives and attachments take their skip/sensitive/extension
  lists from one module (`repo-select.js`), so the three copies can no longer
  drift. Core entry points come from the repository's own `package.json`
  (`bin`, `main`, `exports`, `scripts`) instead of a hard-coded list of wfa files.
- Git helpers share `GIT_TIMEOUT_MS`/`GIT_MAX_BUFFER`; native `Error`s keep their
  message through the CLI exit path (`errors.js`, `util.js`), and the unused
  `assert`/`getDefaultConfigPath` helpers are gone.
- `README.md` states the real 900 s default and the actual
  `failed_before_start` condition; `skills/web-first/SKILL.md` carries a version
  stamp.

## 0.2.9 - 2026-11-22

Two earlier conclusions in `docs/known-issues.md` were wrong, and one of them was
wrong in a way that stayed invisible: ask-bridge decides whether an attachment
arrived by searching the page text for the **whole filename**, so a name longer
than the provider's label truncation is uploaded, then reported as never
attached about 50 s later. That is not a parser timeout, and it is not specific
to documents: the same archive succeeded as `bundle.zip` and failed as a
50-character timestamped name. Our own archive names were in the failing range,
which meant `--bundle-repo=zip` never worked on Gemini without saying so.

### Added
- `wfa gemini-mode [chat|task]` and `--gemini-mode` reach Gemini's Chat/Task
  switch. It is page state — not in the URL, not in `localStorage`, reset to Chat
  by a reload — and ask-bridge exposes no hook for it, so wfa attached to the CDP
  endpoint Chrome already opens (9223) and presses the control as soon as it
  exists, polling every 80 ms. On this host the switch is clickable ~1.4 s after
  the page appears while ask-bridge types as soon as the editor is ready, so the
  ordering cannot be guaranteed from outside ask-bridge; the task therefore
  records `geminiModeReport` (`applied`, `clicks`, `clickedAt`, `pageUrl`,
  `error`) and `wfa status` prints it. A click that landed after text was already
  typed — which could submit an empty prompt — is reported as an error instead of
  a clean run. A detached plain batch has no coordinator left to hold the
  debugging session and records that it could not press the switch.
- The batch watchdog no longer kills a page that is still being driven. ask-bridge
  emits no progress line and no metadata update while a model generates, so a
  400-line answer was indistinguishable from a hung tab and died at the 300 s
  stall threshold — with `collect` afterwards finding nothing, because the batch
  had been terminated mid-generation. Before declaring a stall, wfa now checks
  the mtime of ask-bridge's `chrome-devtools-mcp.log`, which it writes on every
  tool call (~200 ms while a page generates); if that log moved within the last
  two minutes the run keeps waiting and says so once. The same veto applies to
  the detached-task check in `wfa status`, so a second process cannot kill a
  healthy run either. `--stall-timeout` now defaults to 900 s instead of 300 s.
- A batch that prints nothing for ten minutes can now be told apart from a dead
  one: every 60 s the CLI emits `[wfa] still waiting: gemini quiet 240s (stall
  limit 900s)`. The line is synthetic — it is not written to
  `batch.stdout.log`, carries no job id, and does not reset the silence it
  reports — so if it stops appearing, the process is gone.
- A completed answer that admits it could not open the attachment is flagged.
  A measured `--bundle-repo=zip` run finished `completed` with "当前会话环境中没有可用
  的文件解压或本地文件读取工具" and produced no code; `wfa code` and `wfa status`
  now warn that the attached files were probably unused and say to resend the
  content as text or point the provider at a reachable URL.

### Changed
- The default pair is now Gemini in Task mode plus ChatGPT, in that order
  (`defaultProviders` and `defaultCompareProviders` = `["gemini", "chatgpt"]`,
  `geminiMode` = `"task"`). Previously Gemini landed on Chat unless
  `--gemini-mode task` was passed, so the default run never touched the switch
  and `wfa status` had nothing to report. `--gemini-mode chat` and
  `wfa gemini-mode chat` still select Chat, per request or as the saved default.

### Fixed
- `--detach` no longer turns "the host killed the worker" into a locked task.
  Measured: the spawn flags were already right (`detached`, ignored stdin,
  `unref()`), and an isolated script using wfa's own `spawnDetached` showed the
  same death for both `ask-bridge.exe batch` and a plain node heartbeat — while
  the same run finished normally when the parent was held open for 8 s. The
  killer is the calling host's process-tree cleanup, which `detached` cannot
  escape. ask-bridge writes its startup banner straight into `batch.stdout.log`,
  so a detached task whose two batch logs are both 0 bytes provably never
  reached a provider; `refreshTask` now records `failed_before_start` for that
  case (a plain `failed`, no workspace lock, safe to rerun) and says why. Any
  output at all keeps the conservative `interrupted_unknown` verdict. Foreground
  runs are excluded: their stdout is buffered in the runner, so an empty file
  there means nothing.
- Repository archives are named `<slug8>-<hex8>.zip` (17-character stem) instead
  of `<slug>-<timestamp>-<hex>.zip` (~50). Measured on one machine with the same
  55,699-byte file: stems of 8, 19 and 20 characters complete in 13-17 s, a
  21-character stem fails twice in a row at 49-52 s, and `metadata.json` records
  no thread — the prompt was never submitted. Uniqueness now comes from eight
  random hex characters; `pruneArchives` sorts by mtime, so the timestamp was
  never load-bearing.
- The Gemini attachment refusal message and `docs/known-issues.md` U1 said
  native parsers time out. They do not: the whole-filename check does. The
  refusal now names the real cause and the 20-character stem that
  `--allow-gemini-attachments` needs, so the workaround no longer pushes users
  toward inlining and the ~44 KiB prompt ceiling.
- `docs/known-issues.md` U7 (`exit_type=Crashed`) is recorded as fixed in
  ask-bridge 0.4.0 (`cdp_browser_close` plus `--headless` defaulting to true),
  leaving only the externally-killed case that WFA still repairs at startup, and
  U10 gains its source-level root cause (a finished job closes the MCP-selected
  page, and the next job's `list_pages` reports it as "failed to open tab").


## 0.2.8 - Unreleased

One killed run used to be enough to make a data directory permanently unusable:
the store lock could not be taken over, and every command -- including read-only
ones -- queued behind it. On a Windows host where writes to the data directory
were intermittently blocked for 15-30 s (a filter driver; measured, then
transient), two concurrent sessions deadlocked each other within one request.

### Fixed
- A read no longer takes the exclusive write lock. `wfa list`, `wfa status` and
  every other snapshot keep working while another session holds the lock; each
  file is still replaced atomically, so a reader sees a complete file. A
  snapshot is a preview, never the basis for a commit.
- `--no-refresh` was parsed and then ignored, so `wfa list --no-refresh` still
  ran up to twenty write transactions. It is honoured now, and refreshes run
  sequentially instead of as a burst of lock waiters.
- `wfa unlock` clears a lock whose owner is gone: rename to
  `.store.lock.stale-<token>-<ts>` first (a rename needs no delete, and deleting
  is what a filter driver or antivirus refuses), unlink second. Takeover is
  serialized through a separate claim file and re-verifies the lock generation
  (token, pid, createdAt) before touching it, because two waiters that both saw
  the same dead lock could otherwise rename the lock the other one just created.
  Six processes racing one stale lock are tested on Windows; their critical
  sections never overlap.
- A dead owner whose lock can be neither renamed nor deleted now fails fast with
  `STORE_LOCK_UNRECLAIMABLE`, naming the lock path, the owner and the two ways
  out, instead of burning the full wait budget and then saying "retry".
- Waiting for the lock prints one stderr line after 750 ms with the holder's
  pid, host, age and the lock path. `STORE_LOCK_TIMEOUT` carries the same
  fields. The default wait is 60 s (`WFA_LOCK_TIMEOUT_MS`), which covers one
  holder's writes on a throttled volume; the staleness rule for an unknown owner
  is a separate constant so raising the budget cannot make reclaim more eager.
- A transaction only rewrites the files whose content changed. On a volume where
  each overwrite costs 15-30 s, skipping an untouched `sessions.json` is the
  difference between one wait and two.
- `checkAskBridge` no longer runs inside the task-creation transaction, where it
  held every other session out for the duration of an external process probe.
- `mkdir` for the data directory treats "it exists" as success, including the
  Windows `EPERM` variant; a real permission problem is still reported by the
  following `open`, with the path.
- A batch job whose answer was written but whose `metadata.json` could not be
  finalized (Windows `os error 5`) is recorded as `completed` with
  `degradedReason: METADATA_PERSIST_FAILED` and its `response.md` kept, instead
  of being judged `failed` and losing a finished answer.
- Injecting a repository reference now prints the `url@commit` before sending,
  next to the reminder that `--no-repo` sends the prompt only and
  `--bundle-repo=zip` sends the actual sources. The default is unchanged.
- `wfa --version` answers instead of `Unknown command "--version"`, without
  creating a store or probing a provider.
- `wfa doctor` measures one overwrite and one rename in the data directory and
  flags `SLOW` above two seconds, and prints a progress line before the Chrome
  and ask-bridge checks so an empty terminal no longer reads as a hang.


## 0.2.7 - Unreleased

The zip transport shipped in 0.2.6 was treated as an opaque blob by everything
except the upload itself: the task still claimed a remote reference, the secret
scanner could not see inside it, and two archives of the same repository in the
same second wrote to the same path. This release closes those gaps so the two
transports behave the same way.

### Fixed
- `--bundle-repo` with `--file` selects the named sources again when the working
  tree has more than one absolute spelling. `git rev-parse --show-toplevel`
  resolves junctions, 8.3 short names (`C:\Users\RUNNER~1\…`, the temp path on
  the Windows CI runner) and drive-letter case, but the include comparison used
  raw `path.resolve` strings, so a mismatch selected nothing. The bundle then
  shipped an inventory that claimed "the sources included below are
  authoritative" while holding zero sources. Includes are now reduced to
  repository-relative labels through `realpath` and folded by case on Windows.
  This had been failing every `windows-latest` CI job since 0.2.5.
- `--bundle-repo` now fails with `BUNDLE_REPO_INCLUDE_UNMATCHED` when none of the
  `--file` paths made it into the bundle, naming the paths and the reason. It
  used to send the empty bundle silently; in inline mode those `--file` paths are
  consumed as includes and never attached, so the request arrived with neither
  the sources nor any warning.
- The task-store lock treats `EPERM` with no file on disk the same way it treats
  `EEXIST`: the previous holder is mid-release and the file is in Windows'
  delete-pending state, so retry. Previously that race escaped as a raw `EPERM`
  and failed a concurrent `wfa` invocation outright. A directory that is really
  unwritable still fails, now as `STORE_LOCK_UNWRITABLE` with the path.
- A `--bundle-repo=zip` task no longer records a `repoReference`, and its result
  is no longer run through the `REPO_UNREADABLE` sentinel. `task.bundleRepo`
  means "a repository payload was shipped", not "it was inlined", so it is now
  set for both transports. Previously an archive task could be marked
  `repo_unreadable` and handed a fallback command that recommended the archive
  it had already used.
- Archive text entries are scanned for secrets while the zip is packed, and the
  findings go through the same gate as an inline bundle: a key-shaped line in a
  tracked source blocks the send unless `--allow-sensitive` is passed. Binary
  entries are still reported in `unscannedAttachments`, now with a count.
  Before this, a zip was listed as one unscanned binary attachment, so a
  committed credential reached the provider with only a generic warning. An
  archive ships every tracked file rather than the inline transport's bounded
  selection, so a test fixture that the selection happened to skip now blocks
  the send too; `--exclude` names the file and `--allow-sensitive` accepts it.
- Archive names carry milliseconds and a random suffix. Two archives of the same
  repository in the same second used to resolve to the same path, so the second
  overwrote a file the first task might still be uploading.
- Pruning keeps archives younger than ten minutes even when the count exceeds
  the retention limit, for the same reason: an in-flight upload must not lose
  its attachment.
- The archive cap is 50 MiB, matching the attachment limit, instead of 4 GiB.
  A larger archive now fails before the task is created and names the real
  reason; previously it failed later at upload.
- The `REPOSITORY ARCHIVE` block admits when the working tree was dirty, with
  the number of files involved. It is packed from the working tree, so claiming
  only "at commit X" let the provider treat uncommitted work as the pushed
  state.
- `--dry-run`'s `splitPlan` no longer lists archive attachments. They upload
  natively and are never inlined, so describing a "forced inline fallback" for
  them was noise that made a 1 MiB zip look like an oversized prompt file.

## 0.2.6 - Unreleased

The 40 KiB ceiling was never an ask-bridge limit: it applies to **prompt text**
that the provider truncates, not to attachments, which upload natively. A
132 KB zip reaches Gemini through `ask-bridge batch` in 15 seconds. This release
makes that path first-class and stops paying for a constraint that did not exist.

### Added
- `--bundle-repo=zip` packages the tracked, non-sensitive sources into a zip and
  sends it as a native attachment. The prompt only carries a short
  `REPOSITORY ARCHIVE` block, so a whole repository fits: 64 files / 427 KB
  compress to 146 KB (~34%), which is well under the prompt ceiling and needs no
  `--exclude` tuning. `--bundle-repo` without a value keeps the inline transport.
- `src/repository-archive.js`: dependency-free ZIP writer (deflate with a store
  fallback, UTF-8 names, CRC32 per entry) plus `collectTrackedSources`, which
  shares the inline bundle's skip rules so both transports ship the same files.
  Archives are pruned to the newest five.
- `isArchiveAttachment` — `zip`/`tar`/`gz`/`tgz`/`7z` upload natively on both
  providers.

### Fixed
- Gemini no longer refuses archive attachments. The old
  `GEMINI_ATTACHMENT_UNSUPPORTED` guard assumed every native upload times out;
  measured, archives complete in 15s and the document parser timeout does not
  apply to them. Binary documents are still blocked or inlined.
- The `--bundle-repo` fallback command now recommends `--bundle-repo=zip`
  instead of asking for `--exclude` tuning against a 40 KiB budget.
- Every message that called 40 KiB an attachment limit now says prompt text.
  `--dry-run`'s `splitPlan` note states that attachments are not cut at 40 KiB,
  and the `ATTACHMENT_UPLOAD_TIMEOUT` hint offers the archive transport first
  instead of telling the user to inline the file under 40 KiB.
- `Store.withLock` no longer surfaces a raw `EEXIST` when the holder releases
  the lock between `open()` and `stat()`. That race failed 3 out of 5 suite runs
  before it was fixed. `Store.transaction(callback, timeoutMs)` also accepts an
  explicit lock timeout.
- `wfa ask "text"` uses the positional argument as the prompt. It used to be
  silently ignored, which then fell through to stdin and in a background shell
  hung forever.
- A stdin that never closes (detached worker, CI runner, `/dev/null`) no longer
  hangs the CLI: with no first byte within 400ms the prompt is empty and the
  command fails fast with an actionable message. Pipes and redirected files
  still read normally.
- Test cleanup retries a recursive `rm` on Windows. A file the last writer has
  just unlinked sits in delete-pending state for a few milliseconds, so an
  immediate `rm` could throw `ENOTEMPTY` and fail an otherwise passing suite.
  Five consecutive full runs now pass 114/114.

## 0.2.5 - Unreleased

The four defects that could silently degrade a run are fixed at the source: a
contradictory prompt when a follow-up also bundles the repository, a repository
reference that ignored uncommitted or unpushed work, a stall kill that discarded
the captured logs, and a serial batch that made `--detach` inherit the tab-close
failure. `src/runner.js` is split into orchestration, stall and retry modules.

### Fixed
- `--followup` combined with `--bundle-repo` no longer injects the `REPOSITORY`
  block (which tells the provider not to wait for pasted files) and no longer
  runs the `REPO_UNREADABLE` sentinel check, so the inlined bundle is the only
  instruction the provider sees.
- The repository reference now inspects `git status --porcelain` and the count
  of commits not present on the remote, records `dirty`/`dirtyFiles`/
  `unpushedCommits`/`safeToReference`, and warns in the prompt when the local
  HEAD has not been pushed. A failed Git call degrades to "unknown" instead of
  failing the task.
- A stall kill preserves the stdout/stderr lines already captured instead of
  overwriting them with empty strings, and every watchdog, force-kill and drain
  timer is `unref()`ed so the CLI can exit on its own after `afterKill`.
- Provider retries persist their own `batch.stdout.<provider>.retry.log` and
  `batch.stderr.<provider>.retry.log`, and `refreshTask` reads them.
- The `repositoryFallbackCommand` for `wfa code` keeps the `code` subcommand
  with `--followup` and `--requirement` (the `FILE:` delivery contract), adds
  `--exclude`, and asks for missing files by name instead of degrading to
  `wfa ask`.
- A task now records `heartbeatAt`, refreshed every 45 seconds by the process
  that owns it. `wfa resolve`/`wfa collect` only treat `parentPid` as alive when
  that heartbeat is fresher than 180 seconds, so a recycled pid can no longer
  lock a task forever (measured on this machine: `parentPid 31808` had been
  reassigned to an unrelated MCP server, and `wfa resolve` refused to unlock a
  dead task with `TASK_STILL_RUNNING`). Tasks written by older versions keep the
  previous pid-only behaviour.

### Changed
- Each provider now runs its own single-job batch, so a tab closed by the
  previous job cannot strand the next one. This removes the U10 failure mode for
  `--detach` as well, not just for the synchronous path.
- `src/runner.js` (955 lines) is split into `runner-orchestration.js`,
  `runner-stall.js` and `runner-retry.js`; `runner.js` remains the stable public
  re-export shim.
- `wfa list` refreshes non-terminal tasks before printing, so a detached task no
  longer shows `running` after its worker has exited.
- `wfa install-skill` accepts `--target codex|workbuddy|<skills-dir>` instead of
  hardcoding `~/.codex/skills`.
- Chrome `profile.exit_type: "Crashed"` repair and `chrome-devtools-mcp.log`
  rotation moved into `src/ask-bridge.js`, so the external wrapper script in
  `~/.local/bin` is no longer required.

### Added
- `wfa stage` applies exact `ANCHOR:`/`REPLACE:` blocks in addition to complete
  `FILE:` blocks, accepts a conventional `./relative/path`, and refuses to stage
  a result whose `latexEscaping` heuristic fired.
- `tests/core-bugs.test.js` and extended `tests/repo-reference.test.js` cover the
  dirty/unpushed repository reference, the bundle/follow-up combination, stall
  log retention, anchor staging and the LaTeX guard (104 tests total).

## 0.2.4 - Unreleased

A request to a project that has a Git remote now points the providers at that
repository instead of asking the local agent to bundle source, and the two ways
a run could hang forever are closed.

### Added
- Default `REPOSITORY` prompt context from the detected Git remote (prefer `origin`), branch and HEAD commit; `--repo-url` overrides it and `--no-repo` disables it. `wfa code` no longer requires local files when a repository reference exists.
- A conservative `REPO_UNREADABLE` response classifier and per-provider `repoUnreadable` evidence. Such a response is not a completed answer; `wfa status` prints an explicit inline-source fallback command.
- Explicit `--bundle-repo` fallback: tracked UTF-8 source only, size caps, binary/generated exclusions and dry-run `{files, bytes, skipped}`. The existing 40 KiB prompt guard stays authoritative because ask-bridge truncates above roughly 44 KiB.
- `--continue-session` for explicit workspace conversation reuse; `--followup` continues the named task thread. Every independent task now defaults to a fresh conversation, and a reused conversation no longer silently absorbs a new task.
- Per-task `sessionPolicy` and `threadMismatch` diagnostics; a contaminated conversation URL is excluded from future workspace sessions.
- `--stall-timeout` (default 300 seconds; 0 disables), per-provider progress/metadata liveness checks, a distinct blocking `stalled` state and recovery instructions. A batch that goes silent is killed instead of waiting out the whole timeout.
- Windows `EPERM` collision recovery for the atomic task-store lock, including dead-PID and old-owner reclamation without stealing a live process's lock.

### Changed
- The web-first Skill now asks the providers to inspect the repository directly; local source bundling is no longer the default and follow-ups attach only specifically requested evidence.
- Updated README and CLI help for repository-first code, explicit session continuation, the fallback byte ceiling, stall recovery and the existing two-provider serial default.

## 0.2.3 - Unreleased

A run now asks ChatGPT **and** Gemini by default, and every default path is
hardened against the ask-bridge limitations measured on this machine. See
`docs/known-issues.md` for the defects that remain upstream-owned.

### Added
- `defaultProviders: ["chatgpt", "gemini"]` in config and constants: `wfa ask`, `wfa compare` and `wfa code` fan out to both providers unless `--provider`/`--providers` narrows it. `wfa login` still defaults to a single provider.
- `defaultConcurrency: 1`; the CLI resolves the default from config instead of hardcoding it.
- Gemini text attachments are inlined into the Gemini prompt (`===== FILE: ... =====` sections) instead of being uploaded, because the ask-bridge upload always times out. `--dry-run` reports `geminiInline: { files, bytes }`.
- `--allow-gemini-attachments` forces the native upload for testing or for a fixed ask-bridge build.
- `responseHeuristics` on every completed provider: `canvasStub` flags a short response that only links a downloadable artifact (ChatGPT put the body in Canvas) and `latexEscaping` flags `\vert{}` / `\lbrace{}` corruption (Gemini re-escaped the text). Reported by `wfa result`, `wfa status --json` and `wfa task`; `wfa result --stdout` writes them to stderr so the answer on stdout stays clean.
- `sessionIsolationWarning` when a non-fresh request lands on the same conversation URL as the most recent completed task for that workspace/provider, i.e. when `--new-session` did not actually isolate the run.
- Single-job retry for the serial-batch tab bug: when ask-bridge closes the previous job's tab and the next provider fails with `list_pages failed: The selected page has been closed` before submitting anything, that provider is re-run alone in its own `--concurrency 1` batch. Recorded as `retriedAsSingleBatch` on the provider plus a task-level `retryWarnings` entry, and surfaced by `wfa status` / `wfa task` as a `Retry:` line instead of staying buried in the ledger.
- `docs/known-issues.md` is now an upstream-only list (U1–U10) with reproduction, expectation and impact per item, ready to file against ask-bridge; wfa-side mitigations are listed separately and explicitly labelled as detection/workaround, not fixes.

### Changed
- A prompt above the size threshold is rejected **before** a task is created (`PROMPT_OVERSIZE`) instead of being sent and silently truncated at ~44 KiB. `--allow-oversize` still overrides.
- `--dry-run` reports `promptBytesByProvider`, `transportAttachmentBytes`, `blockReasons`, `geminiInline` and `geminiAttachmentBlocked`; the preview exits 2 when any provider is blocked.
- `wfa ask --help` documents the two-provider serial default, the `--concurrency` default of 1, and the new Gemini attachment behaviour.

### Fixed
- A Gemini binary/native attachment no longer starts a batch that is guaranteed to time out; it fails fast with `GEMINI_ATTACHMENT_UNSUPPORTED` and the exact options that work.
- A serial two-provider run no longer ends half-finished because of the second job's closed tab.
- `docs/known-issues.md` no longer claims ask-bridge 0.2.1; it targets the installed 0.4.0.

## 0.2.2

### Added
- `--concurrency <N>` is documented and validated as 1..3 independently of the provider count. `--concurrency 1` now runs several providers serially in one batch, which is the only safe mode on machines where concurrent browser tabs interfere with each other.
- `--dry-run` reports prompt bytes per provider plus a `promptSizeRisk` block. A prompt above 40 KiB for any provider marks the preview `sizeBlocked` and exits 2, because ask-bridge truncates silently around 44 KiB.
- `--allow-oversize` keeps `--dry-run` at exit 0 when the prompt exceeds the threshold, for cases where the size is known and accepted.
- ask-bridge stdout/stderr lines are streamed to the caller while the batch runs, so progress is visible before the process exits instead of arriving as one buffered block.
- `ATTACHMENT_UPLOAD_TIMEOUT` classifies the observed Gemini upload failure and explains that the prompt was never submitted.
- `docs/known-issues.md` documents reproductions, evidence and workarounds for the upstream limitations measured against ask-bridge 0.4.0.

### Changed
- `wfa compare` help now points at `--concurrency 1` instead of claiming concurrent execution is the only mode.
- `--new-session` prints a warning that the underlying ask-bridge build may still reuse an open tab, so provider-side isolation has to be verified rather than assumed.
- `--dry-run` exit codes are based on a single `blocked` flag covering both secret findings and prompt-size risk.
- `WORKSPACE_PROVIDER_LOCKED` errors now name the exact `wfa status` / `wfa wait` / `wfa resolve --confirm` command to run, and state that `--new-session` does not bypass a request that may already have been submitted.

### Fixed
- A single `failed` job no longer locks the workspace/provider forever. Failures proven to happen before submission — failed tab load, failed prompt submission (send button never enabled), and Gemini attachment upload timeout — no longer block the next request. `timed_out`, `recoverable`, `interrupted_unknown`, generic `failed`, and any failure carrying a thread URL, result path or completion proof still block, because an uncertain resend is worse than an explicit resolve.
- Multi-byte UTF-8 split across chunk boundaries is decoded correctly before line splitting.

## 0.2.1 - Unreleased

### Added
- Automatically adopt ask-bridge per-job results only when terminal metadata has an exact job/provider identity, `state: completed`, and a stable non-empty UTF-8 `response.md` artifact.
- Persist a completion proof containing metadata and response SHA-256 hashes; verify it again before result reads, collection and code staging/application.
- Make `wfa collect` idempotent for verified or already-saved results, without an extra confirmation or a redundant `ask-bridge get` call.
- Report newly auto-collected results from `wfa wait` / `wfa attach` and optionally stage completed code results.
- Keep the workspace/provider lock while the owning WFA/ask-bridge process is still cleaning up, even when a per-provider result is already safe to read.
- Require exact ask-bridge `id` and `provider` metadata fields and reject symlinked, unstable, empty, invalid-UTF-8 or identity-mismatched artifacts.

### Safety
- Completion is based on ask-bridge's terminal batch metadata, never on repeated or unchanged response text.
- `--confirm-complete` remains required only for manual recovery through `ask-bridge get` when no trusted terminal artifact exists.
- A completed per-provider result can be read while batch cleanup is pending, but a new task for the same workspace/provider remains blocked until the owning process exits.
- Manual `get` results are marked separately and do not receive an ask-bridge batch completion proof.

## 0.2.0 - Unreleased

### Added
- Recursive file/directory/glob attachment expansion with exclusions, safe traversal defaults, image classification and native document attachments.
- UTF-8 line-numbered source bundling for `wfa code`, with dry-run preview, estimated context size and secret-location scanning.
- `full-file` and `spec` code modes; spec results are not eligible for automatic file staging/application.
- Per-provider first-session/fresh injection of `.wfa/active-brief.md` and explicit `--brief-file`.
- WFA task follow-up by parent task ID, preserving the exact provider conversation URL and parent lineage.
- Native detached ask-bridge launch with task-scoped output logs and read-only `wait` / `attach`.
- Structured rate-limit, login-required and Cloudflare error classification with recovery guidance.
- Revision-based collect/refresh compare-and-swap checks to prevent stale metadata from resurrecting or overwriting newer task state.
- Result reading, safe staging and explicit hash-verified apply with rollback backups.

### Safety
- Dry-run does not create tasks or invoke a provider.
- Uncertain requests are never automatically resent.
- Read-only reattachment does not send or collect a new prompt.
- Collect requires explicit completion confirmation; two matching partial responses never certify completion.
- Detached launch must confirm a PID; launch failure is recorded as `failed_before_start`.
- Provider-generated code is never applied automatically; `--confirm` is required.


## 0.1.1 — Reliable recovery and exit status

- Preserve the latest successful provider session when inspecting historic tasks or resolving failed follow-ups.
- Return a nonzero exit code for incomplete requests while keeping the task summary and any completed results.
- Keep uncertain submissions recoverable after post-launch process errors.
- Coordinate upstream updates with new task launches.
- Quote provider lists in PowerShell examples so they reach the npm CLI shim as a single argument.

- Disable provider reasoning-strength selection in WFA. Requests use each provider's current web UI setting; model selection, parallel execution and task recovery remain available.
- Bound the local ask-bridge stdio drain after the child process exits, so inherited descendant handles cannot keep `wfa ask` waiting indefinitely. Preserve captured output and record when the drain grace period is used.

## 0.1.0 — Initial project package

- Added local `wfa` CLI backed by the independently installed ask-bridge executable.
- Added single-provider ask, concurrent multi-provider compare and complete-code delegation modes.
- Added workspace/provider session persistence, task ledger, request fingerprinting and duplicate-send protection.
- Added fail-closed handling for timed-out, recoverable and interrupted tasks.
- Added explicit response collection and manual task-abandon controls.
- Added the single Codex `web-first` Skill and Windows/Ubuntu CI.
