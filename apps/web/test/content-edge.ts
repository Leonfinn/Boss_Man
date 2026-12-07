// Content-edge helper for render tests (BOS-3552, docs/28-browser-checks.md).
//
// A line that stays inside its box's border can still touch or cross the padding: the Board age line
// ("under an hour in progress") ran flush against the card's edge while a border-box check passed.
// `contentEdgeProblems` is a plain function with no imports so a test can hand it to `page.evaluate`.
// For each element matching `boxSelector` it reads the box's padding and returns a problem for every
// descendant (or the text itself) whose right or left side crosses the CONTENT edge (border box minus
// padding), and for the box's own horizontal scroll. An empty list means every line sits inside the padding.
export type EdgeArgs = { boxSelector: string; tolerance?: number };

export function contentEdgeProblems({ boxSelector, tolerance = 0.5 }: EdgeArgs): string[] {
  const problems: string[] = [];
  document.querySelectorAll<HTMLElement>(boxSelector).forEach((box, i) => {
    const cs = getComputedStyle(box);
    const b = box.getBoundingClientRect();
    const left = b.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
    const right = b.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight);
    const label = `${boxSelector}[${i}] "${(box.innerText || "").slice(0, 40).replace(/\s+/g, " ")}"`;
    if (box.scrollWidth - box.clientWidth > 1) problems.push(`${label}: scrolls sideways by ${box.scrollWidth - box.clientWidth}px`);
    // Every text node, measured with a range, so a wrapped inline run is checked line by line.
    const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.textContent?.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const r of Array.from(range.getClientRects())) {
        if (r.width === 0) continue;
        if (r.right > right + tolerance) problems.push(`${label}: text "${n.textContent.trim().slice(0, 30)}" runs ${(r.right - right).toFixed(1)}px past the content edge`);
        if (r.left < left - tolerance) problems.push(`${label}: text "${n.textContent.trim().slice(0, 30)}" starts ${(left - r.left).toFixed(1)}px before the content edge`);
      }
    }
  });
  return problems;
}
