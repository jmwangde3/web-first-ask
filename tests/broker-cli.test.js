import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runBrokerCommand, installPipeGuard } from "../src/broker/cli.js";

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

test("1. status when nothing runs -> broker: not running, code 0", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();

  const res = await runBrokerCommand(["status"], {
    stdout,
    stderr,
    discoverBroker: async () => null,
  });

  assert.equal(res.code, 0);
  assert.equal(stdout.output, "broker: not running\n");
});

test("2. status --json with an injected live broker -> prints the /status body", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();

  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };
  const mockStatusBody = {
    instanceId: "inst-123",
    pid: 9999,
    port: 5050,
    mode: "tray",
    startedAt: "2026-11-23T00:00:00.000Z",
    chrome: { pid: 8888, port: 9222 },
  };

  const res = await runBrokerCommand(["status", "--json"], {
    stdout,
    stderr,
    discoverBroker: async () => mockRecord,
    getStatus: async () => ({ status: 200, json: mockStatusBody }),
  });

  assert.equal(res.code, 0);
  const parsed = JSON.parse(stdout.output);
  assert.deepEqual(parsed, mockStatusBody);
});

test("3. stop success -> prints broker stopping; unreachable -> code 1 and no broker.json deletion", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();

  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };

  let shutdownCalled = false;
  const resSuccess = await runBrokerCommand(["stop"], {
    stdout,
    stderr,
    discoverBroker: async () => mockRecord,
    request: async (rec, method, route) => {
      assert.equal(method, "POST");
      assert.equal(route, "/shutdown");
      shutdownCalled = true;
      return { status: 200, json: { ok: true } };
    },
  });
  assert.equal(resSuccess.code, 0);
  assert.equal(shutdownCalled, true);
  assert.equal(stdout.output, "broker stopping\n");

  stdout.clear();
  stderr.clear();
  let clearBrokerCalled = false;
  const resFail = await runBrokerCommand(["stop"], {
    stdout,
    stderr,
    discoverBroker: async () => mockRecord,
    request: async () => {
      const err = new Error("ECONNREFUSED");
      err.code = "BROKER_UNREACHABLE";
      throw err;
    },
    clearBrokerRecord: async () => {
      clearBrokerCalled = true;
    },
  });
  assert.equal(resFail.code, 1);
  assert.equal(clearBrokerCalled, false, "Must not delete broker.json when broker is unreachable");
  assert.match(stderr.output, /BROKER_UNREACHABLE/);
});

test("4. turns --state rejects an unknown state with INVALID_ARGUMENT on stderr, code 1", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();

  const res = await runBrokerCommand(["turns", "--state", "bogus_state"], {
    stdout,
    stderr,
  });

  assert.equal(res.code, 1);
  assert.match(stderr.output, /INVALID_ARGUMENT/);
});

test("5. wait returns the terminal text, and needs_human exits 1", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };

  const resCompleted = await runBrokerCommand(["wait", "turn-1"], {
    stdout,
    stderr,
    discoverBroker: async () => mockRecord,
    getTurn: async () => ({
      status: 200,
      json: { id: "turn-1", state: "completed", text: "Answer text" },
    }),
  });
  assert.equal(resCompleted.code, 0);
  assert.equal(stdout.output, "Answer text\n");

  stdout.clear();
  stderr.clear();
  const resNeedsHuman = await runBrokerCommand(["wait", "turn-2"], {
    stdout,
    stderr,
    discoverBroker: async () => mockRecord,
    getTurn: async () => ({
      status: 200,
      json: { id: "turn-2", state: "needs_human", reason: "captcha_detected" },
    }),
  });
  assert.equal(resNeedsHuman.code, 1);
  assert.match(stderr.output, /needs_human/);
});

test("6. unknown subcommand -> code 2", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();

  const res = await runBrokerCommand(["unknown_cmd"], {
    stdout,
    stderr,
  });

  assert.equal(res.code, 2);
  assert.match(stderr.output, /UNKNOWN_COMMAND/);
});

