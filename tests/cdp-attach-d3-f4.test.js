import test from "node:test";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import * as claudeAdapter from "../src/browser/adapters/claude.js";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import {
  attachFiles,
  buildChatgptPhotoMenuProbeJs,
  confirmAttachmentsPostSubmit,
  verifyAttachments,
} from "../src/browser/driver.js";
import {
  buildDownloadRecord,
  downloadFromProvider,
  enableDownloadBehavior,
  verifyDownloadedFile,
  waitForDownloadedFile,
} from "../src/browser/downloads.js";
import { recordTurn, readTurn } from "../src/broker/turn-store.js";
import { runCdpTurn } from "../src/engines/cdp-engine.js";
import { WfaError } from "../src/errors.js";

// ---------------------------------------------------------------------------
// Fake-DOM harness: the adapter builders return JS strings evaluated in the
// page. Executing them here against a minimal document stub proves the
// generated code itself is correct (the old Gemini verify JS threw
// `ReferenceError: sendReady is not defined` on every evaluation, which no
// mock-CDP test could see because mocks bypass the real JS).
// ---------------------------------------------------------------------------

function makeElement({ text = "", ariaLabel = null, title = null, download = null, disabled = false, hidden = false } = {}) {
  const el = {
    innerText: text,
    textContent: text,
    disabled,
    clicked: false,
    getAttribute: (name) => {
      if (name === "aria-label") return ariaLabel;
      if (name === "title") return title;
      if (name === "download") return download;
      return null;
    },
    getBoundingClientRect: () => (hidden ? { width: 0, height: 0 } : { width: 12, height: 12 }),
    querySelectorAll: () => [],
    click() { el.clicked = true; },
  };
  return el;
}

function makeVerifyDocument({ chips = [], sendButtons = [], inputFiles = [] } = {}) {
  return {
    querySelectorAll: (selector) => {
      if (selector.includes("attachment-preview") || selector.includes("file-chip")
        || selector.includes("gem-attachment-chip") || selector.includes("composer-attachment")) {
        return chips;
      }
      if (selector.includes("Send message") || selector.includes("send-button") || selector.includes("submit")) {
        return sendButtons;
      }
      return [];
    },
    querySelector: (selector) => {
      if (selector.includes("file")) return { files: inputFiles.map((name) => ({ name })) };
      return null;
    },
  };
}

function makePostSubmitDocument({ userTurns = [] } = {}) {
  return {
    querySelectorAll: (selector) => {
      if (selector === "user-query") return userTurns;
      if (String(selector).includes('data-message-author-role="user"')
        || String(selector).includes("user-message")) return userTurns;
      return [];
    },
    querySelector: () => null,
  };
}

function makeDownloadDocument(controls = []) {
  return {
    querySelectorAll: (selector) => (/download/i.test(selector) ? controls : []),
    querySelector: () => null,
  };
}

function runPageJs(js, documentStub) {
  return new Function("document", `"use strict"; return (${js});`)(documentStub);
}

async function withTempDir(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-d3f4-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// D3 — attachment upload verified by filename
// ---------------------------------------------------------------------------

test("D3 gemini verify JS: chip with the uploaded filename -> present, matched by name", () => {
  const js = geminiAdapter.buildAttachmentVerifyJs(["/tmp/bundle.zip"]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeElement({ text: "bundle.zip" })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, true);
  assert.deepEqual(res.matched, [true]);
  assert.equal(res.chipCount, 1);
  assert.equal(res.sendReady, true);
});

test("D3 gemini verify JS: chip present but filename missing -> present false (the reported failure shape)", () => {
  const js = geminiAdapter.buildAttachmentVerifyJs(["/tmp/bundle.zip"]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeElement({ text: "other.zip" })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, false);
  assert.deepEqual(res.matched, [false]);
  assert.equal(res.chipCount, 1);
});

test("D3 gemini verify JS: multi-file upload requires every filename", () => {
  const js = geminiAdapter.buildAttachmentVerifyJs(["/tmp/a.zip", "/tmp/b.zip"]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeElement({ text: "a.zip" })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, false);
  assert.deepEqual(res.matched, [true, false]);
});

test("D3 gemini verify JS: no chip, disabled send, or empty chip text -> present false", () => {
  const js = geminiAdapter.buildAttachmentVerifyJs(["/tmp/bundle.zip"]);
  assert.equal(runPageJs(js, makeVerifyDocument({ chips: [], sendButtons: [makeElement()] })).present, false);
  assert.equal(runPageJs(js, makeVerifyDocument({
    chips: [makeElement({ text: "bundle.zip" })],
    sendButtons: [makeElement({ disabled: true })],
  })).present, false);
  assert.equal(runPageJs(js, makeVerifyDocument({
    chips: [makeElement({ text: "" })],
    sendButtons: [makeElement()],
  })).present, false);
});

test("D3 gemini verify JS: filename carried only in aria-label still matches", () => {
  const js = geminiAdapter.buildAttachmentVerifyJs(["/tmp/bundle.zip"]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeElement({ text: "", ariaLabel: "bundle.zip" })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, true);
  assert.deepEqual(res.matched, [true]);
});

// D3 r7 (2026-11-26, live REPORT-c7ec2e6f.md): the real Gemini chip text
// for d3-attachment.txt is "TXT\nd3-attachment TXTd3-attachment close
// d3-attachment" — the filename WITHOUT its extension, plus a TXT type
// badge. The old `text.includes(fullBasename)` matcher said matched=[false]
// for a chip that really held the file. The matcher now accepts stem +
// extension label in the same chip text.
test("D3 r7 gemini verify JS: live chip text (name without extension + TXT badge) -> present, matched", () => {
  const js = geminiAdapter.buildAttachmentVerifyJs(["/tmp/d3-attachment.txt"]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeElement({ text: "TXT\nd3-attachment TXTd3-attachment close d3-attachment" })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, true);
  assert.deepEqual(res.matched, [true]);
  assert.equal(res.chipCount, 1);
});

test("D3 r7 gemini verify JS: same stem but a different extension label -> no match (stem alone is not enough)", () => {
  const js = geminiAdapter.buildAttachmentVerifyJs(["/tmp/d3-attachment.txt"]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeElement({ text: "MD\nd3-attachment close d3-attachment" })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, false);
  assert.deepEqual(res.matched, [false]);
});

test("D3 r7 gemini verify JS: chip carrying the full basename still matches", () => {
  const js = geminiAdapter.buildAttachmentVerifyJs(["/tmp/d3-attachment.txt"]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeElement({ text: "d3-attachment.txt" })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, true);
  assert.deepEqual(res.matched, [true]);
});

test("D3 r7 gemini verify JS: extensionless filename matches by name", () => {
  const js = geminiAdapter.buildAttachmentVerifyJs(["/tmp/LICENSE"]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeElement({ text: "LICENSE" })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, true);
  assert.deepEqual(res.matched, [true]);
});

test("D3 r3 Gemini DOCX chip: unique stem-only visible chip matches when the UI omits its extension", () => {
  const js = geminiAdapter.buildAttachmentVerifyJs(["/tmp/d3-sample.docx"]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeElement({ text: "d3-sample\nd3-sample (1) close d3-sample" })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, true);
  assert.deepEqual(res.matched, [true]);
});

test("D3 r3 Gemini stem-only chip remains ambiguous for same-stem multi-extension files", () => {
  const js = geminiAdapter.buildAttachmentVerifyJs(["/tmp/d3-sample.docx", "/tmp/d3-sample.pdf"]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeElement({ text: "d3-sample\nd3-sample (1) close d3-sample" })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, false);
  assert.deepEqual(res.matched, [false, false]);
});

test("D3 r3 Gemini stem-only chip considers files in other input groups too", () => {
  const js = geminiAdapter.buildAttachmentVerifyJs(
    ["/tmp/d3-sample.docx"],
    ["/tmp/d3-sample.docx", "/tmp/d3-sample.png"],
  );
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeElement({ text: "d3-sample d3-sample (1) close" })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, false);
  assert.deepEqual(res.matched, [false]);
});

test("D3 r3 Gemini stem-only chip rejects a conflicting visible file-type badge", () => {
  const js = geminiAdapter.buildAttachmentVerifyJs(["/tmp/d3-sample.docx"]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeElement({ text: "PDF\nd3-sample close d3-sample" })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, false);
  assert.deepEqual(res.matched, [false]);
});

test("D3 r7 gemini post-submit verify JS: user turn renders the name without its extension -> matched", () => {
  const js = geminiAdapter.buildAttachmentPostSubmitVerifyJs(["/tmp/d3-attachment.txt"]);
  const res = runPageJs(js, makePostSubmitDocument({
    userTurns: [makeElement({ text: "read the attached file\nTXT\nd3-attachment close d3-attachment" })],
  }));
  assert.deepEqual(res.matched, [true]);
  assert.equal(res.userTurns, 1);
});

