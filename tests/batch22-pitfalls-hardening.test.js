import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import * as claudeAdapter from "../src/browser/adapters/claude.js";
import { humanClickAt, submitTurn } from "../src/browser/driver.js";
import { runCdpCommand } from "../src/engines/cdp-cli.js";
import { startBroker } from "../src/broker/server.js";

function createMockStream() {
  let buf = "";
  return { write(s) { buf += String(s); }, get output() { return buf; } };
}

test("#18 & #19: fan-out derives per-provider request-id and preserves safeToResend/submissionState on failure", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-p32-fanout-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seenReqIds = [];
  const stdout = createMockStream();
  const res = await runCdpCommand(
    ["ask", "--providers", "chatgpt,gemini", "--request-id", "req-parent-1", "--prompt", "hi", "--artifact-dir", dir, "--json"],
    {
      home: dir,
      stdout,
      stderr: createMockStream(),
      ensureBroker: async () => ({ host: "127.0.0.1", port: 9999, token: "t" }),
      createTurn: async (_rec, body) => {
        seenReqIds.push(body.requestId);
        if (body.provider === "gemini") {
          const err = new Error("broker lost");
          err.code = "BROKER_UNREACHABLE";
          err.safeToResend = false;
          err.submissionState = "committed";
          err.sendCommittedAt = 123456;
          throw err;
        }
        return { status: 202, json: { id: "turn-cg", state: "running" } };
      },
      waitForTurn: async () => ({ id: "turn-cg", provider: "chatgpt", state: "completed", text: "ok" }),
    },
  );
  assert.equal(res.code, 1);
  assert.deepEqual(seenReqIds.sort(), ["req-parent-1:chatgpt", "req-parent-1:gemini"]);
  const out = JSON.parse(stdout.output);
  assert.equal(out.providers.chatgpt.ok, true);
  assert.equal(out.providers.gemini.ok, false);
  assert.equal(out.providers.gemini.safeToResend, false);
  assert.equal(out.providers.gemini.submissionState, "committed");
  assert.equal(out.providers.gemini.sendCommittedAt, 123456);
  assert.equal(out.providers.gemini.retryCommand, undefined);
  const gemArtifact = JSON.parse(await readFile(out.providers.gemini.artifactJson, "utf8"));
  assert.equal(gemArtifact.safeToResend, false);
  assert.equal(gemArtifact.submissionState, "committed");
});

test("#21: broker POST /turns rejects 409 REQUEST_ID_CONFLICT when downloadDir differs", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-p32-hash-"));
  const srv = await startBroker({
    home,
    mode: "tray",
    runner: { run: async () => ({ status: "completed", text: "done" }) },
  });
  t.after(async () => {
    await srv.close();
    await rm(home, { recursive: true, force: true });
  });

  const post = async (downloadDir) => {
    const r = await fetch(`${srv.url}/turns`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-wfa-token": srv.token, connection: "close" },
      body: JSON.stringify({
        requestId: "same-id-dl",
        provider: "chatgpt",
        prompt: "make file",
        downloadDir,
      }),
    });
    return { status: r.status, json: await r.json() };
  };

  const first = await post(path.join(home, "dl-a"));
  assert.equal(first.status, 202);
  const conflict = await post(path.join(home, "dl-b"));
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error, "REQUEST_ID_CONFLICT");
});

test("#4, #11, #12: ChatGPT verify ignores hidden chips; Claude exposes buildUploadJs and buildAttachmentVerifyJs", () => {
  const hiddenChip = {
    innerText: "ten.txt",
    isConnected: true,
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
  };
  const sendBtn = { disabled: false, getAttribute: () => null, getBoundingClientRect: () => ({ width: 32, height: 32 }) };
  const cgRes = vm.runInNewContext(chatgptAdapter.buildAttachmentVerifyJs(["/tmp/ten.txt"]), {
    document: {
      querySelector: () => null,
      querySelectorAll: (sel) => (sel.includes("composer-attachment") ? [hiddenChip] : [sendBtn]),
    },
    window: { getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) },
  });
  assert.equal(cgRes.present, false);
  assert.equal(cgRes.chipCount, 0);

  assert.equal(typeof claudeAdapter.buildUploadJs, "function");
  assert.equal(typeof claudeAdapter.buildAttachmentVerifyJs, "function");
  const visibleChip = { innerText: "report(2).pdf", isConnected: true, getBoundingClientRect: () => ({ width: 120, height: 32 }) };
  const clRes = vm.runInNewContext(claudeAdapter.buildAttachmentVerifyJs(["/tmp/report.pdf"]), {
    document: {
      querySelectorAll: (sel) => (sel.includes("file-thumbnail") ? [visibleChip] : [sendBtn]),
    },
    window: { getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) },
  });
  assert.equal(clRes.present, true);
  assert.equal(clRes.chipCount, 1);
});

