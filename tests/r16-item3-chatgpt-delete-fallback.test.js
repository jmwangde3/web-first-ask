import test from "node:test";
import assert from "node:assert/strict";
import * as chatgptAdapter from "../src/browser/adapters/chatgpt.js";

// ---------------------------------------------------------------------------
// R16 item 3 — ChatGPT 删除仍失败 (r15 live: delete_menu_item_not_found)
// The r15 reason is reached only AFTER a menu button was found and clicked,
// so r14's container lookup did NOT fail-closed live: it returned a button
// (a button inside the single-link item root that belonged to something
// else — the climb only counts a[href^="/c/"] descendants — or the right
// button whose menu/menuitem lookup then missed), or the latent flat-DOM
// hole applies (item root collapses to the <a> itself, sibling buttons
// invisible). This file covers the r16 fallback, which is deliberately
// narrow: same item container, wider labels ("更多操作"/"More actions"
// — the r13 live wording, not "聊天操作"), plus a hover reveal for the
// hover-only buttons in a background tab. Buttons outside the item
// container are NEVER accepted, however near they look: in a flat or
// branch layout nearness cannot prove ownership, and a lone visible
// foreign button (stale hover, the r13 shape) would pass any nearness
// test. No test here touches a live browser.
// ---------------------------------------------------------------------------

// --- Minimal fake DOM: real parent/child tree, subtree querySelectorAll ---
// (Copied from tests/r14-item2-chatgpt-delete-menu.test.js, plus
// dispatchEvent on nodes and MouseEvent on the fake window for the hover
// reveal.)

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

function makeNode({ tag = "DIV", attrs = {}, text = "", visible = true, children = [], onClick = null, onDispatch = null } = {}) {
  let shown = visible;
  const el = {
    tagName: tag.toUpperCase(),
    className: attrs.class || "",
    innerText: text,
    textContent: text,
    isConnected: true,
    clicked: false,
    parentElement: null,
    children: [],
    onDispatch,
    get visible() { return shown; },
    set visible(v) { shown = v; },
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
    getBoundingClientRect: () => {
      let n = el;
      while (n) {
        if (!n.visible) return { width: 0, height: 0 };
        n = n.parentElement;
      }
      return { width: 12, height: 12 };
    },
    querySelectorAll: (selector) => findAll(el, selector),
    querySelector: (selector) => findAll(el, selector)[0] || null,
    click() {
      el.clicked = true;
      if (onClick) onClick();
    },
    dispatchEvent(ev) {
      let n = el;
      while (n) {
        if (typeof n.onDispatch === "function") n.onDispatch(ev);
        if (!ev || !ev.bubbles) break;
        n = n.parentElement;
      }
      return true;
    },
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
    MouseEvent: class {
      constructor(type, init) {
        this.type = type;
        this.bubbles = Boolean(init && init.bubbles);
      }
    },
  };
}

function runDeleteJs(js, doc, location, window) {
  return new Function("document", "location", "window", `"use strict"; return (${js});`)(doc, location, window);
}

const TARGET_URL = "https://chatgpt.com/c/target-1";

