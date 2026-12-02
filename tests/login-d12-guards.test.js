import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { writeProviderStop } from "../src/broker/provider-stop-store.js";

const off = { loggedIn: false, offOrigin: true, title: "Sign in", origin: "https://auth.openai.com" };
const stop = { provider: "chatgpt", triggerTurnId: "fixture", reason: "provider_rate_limited", detectedAt: "2026-12-02T00:00:00Z" };
const result = (value) => ({ result: { value } });
async function fixture(t, { probe = () => result(off), form = () => result({ hasForm: false }), onSleep, recover = true } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-d12-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  let time = 0, polls = 0;
  const calls = [];
  const cdp = { async send(method, params = {}) {
    calls.push(method);
    if (method !== "Runtime.evaluate") return {};
    if (params.expression.includes("wfa-signin-form-check")) return form(params.expression, home);
    return probe(++polls, home);
  }, close() { calls.push("disconnect"); } };
  const sink = { write() {} };
  const outcome = await runCdpCommand(["login", "--provider", "chatgpt", "--timeout", "150", ...(recover ? ["--recover-off-origin"] : [])], {
    home, stdout: sink, stderr: sink, recoverBrowser: async () => ({ action: "ADOPT", chrome: { port: 9222 } }),
    connectCdp: async () => cdp, driver: { openTab: async () => ({ targetId: "t", sessionId: "s" }) },
    now: () => time, sleep: async () => { time += 50000; await onSleep?.(home); }, pollIntervalMs: 1,
  });
  return { outcome, calls, polls };
}
function noMutation(r) {
  assert.ok(!r.calls.includes("Page.navigate"));
  assert.ok(!r.calls.includes("Browser.close"));
}

test("D12 visible challenge or rate-limit title stops login before recovery", async (t) => {
  for (const title of ["Just a moment", "CAPTCHA", "Too many requests"]) {
    const r = await fixture(t, { probe: () => result({ ...off, title }) });
    assert.equal(r.outcome.error?.code, "LOGIN_INTERVENTION_REQUIRED");
    assert.equal(r.polls, 1);
    noMutation(r);
  }
});

test("D12 stop published during login sleep prevents another page probe", async (t) => {
  const r = await fixture(t, { onSleep: (home) => writeProviderStop(home, stop) });
  assert.equal(r.outcome.error?.code, "PROVIDER_RESTRICTION_HALT");
  assert.equal(r.polls, 1);
  noMutation(r);
});

test("D12 stop published during login or form probe prevents navigation and browser close", async (t) => {
  const loggedIn = await fixture(t, { probe: async (_, home) => { await writeProviderStop(home, stop); return result({ loggedIn: true, title: "ChatGPT" }); } });
  assert.equal(loggedIn.outcome.error?.code, "PROVIDER_RESTRICTION_HALT");
  noMutation(loggedIn);
  const duringSettle = await fixture(t, { probe: () => result({ loggedIn: true, title: "ChatGPT" }), onSleep: (home) => writeProviderStop(home, stop) });
  assert.equal(duringSettle.outcome.error?.code, "PROVIDER_RESTRICTION_HALT");
  noMutation(duringSettle);
  const duringForm = await fixture(t, { form: async (_, home) => { await writeProviderStop(home, stop); return result({ hasForm: false }); } });
  assert.equal(duringForm.outcome.error?.code, "PROVIDER_RESTRICTION_HALT");
  noMutation(duringForm);
});

test("D12 email/username forms and selector failures cannot authorize recovery", async (t) => {
  for (const selector of ['input[type="email"]', 'input[autocomplete="username"]', 'input[name="username" i]', null]) {
    const r = await fixture(t, { form: (expr) => {
      const document = { body: { innerText: "Sign in" }, querySelector(s) { if (selector === null) throw new Error("probe failed"); return s === selector ? {} : null; } };
      try { return result(new Function("document", `return (${expr})`)(document)); }
      catch { return { exceptionDetails: {} }; }
    } });
    assert.equal(r.outcome.result?.status, "timeout");
    noMutation(r);
  }
});

test("D12 exception-bearing login and form responses cannot authorize mutation", async (t) => {
  const badForm = await fixture(t, { form: () => ({ ...result({ hasForm: false }), exceptionDetails: {} }) });
  noMutation(badForm);
  const badLogin = await fixture(t, { probe: () => ({ ...result({ loggedIn: true, title: "ChatGPT" }), exceptionDetails: {} }) });
  assert.equal(badLogin.outcome.result?.status, "timeout");
  noMutation(badLogin);
});

test("D12 default remains passive and explicit non-form recovery remains bounded", async (t) => {
  const passive = await fixture(t, { recover: false });
  noMutation(passive);
  const active = await fixture(t);
  assert.equal(active.outcome.result?.status, "timeout");
  assert.equal(active.calls.filter(m => m === "Page.navigate").length, 2);
});
