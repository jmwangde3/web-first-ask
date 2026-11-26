// D3 pending-nodes probe (2026-11-26, fix round 10, live REPORT-5848d1b4.md).
//
// READ-ONLY. Run against the already-open, logged-in Gemini tab AFTER a
// `wfa cdp ask --file` turn ends TIMEOUT despite the answer being visible
// on the page (userTurns=1, model-response=1, correct content, but the
// CLI never returned `completed`). The send works since round 9; only
// completion detection fails. The round-10 investigation could not pin
// the failing gate from code: `waitForCompletion` needs `belongs &&
// hasAnswer && settled && stopGateSatisfied && actionsDone`, and the two
// gates that can stay false are `settled` (needs 4 s with no change in
// answer text / pendingCount / page full text) and `actionsDone`
// (`isActionsDone`, `driver.js:27-36`: false when no `message-actions`
// element exists AND `pendingCount > 0` inside the last `model-response`).
// The stale-pending rescue cannot help a SHORT answer (needs
// `modelTextChars >= 1000`, window 420 s > the 180 s run timeout), and
// the suite proved a short-answer tier false-completes genuine pauses,
// so it was reverted. This probe captures the one piece of evidence that
// can still justify a completion path: WHAT the stuck pending nodes are.
//
// Run while the broker is STOPPED and the user's Chrome (the one holding
// the profile) is running with remote debugging on the port recorded in
// browser.lock (actualDebugPort):
//
//   node scripts/d3-pending-nodes.mjs --port 4040 [--file H:\path\d3-attachment.txt]
//
// --file is optional: with it, each pending node is also checked for the
// file's basename/stem, so a file-related marker shows up directly.
//
// Prints one JSON object to stdout. Exit 0 even when the page is in a
// surprising state — the surprise IS the evidence. Exit 1 only when the
// probe itself could not attach (no Gemini tab, wrong port, Chrome not
// reachable).
//
// What each field settles (see docs/backlog.md D3, round-10 follow-up):
// - readState: the adapter's own read (pendingCount, stopVisible,
//   answerChars, userTurns, answerActionsVisible, modelTextChars) —
//   compare with what waitForCompletion saw. `status=streaming` with
//   pendingCount > 0 is the stale-pending shape.
// - pendingNodes: every `span.pending, p.pending` node inside the last
//   model-response (the exact selector the adapter counts at
//   `gemini.js:535-536`), with count + outerHTML/text/className each.
//   Ordinary streaming placeholders mean the wait loop cannot complete
//   this shape at all; a node carrying the filename, an upload state, or
//   a file-related marker is the only thing that would justify a
//   completion path scoped to attached short answers.
// - pendingLikeCount: broader `[class*="pending"]` count in the same
//   response, in case the pending nodes use a different class pattern
//   than the adapter's selector.
// - actionsPresent: whether a `message-actions` element exists in the
//   last model-response (the other half of `isActionsDone`).

import path from "node:path";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import { connectCdp } from "../src/browser/cdp.js";
import { listPageTargets } from "../src/browser/driver.js";

function parseArgs(argv) {
  const out = { port: 9222, file: null, urlSubstr: "gemini.google.com/app" };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--port") out.port = Number(argv[i + 1]);
    if (argv[i] === "--file") out.file = argv[i + 1];
    if (argv[i] === "--url") out.urlSubstr = argv[i + 1];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const file = args.file ? path.resolve(args.file) : null;
const fileBase = file ? path.basename(file) : null;
const fileStem = fileBase ? fileBase.replace(/\.[^.]*$/, "") : null;

const fail = (message, extra = {}) => {
  console.log(JSON.stringify({ ok: false, error: message, ...extra }, null, 2));
  process.exit(1);
};

const cdp = await connectCdp(args.port).catch((err) => fail(`connectCdp failed: ${err?.message || err}`));
try {
  const targets = await listPageTargets(cdp).catch((err) => fail(`Target.getTargets failed: ${err?.message || err}`));
  const target = targets.find((t) => String(t?.url || "").includes(args.urlSubstr));
  if (!target) {
    fail("no Gemini app tab found", {
      urlSubstr: args.urlSubstr,
      pageUrls: targets.map((t) => t?.url || null).slice(0, 10),
    });
  }

  const attach = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
  const sessionId = attach?.sessionId;
  if (!sessionId) fail("Target.attachToTarget returned no sessionId", { targetId: target.targetId });

  const evaluate = async (expression) => {
    try {
      const res = await cdp.send("Runtime.evaluate", {
        expression, returnByValue: true, awaitPromise: true,
      }, sessionId);
      if (res?.exceptionDetails) return { __error: res.exceptionDetails?.exception?.description || "evaluate exception" };
      return res?.result?.value ?? null;
    } catch (err) {
      return { __error: err?.message || String(err) };
    }
  };

  const probeJs = `(() => {
    const responses = [...document.querySelectorAll("model-response")];
    const last = responses.length ? responses[responses.length - 1] : null;
    const describe = (el) => {
      const text = String(el.innerText || el.textContent || "");
      const html = el.outerHTML || "";
      const hay = [text, el.className, el.getAttribute("aria-label"), el.getAttribute("title")].filter(Boolean).join(" ");
      return {
        tag: el.tagName || null,
        className: String(el.className || "").slice(0, 300),
        text: text.trim().slice(0, 300),
        outerHTML: html.slice(0, 2000),
        mentionsFile: ${JSON.stringify(fileBase)} ? hay.includes(${JSON.stringify(fileBase)}) || (${JSON.stringify(fileStem)} ? hay.includes(${JSON.stringify(fileStem)}) : false) : null,
        looksFileRelated: /upload|attach|file|zip|处理|上传/i.test(hay),
      };
    };
    const pendingNodes = last ? [...last.querySelectorAll("span.pending, p.pending")].map(describe) : [];
    const pendingLike = last ? last.querySelectorAll('[class*="pending"]').length : 0;
    const actionsPresent = last ? Boolean(last.querySelector("message-actions")) : false;
    const lastText = last ? String(last.innerText || last.textContent || "") : "";
    return {
      modelResponseCount: responses.length,
      lastModelResponseChars: lastText.length,
      lastModelResponseHead: lastText.trim().slice(0, 200),
      pendingCount: pendingNodes.length,
      pendingNodes,
      pendingLikeCount: pendingLike,
      actionsPresent,
    };
  })()`;

  const state = await evaluate(probeJs);
  const readState = await evaluate(geminiAdapter.buildReadStateJs());
  const verify = file ? await evaluate(geminiAdapter.buildAttachmentVerifyJs([file])) : null;

  console.log(JSON.stringify({
    ok: true,
    file,
    targetUrl: target.url,
    state,
    readState,
    verify,
  }, null, 2));
} finally {
  cdp.close();
}
