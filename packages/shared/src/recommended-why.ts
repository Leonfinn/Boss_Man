// BOS-3849 (ticket A of six from BOS-3847): the one-line "Why" a decision card keeps beside its recommended answer.
// One place decides three things, so the Decisions page, the Dashboard's short line, the phone's Approve message and the
// brief all say the same words:
//   - which button is the recommended one (none on a card with one button, none when the answer is not among the buttons);
//   - the reason's shape (one line, at most RECOMMENDED_WHY_MAX characters);
//   - how the reason reads ("Why: …").

/** The longest Why line a card keeps. */
export const RECOMMENDED_WHY_MAX = 160;

/**
 * A reason as saved: one line, white space collapsed, cut to RECOMMENDED_WHY_MAX characters (the last one "…" when it
 * was cut). Null for anything that is not text or is empty, so a card with no reason looks as it does today.
 */
export function cleanRecommendedWhy(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const one = raw.replace(/\s+/g, " ").trim().replace(/^why\s*:\s*/i, "");
  if (!one) return null;
  return one.length > RECOMMENDED_WHY_MAX ? `${one.slice(0, RECOMMENDED_WHY_MAX - 1).trimEnd()}…` : one;
}

type CardShape = { options: readonly string[] | null | undefined; recommendedOption: string | null | undefined };

/**
 * The button to tag "Recommended": the recommended answer when the card has two or more buttons and the answer is one of
 * them. A card with one button has nothing to choose, and a recommended answer that is no button has nothing to tag.
 */
export function taggedRecommendation(d: CardShape): string | null {
  const options = d.options ?? [];
  if (options.length < 2 || !d.recommendedOption) return null;
  return options.includes(d.recommendedOption) ? d.recommendedOption : null;
}

/** The words under the recommended button: "Why: …", or null when the card saved no reason or tags no button. */
export function recommendedWhyLine(d: CardShape & { recommendedWhy?: string | null }): string | null {
  if (!taggedRecommendation(d)) return null;
  const why = cleanRecommendedWhy(d.recommendedWhy);
  return why ? `Why: ${why}` : null;
}

/** A card the server must say a word about: a recommended answer that is not one of its buttons (the card is still raised). */
export function recommendedMissingFromOptions(d: CardShape): boolean {
  const options = d.options ?? [];
  return options.length > 0 && !!d.recommendedOption && !options.includes(d.recommendedOption);
}
