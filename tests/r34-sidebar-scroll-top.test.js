import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";

// ---------------------------------------------------------------------------
// R34 — scrollTop 从不增大: 容器找错了, 不是滚动没发生.
//
// R33 真机证据 (目标 f204b5b, REPORT-93b5ea2c.md §7): 删除失败,
// diagnostics.scroll = { scrollerFound: true } —— 没有 scrolledSteps、
// 没有 linksSeen、没有 noGrowthAfterSettle; 第 4 项 fan-out3 的 ChatGPT
// 侧清理失败同型. R32 的 scrolledSteps: 5 是无条件计次 (setter 尝试即
// 计次), 证明不了滚动真的动过; R30/R31 根本没有滚动诊断. 所以 R33 不
// 是回归 — R33 的"只计有效滚动"只是第一次真正测量了滚动移动.
//
// Mock 对照实验 (改动前跑的, /tmp/r34-experiment.mjs):
//  - A overflow:visible 包装元素 (sh>ch) 在真正滚动容器之下: 复现真机
//    签名一字不差 — findSidebarScrollContainer 只查 sh>ch, 不查
//    overflow, 而 overflow:visible 的元素设置 scrollTop 完全无效.
//  - B 真正滚动容器已在最大 scrollTop (复用标签情形): 同样复现签名.
//  - C 第一个 /c/ 链接在主内容区、主内容容器已到底: 同样复现签名.
//  - D 对照 (正确滚动容器、目标在第 2 批): 当前代码成功 — 实验台有效.
//  - F parentElement 链断开时: 当前代码 scrollerFound:false.
// 修法 (只改 deleteSidebarScrollJs 共享片段): overflow-y 检查
// (visible/clip 不接受, 取不到时按未知接受); 锚点取前 3 个链接的祖先
// 逐个试, setter 没动且不在底部时把容器记入 stuck 列表、下次跳过;
// 没有候选时试 document.scrollingElement; 已在底部时记 exhausted
// (不记 stuck); 新诊断 scrollTopStuck (只在为真时建键). 旧代码
// (stash) 下测试 1/2/3/5/7 变红 (测试 1/5 要等满 500 ms 才失败,
// 测试 4 首屏行为不变仍通过, 测试 6 无容器行为不变仍通过).
// ---------------------------------------------------------------------------

// --- Minimal fake DOM (adapted from tests/r33-deep-session-scroll-coverage.test.js,
// extended: getComputedStyle returns overflowY when the node sets it) ---

function matchAttrPart(el, part) {
  const m = part.match(/^([^\]=^]+)(\^?=)?(?:"([^"]*)")?$/);
  if (!m) return false;
  const [, name, op, value] = m;
  const actual = el.getAttribute(name);
  if (op === undefined) return actual !== null;
  if (actual === null) return false;
  if (op === "=") return actual === value;
  if (op === "^=") return actual.startsWith(value);
  return false;
}

function matchGroup(el, group) {
  group = group.trim();
  let rest = group;
  const tag = group.match(/^([a-zA-Z][a-zA-Z0-9]*)/);
  if (tag && !group.startsWith("[")) {
    if (el.tagName !== tag[1].toUpperCase()) return false;
    rest = group.slice(tag[1].length);
  }
  const parts = [...rest.matchAll(/\[([^\]]+)\]/g)].map((m) => m[1]);
  if (rest.replace(/\[[^\]]+\]/g, "").trim() !== "") return false;
  return parts.every((p) => matchAttrPart(el, p));
}

function matchesSelector(el, selector) {
  return selector.split(",").some((g) => matchGroup(el, g));
}

