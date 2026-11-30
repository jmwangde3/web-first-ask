import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireInstanceLock } from "../src/broker/lifecycle.js";

const DEAD_PID = 2147483647;

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function createStaleLock(t) {
  const home = await fs.mkdtemp(
    path.join(os.tmpdir(), "wfa-instance-stale-")
  );

  t.after(() => fs.rm(home, {
    recursive: true,
    force: true,
  }));

  // Match the dead-PID fixture used by the existing broker lifecycle tests.
  assert.throws(
    () => process.kill(DEAD_PID, 0),
    { code: "ESRCH" }
  );

  const lockPath = path.join(home, "broker.lock");
  const stale = {
    pid: DEAD_PID,
    instanceId: "stale-owner",
  };

  await fs.writeFile(
    lockPath,
    JSON.stringify(stale) + "\n",
    "utf8"
  );

  return { home, lockPath, stale };
}

function pauseOwnerRead(t, lockPath, ordinal) {
  const originalReadFile = fs.readFile.bind(fs);
  const reached = deferred();
  const resume = deferred();

  let reads = 0;
  let paused = false;

  t.mock.method(fs, "readFile", async (...args) => {
    const raw = await originalReadFile(...args);

    if (!paused && args[0] === lockPath) {
      reads++;

      if (reads === ordinal) {
        paused = true;
        reached.resolve(raw);
        await resume.promise;
      }
    }

    return raw;
  });

  return {
    reached: reached.promise,
    resume: resume.resolve,
    originalReadFile,
  };
}

test("instance-lock: stale-owner publication never renames onto an existing target (Windows rename semantics)", {
  timeout: 10000,
}, async (t) => {
  const { home, lockPath } = await createStaleLock(t);

  // Model the Windows failure shape (D13): on Windows, renaming over an
  // existing file that another contender has open for reading fails with
  // EPERM (-4048). Publication must unlink the stale record first and
  // rename onto the then-absent pathname, so it passes under these
  // semantics while the old overwrite-rename fails.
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

  const results = await Promise.all(
    Array.from(
      { length: 8 },
      () => acquireInstanceLock(home)
    )
  );

  const winners = results.filter(Boolean);

  try {
    assert.equal(
      winners.length,
      1,
      "Exactly one contender may own the broker instance lock"
    );

    assert.equal(
      results.filter((result) => result === null).length,
      7
    );

    const owner = JSON.parse(
      await fs.readFile(lockPath, "utf8")
    );

    assert.deepEqual(owner, {
      pid: process.pid,
      instanceId: winners[0].instanceId,
    });
  } finally {
    await Promise.all(
      winners.map((lock) => lock.release())
    );
  }

  await assert.rejects(
    fs.access(lockPath),
    { code: "ENOENT" }
  );
});

test("instance-lock: eight simultaneous contenders for one stale lock produce exactly one owner", {
  timeout: 10000,
}, async (t) => {
  const { home, lockPath } = await createStaleLock(t);

  const results = await Promise.all(
    Array.from(
      { length: 8 },
      () => acquireInstanceLock(home)
    )
  );

  const winners = results.filter(Boolean);

  try {
    assert.equal(
      winners.length,
      1,
      "Exactly one contender may own the broker instance lock"
    );

    assert.equal(
      results.filter((result) => result === null).length,
      7
    );

    const owner = JSON.parse(
      await fs.readFile(lockPath, "utf8")
    );

    assert.deepEqual(owner, {
      pid: process.pid,
      instanceId: winners[0].instanceId,
    });

    assert.equal(
      await acquireInstanceLock(home),
      null,
      "A live owner must not be reclaimed"
    );

    const guardDir = path.join(
      home,
      "cdp-turn-locks-v2"
    );

    assert.deepEqual(
      await fs.readdir(guardDir),
      [],
      "Temporary recovery guard claims must be released"
    );
  } finally {
    await Promise.all(
      winners.map((lock) => lock.release())
    );
  }

  await assert.rejects(
    fs.access(lockPath),
    { code: "ENOENT" }
  );
});

