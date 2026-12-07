// BOS-3649: the Runs page says a held run's reason in plain words. The words it knows are a list in
// packages/shared/src/runs.ts, but the reasons themselves are written by this server (fair-share.ts), and the
// server matches on the stored text. This test walks every reason fair-share.ts exports against that list, so a
// seventh reason added to the server fails here instead of quietly showing the raw "concurrency" words to the owner.
import { describe, expect, it } from "vitest";
import { RUN_HELD_REASONS, runHeldWords } from "@boss-man/shared";
import { HELD_AGENT, HELD_ALL_COMPANIES, HELD_BACKGROUND, HELD_CHAT, HELD_COMPANY, HELD_REPLY } from "../src/services/fair-share.js";

// Every reason fair-share.ts exports for a held run. A new one is added here by hand beside its constant, and the
// test below fails until the Runs page's words know it too.
const FAIR_SHARE_REASONS = [HELD_AGENT, HELD_COMPANY, HELD_ALL_COMPANIES, HELD_CHAT, HELD_REPLY, HELD_BACKGROUND];

describe("the Runs page's words cover every hold reason the server writes (BOS-3649)", () => {
  it("knows every reason fair-share.ts exports, and none prints 'concurrency'", () => {
    for (const reason of FAIR_SHARE_REASONS) {
      expect(RUN_HELD_REASONS, `fair-share reason "${reason}" is missing from the Runs page's words`).toContain(reason);
    }
    // And the page's list has no reason the server no longer writes.
    for (const reason of RUN_HELD_REASONS) expect(FAIR_SHARE_REASONS).toContain(reason);
    for (const reason of FAIR_SHARE_REASONS) {
      const shown = runHeldWords(reason);
      expect(shown).not.toBe(reason);
      expect(shown.toLowerCase()).not.toContain("concurrency");
    }
  });
});
