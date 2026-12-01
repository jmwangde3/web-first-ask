import test from "node:test";
import assert from "node:assert/strict";
import { runCdpCommand } from "../src/engines/cdp-cli.js";

function createMockStream() {
  let content = "";
  return {
    write: (chunk) => {
      content += chunk;
      return true;
    },
    get output() {
      return content;
    },
    clear: () => {
      content = "";
    },
  };
}

// R34/W5: mock login deps following tests/cdp-cli.test.js. The probe
// returns `probeValue` on every Runtime.evaluate; virtual time only
// advances through the mocked sleep, so a run that fails to fail fast
// still terminates (450 polls to the 900 s deadline) instead of hanging.
function loginDeps({ probeValue, mode }) {
  let virtualTime = 0;
  let pollCount = 0;
  let sleepCalls = 0;
  let browserCloseSent = false;
  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockCdp = {
    send: async (method) => {
      if (method === "Runtime.evaluate") {
        pollCount++;
        return { result: { value: { ...probeValue } } };
      }
      if (method === "Browser.close") {
        browserCloseSent = true;
        return {};
      }
      return {};
    },
    close: () => {},
  };
  const deps = {
    stdout,
    stderr,
    recoverBrowser: async ({ mode: got }) => {
      assert.equal(got, mode);
      return { action: "ADOPT", chrome: { pid: 1, port: 9222 } };
    },
    connectCdp: async () => mockCdp,
    driver: { openTab: async () => ({ targetId: "t", sessionId: "s" }) },
    now: () => virtualTime,
    sleep: async (ms) => {
      sleepCalls++;
      virtualTime += ms + 2000;
    },
    pollIntervalMs: 2000,
  };
  return {
    deps,
    stdout,
    stderr,
    counts: () => ({ pollCount, sleepCalls, browserCloseSent, virtualTime }),
  };
}

test("R34/W5 login background + gemini logged-out probe fails fast with --json (1 poll, no sleep, default 900s timeout)", async () => {
  const { deps, stdout, counts } = loginDeps({
    mode: "background",
    probeValue: {
      loggedIn: false,
      user: null,
      title: "Google Gemini",
      signedIn: false,
      signedOut: true,
      matchedSignedIn: [],
      matchedSignedOut: ['a[href*="accounts.google.com/ServiceLogin"]'],
    },
  });

  // No --timeout: the default is 900 s. Failing fast must not burn it.
  const res = await runCdpCommand(["login", "--provider", "gemini", "--mode", "background", "--json"], deps);

  assert.equal(res.code, 1);
  assert.equal(res.result.status, "logged_out");
  assert.deepEqual(JSON.parse(stdout.output), {
    status: "logged_out",
    provider: "gemini",
    title: "Google Gemini",
    message: "登录已登出：登录需要可见窗口，请用 --mode visible 人工登录（background 模式无法恢复登录态）",
  });
  assert.match(res.result.message, /可见窗口/);
  assert.match(res.result.message, /--mode visible/);
  const { pollCount, sleepCalls, browserCloseSent, virtualTime } = counts();
  assert.equal(pollCount, 1, "fails on the first probe, does not poll to the deadline");
  assert.equal(sleepCalls, 0, "does not wait even one poll interval");
  assert.equal(virtualTime, 0, "no mock time elapses, far below the 900 s timeout");
  assert.equal(browserCloseSent, false, "no Browser.close on fast-fail, same as timeout");
});

test("R34/W5 login background + gemini logged-in probe does not fast-fail (exits 0)", async () => {
  const { deps, stdout, counts } = loginDeps({
    mode: "background",
    probeValue: {
      loggedIn: true,
      user: null,
      title: "Gemini",
      signedIn: true,
      signedOut: false,
      matchedSignedIn: ['button[aria-label*="Google 账号"]'],
      matchedSignedOut: [],
    },
  });

  const res = await runCdpCommand(["login", "--provider", "gemini", "--mode", "background"], deps);

  assert.equal(res.code, 0);
  assert.equal(res.result.status, "completed");
  assert.match(stdout.output, /logged in \(gemini\)/);
  // Round 67 (D20): login NEVER sends Browser.close on success, in any
  // mode — the browser is a long-lived managed resource and stays open
  // without a resident broker. The old assertion (true) encoded the
  // broker-gated close that round 67 removed from handleLogin.
  assert.equal(counts().browserCloseSent, false);
});

