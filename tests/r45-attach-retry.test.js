import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import { attachFiles } from "../src/browser/driver.js";

// ---------------------------------------------------------------------------
// R45/item 7 — attach retry on a stale nodeId: when DOM.setFileInputFiles
// reports protocol success but the verify window ends with chipCount=0,
// attachFiles re-resolves a FRESH nodeId and re-injects (bounded: 2
// fresh-nodeId attempts by default) instead of failing straight to
// ATTACH_UPLOAD_FAILED. A chip that renders but does not verify, and a
// protocol error from the setter itself, never retry. The three
// failure reasons and diagnostic fields are unchanged; the failure
// diagnostics and the success return additionally carry setterRetries.
// No test here touches a live browser.
// ---------------------------------------------------------------------------

const TEST_FILE = path.resolve("package.json");

function diagOf(err) {
  const raw = String(err.message || "").split("diagnostics=")[1];
  assert.ok(raw, "failure message must carry diagnostics");
  return JSON.parse(raw);
}

// Mock CDP: DOM.querySelector hands out a fresh nodeId per call (42,
// then 77, then 91, ...), so a retry that reuses the dead node would
// be visible as a repeated nodeId on the setter. The chip verify
// reports the file present once `setters` reaches
// chipAppearsAfterSetters — i.e. the chip only appears after a
// re-injection, modelling a setter that hit a nodeId staled by a
// re-render.
function makeMockCdp({ chipAppearsAfterSetters = Infinity, setterThrowsOn = 0, verifyDiag = null } = {}) {
  let fakeNow = 1000;
  let setters = 0;
  let setterNodeIds = [];
  let queries = 0;
  const nodeIds = [42, 77, 91];
  const cdp = {
    get setters() { return setters; },
    get setterNodeIds() { return setterNodeIds; },
    get queries() { return queries; },
    get now() { return fakeNow; },
    send: async (method, params = {}) => {
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") {
        queries += 1;
        return { nodeId: nodeIds[Math.min(queries - 1, nodeIds.length - 1)] };
      }
      if (method === "DOM.setFileInputFiles") {
        setters += 1;
        setterNodeIds.push(params.nodeId);
        if (setterThrowsOn === setters) throw new Error("mock setter protocol failure");
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expression = String(params?.expression || "");
        if (expression.includes("__wfaFileInputDescribe__")) {
          return { result: { value: { matchedCount: 1, totalFileInputs: 1, matchedInputs: [], totalInputs: 0 } } };
        }
        if (expression.includes("chipCount")) {
          if (typeof verifyDiag === "function") {
            return { result: { value: verifyDiag({ setters }) } };
          }
          const present = setters >= chipAppearsAfterSetters;
          return { result: { value: {
            present, matched: [present], sendReady: present,
            chipCount: present ? 1 : 0,
            chipTexts: present ? ["package.json"] : [], inputFiles: [],
          } } };
        }
        if (expression.includes("添加文件等内容")) return { result: { value: { success: true } } };
        if (expression.includes("input.files")) return { result: { value: [] } };
        return { result: { value: {} } };
      }
      return {};
    },
  };
  return {
    cdp,
    sleep: async () => { fakeNow += 200; },
    now: () => fakeNow,
  };
}

function attachOpts(clock, extra = {}) {
  return {
    sleep: clock.sleep,
    now: clock.now,
    attachmentVerifyTimeoutMs: 400,
    attachmentVerifyIntervalMs: 200,
    ...extra,
  };
}

test("R45/item 7: setter succeeds but chipCount stays 0 -> fresh nodeId re-injection succeeds", async () => {
  const clock = makeMockCdp({ chipAppearsAfterSetters: 2 });
  const res = await attachFiles(clock.cdp, "sess-r45-retry", chatgptAdapter, [TEST_FILE], attachOpts(clock));
  assert.deepEqual(res.attached, [TEST_FILE]);
  assert.equal(res.setterRetries, 1, "exactly one fresh-nodeId retry");
  assert.equal(clock.cdp.setters, 2, "setter ran twice: initial + one retry");
  assert.equal(clock.cdp.queries, 2, "the node was re-resolved for the retry");
  assert.deepEqual(clock.cdp.setterNodeIds, [42, 77], "the retry targeted the fresh nodeId, not the stale one");
});