test("7. start --detach spawns with log in <home>/logs, stdio[1] === stdio[2], detached === true", async () => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "wfa-broker-cli-test-"));
  const stdout = createMockStream();
  const stderr = createMockStream();

  let capturedSpawn = null;
  let discoverCalls = 0;
  const mockRecord = { host: "127.0.0.1", port: 5050, pid: 1234, token: "tok" };

  try {
    const res = await runBrokerCommand(["start", "--detach", "--mode", "visible"], {
      home: tmpHome,
      stdout,
      stderr,
      discoverBroker: async () => {
        discoverCalls++;
        return discoverCalls >= 2 ? mockRecord : null;
      },
      spawn: (command, args, options) => {
        capturedSpawn = { command, args, options };
        return {
          unref: () => {},
        };
      },
      sleep: async () => {},
    });

    assert.equal(res.code, 0);
    assert.ok(capturedSpawn, "spawn must be called");
    assert.equal(capturedSpawn.options.detached, true, "detached === true");
    assert.equal(capturedSpawn.options.stdio[0], "ignore");
    assert.equal(capturedSpawn.options.stdio[1], capturedSpawn.options.stdio[2], "stdio[1] === stdio[2]");

    const logsDir = path.join(tmpHome, "logs");
    const logFiles = await readdir(logsDir);
    assert.ok(logFiles.length >= 1, "Log file must exist under <home>/logs");
    assert.match(logFiles[0], /^broker-.*\.log$/);
  } finally {
    await rm(tmpHome, { recursive: true, force: true });
  }
});

test("8. wait prints (prompt was already sent; do not resend) when sendCommittedAt is set", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };

  const res = await runBrokerCommand(["wait", "turn-cancelled"], {
    stdout,
    stderr,
    discoverBroker: async () => mockRecord,
    getTurn: async () => ({
      status: 200,
      json: {
        id: "turn-cancelled",
        state: "failed",
        reason: "cancelled",
        sendCommittedAt: 1700000000000,
      },
    }),
  });

  assert.equal(res.code, 1);
  assert.match(stderr.output, /\(prompt was already sent; do not resend\)/);
});

test("9. ask without --wait returns turn ID and exit 0", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };

  let createdPayload = null;
  const res = await runBrokerCommand(["ask", "--provider", "chatgpt", "--prompt", "Hello world"], {
    stdout,
    stderr,
    ensureBroker: async () => mockRecord,
    createTurn: async (rec, payload) => {
      createdPayload = payload;
      return { status: 202, json: { id: "turn-abc", state: "accepted" } };
    },
  });

  assert.equal(res.code, 0);
  assert.equal(stdout.output, "turn turn-abc\n");
  assert.equal(createdPayload.provider, "chatgpt");
  assert.equal(createdPayload.prompt, "Hello world");
  assert.equal(createdPayload.conversationId, undefined, "omitting --conversation-id preserves anonymous turns");
  assert.equal(typeof createdPayload.requestId, "string");
  assert.ok(createdPayload.requestId.length > 0);
});

test("10. ask without --wait and --json returns json object and exit 0", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };

  const res = await runBrokerCommand(["ask", "--provider", "gemini", "--prompt", "Hello", "--json"], {
    stdout,
    stderr,
    ensureBroker: async () => mockRecord,
    createTurn: async () => ({ status: 202, json: { id: "turn-xyz", state: "accepted" } }),
  });

  assert.equal(res.code, 0);
  const parsed = JSON.parse(stdout.output);
  assert.deepEqual(parsed, { id: "turn-xyz", state: "accepted" });
});

test("11. ask with --wait polls until completed, prints answer, and exit 0", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };

  let pollCount = 0;
  const res = await runBrokerCommand(["ask", "--provider", "chatgpt", "--prompt", "Explain quantum computing", "--wait"], {
    stdout,
    stderr,
    ensureBroker: async () => mockRecord,
    createTurn: async () => ({ status: 202, json: { id: "turn-wait-1", state: "accepted" } }),
    getTurn: async (rec, id) => {
      pollCount++;
      if (pollCount === 1) {
        return { status: 200, json: { id, state: "running" } };
      }
      return { status: 200, json: { id, state: "completed", text: "Quantum computing is..." } };
    },
    sleep: async () => {},
  });

  assert.equal(res.code, 0);
  assert.equal(stdout.output, "Quantum computing is...\n");
  assert.ok(pollCount >= 2);
});

