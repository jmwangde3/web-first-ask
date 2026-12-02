// D5 offline summariser: pause distribution over pause-event JSONL logs.
//
// Usage (Windows, PowerShell):
//   node scripts/summarize-pauses.mjs <run-dir>\pause-events.jsonl [<more>.jsonl ...]
// Reads one or more log files written by `appendPauseEvents`
// (src/stall-measurement.js), prints counts plus pause-duration p50/p90/max.
// Each file is paired independently before pooling completed durations.
// Exits 1 for unreadable/malformed input or when no events are found.
// No browser, no login, no network — pure offline log analysis.
import { readFile } from "node:fs/promises";
import {
  formatPauseSummary,
  formatStallDecisions,
  summarizePauseLogs,
  summarizeStallDecisions,
} from "../src/stall-measurement.js";

const files = process.argv.slice(2).filter((arg) => !arg.startsWith("-"));
if (!files.length) {
  process.stderr.write("usage: node scripts/summarize-pauses.mjs <pause-events.jsonl> [...]\n");
  process.exitCode = 1;
} else {
  const logs = [];
  for (const file of files) {
    let text;
    try {
      text = await readFile(file, "utf8");
    } catch (err) {
      process.stderr.write(`wfa: cannot read ${file}: ${err.message}\n`);
      process.exitCode = 1;
      continue;
    }
    const events = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        if (!event || typeof event !== "object" || Array.isArray(event) || typeof event.type !== "string") throw new Error("invalid event");
        events.push(event);
      } catch {
        process.stderr.write(`wfa: malformed pause event in ${file}\n`);
        process.exitCode = 1;
      }
    }
    logs.push(events);
  }
  const events = logs.flat();
  // An incomplete input set cannot support a distribution verdict.
  if (!process.exitCode && !events.length) {
    process.stderr.write("wfa: no pause events found in the given file(s)\n");
    process.exitCode = 1;
  } else if (!process.exitCode) {
    const summary = summarizePauseLogs(logs);
    const decisions = summarizeStallDecisions(events);
    process.stdout.write(`files: ${files.join(", ")}\nevents: ${events.length}\n${formatPauseSummary(summary)}\n${formatStallDecisions(decisions)}\n`);
    // D5: decisions describe observed liveness, not the cause of a pause.
    if (decisions.stallDead > 0) {
      process.stdout.write("verdict: a dead stall was declared — see the dead reason(s) above\n");
    } else if (decisions.stallAliveContinued > 0 && decisions.stallContinuedWaitExhausted === 0) {
      process.stdout.write("verdict: paused-but-alive turn(s) kept waiting past the 420 s boundary — check whether they completed or are still open; cause undetermined\n");
    } else if (decisions.stallContinuedWaitExhausted > 0) {
      process.stdout.write("verdict: an alive turn exhausted the continued-wait budget — revisit the budget with this data, do not just raise a bare number\n");
    } else if (summary.timedOutPauses > 0) {
      process.stdout.write("verdict: pause(s) hit the open-pause timeout fallback and were force-closed — the turn did not resolve by progress; check the stall decisions\n");
    } else if (summary.maxMs !== null && summary.maxMs > 420000) {
      process.stdout.write("verdict: a completed pause exceeded the 420 s stall default — revisit it (see D5 decision in src/stall-measurement.js)\n");
    } else if (summary.openPauses > 0) {
      process.stdout.write("verdict: open (censored) pauses present — durations unknown, more runs needed\n");
    } else {
      process.stdout.write("verdict: no completed pause exceeded the 420 s stall default in this data\n");
    }
  }
}
