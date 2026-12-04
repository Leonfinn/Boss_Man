// BOS-3531: why an In progress ticket has no agent run going now. The green pulse means a live run and nothing else;
// every other In progress ticket gets one plain line from here, the same words on the card and in the strip's list.
// The card's own fields name the cases the board already knows (plan, agent busy, quota, quick check); the server's
// `idleReason` adds the two it alone can see (held by a server/runner update, waiting after a failed check).
import type { Ticket } from "./api";

type Idle = Pick<Ticket, "working" | "wipExempt" | "busyOnNumber" | "quotaHeldUntil" | "idleReason" | "ownCheck">;

/** A live run on the ticket now (the same `working` list the card's pulsing line and the Dashboard's agent count come from). */
export const isWorkingNow = (t: Pick<Ticket, "working">): boolean => (t.working?.length ?? 0) > 0;

/** The reason nothing is running, in plain words. `ref` writes a ticket number as its reference (BOS-12). */
export function idleReason(t: Idle, ref: (n: number) => string): string {
  if (t.wipExempt === "plan") return "waiting on a plan approval";
  if (t.wipExempt === "busy") return `agent busy on ${t.busyOnNumber ? ref(t.busyOnNumber) : "another ticket"}`;
  if (t.wipExempt === "waits") return "waiting on other work";
  if (t.quotaHeldUntil) return "held by the quota hold";
  if (t.ownCheck) return "its quick check is queued or running";
  if (t.idleReason === "update_hold") return "held back by a server or runner update";
  if (t.idleReason === "failed_check") return "waiting to be woken after a failed check";
  return "no run going and no reason recorded yet; it starts when the agent is woken";
}
