import { describe, expect, it } from "vitest";
import { when } from "../src/pages/Runs";
import { holdWaits, holdWordsLocal, type SelfDeployView } from "../src/pages/settings/updates";

// Row 100 of the untested-helpers list (BOS-3099): the Updates panel's two failure-hold helpers, tested directly.
// holdWaits (BOS-3079) decides whether a hold tells the owner to wait; holdWordsLocal (BOS-3090) moves the failure
// time from the server's token into the browser's own clock with the shared formatter.

const FAILED_AT = "2026-11-30T09:24:00.000Z";

type Hold = NonNullable<SelfDeployView["failureHolds"]>[number];
const hold = (over: Partial<Hold> = {}): Hold => ({
  subject: "server_deploy",
  commit: "aaaaaaa1",
  since: FAILED_AT,
  failedAt: FAILED_AT,
  releaseBy: "2026-11-30T11:00:00.000Z",
  outcome: null,
  words: "Held: the last server update failed at {{at}}.",
  ...over,
});

describe("holdWaits", () => {
  it("waits when the server says notNow is true", () => {
    expect(holdWaits(hold({ notNow: true }))).toBe(true);
  });

  it("waits when an older server sends no notNow at all", () => {
    // `hold()` omits notNow, as an older server does; the page then follows the older server's rule and holds.
    expect(holdWaits(hold())).toBe(true);
  });

  it("does not wait only when the server explicitly says notNow is false", () => {
    expect(holdWaits(hold({ notNow: false }))).toBe(false);
  });
});

describe("holdWordsLocal", () => {
  it("puts the failure time in the browser's own clock where the token is", () => {
    const words = "Held: the last server update failed at {{at}}.";
    expect(holdWordsLocal({ words, failedAt: FAILED_AT })).toBe(`Held: the last server update failed at ${when(FAILED_AT)}.`);
  });

  it("leaves an older server's words alone when it sends no failedAt", () => {
    // An older server has no failedAt and no token: the time already in its words is kept as it is.
    const words = "Held: the last server update failed at 30 Nov, 09:24.";
    expect(holdWordsLocal({ words })).toBe(words);
    expect(holdWordsLocal({ words, failedAt: null })).toBe(words);
  });

  it("leaves words with no token alone even when failedAt is given", () => {
    const words = "Held: the last server update failed at 30 Nov, 09:24.";
    expect(holdWordsLocal({ words, failedAt: FAILED_AT })).toBe(words);
  });
});
