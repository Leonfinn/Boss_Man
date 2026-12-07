// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { RecommendedSetup } from "@boss-man/shared";
import { RecommendedRows } from "../src/pages/settings/RecommendedSetup";

// Settings → Company → Recommended setup (BOS-3811): the four "Apply" buttons, the "Remove" and the "Undo" read the
// same to a screen reader unless the row title is in the name. The visible word stays first, so voice control
// ("click Apply") still finds the button, and the name tells the rows apart.

afterEach(cleanup);

const item = (over: Partial<RecommendedSetup["items"][number]> & { key: string; kind: RecommendedSetup["items"][number]["kind"]; title: string }): RecommendedSetup["items"][number] => ({ what: "", lines: [], status: "todo", canApply: true, ...over });

const setup: RecommendedSetup = {
  purpose: "code",
  items: [
    item({ key: "toggle:a", kind: "toggle", title: "Starter rules: the code rules: recommended On" }),
    item({ key: "toggle:b", kind: "toggle", title: "Merge approved work in order: recommended Off" }),
    item({ key: "rule:abc", kind: "rule", title: "Remove a company rule that built-in guidance now repeats" }),
    item({ key: "toggle:c", kind: "toggle", title: "Daily summary: recommended On", status: "applied" }),
    item({ key: "rule:def", kind: "rule", title: "Remove a second repeated rule", status: "applied" }),
  ],
};

describe("recommended setup button names (BOS-3811)", () => {
  it("puts the visible word first and the row title after it, so no two buttons share a name", () => {
    render(<RecommendedRows setup={setup} busy={false} working={null} onPress={() => {}} />);
    const buttons = screen.getAllByRole("button");
    const names = buttons.map((b) => b.getAttribute("aria-label"));
    expect(names).toEqual([
      "Apply: Starter rules: the code rules: recommended On",
      "Apply: Merge approved work in order: recommended Off",
      "Remove: Remove a company rule that built-in guidance now repeats",
      "Undo: Daily summary: recommended On",
      "Put back: Remove a second repeated rule",
    ]);
    expect(new Set(names).size).toBe(names.length);
    // The visible text is untouched and is the start of the name.
    for (const b of buttons) expect(b.getAttribute("aria-label")!.startsWith(b.textContent!)).toBe(true);
    expect(screen.getByRole("button", { name: "Apply: Merge approved work in order: recommended Off" })).toBeTruthy();
  });

  it("keeps the name in step with the visible word while the row is working", () => {
    render(<RecommendedRows setup={setup} busy={true} working="toggle:a" onPress={() => {}} />);
    const working = screen.getByRole("button", { name: "Working: Starter rules: the code rules: recommended On" });
    expect(working.textContent).toBe("Working");
  });
});