function findAll(root, selector) {
  const out = [];
  const walk = (el) => {
    for (const child of el.children) {
      if (matchesSelector(child, selector)) out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}

function makeNode({ tag = "DIV", attrs = {}, text = "", visible = true, rect = null, children = [], overflowY = undefined } = {}) {
  let shown = visible;
  const el = {
    tagName: tag.toUpperCase(),
    className: attrs.class || "",
    innerText: text,
    textContent: text,
    isConnected: true,
    clicked: false,
    focused: false,
    parentElement: null,
    children: [],
    overflowY,
    get visible() { return shown; },
    set visible(v) { shown = v; },
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
    getBoundingClientRect: () => {
      let n = el;
      while (n) {
        if (!n.visible) return { left: 0, top: 0, width: 0, height: 0 };
        n = n.parentElement;
      }
      return rect || { left: 0, top: 0, width: 12, height: 12 };
    },
    querySelectorAll: (selector) => findAll(el, selector),
    querySelector: (selector) => findAll(el, selector)[0] || null,
    focus() { el.focused = true; },
    click() { el.clicked = true; },
    dispatchEvent() { return true; },
  };
  for (const child of children) {
    child.parentElement = el;
    el.children.push(child);
  }
  return el;
}

function makeWindow() {
  return {
    getComputedStyle: (el) => {
      let n = el;
      while (n) {
        if (!n.visible) return { display: "none", visibility: "hidden", opacity: "0" };
        n = n.parentElement;
      }
      const out = { display: "block", visibility: "visible", opacity: "1" };
      if (typeof el.overflowY === "string") out.overflowY = el.overflowY;
      return out;
    },
    MouseEvent: class FakeMouseEvent {
      constructor(type, init) {
        this.type = type;
        this.bubbles = Boolean(init && init.bubbles);
      }
    },
  };
}

function runPageJs(js, doc, location, window) {
  return new Function("document", "location", "window", `"use strict"; return (${js});`)(doc, location, window);
}

const TARGET_URL = "https://chatgpt.com/c/target-1";
const TARGET_PATH = "/c/target-1";
const TARGET_BTN_RECT = { left: 100, top: 500, width: 20, height: 10 };
const OTHER_BTN_RECT = { left: 100, top: 50, width: 20, height: 10 };

function makeRow(href, { target = false } = {}) {
  const link = makeNode({ tag: "A", attrs: { href }, text: "chat " + href });
  const btn = makeNode({
    tag: "BUTTON", attrs: { "aria-label": "聊天操作" }, visible: true,
    rect: target ? TARGET_BTN_RECT : OTHER_BTN_RECT,
  });
  const row = makeNode({
    tag: "DIV", children: [makeNode({ tag: "DIV", children: [link] }), btn],
  });
  return { row, link, btn };
}

// 真正可滚的 nav: scrollTop 写入到底触发 debounce 加载, 写入值按浏览器
// 方式钳制到 [0, sh-ch], 只有值真正变化才触发加载.
function makeScrollingNav({ initialHrefs, batches, renderDelayMs = 50, startAtBottom = false }) {
  const nav = makeNode({ tag: "NAV", overflowY: "auto", children: initialHrefs.map((href) => makeRow(href, { target: href === TARGET_PATH }).row) });
  const queue = batches.map((batch) => [...batch]);
  let scrollTopValue = 0;
  let renderTimer = null;
  let rowCount = initialHrefs.length;
  nav.scrollsToBottom = 0;
  nav.scrollTopValues = [];
  const renderNextBatch = () => {
    renderTimer = null;
    if (scrollTopValue < nav.scrollHeight - nav.clientHeight) return;
    const batch = queue.shift();
    if (!batch) return;
    const parent = nav._rowParent || nav;
    for (const href of batch) {
      const made = makeRow(href, { target: href === TARGET_PATH });
      made.row.parentElement = parent;
      parent.children.push(made.row);
    }
    rowCount += batch.length;
  };
  Object.defineProperties(nav, {
    clientHeight: { value: 983 },
    // Row count, not direct children: in the wrapper shapes the rows
    // live inside a wrapper div, so children.length would read 1.
    scrollHeight: { get() { return rowCount * 50; } },
    scrollTop: {
      get() { return scrollTopValue; },
      set(v) {
        const clamped = Math.max(0, Math.min(v, nav.scrollHeight - nav.clientHeight));
        const changed = clamped !== scrollTopValue;
        scrollTopValue = clamped;
        nav.scrollTopValues.push(clamped);
        if (changed && clamped >= nav.scrollHeight - nav.clientHeight) {
          nav.scrollsToBottom += 1;
          if (renderTimer) clearTimeout(renderTimer);
          renderTimer = setTimeout(renderNextBatch, renderDelayMs);
        }
      },
    },
  });
  if (startAtBottom) scrollTopValue = nav.scrollHeight - nav.clientHeight;
  return { nav, dispose() { if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; } } };
}

// 不可滚包装元素: sh>ch 但 scrollTop 写入完全无效 (overflow:visible 在
// 真机上的行为 — 读回永远是 0; overflow:auto + no-op setter 模拟页面
// 重置 scrollTop 的形状). 写入尝试计数, 供断言"尝试过但没动".
function makeStuckWrapper(children, { overflowY = "visible" } = {}) {
  const w = makeNode({ tag: "DIV", overflowY, children });
  w.scrollTopAttempts = 0;
  Object.defineProperties(w, {
    clientHeight: { value: 500 },
    scrollHeight: { value: 2000 },
    scrollTop: {
      get() { return 0; },
      set() { w.scrollTopAttempts += 1; },
    },
  });
  return w;
}

function makeDoc(body, extra = {}) {
  const location = { pathname: TARGET_PATH };
  const doc = {
    title: "R34 - ChatGPT",
    body,
    querySelectorAll: (selector) => findAll(body, selector),
    querySelector: (selector) => findAll(body, selector)[0] || null,
    ...extra,
  };
  return { doc, location };
}

function otherHref(i) {
  return "/c/other-" + i;
}

function firstScreenHrefs(count) {
  const out = [];
  for (let i = 0; i < count; i += 1) out.push(otherHref(i));
  return out;
}

// Fast scroll tuning for phase 1 (10 s link wait): no grace, a scroll
// every 100 ms, cap 3, restore settle 2000 ms (the production default).
const FAST_PHASE1_SCROLL = { scroll: { maxScrolls: 3, throttleMs: 100, graceMs: 0, restoreSettleMs: 2000 } };
// Fast scroll tuning for the probe (500 ms link wait): no grace, a scroll
// every 100 ms, cap 3, restore settle 100 ms.
const FAST_PROBE_SCROLL = { scroll: { maxScrolls: 3, throttleMs: 100, graceMs: 0, restoreSettleMs: 100 } };

test("R34 probe: every candidate is stuck — honest failure with scrollTopStuck, not a silent zero-scroll (shape A without a real scroller)", async () => {
  // Wrapper passes the overflow check (overflow-y: auto) but its setter
  // never moves scrollTop, and there is no scrollable ancestor behind
  // it. Old code failed with bare { scrollerFound: true } — the R33
  // live signature — saying nothing about why zero scrolls happened.
  const rows = firstScreenHrefs(20).map((href) => makeRow(href).row);
  const wrapper = makeStuckWrapper(rows, { overflowY: "auto" });
  const body = makeNode({ tag: "BODY", children: [wrapper] });
  const { doc, location } = makeDoc(body);
  const res = await runPageJs(
    chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL, FAST_PROBE_SCROLL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "current_session_link_not_found");
  // The setter was tried and scrollTop never moved — that fact is now
  // in the diagnostics instead of being silently dropped. A container
  // WAS found (sticky scrollerFound), but no scroll ever happened.
  assert.deepEqual(res.diagnostics.scroll, { scrollerFound: true, scrollTopStuck: true });
  assert.equal(wrapper.scrollTopAttempts >= 1, true);
});

test("R34 phase 1: overflow:visible wrapper under the real scroller — skipped by the overflow check, deep target found (shape A)", async () => {
  const { nav, dispose } = makeScrollingNav({
    initialHrefs: firstScreenHrefs(20),
    batches: [
      [otherHref(20), otherHref(21), otherHref(22), otherHref(23), otherHref(24), otherHref(25)],
      [otherHref(26), otherHref(27), otherHref(28), otherHref(29), otherHref(30), TARGET_PATH],
    ],
  });
  try {
    const rows = [...nav.children];
    nav.children = [];
    const wrapper = makeStuckWrapper(rows, { overflowY: "visible" });
    wrapper.parentElement = nav;
    nav.children.push(wrapper);
    nav._rowParent = wrapper;
    for (const r of rows) r.parentElement = wrapper;
    const body = makeNode({ tag: "BODY", children: [nav] });
    const { doc, location } = makeDoc(body);
    const res = await runPageJs(
      chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL, FAST_PHASE1_SCROLL),
      doc, location, makeWindow(),
    );
    assert.equal(res.success, true);
    assert.deepEqual(res.rect, { x: 100, y: 500, width: 20, height: 10 });
    // Exactly two effective scrolls on the real nav — one per batch.
    assert.equal(nav.scrollsToBottom, 2);
    // The wrapper's setter was never even tried: the overflow check
    // rejected it at lookup time, so no stuck-list round-trip was needed.
    assert.equal(wrapper.scrollTopAttempts, 0);
    assert.equal("diagnostics" in res, false);
  } finally {
    dispose();
  }
});

