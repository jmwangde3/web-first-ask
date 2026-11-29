import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";

// ---------------------------------------------------------------------------
// R33 — 深层会话 6b09e4a1 仍未删除: 滚动机制问题, 不是覆盖上限.
//
// R32 真机证据 (目标 ca56c2d, REPORT-c44e4eb7.md §九): 删除失败,
// diagnostics.scroll = { scrolledSteps: 5, scrollerFound: true,
// restoredToTop: true, targetVisibleAfterRestore: false,
// targetInDomAfterRestore: false }, targetSeenDuringScroll 缺席; 只读探
// 针: 首屏 19 条, 滚动 6 次后累计仍是 21 条, 目标 href 始终不在 DOM.
// R31 里同一目标一次滚动 + 1.2 s 后出现在索引 21 — 本轮已不可复现.
//
// Mock 对照实验 (改动前跑的, 见 src/browser/adapters/chatgpt.js 头部
// R33 注释, 实验脚本 /tmp/r33-experiment.mjs):
//  - E6 逐批加载器 (debounce: 每次滚到底重启 1200 ms 渲染定时器) +
//    目标在第 2 批 + 生产默认值: 旧逻辑失败, 10 s 等满, 诊断与 R32 真
//    机一字不差. 机理: 5 次滚动全发生在首批渲染出来之前, 预算在渲染
//    前花完; 滚回顶部卸载首批后, 再也没有滚动去要第 2 批.
//  - E3 列表在 21 条耗尽、目标不存在: 旧逻辑失败, 且诊断与"目标在第
//    2 批"的 E1 一字不差 — 旧诊断分不清"目标在下一批"与"列表已耗尽".
//  - E4 延迟渲染 1200 ms、目标在第 1 批: 旧逻辑成功; E5 非重启式加
//    载器 + 目标第 2 批 + 生产默认值: 旧逻辑成功 — 旧逻辑只在某次滚
//    动恰好落在渲染之后时才有效.
// 结论: (a) 不能断定列表在 21 条耗尽 (R31 证明它能超过 21 条, 探针
// 19→21 证明加载器对滚动有响应, 两轮之间新建的会话还把目标推深了一
// 批); (b) 是: 滚动改成渐进式 — 滚一次, 等该批渲染出来 (链接数 /
// scrollHeight 增长) 再滚下一次; (c) 是: 持续滚动直到目标出现或一
// 个完整渲染窗口内无增长, 再滚回顶部兜底; 上限仍是 5 次有效滚动,
// 不盲目加次数. 诊断新增 linksSeen (等待中最大 /c/ 链接数) 与
// noGrowthAfterSettle (一个渲染窗口内无增长), 只加诊断, 不决定成败.
// 本文件用 mock DOM 覆盖, 不碰真机. 旧代码 (stash) 下测试 1/2/4/5/6
// 变红 (测试 1 要等满 10 s 才失败, 测试 3 首屏行为不变仍通过).
// ---------------------------------------------------------------------------

// --- Minimal fake DOM (adapted from tests/r32-deep-session-scroll-diagnostics.test.js) ---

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