test("D3 r7 gemini post-submit verify JS: user turn with a different file -> not matched", () => {
  const js = geminiAdapter.buildAttachmentPostSubmitVerifyJs(["/tmp/d3-attachment.txt"]);
  const res = runPageJs(js, makePostSubmitDocument({
    userTurns: [makeElement({ text: "read the attached file\nTXT\nother-file close other-file" })],
  }));
  assert.deepEqual(res.matched, [false]);
});

// D3 R13 item 3 (2026-11-27, live REPORT-98994776.md §3 R2): Gemini
// middle-truncates a long filename in the chip — d3-attachment-chat-r2.txt
// renders as "TXT\nd3-attachm...nt-chat-r2", so neither the full basename
// nor the stem+extension-label path matches and the upload fails closed on
// a file that really uploaded. The matcher now also accepts a "prefix...
// suffix" token whose two halves both anchor to the stem's head and tail,
// with the extension label still required in the same chip text.
test("D3 r13 gemini verify JS: live long-filename chip text (middle ellipsis) -> present, matched", () => {
  const js = geminiAdapter.buildAttachmentVerifyJs(["/tmp/d3-attachment-chat-r2.txt"]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeElement({ text: "TXT\nd3-attachm...nt-chat-r2" })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, true);
  assert.deepEqual(res.matched, [true]);
  assert.equal(res.chipCount, 1);
});

test("D3 r13 gemini verify JS: same stem, different extension label, truncated -> no match", () => {
  const js = geminiAdapter.buildAttachmentVerifyJs(["/tmp/d3-attachment-chat-r2.txt"]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeElement({ text: "MD\nd3-attachm...nt-chat-r2" })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, false);
  assert.deepEqual(res.matched, [false]);
});

test("D3 r13 gemini verify JS: truncated chip with the right prefix but a different suffix -> no match", () => {
  const js = geminiAdapter.buildAttachmentVerifyJs(["/tmp/d3-attachment-chat-r2.txt"]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeElement({ text: "TXT\nd3-attachm...nt-chat-r9" })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, false);
  assert.deepEqual(res.matched, [false]);
});

test("D3 r13 gemini verify JS: truncated token with anchors too short to trust -> no match", () => {
  const js = geminiAdapter.buildAttachmentVerifyJs(["/tmp/d3-attachment-chat-r2.txt"]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeElement({ text: "TXT\nd3...r2" })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, false);
  assert.deepEqual(res.matched, [false]);
});

test("D3 r13 gemini verify JS: short filename keeps its existing behavior (live R3 chip text)", () => {
  const js = geminiAdapter.buildAttachmentVerifyJs(["/tmp/ok.txt"]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeElement({ text: "TXT ok" })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, true);
  assert.deepEqual(res.matched, [true]);
});

test("D3 r13 gemini verify JS: truncated token still carrying its extension -> matched", () => {
  const js = geminiAdapter.buildAttachmentVerifyJs(["/tmp/d3-attachment-chat-r2.txt"]);
  const res = runPageJs(js, makeVerifyDocument({
    chips: [makeElement({ text: "TXT\nd3-attachm...nt-chat-r2.txt" })],
    sendButtons: [makeElement()],
  }));
  assert.equal(res.present, true);
  assert.deepEqual(res.matched, [true]);
});

test("D3 r13 gemini post-submit verify JS: user turn renders the truncated name -> matched", () => {
  const js = geminiAdapter.buildAttachmentPostSubmitVerifyJs(["/tmp/d3-attachment-chat-r2.txt"]);
  const res = runPageJs(js, makePostSubmitDocument({
    userTurns: [makeElement({ text: "read the attached file\nTXT\nd3-attachm...nt-chat-r2" })],
  }));
  assert.deepEqual(res.matched, [true]);
  assert.equal(res.userTurns, 1);
});

test("D3 gemini attachmentChipSelector no longer matches the attach button", () => {
  assert.ok(!geminiAdapter.attachmentChipSelector.includes('[data-testid*="attachment"]'),
    "the [data-testid*=attachment] arm could match the attach button itself");
  assert.ok(geminiAdapter.attachmentChipSelector.includes("attachment-preview"));
});

test("D3 gemini buildUploadJs no longer carries the stray sendReady block", () => {
  assert.ok(!geminiAdapter.buildUploadJs().includes("sendReady"));
});

test("D3 ChatGPT census and verifier are read-only and generated scripts parse", () => {
  const census = chatgptAdapter.buildAttachmentPreviewCensusJs();
  const verify = chatgptAdapter.buildAttachmentVerifyJs(["/tmp/bundle.zip"]);
  for (const js of [census, verify, chatgptAdapter.buildAttachmentBaselineJs()]) {
    assert.doesNotThrow(() => new Function("document", "window", `return (${js});`));
    assert.match(js, /composer-attachment-surface/);
    assert.match(js, /data-attachment-thumbnail-state/);
    assert.match(js, /aria-busy/);
    assert.doesNotMatch(js, /group\/user-message|\.click\s*\(|dispatchEvent|setFileInputFiles|Page\.navigate|Target\.activateTarget|\bfetch\s*\(/);
  }
  assert.match(census, /legacyAttachmentContainerCount/);
  assert.match(census, /readOnly: true/);
  assert.match(verify, /identityConfirmed/);
  assert.match(verify, /uploadCompletion/);
});

test("D3 driver.attachFiles (gemini): chip with the wrong filename fails closed with ATTACH_UPLOAD_FAILED", async () => {
  const testFile = path.resolve("package.json");
  let fakeNow = 1000;
  const mockCdp = {
    send: async (method, params = {}) => {
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 42 };
      if (method === "Runtime.evaluate") {
        const expression = String(params?.expression || "");
        if (expression.includes("chipCount")) {
          return { result: { value: {
            present: false, matched: [false], sendReady: true, chipCount: 1,
            chipTexts: ["other.zip"], inputFiles: [],
          } } };
        }
        if (expression.includes("Upload & tools")) return { result: { value: { success: true } } };
        return { result: { value: {} } };
      }
      return {};
    },
  };
  await assert.rejects(
    () => attachFiles(mockCdp, "sess-d3", geminiAdapter, [testFile], {
      sleep: async () => { fakeNow += 200; },
      now: () => fakeNow,
      attachmentVerifyTimeoutMs: 1000,
    }),
    (err) => err?.code === "ATTACH_UPLOAD_FAILED" && /chip not visible/i.test(err.message),
  );
});

test("D3 driver.attachFiles (gemini): chip with the right filename succeeds", async () => {
  const testFile = path.resolve("package.json");
  const mockCdp = {
    send: async (method, params = {}) => {
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 42 };
      if (method === "Runtime.evaluate") {
        const expression = String(params?.expression || "");
        if (expression.includes("chipCount")) {
          return { result: { value: {
            present: true, matched: [true], sendReady: true, chipCount: 1,
            chipTexts: ["package.json"], inputFiles: [],
          } } };
        }
        if (expression.includes("Upload & tools")) return { result: { value: { success: true } } };
        return { result: { value: {} } };
      }
      return {};
    },
  };
  const res = await attachFiles(mockCdp, "sess-d3-ok", geminiAdapter, [testFile], {
    sleep: async () => {},
    now: () => 0,
  });
  assert.deepEqual(res.attached, [testFile]);
});

// D3 r3 (2026-11-26): the live failure `chipCount=1, inputFiles=[]` could
// not be located because the thrown message dropped matched / chipTexts /
// sendReady, and the setter's own outcome was never read back — the verify
// loop reads input.files up to 7 s after the setter, by which time React
// may already have consumed and cleared it. The failure message now carries
// the full diag plus the immediate post-setter read-back; the read-back is
// diagnostic only and must never change the pass/fail decision.
test("D3 driver.attachFiles (gemini): failure message carries the full diag incl. setter read-back (reported shape)", async () => {
  const testFile = path.resolve("package.json");
  let fakeNow = 1000;
  const mockCdp = {
    send: async (method, params = {}) => {
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 42 };
      if (method === "Runtime.evaluate") {
        const expression = String(params?.expression || "");
        // Order matters: the verify JS also mentions input.files.
        if (expression.includes("chipCount")) {
          return { result: { value: {
            present: false, matched: [false], sendReady: true, chipCount: 1,
            chipTexts: [""], inputFiles: [],
          } } };
        }
        if (expression.includes("Upload & tools")) return { result: { value: { success: true } } };
        if (expression.includes("input.files")) {
          return { result: { value: ["package.json"] } };
        }
        return { result: { value: {} } };
      }
      return {};
    },
  };
  await assert.rejects(
    () => attachFiles(mockCdp, "sess-d3-diag", geminiAdapter, [testFile], {
      sleep: async () => { fakeNow += 200; },
      now: () => fakeNow,
      attachmentVerifyTimeoutMs: 1000,
    }),
    (err) => {
      assert.equal(err?.code, "ATTACH_UPLOAD_FAILED");
      assert.match(err.message, /chip not visible/i);
      // The reported live shape, now self-diagnosing: setter landed
      // (setterInputFiles has the name) but the one matched chip carries
      // no filename text — an empty shell / wrapper, not a real chip.
      assert.match(err.message, /"chipCount":1/);
      assert.match(err.message, /"matched":\[false\]/);
      assert.match(err.message, /"chipTexts":\[""\]/);
      assert.match(err.message, /"sendReady":true/);
      assert.match(err.message, /"setterInputFiles":\["package\.json"\]/);
      return true;
    },
  );
});