test("R34 phase 1: wrapper passes the overflow check but its setter is a no-op — stuck-list skip falls through to the real scroller", async () => {
  const { nav, dispose } = makeScrollingNav({
    initialHrefs: firstScreenHrefs(20),
    batches: [
      [otherHref(20), otherHref(21), otherHref(22), otherHref(23), otherHref(24), otherHref(25)],
      [otherHref(26), otherHref(27), otherHref(28), otherHref(29), otherHref(30), TARGET_PATH],
    ],
  });
  try {
    const rows = [...nav.children];
    nav.children = [];
    // overflow-y: auto, so the lookup accepts it — only the failed
    // setter proves it cannot scroll, and the next lookup must skip it.
    const wrapper = makeStuckWrapper(rows, { overflowY: "auto" });
    wrapper.parentElement = nav;
    nav.children.push(wrapper);
    nav._rowParent = wrapper;
    for (const r of rows) r.parentElement = wrapper;
    const body = makeNode({ tag: "BODY", children: [nav] });
    const { doc, location } = makeDoc(body);
    const res = await runPageJs(
      chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL, FAST_PHASE1_SCROLL),
      doc, location, makeWindow(),
    );
    assert.equal(res.success, true);
    assert.deepEqual(res.rect, { x: 100, y: 500, width: 20, height: 10 });
    assert.equal(wrapper.scrollTopAttempts >= 1, true);
    assert.equal(nav.scrollsToBottom, 2);
    assert.equal("diagnostics" in res, false);
  } finally {
    dispose();
  }
});

