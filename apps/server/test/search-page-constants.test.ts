// BOS-3352 (row 164 of the untested-helpers list): direct tests for the search route's own constants in
// routes/search.ts. SEARCH_KINDS is the result kinds in the order the box and Search page show them, SEARCH_MIN
// the shortest query the box sends, and SEARCH_PAGE / SEARCH_PAGE_MAX the per-kind page size and its cap.
// Plain values only: importing the route pulls in the database, so only these four constants are imported.
import { describe, expect, it } from "vitest";
import { SEARCH_KINDS, SEARCH_MIN, SEARCH_PAGE, SEARCH_PAGE_MAX } from "../src/routes/search.js";

// Typed here so a removed kind fails typecheck and a typo fails at runtime.
type SearchKind = (typeof SEARCH_KINDS)[number];
const EXPECTED_SEARCH_KINDS: SearchKind[] = [
  "tickets",
  "wiki",
  "chats",
  "features",
  "decisions",
  "runs",
  "agents",
  "skills",
  "feedback",
];

describe("SEARCH_KINDS (row 164)", () => {
  it("keeps every result kind in the order the box shows them", () => {
    expect(EXPECTED_SEARCH_KINDS).toHaveLength(9);
    expect(SEARCH_KINDS).toEqual(EXPECTED_SEARCH_KINDS);
  });

  it("lists each kind exactly once", () => {
    expect(new Set(SEARCH_KINDS).size).toBe(SEARCH_KINDS.length);
  });

  it("puts the three main groups first, then the extra kinds", () => {
    expect(SEARCH_KINDS.slice(0, 3)).toEqual(["tickets", "wiki", "chats"]);
    expect(SEARCH_KINDS).toContain("feedback");
  });
});

describe("SEARCH_MIN (row 164)", () => {
  it("asks from two characters on", () => {
    expect(SEARCH_MIN).toBe(2);
  });

  it("is positive, so an empty or single-character query never searches", () => {
    expect(SEARCH_MIN).toBeGreaterThan(0);
    expect(SEARCH_MIN).toBeGreaterThanOrEqual(2);
  });
});

describe("SEARCH_PAGE (row 164)", () => {
  it("returns 25 results per kind by default", () => {
    expect(SEARCH_PAGE).toBe(25);
  });

  it("asks for at least one result", () => {
    expect(SEARCH_PAGE).toBeGreaterThan(0);
  });
});

describe("SEARCH_PAGE_MAX (row 164)", () => {
  it("never lets a page ask for more than 100", () => {
    expect(SEARCH_PAGE_MAX).toBe(100);
  });

  it("is at least the default page size", () => {
    expect(SEARCH_PAGE).toBeLessThanOrEqual(SEARCH_PAGE_MAX);
  });
});
