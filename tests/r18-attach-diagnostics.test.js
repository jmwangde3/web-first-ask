import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import {
  attachFiles,
  buildAttachPageStateJs,
  buildFileInputDescribeJs,
  describeFileInputs,
  snapshotAttachPageState,
  verifyAttachments,
} from "../src/browser/driver.js";

// R18 (2026-11-28): ATTACH_UPLOAD_FAILED diagnostics.
// Round-17 live (REPORT-a8db03b6.md): ChatGPT .txt attach fails with
// setterInputFound=true, setterInputFiles=[], chipCount=0 — a shape the
// old diagnostics cannot locate ("setter hit a dead input" vs "page
// rejected the file" vs "chip rendered where the verify selector does
// not look"). These tests pin the new fields: the targeted input's
// description (tag/type/accept/visibility/shadow-DOM/files held),
// the poll-period page state (filename sightings, attachment-like
// nodes, upload indicators), and pollCount/maxChipCount from the
// verify loop. No mechanism fix is claimed here — see the round brief.

// ---------------------------------------------------------------------------
// Fake-DOM harness for the two new page-JS builders (same pattern as the
// D3 harness in tests/cdp-attach-d3-f4.test.js: execute the generated JS
// against a minimal document stub so a ReferenceError in the generated
// code cannot hide behind mock CDP).
// ---------------------------------------------------------------------------

function fakeInput({
  ariaLabel = null,
  accept = null,
  multiple = false,
  disabled = false,
  visible = true,
  files = [],
} = {}) {
  const el = {
    tagName: "INPUT",
    multiple,
    disabled,
    shadowRoot: null,
    files: files.map((name) => ({ name })),
    getAttribute: (name) => {
      if (name === "type") return "file";
      if (name === "accept") return accept;
      if (name === "aria-label") return ariaLabel;
      return null;
    },
    getBoundingClientRect: () => (visible ? { width: 10, height: 10 } : { width: 0, height: 0 }),
    matches: (sel) => {
      if (sel.includes('aria-label="附加文件"')) return ariaLabel === "附加文件";
      return sel === 'input[type="file"]';
    },
  };
  return el;
}

function runDescribeJs(js, documentStub) {
  const windowStub = {
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
  };
  return new Function("document", "window", `"use strict"; return (${js});`)(documentStub, windowStub);
}

function makeDescribeDocument({ topInputs = [], shadowHosts = [] } = {}) {
  const all = [...topInputs, ...shadowHosts];
  return {
    querySelectorAll: (selector) => {
      if (selector === 'input[type="file"]') return topInputs;
      if (selector === "*") return all;
      if (selector === "iframe") return [];
      return [];
    },
    querySelector: () => null,
  };
}

function runPageStateJs(js, documentStub) {
  const NodeFilterStub = { SHOW_TEXT: 4 };
  return new Function(
    "document",
    "window",
    "NodeFilter",
    `"use strict"; return (${js});`,
  )(documentStub, {}, NodeFilterStub);
}

function makePageStateDocument({ bodyText = "", textNodes = [], attachmentNodes = [], fileInputs = [] } = {}) {
  let cursor = 0;
  return {
    body: { innerText: bodyText, textContent: bodyText },
    createTreeWalker: () => ({
      nextNode: () => (cursor < textNodes.length ? { nodeValue: textNodes[cursor++] } : null),
    }),
    querySelectorAll: (selector) => {
      if (selector.includes("attachment") || selector.includes("Attachment")) return attachmentNodes;
      if (selector.includes('input[type="file"]')) return fileInputs;
      return [];
    },
    querySelector: () => null,
  };
}

// ---------------------------------------------------------------------------
// Page-JS builders, executed against fake DOM
// ---------------------------------------------------------------------------

