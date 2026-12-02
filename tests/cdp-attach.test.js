import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import { attachFiles, verifyAttachments } from "../src/browser/driver.js";

test("adapter upload contract exposes valid selectors and buildUploadJs", () => {
  // ChatGPT contract verification
  assert.equal(chatgptAdapter.fileInputSelector, 'input[type="file"][aria-label="附加文件"]');
  assert.equal(chatgptAdapter.fileInputSelectorFor("photo.png"), chatgptAdapter.imageFileInputSelector);
  assert.equal(chatgptAdapter.fileInputSelectorFor("notes.pdf"), chatgptAdapter.fileInputSelector);
  assert.equal(chatgptAdapter.imageFileInputSelector, 'input[type="file"][aria-label="添加照片"]');
  assert.equal(chatgptAdapter.buildUploadJs(["photo.png"]), null);
  const chatgptJs = chatgptAdapter.buildUploadJs();
  assert.equal(typeof chatgptJs, "string");
  assert.ok(chatgptJs.includes("Add files"));
  assert.ok(chatgptJs.includes("附加文件"));
  assert.ok(chatgptJs.includes("file_input_still_disabled"));

  // Gemini contract verification
  assert.match(geminiAdapter.uploadTriggerSelector, /button\[aria-label="Upload & tools"\]/);
  assert.match(geminiAdapter.uploadTriggerSelector, /button\[aria-label="上传和工具"\]/);
  assert.equal(geminiAdapter.uploadMenuItemSelector, '[role="menuitem"][aria-label^="Upload files"]');
  assert.equal(geminiAdapter.fileInputSelector, 'input[type="file"].hidden-file-input[accept^=".txt"]');
  assert.equal(geminiAdapter.fileInputSelectorFor("photo.png"), geminiAdapter.imageFileInputSelector);
  assert.equal(geminiAdapter.fileInputSelectorFor("notes.pdf"), geminiAdapter.fileInputSelector);
  assert.ok(geminiAdapter.buildUploadJs(["photo.png"]).includes("image/"));
  const geminiJs = geminiAdapter.buildUploadJs();
  assert.equal(typeof geminiJs, "string");
  // 脚本内用 JSON.stringify 注入选择器（引号被转义），断言检查关键片段而非整串。
  assert.ok(geminiJs.includes("Upload & tools"));
  assert.ok(geminiJs.includes("Upload files"));
  assert.ok(geminiJs.includes("hidden-file-input"));
});

test("driver.attachFiles: full successful DOM.setFileInputFiles flow with mock CDP", async () => {
  const cdpSent = [];
  const testFile = path.resolve("package.json");

  const mockCdp = {
    send: async (method, params = {}, sessionId) => {
      cdpSent.push({ method, params, sessionId });
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1 } };
      }
      if (method === "DOM.querySelector") {
        return { nodeId: 42 };
      }
      if (method === "DOM.setFileInputFiles") {
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expression = String(params?.expression || "");
        // 附件验证表达式（含 chipCount）返回 chip 已出现；inputFiles 为空仍应判成功。
        if (expression.includes('const operation = "baseline"')) return { result: { value: { identityConfirmed: true, noObservedPending: true } } };
        if (expression.includes("chipCount")) {
          return { result: { value: {
            present: true, identityConfirmed: true, noObservedPending: true, sendReady: true, matched: [true], chipCount: 1,
            chipTexts: ["package.json"], inputFiles: [],
          } } };
        }
        return { result: { value: { editorFound: true } } };
      }
      return {};
    },
  };

  const res = await attachFiles(mockCdp, "sess-1", chatgptAdapter, [testFile], {
    sleep: async () => {},
    now: () => 0,
  });

  assert.deepEqual(res.attached, [testFile]);
  assert.equal(res.provider, "chatgpt");

  const methods = cdpSent.map((c) => c.method);
  assert.ok(methods.includes("DOM.getDocument"));
  assert.ok(methods.includes("DOM.querySelector"));
  assert.ok(methods.includes("DOM.setFileInputFiles"));

  const setCall = cdpSent.find((c) => c.method === "DOM.setFileInputFiles");
  assert.equal(setCall.params.nodeId, 42);
  assert.deepEqual(setCall.params.files, [testFile]);
});