test("D3 driver.attachFiles: empty setter read-back does not fail an upload whose chip verifies (diagnostic only)", async () => {
  const testFile = path.resolve("package.json");
  const mockCdp = {
    send: async (method, params = {}) => {
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 42 };
      if (method === "Runtime.evaluate") {
        const expression = String(params?.expression || "");
        if (expression.includes("chipCount")) {
          return { result: { value: {
            present: true, matched: [true], sendReady: true, chipCount: 1,
            chipTexts: ["package.json"], inputFiles: [],
          } } };
        }
        if (expression.includes("Upload & tools")) return { result: { value: { success: true } } };
        if (expression.includes("input.files")) return { result: { value: [] } };
        return { result: { value: {} } };
      }
      return {};
    },
  };
  const res = await attachFiles(mockCdp, "sess-d3-readback-empty", geminiAdapter, [testFile], {
    sleep: async () => {},
    now: () => 0,
  });
  assert.deepEqual(res.attached, [testFile]);
});

// D3 r7 (2026-11-26, live REPORT-c7ec2e6f.md): the live failure carried
// setterInputFiles=null, which the old diagnostics could not explain —
// null conflated "the input is gone from the DOM" with "the evaluate
// itself failed". The failure message now also carries setterInputFound:
// true = read back an array (input present, files may be empty),
// false = the evaluate ran but the input was already gone (React consumed
// the file and unmounted the transient input), null = the read-back itself
// failed and is unreliable. The read-back stays diagnostic-only.
function makeReadbackMock({ readbackResult, readbackThrows = false }) {
  const testFile = path.resolve("package.json");
  let fakeNow = 1000;
  const mockCdp = {
    send: async (method, params = {}) => {
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 42 };
      if (method === "Runtime.evaluate") {
        const expression = String(params?.expression || "");
        if (expression.includes("chipCount")) {
          return { result: { value: {
            present: false, matched: [false], sendReady: true, chipCount: 1,
            chipTexts: ["TXT\nd3-attachment TXTd3-attachment close d3-attachment"], inputFiles: [],
          } } };
        }
        if (expression.includes("Upload & tools")) return { result: { value: { success: true } } };
        if (expression.includes("input.files")) {
          if (readbackThrows) throw new Error("evaluate exploded");
          return { result: readbackResult };
        }
        return { result: { value: {} } };
      }
      return {};
    },
  };
  return {
    testFile,
    run: () => attachFiles(mockCdp, "sess-d3-readback-r7", geminiAdapter, [testFile], {
      sleep: async () => { fakeNow += 200; },
      now: () => fakeNow,
      attachmentVerifyTimeoutMs: 1000,
    }),
  };
}

test("D3 r7 driver.attachFiles: read-back null means the input is gone (setterInputFound false)", async () => {
  const { run } = makeReadbackMock({ readbackResult: { value: null } });
  await assert.rejects(
    () => run(),
    (err) => {
      assert.equal(err?.code, "ATTACH_UPLOAD_FAILED");
      assert.match(err.message, /"setterInputFiles":null/);
      assert.match(err.message, /"setterInputFound":false/);
      return true;
    },
  );
});

test("D3 r7 driver.attachFiles: read-back empty array means the input is present but empty (setterInputFound true)", async () => {
  const { run } = makeReadbackMock({ readbackResult: { value: [] } });
  await assert.rejects(
    () => run(),
    (err) => {
      assert.equal(err?.code, "ATTACH_UPLOAD_FAILED");
      assert.match(err.message, /"setterInputFiles":\[\]/);
      assert.match(err.message, /"setterInputFound":true/);
      return true;
    },
  );
});

test("D3 r7 driver.attachFiles: a failing read-back evaluate is reported as unreliable (setterInputFound null)", async () => {
  const { run } = makeReadbackMock({ readbackResult: { exceptionDetails: { text: "boom" } } });
  await assert.rejects(
    () => run(),
    (err) => {
      assert.equal(err?.code, "ATTACH_UPLOAD_FAILED");
      assert.match(err.message, /"setterInputFound":null/);
      return true;
    },
  );
  const { run: runThrow } = makeReadbackMock({ readbackResult: null, readbackThrows: true });
  await assert.rejects(
    () => runThrow(),
    (err) => {
      assert.equal(err?.code, "ATTACH_UPLOAD_FAILED");
      assert.match(err.message, /"setterInputFound":null/);
      return true;
    },
  );
});

// D3 r9 (2026-11-26, live REPORT-28118e56.md): the setter alone never
// tells the page about the upload — wfa dispatched no DOM event after
// DOM.setFileInputFiles, while a real file pick fires bubbling `input`
// then `change` on the input. The live signature matches a framework
// that never heard about the upload: chip renders and matches, button
// enabled, no processing indicator, yet trusted Enter and trusted mouse
// click are both silently ignored. attachFiles now dispatches that pair
// on every file input currently holding files, right after the setter
// read-back and before the verify poll. The dispatch is diagnostic-only
// (changeEventDispatched in the failure message) and must never change
// the pass/fail decision.
function makeDispatchMock({ dispatchResult, dispatchThrows = false, verifyPresent }) {
  const testFile = path.resolve("package.json");
  let fakeNow = 1000;
  const calls = [];
  const mockCdp = {
    send: async (method, params = {}) => {
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 42 };
      if (method === "DOM.setFileInputFiles") {
        calls.push({ kind: "setter" });
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expression = String(params?.expression || "");
        if (expression.includes("chipCount")) {
          calls.push({ kind: "verify" });
          return { result: { value: {
            present: verifyPresent, matched: [verifyPresent], sendReady: true, chipCount: 1,
            chipTexts: ["package.json"], inputFiles: [],
          } } };
        }
        if (expression.includes("Upload & tools")) return { result: { value: { success: true } } };
        if (expression.includes("dispatchEvent")) {
          calls.push({ kind: "dispatch", expression });
          if (dispatchThrows) throw new Error("evaluate exploded");
          return { result: { value: dispatchResult } };
        }
        if (expression.includes("input.files")) return { result: { value: [] } };
        return { result: { value: {} } };
      }
      return {};
    },
  };
  return {
    testFile,
    calls,
    run: () => attachFiles(mockCdp, "sess-d3-dispatch-r9", geminiAdapter, [testFile], {
      sleep: async () => { fakeNow += 200; },
      now: () => fakeNow,
      attachmentVerifyTimeoutMs: 1000,
    }),
  };
}

