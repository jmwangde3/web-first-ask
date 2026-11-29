import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { archiveLock, writeLockAtomic } from "../src/browser/lock.js";

// R45/item 10 — bounded retries for transient Windows holds on the
// browser lock. The old code retried the write rename once after a flat
// 50 ms (EPERM/EBUSY only) and archiveLock not at all, so a transient
// hold (antivirus scan, a just-exited Chrome still releasing its handle)
// failed recovery. The fix retries both renames up to 5 attempts with
// 50/100/200/400 ms backoff for EPERM/EBUSY/EACCES. The rename is mocked
// at the fs.promises layer (the established pattern in
// tests/turn-lock-scope.test.js); all other fs calls are real, in a temp
// dir. The turn-lock (turn-lock.js) is a different lock and is untouched.

function validLock() {
  return {
    schema: 1,
    phase: "ready",
    brokerPid: process.pid,
    brokerInstanceId: "r45-test-instance",
    brokerStartedAt: new Date().toISOString(),
    userDataDir: "/tmp/wfa-r45-test-profile",
    chromePid: 4242,
    chromeStartedAt: new Date().toISOString(),
    chromePath: "/fake/chrome",
    actualDebugPort: 9222,
  };
}

function transientError(code, syscall = "rename") {
  return Object.assign(
    new Error(`${code}: operation not permitted, ${syscall}`),
    { code, errno: -4048, syscall },
  );
}

async function withHome(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r45-lock-"));
  try {
    return await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("R45/item 10 writeLockAtomic: transient EPERM on the first two renames is retried, then the lock lands", async (t) => {
  await withHome(async (home) => {
    const lockPath = path.join(home, "browser.lock");
    const originalRename = fs.rename.bind(fs);
    let renameCalls = 0;
    t.mock.method(fs, "rename", async (source, destination) => {
      renameCalls += 1;
      if (renameCalls <= 2) throw transientError("EPERM");
      return originalRename(source, destination);
    });

    await writeLockAtomic(lockPath, validLock());

    assert.equal(renameCalls, 3);
    const body = JSON.parse(await readFile(lockPath, "utf8"));
    assert.equal(body.schema, 1);
    assert.equal(body.phase, "ready");
    assert.equal(body.brokerInstanceId, "r45-test-instance");
  });
});

test("R45/item 10 writeLockAtomic: transient EACCES is retried, not fatal (old code threw immediately)", async (t) => {
  await withHome(async (home) => {
    const lockPath = path.join(home, "browser.lock");
    const originalRename = fs.rename.bind(fs);
    let renameCalls = 0;
    t.mock.method(fs, "rename", async (source, destination) => {
      renameCalls += 1;
      if (renameCalls === 1) throw transientError("EACCES");
      return originalRename(source, destination);
    });

    await writeLockAtomic(lockPath, validLock());

    assert.equal(renameCalls, 2);
    const body = JSON.parse(await readFile(lockPath, "utf8"));
    assert.equal(body.phase, "ready");
  });
});

test("R45/item 10 writeLockAtomic: a persistent EPERM gives up after exactly 5 attempts (bounded, not infinite)", async (t) => {
  await withHome(async (home) => {
    const lockPath = path.join(home, "browser.lock");
    let renameCalls = 0;
    t.mock.method(fs, "rename", async () => {
      renameCalls += 1;
      throw transientError("EPERM");
    });

    await assert.rejects(writeLockAtomic(lockPath, validLock()), (error) => error?.code === "EPERM");
    assert.equal(renameCalls, 5);
    // No lock file landed and no temp file leaked.
    await assert.rejects(readFile(lockPath, "utf8"), (error) => error?.code === "ENOENT");
  });
});

test("R45/item 10 writeLockAtomic: a non-retryable error throws on the first attempt", async (t) => {
  await withHome(async (home) => {
    const lockPath = path.join(home, "browser.lock");
    let renameCalls = 0;
    t.mock.method(fs, "rename", async () => {
      renameCalls += 1;
      throw transientError("ENOSPC");
    });

    await assert.rejects(writeLockAtomic(lockPath, validLock()), (error) => error?.code === "ENOSPC");
    assert.equal(renameCalls, 1);
  });
});

test("R45/item 10 archiveLock: transient EBUSY is retried, then the lock is archived (old code never retried)", async (t) => {
  await withHome(async (home) => {
    const lockPath = path.join(home, "browser.lock");
    await writeFile(lockPath, "{\"schema\":1}\n", "utf8");
    const originalRename = fs.rename.bind(fs);
    let renameCalls = 0;
    t.mock.method(fs, "rename", async (source, destination) => {
      renameCalls += 1;
      if (renameCalls <= 2) throw transientError("EBUSY");
      return originalRename(source, destination);
    });

    const archived = await archiveLock(lockPath);

    assert.equal(renameCalls, 3);
    assert.equal(typeof archived, "string");
    assert.ok(archived.startsWith(`${lockPath}.archive-`));
    assert.equal(await readFile(archived, "utf8"), "{\"schema\":1}\n");
    await assert.rejects(readFile(lockPath, "utf8"), (error) => error?.code === "ENOENT");
  });
});

test("R45/item 10 archiveLock: a missing lock still returns null without retrying", async (t) => {
  await withHome(async (home) => {
    const lockPath = path.join(home, "browser.lock");
    let renameCalls = 0;
    t.mock.method(fs, "rename", async () => {
      renameCalls += 1;
      throw transientError("ENOENT");
    });

    assert.equal(await archiveLock(lockPath), null);
    assert.equal(renameCalls, 1);
  });
});