// Builds the sidebar + menu + confirm-dialog fake DOM. Layouts:
// - "row": each item is a row DIV holding its link wrapper + its button
//   (the r14 shape; the button is inside the item container).
// - "branch": links live in row DIVs, buttons in separate sibling action
//   DIVs under the same list ([rowO, actO, rowT, actT]) — the button is
//   NOT inside the link's item container, so it must never be accepted.
// - "flat": links and buttons are direct children of one multi-link list
//   ([linkO, btnO, linkT, btnT]) — same: sibling buttons are outside the
//   item container (which collapses to the <a> itself) and must fail
//   closed, however near they look.
// - "inLink": the current item's button is nested inside its own <a>
//   (flat list, but the button IS inside the item container).
// Options mirror the r14 builder, plus currentBtnLabel (fallback label
// variant), extraBtnInCurrentItem + extraBtnDeep (a second "更多操作"
// button inside the current item, wired to the wrong menu),
// hoverRevealsCurrent (link mouseover reveals the current button, as a
// React hover state would), sectionBtnVisible (a visible button in a
// no-link branch of the list, wired to a menu with no delete item),
// mainPaneBtnVisible (a visible button outside <nav>).
function makeDeleteDocument({
  layout = "row",
  currentBtnVisible = true,
  otherBtnVisible = false,
  currentBtnLabel = "聊天操作",
  otherBtnLabel = "聊天操作",
  extraBtnInCurrentItem = false,
  extraBtnDeep = false,
  hoverRevealsCurrent = false,
  sectionBtnVisible = false,
  mainPaneBtnVisible = false,
} = {}) {
  const location = { pathname: "/c/target-1" };
  const menuCurrent = makeNode({
    tag: "DIV", attrs: { role: "menu" }, visible: false, children: [
      makeNode({ tag: "DIV", attrs: { role: "menuitem" }, text: "打开" }),
      makeNode({ tag: "DIV", attrs: { role: "menuitem" }, text: "删除聊天" }),
    ],
  });
  const menuOther = makeNode({
    tag: "DIV", attrs: { role: "menu" }, visible: false, children: [
      makeNode({ tag: "DIV", attrs: { role: "menuitem" }, text: "打开" }),
      makeNode({ tag: "DIV", attrs: { role: "menuitem" }, text: "重命名" }),
    ],
  });
  const menuSection = makeNode({
    tag: "DIV", attrs: { role: "menu" }, visible: false, children: [
      makeNode({ tag: "DIV", attrs: { role: "menuitem" }, text: "打开" }),
    ],
  });
  const confirmDialog = makeNode({
    tag: "DIV", attrs: { role: "dialog", "aria-modal": "true" }, visible: false,
    text: "删除聊天\n确定要删除这个聊天吗？",
    children: [
      makeNode({ tag: "BUTTON", text: "取消" }),
      makeNode({
        tag: "BUTTON", text: "删除聊天",
        onClick: () => { location.pathname = "/"; },
      }),
    ],
  });
  menuCurrent.children[1].click = () => { menuCurrent.children[1].clicked = true; confirmDialog.visible = true; };
  menuOther.children[0].click = () => { menuOther.children[0].clicked = true; };

  const btnCurrent = makeNode({
    tag: "BUTTON", attrs: { "aria-label": currentBtnLabel }, visible: currentBtnVisible,
    onClick: () => { menuCurrent.visible = true; },
  });
  const btnOther = makeNode({
    tag: "BUTTON", attrs: { "aria-label": otherBtnLabel }, visible: otherBtnVisible,
    onClick: () => { menuOther.visible = true; },
  });
  const btnSection = makeNode({
    tag: "BUTTON", attrs: { "aria-label": "聊天操作" }, visible: sectionBtnVisible,
    onClick: () => { menuSection.visible = true; },
  });
  const btnMainPane = makeNode({
    tag: "BUTTON", attrs: { "aria-label": "更多操作" }, visible: mainPaneBtnVisible,
    onClick: () => { menuSection.visible = true; },
  });
  const linkCurrent = makeNode({
    tag: "A", attrs: { href: "/c/target-1", "aria-current": "page" }, text: "Current chat",
  });
  const linkOther = makeNode({
    tag: "A", attrs: { href: "/c/other-1" }, text: "Other chat",
  });
  if (hoverRevealsCurrent) {
    linkCurrent.onDispatch = (ev) => {
      if (ev && ev.type === "mouseover") btnCurrent.visible = true;
    };
  }

  let btnExtraRef = null;
  const extraBtn = () => {
    const btnExtra = makeNode({
      tag: "BUTTON", attrs: { "aria-label": "更多操作" }, visible: true,
      onClick: () => { menuOther.visible = true; },
    });
    btnExtraRef = btnExtra;
    return extraBtnDeep
      ? makeNode({ tag: "DIV", children: [makeNode({ tag: "DIV", children: [btnExtra] })] })
      : btnExtra;
  };

  let listChildren;
  if (layout === "branch") {
    // Links in rows, buttons in separate sibling action columns.
    listChildren = [
      makeNode({ tag: "DIV", children: [linkOther] }),
      makeNode({ tag: "DIV", children: [btnOther] }),
      makeNode({ tag: "DIV", children: [linkCurrent] }),
      makeNode({ tag: "DIV", children: [btnCurrent] }),
    ];
  } else if (layout === "flat") {
    listChildren = [linkOther, btnOther, linkCurrent, btnCurrent];
  } else if (layout === "inLink") {
    const linkWithBtn = makeNode({
      tag: "A", attrs: { href: "/c/target-1", "aria-current": "page" }, text: "Current chat",
      children: [btnCurrent],
    });
    if (hoverRevealsCurrent) {
      linkWithBtn.onDispatch = (ev) => {
        if (ev && ev.type === "mouseover") btnCurrent.visible = true;
      };
    }
    listChildren = [
      makeNode({ tag: "DIV", children: [linkOther, btnOther] }),
      linkWithBtn,
    ];
    // linkCurrent above is unused in this layout; point refs at the real one.
    return buildDoc({ linkCurrent: linkWithBtn });
  } else {
    const rowCurrentChildren = [
      makeNode({ tag: "DIV", children: [linkCurrent] }),
      btnCurrent,
    ];
    if (extraBtnInCurrentItem) rowCurrentChildren.push(extraBtn());
    const rowCurrent = makeNode({ tag: "DIV", children: rowCurrentChildren });
    const rowOther = makeNode({ tag: "DIV", children: [linkOther, btnOther] });
    listChildren = [rowOther, rowCurrent];
    if (sectionBtnVisible) {
      listChildren.push(makeNode({ tag: "DIV", children: [btnSection] }));
    }
  }

  function buildDoc({ linkCurrent: linkRef = linkCurrent } = {}) {
    const list = makeNode({ tag: "DIV", children: listChildren });
    const nav = makeNode({ tag: "NAV", children: [list] });
    const bodyChildren = [nav, menuCurrent, menuOther, menuSection, confirmDialog];
    if (mainPaneBtnVisible) {
      bodyChildren.splice(1, 0, makeNode({ tag: "MAIN", children: [btnMainPane] }));
    }
    const body = makeNode({ tag: "BODY", text: "", children: bodyChildren });
    const doc = {
      title: "Current chat - ChatGPT",
      body,
      querySelectorAll: (selector) => findAll(body, selector),
      querySelector: (selector) => findAll(body, selector)[0] || null,
    };
    return {
      doc, location,
      refs: {
        btnCurrent, btnOther, btnExtra: btnExtraRef, btnSection, btnMainPane,
        menuCurrent, menuOther, menuSection, confirmDialog, linkCurrent: linkRef,
      },
    };
  }
  return buildDoc();
}

