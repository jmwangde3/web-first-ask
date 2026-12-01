import test from "node:test";
import assert from "node:assert/strict";
import { waitForEditor, classifyRunError } from "../src/browser/driver.js";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import { restrictionSummary, isFailClosedReason } from "../src/engines/cdp-engine.js";
import { PROVIDER_RESTRICTION_REASONS } from "../src/constants.js";

// ---------------------------------------------------------------------------
// Round 75: login-wall fast-fail inside waitForEditor. The engine's
// loggedOut check (cdp-engine.js) only runs after the editor is found,
// so on a logged-out page waitForEditor burned the whole hardTimeoutMs
// (900 s, round-74 report §4.2) and failed EDITOR_NOT_FOUND — the
// loggedOut check was never reached. The loop now reuses the adapter's
// own loggedOut computation (its buildReadStateJs expression) on a
// settled page, 2 consecutive polls, armed only after loginSettleMs
// (default 2000 ms) so a slow-mounting editor never false-positives.
// Precedence: challenge > restriction > limits > login. login_required
// is deliberately NOT in the F14 restriction family and NOT a
// fail-closed reason — it surfaces as needs_human / login_required,
// the same shape as the engine's upfront loggedOut check.
// ---------------------------------------------------------------------------

function virtualClock() {
  let virtualTime = 0;
  return {
    now: () => virtualTime,
    sleep: async (ms) => {
      virtualTime += ms;
    },
    time: () => virtualTime,
  };
}

// Mock CDP answering both Runtime.evaluate expressions waitForEditor
// uses: the poll expression (found/title/url/hasPassword/bodyLength)
// and the adapter's buildReadStateJs expression (a JSON string carrying
// loggedOut). Told apart by the expression text — the poll expression
// never mentions loggedOut.
function loginWallCdp({
  title = "ChatGPT",
  url = "https://chatgpt.com/",
  bodyLength = 120,
  foundAtCall = Infinity,
  loggedOutFn = () => true,
  pollHasPassword = false,
  pollTitle = null,
  pollUrl = null,
} = {}) {
  let pollCalls = 0;
  let stateCalls = 0;
  return {
    pollCalls: () => pollCalls,
    stateCalls: () => stateCalls,
    send: async (method, params) => {
      if (method === "Runtime.evaluate") {
        const expression = String(params?.expression ?? "");
        if (expression.includes("loggedOut")) {
          stateCalls += 1;
          return {
            result: {
              value: JSON.stringify({
                userTurns: 0,
                answerTurns: 0,
                answerText: "",
                answerActionsVisible: null,
                stopVisible: false,
                editorEmpty: null,
                title,
                hasChallenge: false,
                loggedOut: loggedOutFn(stateCalls),
                hasProseMirror: false,
                hasMobileComposer: true,
                signedIn: false,
                signedOut: true,
                pageError: null,
              }),
            },
          };
        }
        pollCalls += 1;
        return {
          result: {
            value: {
              found: pollCalls >= foundAtCall,
              title: pollTitle ?? title,
              url: pollUrl ?? url,
              hasPassword: pollHasPassword,
              bodyLength,
              emptyBody: bodyLength === 0,
            },
          },
        };
      }
      return {};
    },
  };
}

test("r75 login wall: a logged-out page fast-fails with LOGIN_REQUIRED in seconds, not 900 s", async () => {
  const mockCdp = loginWallCdp();
  const clock = virtualClock();
  await assert.rejects(
    waitForEditor(mockCdp, "session-1", chatgptAdapter, {
      timeoutMs: 900000,
      pollIntervalMs: 200,
      now: clock.now,
      sleep: clock.sleep,
    }),
    (err) => {
      assert.equal(err.code, "LOGIN_REQUIRED");
      assert.equal(err.title, "ChatGPT");
      assert.equal(err.details?.loggedOut, true);
      assert.equal(err.details?.adapter, "chatgpt");
      assert.equal(err.details?.bodyLength, 120);
      return true;
    },
  );
  // Settled at 2000 ms + 2 consecutive loggedOut polls — ~2.2 s, far
  // below the 900 s the round-74 bare-prompt turn burned.
  assert.equal(clock.time(), 2200);
  assert.equal(mockCdp.pollCalls(), 12);
  // The login probe only runs after the settle gate, twice for the
  // 2-poll threshold — never on the early polls.
  assert.equal(mockCdp.stateCalls(), 2);
});

test("r75 login wall: a logged-in page finds the editor and never runs the login probe", async () => {
  const mockCdp = loginWallCdp({ foundAtCall: 1 });
  const ok = await waitForEditor(mockCdp, "session-1", chatgptAdapter, {
    timeoutMs: 900000,
    pollIntervalMs: 200,
    sleep: async () => {},
  });
  assert.equal(ok, true);
  assert.equal(mockCdp.stateCalls(), 0);
  assert.equal(mockCdp.pollCalls(), 1);
});

