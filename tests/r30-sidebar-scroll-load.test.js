import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";

// ---------------------------------------------------------------------------
// R30 — ChatGPT 删除: 侧边栏懒加载, 滚动加载目标链接.
//
// 真机复现 (muse c647f94 / neon 0f33f71): 侧边栏首屏只渲染 20 条会话,
// 不滚动就不会加载更早的条目; 删除入口只在 DOM 里找当前会话链接, 10 s
// 拿不到就 current_session_link_not_found, 所以任何不在首屏的会话都必然
// 删失败. 修复: 链接等待的每次未命中时 (节流后) 把侧边栏滚动容器滚到
// 底, 让懒加载追加条目, 再走原有的 href + 可见校验. 滚动只负责"让链接
// 出现在 DOM 里", 绝不改变"按 href 等于当前 pathname 且可见才认"的规则.
// 有界: 阶段一最多滚动 5 次 (每次间隔 ≥500 ms, 首次在 300 ms 后),
// 全部发生在原有的 10 s 链接等待内; 到上限仍未出现时如实失败.
// 本文件用 mock DOM 覆盖: 滚动后目标出现则删除继续; 滚到上限仍未出现
// 则如实失败; 滚动后仍按 href 校验, 绝不点别的会话的按钮; 首屏就有
// 目标时不滚动. 不碰真机.
// ---------------------------------------------------------------------------

// --- Minimal fake DOM (adapted from tests/r22-chatgpt-delete-settle.test.js) ---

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
// The target's menu button carries a distinctive rect, so a test can prove
// the returned button belongs to the target row — not a neighbour's.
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

// Sidebar: a NAV whose scrollHeight grows as rows are appended (50 px per
// row, 20 rows = 1000 > clientHeight 983, so it is scrollable from the
// start — the live probe's shape: 20 links, scrollHeight 1038 /
// clientHeight 983). Setting scrollTop to the bottom appends the next
// batch synchronously, mimicking the lazy loader; setting it to 0 is the
// restore-to-top. No aria-current link anywhere, as in the live probe.
function makeSidebarDocument({ initialHrefs, batches }) {
  const location = { pathname: TARGET_PATH };
  const rows = initialHrefs.map((href) => makeRow(href, { target: href === TARGET_PATH }));
  const nav = makeNode({ tag: "NAV", children: rows.map((r) => r.row) });
  const queue = batches.map((batch) => [...batch]);
  let scrollTopValue = 0;
  nav.scrollsToBottom = 0;
  nav.scrollTopValues = [];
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
          const batch = queue.shift();
          if (batch) {
            for (const href of batch) {
              const isTarget = href === TARGET_PATH;
              const made = makeRow(href, { target: isTarget });
              made.row.parentElement = nav;
              nav.children.push(made.row);
              rows.push(made);
            }
          }
        }
      },
    },
  });
  const body = makeNode({ tag: "BODY", text: "", children: [nav] });
  const doc = {
    title: "Reply Exactly R20 NAMED - ChatGPT",
    body,
    querySelectorAll: (selector) => findAll(body, selector),
    querySelector: (selector) => findAll(body, selector)[0] || null,
  };
  return { doc, location, nav, rows };
}

function otherHref(i) {
  return "/c/other-" + i;
}

function firstScreenHrefs(count) {
  const out = [];
  for (let i = 0; i < count; i += 1) out.push(otherHref(i));
  return out;
}

// Fast scroll tuning for the probe (500 ms link wait): no grace, a scroll
// every 100 ms, cap 3 — the cap is reached inside one probe run, so the
// exhaustion path is exercised without a 10 s phase-1 wait. R32 adds the
// restore settle to the fast tuning (100 ms): the production restore
// settle is 2000 ms, which a 500 ms probe can never reach, so the probe
// would never restore at all without it. Production defaults (grace
// 300 ms / throttle 500 ms / cap 5 / restore settle 2000 ms) are asserted
// on the generated phase-1 text below and used by the phase-1 tests.
const FAST_SCROLL = { scroll: { maxScrolls: 3, throttleMs: 100, graceMs: 0, restoreSettleMs: 100 } };