test("12. ask with --wait on failed turn with sendCommittedAt prints warning and exit 1", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };

  const res = await runBrokerCommand(["ask", "--provider", "chatgpt", "--prompt", "Write code", "--wait"], {
    stdout,
    stderr,
    ensureBroker: async () => mockRecord,
    createTurn: async () => ({ status: 202, json: { id: "turn-wait-fail", state: "accepted" } }),
    getTurn: async (rec, id) => ({
      status: 200,
      json: {
        id,
        state: "failed",
        reason: "cancelled",
        sendCommittedAt: 1700000000000,
      },
    }),
  });

  assert.equal(res.code, 1);
  assert.match(stderr.output, /\(prompt was already sent; do not resend\)/);
});

test("13. ask missing provider or prompt returns exit 2 with INVALID_ARGUMENT", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();

  const res1 = await runBrokerCommand(["ask", "--prompt", "Hello"], { stdout, stderr });
  assert.equal(res1.code, 2);
  assert.match(stderr.output, /INVALID_ARGUMENT/);

  stdout.clear();
  stderr.clear();
  const res2 = await runBrokerCommand(["ask", "--provider", "invalid", "--prompt", "Hello"], { stdout, stderr });
  assert.equal(res2.code, 2);
  assert.match(stderr.output, /INVALID_ARGUMENT/);

  stdout.clear();
  stderr.clear();
  const res3 = await runBrokerCommand(["ask", "--provider", "chatgpt"], {
    stdout,
    stderr,
    stdin: { isTTY: true },
  });
  assert.equal(res3.code, 2);
  assert.match(stderr.output, /INVALID_ARGUMENT/);

  stdout.clear();
  stderr.clear();
  const res4 = await runBrokerCommand(["ask", "--provider", "chatgpt", "--prompt", "Hi", "--mode", "bad"], { stdout, stderr });
  assert.equal(res4.code, 2);
  assert.match(stderr.output, /INVALID_ARGUMENT/);
});

test("14. status prints port from record when /status body omits it", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();

  const mockRecord = { host: "127.0.0.1", port: 5151, token: "test-token" };
  const mockStatusBodyWithoutPort = {
    instanceId: "inst-456",
    pid: 1234,
    mode: "tray",
    startedAt: "2026-11-23T00:00:00.000Z",
  };

  const res = await runBrokerCommand(["status"], {
    stdout,
    stderr,
    discoverBroker: async () => mockRecord,
    getStatus: async () => ({ status: 200, json: mockStatusBodyWithoutPort }),
  });

  assert.equal(res.code, 0);
  assert.match(stdout.output, /port: 5151/);
});

test("15. start returns { code: 0 } when serverInstance.closed resolves", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();

  let resolveClosed;
  const closedPromise = new Promise((resolve) => { resolveClosed = resolve; });

  const mockInstance = {
    instanceId: "inst-test",
    port: 5252,
    token: "tok",
    url: "http://127.0.0.1:5252",
    closed: closedPromise,
    close: async () => resolveClosed(),
  };

  const startPromise = runBrokerCommand(["start"], {
    stdout,
    stderr,
    discoverBroker: async () => null,
    startBroker: async () => mockInstance,
    createCdpRunner: () => ({}),
  });

  resolveClosed();

  const res = await startPromise;
  assert.equal(res.code, 0);
});

test("16. ask with HTTP 409 previously_submitted_uncertain prints error, status, and hint to stderr and exits 1", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };

  const res = await runBrokerCommand(["ask", "--provider", "chatgpt", "--prompt", "test prompt"], {
    stdout,
    stderr,
    ensureBroker: async () => mockRecord,
    createTurn: async () => ({
      status: 409,
      json: {
        error: "previously_submitted_uncertain",
        orphan: { turnId: "turn-orphan-409", submittedAt: "2026-11-23T09:00:00.000Z" },
        hint: "This prompt was submitted by a broker that died before reporting a result. Inspect the provider tab before resending.",
      },
    }),
  });

  assert.equal(res.code, 1);
  assert.match(stderr.output, /wfa: PREVIOUSLY_SUBMITTED_UNCERTAIN: HTTP 409; This prompt was submitted by a broker that died before reporting a result/);
  assert.doesNotMatch(stderr.output, /BROKER_ERROR/);
  assert.equal(stdout.output, "");
});