test("R34 phase 1: target on the first screen succeeds without scrolling and never reports scrollTopStuck", async () => {
  const { nav, dispose } = makeScrollingNav({
    initialHrefs: [TARGET_PATH, ...firstScreenHrefs(19)],
    batches: [[otherHref(20), otherHref(21), otherHref(22)]],
    renderDelayMs: 300,
  });
  try {
    const body = makeNode({ tag: "BODY", children: [nav] });
    const { doc, location } = makeDoc(body);
    const res = await runPageJs(
      chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL),
      doc, location, makeWindow(),
    );
    assert.equal(res.success, true);
    assert.deepEqual(res.rect, { x: 100, y: 500, width: 20, height: 10 });
    assert.equal(nav.scrollsToBottom, 0);
    assert.equal("diagnostics" in res, false);
  } finally {
    dispose();
  }
});

test("R34 probe: real scroller already at max scrollTop — honest exhaustion, not stuck (shape B)", async () => {
  const { nav, dispose } = makeScrollingNav({
    initialHrefs: firstScreenHrefs(20),
    batches: [
      [otherHref(20), otherHref(21), otherHref(22), otherHref(23), otherHref(24), otherHref(25)],
      [otherHref(26), otherHref(27), otherHref(28), otherHref(29), otherHref(30), TARGET_PATH],
    ],
    // Reused tab left at the bottom: the setter is clamped to the same
    // value, so no scroll event fires and the loader never runs.
    startAtBottom: true,
  });
  try {
    const body = makeNode({ tag: "BODY", children: [nav] });
    const { doc, location } = makeDoc(body);
    const res = await runPageJs(
      chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL, FAST_PROBE_SCROLL),
      doc, location, makeWindow(),
    );
    assert.equal(res.success, false);
    assert.equal(res.reason, "current_session_link_not_found");
    // At the bottom is the right container with an exhausted list, not
    // a stuck one: noGrowthAfterSettle + restore-to-top, and no
    // scrollTopStuck / scrolledSteps. Old code reported bare
    // { scrollerFound: true } — the R33 live signature.
    // R36 shape C: the exhausted container is now counted, so
    // containersExhausted: 1 is part of the honest failure.
    assert.deepEqual(res.diagnostics.scroll, {
      scrollerFound: true,
      noGrowthAfterSettle: true,
      containersExhausted: 1,
      restoredToTop: true,
      targetVisibleAfterRestore: false,
      targetInDomAfterRestore: false,
    });
    assert.equal("scrollTopStuck" in res.diagnostics.scroll, false);
    assert.equal(nav.scrollTop, 0);
  } finally {
    dispose();
  }
});

test("R34 probe: truly no scrollable container — honest failure, scrollerFound false, never scrollTopStuck", async () => {
  const rows = firstScreenHrefs(20).map((href) => makeRow(href).row);
  const flat = makeNode({ tag: "DIV", children: rows });
  const body = makeNode({ tag: "BODY", children: [flat] });
  const { doc, location } = makeDoc(body);
  const res = await runPageJs(
    chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL, FAST_PROBE_SCROLL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "current_session_link_not_found");
  // No container was ever found, so no setter was ever tried: the
  // failure must not be rewritten as scrollTopStuck (or as success).
  assert.deepEqual(res.diagnostics.scroll, { scrollerFound: false });
});