test("D3 r9 driver.attachFiles: dispatches input+change after the setter and before verify", async () => {
  const { testFile, calls, run } = makeDispatchMock({
    dispatchResult: { dispatched: 1, files: ["package.json"] },
    verifyPresent: true,
  });
  const res = await run();
  assert.deepEqual(res.attached, [testFile]);
  const kinds = calls.map((c) => c.kind);
  const setterIdx = kinds.indexOf("setter");
  const dispatchIdx = kinds.indexOf("dispatch");
  const verifyIdx = kinds.indexOf("verify");
  assert.ok(setterIdx >= 0 && dispatchIdx > setterIdx, "dispatch runs after the setter");
  assert.ok(verifyIdx > dispatchIdx, "dispatch runs before the verify poll");
  const dispatchExpr = calls[dispatchIdx].expression;
  assert.match(dispatchExpr, /dispatchEvent\(new Event\("input"/);
  assert.match(dispatchExpr, /dispatchEvent\(new Event\("change"/);
});

test("D3 r9 driver.attachFiles: dispatch finds no file-holding input -> failure message carries changeEventDispatched false", async () => {
  const { run } = makeDispatchMock({
    dispatchResult: { dispatched: 0, files: [] },
    verifyPresent: false,
  });
  await assert.rejects(
    () => run(),
    (err) => {
      assert.equal(err?.code, "ATTACH_UPLOAD_FAILED");
      assert.match(err.message, /"changeEventDispatched":false/);
      return true;
    },
  );
});

test("D3 r9 driver.attachFiles: a throwing dispatch evaluate never masks the verify outcome", async () => {
  const ok = makeDispatchMock({ dispatchResult: null, dispatchThrows: true, verifyPresent: true });
  const res = await ok.run();
  assert.deepEqual(res.attached, [ok.testFile]);
  const bad = makeDispatchMock({ dispatchResult: null, dispatchThrows: true, verifyPresent: false });
  await assert.rejects(
    () => bad.run(),
    (err) => {
      assert.equal(err?.code, "ATTACH_UPLOAD_FAILED");
      assert.match(err.message, /"changeEventDispatched":null/);
      return true;
    },
  );
});

test("D3 driver.attachFiles: a failing setter read-back never masks the verify outcome", async () => {
  const testFile = path.resolve("package.json");
  const mockCdp = {
    send: async (method, params = {}) => {
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 42 };
      if (method === "Runtime.evaluate") {
        const expression = String(params?.expression || "");
        if (expression.includes("chipCount")) {
          return { result: { value: {
            present: true, matched: [true], sendReady: true, chipCount: 1,
            chipTexts: ["package.json"], inputFiles: [],
          } } };
        }
        if (expression.includes("Upload & tools")) return { result: { value: { success: true } } };
        if (expression.includes("input.files")) throw new Error("evaluate exploded");
        return { result: { value: {} } };
      }
      return {};
    },
  };
  const res = await attachFiles(mockCdp, "sess-d3-readback-throws", geminiAdapter, [testFile], {
    sleep: async () => {},
    now: () => 0,
  });
  assert.deepEqual(res.attached, [testFile]);
});

test("D3 engine: failed attachment verification returns failed and never submits the prompt", async () => {
  await withTempDir(async (home) => {
    const counters = {};
    const cdp = {
      send: async (method) => {
        if (method === "Runtime.evaluate") return { result: { value: "" } };
        return {};
      },
      close() {},
    };
    const deps = {
      enforceCooldown: async () => {},
      skipTurnLock: true,
      withSendSlot: async (_provider, submit) => submit(),
      pace: async () => 0,
      recoverBrowser: async () => ({ action: "ADOPT", chrome: { pid: 1234, port: 9222 } }),
      connectCdp: async () => cdp,
      driver: {
        openTab: async () => ({ targetId: "target-1", sessionId: "session-1" }),
        waitForEditor: async () => true,
        readTurnState: async () => ({
          userTurns: 0, answerTurns: 0, answerText: "", stopVisible: false,
          editorEmpty: true, loggedOut: false, pageError: null,
        }),
        attachFiles: async () => {
          throw new WfaError("ATTACH_UPLOAD_FAILED", "Attachment chip not visible within 7000ms");
        },
        typePrompt: async () => {
          counters.typed = (counters.typed || 0) + 1;
          return { typedChars: 1, replacedChars: 0 };
        },
        submitTurn: async () => {
          counters.submitted = (counters.submitted || 0) + 1;
          return {};
        },
        waitForCompletion: async () => ({ status: "completed", reason: "completed", text: "answer", evidence: {} }),
      },
    };
    const result = await runCdpTurn({
      provider: "chatgpt",
      prompt: "The repository is in the attachment. Read it.",
      home,
      files: [path.resolve("package.json")],
      deps,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "ATTACH_UPLOAD_FAILED");
    assert.equal(result.text, "");
    assert.equal(counters.typed ?? 0, 0);
    assert.equal(counters.submitted ?? 0, 0);
  });
});

// ---------------------------------------------------------------------------
// F4 — download attachments produced by providers
// ---------------------------------------------------------------------------

test("F4 verifyDownloadedFile: matching size and hash returns the record; mismatches fail closed", async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, "report.zip");
    const content = Buffer.from("fake provider download", "utf8");
    await writeFile(filePath, content);
    const sha256 = createHash("sha256").update(content).digest("hex");

    const ok = await verifyDownloadedFile(filePath, { expectedSizeBytes: content.length, expectedSha256: sha256 });
    assert.equal(ok.fileName, "report.zip");
    assert.equal(ok.sizeBytes, content.length);
    assert.equal(ok.sha256, sha256);

    await assert.rejects(
      () => verifyDownloadedFile(filePath, { expectedSha256: "0".repeat(64) }),
      (err) => err?.code === "DOWNLOAD_VERIFY_FAILED" && /hash mismatch/i.test(err.message),
    );
    await assert.rejects(
      () => verifyDownloadedFile(filePath, { expectedSizeBytes: content.length + 1 }),
      (err) => err?.code === "DOWNLOAD_VERIFY_FAILED" && /size mismatch/i.test(err.message),
    );
    await assert.rejects(
      () => verifyDownloadedFile(path.join(dir, "missing.zip")),
      (err) => err?.code === "DOWNLOAD_VERIFY_FAILED",
    );
  });
});

test("F4 waitForDownloadedFile: ignores .crdownload, returns the final file once its size is stable", async () => {
  let polls = 0;
  const fakeReaddir = async () => {
    polls += 1;
    if (polls <= 2) return ["report.zip.crdownload"];
    return ["report.zip"];
  };
  const fakeStat = async (filePath) => {
    if (String(filePath).endsWith(".crdownload")) return { isFile: () => true, size: 10, mtimeMs: 1 };
    return { isFile: () => true, size: 42, mtimeMs: 7 };
  };
  let fakeNow = 1000;
  const found = await waitForDownloadedFile("/tmp/dl", {
    before: new Map(),
    timeoutMs: 5000,
    pollIntervalMs: 250,
    sleep: async () => { fakeNow += 250; },
    now: () => fakeNow,
    readdir: fakeReaddir,
    stat: fakeStat,
  });
  assert.equal(found.fileName, "report.zip");
  assert.equal(found.sizeBytes, 42);
  assert.ok(polls >= 4, "final file must be observed stable across two polls");
});

test("F4 waitForDownloadedFile: pre-existing unchanged files are not treated as downloads; timeout is distinct", async () => {
  let fakeNow = 1000;
  await assert.rejects(
    () => waitForDownloadedFile("/tmp/dl", {
      before: new Map([["old.zip", { size: 9, mtimeMs: 3 }]]),
      timeoutMs: 500,
      pollIntervalMs: 250,
      sleep: async () => { fakeNow += 250; },
      now: () => fakeNow,
      readdir: async () => ["old.zip"],
      stat: async () => ({ isFile: () => true, size: 9, mtimeMs: 3 }),
    }),
    (err) => err?.code === "DOWNLOAD_TIMEOUT",
  );
});

test("F4 enableDownloadBehavior: Page.setDownloadBehavior first, Browser fallback when Page is gone", async () => {
  await withTempDir(async (dir) => {
    const downloadDir = path.join(dir, "dl");
    const calls = [];
    const mockCdp = {
      send: async (method, params = {}) => {
        calls.push({ method, params });
        return {};
      },
    };
    const res = await enableDownloadBehavior(mockCdp, "sess-1", downloadDir);
    assert.equal(res.method, "Page.setDownloadBehavior");
    assert.equal(res.downloadPath, downloadDir);
    assert.deepEqual(calls[0].params, { behavior: "allow", downloadPath: downloadDir });

    const fallbackCalls = [];
    const failingCdp = {
      send: async (method, params = {}) => {
        fallbackCalls.push({ method, params });
        if (method === "Page.setDownloadBehavior") throw new Error("Page.setDownloadBehavior wasn't found");
        return {};
      },
    };
    const res2 = await enableDownloadBehavior(failingCdp, "sess-1", downloadDir);
    assert.equal(res2.method, "Browser.setDownloadBehavior");
    assert.equal(fallbackCalls[1].method, "Browser.setDownloadBehavior");

    const deadCdp = { send: async () => { throw new Error("nope"); } };
    await assert.rejects(
      () => enableDownloadBehavior(deadCdp, "sess-1", downloadDir),
      (err) => err?.code === "DOWNLOAD_CAPTURE_FAILED",
    );
  });
});

test("F4 downloadFromProvider: click + capture + verify returns a turn-record download entry", async () => {
  await withTempDir(async (dir) => {
    const downloadDir = path.join(dir, "dl");
    const content = Buffer.from("provider attachment bytes", "utf8");
    const sha256 = createHash("sha256").update(content).digest("hex");
    const methods = [];
    let sleeps = 0;
    const mockCdp = {
      send: async (method, params = {}) => {
        methods.push(method);
        if (method === "Page.setDownloadBehavior") return {};
        if (method === "Runtime.evaluate") {
          return { result: { value: { clicked: true, matchedCount: 1, fileName: "report.zip" } } };
        }
        return {};
      },
    };
    const record = await downloadFromProvider(mockCdp, "sess-1", geminiAdapter, {
      downloadDir,
      fileName: "report.zip",
      timeoutMs: 5000,
      pollIntervalMs: 50,
      expectedSha256: sha256,
      sleep: async () => {
        sleeps += 1;
        if (sleeps === 1) await writeFile(path.join(downloadDir, "report.zip"), content);
      },
    });
    assert.equal(record.fileName, "report.zip");
    assert.equal(record.sizeBytes, content.length);
    assert.equal(record.sha256, sha256);
    assert.equal(record.provider, "gemini");
    assert.equal(typeof record.downloadedAt, "string");
    assert.ok(methods.includes("Page.setDownloadBehavior"));
    assert.ok(methods.includes("Runtime.evaluate"));
  });
});

test("F4 downloadFromProvider: no download control clicked -> DOWNLOAD_CONTROL_NOT_FOUND, nothing captured", async () => {
  await withTempDir(async (dir) => {
    const downloadDir = path.join(dir, "dl");
    const mockCdp = {
      send: async (method) => {
        if (method === "Page.setDownloadBehavior") return {};
        if (method === "Runtime.evaluate") {
          return { result: { value: { clicked: false, reason: "download_control_not_found", matchedCount: 0 } } };
        }
        return {};
      },
    };
    await assert.rejects(
      () => downloadFromProvider(mockCdp, "sess-1", chatgptAdapter, {
        downloadDir, fileName: "report.zip", timeoutMs: 500,
      }),
      (err) => err?.code === "DOWNLOAD_CONTROL_NOT_FOUND",
    );
  });
});