function makeNode({ tag = "DIV", attrs = {}, text = "", visible = true, rect = null, children = [] } = {}) {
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
      return { display: "block", visibility: "visible", opacity: "1" };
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

// Sidebar with a virtualised, debounced lazy loader (the R31/R32 shape):
// setting scrollTop to the bottom schedules the next batch
// renderDelayMs later, and each further scroll restarts the timer — the
// batch only materialises once scrolling stops. A batch only renders
// while the viewport is still at the bottom; setting scrollTop to 0
// (restore-to-top) unmounts every row below the first screen AND makes
// any still-pending render a no-op, because the window is back on top.
// No aria-current link anywhere, as in the live probe.
function makeSidebarDocument({ initialHrefs, batches, renderDelayMs = 300 }) {
  const location = { pathname: TARGET_PATH };
  const rows = initialHrefs.map((href) => makeRow(href, { target: href === TARGET_PATH }));
  const nav = makeNode({ tag: "NAV", children: rows.map((r) => r.row) });
  const queue = batches.map((batch) => [...batch]);
  let scrollTopValue = 0;
  let renderTimer = null;
  nav.scrollsToBottom = 0;
  nav.scrollTopValues = [];
  nav.unmountedRows = 0;
  const FIRST_SCREEN_ROWS = 20;
  const renderNextBatch = () => {
    renderTimer = null;
    // Virtualised list: a deep batch only renders while the viewport is
    // still at the bottom; after a restore-to-top the window is back on
    // the first screen and the deep rows never materialise.
    if (scrollTopValue < nav.scrollHeight - nav.clientHeight) return;
    const batch = queue.shift();
    if (!batch) return;
    for (const href of batch) {
      const isTarget = href === TARGET_PATH;
      const made = makeRow(href, { target: isTarget });
      made.row.parentElement = nav;
      nav.children.push(made.row);
      rows.push(made);
    }
  };
  Object.defineProperties(nav, {
    clientHeight: { value: 983 },
    scrollHeight: { get() { return nav.children.length * 50; } },
    scrollTop: {
      get() { return scrollTopValue; },
      set(v) {
        scrollTopValue = v;
        nav.scrollTopValues.push(v);
        if (v >= nav.scrollHeight - nav.clientHeight) {
          nav.scrollsToBottom += 1;
          // Debounced lazy load: each scroll restarts the render timer.
          if (renderTimer) clearTimeout(renderTimer);
          renderTimer = setTimeout(renderNextBatch, renderDelayMs);
        } else if (v === 0) {
          // Restore-to-top: the virtualised list unmounts rows below
          // the first screen.
          const removed = nav.children.splice(FIRST_SCREEN_ROWS);
          nav.unmountedRows += removed.length;
          rows.splice(FIRST_SCREEN_ROWS);
        }
      },
    },
  });
  const body = makeNode({ tag: "BODY", text: "", children: [nav] });
  const doc = {
    title: "Reply Exactly R33 - ChatGPT",
    body,
    querySelectorAll: (selector) => findAll(body, selector),
    querySelector: (selector) => findAll(body, selector)[0] || null,
  };
  return {
    doc, location, nav, rows,
    linkCount: () => findAll(body, 'a[href^="/c/"]').length,
    dispose() { if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; } },
  };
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
// The render delay below is 1200 ms — the R31 live observation — so the
// timing arithmetic for the new code is: scroll 1, batch 1 renders at
// ~1.2 s, scroll 2 (growth seen) loads batch 2, target found at ~2.5 s.
// Old code spent all 3 scrolls by ~0.2 s (each restarting the render
// timer), restored at ~2.2 s and unmounted batch 1, then failed at 10 s.
const FAST_PHASE1_SCROLL = { scroll: { maxScrolls: 3, throttleMs: 100, graceMs: 0, restoreSettleMs: 2000 } };
// Fast scroll tuning for the probe (500 ms link wait): no grace, a scroll
// every 100 ms, cap 3, restore settle 100 ms, so the cap-exhaustion /
// no-growth restore fires inside one probe run.
const FAST_PROBE_SCROLL = { scroll: { maxScrolls: 3, throttleMs: 100, graceMs: 0, restoreSettleMs: 100 } };

test("R33 phase 1: deep target in the second batch is found — scroll, wait for the batch, scroll again (R32 6b09e4a1 shape)", async () => {
  const { doc, location, nav, rows, dispose } = makeSidebarDocument({
    initialHrefs: firstScreenHrefs(20),
    batches: [
      [otherHref(20), otherHref(21), otherHref(22), otherHref(23), otherHref(24), otherHref(25)],
      [otherHref(26), otherHref(27), otherHref(28), otherHref(29), otherHref(30), TARGET_PATH],
    ],
    // R31 live: one scroll + 1.2 s until the target appeared.
    renderDelayMs: 1200,
  });
  try {
    const res = await runPageJs(
      chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL, FAST_PHASE1_SCROLL),
      doc, location, makeWindow(),
    );
    assert.equal(res.success, true);
    // The button returned belongs to the target row — not a neighbour's.
    assert.deepEqual(res.rect, { x: 100, y: 500, width: 20, height: 10 });
    assert.equal(res.menuButton.tag, "BUTTON");
    assert.equal(res.menuButton.ariaLabel, "聊天操作");
    // Exactly two effective scrolls: one per batch. The old code fired
    // three no-op scrolls before the first batch rendered and never
    // reached the second batch. No restore happened (the target was
    // found first), and phase 1 never clicks anything.
    assert.equal(nav.scrollsToBottom, 2);
    assert.equal(nav.scrollTopValues.includes(0), false);
    assert.equal(rows.every((r) => r.btn.clicked === false), true);
  } finally {
    dispose();
  }
});