test("R34 probe: parent chain broken — document.scrollingElement fallback loads the batches (shape F)", async () => {
  const flat = makeNode({ tag: "DIV", children: firstScreenHrefs(20).map((href) => makeRow(href).row) });
  flat.parentElement = null; // Chain broken (e.g. shadow boundary): the
  // walk up from a link reaches no scrollable ancestor at all.
  const queue = [
    [otherHref(20), otherHref(21), otherHref(22), otherHref(23), otherHref(24), otherHref(25)],
    [otherHref(26), otherHref(27), otherHref(28), otherHref(29), otherHref(30), TARGET_PATH],
  ];
  let top = 0;
  let timer = null;
  const win = makeNode({ tag: "HTML", overflowY: "auto" });
  Object.defineProperties(win, {
    clientHeight: { value: 983 },
    scrollHeight: { get() { return flat.children.length * 50; } },
    scrollTop: {
      get() { return top; },
      set(v) {
        const clamped = Math.max(0, Math.min(v, win.scrollHeight - win.clientHeight));
        const changed = clamped !== top;
        top = clamped;
        if (changed && clamped >= win.scrollHeight - win.clientHeight) {
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => {
            timer = null;
            if (top < win.scrollHeight - win.clientHeight) return;
            const batch = queue.shift();
            if (!batch) return;
            for (const href of batch) {
              const made = makeRow(href, { target: href === TARGET_PATH });
              made.row.parentElement = flat;
              flat.children.push(made.row);
            }
          }, 50);
        }
      },
    },
  });
  const body = makeNode({ tag: "BODY", children: [flat] });
  const { doc, location } = makeDoc(body, { scrollingElement: win });
  try {
    const res = await runPageJs(
      chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL, FAST_PROBE_SCROLL),
      doc, location, makeWindow(),
    );
    // Old code failed here with { scrollerFound: false } — it never
    // looked at document.scrollingElement.
    assert.equal(res.success, true);
    assert.deepEqual(res.rect, { x: 100, y: 500, width: 20, height: 10 });
  } finally {
    if (timer) clearTimeout(timer);
  }
});

test("R34 shared text: phase 1, legacy and probe inline the same scroll fragment with the overflow check, stuck list, scrollingElement fallback and scrollTopStuck", () => {
  const start = "// R30 sidebar scroll — begin";
  const end = "// R30 sidebar scroll — end";
  const extract = (js) => js.slice(js.indexOf(start), js.indexOf(end) + end.length);
  const phase1 = chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL);
  const legacy = chatgptAdapter.buildDeleteConversationJs(TARGET_URL);
  const probe = chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL);
  assert.ok(phase1.includes(start));
  assert.ok(legacy.includes(start));
  assert.ok(probe.includes(start));
  // One definition, three use sites — the fragment text is identical.
  assert.equal(extract(phase1), extract(legacy));
  assert.equal(extract(phase1), extract(probe));
  // The R34 mechanisms live in that one fragment, so all three paths
  // carry them; the R33 settle gate and diagnostics are untouched.
  for (const js of [phase1, legacy, probe]) {
    assert.ok(js.includes("isScrollableContainer"));
    assert.ok(js.includes("overflowY"));
    assert.ok(js.includes("stuckContainers"));
    assert.ok(js.includes("scrollTopStuck"));
    assert.ok(js.includes("scrollingElement"));
    assert.ok(js.includes("describeSidebarScrollFailure"));
    assert.ok(js.includes("targetSeenDuringScroll"));
    assert.ok(js.includes("restoreSettleMs: 2000"));
    assert.ok(js.includes("grewSinceLastScroll"));
    assert.ok(js.includes("noGrowthAfterSettle"));
    assert.ok(js.includes("linksSeen"));
    assert.ok(js.includes("linksAtLastScroll"));
  }
  // Both link waits return the diagnostics on failure (same shape).
  assert.ok(phase1.includes("const scrollDiagnostics = describeSidebarScrollFailure();"));
  assert.ok(legacy.includes("const scrollDiagnostics = describeSidebarScrollFailure();"));
  // Production bounds are unchanged: cap 5, throttle 500 ms,
  // grace 300 ms, restore settle 2000 ms. The cap still counts
  // effective scrolls only — it was not raised.
  assert.ok(phase1.includes("maxScrolls: 5"));
  assert.ok(phase1.includes("throttleMs: 500"));
  assert.ok(phase1.includes("graceMs: 300"));
  assert.ok(phase1.includes("restoreSettleMs: 2000"));
  // Phase-1 scroll tuning is honoured when passed (fast tests above).
  const fastPhase1 = chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL, FAST_PHASE1_SCROLL);
  assert.ok(fastPhase1.includes("maxScrolls: 3"));
  assert.ok(fastPhase1.includes("throttleMs: 100"));
  // Phase-1 waits are untouched: 10 s link wait, 4 s button wait.
  assert.ok(phase1.includes("}, 10000);"));
  assert.ok(phase1.includes("}, 4000);"));
});
