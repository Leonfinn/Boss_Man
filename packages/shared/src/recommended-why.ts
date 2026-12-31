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
  if (one.length <= RECOMMENDED_WHY_MAX) return one;
  let cut = one.slice(0, RECOMMENDED_WHY_MAX - 1).trimEnd();
  // Do not leave half of an emoji (a lone high surrogate) before the ellipsis.
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/** BOS-3855: how a card's recommended answer reads in agent-facing text: its button text, or "none" when the card recommends nothing. */
export function recommendedAnswerText(option: string | null | undefined): string {
  const text = typeof option === "string" ? option.trim() : "";
  return text || "none";
}

/** BOS-3855: a quoted title or note kept short inside a Why line: at most max characters, ending "…" when cut. */
export function shortWhyTitle(raw: string, max = 60): string {
  const one = raw.replace(/\s+/g, " ").trim();
  if (one.length <= max) return one;
  if (max <= 1) return "…";
  return `${one.slice(0, max - 1).trimEnd()}…`;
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

type WhyShape = CardShape & { recommendedWhy?: string | null; context?: unknown };

/** The words under the recommended button: "Why: …" (or "Why (Kit's view): …" for an agent's own card), or null when the card saved no reason or tags no button. */
export function recommendedWhyLine(d: WhyShape): string | null {
  if (!taggedRecommendation(d)) return null;
  const why = cleanRecommendedWhy(d.recommendedWhy);
  if (!why) return null;
  const view = d.context && typeof d.context === "object" && typeof (d.context as { whyView?: unknown }).whyView === "string" ? (d.context as { whyView: string }).whyView.trim() : "";
  return view ? `Why (${view}'s view): ${why}` : `Why: ${why}`;
}

/** A card the server must say a word about: a recommended answer that is not one of its buttons (the card is still raised). */
export function recommendedMissingFromOptions(d: CardShape): boolean {
  const options = d.options ?? [];
  return options.length > 0 && !!d.recommendedOption && !options.includes(d.recommendedOption);
}

type AdvisedCardShape = CardShape & {
  kind?: string | null;
  context?: { advice?: { state?: string | null; recommendation?: string | null } | null } | null;
};

/**
 * BOS-328/BOS-3849: the one recommendation a card shows. Boss Man's rule sets `recommendedOption`; on a permission
 * card, when the CEO has advised Allow or Deny, the CEO's call is the headline and the primary button instead, and
 * `rule` carries the rule's opposite verdict. Tagged with the same rule as the buttons: a one-button card and an
 * answer that is no button tag nothing.
 */
export function effectiveRecommendation(d: AdvisedCardShape): { option: string | null | undefined; rule: string | null } {
  const tagged = (option: string | null | undefined) => taggedRecommendation({ options: d.options, recommendedOption: option });
  const advice = d.context?.advice;
  if (d.kind !== "permission" || advice?.state !== "advised" || !advice.recommendation) return { option: tagged(d.recommendedOption), rule: null };
  const option = (d.options ?? []).find((o) => (advice.recommendation === "allow" ? /^allow once$/i.test(o) : /^deny$/i.test(o)));
  if (!option) return { option: tagged(d.recommendedOption), rule: null };
  return { option: tagged(option), rule: d.recommendedOption && d.recommendedOption !== option ? d.recommendedOption : null };
}

/** BOS-3849: the "Why: …" under the recommended button: Boss Man's reason for its own answer, so it never sits under the CEO's different advice. */
export function whyUnderRecommended(d: CardShape & { recommendedWhy?: string | null }, tagged: string | null | undefined): string | null {
  return tagged && tagged === d.recommendedOption ? recommendedWhyLine(d) : null;
}