test("R16 item 3: label variant — current button labelled 更多操作 is found by the fallback inside its own row", async () => {
  const { doc, location, refs } = makeDeleteDocument({
    layout: "row", currentBtnLabel: "更多操作", otherBtnVisible: false,
  });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(refs.btnCurrent.clicked, true);
  assert.equal(refs.btnOther.clicked, false);
});

test("R16 item 3: two 更多操作 buttons inside one item — the nearest wins, the wrong-menu button untouched", async () => {
  const { doc, location, refs } = makeDeleteDocument({
    layout: "row", currentBtnLabel: "更多操作", otherBtnVisible: false,
    extraBtnInCurrentItem: true, extraBtnDeep: true,
  });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(refs.btnCurrent.clicked, true);
  assert.equal(refs.btnExtra.clicked, false);
  assert.equal(refs.menuOther.visible, false);
});

test("R16 item 3: two 更多操作 buttons inside one item at equal distance — tie fails closed, neither clicked", async () => {
  const { doc, location, refs } = makeDeleteDocument({
    layout: "row", currentBtnLabel: "更多操作", otherBtnVisible: false,
    extraBtnInCurrentItem: true, extraBtnDeep: false,
  });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "session_menu_button_not_found");
  assert.equal(refs.btnCurrent.clicked, false);
  assert.equal(refs.btnExtra.clicked, false);
  assert.equal(refs.menuOther.visible, false);
});

test("R16 item 3: flat DOM — sibling buttons are outside the item container, fail closed, neither clicked", async () => {
  const { doc, location, refs } = makeDeleteDocument({
    layout: "flat", currentBtnVisible: true, otherBtnVisible: true,
  });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "session_menu_button_not_found");
  assert.equal(refs.btnCurrent.clicked, false);
  assert.equal(refs.btnOther.clicked, false);
  assert.equal(refs.menuOther.visible, false);
});

test("R16 item 3: branch layout — current hidden, other item's button visible in its own column: never accepted", async () => {
  const { doc, location, refs } = makeDeleteDocument({
    layout: "branch", currentBtnVisible: false, otherBtnVisible: true,
  });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "session_menu_button_not_found");
  assert.equal(refs.btnOther.clicked, false);
  assert.equal(refs.menuOther.visible, false);
  assert.equal(refs.btnCurrent.clicked, false);
});

test("R16 item 3: hover reveal — both buttons hidden, hovering the link reveals the current one, delete succeeds", async () => {
  const { doc, location, refs } = makeDeleteDocument({
    layout: "row", currentBtnVisible: false, otherBtnVisible: false,
    hoverRevealsCurrent: true,
  });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(refs.btnCurrent.clicked, true);
  assert.equal(refs.btnOther.clicked, false);
});

test("R16 item 3: main-pane button — a visible 更多操作 button outside <nav> is never accepted", async () => {
  const { doc, location, refs } = makeDeleteDocument({
    layout: "row", currentBtnVisible: false, otherBtnVisible: false,
    mainPaneBtnVisible: true,
  });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, false);
  assert.equal(res.reason, "session_menu_button_not_found");
  assert.equal(refs.btnMainPane.clicked, false);
  assert.equal(refs.menuSection.visible, false);
});

test("R16 item 3: primary still wins — own button visible plus a section-level button: own clicked, section untouched", async () => {
  const { doc, location, refs } = makeDeleteDocument({
    layout: "row", currentBtnVisible: true, otherBtnVisible: false,
    sectionBtnVisible: true,
  });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(refs.btnCurrent.clicked, true);
  assert.equal(refs.btnSection.clicked, false);
  assert.equal(refs.menuSection.visible, false);
});

test("R16 item 3: button nested inside its own <a> with the 更多操作 label — fallback finds it, delete succeeds", async () => {
  const { doc, location, refs } = makeDeleteDocument({
    layout: "inLink", currentBtnLabel: "更多操作", otherBtnVisible: false,
  });
  const res = await runDeleteJs(
    chatgptAdapter.buildDeleteConversationJs(TARGET_URL),
    doc, location, makeWindow(),
  );
  assert.equal(res.success, true);
  assert.equal(res.verified, "route_changed");
  assert.equal(refs.btnCurrent.clicked, true);
  assert.equal(refs.btnOther.clicked, false);
});