test("F4 downloadFromProvider: adapter without a download hook -> DOWNLOAD_NOT_SUPPORTED", async () => {
  await withTempDir(async (dir) => {
    const mockCdp = { send: async () => ({}) };
    await assert.rejects(
      () => downloadFromProvider(mockCdp, "sess-1", { id: "claude" }, {
        downloadDir: path.join(dir, "dl"),
      }),
      (err) => err?.code === "DOWNLOAD_NOT_SUPPORTED",
    );
  });
});

test("F4 downloadFromProvider: captured file failing hash verification yields no record", async () => {
  await withTempDir(async (dir) => {
    const downloadDir = path.join(dir, "dl");
    const content = Buffer.from("tampered bytes", "utf8");
    let sleeps = 0;
    const mockCdp = {
      send: async (method) => {
        if (method === "Page.setDownloadBehavior") return {};
        if (method === "Runtime.evaluate") return { result: { value: { clicked: true, matchedCount: 1 } } };
        return {};
      },
    };
    await assert.rejects(
      () => downloadFromProvider(mockCdp, "sess-1", geminiAdapter, {
        downloadDir,
        fileName: "report.zip",
        timeoutMs: 5000,
        pollIntervalMs: 50,
        expectedSha256: "0".repeat(64),
        sleep: async () => {
          sleeps += 1;
          if (sleeps === 1) await writeFile(path.join(downloadDir, "report.zip"), content);
        },
      }),
      (err) => err?.code === "DOWNLOAD_VERIFY_FAILED",
    );
  });
});

test("F4 adapter download hook: named control is clicked, a non-matching control is not", () => {
  const target = makeElement({ text: "Download report.zip", ariaLabel: "Download report.zip" });
  const other = makeElement({ text: "Download other.zip", ariaLabel: "Download other.zip" });
  const hit = runPageJs(geminiAdapter.buildDownloadClickJs("report.zip"), makeDownloadDocument([other, target]));
  assert.equal(hit.clicked, true);
  assert.equal(target.clicked, true);
  assert.equal(other.clicked, false);

  const target2 = makeElement({ text: "Download report.zip", ariaLabel: "Download report.zip" });
  const other2 = makeElement({ text: "Download other.zip", ariaLabel: "Download other.zip" });
  const miss = runPageJs(chatgptAdapter.buildDownloadClickJs("report.zip"), makeDownloadDocument([other2]));
  assert.equal(miss.clicked, false);
  assert.equal(miss.reason, "download_control_not_found");
  assert.equal(other2.clicked, false);
  assert.equal(target2.clicked, false);

  const first = makeElement({ text: "Download something.zip", ariaLabel: "Download something.zip" });
  const unnamed = runPageJs(chatgptAdapter.buildDownloadClickJs(null), makeDownloadDocument([first]));
  assert.equal(unnamed.clicked, true);
  assert.equal(first.clicked, true);
});

test("F4 turn store already persists the downloads field when a record carries it", async () => {
  await withTempDir(async (home) => {
    const entry = buildDownloadRecord({
      fileName: "report.zip",
      path: "C:\\Users\\wang\\Downloads\\report.zip",
      sizeBytes: 1234,
      sha256: "a".repeat(64),
      provider: "gemini",
    });
    const saved = await recordTurn(home, {
      id: "turn-d3f4-1",
      provider: "chatgpt",
      state: "completed",
      downloads: [entry],
    });
    assert.deepEqual(saved.downloads, [entry]);
    const reloaded = await readTurn(home, "turn-d3f4-1");
    assert.deepEqual(reloaded.downloads, [entry]);
  });
});

// ---------------------------------------------------------------------------
// D3 follow-up (2026-11-26 branch acceptance): the chip verified by
// attachFiles is transient — Gemini dropped d3b-probe.zip between verify
// and submit, the prompt went out with no file, and the CLI then timed out
// silently after 150s. Fix: re-verify at submit time (fail closed, no
// submit) and confirm the filename in the conversation post-submit
// (explicit SUBMITTED_WITH_UNVERIFIED_ATTACHMENT, never a silent timeout).
// ---------------------------------------------------------------------------

test("D3 post-submit verify JS (gemini): filename in the newest user turn -> matched", () => {
  const js = geminiAdapter.buildAttachmentPostSubmitVerifyJs(["/tmp/d3b-probe.zip"]);
  const res = runPageJs(js, makePostSubmitDocument({
    userTurns: [makeElement({ text: "old turn" }), makeElement({ text: "Read d3b-probe.zip" })],
  }));
  assert.equal(res.userTurns, 2);
  assert.deepEqual(res.matched, [true]);
  assert.deepEqual(res.fileNames, ["d3b-probe.zip"]);
});

test("D3 r3 Gemini DOCX post-submit: unique stem-only user-turn attachment is confirmed", () => {
  const js = geminiAdapter.buildAttachmentPostSubmitVerifyJs(["/tmp/d3-sample.docx"]);
  const res = runPageJs(js, makePostSubmitDocument({
    userTurns: [makeElement({ text: "Review the attached file\nDOCX\nd3-sample d3-sample (1)" })],
  }));
  assert.deepEqual(res.matched, [true]);
  assert.equal(res.newTurns, 1);
});

// r41 behaviour change (same class as the r40 comment update in
// r40-attachment-confirm-poll.test.js): the confirm now scans ALL new turns
// (union), not just the latest — the r40 live shape (cards in turn 0,
// prompt-only in turn 1) must confirm. A filename present in any new turn
// matches, so this old latest-only expectation is now matched true.
test("D3 post-submit verify JS (gemini): newest user turn without the filename but an earlier new turn has it -> matched true (union, r41)", () => {
  const js = geminiAdapter.buildAttachmentPostSubmitVerifyJs(["/tmp/d3b-probe.zip"]);
  const res = runPageJs(js, makePostSubmitDocument({
    userTurns: [makeElement({ text: "Read d3b-probe.zip" }), makeElement({ text: "No attachment or zip file was provided" })],
  }));
  assert.equal(res.userTurns, 2);
  assert.deepEqual(res.matched, [true]);
  assert.equal(res.matchedTurnIndex, 0);
  assert.deepEqual(res.turnCardCounts, [0, 0]);
});

test("D3 post-submit verify JS (gemini): no user turn rendered yet -> matched false", () => {
  const js = geminiAdapter.buildAttachmentPostSubmitVerifyJs(["/tmp/d3b-probe.zip"]);
  const res = runPageJs(js, makePostSubmitDocument({ userTurns: [] }));
  assert.equal(res.userTurns, 0);
  assert.deepEqual(res.matched, [false]);
});

test("D3 post-submit verify JS (chatgpt): filename in the user article -> matched; wrong name -> false", () => {
  const js = chatgptAdapter.buildAttachmentPostSubmitVerifyJs(["/tmp/bundle.zip"]);
  const right = runPageJs(js, makePostSubmitDocument({
    userTurns: [makeElement({ text: "bundle.zip\nThe repository is in the attachment." })],
  }));
  assert.equal(right.userTurns, 1);
  assert.deepEqual(right.matched, [true]);
  const wrong = runPageJs(js, makePostSubmitDocument({
    userTurns: [makeElement({ text: "other.zip\nThe repository is in the attachment." })],
  }));
  assert.deepEqual(wrong.matched, [false]);
});

test("D3 post-submit verify JS (claude): filename in the user message -> matched", () => {
  const js = claudeAdapter.buildAttachmentPostSubmitVerifyJs(["/tmp/bundle.zip"]);
  const res = runPageJs(js, makePostSubmitDocument({
    userTurns: [makeElement({ text: "bundle.zip" })],
  }));
  assert.equal(res.userTurns, 1);
  assert.deepEqual(res.matched, [true]);
});

test("D3 driver.verifyAttachments: returns the adapter diag (present false keeps the caller in charge of failing closed)", async () => {
  let calls = 0;
  const mockCdp = {
    send: async (method, params = {}) => {
      if (method === "Runtime.evaluate" && String(params?.expression || "").includes("chipCount")) {
        calls += 1;
        return { result: { value: {
          present: false, matched: [false], sendReady: true, chipCount: 0,
          chipTexts: [], inputFiles: [],
        } } };
      }
      return {};
    },
  };
  let fakeNow = 1000;
  const diag = await verifyAttachments(mockCdp, "sess-d3", geminiAdapter, ["/tmp/bundle.zip"], {
    sleep: async () => { fakeNow += 200; },
    now: () => fakeNow,
    timeoutMs: 1000,
    intervalMs: 200,
  });
  assert.equal(diag.present, false);
  assert.deepEqual(diag.matched, [false]);
  assert.ok(calls >= 1);

  const okCdp = {
    send: async () => ({ result: { value: {
      present: true, matched: [true], sendReady: true, chipCount: 1,
      chipTexts: ["bundle.zip"], inputFiles: [],
    } } }),
  };
  const ok = await verifyAttachments(okCdp, "sess-d3", geminiAdapter, ["/tmp/bundle.zip"], {
    sleep: async () => {},
    now: () => 0,
  });
  assert.equal(ok.present, true);

  const noBuilder = await verifyAttachments(okCdp, "sess-d3", { id: "plain" }, ["/tmp/bundle.zip"], {
    sleep: async () => {},
    now: () => 0,
  });
  assert.equal(noBuilder, null);
});

