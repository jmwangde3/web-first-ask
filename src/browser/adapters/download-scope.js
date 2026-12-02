// Round 77, item 1 (F4) — scope the download click hook to the CURRENT turn.
// Round 79 REWROTE the scope computation (the round-77 rule was wrong on
// the live DOM — see below). Round 81 REWROTE the guard (the round-79
// guard was wrong on the live DOM — see below).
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
// Round 81 — the round-79 guard was wrong on the live DOM too: its
// premise ("another marker inside the LCA = a different, historical
// turn") is false, because each user message is TWO NESTED markers —
// an outer wrapper (group/user-message flex flex-col items-end gap-2)
// containing an inner content marker (group/user-message flex w-full
// flex-col gap-1) — and an attachment turn adds an attachment-block
// marker inside the same wrapper. Round 80 (dom-nesting-*.json +
// dom-probe-*.json) proved both shapes: a one-turn session whose two
// markers have IDENTICAL text with the first CONTAINING the last
// (firstContainsLast: true, nestedAncestors: 1), and an older session
// whose LCA holds the attachment block and the same message's text
// block (othersInsideLca: 1). Both probes report scopeWouldBeEmpty:
// true under the round-79 guard — the guard ALWAYS tripped, so the
// scope was ALWAYS empty on the live DOM.
//
// The round-81 rule is CONTAINMENT COLLAPSE: a marker inside the LCA
// is "another turn" only when it is NOT part of the last message. The
// last message's markers are the last marker plus every marker that
// contains it (its marker ancestors — the outer wrapper) and every
// marker it contains; equivalently, everything inside the OUTERMOST
// marker ancestor of the last marker, which is the whole user message
// (attachment block + text block included). The guard still trips
// (empty scope, history never clicked) when the latest control is
// genuinely historical: the LCA is then a high container holding
// earlier turns' markers outside the last message.
//
// Known limitation (documented, not hidden): with a SINGLE turn in
// the conversation, marker evidence cannot distinguish "inside the
// turn" from "in page chrome after the conversation" — a stray
// download control in page chrome would be collected with the turn's
// own controls. No stray chrome control has ever been observed in
// live probes (rounds 78/80: pageControls always equaled the latest
// turn's controls); a depth bound was considered and rejected as
// arbitrary — it would risk new false positives on the unverified
// Gemini/Claude DOMs. If a stray chrome control is ever observed
// live, that is a new defect with its own evidence.
//
// Live evidence exists only for ChatGPT; Gemini/Claude share the
// container rule on the assumption their turns are container-shaped
// too, which is unverified (see the F4 row). The rule itself is
// adapter-agnostic (DOM containment only, no hashed classes); a
// marker selector that matches a conversation-level container would
// widen the outermost marker ancestor and weaken the guard — that is
// a per-adapter marker-quality issue, not a rule issue.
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
  const contains = (outer, inner) => {
    if (!outer || !inner) return false;
    let node = inner;
    while (node) { if (node === outer) return true; node = node.parentElement || null; }
    return false;
  };
  const markers = [...document.querySelectorAll(markerSel)];
  if (!markers.length) return { roots: [document], scoped: false, excludedMarkers: 0 };
  const last = markers[markers.length - 1];
  const controls = [...document.querySelectorAll(triggerSel)].filter(isVisible);
  if (!controls.length) return { roots: [], scoped: true, excludedMarkers: markers.length - 1 };
  const root = lowestCommonAncestor(last, controls[controls.length - 1]);
  if (!root) return { roots: [], scoped: true, excludedMarkers: markers.length - 1 };
  // Round 81 (F4) — containment collapse: the last message's markers
  // are the last marker plus its marker ancestors (the outer wrapper)
  // and its marker descendants. The OUTERMOST marker ancestor of the
  // last marker is the whole user message: the attachment block and
  // the text block of one message are both inside it. Only a marker
  // inside the LCA that is NOT contained in that outermost ancestor
  // is another turn — and only then the guard trips and the scope
  // comes back empty. The walk must not stop at the first non-marker
  // ancestor: the live chain is inner marker -> plain div -> outer
  // wrapper -> plain div -> turn container.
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
