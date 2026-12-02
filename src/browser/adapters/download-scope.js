// Round 77, item 1 (F4) — scope the download click hook to the CURRENT turn.
//
// All three adapters share one turn shape: user-message markers in
// document order, each turn running from its user message until the next
// user message. The current turn starts at the LAST user marker; its
// following siblings up to (not including) the next user marker belong
// to it — that covers controls inside the user-message element itself
// and controls in the following assistant block(s), and excludes every
// earlier turn. This reuses the same marker selectors the adapters'
// buildAnswerTextJs already relies on (ChatGPT
// div[class~="group/user-message"], Gemini user-query, Claude
// userMessageSelector); no new turn detector is invented.
//
// The returned string is a JS IIFE for the page, evaluating to:
//   { roots, scoped, excludedMarkers }
//   roots: the current turn's containers — [document] when no marker
//     exists, i.e. the old document-wide behaviour, flagged scoped:false
//     so evidence can tell the fallback ran;
//   scoped: whether the scope actually narrowed to one turn;
//   excludedMarkers: earlier user markers outside the scope.
export function buildScopeRootsJs(markerSelector) {
  return `(() => {
  const markers = [...document.querySelectorAll(${JSON.stringify(markerSelector)})];
  if (!markers.length) return { roots: [document], scoped: false, excludedMarkers: 0 };
  const last = markers[markers.length - 1];
  const roots = [last];
  let node = last.nextElementSibling;
  while (node && !(typeof node.matches === "function" && node.matches(${JSON.stringify(markerSelector)}))) {
    roots.push(node);
    node = node.nextElementSibling;
  }
  return { roots, scoped: true, excludedMarkers: markers.length - 1 };
})()`;
}
