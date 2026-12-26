// The words a piece of text shows when its links are not drawn (BOS-4167). A report card names a wiki
// page as a Markdown link to an in-app route, and an agent may name one as [[slug]]; plain-text places
// (search results, notifications, alerts, CSV and row titles) show the words, never the address or the
// markup. Ordinary web links keep their written address, so a notification or webhook never loses it.
export function linkWords(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\((\/api\/ticket-images\/[^)]*)\)/g, "$1")
    .replace(/\[((?:[^\[\]]|\[[^\[\]]*\])+)\]\((?:#\/|\/api\/ticket-images\/)[^)]*\)/g, "$1")
    .replace(/\[\[([^\]|#]+?)(#[^\]]*)?\]\]/g, "$1$2");
}
