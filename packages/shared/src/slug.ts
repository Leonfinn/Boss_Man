// One place that turns a title into a wiki page address (BOS-4167). The server names a page by its
// stored slug, and the web builds the address to that page before the page itself has loaded, so
// both read the same rule: a change on one side can't quietly point the owner at a page that is not there.

/**
 * "2026 agent landscape!" → "2026-agent-landscape". The ends are trimmed after the cut to 80, so a
 * long title cut just after a word never leaves a slug ending in "-" (BOS-1324: DR-058 got two pages).
 */
export function slugify(title: string) {
  return (
    title
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^\w\s-]/g, "")
      .replace(/[\s_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80)
      .replace(/-+$/, "") || "page"
  );
}