test("D3 driver.confirmAttachmentsPostSubmit: new user turn with the filename confirms; an old turn alone does not", async () => {
  const scripted = (states) => {
    let calls = 0;
    return {
      send: async (method) => {
        if (method !== "Runtime.evaluate") return {};
        const state = states[Math.min(calls, states.length - 1)];
        calls += 1;
        return { result: { value: state } };
      },
    };
  };
  let fakeNow = 1000;
  const tick = { sleep: async () => { fakeNow += 500; }, now: () => fakeNow };

  const confirmed = await confirmAttachmentsPostSubmit(
    scripted([
      { userTurns: 0, matched: [false], fileNames: ["bundle.zip"] },
      { userTurns: 1, matched: [true], fileNames: ["bundle.zip"] },
    ]),
    "sess-d3", geminiAdapter, ["/tmp/bundle.zip"],
    { ...tick, baselineUserTurns: 0, timeoutMs: 10000, intervalMs: 500 },
  );
  assert.equal(confirmed.confirmed, true);
  assert.equal(confirmed.userTurns, 1);
  assert.deepEqual(confirmed.matched, [true]);

  // Baseline guard: a pre-existing turn that already contains the name
  // must not confirm the new submission; only the new turn counts.
  fakeNow = 1000;
  const baselineGuarded = await confirmAttachmentsPostSubmit(
    scripted([
      { userTurns: 1, matched: [true], fileNames: ["bundle.zip"] },
      { userTurns: 2, matched: [true], fileNames: ["bundle.zip"] },
    ]),
    "sess-d3", geminiAdapter, ["/tmp/bundle.zip"],
    { ...tick, baselineUserTurns: 1, timeoutMs: 10000, intervalMs: 500 },
  );
  assert.equal(baselineGuarded.confirmed, true);
  assert.equal(baselineGuarded.userTurns, 2);
});

test("D3 driver.confirmAttachmentsPostSubmit: timeout distinguishes unrendered turn from turn without the file", async () => {
  let fakeNow = 1000;
  const tick = { sleep: async () => { fakeNow += 500; }, now: () => fakeNow };
  const neverRendered = await confirmAttachmentsPostSubmit(
    { send: async () => ({ result: { value: { userTurns: 0, matched: [false], fileNames: ["bundle.zip"] } } }) },
    "sess-d3", geminiAdapter, ["/tmp/bundle.zip"],
    { ...tick, baselineUserTurns: 0, timeoutMs: 1000, intervalMs: 500 },
  );
  assert.equal(neverRendered.confirmed, false);
  assert.equal(neverRendered.reason, "user_turn_not_rendered");

  fakeNow = 1000;
  const noFile = await confirmAttachmentsPostSubmit(
    { send: async () => ({ result: { value: { userTurns: 1, matched: [false], fileNames: ["bundle.zip"] } } }) },
    "sess-d3", geminiAdapter, ["/tmp/bundle.zip"],
    { ...tick, baselineUserTurns: 0, timeoutMs: 1000, intervalMs: 500 },
  );
  assert.equal(noFile.confirmed, false);
  assert.equal(noFile.reason, "attachment_not_in_user_turn");
  assert.deepEqual(noFile.matched, [false]);

  const noFiles = await confirmAttachmentsPostSubmit(
    { send: async () => { throw new Error("must not evaluate"); } },
    "sess-d3", geminiAdapter, [], { ...tick },
  );
  assert.equal(noFiles.confirmed, true);
  assert.equal(noFiles.skipped, true);

  const unsupported = await confirmAttachmentsPostSubmit(
    { send: async () => ({}) },
    "sess-d3", { id: "plain" }, ["/tmp/bundle.zip"], { ...tick },
  );
  assert.equal(unsupported.confirmed, null);
  assert.equal(unsupported.supported, false);
});

function makeEngineDriver(overrides = {}) {
  const counters = { typed: 0, submitted: 0, completed: 0 };
  const driver = {
    openTab: async () => ({ targetId: "target-1", sessionId: "session-1" }),
    waitForEditor: async () => true,
    readTurnState: async () => ({
      userTurns: 0, answerTurns: 0, answerText: "", stopVisible: false,
      editorEmpty: true, loggedOut: false, pageError: null,
    }),
    attachFiles: async () => ({ attached: [], provider: "gemini" }),
    verifyAttachments: async () => ({
      present: true, identityConfirmed: true, noObservedPending: true, matched: [true], chipCount: 1,
      chipTexts: ["package.json"], sendReady: true, inputFiles: [],
    }),
    confirmAttachmentsPostSubmit: async () => ({
      confirmed: true, userTurns: 1, matched: [true], fileNames: ["package.json"],
    }),
    typePrompt: async () => {
      counters.typed += 1;
      return { typedChars: 1, replacedChars: 0 };
    },
    submitTurn: async () => {
      counters.submitted += 1;
      return {};
    },
    waitForCompletion: async () => {
      counters.completed += 1;
      return { status: "completed", reason: "completed", text: "answer", evidence: {} };
    },
    ...overrides,
  };
  return { driver, counters };
}

function makeEngineDeps(driver) {
  return {
    enforceCooldown: async () => {},
    skipTurnLock: true,
      withSendSlot: async (_provider, submit) => submit(),
    pace: async () => 0,
    config: { stagger: { minMs: 0, maxMs: 0 } },
    recoverBrowser: async () => ({ action: "ADOPT", chrome: { pid: 1234, port: 9222 } }),
    connectCdp: async () => ({
      send: async (method) => {
        if (method === "Runtime.evaluate") return { result: { value: "" } };
        return {};
      },
      close() {},
    }),
    driver,
  };
}

test("D3 engine (a): pre-submit re-verify fails -> ATTACH_UPLOAD_FAILED, prompt never submitted", async () => {
  await withTempDir(async (home) => {
    const { driver, counters } = makeEngineDriver({
      verifyAttachments: async () => ({
        present: false, matched: [false], chipCount: 0,
        chipTexts: [], sendReady: true, inputFiles: [],
      }),
    });
    const result = await runCdpTurn({
      provider: "gemini",
      geminiMode: "chat",
      prompt: "The repository is in the attachment. Read it.",
      home,
      files: [path.resolve("package.json")],
      deps: makeEngineDeps(driver),
    });
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "ATTACH_UPLOAD_FAILED");
    assert.equal(result.text, "");
    assert.equal(result.evidence.stage, "pre_submit_reverify");
    assert.equal(result.sendCommittedAt, undefined);
    assert.equal(counters.typed, 1, "prompt may be typed, but must not be sent");
    assert.equal(counters.submitted, 0);
    assert.equal(counters.completed, 0);
  });
});

test("D3 engine (b): verify passes at submit, attachment gone post-submit -> SUBMITTED_WITH_UNVERIFIED_ATTACHMENT, no silent timeout", async () => {
  await withTempDir(async (home) => {
    const { driver, counters } = makeEngineDriver({
      confirmAttachmentsPostSubmit: async () => ({
        confirmed: false,
        reason: "attachment_not_in_user_turn",
        userTurns: 1,
        baselineUserTurns: 0,
        matched: [false],
        fileNames: ["package.json"],
      }),
    });
    const result = await runCdpTurn({
      provider: "gemini",
      geminiMode: "chat",
      prompt: "The repository is in the attachment. Read it.",
      home,
      files: [path.resolve("package.json")],
      deps: makeEngineDeps(driver),
    });
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "SUBMITTED_WITH_UNVERIFIED_ATTACHMENT");
    assert.equal(result.text, "");
    assert.equal(counters.submitted, 1, "the prompt was submitted before the drop was detected");
    assert.equal(counters.completed, 0, "must not wait out the completion timeout on an unverified attachment");
    assert.equal(typeof result.sendCommittedAt, "number", "turn record must carry sendCommittedAt");
    assert.equal(result.evidence.attachmentPostSubmit.confirmed, false);
    assert.equal(result.evidence.attachmentPostSubmit.reason, "attachment_not_in_user_turn");
    assert.deepEqual(result.evidence.fileNames, ["package.json"]);
  });
});

test("D3 engine (c): post-submit confirmation passes -> turn completes and the confirmation is recorded", async () => {
  await withTempDir(async (home) => {
    const { driver, counters } = makeEngineDriver();
    const result = await runCdpTurn({
      provider: "gemini",
      geminiMode: "chat",
      prompt: "The repository is in the attachment. Read it.",
      home,
      files: [path.resolve("package.json")],
      deps: makeEngineDeps(driver),
    });
    assert.equal(result.status, "completed");
    assert.equal(result.reason, "completed");
    assert.equal(counters.submitted, 1);
    assert.equal(counters.completed, 1);
    assert.equal(result.evidence.attachmentPostSubmit.confirmed, true);
    assert.deepEqual(result.evidence.attachmentPostSubmit.matched, [true]);
  });
});


