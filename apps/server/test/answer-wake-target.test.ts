import { describe, expect, it } from "vitest";
import { ANSWER_WAKE_ROWS, answerWakeTarget, type AnswerWakeFacts, type AnswerWakeRow } from "../src/services/answer-wake-target.js";

// BOS-2738: one row per case of the ordered answer-wake table. Removing a row from the table fails the row's case
// (it falls through to a different row), and the last test fails if a row has no case here.
const base: AnswerWakeFacts = { hasTicket: true, raiserActive: true, raiserIsCeo: false, ticketState: "in_progress", assigneeIsRaiser: false, hasAssignee: true, raiserWorkedTicket: true };

const cases: { name: string; facts: Partial<AnswerWakeFacts>; row: AnswerWakeRow; wake: string; tellCeo: boolean }[] = [
  { name: "no ticket: the raiser", facts: { hasTicket: false }, row: "no-ticket", wake: "raiser", tellCeo: false },
  { name: "raiser gone: the CEO", facts: { raiserActive: false }, row: "raiser-gone", wake: "ceo", tellCeo: false },
  { name: "the CEO's own card: the CEO", facts: { raiserIsCeo: true }, row: "ceo-card", wake: "raiser", tellCeo: false },
  { name: "ticket in review: the raiser (may be its reviewer)", facts: { ticketState: "review" }, row: "review-or-done", wake: "raiser", tellCeo: false },
  { name: "ticket done: the raiser", facts: { ticketState: "done" }, row: "review-or-done", wake: "raiser", tellCeo: false },
  { name: "raiser is still the assignee: the raiser", facts: { assigneeIsRaiser: true }, row: "raiser-owns", wake: "raiser", tellCeo: false },
  { name: "ticket has no assignee: the raiser", facts: { hasAssignee: false }, row: "raiser-owns", wake: "raiser", tellCeo: false },
  { name: "a peer who never owned the ticket: the raiser", facts: { raiserWorkedTicket: false }, row: "never-owned", wake: "raiser", tellCeo: false },
  { name: "reissued or handed over: the current assignee, CEO told", facts: {}, row: "handed-over", wake: "assignee", tellCeo: true },
  { name: "CEO-reissued agent card on a moved ticket: the current assignee, CEO told", facts: { raiserWorkedTicket: true, assigneeIsRaiser: false }, row: "handed-over", wake: "assignee", tellCeo: true },
];

describe("answerWakeTarget (BOS-2738)", () => {
  for (const c of cases) {
    it(c.name, () => {
      const got = answerWakeTarget({ ...base, ...c.facts });
      expect(got).toEqual({ row: c.row, wake: c.wake, tellCeo: c.tellCeo });
    });
  }

  it("a row earlier in the table beats a later one (a gone raiser is not woken even when the ticket moved)", () => {
    expect(answerWakeTarget({ ...base, raiserActive: false }).wake).toBe("ceo");
    expect(answerWakeTarget({ ...base, hasTicket: false, raiserActive: false }).row).toBe("no-ticket");
  });

  it("every row of the table has a case above", () => {
    const covered = new Set(cases.map((c) => c.row));
    expect(ANSWER_WAKE_ROWS.map((r) => r.row).filter((r) => !covered.has(r))).toEqual([]);
    expect(ANSWER_WAKE_ROWS.map((r) => r.row)).toEqual(["no-ticket", "raiser-gone", "ceo-card", "review-or-done", "raiser-owns", "never-owned", "handed-over"]);
  });
});