test("17. ask with HTTP 500 without error prints BROKER_ERROR: HTTP 500 and exits 1", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };

  const res = await runBrokerCommand(["ask", "--provider", "chatgpt", "--prompt", "test prompt"], {
    stdout,
    stderr,
    ensureBroker: async () => mockRecord,
    createTurn: async () => ({
      status: 500,
      json: null,
    }),
  });

  assert.equal(res.code, 1);
  assert.match(stderr.output, /wfa: BROKER_ERROR: HTTP 500/);
});

test("18. ask with HTTP 201 and valid id proceeds normally and exits 0", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };

  const res = await runBrokerCommand(["ask", "--provider", "gemini", "--prompt", "test prompt 201"], {
    stdout,
    stderr,
    ensureBroker: async () => mockRecord,
    createTurn: async () => ({
      status: 201,
      json: { id: "turn-201-success", state: "accepted" },
    }),
  });

  assert.equal(res.code, 0);
  assert.equal(stdout.output, "turn turn-201-success\n");
  assert.equal(stderr.output, "");
});

test("19. ask with HTTP 200 without turnId falls back to BROKER_ERROR and exits 1", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };

  const res = await runBrokerCommand(["ask", "--provider", "chatgpt", "--prompt", "test prompt 200 no id"], {
    stdout,
    stderr,
    ensureBroker: async () => mockRecord,
    createTurn: async () => ({
      status: 200,
      json: { someKey: "no-id-here" },
    }),
  });

  assert.equal(res.code, 1);
  assert.match(stderr.output, /wfa: BROKER_ERROR: Failed to create turn/);
});

test("20. ask with HTTP 409 and --json prints structured JSON to stdout and exits 1", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };

  const res = await runBrokerCommand(["ask", "--provider", "chatgpt", "--prompt", "test prompt", "--json"], {
    stdout,
    stderr,
    ensureBroker: async () => mockRecord,
    createTurn: async () => ({
      status: 409,
      json: {
        error: "previously_submitted_uncertain",
        orphan: { turnId: "turn-orphan-409", submittedAt: "2026-11-23T09:00:00.000Z" },
        hint: "This prompt was submitted by a broker that died before reporting a result. Inspect the provider tab before resending.",
      },
    }),
  });

  assert.equal(res.code, 1);
  const parsed = JSON.parse(stdout.output);
  assert.equal(parsed.error, "previously_submitted_uncertain");
  assert.equal(parsed.status, 409);
  assert.equal(parsed.orphan?.turnId, "turn-orphan-409");
  assert.match(parsed.hint, /Inspect the provider tab before resending/);
  assert.equal(stderr.output, "");
});

test("21. ask forwards explicit --request-id and wait recovers after broker port change", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();
  const oldRecord = { host: "127.0.0.1", port: 5050, token: "old-tok" };
  const newRecord = { host: "127.0.0.1", port: 5051, token: "new-tok" };

  let capturedPayload = null;
  const resAsk = await runBrokerCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "Hi", "--request-id", "explicit-req-42"],
    {
      stdout,
      stderr,
      ensureBroker: async () => oldRecord,
      createTurn: async (_rec, payload) => {
        capturedPayload = payload;
        return { status: 202, json: { id: "turn-req-42", state: "accepted" } };
      },
    },
  );
  assert.equal(resAsk.code, 0);
  assert.equal(capturedPayload.requestId, "explicit-req-42");

  stdout.clear();
  stderr.clear();
  let discoverCount = 0;
  let getCalls = 0;
  const resWait = await runBrokerCommand(["wait", "turn-req-42"], {
    stdout,
    stderr,
    discoverBroker: async () => {
      discoverCount++;
      return discoverCount === 1 ? oldRecord : newRecord;
    },
    getTurn: async (rec, id) => {
      getCalls++;
      if (getCalls === 1) {
        throw Object.assign(new Error("conn refused"), { code: "BROKER_UNREACHABLE" });
      }
      assert.equal(rec.port, 5051);
      return { status: 200, json: { id, state: "completed", text: "recovered text" } };
    },
    sleep: async () => {},
  });
  assert.equal(resWait.code, 0);
  assert.equal(stdout.output, "recovered text\n");
});

