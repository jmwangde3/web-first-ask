// R14 item 1 (2026-11-27, round 14, P1): restore the background-tab
// anti-throttling switches that F13 (round 13) removed. Round-13 live
// verification (REPORT-a48b0b53.md) found the D3 submit-ignored root cause
// is tab visibility / background-tab throttling: a background tab's submit
// never executed within the 60 s window (3x `send_unconfirmed`), while the
// same tab activated to the foreground completed in 35.8 s. The default
// mode is `background` and its window sits off-screen, so these switches
// are what keep the background tab's JS, timers and network alive —
// without them the default mode is intermittently unusable. Do not remove
// them again without live evidence that background submits still execute.
import assert from "node:assert/strict";
import test from "node:test";
import { buildChromeArgs } from "../src/browser/launch.js";

// Every switch covers a distinct throttling vector, so all four must be
// present: renderer backgrounding (JS keeps running), timer throttling
// (submit/ACK timers fire on schedule), occluded-window backgrounding
// (the off-screen background-mode window is occluded by definition), and
// background networking (submit request / streaming answer not paused).
const ANTI_THROTTLING_FLAGS = [
  "--disable-renderer-backgrounding",
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-background-networking",
];

test("R14 item 1: anti-throttling flags present in every launch mode", () => {
  for (const mode of ["background", "visible", "headless", "headful"]) {
    const args = buildChromeArgs({ userDataDir: "/tmp/profile", mode });
    for (const flag of ANTI_THROTTLING_FLAGS) {
      assert.ok(args.includes(flag), `${mode} must include ${flag}`);
    }
  }
});

test("R14 item 1: background mode still has no --restore-last-session (D10)", () => {
  const args = buildChromeArgs({ userDataDir: "/tmp/profile", mode: "background" });
  assert.ok(!args.includes("--restore-last-session"));
});
