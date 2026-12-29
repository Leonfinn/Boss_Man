import { describe, expect, it } from "vitest";
import { APPROVE_HAND_APPLY, APPROVE_HAND_APPLY_AND_RUNNERS, DEPLOY, DEPLOY_AND_RUNNERS, LEAVE_FOR_NOW, recommendDeploy, type DeployRuleFacts } from "../src/deploy-rule.js";

// BOS-3850: the deploy rule (BOS-3847 design page, section 3), with Soo's words for the update cards
// (engineering/copy/bos-3850-words-for-the-update-cards). Rows 1 to 8 first row that fits wins, the six worked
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
  const rows: Array<{ row: number; name: string; facts: DeployRuleFacts; button: string; why: string; asksAgain?: string }> = [
    {
      row: 1,
      name: "last update failed and cause unknown",
      facts: base({ failedUpdate: { causeUnknown: true, failedAt: "2026-12-06T14:02:00Z" } }),
      button: LEAVE_FOR_NOW,
      why: "The last update failed and nobody has confirmed the cause yet.",
      asksAgain: "Boss Man won't ask again until the cause is known.",
    },
    {
      row: 1,
      name: "this version must not be retried",
      facts: base({ failedUpdate: { causeUnknown: false, doNotRetry: true, failedAt: "2026-12-06T14:02:00Z" } }),
      button: LEAVE_FOR_NOW,
      why: "This version failed and should not be tried again.",
      asksAgain: "Boss Man won't offer this version again by itself.",
    },
    {
      row: 2,
      name: "a live-problem fix is in it",
      facts: base({ changeCount: 3, liveFixes: [{ ref: "BOS-100", symptom: "server freezes as memory climbs" }], mergeLineCount: 9 }),
      button: DEPLOY,
      why: 'It fixes a live problem: "server freezes as memory climbs" (BOS-100). 9 tickets in the merge queue would wait about 30 minutes.',
    },
    {
      row: 3,
      name: "a high or critical security fix is in it",
      facts: base({ securityFix: { risk: "high", ref: "BOS-101" }, mergeLineCount: 9 }),
      button: DEPLOY,
      why: "It has a security fix rated high (BOS-101). 9 tickets in the merge queue would wait about 30 minutes.",
    },
    {
      row: 4,
      name: "a merge-check fix that needs deploying is in it",
      facts: base({ mergeCheckFix: { ref: "BOS-102", heldTickets: 3 } }),
      button: DEPLOY,
      why: "It fixes the check that runs before work is merged (BOS-102). 3 tickets are held until it is live.",
    },
    {
      row: 5,
      name: "Priority 1 work is in it and its group has merged",
      facts: base({ priority1: [{ ref: "BOS-103" }] }),
      button: DEPLOY,
      why: "It has BOS-103, which you marked Priority 1.",
    },
    {
      row: 6,
      name: "the ceiling: 15 changes waiting",
      facts: base({ changeCount: 15, oldestMergedAt: "2026-12-06T07:10:00Z", mergeLineCount: 6 }),
      button: DEPLOY,
      why: "15 changes are waiting, the oldest since 6 Dec, 07:10 UTC, so it's time to update. 6 tickets in the merge queue would wait about 30 minutes.",
    },
    {
      row: 7,
      name: "nothing urgent, 3 or fewer in the merge queue",
      facts: base({ changeCount: 6, mergeLineCount: 2 }),
      button: DEPLOY,
      why: "Only 2 tickets are in the merge queue, so this is a good time to update.",
    },
    {
      row: 8,
      name: "nothing urgent, busy merge queue",
      facts: base({ changeCount: 1, smallChange: true, mergeLineCount: 9 }),
      button: LEAVE_FOR_NOW,
      why: "Nothing in it is urgent (1 small change) and 9 tickets are in the merge queue. Updating now would hold them up for about 30 minutes.",
      asksAgain: "Boss Man will ask you when 3 or fewer tickets are in the merge queue, as soon as an urgent fix is merged, or by 6 Dec, 22:51 UTC at the latest.",
    },
  ];
  for (const r of rows) {
    it(`row ${r.row}: ${r.name}`, () => {
      const got = recommendDeploy(r.facts);
      expect(got.row).toBe(r.row);
      expect(got.button).toBe(r.button);
      expect(got.why).toBe(r.why);
      if (r.asksAgain) expect(got.asksAgain).toBe(r.asksAgain);
      expect(got.why.length).toBeLessThanOrEqual(160);
    });
  }

  it("first row that fits wins: a failed update outranks a live fix, which outranks Priority 1", () => {
    const failed = recommendDeploy(base({ failedUpdate: { causeUnknown: true }, liveFixes: [{ ref: "BOS-100", symptom: "blank page" }] }));
    expect(failed.row).toBe(1);
    expect(failed.button).toBe(LEAVE_FOR_NOW);
    const live = recommendDeploy(base({ liveFixes: [{ ref: "BOS-100", symptom: "blank page" }], priority1: [{ ref: "BOS-103" }] }));
    expect(live.row).toBe(2);
    expect(live.button).toBe(DEPLOY);
  });

  it("a released hold whose cause is known does not trigger row 1", () => {
    const got = recommendDeploy(base({ failedUpdate: { causeUnknown: false, doNotRetry: false }, changeCount: 6, mergeLineCount: 2 }));
    expect(got.row).toBe(7);
    expect(got.button).toBe(DEPLOY);
  });

  it("rows 3 to 7 raise the combined button when the runner rule says needed or can't tell, and the runner sentence fits", () => {
    for (const runnerNeed of ["needed", "unknown"] as const) {
      const col = recommendDeploy(base({ runnerNeed, runnerNeedRefs: ["BOS-104"], securityFix: { risk: "high", ref: "BOS-101" }, mergeLineCount: 9 }));
      expect(col.button).toBe(DEPLOY_AND_RUNNERS);
      expect(col.why).toMatch(runnerNeed === "needed" ? /The runners need updating too \(BOS-104\)\.$/ : /Boss Man can't tell whether the runners need updating\.$/);
      const quiet = recommendDeploy(base({ runnerNeed, runnerNeedRefs: ["BOS-104"], mergeLineCount: 2 }));
      expect(quiet.button).toBe(DEPLOY_AND_RUNNERS);
      expect(quiet.why).toMatch(runnerNeed === "needed" ? /The runners need updating too \(BOS-104\)\.$/ : /Boss Man can't tell whether the runners need updating\.$/);
    }
  });

  it("rows 4 and 5 have their one, none and many forms", () => {
    expect(recommendDeploy(base({ mergeCheckFix: { ref: "BOS-102", heldTickets: 1 } })).why).toBe("It fixes the check that runs before work is merged (BOS-102). 1 ticket is held until it is live.");
    expect(recommendDeploy(base({ mergeCheckFix: { ref: "BOS-102", heldTickets: 0 } })).why).toBe("It fixes the check that runs before work is merged (BOS-102).");
    expect(recommendDeploy(base({ priority1: [{ ref: "BOS-103" }, { ref: "BOS-104" }] })).why).toBe("It has BOS-103 and BOS-104, which you marked Priority 1.");
    expect(recommendDeploy(base({ priority1: [{ ref: "BOS-103" }, { ref: "BOS-104" }, { ref: "BOS-105" }, { ref: "BOS-106" }, { ref: "BOS-107" }] })).why).toBe(
      "It has BOS-103, BOS-104 and 3 more, which you marked Priority 1.",
    );
  });

  it("row 6 has one-change and unknown-time forms, and row 7 has empty, one and few-enough forms", () => {
    expect(recommendDeploy(base({ changeCount: 1, oldestMergedAt: "2026-12-06T06:00:00Z", mergeLineCount: 0 })).why).toBe("1 change has waited since 6 Dec, 06:00 UTC, so it's time to update.");
    expect(recommendDeploy(base({ changeCount: 15, oldestMergedAt: null, mergeLineCount: 0 })).why).toBe("15 changes are waiting, so it's time to update.");
    expect(recommendDeploy(base({ mergeLineCount: 0 })).why).toBe("The merge queue is empty, so this is a good time to update.");
    expect(recommendDeploy(base({ mergeLineCount: 1 })).why).toBe("Only 1 ticket is in the merge queue, so this is a good time to update.");
    expect(recommendDeploy(base({ wasDeploying: true, changeCount: 6, mergeLineCount: 4 })).why).toBe("4 tickets are in the merge queue, few enough to update now.");
    expect(recommendDeploy(base({ wasDeploying: true, changeCount: 6, mergeLineCount: 5 })).why).toBe("5 tickets are in the merge queue, few enough to update now.");
  });

  it("row 8 has several small, one small, no-change, at-least and by-hand forms", () => {
    expect(recommendDeploy(base({ changeCount: 3, smallChange: true, mergeLineCount: 9 })).why).toBe(
      "Nothing in it is urgent (3 small changes) and 9 tickets are in the merge queue. Updating now would hold them up for about 30 minutes.",
    );
    expect(recommendDeploy(base({ changeCount: 0, mergeLineCount: 9, deployHoldMinutes: null })).why).toBe(
      "Nothing in it is urgent and 9 tickets are in the merge queue. Updating now would hold them up for at least 15 minutes.",
    );
    const hand = recommendDeploy(base({ variant: "by-hand", changeCount: 3, smallChange: true, mergeLineCount: 9 }));
    expect(hand.button).toBe(LEAVE_FOR_NOW);
    expect(hand.why).toBe("Nothing in it is urgent (3 small changes) and 9 tickets are in the merge queue. The update restarts Boss Man, which can set them back.");
    expect(recommendDeploy(base({ mergeLineCount: 9, oldestMergedAt: null })).asksAgain).toBe("Boss Man will ask you when 3 or fewer tickets are in the merge queue, as soon as an urgent fix is merged.");
  });

  it("a [QUEUE] sentence is left out when none are in the queue, on a by-hand card, or when the queue can't be read", () => {
    expect(recommendDeploy(base({ securityFix: { risk: "high", ref: "BOS-101" }, mergeLineCount: 0 })).why).toBe("It has a security fix rated high (BOS-101).");
    expect(recommendDeploy(base({ variant: "by-hand", liveFixes: [{ ref: "BOS-100", symptom: "blank page" }], mergeLineCount: 9 })).why).toBe('It fixes a live problem: "blank page" (BOS-100).');
    const unread = recommendDeploy(base({ liveFixes: [{ ref: "BOS-100", symptom: "blank page" }], mergeLineCount: null }));
    expect(unread.button).toBe(DEPLOY);
    expect(unread.why).toBe('It fixes a live problem: "blank page" (BOS-100).');
  });

  it("a new card with nothing urgent and an unreadable queue says so and recommends Leave it for now", () => {
    const got = recommendDeploy(base({ changeCount: 3, mergeLineCount: null }));
    expect(got.action).toBe("leave");
    expect(got.button).toBe(LEAVE_FOR_NOW);
    expect(got.why).toBe("Nothing in it is urgent, and Boss Man can't read the merge queue just now.");
  });

  it("row 2 shortens the quoted problem at a whole word instead of cutting a later sentence, and drops the runner sentence first", () => {
    const symptom = "the board shows a completely blank page after the server restarts at night";
    const got = recommendDeploy(
      base({ changeCount: 3, liveFixes: [{ ref: "BOS-100", symptom }], mergeLineCount: 9, runnerNeed: "needed", runnerNeedRefs: ["BOS-104"] }),
    );
    expect(got.button).toBe(DEPLOY_AND_RUNNERS);
    expect(got.why.length).toBeLessThanOrEqual(160);
    expect(got.why).not.toContain("The runners need updating too");
    expect(got.why).toBe('It fixes a live problem: "the board shows a completely blank page after the server…" (BOS-100). 9 tickets in the merge queue would wait about 30 minutes.');
    expect(got.why).not.toContain("after the server restarts");
  });
});