test("#14 & #24: humanClickAt rechecks shifted coordinates before press; submitTurn distinguishes slow vs stuck", async () => {
  const events = [];
  const cdp = {
    async send(method, params) {
      if (method === "Input.dispatchMouseEvent") events.push(params);
      return {};
    },
  };
  await humanClickAt(cdp, "s1", 100, 100, {
    sleep: async () => {},
    random: () => 0.5,
    curved: false,
    recheckPoint: async () => ({ x: 140, y: 120 }),
  });
  const pressed = events.find((e) => e.type === "mousePressed");
  assert.equal(pressed.x, 140);
  assert.equal(pressed.y, 120);

  // #24 stuck vs slow
  const makeStubCdp = (probes) => {
    let i = 0;
    return {
      async send(method) {
        if (method === "Runtime.evaluate") {
          const val = probes[Math.min(i, probes.length - 1)];
          i += 1;
          return { result: { value: val } };
        }
        return {};
      },
    };
  };
  const adapter = { id: "chatgpt", sendSelector: "button" };
  let t = 0;
  const now = () => t;
  const sleep = async (ms) => { t += ms; };

  await assert.rejects(
    () => submitTurn(makeStubCdp([{ exists: true, visible: true, disabled: true }]), "s1", adapter, { sendButtonTimeoutMs: 250, pollIntervalMs: 100, now, sleep }),
    (err) => {
      assert.equal(err.code, "SEND_BUTTON_DISABLED");
      assert.equal(err.details?.diagnosis, "stuck");
      assert.equal(err.details?.stateTransitions, 0);
      return true;
    },
  );

  t = 0;
  await assert.rejects(
    () => submitTurn(makeStubCdp([
      { exists: false, visible: false, disabled: false },
      { exists: true, visible: true, disabled: true },
    ]), "s1", adapter, { sendButtonTimeoutMs: 250, pollIntervalMs: 100, now, sleep }),
    (err) => {
      assert.equal(err.code, "SEND_BUTTON_DISABLED");
      assert.equal(err.details?.diagnosis, "slow");
      assert.equal(err.details?.stateTransitions, 1);
      return true;
    },
  );
});

test("#25 & #9: Gemini delete scrolls menuBtn into view and does not close an already-open menu", async () => {
  let scrolled = 0;
  let menuBtnClicked = 0;
  let confirmClicked = 0;
  const location = { pathname: "/app/conv-open-menu" };
  const menuBtn = {
    isConnected: true,
    closest: () => null,
    getBoundingClientRect: () => ({ width: 32, height: 32 }),
    scrollIntoView() { scrolled += 1; },
    click() { menuBtnClicked += 1; },
  };
  const delItem = {
    isConnected: true,
    innerText: "Delete",
    getBoundingClientRect: () => ({ width: 80, height: 28 }),
    click() {},
  };
  const confirmBtn = {
    isConnected: true,
    innerText: "Delete",
    getBoundingClientRect: () => ({ width: 80, height: 32 }),
    click() { confirmClicked += 1; location.pathname = "/app"; },
  };
  const dlg = {
    isConnected: true,
    innerText: "Delete chat?",
    getAttribute: () => "Delete chat",
    getBoundingClientRect: () => ({ width: 300, height: 180 }),
    querySelectorAll: () => [confirmBtn],
  };
  const menu = {
    isConnected: true,
    getBoundingClientRect: () => ({ width: 120, height: 80 }),
    querySelectorAll: () => [delItem],
  };

  const js = geminiAdapter.buildDeleteConversationJs("https://gemini.google.com/app/conv-open-menu", {
    headerWaitMs: 60, menuWaitMs: 200, menuRetryMs: 60, pollIntervalMs: 15,
  });
  const res = await vm.runInContext(js, vm.createContext({
    window: { getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) },
    document: {
      title: "Gemini",
      body: { innerText: "" },
      querySelectorAll(sel) {
        if (sel.includes("conversation actions")) return [menuBtn];
        if (sel.includes("gem-menu")) return [menu];
        if (sel.includes("dialog")) return [dlg];
        return [];
      },
    },
    location, URL, Event: class {}, setTimeout, Date, Number, String, Boolean, Array, Object,
  }));
  assert.equal(res.success, true);
  assert.equal(scrolled, 1);
  assert.equal(menuBtnClicked, 0);
  assert.equal(confirmClicked, 1);
});
