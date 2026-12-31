// DR-099 (BOS-4675): each company gets a percentage of a subscription's weekly allowance, and lends what it doesn't use.
// This is the whole lending rule. It reads no database and keeps nothing between calls: the caller passes the week so far
// and gets back who may start routine work, so a restart or an update can't lose or corrupt it.
//
// Every amount is in points of the whole plan (0 to 100), for one weekly meter. Call it once per weekly meter.

/** A company over its share may borrow only while more than this is spare, so companies inside their share go first. */
export const BORROW_ABOVE_POINTS = 1;

/** Below this an amount is nothing: sums of small shares don't come out at exactly 0. */
const NOTHING = 1e-9;

/** One stretch of the week so far, oldest first. An hour each is fine enough (DR-099). */
export interface ShareStep {
  /** The part of the week still to come when this stretch began: 1 at the reset, 0 at the next one. */
  weekLeft: number;
  /** Points each company used in this stretch, by company id. A deleted company's use goes under any key that isn't a current company. */
  used: Readonly<Record<string, number>>;
  /** Points used in this stretch by something other than Boss Man. */
  outside?: number;
}

export interface ShareWeek {
  /** The plan's hold line in points, for example 95 (a funding source's quotaHoldAt × 100). */
  holdAt: number;
  /** False is "Keep it until the reset": a share is a firm limit and nothing is lent. */
  lending: boolean;
  /** Percentages by company id; they add up to 100 or less. A company left out has no share. */
  shares: Readonly<Record<string, number>>;
  /** Every current company's id, with a share or not. */
  companies: readonly string[];
  steps: readonly ShareStep[];
  /** The part of the week still to come now. */
  weekLeft: number;
}

/**
 * Why a company may start routine work, or why it waits.
 * May start: no_shares (the plan has none, so shares decide nothing), kept (some of its own share is kept for it),
 * in_share (it is inside its share and some allowance is spare), borrowing (over its share, using what others don't).
 * Waits: plan_full (the whole plan is at its hold line), over_share, share_lent (inside its share, but the days gone by
 * were lent and nothing is spare).
 */
export type ShareReason = "no_shares" | "kept" | "in_share" | "borrowing" | "plan_full" | "over_share" | "share_lent";

export interface ShareStanding {
  mayStart: boolean;
  why: ShareReason;
  /** True when these amounts belong to all the companies with no share together, not to this company alone. */
  together: boolean;
  /** The share in points: its percentage of the hold line, less outside use. */
  line: number;
  used: number;
  /** What nobody else can take. With lending off, all that is left of the share. */
  kept: number;
}

export interface ShareResult {
  /** By company id, one for every id in `companies`. */
  companies: Record<string, ShareStanding>;
  /** Allowance under the hold line that is neither used nor kept for anyone; below 0 when more is kept than is left. */
  spare: number;
}

interface Pot {
  percent: number;
  used: number;
  kept: number;
}

export function shareLending(week: ShareWeek): ShareResult {
  const sharing = week.companies.filter((id) => week.shares[id] !== undefined);
  const own = new Map<string, Pot>(sharing.map((id) => [id, { percent: week.shares[id]!, used: 0, kept: 0 }]));
  // What the shares leave belongs to the companies with none, together. With no such company it is promised to nobody, so
  // it is spare from the start. A deleted company's use counts here too: its share went back to the rest, and so does what it used.
  const promised = sharing.reduce((sum, id) => sum + week.shares[id]!, 0);
  const rest: Pot = { percent: sharing.length < week.companies.length ? Math.max(0, 100 - promised) : 0, used: 0, kept: 0 };
  const pots = [...own.values(), rest];

  // `plan` is what Boss Man may use: the hold line less what others took.
  let plan = week.holdAt;
  const line = (pot: Pot) => (pot.percent / 100) * plan;
  for (const pot of pots) pot.kept = line(pot);
  /** As the week goes by, the days gone move out of what is kept. Outside use shrinks every pot by the same proportion. */
  const settle = (weekLeft: number, outside: number) => {
    const before = plan;
    plan = Math.max(0, plan - Math.max(0, outside));
    const shrink = before > 0 ? plan / before : 0;
    for (const pot of pots) pot.kept = Math.max(0, Math.min(pot.kept * shrink, line(pot) * weekLeft, line(pot) - pot.used));
  };
  for (const step of week.steps) {
    settle(step.weekLeft, step.outside ?? 0);
    for (const [id, points] of Object.entries(step.used)) {
      const pot = own.get(id) ?? rest;
      pot.used += points;
      pot.kept -= points; // its own pot first; settle() stops it at 0
    }
  }
  settle(week.weekLeft, 0);

  const left = plan - pots.reduce((sum, pot) => sum + pot.used, 0);
  if (!week.lending) for (const pot of pots) pot.kept = Math.max(0, line(pot) - pot.used);
  const spare = left - pots.reduce((sum, pot) => sum + pot.kept, 0);

  const reason = (pot: Pot): ShareReason => {
    if (sharing.length === 0) return "no_shares";
    if (left <= NOTHING) return "plan_full";
    if (pot.kept > NOTHING) return "kept";
    const inside = pot.used < line(pot) - NOTHING;
    if (!week.lending) return "over_share";
    if (inside) return spare > NOTHING ? "in_share" : "share_lent";
    return spare > BORROW_ABOVE_POINTS ? "borrowing" : "over_share";
  };
  const companies: Record<string, ShareStanding> = {};
  for (const id of week.companies) {
    const pot = own.get(id) ?? rest;
    const why = reason(pot);
    companies[id] = { mayStart: why !== "plan_full" && why !== "over_share" && why !== "share_lent", why, together: pot === rest, line: line(pot), used: pot.used, kept: pot.kept };
  }
  return { companies, spare };
}

/** Why these percentages can't be saved, or null when they can. Whole numbers, 0 to 100 each and 100 at most together. */
export function shareTotalProblem(percents: readonly number[]): string | null {
  const total = percents.reduce((sum, p) => sum + p, 0);
  return total > 100 ? `These shares add up to ${total}%. Take off ${total - 100}% so they come to 100% or less.` : null;
}