test("r75 login wall: a slow-mounting editor does not false-positive on one transient loggedOut reading", async () => {
  // The editor appears at the poll right after the first loggedOut
  // probe (t=2200) — the single counter=1 reading must not fire, and
  // the editor appearing wins the turn.
  const mockCdp = loginWallCdp({ foundAtCall: 12 });
  const clock = virtualClock();
  const ok = await waitForEditor(mockCdp, "session-1", chatgptAdapter, {
    timeoutMs: 900000,
    pollIntervalMs: 200,
    now: clock.now,
    sleep: clock.sleep,
  });
  assert.equal(ok, true);
  assert.equal(mockCdp.stateCalls(), 1);
  assert.equal(mockCdp.pollCalls(), 12);
});

test("r75 login wall: a challenge page still fast-fails as HUMAN_VERIFICATION_REQUIRED, login probe never runs", async () => {
  const mockCdp = loginWallCdp({ pollHasPassword: true });
  const clock = virtualClock();
  await assert.rejects(
    waitForEditor(mockCdp, "session-1", chatgptAdapter, {
      timeoutMs: 900000,
      pollIntervalMs: 200,
      now: clock.now,
      sleep: clock.sleep,
    }),
    (err) => {
      assert.equal(err.code, "HUMAN_VERIFICATION_REQUIRED");
      assert.equal(err.details?.parked, true);
      return true;
    },
  );
  // Challenge fires at 2 polls (~400 ms), long before the 2000 ms
  // login settle gate — the login probe never runs on a challenged page.
  assert.equal(clock.time(), 200);
  assert.equal(mockCdp.stateCalls(), 0);
});

test("r75 login wall: a limits page still fast-fails as PROVIDER_LIMITS_PAGE", async () => {
  const mockCdp = loginWallCdp({ pollTitle: "查看服务使用限制" });
  await assert.rejects(
    waitForEditor(mockCdp, "session-1", geminiAdapter, {
      timeoutMs: 900000,
      pollIntervalMs: 200,
      sleep: async () => {},
    }),
    (err) => {
      assert.equal(err.code, "PROVIDER_LIMITS_PAGE");
      assert.equal(err.details?.limitsPage, true);
      return true;
    },
  );
  assert.equal(mockCdp.stateCalls(), 0);
});

test("r75 login wall: a restriction URL still fast-fails as PROVIDER_RESTRICTED", async () => {
  const mockCdp = loginWallCdp({ pollUrl: "https://myaccount.google.com/restrictions/280" });
  await assert.rejects(
    waitForEditor(mockCdp, "session-1", geminiAdapter, {
      timeoutMs: 900000,
      pollIntervalMs: 200,
      sleep: async () => {},
    }),
    (err) => {
      assert.equal(err.code, "PROVIDER_RESTRICTED");
      assert.equal(err.details?.signal, "account_restriction");
      return true;
    },
  );
  assert.equal(mockCdp.stateCalls(), 0);
});

test("r75 login wall: LOGIN_REQUIRED classifies as needs_human, is not a restriction, is not fail-closed", () => {
  const error = Object.assign(new Error("Login required for chatgpt"), { code: "LOGIN_REQUIRED" });
  const classified = classifyRunError(error);
  assert.equal(classified.state, "needs_human");
  assert.equal(classified.code, "LOGIN_REQUIRED");

  assert.equal(
    restrictionSummary({ provider: "chatgpt", reason: "login_required", evidence: { title: "ChatGPT", url: "https://chatgpt.com/" } }),
    null,
  );
  assert.equal(PROVIDER_RESTRICTION_REASONS.has("login_required"), false);
  assert.equal(isFailClosedReason("login_required"), false);
  assert.equal(isFailClosedReason("LOGIN_REQUIRED"), false);
});

test("r75 login wall: a flapping loggedOut signal still reports LOGIN_REQUIRED at the timeout backstop", async () => {
  // loggedOut alternates true/false per probe, so the in-loop counter
  // never reaches 2 — but the last settled reading is loggedOut, so
  // the timeout path reports the login wall instead of EDITOR_NOT_FOUND.
  const mockCdp = loginWallCdp({ loggedOutFn: (n) => n % 2 === 1 });
  const clock = virtualClock();
  await assert.rejects(
    waitForEditor(mockCdp, "session-1", chatgptAdapter, {
      timeoutMs: 2600,
      pollIntervalMs: 200,
      now: clock.now,
      sleep: clock.sleep,
    }),
    (err) => {
      assert.equal(err.code, "LOGIN_REQUIRED");
      assert.equal(err.details?.loggedOut, true);
      return true;
    },
  );
  assert.equal(clock.time(), 2600);
  assert.equal(mockCdp.stateCalls(), 3);
});

test("r75 login wall: an adapter without buildReadStateJs keeps the old behaviour (EDITOR_NOT_FOUND)", async () => {
  const legacyAdapter = { id: "legacy", editorSelector: "div.foo" };
  const mockCdp = loginWallCdp();
  const clock = virtualClock();
  await assert.rejects(
    waitForEditor(mockCdp, "session-1", legacyAdapter, {
      timeoutMs: 3000,
      pollIntervalMs: 200,
      now: clock.now,
      sleep: clock.sleep,
    }),
    (err) => {
      assert.equal(err.code, "EDITOR_NOT_FOUND");
      return true;
    },
  );
  // The settle gate passed, but there is no adapter expression to probe.
  assert.equal(mockCdp.stateCalls(), 0);
});