test("R30 phase 1: target below the first screen is loaded by scrolling, then the delete proceeds on the target row", async () => {
  const { doc, location, nav, rows } = makeSidebarDocument({
    initialHrefs: firstScreenHrefs(20),
    batches: [
      [otherHref(20), otherHref(21), otherHref(22), otherHref(23), otherHref(24), otherHref(25)],
      [otherHref(26), otherHref(27), otherHref(28), otherHref(29), otherHref(30), TARGET_PATH],
    ],
  });
  const res = await runPageJs(
    chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  // The button returned belongs to the target row — not a neighbour's.
  assert.deepEqual(res.rect, { x: 100, y: 500, width: 20, height: 10 });
  assert.equal(res.menuButton.tag, "BUTTON");
  assert.equal(res.menuButton.ariaLabel, "聊天操作");
  // Scrolling happened (first batch, then the batch holding the target),
  // and phase 1 never clicks anything itself.
  assert.equal(nav.scrollsToBottom, 2);
  assert.equal(rows.every((r) => r.btn.clicked === false), true);
});

test("R30 probe: scrolling with no growth stops after the settle window and fails honestly as current_session_link_not_found (R33 pacing)", async () => {
  const { doc, location, nav, rows } = makeSidebarDocument({
    initialHrefs: firstScreenHrefs(20),
    batches: [],
  });
  const res = await runPageJs(
    chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL, FAST_SCROLL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "current_session_link_not_found");
  // R33: one effective scroll, then a full render window with no
  // growth — the list is read as exhausted, the sidebar is restored to
  // the top once, and nothing was ever clicked. The old code spent all
  // 3 scrolls on the same unmoving bottom before restoring; that
  // pacing is what stranded the second batch in R32.
  assert.equal(nav.scrollsToBottom, 1);
  assert.equal(nav.scrollTop, 0);
  assert.equal(nav.scrollTopValues.includes(0), true);
  assert.equal(rows.every((r) => r.btn.clicked === false), true);
});

test("R30 probe: scrolling loads other sessions only — the href check still refuses them, never a wrong button", async () => {
  const { doc, location, nav, rows } = makeSidebarDocument({
    initialHrefs: firstScreenHrefs(20),
    batches: [
      [otherHref(20), otherHref(21), otherHref(22), otherHref(23), otherHref(24), otherHref(25)],
      [otherHref(26), otherHref(27), otherHref(28), otherHref(29), otherHref(30), otherHref(31)],
    ],
  });
  const res = await runPageJs(
    chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL, FAST_SCROLL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "current_session_link_not_found");
  // Scrolling did load the other sessions — 32 visible /c/ links at the
  // end — yet none of them was accepted as the target.
  assert.equal(nav.scrollsToBottom, 3);
  assert.equal(findAll(doc.body, 'a[href^="/c/"]').length, 32);
  assert.equal(rows.every((r) => r.btn.clicked === false), true);
});

test("R30 phase 1: target on the first screen never scrolls (existing behaviour unchanged)", async () => {
  const { doc, location, nav, rows } = makeSidebarDocument({
    initialHrefs: [TARGET_PATH, ...firstScreenHrefs(19)],
    batches: [[otherHref(20), otherHref(21), otherHref(22)]],
  });
  const res = await runPageJs(
    chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.deepEqual(res.rect, { x: 100, y: 500, width: 20, height: 10 });
  assert.equal(nav.scrollsToBottom, 0);
  assert.equal(rows.every((r) => r.btn.clicked === false), true);
});

test("R30 shared logic: phase 1, legacy single-evaluate and probe inline the same scroll fragment", () => {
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
  // Both link waits call the shared step on a miss (exactly once each).
  assert.equal((phase1.match(/scrollSidebarForLink\(\);/g) || []).length, 1);
  assert.equal((legacy.match(/scrollSidebarForLink\(\);/g) || []).length, 1);
  // Production bounds in the phase-1 text: cap 5, throttle 500 ms,
  // grace 300 ms, restore-to-top.
  assert.ok(phase1.includes("maxScrolls: 5"));
  assert.ok(phase1.includes("throttleMs: 500"));
  assert.ok(phase1.includes("graceMs: 300"));
  assert.ok(phase1.includes("container.scrollTop = 0;"));
  // Phase-1 waits are untouched: 10 s link wait, 4 s button wait.
  assert.ok(phase1.includes("}, 10000);"));
  assert.ok(phase1.includes("}, 4000);"));
});

// D16: keep the route and the selected row bound to the requested ID.
// Advance only the fixture clock; no real browser or external requests.
function runVirtualLookup(js, doc, location) {
  let now = 0;
  return new Function("document", "location", "window", "Date", "setTimeout", `"use strict"; return (${js});`)(
    doc, location, makeWindow(), { now: () => now }, (resolve, ms) => { now += ms; resolve(); },
  );
}
function markActive(link) {
  const attr = link.getAttribute;
  link.getAttribute = (name) => name === "aria-current" ? "page" : attr(name);
}

test("D16 route prefix collision is refused by phase one, probe, phase two and legacy", async () => {
  const wrongPath = TARGET_PATH + "0";
  for (const js of [chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL),
    chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL),
    chatgptAdapter.buildDeleteMenuPollJs(TARGET_URL, "fixture-token"),
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL)]) {
    const { doc, location, rows, nav } = makeSidebarDocument({ initialHrefs: [wrongPath], batches: [] });
    location.pathname = wrongPath;
    markActive(rows[0].link);
    const res = await runVirtualLookup(js, doc, location);
    assert.equal(res.success, false);
    assert.equal(res.reason, "target_url_mismatch");
    assert.equal(nav.scrollsToBottom, 0);
    assert.equal(rows[0].btn.clicked, false);
  }
});