test("instance-lock: an optimistic stale observation cannot overwrite a live successor", {
  timeout: 10000,
}, async (t) => {
  const { home, lockPath, stale } =
    await createStaleLock(t);

  // Stop contender A immediately after it has read the old owner,
  // but before it can acquire the reclamation guard.
  const barrier = pauseOwnerRead(t, lockPath, 1);

  const pendingA = acquireInstanceLock(home);
  let ownerB = null;
  let ownerC = null;

  try {
    const observed = JSON.parse(await barrier.reached);
    assert.deepEqual(observed, stale);

    // Contender B wins while A still holds the stale observation.
    ownerB = await acquireInstanceLock(home);
    assert.ok(ownerB);

    const published = JSON.parse(
      await barrier.originalReadFile(lockPath, "utf8")
    );

    assert.deepEqual(published, {
      pid: process.pid,
      instanceId: ownerB.instanceId,
    });

    // A resumes with stale data, then must re-read under the guard.
    barrier.resume();

    const ownerA = await pendingA;

    assert.equal(
      ownerA,
      null,
      "A stale observation must not authorize replacing B"
    );

    assert.deepEqual(
      JSON.parse(
        await barrier.originalReadFile(lockPath, "utf8")
      ),
      published,
      "B's live lock must remain intact"
    );

    await ownerB.release();

    ownerC = await acquireInstanceLock(home);
    assert.ok(ownerC);

    // A repeated release by an old owner must not affect its successor.
    await ownerB.release();

    assert.deepEqual(
      JSON.parse(
        await barrier.originalReadFile(lockPath, "utf8")
      ),
      {
        pid: process.pid,
        instanceId: ownerC.instanceId,
      }
    );
  } finally {
    barrier.resume();

    const ownerA = await pendingA;
    await ownerA?.release();
    await ownerB?.release();
    await ownerC?.release();
  }
});

test("instance-lock: the authoritative stale read and publication cannot be interleaved by another contender", {
  timeout: 10000,
}, async (t) => {
  const { home, lockPath, stale } =
    await createStaleLock(t);

  // Stop A after the second owner read. In the old implementation,
  // this is the final stale check immediately preceding fs.rm().
  // In the fixed implementation, A already owns the recovery guard.
  const barrier = pauseOwnerRead(t, lockPath, 2);

  const competingTicketPublished = deferred();
  const originalRename = fs.rename.bind(fs);

  let observeCompetingTicket = false;

  t.mock.method(fs, "rename", async (source, destination) => {
    const result = await originalRename(source, destination);

    if (
      observeCompetingTicket &&
      String(source).endsWith(".lock.ready") &&
      String(destination).endsWith(".lock")
    ) {
      competingTicketPublished.resolve();
    }

    return result;
  });

  const pendingA = acquireInstanceLock(home);
  let pendingB = null;

  try {
    const observed = JSON.parse(await barrier.reached);
    assert.deepEqual(observed, stale);

    observeCompetingTicket = true;

    pendingB = acquireInstanceLock(home);

    const firstEvent = await Promise.race([
      competingTicketPublished.promise.then(
        () => "ticket-published"
      ),
      pendingB.then(
        () => "contender-returned"
      ),
    ]);

    assert.equal(
      firstEvent,
      "ticket-published",
      "B must participate in the guard protocol instead of replacing the owner"
    );

    assert.deepEqual(
      JSON.parse(
        await barrier.originalReadFile(lockPath, "utf8")
      ),
      stale,
      "B must not publish a new owner while A holds the guard"
    );

    barrier.resume();

    const [ownerA, ownerB] = await Promise.all([
      pendingA,
      pendingB,
    ]);

    assert.ok(ownerA);
    assert.equal(ownerB, null);

    assert.deepEqual(
      JSON.parse(
        await barrier.originalReadFile(lockPath, "utf8")
      ),
      {
        pid: process.pid,
        instanceId: ownerA.instanceId,
      }
    );
  } finally {
    barrier.resume();

    const owners = await Promise.all([
      pendingA,
      pendingB ?? Promise.resolve(null),
    ]);

    await Promise.all(
      owners.filter(Boolean).map(
        (owner) => owner.release()
      )
    );
  }
});

test("instance-lock: an unreadable owner record cannot authorize reclamation", async (t) => {
  const { home, lockPath } = await createStaleLock(t);

  const corrupted = '{"pid":';

  await fs.writeFile(
    lockPath,
    corrupted,
    "utf8"
  );

  assert.equal(
    await acquireInstanceLock(home),
    null
  );

  assert.equal(
    await fs.readFile(lockPath, "utf8"),
    corrupted,
    "A malformed owner must not be silently overwritten"
  );
});

