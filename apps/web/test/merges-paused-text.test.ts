import { describe, expect, it } from "vitest";
import { pausedText, type PausedSummary } from "../src/components/MergesStuckBanner";

// Row 86 (BOS-3005): the web banner's own pausedText, which turns a deliberate pause
// (R44: a server update waiting for a quiet machine) into one plain sentence.
// It is not the server's pausedText in merge-line-health.ts, which is tested separately.

// The helper prints each time with the viewer's own locale and timezone, so ask the same
// runtime for the expected words instead of hard-coding a clock.
const clock = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

const paused = (over: Partial<PausedSummary> = {}): PausedSummary => ({
  reason: "a server update",
  since: "2026-11-17T08:52:00Z",
  until: "2026-11-17T11:52:00Z",
  inUse: 2,
  slots: 5,
  ...over,
});

describe("pausedText", () => {
  it("names the reason and both times in the one sentence", () => {
    const p = paused();
    expect(pausedText(p)).toBe(
      `Paused for a server update since ${clock(p.since)}; new checks start once it is done, by ${clock(p.until)} at the latest.`,
    );
  });

  it("keeps the reason as given, however it is worded", () => {
    const p = paused({ reason: "the nightly backup" });
    expect(pausedText(p)).toBe(
      `Paused for the nightly backup since ${clock(p.since)}; new checks start once it is done, by ${clock(p.until)} at the latest.`,
    );
  });

  it("uses the viewer's clock for since and for the latest end, not a fixed text", () => {
    const p = paused({ since: "2026-11-17T08:52:00Z", until: "2026-11-17T11:52:00Z" });
    const text = pausedText(p);
    expect(text).toContain(`since ${clock(p.since)};`);
    expect(text).toContain(`by ${clock(p.until)} at the latest.`);
    expect(text).toContain("Paused for a server update since ");
    expect(text).not.toContain(p.since);
    expect(text).not.toContain(p.until);
  });

  it("does not mention the slot counts, which are a separate line", () => {
    const p = paused({ inUse: 0, slots: 1 });
    expect(pausedText(p)).toBe(
      `Paused for a server update since ${clock(p.since)}; new checks start once it is done, by ${clock(p.until)} at the latest.`,
    );
    expect(pausedText(p)).not.toContain("slot");
  });

  // BOS-4330: on 16 Dec the owner saw "since 17:42 ... by 20:42" for an update they did not recognise; the banner now says who
  // started it, and for a wait that goes ahead at its end (the quiet wait), that it goes ahead then.
  it("names who started it and says the update goes ahead at the end it gives", () => {
    const p = paused({ startedBy: "the owner (alex), Deploy on the update card for 996d01a4", goesAhead: true });
    expect(pausedText(p)).toBe(
      `Paused for a server update since ${clock(p.since)}, started by the owner (alex), Deploy on the update card for 996d01a4; it goes ahead by ${clock(p.until)} at the latest, and new checks start once it is done.`,
    );
  });

  it("carries startedBy and goesAhead through from the server's verdict", async () => {
    const { pausedSummary } = await import("../src/components/MergesStuckBanner");
    const s = pausedSummary({ line: { state: "paused", reason: "a server update", since: "2026-12-16T17:42:18Z", until: "2026-12-16T18:42:18Z", startedBy: "the owner", goesAhead: true, inUse: 3, slots: 5 } });
    expect(s).toEqual({ reason: "a server update", since: "2026-12-16T17:42:18Z", until: "2026-12-16T18:42:18Z", startedBy: "the owner", goesAhead: true, inUse: 3, slots: 5 });
  });
});
