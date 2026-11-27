// F10 (2026-11-27, round 13): humanized keystroke timing & curved mouse trajectories.
import assert from "node:assert/strict";
import test from "node:test";
import { submitTurn, typePrompt } from "../src/browser/driver.js";
import {
  clearIsolatedWorldCache,
  computeBezierPath,
  createSeededRandom,
  dispatchTrustedClick,
  fittsDuration,
  planKeystrokes,
  randomApproachStart,
  typeHumanizedKeys,
} from "../src/browser/humanize.js";

// --- Keystroke plan ---

test("F10 keystroke plan: seeded, deterministic, hold/gap inside human ranges", () => {
  const a = planKeystrokes("hello world", { random: createSeededRandom(7) });
  const b = planKeystrokes("hello world", { random: createSeededRandom(7) });
  assert.deepEqual(a, b);
  assert.equal(a.length, 11);
  assert.deepEqual(a.map((s) => s.char), [..."hello world"]);
  for (const step of a) {
    assert.ok(step.holdMs >= 50 && step.holdMs <= 140, `hold ${step.holdMs}`);
    assert.ok(step.gapMs >= 30, `gap ${step.gapMs}`);
  }
  assert.equal(a.at(-1).rollover, false);
  // Rollover happens at a plausible rate over a longer sample.
  const long = planKeystrokes("x".repeat(200), { random: createSeededRandom(3) });
  const rollovers = long.filter((s) => s.rollover).length;
  assert.ok(rollovers >= 5 && rollovers <= 60, `rollovers ${rollovers}/200`);
});

test("F10 keystroke dispatch: keyDown/keyUp pairs per char, rollover overlaps", async () => {
  const calls = [];
  const slept = [];
  const cdp = {
    send: async (method, params) => {
      calls.push({ method, params });
      return {};
    },
  };
  const text = "hello world, this is a typing test";
  const res = await typeHumanizedKeys(cdp, "sess-keys", text, {
    random: createSeededRandom(11),
    sleep: async (ms) => { slept.push(ms); },
  });
  assert.equal(res.typedChars, text.length);
  const keys = calls.filter((c) => c.method === "Input.dispatchKeyEvent");
  assert.equal(keys.length, text.length * 2);
  // Every char goes down and up exactly once, in text order for keyDown.
  assert.deepEqual(keys.filter((c) => c.params.type === "keyDown").map((c) => c.params.text), [...text]);
  assert.equal(keys.filter((c) => c.params.type === "keyUp").length, text.length);
  // At least one rollover: some keyDown precedes the previous keyUp.
  const order = keys.map((c) => `${c.params.type}:${c.params.text}`);
  let overlapped = false;
  for (let i = 1; i < keys.length; i += 1) {
    if (keys[i].params.type === "keyDown" && keys[i - 1].params.type === "keyDown") overlapped = true;
  }
  assert.ok(overlapped, `expected a rollover overlap in ${order.join(" ")}`);
  assert.ok(slept.every((ms) => ms > 0));
  assert.ok(slept.length >= text.length, "hold + gap sleeps recorded");
});

// --- Bezier path + Fitts' law ---

test("F10 Bezier path: starts at from, ends at to, seeded curve differs by seed", () => {
  const from = { x: 0, y: 0 };
  const to = { x: 300, y: 100 };
  const a = computeBezierPath(from, to, { steps: 10, random: createSeededRandom(5) });
  const b = computeBezierPath(from, to, { steps: 10, random: createSeededRandom(5) });
  const c = computeBezierPath(from, to, { steps: 10, random: createSeededRandom(6) });
  assert.deepEqual(a, b);
  assert.equal(a.length, 10);
  assert.deepEqual(a.at(-1), { x: 300, y: 100 });
  assert.ok(a.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)));
  assert.notDeepEqual(a, c);
  // The path actually curves: some midpoint is off the straight line.
  const mid = a[4];
  const lineY = (mid.x / 300) * 100;
  assert.ok(Math.abs(mid.y - lineY) > 1, `mid ${JSON.stringify(mid)} off the straight line`);
});

test("F10 Fitts duration: grows with distance, shrinks with width, clamped", () => {
  assert.ok(fittsDuration(400, 40) > fittsDuration(100, 40));
  assert.ok(fittsDuration(200, 20) > fittsDuration(200, 200));
  assert.ok(fittsDuration(0, 40) >= 80);
  assert.ok(fittsDuration(100000, 1) <= 900);
  assert.equal(fittsDuration(100, 40, { a: 60, b: 140 }), 60 + Math.round(140 * Math.log2(100 / 40 + 1)));
});

test("F10 approach start: 150-400px away, never negative", () => {
  for (let seed = 0; seed < 20; seed += 1) {
    const start = randomApproachStart({ x: 500, y: 300 }, createSeededRandom(seed));
    const d = Math.hypot(start.x - 500, start.y - 300);
    assert.ok(d >= 150 && d <= 400, `distance ${d}`);
    assert.ok(start.x >= 0 && start.y >= 0);
  }
  const corner = randomApproachStart({ x: 10, y: 10 }, createSeededRandom(1));
  assert.ok(corner.x >= 0 && corner.y >= 0);
});

