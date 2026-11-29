// BOS-2948 (Background lane, row 61): direct tests for two small pure helpers that only ever ran through a screen.
// waitedFor says how long a held merge has waited; pinnableFor tells a page's "Add to shortcuts" chip which of the
// 26 pinnable pages it is (or that the page isn't one, so the chip draws nothing).
import { describe, expect, it } from "vitest";
import { PINNABLE_PAGES } from "@boss-man/shared";
import { waitedFor } from "../src/hold-words";
import { pinnableFor } from "../src/pinned-pages";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe("waitedFor", () => {
  it("says minutes under an hour, rounded down", () => {
    expect(waitedFor(12 * MIN)).toBe("12 min");
    expect(waitedFor(12 * MIN + 59_999)).toBe("12 min");
    expect(waitedFor(59 * MIN + 59_999)).toBe("59 min");
  });

  it("never says 0 min: under a minute (or a time in the future) is still 1 min", () => {
    expect(waitedFor(0)).toBe("1 min");
    expect(waitedFor(30_000)).toBe("1 min");
    expect(waitedFor(-5 * MIN)).toBe("1 min");
  });

  it("says hours under a day", () => {
    expect(waitedFor(HOUR)).toBe("1 h");
    expect(waitedFor(3 * HOUR + 59 * MIN)).toBe("3 h");
    expect(waitedFor(23 * HOUR + 59 * MIN)).toBe("23 h");
  });

  it("says whole days with no hours left over", () => {
    expect(waitedFor(DAY)).toBe("1 d");
    expect(waitedFor(2 * DAY)).toBe("2 d");
    expect(waitedFor(10 * DAY)).toBe("10 d");
  });

  it("says days and hours when there are hours left over", () => {
    expect(waitedFor(DAY + HOUR)).toBe("1 d 1 h");
    expect(waitedFor(DAY + 4 * HOUR)).toBe("1 d 4 h");
    expect(waitedFor(3 * DAY + 23 * HOUR)).toBe("3 d 23 h");
  });
});

describe("pinnableFor", () => {
  it("finds a top-level page by its route id", () => {
    expect(pinnableFor({ page: "roadmap" })?.id).toBe("roadmap");
    expect(pinnableFor({ page: "agents" })?.id).toBe("agents");
    expect(pinnableFor({ page: "workflow" })?.id).toBe("workflow");
  });

  it("finds a Settings page by its Settings id", () => {
    expect(pinnableFor({ settingsPage: "updates" })?.id).toBe("updates");
    expect(pinnableFor({ settingsPage: "transfer" })?.id).toBe("transfer");
  });

  it("returns undefined for a page that isn't pinnable", () => {
    expect(pinnableFor({ page: "dashboard" })).toBeUndefined();
    expect(pinnableFor({ page: "made-up" })).toBeUndefined();
    expect(pinnableFor({ settingsPage: "made-up" })).toBeUndefined();
  });

  it("does not confuse a top-level page with a Settings page of the same name", () => {
    // "notifications" is the top-level menu row, "notification settings" is the Settings page under it.
    expect(pinnableFor({ page: "notifications" })).toBeUndefined();
    expect(pinnableFor({ settingsPage: "notifications" })?.id).toBe("notification-settings");
    // The Settings container itself is a route, but no pinnable page is the bare "settings" page.
    expect(pinnableFor({ page: "settings" })).toBeUndefined();
    // A Settings page id is not also a top-level route id.
    expect(pinnableFor({ page: "updates" })).toBeUndefined();
  });

  it("matches every page in the shared list by the kind of address it has", () => {
    for (const page of PINNABLE_PAGES) {
      const where = page.settingsPage ? { settingsPage: page.settingsPage } : { page: page.page };
      expect(pinnableFor(where)?.id, `${page.id} (${JSON.stringify(where)})`).toBe(page.id);
    }
  });
});
