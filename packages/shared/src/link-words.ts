// The words a piece of text shows when its links are not drawn (BOS-4167). A report card names a wiki
// page as a Markdown link to an in-app route, and an agent may name one as [[slug]]; plain-text places
// (search results, notifications, alerts, CSV and row titles) show the words, never the address or the
// markup. Ordinary web links keep their written address, so a notification or webhook never loses it.
// Fenced and inline code are shown as written: `if [[ -f x ]]` and `grep '[[:space:]]'` are shell syntax,
// not page names, and a double bracket followed by a space or a colon is never a page name (BOS-4167).
const PATTERN =
  /!\[([^\]]*)\]\(\/api\/ticket-images\/[^)]*\)|\[((?:[^\[\]]|\[[^\[\]]*\])+)\]\((?:#\/|\/api\/ticket-images\/)[^)]*\)|\[\[(?![:\s])([^\]|#]+?)(#[^\]]*)?\]\]/g;

const VERBATIM = [/```[\s\S]*?```/g, /`[^`\n]*`/g];

function verbatimRanges(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const re of VERBATIM) {
    for (const m of text.matchAll(re)) out.push([m.index!, m.index! + m[0].length]);
  }
  return out;
}

export function linkWords(text: string): string {
  const ranges = verbatimRanges(text);
  const inside = (at: number) => ranges.some(([s, e]) => at >= s && at < e);
  let out = "";
  let at = 0;
  for (const m of text.matchAll(PATTERN)) {
    if (inside(m.index!)) continue;
    out += text.slice(at, m.index!);
    at = m.index! + m[0].length;
    if (m[1] !== undefined) out += m[1];
    else if (m[2] !== undefined) out += m[2];
    else out += (m[3] ?? "") + (m[4] ?? "");
  }
  return out + text.slice(at);
}