test("R33 probe: list stops at 21 links — honest failure with linksSeen + noGrowthAfterSettle (E3 shape)", async () => {
  const { doc, location, nav, rows, linkCount, dispose } = makeSidebarDocument({
    initialHrefs: firstScreenHrefs(20),
    // One 1-row batch, then nothing: the list ends at 21 links and the
    // target is beyond what the sidebar will ever load.
    batches: [[otherHref(20)]],
    renderDelayMs: 50,
  });
  try {
    const res = await runPageJs(
      chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL, FAST_PROBE_SCROLL),
      doc, location, makeWindow(),
    );
    assert.equal(res.success, false);
    assert.equal(res.reason, "current_session_link_not_found");
    // The list grew once (20 -> 21) and then stopped: two effective
    // scrolls, a full render window with no further growth, restore to
    // the top. The new diagnostics say exactly how far loading got
    // (linksSeen 21) and that it stopped (noGrowthAfterSettle) — the
    // two facts the R32 live failure could not tell apart.
    assert.deepEqual(res.diagnostics.scroll, {
      scrolledSteps: 2,
      scrollerFound: true,
      linksSeen: 21,
      linksAtLastScroll: 21,
      noGrowthAfterSettle: true,
      restoredToTop: true,
      targetVisibleAfterRestore: false,
      targetInDomAfterRestore: false,
    });
    assert.equal("targetSeenDuringScroll" in res.diagnostics.scroll, false);
    assert.equal(linkCount(), 20);
    assert.equal(nav.scrollTop, 0);
    assert.equal(nav.scrollTopValues.includes(0), true);
    assert.equal(rows.every((r) => r.btn.clicked === false), true);
  } finally {
    dispose();
  }
});

test("R33 phase 1: target on the first screen succeeds without scrolling and without diagnostics", async () => {
  const { doc, location, nav, rows, dispose } = makeSidebarDocument({
    initialHrefs: [TARGET_PATH, ...firstScreenHrefs(19)],
    batches: [[otherHref(20), otherHref(21), otherHref(22)]],
    renderDelayMs: 300,
  });
  try {
    const res = await runPageJs(
      chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL),
      doc, location, makeWindow(),
    );
    assert.equal(res.success, true);
    assert.deepEqual(res.rect, { x: 100, y: 500, width: 20, height: 10 });
    assert.equal(nav.scrollsToBottom, 0);
    // Success output shape is unchanged: no diagnostics key at all.
    assert.equal("diagnostics" in res, false);
    assert.equal(rows.every((r) => r.btn.clicked === false), true);
  } finally {
    dispose();
  }
});

test("R33 phase 1: target in the first batch still found after one effective scroll — no regression from the settle gate", async () => {
  const { doc, location, nav, rows, dispose } = makeSidebarDocument({
    initialHrefs: firstScreenHrefs(20),
    batches: [
      [otherHref(20), otherHref(21), otherHref(22), otherHref(23), otherHref(24), TARGET_PATH],
    ],
    renderDelayMs: 1200,
  });
  try {
    const res = await runPageJs(
      chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL, FAST_PHASE1_SCROLL),
      doc, location, makeWindow(),
    );
    assert.equal(res.success, true);
    assert.deepEqual(res.rect, { x: 100, y: 500, width: 20, height: 10 });
    // One effective scroll loads the batch; the old code fired three
    // scroll attempts before the render landed. The target is found
    // either way — only the wasted attempts are gone.
    assert.equal(nav.scrollsToBottom, 1);
    assert.equal(nav.scrollTopValues.includes(0), false);
    assert.equal(rows.every((r) => r.btn.clicked === false), true);
  } finally {
    dispose();
  }
});

test("R33 probe: render slower than the settle window reads as no-growth — honest failure, documented boundary", async () => {
  const { doc, location, nav, rows, dispose } = makeSidebarDocument({
    initialHrefs: firstScreenHrefs(20),
    batches: [
      [otherHref(20), otherHref(21), otherHref(22), otherHref(23), otherHref(24), TARGET_PATH],
    ],
    // The batch would render at 300 ms, but the probe's settle window
    // is 100 ms: the wait ends, the list is read as exhausted, and the
    // restore-to-top makes the pending render a no-op. Production uses
    // a 2000 ms window, which covers the observed 1.2 s / 1.6 s renders;
    // a render slower than the window is still an honest failure, not
    // a fabricated success — the boundary is the window, not the target.
    renderDelayMs: 300,
  });
  try {
    const res = await runPageJs(
      chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL, FAST_PROBE_SCROLL),
      doc, location, makeWindow(),
    );
    assert.equal(res.success, false);
    assert.equal(res.reason, "current_session_link_not_found");
    assert.deepEqual(res.diagnostics.scroll, {
      scrolledSteps: 1,
      scrollerFound: true,
      linksSeen: 20,
      linksAtLastScroll: 20,
      noGrowthAfterSettle: true,
      restoredToTop: true,
      targetVisibleAfterRestore: false,
      targetInDomAfterRestore: false,
    });
    assert.equal("targetSeenDuringScroll" in res.diagnostics.scroll, false);
    assert.equal(nav.scrollTop, 0);
    assert.equal(rows.every((r) => r.btn.clicked === false), true);
  } finally {
    dispose();
  }
});

test("R33 shared text: phase 1, legacy and probe inline the same scroll fragment with settle-aware scrolling + new diagnostics", () => {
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
  // The settle gate, the effective-scroll budget and the new diagnostics
  // live in that one fragment, so all three paths carry them.
  for (const js of [phase1, legacy, probe]) {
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
