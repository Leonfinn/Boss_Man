// BOS-1634: a limit as the owner saved it and as the scheduler enforces it. The server sends `because`, `since` and
// `until` only when the number in force is lower (a server update's hold), and every screen words it with this one
// function, so Settings and the dashboard can't drift from each other or from the server.

export type LimitInForce = { saved: number; inForce: number; because: string | null; since: string | null; until: string | null };

const clock = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

/** A server update's quiet wait, as the dashboard and Settings → Updates read it; `endsAt` and `endsBy` are absent from an older server. */
export type QuietWaitView = { deadline: string | null; endsAt?: string; endsBy?: "go-ahead" | "if-memory" | "by-hand" };

/**
 * BOS-4330: when a waiting server update asks the owner, and when and how its wait ends by itself. "Keep waiting" moves the
 * asking time past the wait's own end, so the asking time is said only while it is still to come and before that end.
 */
export function quietWaitEnds(w: QuietWaitView, time: (iso: string) => string, now = Date.now()): string {
  const asked = w.deadline && (!w.endsAt || (Date.parse(w.deadline) < Date.parse(w.endsAt) && Date.parse(w.deadline) > now)) ? `You'll be asked at ${time(w.deadline)} if it is still waiting.` : "";
  const end = !w.endsAt
    ? ""
    : w.endsBy === "go-ahead"
      ? `It goes ahead by itself by ${time(w.endsAt)} at the latest.`
      : w.endsBy === "if-memory"
        ? `At ${time(w.endsAt)} it goes ahead only if the machine reports enough free memory; if not, it is not sent.`
        : w.endsBy === "by-hand"
          ? `If it hasn't been applied by ${time(w.endsAt)}, Boss Man stops making room.`
          : "";
  return [asked, end].filter(Boolean).join(" ");
}

/** "Saved 16 · in force 3 until the update goes in", or null when the saved number is the one in force. */
export function inForceHeadline(l: LimitInForce | null | undefined): string | null {
  if (!l || !l.because || l.inForce >= l.saved) return null;
  return `Saved ${l.saved} · in force ${l.inForce} until the update goes in`;
}

/**
 * The reason in a sentence: why, since when, when it ends, and that the owner has nothing to change. BOS-4330: `until` is the
 * end of the step the update is on; the limit stays lower through the next step (the build, the trial), so it promises no more.
 */
export function inForceReason(l: LimitInForce): string {
  const since = l.since ? ` since ${clock(l.since)}` : "";
  const until = l.until ? ` It goes back to ${l.saved} when the update's hold lifts; the update's current step ends by ${clock(l.until)} at the latest.` : "";
  return `Lower because ${l.because}${since}.${until} ${NOTHING_TO_CHANGE}`;
}
const NOTHING_TO_CHANGE = "Nothing to change: runs already going carry on, and your number comes back by itself.";

/**
 * BOS-4330: the same, for a line that has just said what the update is doing (the dashboard's): it doesn't give that reason a
 * second time, nor the end time when `endSaid`.
 */
export function inForceAfterUpdate(l: LimitInForce, endSaid: boolean): string {
  const step = l.until && !endSaid ? `; the update's current step ends by ${clock(l.until)} at the latest` : "";
  return `The limit goes back to ${l.saved} when the update's hold lifts${step}. ${NOTHING_TO_CHANGE}`;
}
