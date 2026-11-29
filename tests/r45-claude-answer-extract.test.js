import test from "node:test";
import assert from "node:assert/strict";
import * as claudeAdapter from "../src/browser/adapters/claude.js";

// ---------------------------------------------------------------------------
// R45/item 2 — Claude answer extraction excludes invisible H3.sr-only
// prefixes and message-actions <time> elements from answerText, in both
// buildReadStateJs and buildAnswerTextJs.
//
// Verification report item 2 (code half): both builders read the whole
// last assistant container's innerText with no exclusion, so a
// screen-reader-only heading or the actions row's timestamp would land
// inside answerText. The exclusion runs on a clone, so the live DOM is
// never mutated, and falls back to the uncleaned root when cloneNode is
// unavailable. The live symptom is UNCONFIRMED (round-41 re-reads
// returned exact marker bodies), so these tests pin the exclusion
// behaviour only — they do not claim a live fix. No test here touches
// a live browser.
// ---------------------------------------------------------------------------

// Minimal fake DOM: supports tag / .class / [attr] / [attr="v"] /
// [attr*="v"] / [attr^="v"] (quoted or unquoted values), comma groups
// and descendant combinators. Text is computed from the subtree (own
// text + children's text joined with "\n"), so removing a node from a
// clone really changes the clone's text while the original keeps its
// own — exactly the property the exclusion relies on.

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
    // The last compound must match the element itself; only the
    // preceding compounds walk ancestors (a descendant of a matching
    // element does not itself match a single-compound selector).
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

function makeNode({ tag = "DIV", attrs = {}, text = "", visible = true, children = [], noClone = false } = {}) {
  let shown = visible;
  const el = {
    tagName: tag.toUpperCase(),
    className: attrs.class || "",
    isConnected: true,
    parentElement: null,
    children: [],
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
      return { left: 0, top: 0, bottom: 24, width: 600, height: 24 };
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
    remove() {
      if (!el.parentElement) return;
      const sibs = el.parentElement.children;
      const i = sibs.indexOf(el);
      if (i !== -1) sibs.splice(i, 1);
      el.parentElement = null;
    },
    click() {},
  };
  if (!noClone) {
    el.cloneNode = (deep) => {
      const copy = makeNode({
        tag: el.tagName, attrs: { ...attrs }, text, visible: shown,
        children: deep ? el.children.map((c) => (typeof c.cloneNode === "function" ? c.cloneNode(true) : c)) : [],
      });
      return copy;
    };
  }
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
  };
}

function makeClaudeDocument({ withNoise = true } = {}) {
  const children = [];
  if (withNoise) {
    children.push(makeNode({ tag: "H3", attrs: { class: "sr-only" }, text: "Claude 已回复" }));
  }
  children.push(makeNode({ tag: "P", text: "Hello world" }));
  children.push(makeNode({ tag: "PRE", text: "const x = 1;" }));
  if (withNoise) {
    children.push(makeNode({
      tag: "MESSAGE-ACTIONS",
      children: [makeNode({ tag: "TIME", text: "10:30" })],
    }));
  }
  const container = makeNode({
    tag: "DIV",
    attrs: { "data-message-author-role": "assistant" },
    children,
  });
  const body = makeNode({ tag: "BODY", children: [container] });
  const doc = {
    title: "Claude",
    body,
    querySelectorAll: (selector) => findAll(body, selector),
    querySelector: (selector) => findAll(body, selector)[0] || null,
  };
  return { doc, container };
}

function runPageJs(js, doc, window) {
  return new Function("document", "window", `"use strict"; return (${js});`)(doc, window);
}

test("R45/item 2: buildAnswerTextJs excludes the H3.sr-only prefix and the message-actions time", () => {
  const { doc } = makeClaudeDocument();
  const res = runPageJs(claudeAdapter.buildAnswerTextJs(), doc, makeWindow());
  assert.equal(res.includes("Claude 已回复"), false);
  assert.equal(res.includes("10:30"), false);
  assert.ok(res.includes("Hello world"));
  assert.ok(res.includes("const x = 1;"));
});

test("R45/item 2: buildReadStateJs answerText excludes the same noise and still rebuilds code fences", () => {
  const { doc } = makeClaudeDocument();
  const res = JSON.parse(runPageJs(claudeAdapter.buildReadStateJs(), doc, makeWindow()));
  assert.equal(res.answerTurns, 1);
  assert.equal(res.answerText.includes("Claude 已回复"), false);
  assert.equal(res.answerText.includes("10:30"), false);
  assert.ok(res.answerText.includes("Hello world"));
  assert.ok(res.answerText.includes("```\nconst x = 1;\n```"));
});

test("R45/item 2: without the noisy elements the read is unchanged (no regression)", () => {
  const { doc } = makeClaudeDocument({ withNoise: false });
  const res = runPageJs(claudeAdapter.buildAnswerTextJs(), doc, makeWindow());
  assert.equal(res, "Hello world\nconst x = 1;");
  const state = JSON.parse(runPageJs(claudeAdapter.buildReadStateJs(), doc, makeWindow()));
  assert.equal(state.answerText, "Hello world\n```\nconst x = 1;\n```");
});

test("R45/item 2: the exclusion runs on a clone — the live DOM still holds the prefix and the time afterwards", () => {
  const { doc, container } = makeClaudeDocument();
  runPageJs(claudeAdapter.buildAnswerTextJs(), doc, makeWindow());
  runPageJs(claudeAdapter.buildReadStateJs(), doc, makeWindow());
  const leftovers = container.querySelectorAll("h3.sr-only, message-actions time");
  assert.equal(leftovers.length, 2);
  assert.ok(container.innerText.includes("Claude 已回复"));
  assert.ok(container.innerText.includes("10:30"));
});

test("R45/item 2: without cloneNode the read falls back to the uncleaned text instead of throwing", () => {
  const container = makeNode({
    tag: "DIV",
    attrs: { "data-message-author-role": "assistant" },
    noClone: true,
    children: [
      makeNode({ tag: "H3", attrs: { class: "sr-only" }, text: "Claude 已回复", noClone: true }),
      makeNode({ tag: "P", text: "Hello world", noClone: true }),
    ],
  });
  const body = makeNode({ tag: "BODY", children: [container], noClone: true });
  const doc = {
    title: "Claude",
    body,
    querySelectorAll: (selector) => findAll(body, selector),
    querySelector: (selector) => findAll(body, selector)[0] || null,
  };
  const res = runPageJs(claudeAdapter.buildAnswerTextJs(), doc, makeWindow());
  assert.ok(res.includes("Hello world"));
  assert.ok(res.includes("Claude 已回复"), "fallback keeps the prefix rather than failing the read");
});