test("R45/item 7: chip never appears -> bounded retries, then ATTACH_UPLOAD_FAILED with the same reason", async () => {
  const clock = makeMockCdp({ chipAppearsAfterSetters: Infinity });
  await assert.rejects(
    attachFiles(clock.cdp, "sess-r45-exhausted", chatgptAdapter, [TEST_FILE], attachOpts(clock)),
    (err) => {
      assert.equal(err.code, "ATTACH_UPLOAD_FAILED");
      assert.match(err.message, /chip not visible/i);
      const diag = diagOf(err);
      assert.equal(diag.attachFailureReason, "chip_not_matched_or_absent", "existing failure reason unchanged");
      assert.equal(diag.chipCount, 0);
      assert.equal(diag.setterRetries, 2, "initial attempt + 2 fresh-nodeId retries");
      return true;
    }
  );
  assert.equal(clock.cdp.setters, 3, "bounded: at most 3 setter calls");
  assert.deepEqual(clock.cdp.setterNodeIds, [42, 77, 91], "each attempt resolved a fresh nodeId");
});

test("R45/item 7: a chip that renders but does not verify never retries", async () => {
  const clock = makeMockCdp({
    verifyDiag: () => ({
      present: false, matched: [false], sendReady: false,
      chipCount: 1, chipTexts: ["wrong.txt"], inputFiles: [],
    }),
  });
  await assert.rejects(
    attachFiles(clock.cdp, "sess-r45-chip-visible", chatgptAdapter, [TEST_FILE], attachOpts(clock)),
    (err) => {
      assert.equal(err.code, "ATTACH_UPLOAD_FAILED");
      const diag = diagOf(err);
      assert.equal(diag.attachFailureReason, "chip_not_matched_or_absent");
      assert.equal(diag.chipCount, 1);
      assert.equal(diag.setterRetries, 0, "no retry when the setter reached a live input");
      return true;
    }
  );
  assert.equal(clock.cdp.setters, 1, "setter ran once");
});

test("R45/item 7: attachmentStaleNodeRetryAttempts 0 disables the retry", async () => {
  const clock = makeMockCdp({ chipAppearsAfterSetters: Infinity });
  await assert.rejects(
    attachFiles(clock.cdp, "sess-r45-no-retry", chatgptAdapter, [TEST_FILE],
      attachOpts(clock, { attachmentStaleNodeRetryAttempts: 0 })),
    (err) => err.code === "ATTACH_UPLOAD_FAILED"
  );
  assert.equal(clock.cdp.setters, 1, "setter ran once with retries disabled");
});

test("R45/item 7: attachmentStaleNodeRetryAttempts 1 caps the retry at one re-injection", async () => {
  const clock = makeMockCdp({ chipAppearsAfterSetters: Infinity });
  await assert.rejects(
    attachFiles(clock.cdp, "sess-r45-cap1", chatgptAdapter, [TEST_FILE],
      attachOpts(clock, { attachmentStaleNodeRetryAttempts: 1 })),
    (err) => {
      assert.equal(diagOf(err).setterRetries, 1);
      return err.code === "ATTACH_UPLOAD_FAILED";
    }
  );
  assert.equal(clock.cdp.setters, 2, "initial + 1 retry");
});

test("R45/item 7: a protocol error from the setter itself never retries", async () => {
  const clock = makeMockCdp({ setterThrowsOn: 1 });
  await assert.rejects(
    attachFiles(clock.cdp, "sess-r45-setter-err", chatgptAdapter, [TEST_FILE], attachOpts(clock)),
    (err) => {
      assert.equal(err.code, "ATTACH_UPLOAD_FAILED");
      assert.match(err.message, /CDP DOM.setFileInputFiles failed/);
      return true;
    }
  );
  assert.equal(clock.cdp.setters, 1, "setter ran once");
});

test("R45/item 7: first-attempt success still reports setterRetries 0", async () => {
  const clock = makeMockCdp({ chipAppearsAfterSetters: 1 });
  const res = await attachFiles(clock.cdp, "sess-r45-first-ok", chatgptAdapter, [TEST_FILE], attachOpts(clock));
  assert.deepEqual(res.attached, [TEST_FILE]);
  assert.equal(res.setterRetries, 0);
  assert.equal(clock.cdp.setters, 1);
  assert.equal(clock.cdp.queries, 1);
});
