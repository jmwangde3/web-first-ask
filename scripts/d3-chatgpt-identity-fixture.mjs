// Offline browser fixture for the 2026-12-02 ChatGPT attachment DOM.
// Usage: node scripts/d3-chatgpt-identity-fixture.mjs <output.html>
// Open the generated HTML in a fresh local browser (no network required).
// Its <pre> contains JSON results from the actual adapter expressions.
import { writeFileSync } from "node:fs";
import { buildAttachmentBaselineJs, buildAttachmentVerifyJs, buildAttachmentPreviewCensusJs } from "../src/browser/adapters/chatgpt.js";

const output = process.argv[2];
if (!output || process.argv.length !== 3) throw new Error("Usage: node scripts/d3-chatgpt-identity-fixture.mjs <output.html>");
const escape = (s) => String(s).replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
// 1x1 decoded image; this fixture tests identity/structure, not image bytes.
const pixel = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const image = (name, { alt = name, remove = `移除“${name}”`, attributes = "", tail = "" } = {}) =>
  `<div class="tile composer-attachment-surface group/composer-attachment" role="button" aria-haspopup="dialog" aria-expanded="false" data-state="closed" aria-label="${escape(name)}" ${attributes}>
    <span class="composer-attachment-surface holder"><img alt="${escape(alt)}" src="${pixel}"><span class="composer-attachment-surface ring" aria-hidden="true"></span></span>
    <button type="button" class="remove" aria-label="${escape(remove)}"></button>${tail}
  </div>`;
const documentTile = (name, { text = name, state = null, remove = `移除 ${name}`, attributes = "" } = {}) =>
  `<span class="tile group/composer-attachment" ${attributes}>
    <span class="composer-attachment-surface holder">
      ${state === null ? "" : `<span data-attachment-thumbnail-source="workspace" data-attachment-thumbnail-state="${state}"><img alt="" src="${pixel}" data-attachment-thumbnail-source="workspace" data-attachment-thumbnail-state="${state}"></span>`}
      <span class="truncate">${escape(text)}</span><span class="composer-attachment-surface ring" aria-hidden="true"></span>
      <button type="button" class="composer-attachment-surface overlay" aria-label="${escape(name)}"></button>
    </span><button type="button" class="remove" aria-label="${escape(remove)}"></button>
  </span>`;
const editor = '<div class="editor" role="textbox" contenteditable="true"></div>';
const page = (tiles = "", { send = "", extra = "", outside = "", formAttributes = "" } = {}) =>
  `<form ${formAttributes}><div class="list">${tiles}</div>${editor}<button type="submit" ${send}>Send</button>${extra}</form>${outside}`;
