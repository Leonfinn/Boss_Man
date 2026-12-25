// DR-099 (BOS-4676): the one place for the words of a hold by a company's share. The scheduler stores `shareHeldReason` on
// the waiting wake, readable as it is, and the ticket page, the Board and the checks that watch for stuck work read it back
// here, so no two of them can say something different about the same hold.

/** Starts with "subscription " like every other usage hold, so each reader of those counts it as one. */
export const SHARE_HELD_PREFIX = "subscription share: ";
/** SQL LIKE pattern: such wakes are looked at again on every pass, so a hold ends as soon as there is something spare. */
export const SHARE_HELD_LIKE = `${SHARE_HELD_PREFIX}%`;

export const isShareHeldReason = (reason: string | null | undefined): boolean => !!reason?.startsWith(SHARE_HELD_PREFIX);

export interface ShareHold {
  company: string;
  /** The subscription, or several as they read in a sentence ("Claude Max and Claude Max 2"). */
  plan: string;
  /**
   * over_share: it used its share. share_lent: part of its share was lent out earlier. no_share: it has none, and what was
   * left is used. Nothing of its own, so the reset alone frees nothing: all_shared (it has no share and the others add up
   * to 100%) and zero_share (its share is 0%).
   */
  why: "over_share" | "share_lent" | "no_share" | "all_shared" | "zero_share";
  /** False is "Keep it until the reset": nothing to borrow. */
  lending: boolean;
}

const FIRM = ", so its routine work waits for the reset.";
const NONE_SPARE = ", and there is nothing to borrow right now.";

/** With nothing of its own the company can only borrow; when nothing is lent, only a share lets its routine work start. */
const nothingOwn = ({ company, plan, why }: Pick<ShareHold, "company" | "plan" | "why">): string | null =>
  why === "all_shared" ? `${company} has no share of ${plan}` : why === "zero_share" ? `${company}'s share of ${plan} is 0%` : null;
const ONLY_BORROW = ", so it can only borrow, and there is nothing to borrow right now.";
const ALL_SHARED = ", and the other companies' shares add up to 100%.";

/** False when only the owner ends the hold: nothing is lent and the reset brings the company nothing. */
export const shareHoldEnds = (h: Pick<ShareHold, "why" | "lending">): boolean => h.lending || (h.why !== "all_shared" && h.why !== "zero_share");

const cause = ({ company, plan, why }: ShareHold): string =>
  why === "over_share"
    ? `${company} has used its share of ${plan} for this week`
    : why === "share_lent"
      ? `Part of ${company}'s share of ${plan} was lent out earlier this week`
      : `${company} has no share of ${plan}. The companies with no share have used what was left for this week`;

const sentence = (h: ShareHold): string => {
  const none = nothingOwn(h);
  if (none) return none + (h.lending ? ONLY_BORROW : h.why === "all_shared" ? ALL_SHARED : ".");
  return cause(h) + (h.lending ? (h.why === "share_lent" ? NONE_SPARE.replace("to borrow", "spare") : NONE_SPARE) : FIRM);
};

export const shareHeldReason = (h: ShareHold): string => SHARE_HELD_PREFIX + sentence(h);

/** The hold a stored reason states, or null when it isn't one. */
export function readShareHold(reason: string | null | undefined): ShareHold | null {
  if (!reason || !isShareHeldReason(reason)) return null;
  const text = reason.slice(SHARE_HELD_PREFIX.length);
  const lending = text.endsWith(" right now.");
  const forms: Array<[ShareHold["why"], RegExp]> = [
    ["all_shared", /^(.+) has no share of (.+)(?:, so it can only borrow, |, and the other companies' shares add up to )/],
    ["zero_share", /^(.+)'s share of (.+) is 0%[.,]/],
    ["share_lent", /^Part of (.+)'s share of (.+) was lent out earlier this week, /],
    ["no_share", /^(.+) has no share of (.+)\. The companies with no share have used /],
    ["over_share", /^(.+) has used its share of (.+) for this week, /],
  ];
  for (const [why, form] of forms) {
    const m = form.exec(text);
    if (m) return { company: m[1]!, plan: m[2]!, why, lending };
  }
  return null;
}

/** The ticket page's words: who waits, why, what ends it, and what the owner can do meanwhile. `until` is already in words. */
export function shareHoldBanner(h: ShareHold, agent: string | null, until: string | null): { headline: string; detail: string } {
  const who = agent ?? "Its agent";
  const none = nothingOwn(h) !== null;
  const headline = !shareHoldEnds(h) ? `${who} can't start this on ${h.plan}.` : h.lending ? `${who} is waiting for spare allowance.` : `${who} is paused until ${until ?? "the weekly reset"}.`;
  const ends = h.lending ? ` This starts by itself when there is${none ? "" : `, or at the reset${until ? ` on ${until}` : ""}`}.` : "";
  return { headline, detail: `${sentence(h)}${ends} Run this one now, mark it urgent, or give ${h.company} a ${h.why === "no_share" || h.why === "all_shared" ? "" : "bigger "}share in Settings.` };
}

/** The Board card's line. */
export const shareHoldLine = (h: ShareHold): string =>
  nothingOwn(h) ? `Held: ${nothingOwn(h)}.` : h.why === "over_share" ? `Held: ${h.company} has used its share of ${h.plan}.` : h.why === "share_lent" ? `Held: part of ${h.company}'s share of ${h.plan} was lent out.` : `Held: ${h.company} has no share of ${h.plan}, and what was left is used.`;

/** The one activity line per company, subscription and week. */
export const shareReachedLine = ({ company, plan, why, lending }: ShareHold): string =>
  nothingOwn({ company, plan, why })
    ? `${nothingOwn({ company, plan, why })}, so its routine work ${lending ? "starts there only when there is allowance to spare" : "doesn't start there"}`
    : why === "over_share"
    ? `${company} reached its share of ${plan} this week`
    : why === "share_lent"
      ? `Part of ${company}'s share of ${plan} was lent out this week, so its routine work waits for a while`
      : `${company} has no share of ${plan}, and what was left for this week is used`;
