// BOS-2738 (cock-ups round 7, G2): who is woken when the owner answers an agent's card. One ordered table
// replaces the routing patched in BOS-2291, BOS-2593/2594 and BOS-2655. The first row that matches decides.
// Pure: the caller reads the facts and acts on the answer.

export type AnswerWakeFacts = {
  /** The card is about a ticket (its own, or one it blocked). */
  hasTicket: boolean;
  /** The raiser is still an active agent of the company. */
  raiserActive: boolean;
  raiserIsCeo: boolean;
  /** The ticket's state, and who holds it now (null: nobody). */
  ticketState: string | null;
  assigneeIsRaiser: boolean;
  hasAssignee: boolean;
  /** The raiser has a run on the ticket, so it was once theirs (a peer asking about it has none). */
  raiserWorkedTicket: boolean;
};

export type AnswerWakeRow = "no-ticket" | "raiser-gone" | "ceo-card" | "review-or-done" | "raiser-owns" | "never-owned" | "handed-over";

export type AnswerWakeTarget = { row: AnswerWakeRow; wake: "raiser" | "assignee" | "ceo"; tellCeo: boolean };

/** The rows, in the order they are tried. Exported so the test can name each one. */
export const ANSWER_WAKE_ROWS: { row: AnswerWakeRow; when: (f: AnswerWakeFacts) => boolean; wake: AnswerWakeTarget["wake"]; tellCeo: boolean }[] = [
  // A card with no ticket has no assignee to prefer: the raiser hears it.
  { row: "no-ticket", when: (f) => !f.hasTicket, wake: "raiser", tellCeo: false },
  // The raiser has left the company: the CEO takes the answer, there is nobody to wake.
  { row: "raiser-gone", when: (f) => !f.raiserActive, wake: "ceo", tellCeo: false },
  // The CEO's own card is the CEO's to hear, whoever holds the ticket.
  { row: "ceo-card", when: (f) => f.raiserIsCeo, wake: "raiser", tellCeo: false },
  // A ticket in review or done: the raiser may be its reviewer.
  { row: "review-or-done", when: (f) => f.ticketState === "review" || f.ticketState === "done", wake: "raiser", tellCeo: false },
  { row: "raiser-owns", when: (f) => !f.hasAssignee || f.assigneeIsRaiser, wake: "raiser", tellCeo: false },
  // An architect, PM or QA agent asking about a peer's ticket never owned it, and still hears the answer.
  { row: "never-owned", when: (f) => !f.raiserWorkedTicket, wake: "raiser", tellCeo: false },
  // Reissued or handed over: the ticket's current assignee hears it; the CEO is told once the raiser was not woken.
  { row: "handed-over", when: () => true, wake: "assignee", tellCeo: true },
];

export function answerWakeTarget(f: AnswerWakeFacts): AnswerWakeTarget {
  const hit = ANSWER_WAKE_ROWS.find((r) => r.when(f))!;
  return { row: hit.row, wake: hit.wake, tellCeo: hit.tellCeo };
}