test("D3 engine persists successful ChatGPT photo chooser evidence in the turn record", async () => {
  await withTempDir(async (home) => {
    const uploadEvidence = {
      method: "Page.fileChooserOpened",
      fileNames: ["photo.png"],
      chooser: { frameId: "frame-1", mode: "selectSingle", backendNodeId: 777 },
      input: { nodeName: "INPUT", attributes: ["type", "file", "aria-label", "添加照片"] },
      trigger: { count: 1, rect: { x: 20, y: 30, width: 40, height: 20 } },
      menu: null,
    };
    const { driver, counters } = makeEngineDriver({
      attachFiles: async () => ({ attached: ["C:\\fixtures\\photo.png"], uploadEvidence }),
    });
    const result = await runCdpTurn({
      provider: "chatgpt",
      prompt: "Read the marker in the attached image.",
      home,
      files: ["C:\\fixtures\\photo.png"],
      deps: makeEngineDeps(driver),
    });
    assert.equal(result.status, "completed");
    assert.equal(counters.submitted, 1);
    assert.deepEqual(result.evidence.attachmentUpload, uploadEvidence);
  });
});

test("D3 r3 driver.attachFiles routes mixed document and image files through their provider-specific inputs", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-d3-mixed-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const documentFile = path.join(dir, "notes.txt");
  const imageFile = path.join(dir, "diagram.png");
  await writeFile(documentFile, "notes");
  await writeFile(imageFile, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

  const selectors = [];
  const setterCalls = [];
  const candidateBatches = [];
  const adapter = {
    ...geminiAdapter,
    buildAttachmentVerifyJs: (paths, candidates) => {
      candidateBatches.push(candidates);
      return geminiAdapter.buildAttachmentVerifyJs(paths, candidates);
    },
  };
  const cdp = {
    send: async (method, params = {}) => {
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") {
        selectors.push(params.selector);
        return { nodeId: selectors.length + 10 };
      }
      if (method === "DOM.setFileInputFiles") {
        setterCalls.push([...params.files]);
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expression = String(params.expression || "");
        if (expression.includes("__wfaFileInputDescribe__")) {
          return { result: { value: { matchedCount: 1, totalFileInputs: 1, target: { disabled: false } } } };
        }
        if (expression.includes("Upload & tools")) return { result: { value: { success: true } } };
        if (expression.includes("chipCount")) {
          return { result: { value: {
            present: true, matched: [true], visibleMatched: [true], chipCount: 1,
            chipVisibleCount: 1, chipTexts: ["attachment"], sendReady: true, inputFiles: [],
          } } };
        }
        if (expression.includes("input.files")) return { result: { value: [] } };
        if (expression.includes("dispatchEvent")) return { result: { value: { dispatched: 1, files: [] } } };
        return { result: { value: {} } };
      }
      return {};
    },
  };

  const result = await attachFiles(cdp, "session-d3-mixed", adapter, [documentFile, imageFile], {
    sleep: async () => {},
    attachmentVerifyTimeoutMs: 100,
  });

  assert.deepEqual(selectors, [geminiAdapter.fileInputSelector, geminiAdapter.imageFileInputSelector]);
  assert.deepEqual(setterCalls, [[documentFile], [imageFile]]);
  assert.equal(candidateBatches.length, 2);
  assert.ok(candidateBatches.every((batch) => batch.length === 2 && batch.includes(documentFile) && batch.includes(imageFile)));
  assert.deepEqual(result.attached, [documentFile, imageFile]);
});


function makeChatgptPhotoChooserCdp({ emitChooserOnClick = true, menuMatchCount = 0, chooserMode = "selectMultiple" } = {}) {
  const ws = new EventEmitter();
  const calls = [];
  let clickCount = 0;
  const sessionId = "chatgpt-photo-session";
  const cdp = {
    ws,
    send: async (method, params = {}, sentSessionId) => {
      calls.push({ method, params, sessionId: sentSessionId });
      if (method === "Page.createIsolatedWorld") return { executionContextId: 12 };
      if (method === "Runtime.evaluate") {
        const expression = String(params.expression || "");
        if (expression.includes("__wfaChatgptPhotoTriggerProbe__")) {
          return { result: { value: { count: 1, rect: { x: 20, y: 30, width: 40, height: 20 } } } };
        }
        if (expression.includes("__wfaChatgptPhotoMenuProbe__")) {
          return { result: { value: {
            matchCount: menuMatchCount,
            match: menuMatchCount === 1 ? { label: "添加照片", rect: { x: 80, y: 90, width: 70, height: 30 } } : null,
            visibleLabels: menuMatchCount ? ["添加照片"] : [],
          } } };
        }
        if (expression.includes('const operation = "baseline"')) return { result: { value: { identityConfirmed: true, noObservedPending: true } } };
        if (expression.includes("chipCount")) {
          return { result: { value: {
            present: true, identityConfirmed: true, noObservedPending: true, matched: [true], visibleMatched: [true], chipCount: 1,
            chipVisibleCount: 1, chipTexts: ["photo.png"], sendReady: true, inputFiles: [],
          } } };
        }
        if (expression.includes("dispatchEvent")) {
          return { result: { value: { dispatched: 0, files: [] } } };
        }
        return { result: { value: {} } };
      }
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
        clickCount += 1;
        if (emitChooserOnClick && (menuMatchCount === 0 || clickCount === 2)) {
          queueMicrotask(() => ws.emit("message", Buffer.from(JSON.stringify({
            method: "Page.fileChooserOpened",
            sessionId,
            params: { frameId: "main-frame", mode: chooserMode, backendNodeId: 777 },
          }))));
        }
        return {};
      }
      if (method === "DOM.describeNode") {
        return { node: { nodeName: "INPUT", backendNodeId: 777, attributes: ["type", "file", "aria-label", "添加照片", "accept", "image/*"] } };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: "photo-input-object" } };
      if (method === "Runtime.callFunctionOn") return { result: { value: [] } };
      return {};
    },
  };
  return { cdp, calls, sessionId, get clickCount() { return clickCount; } };
}

