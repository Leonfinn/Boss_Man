// BOS-3944: the search box on the Merge queue page. It filters the open tab's rows as the owner types, client-side only:
// ticket reference ("BOS-3379" or just "3379"), any word of the title, or the agent's name. Case-insensitive, and every
// word the owner types has to match (as the Scrum Master log's filter does, BOS-2542), so "3379 george" finds that one.

/** The words of a search box's text, lower-cased. Empty when the box is empty or only spaces. */
export function filterWords(text: string): string[] {
  return text.toLowerCase().split(/\s+/).filter(Boolean);
}

/** The text a search box matches against: the ticket's reference, its title and the agent's name shown on the row. */
export function searchableText(ref: string | null | undefined, title: string | null | undefined, agent: string | null | undefined): string {
  return [ref, title, agent].filter((p): p is string => !!p).join(" ").toLowerCase();
}

/** True when every typed word is in the row's text; true when nothing is typed. */
export function matchesFilter(words: string[], text: string): boolean {
  return words.every((w) => text.includes(w));
}

/** "Show all" while a filter is on: the header count reads "3 of 12" so it agrees with the rows shown (BOS-1800). */
export function shownCountText(shown: number, total: number): string {
  return shown === total ? `${total}` : `${shown} of ${total}`;
}

/** BOS-3944: a tab badge while a search is on always reads "x of y", even when every row matches, as the criterion asks. */
export function shownOfTotalText(shown: number, total: number): string {
  return `${shown} of ${total}`;
}
