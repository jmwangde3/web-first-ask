# Contributing

## Scope

Keep this repository a small local Node.js CLI + one Codex Skill. The supported
browser path is the built-in CDP engine and its local broker; do not make core
features depend on ask-bridge.

Do not:
- add a Codex-facing MCP server or compatibility layer;
- copy or vendor ask-bridge browser-control code;
- add a second browser automation engine;
- automatically resend an uncertain prompt;
- write provider-generated code directly into a user's target repository;
- weaken the broker's 4-per-provider / 8-total capacity or the provider+conversation turn lock.

The concurrency rule is resolved by `docs/requirements.md` §II.2: four Gemini
and four ChatGPT generations may run concurrently. A single fan-out invocation
is separate from the broker-wide concurrency limit.

## Development

Requirements: a supported Node.js version from `package.json`.

```powershell
npm run check
npm test
```

Add focused regression tests for changed behavior. Keep runtime dependencies at
zero unless there is a concrete, reviewed need. Use bounded retries only for
known transient filesystem errors; persistent permission/lock errors must fail
closed.

## Browser verification

Mocked DOM tests do not prove current provider selectors. Record live checks
separately and do not claim live verification unless a real Chrome session and
the relevant logged-in provider were exercised. Claude's full login/attachment/download matrix and Windows foreground/file-sharing
behavior must remain explicitly unverified until tested. Partial Claude
send/read/delete evidence is not full provider conformance.

## Skill behavior

The Skill is a compact operating contract: submit once, read the same turn,
never blindly resend, preserve provider output, and record exact WFA
reproduction steps rather than self-modifying WFA source code.
