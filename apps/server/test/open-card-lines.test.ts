// BOS-3281 (background lane, row 139): the one-line-per-card text shown by withdraw_decision's list and by the
// second-card refusal. openCardLines is deterministic from the cards and the `at` it is given: no database, no clock.
// These pin the exact line text from hand-built cards, including the record line that is skipped, the 100-character
// cut, the CEO handover wording in UTC and the age buckets (with a floor for a card dated slightly ahead).
import { describe, expect, it } from "vitest";
import { openCardLines, type OpenCard } from "../src/services/second-open-card.js";

const AT = new Date("2026-12-01T09:00:00Z");

const card = (over: Partial<OpenCard> = {}): OpenCard => ({
  id: "card-1",
  question: "Publish the report?",
  tier: "owner",
  createdAt: new Date("2026-12-01T08:30:00Z"),
  context: {},
  ...over,
});

describe("openCardLines", () => {
  it("writes no lines for no cards", () => {
    expect(openCardLines([], AT)).toEqual([]);
  });

  it("writes one line per card, in the order given, with id, first line, age and place", () => {
    const lines = openCardLines(
      [
        card({ id: "a" }),
        card({ id: "b", question: "Which host should the report run on?", createdAt: new Date("2026-12-01T07:00:00Z") }),
      ],
      AT,
    );
    expect(lines).toEqual([
      '- a: "Publish the report?" (30 minutes old, on the owner\'s queue)',
      '- b: "Which host should the report run on?" (2 hours old, on the owner\'s queue)',
    ]);
  });

  it("shows where a CEO card sits until its ladder hands it on, in UTC HH:MM", () => {
    const [line] = openCardLines(
      [
        card({
          id: "c",
          tier: "ceo",
          createdAt: new Date("2026-12-01T07:00:00Z"),
          context: { ladder: { rung: "ceo", since: "2026-12-01T08:55:00Z", minutes: 30 } },
        }),
      ],
      AT,
    );
    expect(line).toBe('- c: "Publish the report?" (2 hours old, with the CEO until 09:25 UTC)');
  });

  it("says only where a CEO card sits when the ladder has no usable handover time", () => {
    const lines = openCardLines(
      [
        card({ id: "no-ladder", tier: "ceo" }),
        card({ id: "rung-only", tier: "ceo", context: { ladder: { rung: "ceo" } } }),
        card({ id: "bad-since", tier: "ceo", context: { ladder: { rung: "ceo", since: "not a date", minutes: 30 } } }),
        card({ id: "no-minutes", tier: "ceo", context: { ladder: { rung: "ceo", since: "2026-12-01T08:55:00Z" } } }),
      ],
      AT,
    );
    expect(lines).toEqual([
      '- no-ladder: "Publish the report?" (30 minutes old, on the owner\'s queue)',
      '- rung-only: "Publish the report?" (30 minutes old, with the CEO)',
      '- bad-since: "Publish the report?" (30 minutes old, with the CEO)',
      '- no-minutes: "Publish the report?" (30 minutes old, with the CEO)',
    ]);
  });

  it("uses the owner's queue unless a CEO card's ladder rung is the CEO", () => {
    const lines = openCardLines(
      [
        card({ id: "owner-with-ceo-ladder", tier: "owner", context: { ladder: { rung: "ceo", since: "2026-12-01T08:55:00Z", minutes: 30 } } }),
        card({ id: "ceo-other-rung", tier: "ceo", context: { ladder: { rung: "scrum_master" } } }),
      ],
      AT,
    );
    expect(lines).toEqual([
      '- owner-with-ceo-ladder: "Publish the report?" (30 minutes old, on the owner\'s queue)',
      '- ceo-other-rung: "Publish the report?" (30 minutes old, on the owner\'s queue)',
    ]);
  });

  // BOS-3447: the line reads actsNext. While the CEO's plan stands, the card sits with the CEO until the plan time; once that has
  // passed, or when the plan was made on another rung, it is the ladder's own time again.
  it("sits with the CEO until the plan time while the CEO's plan stands, and goes back to the ladder's time after", () => {
    const planned = card({ id: "p", tier: "ceo", context: { ladder: { rung: "ceo", since: "2026-12-01T08:55:00Z", minutes: 30, planBy: "2026-12-01T09:40:00Z", planRung: "ceo" } } });
    expect(openCardLines([planned], AT)[0]).toContain("with the CEO until 09:40 UTC");
    expect(openCardLines([planned], new Date("2026-12-01T09:50:00Z"))[0]).toContain("with the CEO until 09:25 UTC");
    const fixersPlan = card({ id: "q", tier: "ceo", context: { ladder: { rung: "ceo", since: "2026-12-01T08:55:00Z", minutes: 30, planBy: "2026-12-01T09:40:00Z", planRung: "fixer" } } });
    expect(openCardLines([fixersPlan], AT)[0]).toContain("with the CEO until 09:25 UTC");
  });

  it("uses the first non-empty line, skipping the record line, and trims it", () => {
    const [line] = openCardLines(
      [card({ question: "  Boss Man's record says this ticket is merged\n   Which host should the report run on?  \nMore detail." })],
      AT,
    );
    expect(line).toBe('- card-1: "Which host should the report run on?" (30 minutes old, on the owner\'s queue)');
  });

  it("leaves a first line of exactly 100 characters alone and cuts a longer one to 99 plus an ellipsis", () => {
    const exactly = "y".repeat(100);
    const long = "x".repeat(101);
    expect(openCardLines([card({ question: exactly })], AT)[0]).toBe(`- card-1: "${exactly}" (30 minutes old, on the owner's queue)`);
    expect(openCardLines([card({ question: long })], AT)[0]).toBe(`- card-1: "${"x".repeat(99)}…" (30 minutes old, on the owner's queue)`);
  });

  it("falls back to the trimmed question when there is no usable first line", () => {
    expect(openCardLines([card({ question: "" })], AT)[0]).toBe('- card-1: "" (30 minutes old, on the owner\'s queue)');
  });

  it("never shows a negative age: a card dated after now reads as a minute", () => {
    const [line] = openCardLines([card({ createdAt: new Date("2026-12-01T09:05:00Z") })], AT);
    expect(line).toBe('- card-1: "Publish the report?" (1 minute old, on the owner\'s queue)');
  });

  it("counts minutes below two hours and days from two days on", () => {
    expect(openCardLines([card({ createdAt: new Date("2026-12-01T08:59:00Z") })], AT)[0]).toContain("(1 minute old,");
    expect(openCardLines([card({ createdAt: new Date("2026-12-01T06:59:00Z") })], AT)[0]).toContain("(2 hours old,");
    expect(openCardLines([card({ createdAt: new Date("2026-11-29T08:59:00Z") })], AT)[0]).toContain("(2 days old,");
  });
});
