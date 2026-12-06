// BOS-3562 row 214: the search palette's fixed group table and small limits.
import { describe, expect, it } from "vitest";
import { GROUPS, OPEN_SEARCH, RECENT_MAX, SEARCH_MIN, TIMED } from "../src/components/SearchPalette";

describe("GROUPS (row 214)", () => {
  it("lists the search groups in the order the palette shows them", () => {
    expect(GROUPS).toEqual([
      { key: "tickets", label: "Tickets" },
      { key: "wiki", label: "Wiki" },
      { key: "chats", label: "Chats" },
      { key: "features", label: "Features" },
      { key: "decisions", label: "Decisions" },
      { key: "runs", label: "Runs" },
      { key: "agents", label: "Agents" },
      { key: "skills", label: "Skills" },
      { key: "feedback", label: "Feedback" },
    ]);
  });

  it("has no repeated key or label, and no blank label", () => {
    expect(new Set(GROUPS.map((g) => g.key)).size).toBe(GROUPS.length);
    expect(new Set(GROUPS.map((g) => g.label)).size).toBe(GROUPS.length);
    for (const g of GROUPS) expect(g.label.trim()).not.toBe("");
  });
});

describe("palette constants (row 214)", () => {
  it("uses the sidebar's event name to open the box", () => {
    expect(OPEN_SEARCH).toBe("bm-open-search");
  });

  it("asks the server only once a search has two characters", () => {
    expect(SEARCH_MIN).toBe(2);
  });

  it("keeps the newest five recent searches", () => {
    expect(RECENT_MAX).toBe(5);
  });

  it("marks exactly the groups that show a time", () => {
    expect(TIMED).toEqual(new Set(["decisions", "runs", "feedback"]));
    expect(TIMED.size).toBe(3);
  });
});
