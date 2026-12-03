# Security and Local Data

`web-first-ask` (`wfa`) is a single-user local CLI and resident loopback broker (`127.0.0.1` with per-instance `x-wfa-token` authentication). It does not operate a remote service or upload prompts to any third-party backend other than the web AI providers you explicitly invoke in your local Chrome profile.

## Local State Directory (`<wfa-home>`)

The local home directory contains:

- `chrome-profile/`: managed Chromium user profile (cookies and provider web sessions);
- `broker.json` and `broker.lock`: loopback broker endpoint, PID, and per-instance auth token;
- `risk-control-halt.json` and `gemini-quarantine.json`: persistent fail-closed safety latches with UUID `eventId`;
- `turns/`, `results/`, `journal/`, `requests/`, and `conversations.json`: turn snapshots, answers, idempotency hashes, and conversation URL mappings;
- `downloads/`: default directory for `wfa cdp download` artifacts;
- `debug-issues.md` (rotated at 512 KB): local reproduction log when debug logging is enabled.

Protect `<wfa-home>` as sensitive user data. JSON state files written by `wfa` use mode `0600` on POSIX systems where supported; on Windows, normal inherited user ACLs apply.

## Privacy & Operational Guardrails

- **WebRTC IP leak protection**: managed Chrome launches with `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` to avoid exposing local/LAN IPs.
- **No blind resends**: uncertain or interrupted turns are recorded in the local commit journal (`409 previously_submitted_uncertain`) rather than automatically re-submitted.
- **Fail-closed safety latches**: corrupted or unreadable `risk-control-halt.json` / `gemini-quarantine.json` files fail closed (`423`) until explicitly recovered by the user.
- **Avoid attaching secrets**: do not attach passwords, API keys, session cookies, private keys, or unrelated sensitive files unless you explicitly intend to send them to the chosen web provider.