test("F10 trusted click with Bezier: multi-point curved approach ending on target", async () => {
  const calls = [];
  const slept = [];
  const cdp = {
    send: async (method, params) => {
      calls.push({ method, params });
      return {};
    },
  };
  const from = { x: 50, y: 400 };
  const res = await dispatchTrustedClick(cdp, "sess-bezier", { x: 300, y: 200 }, {
    from,
    trajectory: "bezier",
    random: createSeededRandom(9),
    sleep: async (ms) => { slept.push(ms); },
  });
  assert.equal(res.trajectory, "bezier");
  const moves = calls.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseMoved");
  assert.ok(moves.length >= 5, `expected a multi-point path, got ${moves.length}`);
  assert.deepEqual({ x: moves.at(-1).params.x, y: moves.at(-1).params.y }, { x: 300, y: 200 });
  assert.notDeepEqual({ x: moves[0].params.x, y: moves[0].params.y }, { x: 300, y: 200 });
  assert.ok(slept.length >= 5 && slept.every((ms) => ms > 0));
  const types = calls.map((c) => c.params.type);
  assert.equal(types.at(-2), "mousePressed");
  assert.equal(types.at(-1), "mouseReleased");
});

test("F10 trusted click direct: single move, no Bezier sleeps", async () => {
  const calls = [];
  const cdp = { send: async (method, params) => { calls.push({ method, params }); return {}; } };
  const res = await dispatchTrustedClick(cdp, "sess-direct", { x: 300, y: 200 }, { trajectory: "direct" });
  assert.equal(res.trajectory, "direct");
  assert.equal(calls.filter((c) => c.params.type === "mouseMoved").length, 1);
});

// --- typePrompt: humanized typing ---

function typingMockCdp({ kind, typed = { current: "" } } = {}) {
  const calls = [];
  const cdp = {
    calls,
    send: async (method, params) => {
      calls.push({ method, params });
      if (method === "Input.dispatchKeyEvent") {
        if (params.type === "keyDown" && typeof params.text === "string") typed.current += params.text === "\r" ? "\n" : params.text;
        return {};
      }
      if (method === "Input.insertText") {
        typed.current = params.text;
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("setSelectionRange")) {
          typed.current = "";
          return { result: { value: true } };
        }
        if (expr.includes("getOwnPropertyDescriptor")) {
          typed.current = "setter-should-not-run";
          return { result: { value: true } };
        }
        if (expr.includes("selectNodeContents")) {
          return { result: { value: { kind, replacedChars: 0 } } };
        }
        if (expr.includes("innerText")) return { result: { value: typed.current } };
        if (expr.includes("el.value")) return { result: { value: typed.current } };
        return { result: { value: {} } };
      }
      return {};
    },
  };
  return cdp;
}

const typingAdapter = { id: "test-type", editorSelector: "div.editor" };

test("F10 typePrompt humanized (editable): key events, no bulk insertText, read-back still enforced", async () => {
  delete process.env.WFA_HUMANIZED_TYPING;
  const cdp = typingMockCdp({ kind: "editable" });
  const res = await typePrompt(cdp, "sess-type-1", typingAdapter, "Hi there", {
    humanizedTyping: true,
    random: createSeededRandom(2),
    sleep: async () => {},
  });
  assert.equal(res.typedChars, 8);
  assert.equal(res.humanized, true);
  assert.equal(cdp.calls.some((c) => c.method === "Input.insertText"), false);
  assert.equal(cdp.calls.filter((c) => c.method === "Input.dispatchKeyEvent").length, 16);
});

test("F10 typePrompt humanized (value): select-all + key events, setter never runs", async () => {
  delete process.env.WFA_HUMANIZED_TYPING;
  const cdp = typingMockCdp({ kind: "value" });
  const res = await typePrompt(cdp, "sess-type-2", typingAdapter, "Hi there", {
    humanizedTyping: true,
    random: createSeededRandom(2),
    sleep: async () => {},
  });
  assert.equal(res.typedChars, 8);
  assert.equal(res.humanized, true);
  assert.ok(cdp.calls.some((c) => c.method === "Runtime.evaluate" && (c.params.expression || "").includes("setSelectionRange")));
  assert.equal(cdp.calls.some((c) => c.method === "Runtime.evaluate" && (c.params.expression || "").includes("getOwnPropertyDescriptor")), false);
  assert.equal(cdp.calls.filter((c) => c.method === "Input.dispatchKeyEvent").length, 16);
});