const cases = [];
function add(name, html, files, expected, baseline = false) {
  cases.push({ name, html, expected, js: baseline ? buildAttachmentBaselineJs(files) : buildAttachmentVerifyJs(files) });
}
const exact = { identityConfirmed: true, present: true, noObservedPending: true, uploadCompletion: "unknown" };
const rejected = { identityConfirmed: false, present: false };
add("empty-baseline", page("", { send: "disabled" }), [], { identityConfirmed: true, present: false, rootCount: 0, noObservedPending: true }, true);
add("one-png", page(image("red.png")), ["red.png"], { ...exact, rootCount: 1, surfaceCount: 3 });
add("one-jpg", page(image("green.jpg")), ["green.jpg"], { ...exact, rootCount: 1 });
add("two-distinct-images", page(image("red.png") + image("green.jpg")), ["green.jpg", "red.png"], { ...exact, rootCount: 2, surfaceCount: 6 });
add("mixed-txt-png", page(documentTile("notes.txt") + image("red.png")), ["notes.txt", "red.png"], { ...exact, rootCount: 2, surfaceCount: 6 });
add("docx-ready-thumbnail", page(documentTile("control.docx", { state: "ready" })), ["control.docx"], { ...exact, thumbnailNotReady: false, rootCount: 1 });
add("document-transparent-overlay", page(documentTile("notes.txt")), ["notes.txt"], exact);
add("wrong-name", page(image("other.png")), ["red.png"], rejected);
add("renamed-not-guessed", page(image("red(1).png")), ["red.png"], rejected);
add("wrong-image-alt", page(image("red.png", { alt: "other.png" })), ["red.png"], rejected);
add("wrong-document-text", page(documentTile("notes.txt", { text: "other.txt" })), ["notes.txt"], rejected);
add("wrong-kind", page(documentTile("red.png")), ["red.png"], rejected);
add("wrong-remove-control", page(image("red.png", { remove: "移除“other.png”" })), ["red.png"], rejected);
add("extra-preview", page(image("red.png") + image("other.png")), ["red.png"], rejected);
add("duplicate-preview", page(image("red.png") + image("red.png")), ["red.png"], rejected);
add("duplicate-request", page(image("red.png")), ["a/red.png", "b/red.png"], rejected);
add("case-collision-request", page(image("red.png") + image("RED.png")), ["red.png", "RED.png"], rejected);
add("hidden-preview", page(image("red.png", { attributes: 'style="display:none"' })), ["red.png"], rejected);
add("hidden-extra", page(image("red.png") + image("other.png", { attributes: 'style="visibility:hidden"' })), ["red.png"], rejected);
add("nested-labelled-surface", page(image("red.png", { tail: '<span class="composer-attachment-surface" aria-label="other.png"></span>' })), ["red.png"], rejected);
add("unknown-extra-surface", page(image("red.png") + '<div class="composer-attachment-surface"></div>'), ["red.png"], rejected);
add("old-preview-baseline", page(image("red.png")), [], rejected, true);
add("prefix-baseline", page(documentTile("notes.txt")), ["notes.txt"], { identityConfirmed: true, present: false, noObservedPending: true }, true);
add("prefix-replaced", page(documentTile("other.txt")), ["notes.txt"], rejected, true);
add("full-set-missing-first-group", page(image("red.png")), ["notes.txt", "red.png"], rejected);
add("outside-composer-ignored", page(image("red.png"), { outside: image("history.png") }), ["red.png"], exact);
add("ambiguous-editor", page(image("red.png"), { outside: `<form>${editor}</form>` }), ["red.png"], rejected);
add("disabled-send", page(image("red.png"), { send: "disabled" }), ["red.png"], { identityConfirmed: true, present: false, sendReady: false, uploadCompletion: "unknown" });
add("aria-disabled-send", page(image("red.png"), { send: 'aria-disabled="true"' }), ["red.png"], { identityConfirmed: true, present: false, sendReady: false });
add("progressbar", page(image("red.png"), { extra: '<span role="progressbar"></span>' }), ["red.png"], { identityConfirmed: true, present: false, noObservedPending: false, uploadCompletion: "pending" });
add("busy-form", page(image("red.png"), { formAttributes: 'aria-busy="true"' }), ["red.png"], { identityConfirmed: true, present: false, noObservedPending: false, uploadCompletion: "pending" });
add("native-progress-before-preview", page("", { extra: "<progress></progress>" }), [], { identityConfirmed: true, present: false, noObservedPending: false, uploadCompletion: "pending" }, true);
add("thumbnail-loading-is-not-upload-receipt", page(documentTile("control.docx", { state: "loading" })), ["control.docx"], { identityConfirmed: true, present: false, thumbnailNotReady: true, uploadCompletion: "unknown" });

const payload = JSON.stringify(cases).replaceAll("<", "\\u003c");
writeFileSync(output, `<!doctype html><html lang="en"><meta charset="utf-8"><title>WFA offline D3 fixture</title>
<style>
.list { display:flex; gap:8px; } .tile { position:relative; display:inline-block; width:122px; height:122px; background:#ddd; }
.holder,.ring,.overlay { position:absolute; inset:0; display:block; } .overlay { opacity:0; }
.holder img { width:100%; height:100%; object-fit:contain; } .remove { position:absolute; top:0; right:0; width:16px; height:16px; opacity:0; }
.editor { min-height:24px; border:1px solid; } .truncate { position:absolute; bottom:0; background:white; }
</style><div id="fixture"></div><pre id="result">RUNNING</pre>
<script>
const cases = ${payload};
const fixture = document.getElementById('fixture');
const out = document.getElementById('result');
(async () => {
  const results = [];
  for (const c of cases) {
    fixture.innerHTML = c.html;
    await Promise.all([...fixture.querySelectorAll('img')].map(img => img.decode()));
    const result = (0,eval)(c.js);
    const mismatches = Object.entries(c.expected).filter(([key,value]) => result[key] !== value)
      .map(([key,value]) => ({key, expected:value, actual:result[key]}));
    results.push({name:c.name, pass:mismatches.length===0, mismatches, result});
  }
  fixture.innerHTML = cases.find(c => c.name === 'docx-ready-thumbnail').html;
  await Promise.all([...fixture.querySelectorAll('img')].map(img => img.decode()));
  const census = ${buildAttachmentPreviewCensusJs()};
  const censusPass = census.readOnly && census.identity.attachments.length === 1 && census.identity.attachments[0].label === 'control.docx' &&
    census.identity.attachments[0].thumbnailStates.some(x => x.state === 'ready') && !('recentUserTurns' in census);
  results.push({name:'census-real-document-metadata', pass:Boolean(censusPass), result:census});
  fixture.replaceChildren();
  const failed = results.filter(x => !x.pass).length;
  out.textContent = JSON.stringify({total:results.length, passed:results.length-failed, failed, results},null,2);
  document.title = failed ? 'FAIL' : 'PASS';
})().catch(error => {out.textContent=JSON.stringify({error:String(error),failed:1});document.title='FAIL';});
</script></html>`, "utf8");
console.log(`Offline fixture written: ${output}`);
