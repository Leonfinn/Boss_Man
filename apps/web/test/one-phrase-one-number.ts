// BOS-2965: the owner saw "58 merged, watching" in the Board strip and "Merged, watching 60" on the lane heading, two
// numbers for one phrase. This finds every count phrase (WATCH_WORDS, shared) on a page with the number next to it,
// either "58 watching" or a heading and its count run together in the text ("watching60"), and returns each phrase
// that shows more than one number. Use it on one page only: the Board and the Dashboard count apart (the browser vs the
// server's stats), so their numbers can differ for a few seconds for real; only their words have to match.
import { WATCH_WORDS } from "@boss-man/shared";

export function phrasesWithTwoNumbers(text: string, phrases: readonly string[] = Object.values(WATCH_WORDS)): string[] {
  const flat = text.replace(/\s+/g, " ");
  const out: string[] = [];
  for (const p of phrases) {
    const esc = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const seen = new Set<string>();
    for (const m of flat.matchAll(new RegExp(`(\\d+) ${esc}\\b`, "gi"))) seen.add(m[1]!);
    for (const m of flat.matchAll(new RegExp(`\\b${esc}(\\d+)`, "gi"))) seen.add(m[1]!);
    if (seen.size > 1) out.push(`"${p}" shows ${[...seen].join(" and ")}`);
  }
  return out;
}
