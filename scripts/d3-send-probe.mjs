// D3 send probe (2026-11-26, fix round 8, live REPORT-568eea8e.md).
//
// READ-ONLY. Run against the already-open, logged-in Gemini tab that
// holds the UNSENT draft after a `send_unconfirmed` failure — the chip
// matched (round-7 fix works) but the click AND the Enter fallback both
// did nothing, 3/3 on CDP and broker paths. The cause cannot be settled
// from code: this probe captures, at the failure state, everything the
// code cannot see — focus, the real send control(s), the chip's
// processing state, and the editor structure.
//
// Run while the broker is STOPPED and the user's Chrome (the one holding
// the profile) is running with remote debugging on the port recorded in
// browser.lock (actualDebugPort):
//
//   node scripts/d3-send-probe.mjs --port 4040 [--file H:\path\d3-attachment.txt]
//
// --file is optional: with it, the probe also runs the same attachment
// verify diag attachFiles polls on; without it that field is null.
//
// Prints one JSON object to stdout. Exit 0 even when the page is in a
// surprising state — the surprise IS the evidence. Exit 1 only when the
// probe itself could not attach (no Gemini tab, wrong port, Chrome not
// reachable).
//
// What each field settles (see docs/backlog.md D3):
// - activeElement: where keyboard focus actually is. Enter goes to the
//   focused element; if it is not the contenteditable editor, the Enter
//   fallback never had a target. Compare with typePrompt, which focuses
//   the editor before typing — something after typing must have moved it.
// - sendButtons: every element matching the adapter's sendSelector, with
//   aria-label / disabled / aria-disabled / rect / visibility. Exactly
//   one enabled button is what submitTurn clicked; if there are two, or
//   the one has a different label than expected, the selector is wrong.
// - sendLikeButtons: sweep of every button whose aria-label or text
//   contains Send/发送/Submit/提交 — catches a second submit control
//   the selector misses (e.g. a "send with attachment" variant).
// - chip: outerHTML of every element the chip selector matches, plus any
//   processing indicator inside the composer (spinner / progress /
//   loading / uploading / aria-busy / "上传中" / "处理中"). A chip still
//   processing explains a composer that silently ignores submit.
// - editor: the contenteditable's innerHTML (truncated), whether the
//   prompt text is still in it, and whether the chip sits INSIDE the
//   editable (that would corrupt the editorEmpty ACK read).
// - verify: the attachment verify diag for --file, if given.
// - readState: userTurns / editorEmpty from the adapter's own read, so
//   the probe state can be compared with what submitTurn saw.
//
// After this probe, the OPERATOR (not the script) does two manual steps
// in the same tab, reporting each outcome separately:
//   1. Press Enter on the physical keyboard. If the prompt submits, the
//      CDP-dispatched Enter was the problem (focus or event path).
//   2. If Enter does nothing, click the send button with the mouse. If
//      that submits, the JS .click() was the problem; if it also does
//      nothing, the composer itself is refusing with an attachment
//      present (processing gate or a different submit control).
// The draft was never sent, so either manual step is a first submit, not
// a resend. If either step submits, close the tab or let the answer run;
// do not re-run wfa against the same draft afterwards.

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
    const describe = (el) => {
      if (!el) return null;
      const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
      const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
      return {
        tag: el.tagName || null,
        id: el.id || null,
        className: String(el.className || "").slice(0, 200),
        ariaLabel: typeof el.getAttribute === "function" ? el.getAttribute("aria-label") : null,
        text: String(el.innerText || el.textContent || "").trim().slice(0, 120),
        disabled: Boolean(el.disabled),
        ariaDisabled: typeof el.getAttribute === "function" ? el.getAttribute("aria-disabled") : null,
        rect: r ? { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) } : null,
        visible: style ? (style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0") : null,
        outerHTML: (el.outerHTML || "").slice(0, 800),
      };
    };
    const active = document.activeElement;
    const editor = document.querySelector(${JSON.stringify(geminiAdapter.editorSelector)});
    const sendButtons = [...document.querySelectorAll(${JSON.stringify(geminiAdapter.sendSelector)})].map(describe);
    const sendLike = [...document.querySelectorAll("button")].filter((el) => {
      const hay = [el.getAttribute("aria-label"), el.innerText, el.textContent, el.getAttribute("title")].filter(Boolean).join(" ");
      return /send|submit|发送|提交/i.test(hay);
    }).map(describe);
    const chipEls = [...document.querySelectorAll(${JSON.stringify(geminiAdapter.attachmentChipSelector)})];
    const composer = document.querySelector("rich-textarea") || editor?.closest("rich-textarea") || null;
    const processing = [];
    if (composer) {
      for (const el of composer.querySelectorAll("[aria-busy='true'], [class*='spinner'], [class*='progress'], [class*='loading'], [class*='uploading']")) {
        processing.push(describe(el));
      }
      const txt = String(composer.innerText || composer.textContent || "");
      if (/processing|uploading|上传中|处理中|正在上传/i.test(txt)) {
        processing.push({ note: "processing-like text present in composer", text: txt.slice(0, 300) });
      }
    }
    const editorHtml = editor ? (editor.innerHTML || "").slice(0, 2000) : null;
    const editorText = editor ? String(editor.innerText || editor.textContent || "").trim() : null;
    const chipInsideEditor = editor && chipEls.length ? chipEls.some((c) => editor.contains(c)) : false;
    const editorInsideChip = editor && chipEls.length ? chipEls.some((c) => c.contains(editor)) : false;
    return {
      activeElement: describe(active),
      activeIsEditor: active === editor,
      editorFound: Boolean(editor),
      editorText,
      editorHtml,
      chipInsideEditor,
      editorInsideChip,
      sendButtons,
      sendLikeButtons: sendLike,
      chips: chipEls.map((el) => (el.outerHTML || "").slice(0, 2000)),
      chipCount: chipEls.length,
      processingIndicators: processing,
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
