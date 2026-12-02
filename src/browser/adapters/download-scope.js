// Round 77, item 1 (F4) — scope the download click hook to the CURRENT turn.
// Round 79 REWROTE the scope computation (the round-77 rule was wrong on
// the live DOM — see below).
//
// All three adapters share one turn shape: user-message markers in
// document order, each turn running from its user message until the next
// user message. The current turn starts at the LAST user marker. This
// reuses the same marker selectors the adapters' buildAnswerTextJs
// already relies on (ChatGPT div[class~="group/user-message"], Gemini
// user-query, Claude userMessageSelector); no new turn detector is
// invented.
//
// Round 79 — the scope root is the SHARED OUTER TURN CONTAINER: the
// lowest common ancestor of the last user marker and the last visible
// download control on the page. Round 77 took "the last user marker +
// its following siblings" instead, but ChatGPT's live DOM (round 78,
// dom-ancestry.json) does not have that shape: the last marker's
// nextElementSibling is null, and the marker and the download buttons
// are DIFFERENT branches under the same outer turn container
// (div.flex.flex-col.eQ550zsq…, the LCA, kids 3) — the assistant's
// cards are NOT the marker's siblings. So the sibling walk found zero
// controls and the real buttons were counted as historical
// (scopeControls 0, pageControls 2, excludedCount 2).
//
// The guard is the membership test: a control belongs to the current
// turn iff the LCA of the last marker and that control contains no user
// marker other than the last one. Both in the current turn, their LCA
// is the shared turn container (or smaller — a control inside the user
// message itself), which holds only the last marker. The latest control
// is historical (the current turn has none): the LCA is a high container
// holding earlier markers, so the guard trips and the scope comes back
// empty — history is never clicked, and the caller reports
// download_control_not_found with excludedCount = every page control.
//
// Live evidence exists only for ChatGPT; Gemini/Claude share the
// container rule on the assumption their turns are container-shaped
// too, which is unverified (see the F4 row).
//
// The returned string is a JS IIFE for the page, evaluating to:
//   { roots, scoped, excludedMarkers }
//   roots: the current turn's containers — [document] when no marker
//     exists, i.e. the old document-wide behaviour, flagged scoped:false
//     so evidence can tell the fallback ran; [] when the guard tripped
//     (latest control historical) or no visible control exists, flagged
//     scoped:true so the caller can tell the scope narrowed and found
//     nothing in this turn;
//   scoped: whether the scope actually narrowed to one turn;
//   excludedMarkers: earlier user markers outside the scope.
export function buildScopeRootsJs(markerSelector, triggerSelector) {
  return `(() => {
  const markerSel = ${JSON.stringify(markerSelector)};
  const triggerSel = ${JSON.stringify(triggerSelector)};
  const isVisible = (el) => {
    if (!el) return false;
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
  const markers = [...document.querySelectorAll(markerSel)];
  if (!markers.length) return { roots: [document], scoped: false, excludedMarkers: 0 };
  const last = markers[markers.length - 1];
  const controls = [...document.querySelectorAll(triggerSel)].filter(isVisible);
  if (!controls.length) return { roots: [], scoped: true, excludedMarkers: markers.length - 1 };
  const root = lowestCommonAncestor(last, controls[controls.length - 1]);
  if (!root) return { roots: [], scoped: true, excludedMarkers: markers.length - 1 };
  const others = typeof root.querySelectorAll === "function"
    ? [...root.querySelectorAll(markerSel)].filter((m) => m !== last)
    : [];
  if (others.length) return { roots: [], scoped: true, excludedMarkers: markers.length - 1 };
  return { roots: [root], scoped: true, excludedMarkers: markers.length - 1 };
})()`;
}
