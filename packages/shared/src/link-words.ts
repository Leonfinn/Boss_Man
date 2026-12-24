// The words a piece of text shows when its links are not drawn (BOS-4167). A report card names a wiki
// page as a Markdown link, and an agent may name one as [[slug]]; plain-text places (search results,
// notifications, alerts, CSV and row titles) show the words, never the address or the markup.
export function linkWords(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\(([^)]*)\)/g, "$1")
    .replace(/\[((?:[^\[\]]|\[[^\[\]]*\])+)\]\(([^)]*)\)/g, "$1")
    .replace(/\[\[([^\]|#]+?)(#[^\]]*)?\]\]/g, "$1$2");
}