test("R18 buildFileInputDescribeJs: r17 live shape — matching input present, no accept, empty, not in shadow DOM", () => {
  const target = fakeInput({ ariaLabel: "附加文件", accept: null, files: [] });
  const other = fakeInput({ ariaLabel: "上传图片", accept: ".png", files: [] });
  const shadowInput = fakeInput({ ariaLabel: "附加文件", accept: null, files: [] });
  const host = {
    tagName: "DIV",
    shadowRoot: {
      querySelectorAll: (selector) => (selector === 'input[type="file"]' ? [shadowInput] : []),
    },
  };
  const doc = makeDescribeDocument({ topInputs: [target, other], shadowHosts: [host] });
  const res = runDescribeJs(buildFileInputDescribeJs(chatgptAdapter.fileInputSelector), doc);
  // matchedCount is 2, not 1: the shadow-DOM input carries the same
  // aria-label, so it matches the selector too — exactly the ambiguity
  // this diagnostic exists to expose (DOM.querySelector takes the first
  // in document order; the setter may target a different node than the
  // one React listens to). target is the first match, the top-level one.
  assert.equal(res.matchedCount, 2);
  assert.equal(res.totalFileInputs, 3);
  assert.equal(res.target.tag, "INPUT");
  assert.equal(res.target.type, "file");
  assert.equal(res.target.accept, null);
  assert.equal(res.target.visible, true);
  assert.equal(res.target.inShadowRoot, false);
  assert.equal(res.target.filesCount, 0);
  assert.deepEqual(res.target.filesNames, []);
  // The shadow-DOM input is reported, with its host — so a setter that
  // landed on a shadow-root input (or a wrong first match) is visible.
  const shadowDesc = res.inputs.find((d) => d.inShadowRoot);
  assert.ok(shadowDesc);
  assert.equal(shadowDesc.shadowHost, "DIV");
  assert.equal(res.iframeCount, 0);
  assert.equal(res.iframeFileInputs, 0);
});

test("R18 buildFileInputDescribeJs: no input matches the adapter selector — target null, count 0", () => {
  const other = fakeInput({ ariaLabel: "上传图片", accept: ".png", files: [] });
  const doc = makeDescribeDocument({ topInputs: [other] });
  const res = runDescribeJs(buildFileInputDescribeJs(chatgptAdapter.fileInputSelector), doc);
  assert.equal(res.matchedCount, 0);
  assert.equal(res.target, null);
  assert.equal(res.totalFileInputs, 1);
});

test("R18 buildAttachPageStateJs: filename sighted + attachment-like node + uploading indicator all surface", () => {
  const doc = makePageStateDocument({
    bodyText: "Uploading your file…",
    textNodes: ["some chat text", "wfa-muse-740996b-abc123.txt attached here"],
    attachmentNodes: [{ className: "composer-attachment-x y" }],
    fileInputs: [{ files: [] }],
  });
  const res = runPageStateJs(
    buildAttachPageStateJs(["/tmp/wfa-muse-740996b-abc123.txt"]),
    doc,
  );
  assert.equal(res.fileNameSeenCount, 1);
  assert.equal(res.fileNameSeenTexts.length, 1);
  assert.match(res.fileNameSeenTexts[0], /wfa-muse-740996b-abc123\.txt/);
  assert.equal(res.attachmentLikeCount, 1);
  assert.deepEqual(res.attachmentLikeClasses, ["composer-attachment-x y"]);
  assert.deepEqual(res.uploadIndicators, ["Uploading"]);
  assert.equal(res.inputStillPresent, true);
  assert.deepEqual(res.fileInputs, [{ filesCount: 0 }]);
});

test("R18 buildAttachPageStateJs: r17 live shape — filename nowhere, no attachment node, no indicator", () => {
  const doc = makePageStateDocument({
    bodyText: "ChatGPT",
    textNodes: ["some chat text"],
    attachmentNodes: [],
    fileInputs: [{ files: [] }],
  });
  const res = runPageStateJs(
    buildAttachPageStateJs(["/tmp/wfa-muse-740996b-abc123.txt"]),
    doc,
  );
  assert.equal(res.fileNameSeenCount, 0);
  assert.deepEqual(res.fileNameSeenTexts, []);
  assert.equal(res.attachmentLikeCount, 0);
  assert.deepEqual(res.attachmentLikeClasses, []);
  assert.deepEqual(res.uploadIndicators, []);
  assert.equal(res.inputStillPresent, true);
});

// ---------------------------------------------------------------------------
// Mock-CDP: the new fields ride in the thrown ATTACH_UPLOAD_FAILED message
// ---------------------------------------------------------------------------

const describeValue = {
  selector: 'input[type="file"][aria-label="附加文件"]',
  matchedCount: 1,
  totalFileInputs: 1,
  target: {
    tag: "INPUT", type: "file", accept: null, multiple: false, disabled: false,
    visible: true, rect: { width: 10, height: 10 }, inShadowRoot: false,
    shadowHost: null, filesCount: 0, filesNames: [],
  },
  inputs: [{
    tag: "INPUT", type: "file", accept: null, multiple: false, disabled: false,
    visible: true, rect: { width: 10, height: 10 }, inShadowRoot: false,
    shadowHost: null, filesCount: 0, filesNames: [],
  }],
  iframeCount: 0,
  iframeFileInputs: 0,
};

const pageStateValue = {
  fileNameSeenCount: 0,
  fileNameSeenTexts: [],
  attachmentLikeCount: 0,
  attachmentLikeClasses: [],
  uploadIndicators: [],
  fileInputs: [{ filesCount: 0 }],
  inputStillPresent: true,
};