test("R34/W5 login background + chatgpt logged-out probe fails fast with plain message (1 poll)", async () => {
  const { deps, stdout, counts } = loginDeps({
    mode: "background",
    probeValue: {
      loggedIn: false,
      user: null,
      title: "ChatGPT",
      apiError: null,
      editor: false,
    },
  });

  const res = await runCdpCommand(["login", "--provider", "chatgpt", "--mode", "background"], deps);

  assert.equal(res.code, 1);
  assert.equal(res.result.status, "logged_out");
  assert.match(stdout.output, /可见窗口/);
  assert.match(stdout.output, /--mode visible/);
  assert.equal(counts().pollCount, 1);
  assert.equal(counts().sleepCalls, 0);
  assert.equal(counts().browserCloseSent, false);
});

test("R34/W5 login background + chatgpt probe with apiError does not fast-fail (times out)", async () => {
  const { deps, stdout, counts } = loginDeps({
    mode: "background",
    probeValue: {
      loggedIn: false,
      user: null,
      title: "ChatGPT",
      apiError: "TypeError: Failed to fetch",
      editor: false,
    },
  });

  // A failing session fetch cannot tell logged-out from network/challenge,
  // so the original poll-until-timeout flow must run instead.
  const res = await runCdpCommand(["login", "--provider", "chatgpt", "--mode", "background", "--timeout", "1"], deps);

  assert.equal(res.code, 1);
  assert.equal(res.result.status, "timeout");
  assert.match(stdout.output, /login not detected within 1s/);
  assert.doesNotMatch(stdout.output, /可见窗口/);
  assert.equal(counts().browserCloseSent, false);
});

test("R34/W5 login visible + gemini logged-out probe does not fast-fail (times out, human can still log in)", async () => {
  const { deps, stdout } = loginDeps({
    mode: "visible",
    probeValue: {
      loggedIn: false,
      user: null,
      title: "Google Gemini",
      signedIn: false,
      signedOut: true,
      matchedSignedIn: [],
      matchedSignedOut: ['a[href*="accounts.google.com/ServiceLogin"]'],
    },
  });

  const res = await runCdpCommand(["login", "--provider", "gemini", "--mode", "visible", "--timeout", "1"], deps);

  assert.equal(res.code, 1);
  assert.equal(res.result.status, "timeout");
  assert.match(stdout.output, /login not detected within 1s/);
  assert.doesNotMatch(stdout.output, /可见窗口/);
});

test("R34/W5 login background + gemini ambiguous probe (signedIn and signedOut) does not fast-fail (times out)", async () => {
  const { deps, stdout } = loginDeps({
    mode: "background",
    probeValue: {
      loggedIn: false,
      user: null,
      title: "Gemini Sign in",
      signedIn: true,
      signedOut: true,
      matchedSignedIn: ['button[aria-label*="Google 账号"]'],
      matchedSignedOut: ['a[href*="accounts.google.com/ServiceLogin"]'],
    },
  });

  const res = await runCdpCommand(["login", "--provider", "gemini", "--mode", "background", "--timeout", "1"], deps);

  assert.equal(res.code, 1);
  assert.equal(res.result.status, "timeout");
  assert.match(stdout.output, /login not detected within 1s/);
  assert.doesNotMatch(stdout.output, /可见窗口/);
});

test("R34/W5 login background + claude logged-out probe fails fast (1 poll)", async () => {
  const { deps, stdout, counts } = loginDeps({
    mode: "background",
    probeValue: {
      loggedIn: false,
      user: null,
      title: "Claude",
      signedIn: false,
      signedOut: true,
      matchedSignedIn: [],
      matchedSignedOut: ['a[href*="/login"]'],
    },
  });

  const res = await runCdpCommand(["login", "--provider", "claude", "--mode", "background"], deps);

  assert.equal(res.code, 1);
  assert.equal(res.result.status, "logged_out");
  assert.match(stdout.output, /可见窗口/);
  assert.match(stdout.output, /--mode visible/);
  assert.equal(counts().pollCount, 1);
  assert.equal(counts().sleepCalls, 0);
});