test("D16 stale active row cannot override the exact visible target", async () => {
  for (const js of [chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL), chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL)]) {
    const { doc, location, rows, nav } = makeSidebarDocument({ initialHrefs: [otherHref(0), TARGET_PATH], batches: [] });
    markActive(rows[0].link);
    const res = await runVirtualLookup(js, doc, location);
    assert.equal(res.success, true);
    assert.deepEqual(res.rect, { x: 100, y: 500, width: 20, height: 10 });
    assert.equal(nav.scrollsToBottom, 0);
    assert.ok(rows.every((r) => !r.btn.clicked));
  }
});

test("D16 stale active row does not prevent bounded loading of the exact older target", async () => {
  const { doc, location, rows, nav } = makeSidebarDocument({ initialHrefs: firstScreenHrefs(20), batches: [[TARGET_PATH]] });
  markActive(rows[0].link);
  const res = await runVirtualLookup(chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL), doc, location);
  assert.equal(res.success, true);
  assert.deepEqual(res.rect, { x: 100, y: 500, width: 20, height: 10 });
  assert.equal(nav.scrollsToBottom, 1);
  assert.ok(rows.every((r) => !r.btn.clicked));
});

test("D16 missing exact target with stale active row refuses all lookup and legacy paths", async () => {
  for (const js of [chatgptAdapter.buildDeleteMenuButtonJs(TARGET_URL),
    chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL), chatgptAdapter.buildDeleteConversationJs(TARGET_URL)]) {
    const { doc, location, rows } = makeSidebarDocument({ initialHrefs: firstScreenHrefs(20), batches: [] });
    markActive(rows[0].link);
    const res = await runVirtualLookup(js, doc, location);
    assert.equal(res.success, false);
    assert.equal(res.reason, "current_session_link_not_found");
    assert.ok(rows.every((r) => !r.btn.clicked));
  }
});

test("D16 trailing slash aliases remain bound to the same conversation", async () => {
  const { doc, location, rows } = makeSidebarDocument({ initialHrefs: [TARGET_PATH], batches: [] });
  location.pathname = TARGET_PATH + "/";
  const res = await runVirtualLookup(chatgptAdapter.buildDeleteButtonRectJs(TARGET_URL), doc, location);
  assert.equal(res.success, true);
  assert.deepEqual(res.rect, { x: 100, y: 500, width: 20, height: 10 });
  assert.equal(rows[0].btn.clicked, false);
});