function createEventedMockStream() {
  const emitter = new EventEmitter();
  let content = "";
  emitter.write = (chunk) => {
    content += chunk;
    return true;
  };
  Object.defineProperty(emitter, "output", { get: () => content });
  emitter.clear = () => {
    content = "";
  };
  return emitter;
}

test("EPIPE: installPipeGuard exits 0 on a closed pipe instead of crashing, rethrows other stream errors, guards a stream once", async () => {
  const stdout = createEventedMockStream();
  let exitCode = null;
  installPipeGuard({ stdout, stderr: createMockStream(), exit: (code) => { exitCode = code; } });

  stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  assert.equal(exitCode, 0);

  assert.throws(
    () => stdout.emit("error", Object.assign(new Error("write ECONNRESET"), { code: "ECONNRESET" })),
    /ECONNRESET/,
  );

  assert.equal(stdout.listenerCount("error"), 1, "installing the guard twice must not stack listeners");
  installPipeGuard({ stdout, stderr: createMockStream(), exit: () => {} });
  assert.equal(stdout.listenerCount("error"), 1);
});

test("EPIPE: runBrokerCommand wires the guard, so `broker status --json | head` exits 0 on a closed pipe", async () => {
  const stdout = createEventedMockStream();
  const stderr = createMockStream();
  let exitCode = null;

  const res = await runBrokerCommand(["status"], {
    stdout,
    stderr,
    discoverBroker: async () => null,
    pipeGuardExit: (code) => { exitCode = code; },
  });
  assert.equal(res.code, 0);
  assert.equal(stdout.output, "broker: not running\n");

  // Simulate the downstream `head` closing the pipe after the first lines.
  stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  assert.equal(exitCode, 0, "closed pipe must exit 0, not throw");
});

test("D3 (fix round 6): broker ask --file forwards the attachment to createTurn", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-broker-ask-file-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const absFile = path.join(dir, "probe.zip");
  await writeFile(absFile, "fake-zip");

  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };
  let createdPayload = null;

  const res = await runBrokerCommand(
    ["ask", "--provider", "gemini", "--prompt", "read attachment", "--file", absFile],
    {
      stdout,
      stderr,
      ensureBroker: async () => mockRecord,
      createTurn: async (rec, payload) => {
        createdPayload = payload;
        return { status: 202, json: { id: "turn-file-1", state: "accepted" } };
      },
    },
  );

  assert.equal(res.code, 0);
  assert.deepEqual(createdPayload.files, [absFile]);
});

test("D3 r3: broker ask --file forwards an image classified into expanded.images", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-broker-ask-image-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const image = path.join(dir, "probe.png");
  await writeFile(image, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

  const stdout = createMockStream();
  const stderr = createMockStream();
  let createdPayload = null;
  const res = await runBrokerCommand(
    ["ask", "--provider", "gemini", "--prompt", "inspect the attached image", "--file", image],
    {
      stdout,
      stderr,
      ensureBroker: async () => ({ host: "127.0.0.1", port: 5050, token: "test-token" }),
      createTurn: async (_record, payload) => {
        createdPayload = payload;
        return { status: 202, json: { id: "turn-image-1", state: "accepted" } };
      },
    },
  );

  assert.equal(res.code, 0);
  assert.deepEqual(createdPayload.files, [image]);
});

test("D3 (fix round 6): broker ask --file is repeatable and keeps order", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-broker-ask-file-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const first = path.join(dir, "a.txt");
  const second = path.join(dir, "b.txt");
  await writeFile(first, "a");
  await writeFile(second, "b");

  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };
  let createdPayload = null;

  const res = await runBrokerCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "read both", "--file", first, "--file", second],
    {
      stdout,
      stderr,
      ensureBroker: async () => mockRecord,
      createTurn: async (rec, payload) => {
        createdPayload = payload;
        return { status: 202, json: { id: "turn-file-2", state: "accepted" } };
      },
    },
  );

  assert.equal(res.code, 0);
  assert.deepEqual(createdPayload.files, [first, second]);
});

