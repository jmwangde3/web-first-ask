# Provider capability matrix

Last updated: 2026-11-30. This matrix distinguishes the implemented adapter surface from live-verified behavior. Mocked DOM tests are not proof that a provider's current production DOM matches the selectors.

| Provider | Adapter | Default role | Live verification status | Notes |
|---|---|---|---|---|
| ChatGPT Web | `src/browser/adapters/chatgpt.js` | Default pair; primary code-patch verifier | Round-2 live 4+4 concurrency and round-3 background one-off cleanup passed. Stabilization-v2 confirmed text/CSV/PDF/DOCX/ZIP receipts but `.png` was silently omitted by native `--file`. Stabilization-v3 still failed live ChatGPT PNG/JPG/mixed uploads: the selected hidden media input remained empty. Stabilization-v4 attempts the trusted chooser-event route (`Page.fileChooserOpened.backendNodeId`) and records successful chooser evidence in `turn.evidence.attachmentUpload`; this is not live-verified until the Windows image receipt matrix passes. Downloads remain live-unverified. | Uses the currently selected web model/reasoning setting; WFA does not change it. ZIP/bundle upload limitations observed earlier are handled by the text-bundle code-task path; do not infer arbitrary archive support. |
| Gemini Web | `src/browser/adapters/gemini.js` | Default pair; new sessions default to Task mode | Round-1 Task-mode confirmation, round-2 live 4+4 concurrency and round-3 background one-off cleanup passed. Stabilization-v2 confirmed TXT/CSV/PDF/ZIP receipts, rejected a valid DOCX stem-only chip, silently omitted PNG, and failed a same-conversation Task follow-up; stabilization-v3 adds targeted DOCX/Task repairs, but live Gemini D3/F1 re-acceptance was blocked by the account usage-limit page. Stabilization-v4 does not change Gemini upload code. Five-run D5 pause measurement collected; 420 s threshold remains provisional. | `--gemini-mode chat` explicitly selects Chat mode. `modelTextChars` is a progress-only signal; positive pending count is not completion. |
| Claude Web | `src/browser/adapters/claude.js` | Optional third provider | Round-3 live ask/cleanup passed; reference evidence also records exact-marker read. Full login, attachment and download behavior remains unverified. | Do not claim complete production conformance until the remaining live matrix is run. |

## Delegation and artifact contract

- The default fan-out pair is ChatGPT + Gemini. Claude may be selected explicitly.
- ChatGPT is the preferred provider for a complete patch plus `git apply --check` and full test execution when its sandbox has the required Node/Git toolchain.
- Gemini Task mode may use its sandbox for repository operations when available; Gemini Chat mode is suitable for patch generation but must not be assumed to have Node/npm/Git.
- Every code-changing provider turn must explicitly include `--code-task` on that invocation. Repeat it for every same-`--conversation-id` incremental repair after local `HEAD` changes; repository snapshots are per-turn and are never inherited from an earlier attachment. The generated provider prompt marks the newly attached snapshot as authoritative for that turn and superseding earlier snapshot/commit references.
- Without `--code-task`, WFA does not package or upload the repository. A named-conversation human-mode reminder is informational only; pure discussion/clarification does not require a snapshot. JSON mode suppresses the reminder.
- `--code-task` is currently single-provider only; do not use it with `--providers` fan-out. Use a fresh request ID for a changed payload.
- The local agent always inspects provider output independently and runs the repository's own checks before applying or accepting a patch.
- The task ledger stores request identity, hashes, provider state and artifact paths. Prompt/response bodies are not stored in turn metadata; answer files/results are separate artifacts.