test("F10 typePrompt default: bulk path, no key events; long input stays bulk even when opted in", async () => {
  delete process.env.WFA_HUMANIZED_TYPING;
  const cdp = typingMockCdp({ kind: "editable" });
  const res = await typePrompt(cdp, "sess-type-3", typingAdapter, "Hi there");
  assert.equal(res.humanized, false);
  assert.ok(cdp.calls.some((c) => c.method === "Input.insertText"));
  assert.equal(cdp.calls.some((c) => c.method === "Input.dispatchKeyEvent"), false);

  const longCdp = typingMockCdp({ kind: "editable" });
  const longRes = await typePrompt(longCdp, "sess-type-4", typingAdapter, "x".repeat(201), {
    humanizedTyping: true,
    random: createSeededRandom(2),
    sleep: async () => {},
  });
  assert.equal(longRes.humanized, false);
  assert.ok(longCdp.calls.some((c) => c.method === "Input.insertText"));
});

test("F10 typePrompt humanized via env: WFA_HUMANIZED_TYPING=1 opts in without an option", async () => {
  process.env.WFA_HUMANIZED_TYPING = "1";
  try {
    const cdp = typingMockCdp({ kind: "editable" });
    const res = await typePrompt(cdp, "sess-type-5", typingAdapter, "Hi", {
      random: createSeededRandom(2),
      sleep: async () => {},
    });
    assert.equal(res.humanized, true);
    assert.equal(cdp.calls.some((c) => c.method === "Input.dispatchKeyEvent"), true);
  } finally {
    delete process.env.WFA_HUMANIZED_TYPING;
  }
});

// --- submitTurn: Bezier approach by default ---

test("F10 submitTurn: default trajectory is a curved Bezier approach to the click point", async () => {
  clearIsolatedWorldCache();
  delete process.env.WFA_MOUSE_TRAJECTORY;
  let clicked = false;
  const calls = [];
  const cdp = {
    send: async (method, params) => {
      calls.push({ method, params });
      if (method === "Page.createIsolatedWorld") return { contextId: 7 };
      if (method === "Input.dispatchMouseEvent") {
        if (params.type === "mouseReleased") clicked = true;
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr === "READ_STATE") {
          return { result: { value: JSON.stringify({ userTurns: clicked ? 1 : 0, answerTurns: 0, answerText: "", stopVisible: false, editorEmpty: clicked }) } };
        }
        if (expr.includes("visibleCount")) {
          return { result: { value: { exists: true, visibleCount: 1, enabledCount: 1, visible: true, disabled: false } } };
        }
        if (expr.includes("rect:")) {
          return { result: { value: { enabledCount: 1, rect: { x: 100, y: 200, width: 60, height: 30 } } } };
        }
        return { result: { value: {} } };
      }
      return {};
    },
  };
  const adapter = { id: "test-send", sendSelector: "button.send", buildReadStateJs: () => "READ_STATE" };
  const res = await submitTurn(cdp, "sess-submit-bezier", adapter, {
    sendButtonTimeoutMs: 500,
    pollIntervalMs: 50,
    submitAckTimeoutMs: 2000,
    submitAckPollIntervalMs: 50,
    sleep: async () => {},
    random: createSeededRandom(4),
  });
  assert.equal(res.method, "click");
  assert.equal(res.clickMechanism, "trusted");
  const moves = calls.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseMoved");
  assert.ok(moves.length >= 5, `expected a Bezier approach, got ${moves.length} moves`);
  const last = moves.at(-1).params;
  assert.ok(Math.abs(last.x - 100) < 60 && Math.abs(last.y - 200) < 30, "approach ends on the button");
  assert.notDeepEqual({ x: moves[0].params.x, y: moves[0].params.y }, { x: last.x, y: last.y });
});

test("F10 submitTurn: mouseTrajectory direct restores the single straight move", async () => {
  clearIsolatedWorldCache();
  let clicked = false;
  const calls = [];
  const cdp = {
    send: async (method, params) => {
      calls.push({ method, params });
      if (method === "Page.createIsolatedWorld") return { contextId: 7 };
      if (method === "Input.dispatchMouseEvent") {
        if (params.type === "mouseReleased") clicked = true;
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr === "READ_STATE") {
          return { result: { value: JSON.stringify({ userTurns: clicked ? 1 : 0, answerTurns: 0, answerText: "", stopVisible: false, editorEmpty: clicked }) } };
        }
        if (expr.includes("visibleCount")) {
          return { result: { value: { exists: true, visibleCount: 1, enabledCount: 1, visible: true, disabled: false } } };
        }
        if (expr.includes("rect:")) {
          return { result: { value: { enabledCount: 1, rect: { x: 100, y: 200, width: 60, height: 30 } } } };
        }
        return { result: { value: {} } };
      }
      return {};
    },
  };
  const adapter = { id: "test-send", sendSelector: "button.send", buildReadStateJs: () => "READ_STATE" };
  await submitTurn(cdp, "sess-submit-direct", adapter, {
    sendButtonTimeoutMs: 500,
    pollIntervalMs: 50,
    submitAckTimeoutMs: 2000,
    submitAckPollIntervalMs: 50,
    sleep: async () => {},
    random: createSeededRandom(4),
    mouseTrajectory: "direct",
  });
  const moves = calls.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseMoved");
  assert.equal(moves.length, 1);
});
