// BOS-2965: the owner saw "58 merged, watching" in the Board strip and "Merged, watching 60" on the lane heading, two
// numbers for one phrase. This finds every count phrase (WATCH_WORDS, shared) on a page with the number in front of it
// ("58 watching"), plus each lane heading and its count, passed in as they are read from the heading and its number
// (page text runs a heading's count into the next line, "Merged602 waiting…", so it is not guessed from the text). It
// returns each phrase that shows more than one number. Use it on one page at a time, or on Board and Dashboard text
// built from the same counts: in real use the Board counts in the browser and the Dashboard from the server's stats, so
// their numbers can differ for a few seconds; only their words have to match.
import { WATCH_WORDS } from "@boss-man/shared";

export function phrasesWithTwoNumbers(text: string, headings: ReadonlyArray<{ phrase: string; n: number }> = [], phrases: readonly string[] = Object.values(WATCH_WORDS)): string[] {
  // Line breaks are kept: a number ends a line before a heading ("Review\n3\nMerged") and is not that heading's count.
  const flat = text.replace(/[^\S\n]+/g, " ");
  const out: string[] = [];
  for (const p of phrases) {
    const esc = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const seen = new Set<string>();
    // A number on its own: not the tail of "Merged60".
    for (const m of flat.matchAll(new RegExp(`(?<![\\w])(\\d+) ${esc}\\b`, "gi"))) seen.add(m[1]!);
    for (const h of headings) if (h.phrase.trim().toLowerCase() === p.toLowerCase()) seen.add(String(h.n));
    if (seen.size > 1) out.push(`"${p}" shows ${[...seen].join(" and ")}`);
  }
  return out;
}
