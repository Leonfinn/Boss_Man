// BOS-3562 row 216: the Timeline tab's milestone status words, tones, icons and colours.
import { describe, expect, it } from "vitest";
import { STATUS } from "../src/pages/RoadmapRows";

describe("STATUS (row 216)", () => {
  it("covers every milestone status in the shared order", () => {
    expect(Object.keys(STATUS)).toEqual([
      "done",
      "late",
      "at_risk",
      "on_track",
      "live_checked",
      "no_work",
      "no_date",
    ]);
  });

  it("gives each status its label, tone, icon and colour", () => {
    expect(STATUS).toEqual({
      done: { label: "Done", tone: "green", icon: "✓", colour: "var(--green-ink)" },
      late: { label: "Late", tone: "red", icon: "■", colour: "var(--red-ink)" },
      at_risk: { label: "At risk", tone: "amber", icon: "▲", colour: "var(--amber-ink)" },
      on_track: { label: "On track", tone: "blue", icon: "●", colour: "var(--link)" },
      live_checked: { label: "Live, being checked", tone: "green", icon: "✓", colour: "var(--green-ink)" },
      no_work: { label: "No tickets", tone: "grey", icon: "○", colour: "var(--muted)" },
      no_date: { label: "No date", tone: "grey", icon: "○", colour: "var(--muted)" },
    });
  });

  it("leaves no label, tone, icon or colour blank", () => {
    for (const [status, s] of Object.entries(STATUS)) {
      for (const field of ["label", "tone", "icon", "colour"] as const) {
        expect(s[field].trim(), `${status} ${field}`).not.toBe("");
      }
    }
  });

  it("uses one label word per status, apart from the two that share a grey look", () => {
    const labels = Object.values(STATUS).map((s) => s.label.toLowerCase());
    expect(new Set(labels).size).toBe(labels.length);
    expect(STATUS.no_work.tone).toBe(STATUS.no_date.tone);
    expect(STATUS.done.tone).toBe(STATUS.live_checked.tone);
  });
});
