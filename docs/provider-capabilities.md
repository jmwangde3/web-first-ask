# Provider capability matrix

Last updated: 2026-11-30. This matrix distinguishes the implemented adapter surface from live-verified behavior. Mocked DOM tests are not proof that a provider's current production DOM matches the selectors.

| Provider | Adapter | Default role | Live verification status | Notes |
|---|---|---|---|---|
| ChatGPT Web | `src/browser/adapters/chatgpt.js` | Default pair; primary code-patch verifier | Core ask/read/login selectors previously tested; current attachment and download flows still require a fresh live run | Uses the currently selected web model/reasoning setting; WFA does not change it. |
| Gemini Web | `src/browser/adapters/gemini.js` | Default pair; new sessions default to Task mode | Core ask/read/Task-mode flows previously tested; attachment completion and long-background throttling need fresh live checks | `--gemini-mode chat` explicitly selects Chat mode. `modelTextChars` is a progress-only signal; positive pending count is not completion. |
| Claude Web | `src/browser/adapters/claude.js` | Optional third provider | **Partially live-verified in reference evidence (2026-11-30); not rerun in this patch** | Reference evidence records a live send selector, exact-marker read and cleanup flow. Full login, attachment and download behavior remains unverified; do not claim complete production conformance. |

## Delegation and artifact contract

- The default fan-out pair is ChatGPT + Gemini. Claude may be selected explicitly.
- ChatGPT is the preferred provider for a complete patch plus `git apply --check` and full test execution when its sandbox has the required Node/Git toolchain.
- Gemini Task mode may use its sandbox for repository operations when available; Gemini Chat mode is suitable for patch generation but must not be assumed to have Node/npm/Git.
- The local agent always inspects provider output independently and runs the repository's own checks before applying or accepting a patch.
- The task ledger stores request identity, hashes, provider state and artifact paths. Prompt/response bodies are not stored in turn metadata; answer files/results are separate artifacts.
