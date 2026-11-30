import { describe, expect, it } from "vitest";
import { names, type TicketReview } from "../src/components/TicketReviews";

const review = (reviewer: string | null, seq = 0): TicketReview => ({
  id: `r${seq}`,
  kind: "code",
  round: 1,
  seq,
  status: "approved",
  reviewer,
  notes: null,
  overruleReason: null,
});

describe("reviewer names for a sentence (BOS-3092)", () => {
  it("names a single reviewer on their own", () => {
    expect(names([review("Ada")])).toBe("Ada");
  });

  it("joins two different reviewers with 'and'", () => {
    expect(names([review("Ada"), review("Sam", 1)])).toBe("Ada and Sam");
  });

  it("names a reviewer once when they reviewed more than one thing", () => {
    expect(names([review("Ada"), review("Ada", 1), review("Sam", 2)])).toBe("Ada and Sam");
  });

  it("falls back to 'a reviewer' when the reviewer is unknown", () => {
    expect(names([review(null)])).toBe("a reviewer");
  });

  it("does not repeat the fallback for several unknown reviewers", () => {
    expect(names([review(null), review(null, 1)])).toBe("a reviewer");
  });

  it("returns an empty string when there are no reviews", () => {
    expect(names([])).toBe("");
  });
});
