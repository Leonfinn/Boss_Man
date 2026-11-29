// Row 85 of the untested-helpers list (BOS-3004): direct tests for `unknownWait` in maintenance.ts (BOS-1951).
// It reads the saved runner-update hold and says whether the swap is waiting on something Boss Man cannot name.
// Pure: it only reads its arguments (`at` and `reconnectMs` are parameters); no database, host, filesystem or clock.
import { describe, expect, it } from "vitest";
import { UNKNOWN_WAIT_MS, unknownWait, type Hold } from "../src/services/maintenance.js";

const AT = new Date("2026-11-29T12:00:00.000Z");
const ago = (ms: number) => new Date(AT.getTime() - ms).toISOString();
const hold = (extra: Partial<Hold> = {}): Hold => ({
  reason: "runner update",
  since: ago(30 * 60_000),
  deadline: ago(0),
  minutes: 30,
  ...extra,
});

describe("unknownWait: holds that are never an unknown wait", () => {
  it("a wrap-up hold is never an unknown wait, however old it is", () => {
    expect(unknownWait(hold({ kind: "wrapup" }), AT)).toBe(false);
  });

  it("a hold younger than UNKNOWN_WAIT_MS is not an unknown wait", () => {
    expect(unknownWait(hold({ since: ago(UNKNOWN_WAIT_MS - 1) }), AT)).toBe(false);
  });

  it("an older hold with a swap retry in tries is not an unknown wait", () => {
    expect(
      unknownWait(hold({ since: ago(UNKNOWN_WAIT_MS + 1), tries: { "app-co": { n: 1, next: ago(-60_000), last: "boom" } } }), AT),
    ).toBe(false);
  });
});

describe("unknownWait: a runner still dialling in", () => {
  it("an older hold with a runner swapped inside the reconnect window is not an unknown wait", () => {
    expect(unknownWait(hold({ since: ago(30 * 60_000), swapped: { "app-co": ago(60_000) } }), AT)).toBe(false);
  });

  it("the same runner swapped before the reconnect window is an unknown wait", () => {
    expect(unknownWait(hold({ since: ago(30 * 60_000), swapped: { "app-co": ago(6 * 60_000) } }), AT)).toBe(true);
  });

  it("reconnectMs pins the window: 2 minutes back is still dialling in at 90s, but not at the default 5 min", () => {
    const recent = hold({ since: ago(30 * 60_000), swapped: { "app-co": ago(2 * 60_000) } });
    expect(unknownWait(recent, AT, 90_000)).toBe(true);
    expect(unknownWait(recent, AT)).toBe(false);
  });
});
