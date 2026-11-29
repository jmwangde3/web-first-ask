import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import { attachFiles } from "../src/browser/driver.js";

// ---------------------------------------------------------------------------
// R40/item 1a — attach waits for the file input to exist before the
// setter runs. R39 live: the first attach failed with
// ATTACH_UPLOAD_FAILED (inputDesc.matchedCount=0, totalFileInputs=0)
// on an ADOPT-reused tab, but a read-only check seconds later found 4
// file inputs already on the page — the probe ran before the page had
// registered its inputs. The fix polls the describe census (bounded,
// default 10 s) for a matching input before resolving the node; the
// wait is recorded as inputWaitMs in the success return and in the
// failure diagnostics, so the next round can see whether the wait was
// needed. A probe that fails outright does not spin. No test here
// touches a live browser.
// ---------------------------------------------------------------------------

function makeClock(start = 1000) {
  let fakeNow = start;
  return {
    get now() { return fakeNow; },
    sleep: async () => { fakeNow += 500; },
    nowFn: () => fakeNow,
  };
}

// Mock CDP: the describe census returns matchedCount 0 for the first
// `absentDescribes` calls, then 1; the chip verify reports the file
// present; the Gemini pre-action succeeds.
function makeMockCdp({ absentDescribes = 0, queryNodeId = 42 } = {}) {
  let describes = 0;
  let setters = 0;
  return {
    get describes() { return describes; },
    get setters() { return setters; },
    send: async (method, params = {}) => {
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return queryNodeId ? { nodeId: queryNodeId } : {};
      if (method === "DOM.setFileInputFiles") {
        setters += 1;
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expression = String(params?.expression || "");
        if (expression.includes("__wfaFileInputDescribe__")) {
          describes += 1;
          const matched = describes > absentDescribes ? 1 : 0;
          return { result: { value: { matchedCount: matched, totalFileInputs: matched, matchedInputs: [], totalInputs: 0 } } };
        }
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
}

test("R40/item 1a: the attach waits for a late-appearing file input and records inputWaitMs", async () => {
  const testFile = path.resolve("package.json");
  const clock = makeClock();
  const mockCdp = makeMockCdp({ absentDescribes: 2 });
  const res = await attachFiles(mockCdp, "sess-r40-wait", geminiAdapter, [testFile], {
    sleep: clock.sleep,
    now: clock.nowFn,
    attachmentVerifyTimeoutMs: 1000,
    attachmentInputWaitMs: 10000,
    attachmentInputPollIntervalMs: 500,
  });
  assert.deepEqual(res.attached, [testFile]);
  assert.equal(mockCdp.setters, 1, "the setter ran once the input appeared");
  // Two empty censuses (t=1000, 1500), the third (t=2000) sees the
  // input: the wait is exactly 1000 ms.
  assert.equal(res.inputWaitMs, 1000);
  assert.equal(mockCdp.describes, 3);
});

test("R40/item 1a: an input that never appears still fails, with inputWaitMs in the diagnostics", async () => {
  const testFile = path.resolve("package.json");
  const clock = makeClock();
  const mockCdp = makeMockCdp({ absentDescribes: Number.MAX_SAFE_INTEGER, queryNodeId: 0 });
  await assert.rejects(
    () => attachFiles(mockCdp, "sess-r40-never", geminiAdapter, [testFile], {
      sleep: clock.sleep,
      now: clock.nowFn,
      attachmentVerifyTimeoutMs: 1000,
      attachmentInputWaitMs: 2000,
      attachmentInputPollIntervalMs: 500,
    }),
    (err) => {
      assert.equal(err?.code, "ATTACH_UPLOAD_FAILED");
      assert.match(err.message, /File input element not found/);
      const diag = JSON.parse(err.message.slice(err.message.indexOf("diagnostics=") + "diagnostics=".length));
      assert.equal(diag.inputDesc.matchedCount, 0);
      assert.equal(diag.inputWaitMs, 2000);
      return true;
    },
  );
  assert.equal(mockCdp.setters, 0, "the setter never ran without an input");
});

test("R40/item 1a: an input already present waits 0 ms (the common path is unchanged)", async () => {
  const testFile = path.resolve("package.json");
  const clock = makeClock();
  const mockCdp = makeMockCdp({ absentDescribes: 0 });
  const res = await attachFiles(mockCdp, "sess-r40-present", geminiAdapter, [testFile], {
    sleep: clock.sleep,
    now: clock.nowFn,
    attachmentVerifyTimeoutMs: 1000,
    attachmentInputWaitMs: 10000,
    attachmentInputPollIntervalMs: 500,
  });
  assert.deepEqual(res.attached, [testFile]);
  assert.equal(res.inputWaitMs, 0);
  assert.equal(mockCdp.describes, 1, "a single census, no polling");
});

test("R40/item 1a: a frozen clock cannot spin the input wait forever (r18 regression)", async () => {
  const testFile = path.resolve("package.json");
  const mockCdp = makeMockCdp({ absentDescribes: Number.MAX_SAFE_INTEGER, queryNodeId: 0 });
  // Frozen clock + no-op sleep, exactly the r18 input-not-found mock
  // shape: the wait is bounded by poll count as well as by time, so it
  // must fail fast instead of spinning (the first version of this loop
  // was time-only and hung the full suite on that test).
  await assert.rejects(
    () => attachFiles(mockCdp, "sess-r40-frozen", geminiAdapter, [testFile], {
      sleep: async () => {},
      now: () => 0,
      attachmentVerifyTimeoutMs: 1000,
      attachmentInputWaitMs: 2000,
      attachmentInputPollIntervalMs: 500,
    }),
    (err) => err?.code === "ATTACH_UPLOAD_FAILED" && /File input element not found/.test(err.message),
  );
  // 1 initial census + at most ceil(2000/500)=4 polls, then the old
  // path fails — never an unbounded spin.
  assert.ok(mockCdp.describes <= 5, `expected a bounded census count, describes=${mockCdp.describes}`);
  assert.equal(mockCdp.setters, 0, "the setter never ran without an input");
});
