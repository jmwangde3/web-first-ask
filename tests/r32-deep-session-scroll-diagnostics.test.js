import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";
import { deleteOneOffConversation } from "../src/engines/cdp-cleanup.js";

// ---------------------------------------------------------------------------
// R32 — 深层会话 6b09e4a1 删除失败: 滚动诊断 + 延迟滚回顶部.
//
// R31 真机证据 (目标 072342d): `cleanup --url .../c/6b09e4a1-...` 两次
// current_session_link_not_found, 失败输出里没有任何滚动诊断字段;
// 只读探针: 侧边栏首屏 19 条, 一次滚动 + 1.2 s 后目标出现 (索引 21),
// 另一次滚动 + 1.6 s 仍未出现 — 懒加载时序不稳定.
//
// 诊断先行: 链接等待失败时 diagnostics.scroll 快照滚动状态
// (scrolledSteps / scrollerFound / targetSeenDuringScroll /
// restoredToTop / targetVisibleAfterRestore / targetInDomAfterRestore),
// 只在有真实值时建键 (r18/r21 规则); 成功路径不附加.
// 判读: targetSeenDuringScroll=true + restoredToTop=true +
// targetInDomAfterRestore=false = 目标在滚动中加载出来、滚回顶部后被
// 卸载 (虚拟化指纹); targetSeenDuringScroll 缺席 + scrolledSteps 到
// 上限 = 滚了也没加载出来 (懒加载太慢 / 会话太深).
//
// 根因 (本文件 mock 复现, 见测试 1): R30 的滚回顶部在最后一次滚动后
// 仅 ~500 ms (一次节流间隔) 就触发, 而懒加载渲染要 1.2 s 以上 —
// 渲染完成前视口已被拉回顶部, 虚拟化列表随即卸载刚加载的行, 之后
// 7 s 的轮询只看首屏, 目标再也找不到. 修法: 滚回顶部只在最后一次
// 滚动过去 restoreSettleMs (默认 2000 ms, 覆盖 1.2 s / 1.6 s 的观测)
// 后才执行; 视口在渲染窗口内一直停在底部, 目标渲染出来就被轮询命中.
// 滚回顶部本身保留: 首屏渲染慢、目标初始未挂载时它仍是顶部目标的兜底.
// 本文件用 mock DOM 覆盖, 不碰真机. 旧代码 (stash) 下测试 1 失败:
// 恢复在渲染前触发, 渲染被跳过, 10 s 等满后仍 current_session_link_not_found.
// ---------------------------------------------------------------------------

// --- Minimal fake DOM (adapted from tests/r30-sidebar-scroll-load.test.js) ---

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

function makeRow(href, { target = false, hiddenLink = false } = {}) {
  const link = makeNode({ tag: "A", attrs: { href }, text: "chat " + href, visible: !hiddenLink });
  const btn = makeNode({
    tag: "BUTTON", attrs: { "aria-label": "聊天操作" }, visible: true,
    rect: target ? TARGET_BTN_RECT : OTHER_BTN_RECT,
  });
  const row = makeNode({
    tag: "DIV", children: [makeNode({ tag: "DIV", children: [link] }), btn],
  });
  return { row, link, btn };
}