test("D3 (fix round 6): broker ask --file resolves a relative path against the cwd, like cdp ask", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-broker-ask-file-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const absFile = path.join(dir, "rel.txt");
  await writeFile(absFile, "rel");
  const relative = path.relative(process.cwd(), absFile);

  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };
  let createdPayload = null;

  const res = await runBrokerCommand(
    ["ask", "--provider", "chatgpt", "--prompt", "read it", "--file", relative],
    {
      stdout,
      stderr,
      ensureBroker: async () => mockRecord,
      createTurn: async (rec, payload) => {
        createdPayload = payload;
        return { status: 202, json: { id: "turn-file-3", state: "accepted" } };
      },
    },
  );

  assert.equal(res.code, 0);
  assert.deepEqual(createdPayload.files, [absFile]);
});

test("D3 (fix round 6): broker ask --file with a missing path fails before createTurn", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-broker-ask-file-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const missing = path.join(dir, "does-not-exist.zip");

  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };
  let createTurnCalled = false;

  const res = await runBrokerCommand(
    ["ask", "--provider", "gemini", "--prompt", "read it", "--file", missing],
    {
      stdout,
      stderr,
      ensureBroker: async () => mockRecord,
      createTurn: async () => {
        createTurnCalled = true;
        return { status: 202, json: { id: "turn-file-4", state: "accepted" } };
      },
    },
  );

  assert.equal(res.code, 2);
  assert.match(stderr.output, /ATTACHMENT_NOT_FOUND/);
  assert.equal(createTurnCalled, false);
});

test("D3 (fix round 6): broker ask --file forwards 21 files and the broker 400 surfaces unchanged", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-broker-ask-file-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const files = [];
  for (let i = 0; i < 21; i += 1) {
    const file = path.join(dir, `f${i}.txt`);
    await writeFile(file, `f${i}`);
    files.push(file);
  }

  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };
  let createdPayload = null;

  const res = await runBrokerCommand(
    ["ask", "--provider", "gemini", "--prompt", "read them", ...files.flatMap((f) => ["--file", f])],
    {
      stdout,
      stderr,
      ensureBroker: async () => mockRecord,
      // The real server rejects >20 files with 400 INVALID_ARGUMENT
      // (createTurn validation, covered in tests/hotfix-neon-align.test.js);
      // the CLI must not cap client-side and must surface that 400 as-is.
      createTurn: async (rec, payload) => {
        createdPayload = payload;
        return { status: 400, json: { error: "INVALID_ARGUMENT", code: "INVALID_ARGUMENT" } };
      },
    },
  );

  assert.equal(res.code, 1);
  assert.match(stderr.output, /INVALID_ARGUMENT/);
  assert.equal(createdPayload.files.length, 21);
});

test("broker ask --help documents conversation-id and rejects an empty value", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();
  const help = await runBrokerCommand(["ask", "--help"], { stdout, stderr });
  assert.equal(help.code, 0);
  assert.match(stdout.output, /--conversation-id <id>/);
  const invalid = await runBrokerCommand(["ask", "--provider", "chatgpt", "--prompt", "hello", "--conversation-id", "  "], { stdout, stderr });
  assert.equal(invalid.code, 2);
});

test("D3 (fix round 6): broker ask --help documents --file", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();

  const res = await runBrokerCommand(["ask", "--help"], { stdout, stderr });

  assert.equal(res.code, 0);
  assert.match(stdout.output, /--file <path>/);
});