test("driver.attachFiles: falls back to backendNodeId when DOM.querySelector fails", async () => {
  const cdpSent = [];
  const testFile = path.resolve("package.json");

  const mockCdp = {
    send: async (method, params = {}, sessionId) => {
      cdpSent.push({ method, params, sessionId });
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1 } };
      }
      if (method === "DOM.querySelector") {
        return { nodeId: 0 };
      }
      if (method === "Runtime.evaluate") {
        const expression = String(params?.expression || "");
        if (expression.includes('const operation = "baseline"')) return { result: { value: { identityConfirmed: true, noObservedPending: true } } };
        if (expression.includes("chipCount")) {
          return { result: { value: { present: true, identityConfirmed: true, noObservedPending: true, sendReady: true, matched: [true], chipCount: 1, chipTexts: ["package.json"], inputFiles: [] } } };
        }
        return { result: { objectId: "obj-99", value: { editorFound: true } } };
      }
      if (method === "DOM.describeNode") {
        return { node: { backendNodeId: 888 } };
      }
      if (method === "DOM.setFileInputFiles") {
        return {};
      }
      return {};
    },
  };

  const res = await attachFiles(mockCdp, "sess-2", geminiAdapter, [testFile], {
    sleep: async () => {},
    now: () => 0,
  });

  assert.deepEqual(res.attached, [testFile]);
  const setCall = cdpSent.find((c) => c.method === "DOM.setFileInputFiles");
  assert.equal(setCall.params.backendNodeId, 888);
  assert.equal(setCall.params.nodeId, undefined);
  assert.deepEqual(setCall.params.files, [testFile]);
});

test("driver.attachFiles: rejects relative paths explicitly", async () => {
  const mockCdp = {
    send: async () => ({}),
  };

  await assert.rejects(
    () => attachFiles(mockCdp, "sess-3", chatgptAdapter, ["relative/path/test.txt"]),
    {
      code: "ATTACHMENT_NOT_FOUND",
      message: /Attachment path must be absolute/,
    }
  );
});

test("driver.attachFiles: throws CANCELLED on aborted signal", async () => {
  const mockCdp = {
    send: async () => ({}),
  };
  const ctrl = new AbortController();
  ctrl.abort();

  await assert.rejects(
    () => attachFiles(mockCdp, "sess-4", chatgptAdapter, [path.resolve("package.json")], { signal: ctrl.signal }),
    {
      code: "CANCELLED",
    }
  );
});

test("driver.attachFiles: chip appears late but within timeout -> success", async () => {
  const testFile = path.resolve("package.json");
  let verifyCalls = 0;
  let fakeNow = 1000;
  const mockCdp = {
    send: async (method, params = {}) => {
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 42 };
      if (method === "Runtime.evaluate" && String(params?.expression || "").includes('const operation = "baseline"')) return { result: { value: { identityConfirmed: true, noObservedPending: true } } };
      if (method === "Runtime.evaluate" && String(params?.expression || "").includes("chipCount")) {
        verifyCalls += 1;
        const present = verifyCalls >= 3;
        return { result: { value: { present, identityConfirmed: present, noObservedPending: true, matched: [present], sendReady: present, chipCount: present ? 1 : 0, chipTexts: present ? ["package.json"] : [], inputFiles: [] } } };
      }
      return {};
    },
  };
  const res = await attachFiles(mockCdp, "sess-late", chatgptAdapter, [testFile], {
    sleep: async () => { fakeNow += 200; },
    now: () => fakeNow,
  });
  assert.deepEqual(res.attached, [testFile]);
  assert.equal(verifyCalls, 3, "should poll until chip appears");
});