function makeFailingAttachMock({ pageState = pageStateValue, describe = describeValue } = {}) {
  let fakeNow = 1000;
  const mockCdp = {
    send: async (method, params = {}) => {
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 42 };
      if (method === "DOM.setFileInputFiles") return {};
      if (method === "Runtime.evaluate") {
        const expression = String(params?.expression || "");
        if (expression.includes("wfaFileInputDescribe")) return { result: { value: describe } };
        if (expression.includes("wfaAttachPageState")) return { result: { value: pageState } };
        if (expression.includes("chipCount")) {
          return { result: { value: {
            present: false, matched: [false], sendReady: true, chipCount: 0,
            chipTexts: [], inputFiles: [],
          } } };
        }
        if (expression.includes("input.files")) return { result: { value: [] } };
        return { result: { value: {} } };
      }
      return {};
    },
  };
  return {
    mockCdp,
    run: () => attachFiles(mockCdp, "sess-r18-diag", chatgptAdapter, [path.resolve("package.json")], {
      sleep: async () => { fakeNow += 200; },
      now: () => fakeNow,
      attachmentVerifyTimeoutMs: 1000,
    }),
  };
}

function diagnosticsOf(message) {
  const m = String(message).match(/diagnostics=(\{.*\})$/);
  assert.ok(m, `expected diagnostics JSON in message: ${message}`);
  return JSON.parse(m[1]);
}

test("R18 driver.attachFiles: chip failure carries inputDesc, inputDescAfter, pollState, pollCount, maxChipCount", async () => {
  const { run } = makeFailingAttachMock();
  await assert.rejects(
    () => run(),
    (err) => {
      assert.equal(err?.code, "ATTACH_UPLOAD_FAILED");
      assert.match(err.message, /chip not visible/i);
      // Old fields unchanged.
      assert.match(err.message, /"setterInputFiles":\[\]/);
      assert.match(err.message, /"setterInputFound":true/);
      assert.match(err.message, /"chipCount":0/);
      const diag = diagnosticsOf(err.message);
      assert.equal(diag.pollCount, 5);
      assert.equal(diag.maxChipCount, 0);
      assert.equal(diag.inputDesc.matchedCount, 1);
      assert.equal(diag.inputDesc.totalFileInputs, 1);
      assert.equal(diag.inputDesc.target.accept, null);
      assert.equal(diag.inputDesc.target.visible, true);
      assert.equal(diag.inputDesc.target.inShadowRoot, false);
      assert.equal(diag.inputDesc.target.filesCount, 0);
      // Re-captured at failure time: input still present, still empty.
      assert.equal(diag.inputDescAfter.target.filesCount, 0);
      assert.equal(diag.pollState.fileNameSeenCount, 0);
      assert.equal(diag.pollState.attachmentLikeCount, 0);
      assert.deepEqual(diag.pollState.uploadIndicators, []);
      assert.equal(diag.pollState.inputStillPresent, true);
      return true;
    },
  );
});

test("R18 driver.attachFiles: a chip the verify selector missed still surfaces via pollState", async () => {
  const { run } = makeFailingAttachMock({
    pageState: {
      ...pageStateValue,
      fileNameSeenCount: 1,
      fileNameSeenTexts: ["wfa-muse-740996b-abc123.txt"],
      attachmentLikeCount: 2,
      attachmentLikeClasses: ["composer-attachment-x y"],
    },
  });
  await assert.rejects(
    () => run(),
    (err) => {
      assert.equal(err?.code, "ATTACH_UPLOAD_FAILED");
      const diag = diagnosticsOf(err.message);
      // chipCount stayed 0, but the filename IS in the page and an
      // attachment-like node exists: the verify selector (not the
      // upload) is the suspect.
      assert.equal(diag.chipCount, 0);
      assert.equal(diag.pollState.fileNameSeenCount, 1);
      assert.equal(diag.pollState.attachmentLikeCount, 2);
      assert.deepEqual(diag.pollState.attachmentLikeClasses, ["composer-attachment-x y"]);
      return true;
    },
  );
});