describe("the six worked examples expect the exact button and Why line", () => {
  it("one small ticket, long line", () => {
    const facts = base({ now: "2026-12-06T14:50:00Z", oldestMergedAt: "2026-12-06T14:50:00Z", changeCount: 1, smallChange: true, mergeLineCount: 9, runnerNeed: "not_needed" });
    const got = recommendDeploy(facts);
    expect(got.button).toBe(LEAVE_FOR_NOW);
    expect(got.why).toBe("Nothing in it is urgent (1 small change) and 9 tickets are in the merge queue. Updating now would hold them up for about 30 minutes.");
    expect(got.asksAgain).toBe("Boss Man will ask you when 3 or fewer tickets are in the merge queue, as soon as an urgent fix is merged, or by 6 Dec, 22:50 UTC at the latest.");
  });

  it("a live-problem fix", () => {
    const got = recommendDeploy(base({ changeCount: 3, liveFixes: [{ ref: "BOS-100", symptom: "board shows a blank page" }], mergeLineCount: 9, runnerNeed: "not_needed" }));
    expect(got.button).toBe(DEPLOY);
    expect(got.why).toBe('It fixes a live problem: "board shows a blank page" (BOS-100). 9 tickets in the merge queue would wait about 30 minutes.');
  });

  it("runner code changed", () => {
    const got = recommendDeploy(base({ changeCount: 6, runnerChanges: 1, mergeLineCount: 2, runnerNeed: "needed", runnerNeedRefs: ["BOS-104"] }));
    expect(got.button).toBe(DEPLOY_AND_RUNNERS);
    expect(got.why).toBe("Only 2 tickets are in the merge queue, so this is a good time to update. The runners need updating too (BOS-104).");
  });

  it("runner code changed, busy line", () => {
    const got = recommendDeploy(base({ changeCount: 6, runnerChanges: 1, mergeLineCount: 9, runnerNeed: "needed", runnerNeedRefs: ["BOS-104"] }));
    expect(got.button).toBe(LEAVE_FOR_NOW);
    expect(got.why).toBe("Nothing in it is urgent (6 changes) and 9 tickets are in the merge queue. Updating now would hold them up for about 30 minutes.");
  });

  it("the line never goes quiet", () => {
    const got = recommendDeploy(base({ now: "2026-12-06T15:10:00Z", changeCount: 15, oldestMergedAt: "2026-12-06T07:10:00Z", mergeLineCount: 6 }));
    expect(got.button).toBe(DEPLOY);
    expect(got.why).toBe("15 changes are waiting, the oldest since 6 Dec, 07:10 UTC, so it's time to update. 6 tickets in the merge queue would wait about 30 minutes.");
  });

  it("6 Dec, 14:51", () => {
    const got = recommendDeploy(base({ changeCount: 8, securityFix: { risk: "high" }, runnerNeed: "needed", mergeLineCount: 9 }));
    expect(got.button).toBe(DEPLOY_AND_RUNNERS);
    expect(got.why).toBe("It has a security fix rated high. 9 tickets in the merge queue would wait about 30 minutes. The runners need updating too.");
  });

  it("changing one fact (9 in the merge queue to 2) changes both the button and the Why line", () => {
    const busy = recommendDeploy(base({ now: "2026-12-06T14:50:00Z", oldestMergedAt: "2026-12-06T14:50:00Z", changeCount: 1, smallChange: true, mergeLineCount: 9 }));
    const quiet = recommendDeploy(base({ now: "2026-12-06T14:50:00Z", oldestMergedAt: "2026-12-06T14:50:00Z", changeCount: 1, smallChange: true, mergeLineCount: 2 }));
    expect(busy.button).toBe(LEAVE_FOR_NOW);
    expect(quiet.button).toBe(DEPLOY);
    expect(busy.why).not.toBe(quiet.why);
    expect(quiet.why).toBe("Only 2 tickets are in the merge queue, so this is a good time to update.");
  });
});

