import test from "node:test";
import assert from "node:assert/strict";
import * as geminiAdapter from "../src/browser/adapters/gemini.js";
import { makeDeleteConversation } from "../src/engines/cdp-cleanup.js";

// ---------------------------------------------------------------------------
// R45/items 4+5 — Gemini delete.
//
// Item 4 (in buildDeleteConversationJs + the new two-phase builders):
// /u/<n>/app/<id> vs /app/<id> is normalized so the same session is
// never target_url_mismatch in either direction; the uncovered Chinese
// label "对话选项" joins the menu-button loose match ("打开对话操作菜单"
// is NOT added — it already matches via "对话操作"); a sidebar scroll
// (the ChatGPT adapter's helper pattern, ported) loads history
// sessions; a row-menu fallback finds the target session's button
// inside the sidebar row; the menu button is scrolled into view
// before clicking; the menu must actually open before proceeding.
// Item 5: the single synthetic .click() calls on the menu button and
// the Delete item are replaced by the trusted-click two-phase pattern
// (phase 1 locates, the del dispatches the trusted CDP click, phase 2a
// locates the item, phase 2b confirms); the confirm-dialog finder
// also matches class-only / aria-modal="true" dialogs, not only
// role="dialog". The confirm button keeps its synthetic click — the
// ChatGPT/Claude pattern (dialog buttons respond to it live) — and
// the legacy single-evaluate keeps synthetic clicks as the del's
// fallback. No test here touches a live browser.
// ---------------------------------------------------------------------------

// Fake DOM: same selector engine as the R45 Claude tests (tag /
// .class / [attr] / [attr="v"] / [attr*="v"] / [attr^="v"], quoted or
// unquoted values, comma groups, descendant combinators), plus
// scrollable containers (scrollTop setter with a bottom hook),
// scrollIntoView spies and click hooks. Text is computed from the
// subtree, so visibility flips change what a query reads.

function parseAttrPart(part) {
  const m = part.match(/^([^\]=*^~]+)(\*?=|\^=|=)?(?:"([^"]*)"|'([^']*)'|([^\]]*))?$/);
  if (!m) return null;
  const [, name, op, dq, sq, bare] = m;
  const value = dq !== undefined ? dq : (sq !== undefined ? sq : bare);
  return { name, op, value };
}

function matchCompound(el, compound) {
  compound = compound.trim();
  if (!compound || compound.includes(":")) return false;
  let rest = compound;
  const tag = rest.match(/^([a-zA-Z][a-zA-Z0-9-]*)/);
  if (tag) {
    if (el.tagName !== tag[1].toUpperCase()) return false;
    rest = rest.slice(tag[1].length);
  }
  while (rest.startsWith(".")) {
    const cls = rest.match(/^\.([a-zA-Z0-9_-]+)/);
    if (!cls) return false;
    const classes = String(el.className || "").split(/\s+/).filter(Boolean);
    if (!classes.includes(cls[1])) return false;
    rest = rest.slice(cls[0].length);
  }
  const attrParts = [...rest.matchAll(/\[([^\]]+)\]/g)].map((x) => x[1]);
  if (rest.replace(/\[[^\]]+\]/g, "").trim() !== "") return false;
  for (const part of attrParts) {
    const parsed = parseAttrPart(part);
    if (!parsed) return false;
    const actual = typeof el.getAttribute === "function" ? el.getAttribute(parsed.name) : null;
    if (parsed.op === undefined) {
      if (actual === null) return false;
    } else if (actual === null) {
      return false;
    } else if (parsed.op === "=") {
      if (actual !== parsed.value) return false;
    } else if (parsed.op === "^=") {
      if (!actual.startsWith(parsed.value)) return false;
    } else if (parsed.op === "*=") {
      if (!actual.includes(parsed.value)) return false;
    } else {
      return false;
    }
  }
  return true;
}