test("R18 driver.attachFiles: input-not-found carries inputDesc (selector miss vs no input at all)", async () => {
  const mockCdp = {
    send: async (method, params = {}) => {
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 0 };
      if (method === "Runtime.evaluate") {
        const expression = String(params?.expression || "");
        if (expression.includes("wfaFileInputDescribe")) {
          return { result: { value: { ...describeValue, matchedCount: 0, totalFileInputs: 2, target: null } } };
        }
        return { result: {} };
      }
      return {};
    },
  };
  await assert.rejects(
    () => attachFiles(mockCdp, "sess-r18-nofound", chatgptAdapter, [path.resolve("package.json")], {
      sleep: async () => {},
      now: () => 0,
    }),
    (err) => {
      assert.equal(err?.code, "ATTACH_UPLOAD_FAILED");
      assert.match(err.message, /File input element not found/);
      const diag = diagnosticsOf(err.message);
      assert.equal(diag.inputDesc.matchedCount, 0);
      assert.equal(diag.inputDesc.totalFileInputs, 2);
      assert.equal(diag.inputDesc.target, null);
      return true;
    },
  );
});

test("R18 driver.attachFiles: setter protocol failure carries inputDesc", async () => {
  const mockCdp = {
    send: async (method, params = {}) => {
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 42 };
      if (method === "DOM.setFileInputFiles") throw new Error("No node with given id found");
      if (method === "Runtime.evaluate") {
        const expression = String(params?.expression || "");
        if (expression.includes("wfaFileInputDescribe")) return { result: { value: describeValue } };
        return { result: { value: {} } };
      }
      return {};
    },
  };
  await assert.rejects(
    () => attachFiles(mockCdp, "sess-r18-setfail", chatgptAdapter, [path.resolve("package.json")], {
      sleep: async () => {},
      now: () => 0,
    }),
    (err) => {
      assert.equal(err?.code, "ATTACH_UPLOAD_FAILED");
      assert.match(err.message, /setFileInputFiles failed/);
      const diag = diagnosticsOf(err.message);
      assert.equal(diag.inputDesc.matchedCount, 1);
      return true;
    },
  );
});

test("R18 driver.attachFiles: a garbage describe snapshot never breaks the happy path", async () => {
  const testFile = path.resolve("package.json");
  const mockCdp = {
    send: async (method, params = {}) => {
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 42 };
      if (method === "DOM.setFileInputFiles") return {};
      if (method === "Runtime.evaluate") {
        const expression = String(params?.expression || "");
        if (expression.includes("wfaFileInputDescribe")) return { result: { value: { weird: 1 } } };
        if (expression.includes("chipCount")) {
          return { result: { value: {
            present: true, matched: [true], sendReady: true, chipCount: 1,
            chipTexts: ["package.json"], inputFiles: [],
          } } };
        }
        return { result: { value: {} } };
      }
      return {};
    },
  };
  const res = await attachFiles(mockCdp, "sess-r18-happy", chatgptAdapter, [testFile], {
    sleep: async () => {},
    now: () => 0,
  });
  assert.deepEqual(res.attached, [testFile]);
});

test("R18 describeFileInputs / snapshotAttachPageState: evaluate failure or garbage returns null", async () => {
  const throwing = { send: async () => { throw new Error("cdp down"); } };
  assert.equal(await describeFileInputs(throwing, "s", chatgptAdapter), null);
  assert.equal(await snapshotAttachPageState(throwing, "s", ["/tmp/x.txt"]), null);
  const garbage = { send: async () => ({ result: { value: { nope: true } } }) };
  assert.equal(await describeFileInputs(garbage, "s", chatgptAdapter), null);
  assert.equal(await snapshotAttachPageState(garbage, "s", ["/tmp/x.txt"]), null);
  const exception = { send: async () => ({ result: { exceptionDetails: { text: "boom" } } }) };
  assert.equal(await describeFileInputs(exception, "s", chatgptAdapter), null);
  assert.equal(await snapshotAttachPageState(exception, "s", ["/tmp/x.txt"]), null);
});

test("R18 driver.verifyAttachments: pollCount and maxChipCount track a flickering chip", async () => {
  const chipCounts = [0, 1, 0, 0, 0];
  let calls = 0;
  let fakeNow = 1000;
  const mockCdp = {
    send: async (method, params = {}) => {
      if (method === "Runtime.evaluate" && String(params?.expression || "").includes("chipCount")) {
        const chipCount = chipCounts[Math.min(calls, chipCounts.length - 1)];
        calls += 1;
        return { result: { value: {
          present: false, matched: [false], sendReady: true, chipCount,
          chipTexts: [], inputFiles: [],
        } } };
      }
      return {};
    },
  };
  // Reuse the gemini adapter: only its verify JS shape matters here.
  const diag = await verifyAttachments(mockCdp, "sess-r18-poll", geminiAdapter, ["/tmp/bundle.zip"], {
    sleep: async () => { fakeNow += 200; },
    now: () => fakeNow,
    timeoutMs: 1000,
    intervalMs: 200,
  });
  assert.equal(diag.present, false);
  assert.equal(diag.pollCount, 5);
  assert.equal(diag.maxChipCount, 1);
});