test("driver.attachFiles: chip never appears -> ATTACH_UPLOAD_FAILED (fail-closed)", async () => {
  const testFile = path.resolve("package.json");
  let fakeNow = 1000;
  const mockCdp = {
    send: async (method, params = {}) => {
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 42 };
      if (method === "Runtime.evaluate" && String(params?.expression || "").includes('const operation = "baseline"')) return { result: { value: { identityConfirmed: true, noObservedPending: true } } };
      if (method === "Runtime.evaluate" && String(params?.expression || "").includes("chipCount")) {
        return { result: { value: { present: false, matched: [false], chipCount: 0, chipTexts: [], inputFiles: [] } } };
      }
      return {};
    },
  };
  await assert.rejects(
    () => attachFiles(mockCdp, "sess-fail", chatgptAdapter, [testFile], {
      sleep: async () => { fakeNow += 200; },
      now: () => fakeNow,
      attachmentVerifyTimeoutMs: 1000,
    }),
    (err) => err?.code === "ATTACH_UPLOAD_FAILED" && /chip not visible/i.test(err.message)
  );
});

test("driver.attachFiles: input.files present but no chip -> still fails", async () => {
  const testFile = path.resolve("package.json");
  let fakeNow = 1000;
  const mockCdp = {
    send: async (method, params = {}) => {
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: 42 };
      if (method === "Runtime.evaluate" && String(params?.expression || "").includes('const operation = "baseline"')) return { result: { value: { identityConfirmed: true, noObservedPending: true } } };
      if (method === "Runtime.evaluate" && String(params?.expression || "").includes("chipCount")) {
        return { result: { value: { present: false, matched: [false], chipCount: 0, chipTexts: [], inputFiles: ["package.json"] } } };
      }
      return {};
    },
  };
  await assert.rejects(
    () => attachFiles(mockCdp, "sess-fail2", chatgptAdapter, [testFile], {
      sleep: async () => { fakeNow += 200; },
      now: () => fakeNow,
      attachmentVerifyTimeoutMs: 1000,
    }),
    (err) => err?.code === "ATTACH_UPLOAD_FAILED"
  );
});


test("D3 strict ChatGPT baseline rejects existing or unavailable attachments without mutations", async () => {
  for (const response of [
    { result: { value: { identityConfirmed: false, noObservedPending: true, rootCount: 1 } } },
    { result: { value: null } },
    { exceptionDetails: {}, result: { value: { identityConfirmed: true, noObservedPending: true } } },
    { result: { value: { identityConfirmed: true, noObservedPending: false } } },
  ]) {
    const calls = [];
    const cdp = { send: async (method, params) => { calls.push({ method, params }); return response; } };
    await assert.rejects(attachFiles(cdp, "sess", chatgptAdapter, [path.resolve("package.json")]), { code: "ATTACH_UPLOAD_FAILED" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "Runtime.evaluate");
    assert.match(calls[0].params.expression, /const operation = "baseline"/);
  }
});

test("D3 strict ChatGPT duplicate requested basenames fail before CDP", async () => {
  let calls = 0;
  const cdp = { send: async () => { calls += 1; throw new Error("unexpected CDP call"); } };
  await assert.rejects(attachFiles(cdp, "sess", chatgptAdapter, [path.resolve("a/file.png"), path.resolve("b/File.png")]), { code: "ATTACH_UPLOAD_FAILED" });
  assert.equal(calls, 0);
});

test("D3 strict ChatGPT verification cannot promote missing or malformed identity evidence", async () => {
  for (const response of [
    { result: { value: null } },
    { result: { value: { present: true, sendReady: true } } },
    { result: { value: { present: true, identityConfirmed: true, noObservedPending: false, sendReady: true } } },
    { exceptionDetails: {}, result: { value: { present: true, identityConfirmed: true, noObservedPending: true, sendReady: true } } },
  ]) {
    let now = 0;
    const diag = await verifyAttachments({ send: async () => response }, "sess", chatgptAdapter, [path.resolve("file.png")], {
      now: () => now, sleep: async () => { now += 200; }, timeoutMs: 400, intervalMs: 200,
    });
    assert.equal(diag.present, false);
  }
});