test("instance-lock: eight subprocesses publish one complete owner under concurrent readers", {
  timeout: 20000,
}, async (t) => {
  const { home, lockPath } = await createStaleLock(t);
  const readyDir = path.join(home, "d13-ready");
  const resultDir = path.join(home, "d13-results");
  const goPath = path.join(home, "d13-go");
  const releasePath = path.join(home, "d13-release");
  await fs.mkdir(readyDir);
  await fs.mkdir(resultDir);

  const lifecycleUrl = new URL("../src/broker/lifecycle.js", import.meta.url).href;
  const workerSource = `
    import { promises as fs } from "node:fs";
    import path from "node:path";
    import { acquireInstanceLock } from ${JSON.stringify(lifecycleUrl)};
    const home = process.env.WFA_D13_HOME;
    const readyDir = process.env.WFA_D13_READY_DIR;
    const resultDir = process.env.WFA_D13_RESULT_DIR;
    const goPath = process.env.WFA_D13_GO_PATH;
    const releasePath = process.env.WFA_D13_RELEASE_PATH;
    const id = process.env.WFA_D13_ID;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    await fs.writeFile(path.join(readyDir, id), "ready");
    const gateDeadline = Date.now() + 10000;
    while (Date.now() < gateDeadline) {
      try { await fs.access(goPath); break; } catch { await sleep(5); }
    }
    let lock = null;
    let error = null;
    try { lock = await acquireInstanceLock(home); }
    catch (err) { error = { code: err?.code ?? null, message: String(err?.message ?? err) }; }
    await fs.writeFile(path.join(resultDir, id + ".json"), JSON.stringify({
      id, acquired: Boolean(lock), instanceId: lock?.instanceId ?? null, error,
    }));
    try {
      if (lock) {
        const ownerDeadline = Date.now() + 12000;
        while (Date.now() < ownerDeadline) {
          const files = (await fs.readdir(resultDir)).filter((name) => name.endsWith(".json"));
          let releaseObserved = false;
          try { await fs.access(releasePath); releaseObserved = true; } catch {}
          if (files.length === 8 && releaseObserved) break;
          await sleep(5);
        }
      }
    } finally {
      await lock?.release();
    }
    if (error) process.exitCode = 1;
  `;

  const children = Array.from({ length: 8 }, (_, index) => {
    const id = `worker-${index}`;
    return spawn(process.execPath, ["--input-type=module", "-e", workerSource], {
      env: {
        ...process.env,
        WFA_D13_HOME: home,
        WFA_D13_READY_DIR: readyDir,
        WFA_D13_RESULT_DIR: resultDir,
        WFA_D13_GO_PATH: goPath,
        WFA_D13_RELEASE_PATH: releasePath,
        WFA_D13_ID: id,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
  });
  const exits = children.map((child) => new Promise((resolve) => {
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => resolve({ code: -1, stderr: String(error) }));
    child.on("exit", (code, signal) => resolve({ code, signal, stderr }));
  }));

  let reading = true;
  let publishedReads = 0;
  const readerErrors = [];
  const reader = (async () => {
    while (reading) {
      try {
        const owner = JSON.parse(await fs.readFile(lockPath, "utf8"));
        if (!Number.isInteger(owner.pid) || typeof owner.instanceId !== "string") {
          readerErrors.push({ malformed: owner });
        } else if (owner.instanceId !== "stale-owner" && publishedReads === 0) {
          publishedReads += 1;
          await fs.writeFile(releasePath, "release");
        }
      } catch (error) {
        if (error?.code !== "ENOENT") readerErrors.push({ code: error?.code, message: error?.message });
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  })();

  try {
    const readyDeadline = Date.now() + 10000;
    while ((await fs.readdir(readyDir)).length < 8 && Date.now() < readyDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal((await fs.readdir(readyDir)).length, 8, "all workers must reach the start barrier");
    await fs.writeFile(goPath, "go");

    const exitResults = await Promise.all(exits);
    assert.deepEqual(exitResults.map((result) => result.code), Array(8).fill(0), JSON.stringify(exitResults));
    const resultFiles = (await fs.readdir(resultDir)).filter((name) => name.endsWith(".json"));
    assert.equal(resultFiles.length, 8);
    const results = await Promise.all(resultFiles.map(async (name) =>
      JSON.parse(await fs.readFile(path.join(resultDir, name), "utf8"))
    ));
    assert.equal(results.filter((result) => result.acquired).length, 1, JSON.stringify(results));
    assert.equal(results.filter((result) => result.error).length, 0, JSON.stringify(results));
    assert.equal(typeof results.find((result) => result.acquired)?.instanceId, "string");
    assert.ok(publishedReads > 0, "the concurrent reader must observe the newly published owner");
    assert.deepEqual(readerErrors, []);
    await assert.rejects(fs.access(lockPath), { code: "ENOENT" });
  } finally {
    reading = false;
    await reader;
    await fs.writeFile(goPath, "go").catch(() => {});
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    await Promise.all(exits);
  }
});
