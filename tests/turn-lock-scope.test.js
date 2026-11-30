import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { acquireTurnLock } from "../src/broker/turn-lock.js";

async function withTempHome(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wfa-scope-test-"));
  try { await fn(dir); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

const opts = (conversationId) => ({ conversationId, timeoutMs: 5000, pollIntervalMs: 10 });

function runChild(home, script) {
  const moduleUrl = new URL("../src/broker/turn-lock.js", import.meta.url).href;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, moduleUrl, home], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Child failed (${code ?? signal}): ${stderr}`));
    });
  });
}

test("turn-lock: publication never renames onto an existing target (Windows rename semantics)", async (t) => {
  await withTempHome(async (home) => {
    // Model the Windows failure shape (D13): on Windows, renaming over an
    // existing file that another contender has open for reading fails with
    // EPERM (-4048). The old empty-`.lock`-placeholder + overwrite-rename
    // hit this under contention; the `.ready`-marker protocol must never
    // rename onto an existing destination, so it passes under these
    // semantics while the old code fails.
    const originalRename = fs.rename.bind(fs);
    const originalStat = fs.stat.bind(fs);
    t.mock.method(fs, "rename", async (source, destination) => {
      let destinationExists = false;
      try {
        await originalStat(destination);
        destinationExists = true;
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      if (destinationExists) {
        throw Object.assign(
          new Error(`EPERM: operation not permitted, rename '${source}' -> '${destination}'`),
          { code: "EPERM", errno: -4048, syscall: "rename", path: String(source), dest: String(destination) },
        );
      }
      return originalRename(source, destination);
    });

    let active = 0;
    let peak = 0;
    await Promise.all(Array.from({ length: 8 }, async () => {
      const lock = await acquireTurnLock(home, "chatgpt", opts("same"));
      try {
        active++;
        peak = Math.max(peak, active);
        await delay(10);
      } finally {
        active--;
        await lock.release();
      }
    }));
    assert.equal(peak, 1);
    assert.deepEqual(await readdir(path.join(home, "cdp-turn-locks-v2")), []);
  });
});

function epermError(syscall, target) {
  return Object.assign(
    new Error(`EPERM: operation not permitted, ${syscall} '${target}'`),
    { code: "EPERM", errno: -4048, syscall, path: String(target) },
  );
}

test("turn-lock: transient EPERM on lock reads is retried, not fatal (Windows delete-pending)", async (t) => {
  await withTempHome(async (home) => {
    // Model the Windows delete-pending shape (REPORT-98994776 §2): after
    // the holder's `fs.rm`, a `.lock` still listed in the directory opens
    // with EPERM instead of ENOENT until the last handle closes, and the
    // same holds for the `.ready` choosing probe. The first open of each
    // distinct claim file hits that window; a retry then sees the settled
    // state (record present, or ENOENT). Pre-fix code throws on the first
    // EPERM, so this test fails on it and passes after the fix.
    const originalReadFile = fs.readFile.bind(fs);
    const originalAccess = fs.access.bind(fs);
    const seenReads = new Set();
    const seenAccesses = new Set();
    t.mock.method(fs, "readFile", async (target, encoding) => {
      const name = String(target);
      if (name.endsWith(".lock") && !seenReads.has(name)) {
        seenReads.add(name);
        throw epermError("open", name);
      }
      return originalReadFile(target, encoding);
    });
    t.mock.method(fs, "access", async (target) => {
      const name = String(target);
      if (name.endsWith(".ready") && !seenAccesses.has(name)) {
        seenAccesses.add(name);
        throw epermError("access", name);
      }
      return originalAccess(target);
    });

    let active = 0;
    let peak = 0;
    await Promise.all(Array.from({ length: 8 }, async () => {
      const lock = await acquireTurnLock(home, "chatgpt", opts("same"));
      try {
        active++;
        peak = Math.max(peak, active);
        await delay(10);
      } finally {
        active--;
        await lock.release();
      }
    }));
    assert.equal(peak, 1);
    assert.deepEqual(await readdir(path.join(home, "cdp-turn-locks-v2")), []);
  });
});

test("turn-lock: persistent EPERM on a live lock read still throws, with bounded retries", async (t) => {
  await withTempHome(async (home) => {
    const first = await acquireTurnLock(home, "chatgpt", opts("same"));
    try {
      // A genuine permission error is NOT delete-pending: every open
      // keeps failing, so the contender must surface EPERM instead of
      // treating the live owner's lock as absent — and must do so after
      // a bounded number of retries, not after the full acquire timeout.
      const originalReadFile = fs.readFile.bind(fs);
      let lockReads = 0;
      t.mock.method(fs, "readFile", async (target, encoding) => {
        if (String(target).endsWith(".lock")) {
          lockReads++;
          throw epermError("open", target);
        }
        return originalReadFile(target, encoding);
      });
      const started = performance.now();
      await assert.rejects(
        acquireTurnLock(home, "chatgpt", { ...opts("same"), timeoutMs: 5000 }),
        { code: "EPERM" },
      );
      const elapsed = performance.now() - started;
      assert.ok(lockReads >= 2, `expected retries, saw ${lockReads} lock read(s)`);
      assert.ok(lockReads <= 20, `retries must be bounded, saw ${lockReads} lock reads`);
      assert.ok(elapsed < 2000, `genuine EPERM must fail fast, took ${elapsed} ms`);
      assert.deepEqual(await readdir(path.dirname(first.lockPath)), [path.basename(first.lockPath)]);
    } finally {
      await first.release();
    }
  });
});

test("turn-lock: persistent EPERM on the .ready probe still throws, with bounded retries", async (t) => {
  await withTempHome(async (home) => {
    // Deterministic choosing contender: a pre-planted `.lock.ready` claim
    // for the same conversation, owned by this (live) pid, so the probe
    // in readClaim is the first thing the acquirer hits.
    const key = createHash("sha256")
      .update(JSON.stringify(["chatgpt", "named", "same"])).digest("hex");
    const dir = path.join(home, "cdp-turn-locks-v2");
    await fs.mkdir(dir, { recursive: true });
    const fakeReady = path.join(dir, `${key}-${process.pid}-${randomUUID()}.lock.ready`);
    await fs.writeFile(fakeReady, "");
    const originalAccess = fs.access.bind(fs);
    let readyProbes = 0;
    t.mock.method(fs, "access", async (target) => {
      if (String(target).endsWith(".ready")) {
        readyProbes++;
        throw epermError("access", target);
      }
      return originalAccess(target);
    });
    const started = performance.now();
    await assert.rejects(
      acquireTurnLock(home, "chatgpt", { ...opts("same"), timeoutMs: 5000 }),
      { code: "EPERM" },
    );
    const elapsed = performance.now() - started;
    assert.ok(readyProbes >= 2, `expected retries, saw ${readyProbes} probe(s)`);
    assert.ok(readyProbes <= 20, `retries must be bounded, saw ${readyProbes} probes`);
    assert.ok(elapsed < 2000, `genuine EPERM must fail fast, took ${elapsed} ms`);
  });
});

test("turn-lock: simultaneous same-conversation callers are serialized", async () => {
  await withTempHome(async (home) => {
    let active = 0;
    let peak = 0;
    await Promise.all(Array.from({ length: 8 }, async () => {
      const lock = await acquireTurnLock(home, "chatgpt", opts("same"));
      try {
        active++;
        peak = Math.max(peak, active);
        await delay(10);
      } finally {
        active--;
        await lock.release();
      }
    }));
    assert.equal(peak, 1);
    assert.deepEqual(await readdir(path.join(home, "cdp-turn-locks-v2")), []);
  });
});

test("turn-lock: unrelated conversations/providers/anonymous turns never block each other", async () => {
  await withTempHome(async (home) => {
    const held = await Promise.all([
      acquireTurnLock(home, "chatgpt", opts("same")),
      acquireTurnLock(home, "chatgpt", opts("other")),
      acquireTurnLock(home, "gemini", opts("same")),
      acquireTurnLock(home, "chatgpt", { ...opts(null), turnId: "same" }),
      acquireTurnLock(home, "chatgpt", { ...opts(null), turnId: "same" }),
    ]);
    try {
      assert.equal(new Set(held.map((lock) => lock.lockPath)).size, held.length);
    } finally {
      await Promise.all(held.map((lock) => lock.release()));
    }
  });
});

test("turn-lock: elapsed TTL never permits stealing a live owner's lock; timeout cleans its ticket", async () => {
  await withTempHome(async (home) => {
    const first = await acquireTurnLock(home, "chatgpt", opts("same"));
    try {
      await assert.rejects(acquireTurnLock(home, "CHATGPT", {
        ...opts("same"), timeoutMs: 80, staleTimeoutMs: 0,
      }), { code: "CONCURRENT_TURN_BUSY" });
      assert.deepEqual(await readdir(path.dirname(first.lockPath)), [path.basename(first.lockPath)]);
    } finally {
      await first.release();
    }
    const next = await acquireTurnLock(home, "chatgpt", opts("same"));
    await first.release(); // stale release must never affect successor
    await next.release();
  });
});

test("turn-lock: cancellation while waiting cleans up only its own ticket", async () => {
  await withTempHome(async (home) => {
    const first = await acquireTurnLock(home, "chatgpt", opts("same"));
    const controller = new AbortController();
    try {
      const pending = acquireTurnLock(home, "chatgpt", { ...opts("same"), signal: controller.signal });
      const rejected = assert.rejects(pending, { code: "CANCELLED" });
      await delay(30);
      controller.abort();
      await rejected;
      assert.deepEqual(await readdir(path.dirname(first.lockPath)), [path.basename(first.lockPath)]);
    } finally {
      await first.release();
    }
  });
});

test("turn-lock: actual subprocesses recover a dead owner and never overlap", async () => {
  await withTempHome(async (home) => {
    await runChild(home, `
      const { acquireTurnLock } = await import(process.argv[1]);
      await acquireTurnLock(process.argv[2], "chatgpt", { conversationId: "same" });
      process.exit(0);
    `);
    assert.equal((await readdir(path.join(home, "cdp-turn-locks-v2"))).length, 1);
    const worker = `
      import { open, rm } from "node:fs/promises";
      import path from "node:path";
      import { setTimeout as delay } from "node:timers/promises";
      const { acquireTurnLock } = await import(process.argv[1]);
      const home = process.argv[2];
      const lock = await acquireTurnLock(home, "chatgpt", {
        conversationId: "same", timeoutMs: 5000, pollIntervalMs: 10,
      });
      const sentinel = path.join(home, "inside-critical-section");
      try {
        const handle = await open(sentinel, "wx");
        try { await delay(25); }
        finally { await handle.close(); await rm(sentinel); }
      } finally { await lock.release(); }
    `;
    await Promise.all(Array.from({ length: 6 }, () => runChild(home, worker)));
    assert.deepEqual(await readdir(path.join(home, "cdp-turn-locks-v2")), []);
  });
});
