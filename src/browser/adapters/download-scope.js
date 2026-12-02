// Scopes download button lookup to the CURRENT (latest) conversation turn.
// Absorbed from muse (Rounds 77-81 live ChatGPT DOM verification):
// Uses Lowest Common Ancestor (LCA) of the last user-message marker and the
// last visible download control, with containment collapse so nested user
// message wrappers (e.g. ChatGPT outer/inner group/user-message + attachment
// block) are treated as one turn while earlier turns' markers trip the guard
// and prevent clicking historical download controls.
// Known limitation: in a single-turn conversation, marker containment cannot
// distinguish a stray download control in page chrome from the turn's own
// controls (none observed on live ChatGPT; Gemini/Claude DOMs unverified).
export function buildScopeRootsJs(markerSelector, triggerSelector) {
  return `(() => {
  const markerSel = ${JSON.stringify(markerSelector)};
  const triggerSel = ${JSON.stringify(triggerSelector)};
  const isVisible = (el) => {
    if (!el || el.isConnected === false) return false;
    const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
    return !r || (r.width > 0 && r.height > 0);
  };
  const ancestors = (el) => {
    const chain = [];
    let node = el;
    while (node) { chain.push(node); node = node.parentElement || null; }
    return chain;
  };
  const lowestCommonAncestor = (a, b) => {
    const above = new Set(ancestors(a));
    let node = b;
    while (node) {
      if (above.has(node)) return node;
      node = node.parentElement || null;
    }
    return null;
  };
  const contains = (outer, inner) => {
    if (!outer || !inner) return false;
    let node = inner;
    while (node) { if (node === outer) return true; node = node.parentElement || null; }
    return false;
  };
  const markers = [...document.querySelectorAll(markerSel)];
  if (!markers.length) return { roots: [], scoped: false, reason: "scope_unavailable", excludedMarkers: 0 };
  const last = markers[markers.length - 1];
  const controls = [...document.querySelectorAll(triggerSel)].filter(isVisible);
  if (!controls.length) return { roots: [], scoped: true, excludedMarkers: markers.length - 1 };
  const root = lowestCommonAncestor(last, controls[controls.length - 1]);
  if (!root) return { roots: [], scoped: true, excludedMarkers: markers.length - 1 };
  let top = last;
  let cur = last.parentElement || null;
  while (cur) {
    if (typeof cur.matches === "function" && cur.matches(markerSel)) top = cur;
    cur = cur.parentElement || null;
  }
  const others = typeof root.querySelectorAll === "function"
    ? [...root.querySelectorAll(markerSel)].filter((m) => m !== last && !contains(top, m))
    : [];
  if (others.length) return { roots: [], scoped: true, excludedMarkers: markers.length - 1 };
  return { roots: [root], scoped: true, excludedMarkers: markers.length - 1 };
})()`;
}

export const DEFAULT_DOWNLOAD_SELECTORS = [
  'button[aria-label="下载文件"]',
  'button[aria-label="Download file"]',
  'button[aria-label="Download"]',
  'button[aria-label*="Download full size" i]',
  'button[aria-label*="下载原图"]',
  'button[aria-label*="Download image" i]',
  'button[aria-label*="下载图片"]',
  'a[download]',
];

export function buildScopeInfoJs(scope, markerSelector, selList) {
  if (scope !== "current_turn") {
    return "({ roots: [document], scoped: false, excludedMarkers: 0 })";
  }
  if (typeof markerSelector === "string" && markerSelector.trim()) {
    return buildScopeRootsJs(markerSelector, selList);
  }
  return '({ roots: [], scoped: false, reason: "scope_unavailable", excludedMarkers: 0 })';
}

export function buildSharedDownloadTriggerJs({ match = null, scope = "all", markerSelector = null, selectors = DEFAULT_DOWNLOAD_SELECTORS } = {}) {
  const matchNeedle = typeof match === "string" && match.trim() ? match.trim().toLowerCase() : null;
  const selList = Array.isArray(selectors) ? selectors.join(", ") : String(selectors || DEFAULT_DOWNLOAD_SELECTORS.join(", "));
  const scopeExpr = buildScopeInfoJs(scope, markerSelector, selList);
  return `(() => {
  const matchNeedle = ${JSON.stringify(matchNeedle)};
  const isVisible = (el) => {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const sel = ${JSON.stringify(selList)};
  const scopeInfo = ${scopeExpr};
  const roots = Array.isArray(scopeInfo?.roots) ? scopeInfo.roots : [document];
  const matchesFilter = (el) => {
    if (!matchNeedle) return true;
    const own = [
      typeof el.getAttribute === "function" ? el.getAttribute("aria-label") : "",
      typeof el.getAttribute === "function" ? el.getAttribute("download") : "",
      typeof el.getAttribute === "function" ? el.getAttribute("title") : "",
      el.innerText || el.textContent || "",
    ].join(" ").toLowerCase();
    if (own.includes(matchNeedle)) return true;
    if (typeof el.closest === "function") {
      const container = el.closest('[class*="attachment"], [data-testid], article, [data-message-author-role]');
      if (container && String(container.innerText || container.textContent || "").toLowerCase().includes(matchNeedle)) {
        return true;
      }
    }
    return false;
  };
  const seen = new Set();
  const candidates = [];
  for (const root of roots) {
    if (!root || typeof root.querySelectorAll !== "function") continue;
    for (const el of root.querySelectorAll(sel)) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (isVisible(el) && !el.disabled && matchesFilter(el)) candidates.push(el);
    }
  }
  const clicked = [];
  for (const el of candidates) {
    try {
      el.click();
      clicked.push(String((typeof el.getAttribute === "function" && (el.getAttribute("aria-label") || el.getAttribute("download"))) || el.innerText || "").trim() || "download");
    } catch (e) {}
  }
  return {
    clickedCount: clicked.length,
    labels: clicked,
    scoped: Boolean(scopeInfo?.scoped),
    excludedMarkers: Number(scopeInfo?.excludedMarkers) || 0,
    ...(scopeInfo?.reason ? { reason: scopeInfo.reason } : {}),
  };
})()`;
}
