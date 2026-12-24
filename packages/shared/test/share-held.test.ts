// DR-099 (BOS-4676): the words of a hold by a company's share, as the owner approved them.
import { describe, expect, it } from "vitest";
import { isShareHeldReason, readShareHold, shareHeldReason, shareHoldBanner, shareHoldLine, type ShareHold } from "../src/index.js";

const hold = (h: Partial<ShareHold> = {}): ShareHold => ({ company: "Acme", plan: "Claude Max", why: "over_share", lending: false, ...h });
const UNTIL = "Sat 26 Dec at 22:00 UTC";
const banner = (h: ShareHold) => Object.values(shareHoldBanner(readShareHold(shareHeldReason(h))!, "Robin", UNTIL)).join(" ");

describe("a hold by a company's share, in words", () => {
  it("with lending off, says the reset ends it", () => {
    expect(banner(hold())).toBe(
      "Robin is paused until Sat 26 Dec at 22:00 UTC. Acme has used its share of Claude Max for this week, so its routine work waits for the reset. Run this one now, mark it urgent, or give Acme a bigger share in Settings.",
    );
  });

  it("with lending on, says spare allowance or the reset ends it", () => {
    expect(banner(hold({ lending: true }))).toBe(
      "Robin is waiting for spare allowance. Acme has used its share of Claude Max for this week, and there is nothing to borrow right now. This starts by itself when there is, or at the reset on Sat 26 Dec at 22:00 UTC. Run this one now, mark it urgent, or give Acme a bigger share in Settings.",
    );
  });

  it("says when part of the share was lent out, and when the company has no share", () => {
    expect(banner(hold({ why: "share_lent", lending: true }))).toContain("Part of Acme's share of Claude Max was lent out earlier this week, and there is nothing spare right now. This starts by itself when there is,");
    expect(banner(hold({ why: "no_share", lending: true }))).toMatch(/Acme has no share of Claude Max\. The companies with no share have used what was left for this week, and there is nothing to borrow right now\. .* or give Acme a share in Settings\.$/);
  });

  it("gives the Board a short line for each", () => {
    expect(shareHoldLine(hold())).toBe("Held: Acme has used its share of Claude Max.");
    expect(shareHoldLine(hold({ why: "share_lent" }))).toBe("Held: part of Acme's share of Claude Max was lent out.");
    expect(shareHoldLine(hold({ why: "no_share" }))).toBe("Held: Acme has no share of Claude Max, and what was left is used.");
  });

  it("reads back every stored reason, whatever the names, and nothing else", () => {
    for (const why of ["over_share", "share_lent", "no_share"] as const)
      for (const lending of [true, false])
        for (const [company, plan] of [["Acme", "Claude Max and Claude Max 2"], ["Mr. O'Neil's Shop. Ltd", "Plan (£90, for work)"]] as const) {
          const h = { company, plan, why, lending };
          expect(readShareHold(shareHeldReason(h))).toEqual(h);
        }
    for (const other of [null, "", "agent busy", "subscription used up: waiting for Claude Max", "subscription seven_day window nearly used up"]) {
      expect(isShareHeldReason(other)).toBe(false);
      expect(readShareHold(other)).toBeNull();
    }
  });
});