test("D3 ChatGPT images use the trusted photo chooser event's backendNodeId, not the first hidden media input", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-chatgpt-photo-chooser-"));
  try {
    const file = path.join(dir, "photo.png");
    await writeFile(file, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const mock = makeChatgptPhotoChooserCdp();
    const result = await attachFiles(mock.cdp, mock.sessionId, chatgptAdapter, [file], {
      sleep: async () => {},
      random: () => 0.5,
      chatgptFileChooserTimeoutMs: 100,
      chatgptPhotoMenuWaitMs: 0,
      attachmentVerifyTimeoutMs: 100,
    });
    assert.deepEqual(result.attached, [file]);
    assert.equal(result.uploadEvidence.method, "Page.fileChooserOpened");
    assert.equal(result.uploadEvidence.chooser.backendNodeId, 777);
    assert.deepEqual(result.uploadEvidence.fileNames, ["photo.png"]);
    const interceptOn = mock.calls.findIndex((call) => call.method === "Page.setInterceptFileChooserDialog" && call.params.enabled === true);
    const click = mock.calls.findIndex((call) => call.method === "Input.dispatchMouseEvent" && call.params.type === "mousePressed");
    const setter = mock.calls.findIndex((call) => call.method === "DOM.setFileInputFiles");
    const interceptOff = mock.calls.findIndex((call) => call.method === "Page.setInterceptFileChooserDialog" && call.params.enabled === false);
    assert.ok(interceptOn >= 0 && click > interceptOn && setter > click && interceptOff > setter);
    assert.equal(mock.calls[setter].params.backendNodeId, 777);
    assert.deepEqual(mock.calls[setter].params.files, [file]);
    assert.equal(mock.calls.some((call) => call.method === "DOM.querySelector"), false);
    assert.equal(mock.calls.some((call) => call.method === "Page.bringToFront"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("D3 ChatGPT photo menu normalizes multiline innerText before matching the upload action", () => {
  const menuLabels = [
    "添加照片和文件\n从计算机上传",
    "从资料库添加 浏览并搜索你的文件",
    "创建图像 可视化呈现任何内容",
    "添加照片和文件夹 从计算机上传",
  ];
  const nodes = menuLabels.map((label, index) => ({
    isConnected: true,
    innerText: label,
    textContent: label,
    getAttribute: () => null,
    getBoundingClientRect: () => ({
      x: 100,
      y: 120 + index * 40,
      width: 240,
      height: 32,
    }),
  }));
  const documentStub = { querySelectorAll: () => nodes };
  const getComputedStyle = () => ({
    display: "block",
    visibility: "visible",
    opacity: "1",
  });
  const generatedProbe = buildChatgptPhotoMenuProbeJs();
  assert.equal((generatedProbe.match(/replace\(\/\\s\+\/g/g) || []).length, 2);
  const result = new Function(
    "document",
    "getComputedStyle",
    `"use strict"; return (${generatedProbe});`,
  )(documentStub, getComputedStyle);

  assert.equal(result.matchCount, 1);
  assert.equal(result.match.label, "添加照片和文件 从计算机上传");
  assert.deepEqual(result.match.rect, { x: 100, y: 120, width: 240, height: 32 });
  assert.deepEqual(result.visibleLabels, menuLabels.map((label) => label.replace(/\s+/g, " ").trim()));
});

test("D3 ChatGPT image chooser follows the explicit photo menu item when the plus trigger opens a menu", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-chatgpt-photo-menu-"));
  try {
    const file = path.join(dir, "photo.png");
    await writeFile(file, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const mock = makeChatgptPhotoChooserCdp({ emitChooserOnClick: true, menuMatchCount: 1 });
    const result = await attachFiles(mock.cdp, mock.sessionId, chatgptAdapter, [file], {
      sleep: async () => {},
      random: () => 0.5,
      chatgptFileChooserTimeoutMs: 100,
      chatgptPhotoMenuWaitMs: 100,
      attachmentVerifyTimeoutMs: 100,
    });
    assert.deepEqual(result.attached, [file]);
    assert.equal(mock.clickCount, 2);
    const setter = mock.calls.find((call) => call.method === "DOM.setFileInputFiles");
    assert.equal(setter?.params.backendNodeId, 777);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("D3 ChatGPT mixed document+image batch keeps the document path and uses the chooser event only for the image", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-chatgpt-mixed-chooser-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const documentFile = path.join(dir, "notes.txt");
  const imageFile = path.join(dir, "photo.png");
  await writeFile(documentFile, "WFA_MIXED_TEXT");
  await writeFile(imageFile, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const ws = new EventEmitter();
  const calls = [];
  const cdp = {
    ws,
    send: async (method, params = {}, sessionId) => {
      calls.push({ method, params, sessionId });
      if (method === "Page.createIsolatedWorld") return { executionContextId: 12 };
      if (method === "Runtime.evaluate") {
        const expression = String(params.expression || "");
        if (expression.includes("__wfaChatgptPhotoTriggerProbe__")) {
          return { result: { value: { count: 1, rect: { x: 20, y: 30, width: 40, height: 20 } } } };
        }
        if (expression.includes("__wfaChatgptPhotoMenuProbe__")) {
          return { result: { value: { matchCount: 0, match: null, visibleLabels: [] } } };
        }
        if (expression.includes("file_input_still_disabled")) {
          return { result: { value: { success: true, step: "trigger_enabled_input" } } };
        }
        if (expression.includes("__wfaFileInputDescribe__")) {
          return { result: { value: { matchedCount: 1, totalFileInputs: 1, target: { disabled: false } } } };
        }
        if (expression.includes('const operation = "baseline"')) return { result: { value: { identityConfirmed: true, noObservedPending: true } } };
        if (expression.includes("chipCount")) {
          return { result: { value: {
            present: true, identityConfirmed: true, noObservedPending: true, matched: [true], visibleMatched: [true], chipCount: 1,
            chipVisibleCount: 1, chipTexts: ["verified"], sendReady: true, inputFiles: [],
          } } };
        }
        if (expression.includes("input.files")) return { result: { value: [] } };
        if (expression.includes("dispatchEvent")) return { result: { value: { dispatched: 0, files: [] } } };
        return { result: { value: {} } };
      }
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 42 };
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
        queueMicrotask(() => ws.emit("message", Buffer.from(JSON.stringify({
          method: "Page.fileChooserOpened",
          sessionId: "chatgpt-mixed-session",
          params: { frameId: "main-frame", mode: "selectMultiple", backendNodeId: 777 },
        }))));
        return {};
      }
      if (method === "DOM.describeNode") {
        return { node: { nodeName: "INPUT", backendNodeId: 777, attributes: ["type", "file", "aria-label", "添加照片"] } };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: "photo-input-object" } };
      if (method === "Runtime.callFunctionOn") return { result: { value: [] } };
      return {};
    },
  };

  const result = await attachFiles(cdp, "chatgpt-mixed-session", chatgptAdapter, [documentFile, imageFile], {
    sleep: async () => {},
    random: () => 0.5,
    chatgptFileChooserTimeoutMs: 100,
    chatgptPhotoMenuWaitMs: 0,
    attachmentVerifyTimeoutMs: 100,
  });
  assert.deepEqual(result.attached, [documentFile, imageFile]);
  assert.equal(result.uploadEvidence.length, 1);
  assert.equal(result.uploadEvidence[0].chooser.backendNodeId, 777);
  assert.deepEqual(result.uploadEvidence[0].fileNames, ["photo.png"]);
  const probes = calls.filter((call) => call.method === "Runtime.evaluate" && call.params.expression?.includes("__wfaChatgptAttachmentIdentity__"))
    .map((call) => ({ operation: /const operation = "(.*?)";/.exec(call.params.expression)[1],
      expected: JSON.parse(/const expected = (.*);/.exec(call.params.expression)[1]).map((entry) => entry.label) }));
  assert.deepEqual(probes, [
    { operation: "baseline", expected: [] },
    { operation: "verify", expected: ["notes.txt"] },
    { operation: "baseline", expected: ["notes.txt"] },
    { operation: "verify", expected: ["notes.txt", "photo.png"] },
  ]);
  const setters = calls.filter((call) => call.method === "DOM.setFileInputFiles");
  assert.equal(setters.length, 2);
  assert.deepEqual(setters[0].params.files, [documentFile]);
  assert.equal(setters[0].params.nodeId, 42);
  assert.deepEqual(setters[1].params.files, [imageFile]);
  assert.equal(setters[1].params.backendNodeId, 777);
  assert.equal(calls.filter((call) => call.method === "Page.setInterceptFileChooserDialog" && call.params.enabled === true).length, 1);
  assert.equal(calls.filter((call) => call.method === "Page.setInterceptFileChooserDialog" && call.params.enabled === false).length, 1);
});

test("D3 ChatGPT multi-image upload fails closed if the opened chooser is single-select", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-chatgpt-single-select-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const first = path.join(dir, "one.png");
  const second = path.join(dir, "two.png");
  await writeFile(first, Buffer.from([137, 80, 78, 71]));
  await writeFile(second, Buffer.from([137, 80, 78, 71]));
  const mock = makeChatgptPhotoChooserCdp({ chooserMode: "selectSingle" });
  await assert.rejects(
    attachFiles(mock.cdp, mock.sessionId, chatgptAdapter, [first, second], {
      sleep: async () => {}, random: () => 0.5,
      chatgptFileChooserTimeoutMs: 100, chatgptPhotoMenuWaitMs: 0,
    }),
    (error) => error?.code === "ATTACH_UPLOAD_FAILED" && /multiple files/.test(error.message),
  );
  assert.equal(mock.calls.some((call) => call.method === "DOM.setFileInputFiles"), false);
});

test("D3 ChatGPT image chooser fails closed when no photo chooser event or unambiguous menu action appears", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-chatgpt-photo-no-chooser-"));
  try {
    const file = path.join(dir, "photo.png");
    await writeFile(file, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const mock = makeChatgptPhotoChooserCdp({ emitChooserOnClick: false, menuMatchCount: 0 });
    await assert.rejects(
      attachFiles(mock.cdp, mock.sessionId, chatgptAdapter, [file], {
        sleep: async () => {},
        random: () => 0.5,
        chatgptFileChooserTimeoutMs: 10,
        chatgptPhotoMenuWaitMs: 0,
        attachmentVerifyTimeoutMs: 100,
      }),
      (error) => error?.code === "ATTACH_UPLOAD_FAILED" && /file chooser/i.test(error.message),
    );
    assert.equal(mock.calls.some((call) => call.method === "DOM.setFileInputFiles"), false);
    assert.equal(mock.calls.some((call) => call.method === "Page.setInterceptFileChooserDialog" && call.params.enabled === false), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test("D3 strict ChatGPT pre-submit gate refuses missing, ambiguous or pending verification before send intent", async () => {
  for (const result of [null, undefined,
    { present: true, identityConfirmed: false, noObservedPending: true, sendReady: true },
    { present: true, identityConfirmed: true, noObservedPending: false, sendReady: true },
    { present: true, identityConfirmed: true, noObservedPending: true, sendReady: false },
  ]) {
    await withTempDir(async (home) => {
      const { driver, counters } = makeEngineDriver({ verifyAttachments: result === undefined ? undefined : async () => result });
      let intents = 0;
      const deps = { ...makeEngineDeps(driver), onSendIntent: async () => { intents += 1; } };
      const turn = await runCdpTurn({ provider: "chatgpt", prompt: "offline fixture", home, files: [path.resolve("package.json")], deps });
      assert.equal(turn.status, "failed");
      assert.equal(turn.reason, "ATTACH_UPLOAD_FAILED");
      assert.equal(turn.evidence.stage, "pre_submit_reverify");
      assert.equal(turn.sendCommittedAt, undefined);
      assert.equal(counters.submitted, 0);
      assert.equal(intents, 0);
    });
  }
});