test("broker ask named conversation reminds about per-turn code-task without auto-packaging", async () => {
  const stdout = createMockStream();
  const stderr = createMockStream();
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };
  let prepareCalls = 0;
  let createdPayload = null;

  const res = await runBrokerCommand([
    "ask", "--provider", "chatgpt", "--prompt", "Discuss the previous patch",
    "--conversation-id", "same-code-thread",
  ], {
    stdout,
    stderr,
    ensureBroker: async () => mockRecord,
    prepareCodeTask: async () => { prepareCalls += 1; throw new Error("must not package without --code-task"); },
    createTurn: async (_record, payload) => {
      createdPayload = payload;
      return { status: 202, json: { id: "turn-no-snapshot", state: "accepted" } };
    },
  });

  assert.equal(res.code, 0);
  assert.equal(prepareCalls, 0, "a named conversation must not trigger repository packaging");
  assert.equal(createdPayload.conversationId, "same-code-thread");
  assert.equal(createdPayload.files, undefined, "no repository archive is attached without explicit opt-in");
  assert.match(stderr.output, /no repository snapshot is attached to this turn/);
  assert.match(stderr.output, /after local HEAD changes/);
  assert.match(stderr.output, /WFA will not package or upload the repository automatically/);

  const jsonOut = createMockStream();
  const jsonErr = createMockStream();
  const jsonRes = await runBrokerCommand([
    "ask", "--provider", "chatgpt", "--prompt", "Clarify only",
    "--conversation-id", "same-code-thread", "--json",
  ], {
    stdout: jsonOut,
    stderr: jsonErr,
    ensureBroker: async () => mockRecord,
    prepareCodeTask: async () => { prepareCalls += 1; throw new Error("must not package in JSON mode either"); },
    createTurn: async () => ({ status: 202, json: { id: "turn-json-no-snapshot", state: "accepted" } }),
  });
  assert.equal(jsonRes.code, 0);
  assert.deepEqual(JSON.parse(jsonOut.output), { id: "turn-json-no-snapshot", state: "accepted" });
  assert.equal(jsonErr.output, "", "JSON mode keeps stderr free of the human reminder");
  assert.equal(prepareCalls, 0);
});

test("broker ask rebuilds a fresh code-task snapshot on each same-conversation code turn", async () => {
  const mockRecord = { host: "127.0.0.1", port: 5050, token: "test-token" };
  const heads = ["1111111111111111111111111111111111111111", "2222222222222222222222222222222222222222"];
  const prepared = [];
  const payloads = [];
  const prepareCodeTask = async () => {
    const head = heads[prepared.length];
    const archiveFile = `/tmp/wfa-snapshot-${prepared.length + 1}.txt`;
    prepared.push({ head, archiveFile });
    return {
      archiveFile,
      archiveName: archiveFile.split("/").pop(),
      format: "text",
      head,
      branch: "main",
      dirty: false,
      stats: { files: 3, textBytes: 120 },
    };
  };

  for (let i = 0; i < 2; i += 1) {
    const stdout = createMockStream();
    const stderr = createMockStream();
    const res = await runBrokerCommand([
      "ask", "--provider", "chatgpt", "--prompt", `Implement incremental fix ${i + 1}`,
      "--conversation-id", "same-code-thread", "--code-task",
    ], {
      stdout,
      stderr,
      ensureBroker: async () => mockRecord,
      prepareCodeTask,
      buildCodeTaskInstructions: ({ head }) => `snapshot-head=${head}`,
      codeTaskVerification: () => "local-agent-verification",
      createTurn: async (_record, payload) => {
        payloads.push(payload);
        return { status: 202, json: { id: `turn-code-${i + 1}`, state: "accepted" } };
      },
    });
    assert.equal(res.code, 0);
    assert.doesNotMatch(stderr.output, /code-task reminder/);
  }

  assert.equal(prepared.length, 2, "each explicit --code-task invocation creates a new snapshot");
  assert.notEqual(prepared[0].head, prepared[1].head, "the follow-up package reflects the changed HEAD");
  assert.equal(payloads.length, 2);
  assert.deepEqual(payloads.map((p) => p.conversationId), ["same-code-thread", "same-code-thread"]);
  assert.deepEqual(payloads.map((p) => p.files[0]), prepared.map((p) => p.archiveFile));
  assert.match(payloads[0].prompt, /snapshot-head=111111111111/);
  assert.match(payloads[1].prompt, /snapshot-head=222222222222/);
});