// Sidebar with a virtualised, debounced lazy loader (the R31 shape):
// setting scrollTop to the bottom schedules the next batch
// renderDelayMs later, and each further scroll restarts the timer — the
// batch only materialises once scrolling stops. A batch only renders
// while the viewport is still at the bottom; setting scrollTop to 0
// (restore-to-top) unmounts every row below the first screen AND makes
// any still-pending render a no-op, because the window is back on top.
// No aria-current link anywhere, as in the live probe.
function makeSidebarDocument({ initialHrefs, batches, renderDelayMs = 300, hiddenTarget = false }) {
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
      const made = makeRow(href, { target: isTarget, hiddenLink: hiddenTarget && isTarget });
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
    title: "Reply Exactly R32 - ChatGPT",
    body,
    querySelectorAll: (selector) => findAll(body, selector),
    querySelector: (selector) => findAll(body, selector)[0] || null,
  };
  return {
    doc, location, nav, rows,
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
// timing arithmetic is: old code restores ~500 ms after its last scroll
// (one production throttle interval), before the 1200 ms render, and
// fails; new code holds the viewport down for the 2000 ms settle, the
// render lands inside it, and the next poll finds the target. The test
// therefore goes red on pre-R32 code (full 10 s wait, then failure) and
// green in ~1.7 s on fixed code.
const FAST_PHASE1_SCROLL = { scroll: { maxScrolls: 3, throttleMs: 100, graceMs: 0, restoreSettleMs: 2000 } };
// Fast scroll tuning for the probe (500 ms link wait): no grace, a scroll
// every 100 ms, cap 3, restore settle 100 ms, so the cap-exhaustion
// restore fires inside one probe run.
const FAST_PROBE_SCROLL = { scroll: { maxScrolls: 3, throttleMs: 100, graceMs: 0, restoreSettleMs: 100 } };

test("R32 phase 1: deep target rendered late after scrolling is found — delayed restore keeps it mounted (R31 6b09e4a1 shape)", async () => {
  const { doc, location, nav, rows, dispose } = makeSidebarDocument({
    initialHrefs: firstScreenHrefs(20),
    batches: [
      [otherHref(20), otherHref(21), otherHref(22), otherHref(23), otherHref(24), TARGET_PATH],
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
    // Scrolling happened, the sidebar was never restored to the top
    // before the target was found, and phase 1 never clicks anything.
    // R33: one effective scroll — the two further attempts the old code
    // made before the render landed were no-ops (same scrollTop) that
    // only restarted the mock's render timer, so they are skipped while
    // waiting for growth and the batch renders at 1.2 s, not 1.4 s.
    assert.equal(nav.scrollsToBottom, 1);
    assert.equal(nav.scrollTopValues.includes(0), false);
    assert.equal(rows.every((r) => r.btn.clicked === false), true);
  } finally {
    dispose();
  }
});

test("R32 probe: target never appears — failure carries scroll diagnostics and restore still happens", async () => {
  const { doc, location, nav, dispose } = makeSidebarDocument({
    initialHrefs: firstScreenHrefs(20),
    batches: [],
    renderDelayMs: 300,
  });
  try {
    const res = await runPageJs(
      chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL, FAST_PROBE_SCROLL),
      doc, location, makeWindow(),
    );
    assert.equal(res.success, false);
    assert.equal(res.reason, "current_session_link_not_found");
    // R33: one effective scroll, then a full render window with no
    // growth — the list is read as exhausted, restore ran, and the
    // target is neither visible nor in the DOM after restore. The
    // target was never seen in the DOM at all, so that key is absent
    // (no-signal-no-key) rather than false. linksSeen records that
    // loading stopped at the 20 first-screen links.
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
    // The sidebar really was restored to the top once.
    assert.equal(nav.scrollTop, 0);
    assert.equal(nav.scrollTopValues.includes(0), true);
  } finally {
    dispose();
  }
});

test("R32 probe: target in the DOM but never visible, then unmounted by restore — diagnostics show the virtualisation fingerprint", async () => {
  const { doc, location, nav, dispose } = makeSidebarDocument({
    initialHrefs: firstScreenHrefs(20),
    batches: [
      [otherHref(20), otherHref(21), otherHref(22), otherHref(23), otherHref(24), TARGET_PATH],
    ],
    renderDelayMs: 50,
    hiddenTarget: true,
  });
  try {
    const res = await runPageJs(
      chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL, FAST_PROBE_SCROLL),
      doc, location, makeWindow(),
    );
    assert.equal(res.success, false);
    assert.equal(res.reason, "current_session_link_not_found");
    // The target href was in the DOM while scrolled down (a poll saw
    // it) yet is gone after restore-to-top: it loaded, then the restore
    // unmounted it — the R31 mechanism, now visible in diagnostics
    // instead of a bare reason code.
    // R33: two effective scrolls — the first loads the batch, the
    // second reaches the new bottom and finds the queue empty; a full
    // render window later the list reads as exhausted and restores.
    assert.equal(res.diagnostics.scroll.scrolledSteps, 2);
    assert.equal(res.diagnostics.scroll.scrollerFound, true);
    assert.equal(res.diagnostics.scroll.linksSeen, 26);
    assert.equal(res.diagnostics.scroll.noGrowthAfterSettle, true);
    assert.equal(res.diagnostics.scroll.targetSeenDuringScroll, true);
    assert.equal(res.diagnostics.scroll.restoredToTop, true);
    assert.equal(res.diagnostics.scroll.targetVisibleAfterRestore, false);
    assert.equal(res.diagnostics.scroll.targetInDomAfterRestore, false);
    assert.equal(nav.unmountedRows > 0, true);
  } finally {
    dispose();
  }
});

test("R32 probe: restore does not fire before its settle window", async () => {
  const { doc, location, nav, dispose } = makeSidebarDocument({
    initialHrefs: firstScreenHrefs(20),
    batches: [],
    renderDelayMs: 300,
  });
  try {
    const res = await runPageJs(
      chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL, {
        scroll: { maxScrolls: 3, throttleMs: 100, graceMs: 0, restoreSettleMs: 100000 },
      }),
      doc, location, makeWindow(),
    );
    assert.equal(res.success, false);
    assert.equal(res.reason, "current_session_link_not_found");
    // One effective scroll happened and a container was found, but
    // the restore settle never elapsed inside the probe, so no restore
    // ran and no post-restore keys exist at all. R33: no further scroll
    // happens either — the code waits out the settle window for growth
    // instead of spending the cap on the same unmoving bottom.
    assert.deepEqual(res.diagnostics.scroll, {
      scrolledSteps: 1,
      scrollerFound: true,
      linksSeen: 20,
      linksAtLastScroll: 20,
    });
    assert.equal(nav.scrollTopValues.includes(0), false);
  } finally {
    dispose();
  }
});

