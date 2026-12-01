import { getHomeDir } from "../paths.js";
import { recoverBrowser } from "../browser/recovery.js";
import { connectCdp } from "../browser/cdp.js";
import { runCdpTurn } from "../engines/cdp-engine.js";
import { WfaError } from "../errors.js";
import * as defaultJournal from "./journal.js";

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

export function createCdpRunner({
  home,
  mode = "background",
  chromePath,
  settleMs = 4000,
  stallTimeoutMs = 420000,
  hardTimeoutMs = 900000,
  deps = {},
} = {}) {
  if (!["background", "visible", "headless"].includes(mode)) {
    throw new WfaError("INVALID_ARGUMENT", `Invalid runner mode: ${mode}. Must be background, visible, or headless.`);
  }

  const runnerMode = mode;
  const runnerHome = home || getHomeDir();
  const runTurnFn = deps.runCdpTurn || runCdpTurn;
  const realRecover = deps.recoverBrowser || recoverBrowser;
  const fetchFn = deps.fetch || globalThis.fetch;

  let lastChrome = null;
  let cachedRecovery = null;
  let recoveryMutex = Promise.resolve();

  const turnControllers = new Map();

  async function isPortAlive(port) {
    if (!port) return false;
    try {
      const res = await fetchFn(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(2000),
      });
      return Boolean(res && (res.ok || res.status === 200));
    } catch {
      return false;
    }
  }

  async function dedupedRecover(opts = {}) {
    const current = recoveryMutex;
    let release;
    recoveryMutex = new Promise((resolve) => { release = resolve; });

    try {
      await current;
    } catch {}

    try {
      const cacheKey = `${opts.home || runnerHome}::${opts.mode || runnerMode}`;
      const checkPidAlive = deps.isPidAlive || deps.probes?.isPidAlive || isPidAlive;
      if (cachedRecovery?.key === cacheKey && cachedRecovery.rec?.action !== "RECOVERY_REQUIRED" &&
          cachedRecovery.rec?.chrome?.pid && checkPidAlive(cachedRecovery.rec.chrome.pid) &&
          cachedRecovery.rec?.chrome?.port && await isPortAlive(cachedRecovery.rec.chrome.port)) {
        return cachedRecovery.rec;
      }
      cachedRecovery = null;
      lastChrome = null;

      const recFn = opts.recoverBrowser || realRecover;
      const rec = await recFn({
        home: opts.home || runnerHome,
        mode: opts.mode || runnerMode,
        chromePath: opts.chromePath || chromePath,
        probes: deps.probes,
      });

      cachedRecovery = { key: cacheKey, rec };
      if (rec?.chrome?.pid && rec?.chrome?.port) {
        lastChrome = {
          pid: rec.chrome.pid,
          port: rec.chrome.port,
          mode: opts.mode || runnerMode,
        };
      } else {
        lastChrome = null;
      }
      return rec;
    } finally {
      release();
    }
  }

  async function recover(opts = {}) {
    try {
      return await dedupedRecover(opts);
    } catch (err) {
      return {
        action: "RECOVERY_REQUIRED",
        reason: String(err?.code ?? "recovery_failed").toLowerCase(),
        evidence: err,
      };
    }
  }

  async function show() {
    const rec = await dedupedRecover({
      home: runnerHome,
      mode: "visible",
      chromePath,
    });
    if (rec?.action === "RECOVERY_REQUIRED" || !rec?.chrome?.port) {
      return {
        status: "needs_human",
        reason: rec?.reason || "browser_not_available",
        evidence: rec?.evidence ?? null,
      };
    }

    const connectFn = deps.connectCdp || connectCdp;
    const cdp = await connectFn(rec.chrome.port);
    try {
      const targetsResult = await cdp.send("Target.getTargets", {});
      if (!Array.isArray(targetsResult?.targetInfos)) {
        throw new WfaError("TARGET_LIST_FAILED", "Chrome did not return its page targets");
      }
      const pages = targetsResult.targetInfos.filter((target) =>
        target && target.type === "page" && typeof target.targetId === "string"
      );
      let targetId = pages[0]?.targetId ?? null;
      let createdBlankTab = false;
      if (!targetId) {
        const created = await cdp.send("Target.createTarget", {
          url: "about:blank",
          background: true,
        });
        if (typeof created?.targetId !== "string" || !created.targetId) {
          throw new WfaError("TARGET_CREATE_FAILED", "Chrome could not create a blank inspection tab");
        }
        targetId = created.targetId;
        createdBlankTab = true;
      }

      const windowInfo = await cdp.send("Browser.getWindowForTarget", { targetId });
      if (!Number.isSafeInteger(windowInfo?.windowId)) {
        throw new WfaError("BROWSER_WINDOW_UNAVAILABLE", "The managed Chrome session has no visible browser window (it may be headless)");
      }
      const currentWindow = await cdp.send("Browser.getWindowBounds", { windowId: windowInfo.windowId });
      const bounds = currentWindow?.bounds || {};
      const offscreen = (Number.isFinite(bounds.left) && bounds.left < -1000) ||
        (Number.isFinite(bounds.top) && bounds.top < -1000);
      const minimized = bounds.windowState === "minimized";
      const unknownBounds = !Number.isFinite(bounds.left) || !Number.isFinite(bounds.top);
      const restoredWindow = offscreen || minimized || unknownBounds;
      if (restoredWindow) {
        await cdp.send("Browser.setWindowBounds", {
          windowId: windowInfo.windowId,
          bounds: {
            left: offscreen || unknownBounds ? 100 : bounds.left,
            top: offscreen || unknownBounds ? 100 : bounds.top,
            width: Number.isFinite(bounds.width) && bounds.width > 0 ? bounds.width : 1440,
            height: Number.isFinite(bounds.height) && bounds.height > 0 ? bounds.height : 1000,
            windowState: "normal",
          },
        });
      }
      return {
        status: "shown",
        chrome: { ...rec.chrome, mode: "visible" },
        targetId,
        existingPageCount: pages.length,
        createdBlankTab,
        restoredWindow,
        navigated: false,
        activatedTab: false,
      };
    } finally {
      try { cdp.close?.(); } catch {}
    }
  }

  function cancel(turnId) {
    if (!turnId) return;
    const ctrl = turnControllers.get(turnId);
    if (ctrl) {
      ctrl.abort();
    }
  }

  async function run(turn, signal, { onProgress } = {}) {
    if (signal?.aborted) {
      return { status: "failed", reason: "cancelled", text: "" };
    }

    const turnId = turn?.id;
    const turnController = new AbortController();
    if (turnId) {
      turnControllers.set(turnId, turnController);
    }

    const onAbort = () => {
      turnController.abort();
    };
    if (signal) {
      if (signal.aborted) {
        turnController.abort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const effectiveMode = ["background", "visible", "headless"].includes(turn?.mode)
      ? turn.mode
      : runnerMode;
    const effectiveChromePath = turn?.chromePath ?? chromePath;
    const effectiveSettleMs = turn?.settleMs ?? settleMs;
    const effectiveStallTimeoutMs = turn?.stallTimeoutMs ?? stallTimeoutMs;
    const effectiveHardTimeoutMs = turn?.hardTimeoutMs ?? hardTimeoutMs;

    try {
      if (turnController.signal.aborted) {
        return { status: "failed", reason: "cancelled", text: "" };
      }

      let rec;
      try {
        rec = await dedupedRecover({
          home: runnerHome,
          mode: effectiveMode,
          chromePath: effectiveChromePath,
        });
      } catch (err) {
        return {
          status: "failed",
          reason: String(err?.code ?? "recovery_failed").toLowerCase(),
          text: "",
        };
      }

      if (rec?.action === "RECOVERY_REQUIRED") {
        return {
          status: "needs_human",
          text: "",
          reason: rec.reason,
          evidence: rec.evidence,
        };
      }

      if (turnController.signal.aborted) {
        return { status: "failed", reason: "cancelled", text: "" };
      }

      const journal = deps.journal || defaultJournal;
      const turnDeps = {
        ...deps,
        recoverBrowser: dedupedRecover,
        onSendIntent: ({ provider, prompt }) => journal.recordCommit(runnerHome, {
          turnId,
          provider,
          promptSha256: journal.hashPrompt(prompt),
          conversationId: turn.conversationId,
        }),
        onSendAborted: () => journal.clearCommit(runnerHome, turnId),
      };

      const onWait = typeof onProgress === "function"
        ? (remainingMs) => {
            if (Number.isFinite(remainingMs) && remainingMs > 0) {
              onProgress({ cooldownWaitMs: remainingMs, cooldownWaitAt: Date.now() });
            }
          }
        : undefined;

      const result = await runTurnFn({
        provider: turn.provider,
        prompt: turn.prompt,
        home: runnerHome,
        mode: effectiveMode,
        chromePath: effectiveChromePath,
        settleMs: effectiveSettleMs,
        stallTimeoutMs: effectiveStallTimeoutMs,
        hardTimeoutMs: effectiveHardTimeoutMs,
        // F1/F5/F4 (coordinator wiring): the broker used to drop these
        // turn fields, so geminiMode never reached runCdpTurn, claude was
        // rejected upstream, and downloadDir had nowhere to go.
        ...(typeof turn?.requestId === "string" && turn.requestId.trim()
          ? { requestId: turn.requestId }
          : (turn?.id ? { requestId: turn.id } : {})),
        ...(turn?.geminiMode === "chat" || turn?.geminiMode === "task"
          ? { geminiMode: turn.geminiMode }
          : {}),
        ...(typeof turn?.downloadDir === "string" && turn.downloadDir.trim()
          ? { downloadDir: turn.downloadDir }
          : {}),
        ...(typeof turn?.conversationId === "string" && turn.conversationId.trim()
          ? { conversationId: turn.conversationId }
          : {}),
        ...(Array.isArray(turn?.files) && turn.files.length > 0 ? { files: turn.files } : {}),
        ...(turn?.minIntervalMs != null ? { minIntervalMs: turn.minIntervalMs } : {}),
        ...(onWait ? { onWait } : {}),
        onProgress: (patch) => {
          if (patch && typeof patch === "object" && typeof onProgress === "function") {
            return onProgress(patch);
          }
        },
        signal: turnController.signal,
        deps: turnDeps,
      });

      if (turnController.signal.aborted || result?.reason === "cancelled" || result?.reason === "CANCELLED") {
        return {
          status: "failed",
          reason: "cancelled",
          text: "",
          ...(result?.conversationUrl != null ? { conversationUrl: result.conversationUrl } : {}),
          ...(result?.targetId != null ? { targetId: result.targetId } : {}),
          ...(result?.sendCommittedAt != null ? { sendCommittedAt: result.sendCommittedAt } : {}),
        };
      }

      return result;
    } catch (err) {
      if (turnController.signal.aborted || err?.code === "CANCELLED") {
        return {
          status: "failed",
          reason: "cancelled",
          text: "",
          ...(err?.sendCommittedAt != null ? { sendCommittedAt: err.sendCommittedAt } : {}),
        };
      }
      return {
        status: "failed",
        reason: String(err?.code ?? err?.message ?? "unknown_error").toLowerCase(),
        text: "",
        ...(err?.sendCommittedAt != null ? { sendCommittedAt: err.sendCommittedAt } : {}),
      };
    } finally {
      if (signal) {
        try {
          signal.removeEventListener("abort", onAbort);
        } catch {}
      }
      if (turnId) {
        turnControllers.delete(turnId);
      }
    }
  }

  return {
    run,
    cancel,
    recover,
    show,
    get chrome() {
      return lastChrome;
    },
  };
}
