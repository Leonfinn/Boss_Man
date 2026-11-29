// BOS-3045 (background lane): retiedNote (BOS-3036) builds the update_ticket reply line from the rows retieChecks
// returned. Its four sentences were checked only through update_ticket's database path, and not the "kept" one;
// here each is checked on its own with plain objects and no database.
import { describe, expect, it } from "vitest";
import { retiedNote, type Retied } from "../src/services/after-merge-check-tickets.js";

const row = (over: Partial<Retied> = {}): Retied => ({
  checkId: "11111111-1111-4111-8111-111111111111",
  ref: "BOS-42",
  from: 2,
  to: null,
  folded: false,
  ...over,
});

describe("retiedNote", () => {
  it("is empty when nothing was retied, so the reply adds no line", () => {
    expect(retiedNote([])).toBe("");
  });

  it("a check that moved says its criterion's new number and that no new check was opened", () => {
    const note = retiedNote([row({ to: 3 })]);
    expect(note).toBe(
      " Check ticket BOS-42 (11111111-1111-4111-8111-111111111111) has the same words at criterion 3, so it now reports there (was 2); no new check was opened for it.",
    );
  });

  it("a check kept open for other builds' watches asks the CEO whether to cancel it", () => {
    const note = retiedNote([row({ kept: true })]);
    expect(note).toBe(
      " Criterion 2's check ticket BOS-42 (11111111-1111-4111-8111-111111111111) has no criterion left here, but holds other builds' watches too, so it was left open: ask the CEO whether to cancel it.",
    );
    expect(note).toContain("ask the CEO whether to cancel it");
    expect(note).not.toContain("closed as cancelled");
  });

  it("a folded link that let go says the check no longer reports here, not that it was closed", () => {
    const note = retiedNote([row({ folded: true })]);
    expect(note).toBe(
      " Criterion 2 is gone, so check ticket BOS-42 (11111111-1111-4111-8111-111111111111) no longer reports to this ticket.",
    );
    expect(note).not.toContain("closed as cancelled");
  });

  it("a check whose own criterion went says it was closed as cancelled", () => {
    const note = retiedNote([row()]);
    expect(note).toBe(
      " Criterion 2 is gone, so its check ticket BOS-42 (11111111-1111-4111-8111-111111111111) was closed as cancelled.",
    );
  });

  it("a moved check reads as moved even if it is also flagged kept or folded", () => {
    const moved = row({ to: 4, kept: true, folded: true });
    expect(retiedNote([moved])).toContain("now reports there (was 2)");
    expect(retiedNote([moved])).not.toContain("left open");
    expect(retiedNote([moved])).not.toContain("no longer reports");
  });

  it("gives two rows' sentences in order, separated by one space, with one leading space", () => {
    const note = retiedNote([row({ to: 3 }), row({ ref: "BOS-43", checkId: "22222222-2222-4222-8222-222222222222", from: 5, kept: true })]);
    expect(note).toBe(
      " Check ticket BOS-42 (11111111-1111-4111-8111-111111111111) has the same words at criterion 3, so it now reports there (was 2); no new check was opened for it." +
        " Criterion 5's check ticket BOS-43 (22222222-2222-4222-8222-222222222222) has no criterion left here, but holds other builds' watches too, so it was left open: ask the CEO whether to cancel it.",
    );
  });

  it("joins several rows with one space each, after the reply's leading space", () => {
    const note = retiedNote([row({ to: 3 }), row({ ref: "BOS-43", checkId: "22222222-2222-4222-8222-222222222222", from: 5, kept: true }), row({ ref: "BOS-44", checkId: "33333333-3333-4333-8333-333333333333", from: 6, folded: true })]);
    expect(note.startsWith(" Check ticket BOS-42")).toBe(true);
    expect(note).toContain(" BOS-43 (22222222-2222-4222-8222-222222222222) has no criterion left here");
    expect(note).toContain(" Criterion 6 is gone, so check ticket BOS-44");
    // Exactly the four sentence breaks: three joins, no doubles and no trailing space.
    expect(note.match(/\. /g)).toHaveLength(2);
    expect(note).not.toMatch(/ {2,}/);
    expect(note.endsWith(".")).toBe(true);
  });
});