test("R32 phase 1: target on the first screen succeeds without scrolling and without diagnostics", async () => {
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

test("R32 shared text: phase 1, legacy and probe inline the same scroll fragment with diagnostics + delayed restore", () => {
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
  // The diagnostics snapshot and the delayed restore live in that one
  // fragment, so all three paths carry them.
  for (const js of [phase1, legacy, probe]) {
    assert.ok(js.includes("describeSidebarScrollFailure"));
    assert.ok(js.includes("targetSeenDuringScroll"));
    assert.ok(js.includes("restoreSettleMs: 2000"));
  }
  // Both link waits return the diagnostics on failure (same shape).
  assert.ok(phase1.includes("const scrollDiagnostics = describeSidebarScrollFailure();"));
  assert.ok(legacy.includes("const scrollDiagnostics = describeSidebarScrollFailure();"));
  // Production bounds in the phase-1 text: cap 5, throttle 500 ms,
  // grace 300 ms, restore settle 2000 ms.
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

// --- del-level passthrough (r18 pattern): the adapter's diagnostics.scroll
// must reach result.cleanup through failResult's value?.diagnostics spread.

async function withHome(run) {
  const home = await mkdtemp(path.join(os.tmpdir(), "wfa-r32-cleanup-diag-"));
  try {
    return await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const CHATGPT_ONE_OFF = "https://chatgpt.com/c/one-off-1";

function fakeDelete(evalValue) {
  return {
    home: null, // set by caller
    provider: "chatgpt",
    conversationUrl: CHATGPT_ONE_OFF,
    recover: async () => ({ chrome: { port: 9222 } }),
    connect: async () => ({
      send: async (method) => {
        if (method === "Runtime.evaluate") return { result: { value: evalValue } };
        if (method === "Target.closeTarget") return {};
        throw new Error(`unexpected CDP ${method}`);
      },
      close: () => {},
    }),
    driver: { openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }) },
    adapters: {
      chatgpt: { buildDeleteConversationJs: (url) => `delete(${JSON.stringify(url)})` },
    },
  };
}

test("R32 del: scroll diagnostics pass through cleanup into result.cleanup", async () => {
  await withHome(async (home) => {
    const res = await deleteOneOffConversation({
      ...fakeDelete({
        success: false,
        reason: "current_session_link_not_found",
        diagnostics: {
          scroll: {
            scrolledSteps: 5,
            scrollerFound: true,
            targetSeenDuringScroll: true,
            restoredToTop: true,
            targetVisibleAfterRestore: false,
            targetInDomAfterRestore: false,
          },
        },
      }),
      home,
    });
    // Still an honest failure: diagnostics never rewrite the outcome.
    assert.equal(res.status, "failed");
    assert.equal(res.reason, "current_session_link_not_found");
    assert.deepEqual(res.diagnostics.scroll, {
      scrolledSteps: 5,
      scrollerFound: true,
      targetSeenDuringScroll: true,
      restoredToTop: true,
      targetVisibleAfterRestore: false,
      targetInDomAfterRestore: false,
    });
  });
});

test("R32 del: a link failure without scroll signal adds no diagnostics key", async () => {
  await withHome(async (home) => {
    const res = await deleteOneOffConversation({
      ...fakeDelete({ success: false, reason: "current_session_link_not_found" }),
      home,
    });
    assert.equal(res.status, "failed");
    assert.equal(res.reason, "current_session_link_not_found");
    assert.equal("diagnostics" in res, false);
  });
});
