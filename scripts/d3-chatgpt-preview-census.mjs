// D3 ChatGPT preview census (2026-12-01, review diagnostic).
//
// READ-ONLY: attaches to one already-open ChatGPT tab and evaluates a DOM
// census. It does not click, type, choose files, submit, navigate, activate a
// tab, or read prompt/file contents. Run once with an empty composer and once
// after a manually attached test image to compare the DOM shape:
//
//   node scripts/d3-chatgpt-preview-census.mjs --port 9222
//   node scripts/d3-chatgpt-preview-census.mjs --port 9222 --target-id <id>
//
// Records composer filename labels, image alt text, geometry and readiness
// metadata, never prompt contents, image bytes/URLs or conversation history.
// --expect <file> (repeatable) evaluates the production pre-submit gate in
// the same DOM snapshot; --baseline evaluates the exact expected prefix
// without requiring a send-ready button (empty by default).
// Neither mode submits, uploads, or verifies server-side completion.

import { connectCdp } from "../src/browser/cdp.js";
import { listPageTargets } from "../src/browser/driver.js";
import { buildAttachmentPreviewCensusJs, buildAttachmentVerifyJs, buildAttachmentBaselineJs } from "../src/browser/adapters/chatgpt.js";

function parseArgs(argv) {
  const out = { port: 9222, targetId: null, expect: [], baseline: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--port" && argv[i + 1]) out.port = Number(argv[++i]);
    else if (argv[i] === "--target-id" && argv[i + 1]) out.targetId = String(argv[++i]);
    else if (argv[i] === "--expect" && argv[i + 1]) out.expect.push(String(argv[++i]));
    else if (argv[i] === "--baseline") out.baseline = true;
    else if (argv[i] === "--help" || argv[i] === "-h") out.help = true;
    else throw new Error(`Unknown or incomplete argument: ${argv[i]}`);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  process.stdout.write("Usage: node scripts/d3-chatgpt-preview-census.mjs [--port 9222] [--target-id <targetId>] [--baseline] [--expect <file> ...]\n");
  process.exit(0);
}
if (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535) {
  process.stderr.write("Invalid --port; expected an integer from 1 to 65535.\n");
  process.exit(2);
}

let cdp = null;
try {
  cdp = await connectCdp(args.port);
  const targets = await listPageTargets(cdp);
  const chatgptTargets = targets.filter((target) => {
    if (target?.type && target.type !== "page") return false;
    try {
      const host = new URL(String(target?.url || "")).hostname.toLowerCase();
      return host === "chatgpt.com" || host === "www.chatgpt.com";
    } catch {
      return false;
    }
  });
  const target = args.targetId
    ? chatgptTargets.find((item) => item.targetId === args.targetId)
    : chatgptTargets.length === 1 ? chatgptTargets[0] : null;
  if (!target) {
    throw new Error(args.targetId
      ? "The requested ChatGPT target was not found on this CDP port."
      : `Expected exactly one ChatGPT page target; found ${chatgptTargets.length}. Re-run with --target-id.`);
  }

  const attached = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
  const sessionId = attached?.sessionId;
  if (!sessionId) throw new Error("Target.attachToTarget returned no sessionId.");

  const verifyJs = args.baseline ? buildAttachmentBaselineJs(args.expect)
    : args.expect.length ? buildAttachmentVerifyJs(args.expect) : "null";
  const result = await cdp.send("Runtime.evaluate", {
    expression: `(() => ({ census: ${buildAttachmentPreviewCensusJs()}, verification: ${verifyJs} }))()`,
    returnByValue: true,
  }, sessionId);
  if (result?.exceptionDetails) {
    throw new Error(result.exceptionDetails?.exception?.description || "Preview census evaluation failed.");
  }
  const { census, verification } = result?.result?.value || {};
  if (!census || census.readOnly !== true) throw new Error("Preview census returned no trusted result.");

  let origin = null;
  try { origin = new URL(String(target.url || "")).origin; } catch {}
  process.stdout.write(`${JSON.stringify({
    ok: true,
    target: { targetId: target.targetId, origin },
    census,
    verification,
  }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    ok: false,
    error: String(error?.message || error),
  }, null, 2)}\n`);
  process.exitCode = 1;
} finally {
  try { cdp?.close(); } catch {}
}