function splitTopLevel(selector, sep) {
  const out = [];
  let depth = 0;
  let quote = null;
  let cur = "";
  for (const ch of String(selector)) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === "[") {
      depth += 1;
      cur += ch;
    } else if (ch === "]") {
      depth -= 1;
      cur += ch;
    } else if (ch === sep && depth === 0) {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

function matchesSelector(el, selector) {
  return splitTopLevel(selector, ",").some((group) => {
    const compounds = splitTopLevel(group, " ");
    if (!matchCompound(el, compounds[compounds.length - 1])) return false;
    let node = el.parentElement;
    for (let i = compounds.length - 2; i >= 0; i -= 1) {
      let found = false;
      while (node) {
        if (matchCompound(node, compounds[i])) { found = true; break; }
        node = node.parentElement;
      }
      if (!found) return false;
      node = node ? node.parentElement : null;
    }
    return true;
  });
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

function makeNode({ tag = "DIV", attrs = {}, text = "", visible = true, children = [], rect = null, onClick = null, overflowY = "", scroll = null } = {}) {
  let shown = visible;
  const el = {
    tagName: tag.toUpperCase(),
    className: attrs.class || "",
    isConnected: true,
    parentElement: null,
    children: [],
    clicked: false,
    scrollIntoViewCalls: [],
    overflowY,
    get visible() { return shown; },
    set visible(v) { shown = v; },
    get innerText() {
      const parts = [el._ownText];
      for (const c of el.children) parts.push(c.innerText);
      return parts.filter((p) => p !== "").join("\n");
    },
    get textContent() { return el.innerText; },
    _ownText: text,
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
    getBoundingClientRect: () => {
      let n = el;
      while (n) {
        if (!n.visible) return { left: 0, top: 0, bottom: 0, width: 0, height: 0 };
        n = n.parentElement;
      }
      const r = rect || { left: 0, top: 0, width: 24, height: 24 };
      return { ...r, bottom: r.top + r.height };
    },
    querySelectorAll: (selector) => findAll(el, selector),
    querySelector: (selector) => findAll(el, selector)[0] || null,
    closest: (selector) => {
      let n = el;
      while (n) {
        if (matchesSelector(n, selector)) return n;
        n = n.parentElement;
      }
      return null;
    },
    matches: (selector) => (String(selector).includes(":") ? false : matchesSelector(el, selector)),
    scrollIntoView(opts) {
      el.scrollIntoViewCalls.push(opts || {});
    },
    onClick: onClick || null,
    click() {
      el.clicked = true;
      if (typeof el.onClick === "function") el.onClick();
    },
    dispatchEvent() { return true; },
  };
  if (scroll) {
    let scrollTopValue = 0;
    let scrollHeightValue = scroll.scrollHeight || 0;
    const clientHeightValue = scroll.clientHeight || 0;
    Object.defineProperty(el, "scrollHeight", {
      get: () => scrollHeightValue,
      set: (v) => { scrollHeightValue = v; },
      configurable: true,
    });
    Object.defineProperty(el, "clientHeight", { get: () => clientHeightValue, configurable: true });
    Object.defineProperty(el, "scrollTop", {
      get: () => scrollTopValue,
      set: (v) => {
        const max = Math.max(0, scrollHeightValue - clientHeightValue);
        const next = Math.max(0, Math.min(Number(v) || 0, max));
        const prev = scrollTopValue;
        scrollTopValue = next;
        if (next > prev && next >= max && typeof scroll.onBottom === "function") scroll.onBottom();
      },
      configurable: true,
    });
    el._growScrollHeight = (delta) => { scrollHeightValue += delta; };
  }
  for (const child of children) {
    child.parentElement = el;
    el.children.push(child);
  }
  return el;
}

function makeWindow({ innerHeight = 800 } = {}) {
  return {
    innerHeight,
    getComputedStyle: (el) => {
      let n = el;
      while (n) {
        if (!n.visible) return { display: "none", visibility: "hidden", opacity: "0", overflowY: n.overflowY || "" };
        n = n.parentElement;
      }
      return { display: "block", visibility: "visible", opacity: "1", overflowY: el.overflowY || "" };
    },
    MouseEvent: class FakeMouseEvent {
      constructor(type, init) {
        this.type = type;
        this.bubbles = Boolean(init && init.bubbles);
      }
    },
  };
}

const TARGET_ID = "target-1";
const TARGET_URL = `https://gemini.google.com/app/${TARGET_ID}`;
const TARGET_PATH = `/app/${TARGET_ID}`;
const FAST = { linkTimeoutMs: 2000, buttonTimeoutMs: 1000 };
const FAST_SCROLL = { maxScrolls: 5, throttleMs: 0, graceMs: 0, restoreSettleMs: 50 };

function makeRow({ href, buttonLabel = "Open menu for conversation actions.", buttonVisible = true, buttonRect = null, onMenuClick = null }) {
  const link = makeNode({ tag: "A", attrs: { href }, text: href });
  const btn = makeNode({
    tag: "BUTTON", attrs: { "aria-label": buttonLabel }, text: "⋯",
    visible: buttonVisible, rect: buttonRect, onClick: onMenuClick,
  });
  const row = makeNode({ tag: "DIV", attrs: { class: "row" }, children: [link, btn] });
  return { row, link, btn };
}

// Live-shape Gemini sidebar: nav > scrollable list > rows (link +
// menu button); menu + confirm dialog hidden until clicked. Options
// model the R45 live failure modes:
// - pagePath / linkHref may carry the /u/<n> prefix independently.
// - buttonInNav:false puts the button outside the nav (loose match).
// - syntheticOpensMenu:false — the synthetic click does NOT open the
//   menu (menu-open verification must fail closed).
// - dialogOpens:false — clicking the Delete item never opens the
//   confirm dialog.
// - dialogShape "class-only" / "aria-modal": no role="dialog".
// - deepBatches: [[rows...], [rows...]] appended on each scroll to
//   the bottom; the target row is the last batch's row.
// - foreignMenu:true — another session's menu is already open.
function makeGeminiDocument({
  pagePath = TARGET_PATH,
  linkHref = TARGET_PATH,
  buttonLabel = "Open menu for conversation actions.",
  buttonInNav = true,
  syntheticOpensMenu = true,
  dialogOpens = true,
  dialogShape = "role",
  confirmLabel = "删除",
  dialogText = "Delete chat?",
  foreignMenu = false,
  deepBatches = null,
  innerHeight = 800,
  buttonRect = null,
  itemRect = null,
} = {}) {
  const location = { pathname: pagePath, hostname: "gemini.google.com" };
  const state = { foreignDeleteClicked: false };
  const menuItem = makeNode({
    tag: "DIV", attrs: { role: "menuitem" }, text: "删除", visible: false, rect: itemRect,
  });
  const menu = makeNode({
    tag: "DIV", attrs: { role: "menu", class: "mat-mdc-menu-panel" },
    children: [menuItem], visible: false,
  });
  const cancelBtn = makeNode({ tag: "BUTTON", text: "取消", visible: false });
  const confirmBtn = makeNode({
    tag: "BUTTON", text: confirmLabel, visible: false,
    onClick: () => { location.pathname = "/"; },
  });
  const dialogAttrs = dialogShape === "role"
    ? { role: "dialog", "aria-modal": "true", class: "mat-dialog-container" }
    : dialogShape === "class-only"
      ? { class: "mat-dialog-container" }
      : { "aria-modal": "true", class: "some-panel" };
  const dialog = makeNode({
    tag: "DIV", attrs: dialogAttrs, text: dialogText,
    children: [cancelBtn, confirmBtn], visible: false,
  });
  const openMenu = () => { menu.visible = true; menuItem.visible = true; };
  const openDialog = () => { dialog.visible = true; cancelBtn.visible = true; confirmBtn.visible = true; };
  menuItem.onClick = dialogOpens ? openDialog : null;
  const targetRow = makeRow({
    href: linkHref,
    buttonLabel,
    buttonRect,
    onMenuClick: syntheticOpensMenu ? openMenu : null,
  });
  const menuBtn = targetRow.btn;
  const link = targetRow.link;
  const otherRow = (id) => makeRow({ href: `/app/${id}`, buttonVisible: false });
  let scroller;
  let initialRows;
  let pending = [];
  if (deepBatches) {
    initialRows = [otherRow("other-1").row, otherRow("other-2").row];
    // Each entry is a list of other-session ids for one more batch;
    // the target row is always the final batch.
    pending = [
      ...deepBatches.map((ids) => ids.map((id) => otherRow(id).row)),
      [targetRow.row],
    ];
  } else {
    initialRows = [otherRow("other-1").row, targetRow.row];
    if (!buttonInNav) {
      // The button lives outside the nav: rebuild the target row
      // link-only and put the button in a header div.
      const linkOnly = makeNode({
        tag: "DIV", attrs: { class: "row" },
        children: [makeNode({ tag: "A", attrs: { href: linkHref }, text: linkHref })],
      });
      initialRows = [otherRow("other-1").row, linkOnly];
    }
  }
  scroller = makeNode({
    tag: "DIV", attrs: { class: "sidebar-scroll" }, children: initialRows,
    overflowY: "auto",
    scroll: deepBatches ? {
      clientHeight: 500,
      scrollHeight: 1000,
      onBottom: () => {
        const batch = pending.shift();
        if (!batch) return;
        for (const row of batch) {
          row.parentElement = scroller;
          scroller.children.push(row);
        }
        scroller._growScrollHeight(500);
      },
    } : null,
  });
  const nav = makeNode({ tag: "NAV", children: [scroller] });
  const bodyChildren = [nav, menu, dialog];
  let outsideBtn = null;
  if (!buttonInNav && !deepBatches) {
    outsideBtn = makeNode({
      tag: "BUTTON", attrs: { "aria-label": buttonLabel }, text: "⋯",
      rect: buttonRect, onClick: syntheticOpensMenu ? openMenu : null,
    });
    bodyChildren.unshift(makeNode({ tag: "DIV", attrs: { class: "header" }, children: [outsideBtn] }));
  }
  let foreignMenuNode = null;
  let foreignItem = null;
  if (foreignMenu) {
    foreignItem = makeNode({
      tag: "DIV", attrs: { role: "menuitem" }, text: "删除", visible: true,
      onClick: () => { state.foreignDeleteClicked = true; },
    });
    foreignMenuNode = makeNode({
      tag: "DIV", attrs: { role: "menu", class: "mat-mdc-menu-panel" },
      children: [foreignItem], visible: true,
    });
    bodyChildren.push(foreignMenuNode);
  }
  const body = makeNode({ tag: "BODY", text: "", children: bodyChildren });
  const doc = {
    title: "Target session - Gemini",
    body,
    querySelectorAll: (selector) => findAll(body, selector),
    querySelector: (selector) => findAll(body, selector)[0] || null,
    visibilityState: "visible",
    hasFocus: () => true,
    readyState: "complete",
  };
  const win = makeWindow({ innerHeight });
  return {
    doc, location, win, state,
    link, menuBtn: buttonInNav ? menuBtn : outsideBtn, menu, menuItem,
    dialog, confirmBtn, foreignMenuNode, foreignItem, scroller, targetRow,
  };
}

function runPageJs(js, doc, location, window) {
  return new Function("document", "location", "window", `"use strict"; return (${js});`)(doc, location, window);
}

const TOKEN = "wfa-test-token-1";
const MENU_BUTTON = { tag: "BUTTON", ariaLabel: "Open menu for conversation actions.", text: "⋯" };

// ---------------------------------------------------------------------------
// Item 4 — /u/<n> normalization (both directions, phase 1 + legacy)
// ---------------------------------------------------------------------------

test("R45/item 4: target /app/<id>, page at /u/0/app/<id> — no target_url_mismatch (fails on old code)", async () => {
  const { doc, location, win } = makeGeminiDocument({ pagePath: `/u/0${TARGET_PATH}` });
  const res = await runPageJs(
    geminiAdapter.buildDeleteMenuButtonJs(TARGET_URL, { ...FAST }),
    doc, location, win,
  );
  assert.equal(res.success, true);
  assert.equal(res.menuButton.ariaLabel, "Open menu for conversation actions.");
});

test("R45/item 4: target /u/3/app/<id>, page at /app/<id> — no target_url_mismatch (fails on old code)", async () => {
  const { doc, location, win } = makeGeminiDocument({ pagePath: TARGET_PATH });
  const res = await runPageJs(
    geminiAdapter.buildDeleteMenuButtonJs(`https://gemini.google.com/u/3${TARGET_PATH}`, { ...FAST }),
    doc, location, win,
  );
  assert.equal(res.success, true);
});

test("R45/item 4: a genuinely different session id is still refused", async () => {
  const { doc, location, win } = makeGeminiDocument();
  const res = await runPageJs(
    geminiAdapter.buildDeleteMenuButtonJs("https://gemini.google.com/app/other-9", { ...FAST }),
    doc, location, win,
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "target_url_mismatch");
  assert.equal(res.expected, "/app/other-9");
  assert.equal(res.actual, TARGET_PATH);
});

test("R45/item 4: legacy delete also accepts the /u/0 page path", async () => {
  const { doc, location, win, menuItem, confirmBtn } = makeGeminiDocument({ pagePath: `/u/0${TARGET_PATH}` });
  const res = await runPageJs(
    geminiAdapter.buildDeleteConversationJs(TARGET_URL, { ...FAST }),
    doc, location, win,
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(menuItem.clicked, true);
  assert.equal(confirmBtn.clicked, true);
  assert.equal(location.pathname, "/");
});

// ---------------------------------------------------------------------------
// Item 4 — menu-button labels: "对话选项" + the no-duplicate rule
// ---------------------------------------------------------------------------

test("R45/item 4: a button labelled 对话选项 is found by the loose match (fails on old code)", async () => {
  const { doc, location, win, menuBtn } = makeGeminiDocument({ buttonLabel: "对话选项", buttonInNav: false });
  const res = await runPageJs(
    geminiAdapter.buildDeleteMenuButtonJs(TARGET_URL, { ...FAST }),
    doc, location, win,
  );
  assert.equal(res.success, true);
  assert.equal(res.menuButton.ariaLabel, "对话选项");
  assert.equal(menuBtn.clicked, false, "phase 1 must never click");
});

test("R45/item 4: 打开对话操作菜单 already matches via 对话操作 — no duplicate label is needed", async () => {
  const { doc, location, win } = makeGeminiDocument({ buttonLabel: "打开对话操作菜单", buttonInNav: false });
  const res = await runPageJs(
    geminiAdapter.buildDeleteMenuButtonJs(TARGET_URL, { ...FAST }),
    doc, location, win,
  );
  assert.equal(res.success, true);
  assert.equal(res.menuButton.ariaLabel, "打开对话操作菜单");
  const js = geminiAdapter.buildDeleteMenuButtonJs(TARGET_URL);
  assert.equal(
    js.includes('aria-label*="打开对话操作菜单"') || js.includes('aria-label="打开对话操作菜单"'),
    false,
    "the literal must not be duplicated into a selector (it is only named in a comment)",
  );
});

test("R45/item 4: row-menu fallback — the button inside the sidebar row is found although the loose match excludes the nav (fails on old code)", async () => {
  const { doc, location, win, menuBtn } = makeGeminiDocument({ buttonLabel: "对话选项", buttonInNav: true });
  const res = await runPageJs(
    geminiAdapter.buildDeleteMenuButtonJs(TARGET_URL, { ...FAST }),
    doc, location, win,
  );
  assert.equal(res.success, true);
  assert.equal(res.menuButton.ariaLabel, "对话选项");
  assert.equal(menuBtn.clicked, false);
});

// ---------------------------------------------------------------------------
// Item 4 — sidebar scroll loads a deep session
// ---------------------------------------------------------------------------

test("R45/item 4: sidebar scroll loads a deep session — phase 1 finds the target in the third batch (fails on old code)", async () => {
  const { doc, location, win, scroller } = makeGeminiDocument({
    deepBatches: [["other-3", "other-4"]],
  });
  const res = await runPageJs(
    geminiAdapter.buildDeleteMenuButtonJs(TARGET_URL, { scroll: FAST_SCROLL, ...FAST }),
    doc, location, win,
  );
  assert.equal(res.success, true);
  assert.equal(res.scroll.scrolledSteps, 2);
  assert.equal(res.scroll.scrollerFound, true);
  assert.ok(scroller.scrollTop > 0, "the sidebar really scrolled");
});

test("R45/item 4: scroll budget exhausted before the target loads -> current_session_link_not_found with the scroll story", async () => {
  const { doc, location, win } = makeGeminiDocument({
    deepBatches: [["other-3", "other-4"]],
  });
  const res = await runPageJs(
    geminiAdapter.buildDeleteMenuButtonJs(TARGET_URL, {
      scroll: { ...FAST_SCROLL, maxScrolls: 1 },
      linkTimeoutMs: 1500, buttonTimeoutMs: 500,
    }),
    doc, location, win,
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "current_session_link_not_found");
  assert.equal(res.diagnostics.scroll.scrolledSteps, 1);
  assert.equal(res.diagnostics.scroll.scrollerFound, true);
});

// ---------------------------------------------------------------------------
// Item 4 — scrollIntoView + menu-open verification (legacy)
// ---------------------------------------------------------------------------

test("R45/item 4: a button below the viewport is scrolled into view before the click (fails on old code)", async () => {
  const { doc, location, win, menuBtn } = makeGeminiDocument({
    buttonRect: { left: 0, top: 500, width: 24, height: 24 },
    innerHeight: 200,
  });
  const res = await runPageJs(
    geminiAdapter.buildDeleteMenuButtonJs(TARGET_URL, { ...FAST }),
    doc, location, win,
  );
  assert.equal(res.success, true);
  assert.equal(res.scrolledIntoView, true);
  assert.equal(menuBtn.scrollIntoViewCalls.length, 1);
  assert.deepEqual(menuBtn.scrollIntoViewCalls[0], { block: "nearest", inline: "nearest", behavior: "instant" });
});

test("R45/item 4: a button already in view is not scrolled", async () => {
  const { doc, location, win, menuBtn } = makeGeminiDocument({
    buttonRect: { left: 0, top: 500, width: 24, height: 24 },
    innerHeight: 800,
  });
  const res = await runPageJs(
    geminiAdapter.buildDeleteMenuButtonJs(TARGET_URL, { ...FAST }),
    doc, location, win,
  );
  assert.equal(res.success, true);
  assert.equal(res.scrolledIntoView, undefined);
  assert.equal(menuBtn.scrollIntoViewCalls.length, 0);
});

test("R45/item 4: legacy — the menu never opens -> delete_menu_not_opened, not delete_menu_item_not_found (fails on old code)", async () => {
  const { doc, location, win, menuItem, state } = makeGeminiDocument({ syntheticOpensMenu: false });
  const res = await runPageJs(
    geminiAdapter.buildDeleteConversationJs(TARGET_URL, { ...FAST }),
    doc, location, win,
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_not_opened");
  assert.equal(res.menuSeenAt, null);
  assert.equal(res.diagnostics.deleteState.menuOpen, false);
  assert.equal(res.diagnostics.deleteState.menuItemCount, 0);
  assert.equal(menuItem.clicked, false);
  assert.equal(state.foreignDeleteClicked, false);
});

test("R45/item 4: legacy — the Delete item is clicked but the dialog never opens -> confirm_dialog_not_opened (fails on old code)", async () => {
  const { doc, location, win, menuItem } = makeGeminiDocument({ dialogOpens: false });
  const res = await runPageJs(
    geminiAdapter.buildDeleteConversationJs(TARGET_URL, { ...FAST }),
    doc, location, win,
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "confirm_dialog_not_opened");
  assert.equal(typeof res.menuSeenAt, "number");
  assert.equal(menuItem.clicked, true);
  assert.equal(res.diagnostics.deleteState.menuOpen, true);
  assert.equal(res.diagnostics.deleteState.dialogCount, 0);
});

// ---------------------------------------------------------------------------
// Item 5 — confirm-dialog finder: class-only / aria-modal dialogs
// ---------------------------------------------------------------------------

test("R45/item 5: legacy succeeds when the confirm dialog has a class but no role (fails on old code)", async () => {
  const { doc, location, win, menuItem, confirmBtn } = makeGeminiDocument({ dialogShape: "class-only" });
  const res = await runPageJs(
    geminiAdapter.buildDeleteConversationJs(TARGET_URL, { ...FAST }),
    doc, location, win,
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(menuItem.clicked, true);
  assert.equal(confirmBtn.clicked, true);
  assert.equal(location.pathname, "/");
});

test("R45/item 5: legacy succeeds when the confirm dialog has aria-modal but no role (fails on old code)", async () => {
  const { doc, location, win, confirmBtn } = makeGeminiDocument({ dialogShape: "aria-modal" });
  const res = await runPageJs(
    geminiAdapter.buildDeleteConversationJs(TARGET_URL, { ...FAST }),
    doc, location, win,
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(confirmBtn.clicked, true);
  assert.equal(location.pathname, "/");
});

// ---------------------------------------------------------------------------
// Item 5 — two-phase builders: phase 1 stamps, phase 2a never clicks
// ---------------------------------------------------------------------------

test("R45/item 5 phase 1: returns the button rect and info, stamps a pre-visible menu, and never clicks", async () => {
  const { doc, location, win, menuBtn, state } = makeGeminiDocument({ foreignMenu: true });
  const res = await runPageJs(
    geminiAdapter.buildDeleteMenuButtonJs(TARGET_URL, { ...FAST }),
    doc, location, win,
  );
  assert.equal(res.success, true);
  assert.deepEqual(res.rect, { x: 0, y: 0, width: 24, height: 24 });
  assert.equal(res.menuButton.tag, "BUTTON");
  assert.equal(res.menuButton.ariaLabel, "Open menu for conversation actions.");
  assert.equal(typeof res.preClickMenuToken, "string");
  assert.ok(res.preClickMenuToken.length > 0);
  assert.equal(menuBtn.clicked, false, "phase 1 must never click the button");
  const foreign = doc.querySelectorAll('[role="menu"]').find((m) => m !== doc.querySelectorAll('[role="menu"]')[0]);
  assert.equal(foreign.__wfaPreClickMenuToken, res.preClickMenuToken);
  assert.equal(state.foreignDeleteClicked, false);
  assert.equal(geminiAdapter.buildDeleteMenuButtonJs(TARGET_URL).includes(".click()"), false);
});

test("R45/item 5 phase 2a: with the menu open it reports the item rect and never clicks", async () => {
  const { doc, location, win, menu, menuItem } = makeGeminiDocument({
    itemRect: { left: 0, top: 100, width: 24, height: 24 },
  });
  menu.visible = true;
  menuItem.visible = true;
  const res = await runPageJs(
    geminiAdapter.buildDeleteMenuItemJs(TARGET_URL, TOKEN, MENU_BUTTON),
    doc, location, win,
  );
  assert.equal(res.success, true);
  assert.deepEqual(res.rect, { x: 0, y: 100, width: 24, height: 24 });
  assert.equal(res.menuItem.text, "删除");
  assert.equal(typeof res.menuSeenAt, "number");
  assert.equal(menuItem.clicked, false, "phase 2a must never click the item");
  assert.equal(geminiAdapter.buildDeleteMenuItemJs(TARGET_URL, TOKEN).includes(".click()"), false);
});

test("R45/item 5 phase 2a: no token fails closed instead of risking a stale menu", async () => {
  const { doc, location, win, menu, menuItem } = makeGeminiDocument();
  menu.visible = true;
  menuItem.visible = true;
  const res = await runPageJs(
    geminiAdapter.buildDeleteMenuItemJs(TARGET_URL, null, MENU_BUTTON),
    doc, location, win,
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_token_missing");
  assert.equal(menuItem.clicked, false);
});

test("R45/item 5 phase 2a: a stale menu stamped with the run token is skipped, the just-opened menu wins", async () => {
  const built = makeGeminiDocument({ foreignMenu: true });
  const { doc, location, win, menu, menuItem, state } = built;
  const phase1 = await runPageJs(
    geminiAdapter.buildDeleteMenuButtonJs(TARGET_URL, { ...FAST }),
    doc, location, win,
  );
  assert.equal(phase1.success, true);
  menu.visible = true;
  menuItem.visible = true;
  const res = await runPageJs(
    geminiAdapter.buildDeleteMenuItemJs(TARGET_URL, phase1.preClickMenuToken, phase1.menuButton),
    doc, location, win,
  );
  assert.equal(res.success, true);
  assert.equal(menuItem.clicked, false);
  assert.equal(state.foreignDeleteClicked, false);
});

test("R45/item 5 phase 2a: two distinct Delete items fail closed as ambiguous", async () => {
  const { doc, location, win, menu, menuItem } = makeGeminiDocument();
  menu.visible = true;
  menuItem.visible = true;
  const item2 = makeNode({ tag: "DIV", attrs: { role: "menuitem" }, text: "删除", visible: true });
  item2.parentElement = menu;
  menu.children.push(item2);
  const res = await runPageJs(
    geminiAdapter.buildDeleteMenuItemJs(TARGET_URL, TOKEN, MENU_BUTTON),
    doc, location, win,
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_item_ambiguous");
  assert.equal(res.diagnostics.matchedItems.length, 2);
  assert.equal(menuItem.clicked, false);
});

test("R45/item 5 phase 2a: menu never opens -> delete_menu_not_opened with deleteState", async () => {
  const { doc, location, win } = makeGeminiDocument();
  const res = await runPageJs(
    geminiAdapter.buildDeleteMenuItemJs(TARGET_URL, TOKEN, MENU_BUTTON),
    doc, location, win,
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_not_opened");
  assert.equal(res.menuSeenAt, null);
  assert.equal(res.diagnostics.deleteState.menuOpen, false);
});

// ---------------------------------------------------------------------------
// Item 5 — phase 2b: confirm
// ---------------------------------------------------------------------------

test("R45/item 5 phase 2b: with the dialog open it confirms and verifies", async () => {
  const { doc, location, win, dialog, confirmBtn } = makeGeminiDocument();
  dialog.visible = true;
  confirmBtn.visible = true;
  const res = await runPageJs(
    geminiAdapter.buildDeleteConfirmJs(TARGET_URL, MENU_BUTTON),
    doc, location, win,
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(confirmBtn.clicked, true);
  assert.equal(location.pathname, "/");
});

test("R45/item 5 phase 2b: dialog never opens -> confirm_dialog_not_opened (not confirm_button_not_found)", async () => {
  const { doc, location, win } = makeGeminiDocument();
  const res = await runPageJs(
    geminiAdapter.buildDeleteConfirmJs(TARGET_URL, MENU_BUTTON),
    doc, location, win,
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "confirm_dialog_not_opened");
  assert.equal(res.diagnostics.deleteState.dialogCount, 0);
});

// ---------------------------------------------------------------------------
// Item 5 — the two-phase builders exist; the legacy builder stays
// ---------------------------------------------------------------------------

test("R45/item 5: the two-phase functions exist on the Gemini adapter — legacy builder kept as the fallback", () => {
  assert.equal(typeof geminiAdapter.buildDeleteMenuButtonJs, "function");
  assert.equal(typeof geminiAdapter.buildDeleteMenuPollJs, "function");
  assert.equal(typeof geminiAdapter.buildDeleteMenuItemJs, "function");
  assert.equal(typeof geminiAdapter.buildDeleteConfirmJs, "function");
  assert.equal(typeof geminiAdapter.buildDeleteConversationJs, "function");
  assert.ok(geminiAdapter.buildDeleteMenuButtonJs(TARGET_URL).includes("preClickMenuToken"));
  assert.ok(geminiAdapter.buildDeleteMenuPollJs(TARGET_URL, "wfa-t").includes("delete_token_missing"));
  // The legacy builder still contains the synthetic clicks (the
  // fallback) and now stamps before them.
  assert.ok(geminiAdapter.buildDeleteConversationJs(TARGET_URL).includes("menuBtn.click()"));
  assert.ok(geminiAdapter.buildDeleteConversationJs(TARGET_URL).includes("__wfaPreClickMenuToken"));
});

// ---------------------------------------------------------------------------
// Item 5 — del orchestration: phase 1 -> trusted click -> phase 2a ->
// trusted click -> phase 2b (synthetic clicks cannot open the menu)
// ---------------------------------------------------------------------------

function evaluatingCdp(doc, location, win) {
  return {
    send: async (method, params = {}) => {
      if (method !== "Runtime.evaluate") return {};
      const value = await runPageJs(params.expression, doc, location, win);
      return { result: { value } };
    },
  };
}

function delDeps({ cdp, driver, adapters, random = () => 0.5 } = {}) {
  return makeDeleteConversation({
    cdp,
    driver: driver ?? { openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }) },
    adapters: adapters ?? { gemini: geminiAdapter },
    sleep: async () => {},
    random,
  });
}

test("R45/item 5 del: phase 1 -> trusted click opens the menu -> phase 2a -> trusted click opens the dialog -> phase 2b deletes", async () => {
  const built = makeGeminiDocument({
    syntheticOpensMenu: false,
    itemRect: { left: 0, top: 100, width: 24, height: 24 },
  });
  const { doc, location, win } = built;
  const refs = built;
  const trustedCalls = [];
  const driver = {
    openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }),
    dispatchTrustedClick: async (_cdp, sessionId, point, opts) => {
      trustedCalls.push({ sessionId, point, opts });
      if (point.y >= 100) {
        // Trusted click on the Delete item: the menu closes and the
        // confirm dialog opens.
        refs.menu.visible = false;
        refs.menuItem.visible = false;
        refs.dialog.visible = true;
        refs.confirmBtn.visible = true;
      } else {
        // The trusted click is what opens the menu; the synthetic
        // click (legacy) cannot.
        refs.menu.visible = true;
        refs.menuItem.visible = true;
      }
      return { x: point.x, y: point.y };
    },
  };
  const del = delDeps({ cdp: evaluatingCdp(doc, location, win), driver });
  const res = await del({ provider: "gemini", conversationUrl: TARGET_URL });
  assert.equal(res.success, true);
  assert.equal(typeof res.menuOpenMs, "number");
  assert.ok(res.menuOpenMs >= 0 && res.menuOpenMs < 5000);
  assert.equal(trustedCalls.length, 2);
  assert.equal(trustedCalls[0].sessionId, "s1");
  // random () => 0.5 puts randomPointInRect exactly on the rect centre.
  assert.deepEqual(trustedCalls[0].point, { x: 12, y: 12 });
  assert.deepEqual(trustedCalls[1].point, { x: 12, y: 112 });
  assert.equal(trustedCalls[0].opts.trajectory, "bezier");
  assert.equal(trustedCalls[1].opts.trajectory, "bezier");
  assert.equal(refs.menuItem.clicked, false, "the item must never be synthetically clicked");
  assert.equal(refs.menuBtn.clicked, false);
  assert.equal(refs.confirmBtn.clicked, true, "the dialog confirm keeps its synthetic click");
  assert.equal(location.pathname, "/");
  assert.equal(del.stats.deletes, 1);
});

test("R45/item 5 del: trusted click throws -> falls back to the legacy single evaluate", async () => {
  const built = makeGeminiDocument({ syntheticOpensMenu: true });
  const { doc, location, win } = built;
  const refs = built;
  const driver = {
    openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }),
    dispatchTrustedClick: async () => { throw new Error("trusted click unavailable"); },
  };
  const del = delDeps({ cdp: evaluatingCdp(doc, location, win), driver });
  const res = await del({ provider: "gemini", conversationUrl: TARGET_URL });
  assert.equal(res.success, true);
  assert.equal(refs.menuItem.clicked, true, "the legacy synthetic click deleted the session");
  assert.equal(location.pathname, "/");
});

test("R45/item 5 del: phase 2a failure is reported with its reason and deleteState diagnostics", async () => {
  const { doc, location, win } = makeGeminiDocument({ syntheticOpensMenu: false });
  const driver = {
    openTab: async () => ({ targetId: "tab-1", sessionId: "s1" }),
    // The trusted click lands but the menu never opens.
    dispatchTrustedClick: async () => {},
  };
  const del = delDeps({ cdp: evaluatingCdp(doc, location, win), driver });
  const res = await del({ provider: "gemini", conversationUrl: TARGET_URL });
  assert.equal(res.success, false);
  assert.equal(res.reason, "delete_menu_not_opened");
  assert.equal(res.menuOpenMs, null);
  assert.equal(res.diagnostics.deleteState.menuOpen, false);
});
