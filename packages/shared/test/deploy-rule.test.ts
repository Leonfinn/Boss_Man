import { describe, expect, it } from "vitest";
import { APPROVE_HAND_APPLY, APPROVE_HAND_APPLY_AND_RUNNERS, DEPLOY, DEPLOY_AND_RUNNERS, LEAVE_FOR_NOW, recommendDeploy, type DeployRuleFacts } from "../src/deploy-rule.js";

// BOS-3850: the deploy rule (BOS-3847 design page, section 3). Rows 1 to 8 first row that fits wins, the six worked
// examples expect the exact button and Why line, and changing one fact changes both. No number or ticket reference
// appears in a Why line unless it is in the saved facts.

const NOW = "2026-12-06T14:51:00Z";
const base = (over: Partial<DeployRuleFacts> = {}): DeployRuleFacts => ({
  now: NOW,
  changeCount: 1,
  oldestMergedAt: NOW,
  mergeLineCount: 2,
  runnerNeed: "not_needed",
  deployHoldMinutes: 29,
  ...over,
});

describe("rows 1 to 8 of the deploy rule, first row that fits wins", () => {
  const rows: Array<{ row: number; name: string; facts: DeployRuleFacts; button: string; why: string }> = [
    {
      row: 1,
      name: "last update failed and cause unknown",
      facts: base({ failedUpdate: { causeUnknown: true, failedAt: "2026-12-06T14:02:00Z" } }),
      button: LEAVE_FOR_NOW,
      why: "The last update failed at 14:02 and the cause isn't known yet.",
    },
    {
      row: 2,
      name: "a live-problem fix is in it",
      facts: base({ changeCount: 3, liveFixes: [{ ref: "BOS-100", symptom: "server freezes as memory climbs" }], mergeLineCount: 9 }),
      button: DEPLOY,
      why: "It holds the fix for 'server freezes as memory climbs' (BOS-100). 9 in the merge line wait about 30 minutes.",
    },
    {
      row: 3,
      name: "a high or critical security fix is in it",
      facts: base({ securityFix: { risk: "high", ref: "BOS-101" }, mergeLineCount: 9 }),
      button: DEPLOY,
      why: "It holds a security fix rated high (BOS-101). 9 in the merge line wait about 30 minutes.",
    },
    {
      row: 4,
      name: "a merge-check fix that needs deploying is in it",
      facts: base({ mergeCheckFix: { ref: "BOS-102", heldTickets: 3 } }),
      button: DEPLOY,
      why: "It holds a fix to the merge check (BOS-102); 3 tickets are held until it is live.",
    },
    {
      row: 5,
      name: "Priority 1 work is in it and its group has merged",
      facts: base({ priority1: [{ ref: "BOS-103" }] }),
      button: DEPLOY,
      why: "It holds BOS-103, which you marked Priority 1.",
    },
    {
      row: 6,
      name: "the ceiling: 15 changes waiting",
      facts: base({ changeCount: 15, oldestMergedAt: "2026-12-06T07:10:00Z", mergeLineCount: 6 }),
      button: DEPLOY,
      why: "15 changes have waited since 07:10 and the merge line has not been quiet. 6 in the line wait about 30 minutes.",
    },
    {
      row: 7,
      name: "nothing urgent, 3 or fewer in the merge line",
      facts: base({ changeCount: 6, mergeLineCount: 2 }),
      button: DEPLOY,
      why: "The merge line is quiet (2 in it), so this is the cheapest moment. 6 changes go live.",
    },
    {
      row: 8,
      name: "nothing urgent, busy merge line",
      facts: base({ changeCount: 1, smallChange: true, mergeLineCount: 9 }),
      button: LEAVE_FOR_NOW,
      why: "Nothing in it is urgent (1 small change) and 9 are in the merge line; deploying now holds them about 30 minutes.",
    },
  ];
  for (const r of rows) {
    it(`row ${r.row}: ${r.name}`, () => {
      const got = recommendDeploy(r.facts);
      expect(got.row).toBe(r.row);
      expect(got.button).toBe(r.button);
      expect(got.why).toBe(r.why);
      expect(got.why.length).toBeLessThanOrEqual(160);
    });
  }

  it("first row that fits wins: a failed update outranks a live fix, which outranks Priority 1", () => {
    const failed = recommendDeploy(base({ failedUpdate: { causeUnknown: true, failedAt: "2026-12-06T14:02:00Z" }, liveFixes: [{ ref: "BOS-100", symptom: "blank page" }] }));
    expect(failed.row).toBe(1);
    expect(failed.button).toBe(LEAVE_FOR_NOW);
    const live = recommendDeploy(base({ liveFixes: [{ ref: "BOS-100", symptom: "blank page" }], priority1: [{ ref: "BOS-103" }] }));
    expect(live.row).toBe(2);
    expect(live.button).toBe(DEPLOY);
  });

  it("a released hold whose cause is known does not trigger row 1", () => {
    const got = recommendDeploy(base({ failedUpdate: { causeUnknown: false, failedAt: "2026-12-06T14:02:00Z" }, changeCount: 6, mergeLineCount: 2 }));
    expect(got.row).toBe(7);
    expect(got.button).toBe(DEPLOY);
  });

  it("rows 2, 3, 4 and 5 raise the combined button when the runner rule says needed or can't tell", () => {
    for (const runnerNeed of ["needed", "unknown"] as const) {
      const got = recommendDeploy(base({ runnerNeed, runnerNeedRefs: ["BOS-104"], liveFixes: [{ ref: "BOS-100", symptom: "blank page" }], mergeLineCount: 9 }));
      expect(got.button).toBe(DEPLOY_AND_RUNNERS);
      expect(got.why).toMatch(runnerNeed === "needed" ? /runners update by themselves|Runner code changed/ : /can't tell whether the runners need updating/);
    }
  });
});

describe("the six worked examples expect the exact button and Why line", () => {
  it("one small ticket, long line", () => {
    const facts = base({ now: "2026-12-06T14:50:00Z", oldestMergedAt: "2026-12-06T14:50:00Z", changeCount: 1, smallChange: true, mergeLineCount: 9, runnerNeed: "not_needed" });
    const got = recommendDeploy(facts);
    expect(got.button).toBe(LEAVE_FOR_NOW);
    expect(got.why).toBe("Nothing in it is urgent (1 small change) and 9 are in the merge line; deploying now holds them about 30 minutes.");
    expect(got.asksAgain).toBe("Boss Man asks again when 3 or fewer are in the merge line, at once when an urgent fix merges, or by 22:50 at the latest.");
  });

  it("a live-problem fix", () => {
    const got = recommendDeploy(base({ changeCount: 3, liveFixes: [{ ref: "BOS-100", symptom: "board shows a blank page" }], mergeLineCount: 9, runnerNeed: "not_needed" }));
    expect(got.button).toBe(DEPLOY);
    expect(got.why).toBe("It holds the fix for 'board shows a blank page' (BOS-100). 9 in the merge line wait about 30 minutes.");
  });

  it("runner code changed", () => {
    const got = recommendDeploy(base({ changeCount: 6, runnerChanges: 1, mergeLineCount: 2, runnerNeed: "needed", runnerNeedRefs: ["BOS-104"] }));
    expect(got.button).toBe(DEPLOY_AND_RUNNERS);
    expect(got.why).toBe("The merge line is quiet (2 in it), so this is the cheapest moment. Runner code changed (BOS-104), so the runners update by themselves after the trial.");
  });

  it("runner code changed, busy line", () => {
    const got = recommendDeploy(base({ changeCount: 6, runnerChanges: 1, mergeLineCount: 9, runnerNeed: "needed", runnerNeedRefs: ["BOS-104"] }));
    expect(got.button).toBe(LEAVE_FOR_NOW);
    expect(got.why).toBe("Nothing in it is urgent (6 changes, one to the runners) and 9 are in the merge line; deploying now holds them about 30 minutes.");
  });

  it("the line never goes quiet", () => {
    const got = recommendDeploy(base({ now: "2026-12-06T15:10:00Z", changeCount: 15, oldestMergedAt: "2026-12-06T07:10:00Z", mergeLineCount: 6 }));
    expect(got.button).toBe(DEPLOY);
    expect(got.why).toBe("15 changes have waited since 07:10 and the merge line has not been quiet. 6 in the line wait about 30 minutes.");
  });

  it("6 Dec, 14:51", () => {
    const got = recommendDeploy(base({ changeCount: 8, securityFix: { risk: "high" }, runnerNeed: "needed", mergeLineCount: 9 }));
    expect(got.button).toBe(DEPLOY_AND_RUNNERS);
    expect(got.why).toBe("It holds a security fix rated high. 9 in the merge line wait about 30 minutes. Runner code changed, so the runners update by themselves after the trial.");
  });

  it("changing one fact (9 in the merge line to 2) changes both the button and the Why line", () => {
    const busy = recommendDeploy(base({ now: "2026-12-06T14:50:00Z", oldestMergedAt: "2026-12-06T14:50:00Z", changeCount: 1, smallChange: true, mergeLineCount: 9 }));
    const quiet = recommendDeploy(base({ now: "2026-12-06T14:50:00Z", oldestMergedAt: "2026-12-06T14:50:00Z", changeCount: 1, smallChange: true, mergeLineCount: 2 }));
    expect(busy.button).toBe(LEAVE_FOR_NOW);
    expect(quiet.button).toBe(DEPLOY);
    expect(busy.why).not.toBe(quiet.why);
    expect(quiet.why).toBe("The merge line is quiet (2 in it), so this is the cheapest moment. 1 change goes live.");
  });
});

describe("the by-hand card uses the same rule with its own buttons", () => {
  it("with runner code changed it recommends the combined answer", () => {
    const got = recommendDeploy(base({ variant: "by-hand", runnerNeed: "needed", runnerNeedRefs: ["BOS-104"], changeCount: 6, mergeLineCount: 2 }));
    expect(got.button).toBe(APPROVE_HAND_APPLY_AND_RUNNERS);
    expect(got.why).toContain("Runner code changed (BOS-104)");
  });
  it("without runner code changed it recommends plain Approve", () => {
    const got = recommendDeploy(base({ variant: "by-hand", runnerNeed: "not_needed", changeCount: 6, mergeLineCount: 2 }));
    expect(got.button).toBe(APPROVE_HAND_APPLY);
  });
  it("on a busy line it recommends Leave it for now", () => {
    const got = recommendDeploy(base({ variant: "by-hand", runnerNeed: "needed", changeCount: 6, mergeLineCount: 9 }));
    expect(got.button).toBe(LEAVE_FOR_NOW);
  });
});

describe("no flip-flopping: an open card that says deploy flips back only at 6 in the line", () => {
  for (const line of [4, 5]) {
    it(`${line} in the merge line stays deploy when the card already says deploy`, () => {
      const got = recommendDeploy(base({ wasDeploying: true, changeCount: 6, mergeLineCount: line }));
      expect(got.action).toBe("deploy");
      expect(got.button).toBe(DEPLOY);
    });
  }
  it("6 in the merge line flips back to Leave it for now", () => {
    const got = recommendDeploy(base({ wasDeploying: true, changeCount: 6, mergeLineCount: 6 }));
    expect(got.action).toBe("leave");
    expect(got.button).toBe(LEAVE_FOR_NOW);
    expect(got.why).toBe("Nothing in it is urgent (6 changes) and 6 are in the merge line; deploying now holds them about 30 minutes.");
  });
});
