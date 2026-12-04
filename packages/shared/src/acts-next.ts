// BOS-3447 (BOS-3438 design, row N4 / case 6): the one "who acts next" for an alert.
//
// Case 6 of BOS-3436: a banner named the CEO as the one acting when the card had already moved on to a step only the owner
// could answer. Each screen had worked out "who has it" its own way (from the rung, from a name it kept, from words it wrote
// once), so they drifted apart. Every banner, status line or card line that says who is on an alert now reads this and
// nothing else: it takes the card's current ladder rung and the agent the card is for (forAgentId, by name) and answers
// the owner, the CEO, the Scrum Master or the fixer by name, or nobody when the card is closed.
//
// A plan stands only while its time is in the future and only for the rung it was made on: "the CEO plans to act by 14:30"
// is shown while the CEO's plan stands, and once its time passes (or the card climbs) the line goes back to the holder.
//
// It lives in packages/shared so the server's lines and the web pages that print one call the same function. The guard
// (packages/shared/test/acts-next-guard.test.ts) fails if another function writes these words.

type At = Date | string;

export type ActsNextRung = "fixer" | "scrum_master" | "ceo" | "owner";

/** What a card says about who holds it now. Everything here is read from the card, nothing is guessed. */
export type ActsNextCard = {
  /** false once the card is answered, withdrawn or closed: nobody acts on it. */
  open: boolean;
  /** The alert ladder's current rung (context.ladder.rung). */
  rung: ActsNextRung;
  /** The name of the agent in the card's forAgentId (set on the fixer and Scrum Master rungs); null when the rung names nobody. */
  forAgentName?: string | null;
  /** The time the holder said its plan is done by (the fault tool), and the rung that plan was made on. */
  planBy?: At | null;
  planRung?: ActsNextRung | null;
  /** When the card reached this rung and how many minutes the rung has, for "until HH:MM UTC". */
  since?: At | null;
  minutes?: number | null;
  /** Who is reading the line: the holder is then "you". */
  viewer?: "owner" | "ceo";
};

export type ActsNext = {
  who: "nobody" | "owner" | "ceo" | "scrum_master" | "fixer";
  /** The agent's name when the card names one (fixer, Scrum Master); null otherwise. */
  name: string | null;
  /** The holder as a phrase: "the CEO", "Kit", "the owner", "you", "nobody". */
  label: string;
  /** Where the card sits, as a phrase: "with the CEO until 14:30 UTC", "on the owner's queue", "closed". */
  where: string;
  /** The plan line while a plan stands ("The CEO plans to act by 14:30 UTC."), else null. */
  plan: string | null;
  /** The plan's time (ISO) while it stands, else null. */
  planBy: string | null;
};

const ms = (at: At | null | undefined): number | null => {
  if (at === null || at === undefined) return null;
  const t = (typeof at === "string" ? new Date(at) : at).getTime();
  return Number.isFinite(t) ? t : null;
};

const hhmm = (t: number): string => {
  const d = new Date(t);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
};

const upFirst = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

/** The one "who acts next" for an alert card, at `now`. See the file header. */
export function actsNext(card: ActsNextCard, now: Date): ActsNext {
  if (!card.open) return { who: "nobody", name: null, label: "nobody", where: "closed", plan: null, planBy: null };
  const name = card.forAgentName?.trim() || null;
  const you = (who: "owner" | "ceo") => card.viewer === who;
  let who: ActsNext["who"];
  let label: string;
  switch (card.rung) {
    case "owner":
      who = "owner";
      label = you("owner") ? "you" : "the owner";
      break;
    case "ceo":
      who = "ceo";
      label = you("ceo") ? "you" : "the CEO";
      break;
    case "scrum_master":
      who = "scrum_master";
      label = name ?? "the Scrum Master";
      break;
    case "fixer":
      who = "fixer";
      label = name ?? "the agent named to fix it";
      break;
  }
  // A plan stands for the rung it was made on, until its time. The owner's rung has no plan (only the fixer and the CEO plan).
  const planAt = ms(card.planBy);
  const standing = planAt !== null && planAt > now.getTime() && (who === "fixer" || who === "ceo") && (!card.planRung || card.planRung === card.rung);
  const plan = standing ? `${upFirst(label)} ${label === "you" ? "plan" : "plans"} to act by ${hhmm(planAt)}.` : null;
  const sinceAt = ms(card.since);
  const until = standing ? planAt : sinceAt !== null && typeof card.minutes === "number" ? sinceAt + card.minutes * 60_000 : null;
  const where = who === "owner" ? "on the owner's queue" : `with ${label}${until !== null && who === "ceo" ? ` until ${hhmm(until)}` : ""}`;
  return { who, name, label, where, plan, planBy: standing ? new Date(planAt).toISOString() : null };
}

/**
 * The merge banner's "who has it" sentence, from actsNext's answer and the time of the holder's newest run since the card was
 * raised (null: none yet). The owner's step has no run to wait for.
 */
export function holdsLine(acts: ActsNext, ranAt: At | null | undefined): string {
  if (acts.who === "nobody") return "Nobody has it: the alert is closed.";
  if (acts.who === "owner") return "The owner has it.";
  const t = ms(ranAt);
  return t !== null ? `${upFirst(acts.label)} has it and started a run on it at ${hhmm(t)}.` : `${upFirst(acts.label)} has it and has not started a run on it yet.`;
}