describe("the by-hand card uses the same rule with its own buttons", () => {
  it("with runner code changed it recommends the combined answer and names the runners", () => {
    const got = recommendDeploy(base({ variant: "by-hand", runnerNeed: "needed", runnerNeedRefs: ["BOS-104"], changeCount: 6, mergeLineCount: 2 }));
    expect(got.button).toBe(APPROVE_HAND_APPLY_AND_RUNNERS);
    expect(got.why).toBe("Only 2 tickets are in the merge queue, so this is a good time to update. The runners need updating too (BOS-104).");
  });
  it("without runner code changed it recommends plain Approve", () => {
    const got = recommendDeploy(base({ variant: "by-hand", runnerNeed: "not_needed", changeCount: 6, mergeLineCount: 2 }));
    expect(got.button).toBe(APPROVE_HAND_APPLY);
  });
  it("on a busy queue it recommends Leave it for now, with the by-hand second sentence", () => {
    const got = recommendDeploy(base({ variant: "by-hand", runnerNeed: "needed", changeCount: 6, mergeLineCount: 9 }));
    expect(got.button).toBe(LEAVE_FOR_NOW);
    expect(got.why).toBe("Nothing in it is urgent (6 changes) and 9 tickets are in the merge queue. The update restarts Boss Man, which can set them back.");
  });
});

describe("no flip-flopping: an open card that says deploy flips back only at 6 in the merge queue", () => {
  for (const line of [4, 5]) {
    it(`${line} in the merge queue stays deploy when the card already says deploy`, () => {
      const got = recommendDeploy(base({ wasDeploying: true, changeCount: 6, mergeLineCount: line }));
      expect(got.action).toBe("deploy");
      expect(got.button).toBe(DEPLOY);
    });
  }
  it("6 in the merge queue flips back to Leave it for now", () => {
    const got = recommendDeploy(base({ wasDeploying: true, changeCount: 6, mergeLineCount: 6 }));
    expect(got.action).toBe("leave");
    expect(got.button).toBe(LEAVE_FOR_NOW);
    expect(got.why).toBe("Nothing in it is urgent (6 changes) and 6 tickets are in the merge queue. Updating now would hold them up for about 30 minutes.");
  });
});
