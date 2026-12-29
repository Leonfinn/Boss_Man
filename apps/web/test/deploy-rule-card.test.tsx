// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Company, Decision } from "../src/api";
import { Decisions, asksAgainOf, effectOf } from "../src/pages/Decisions";
import { updateStatus, type SelfDeployView } from "../src/pages/settings/updates";
import { APPROVE_HAND_APPLY, APPROVE_HAND_APPLY_AND_RUNNERS, DEPLOY, DEPLOY_AND_RUNNERS, LEAVE_FOR_NOW } from "@boss-man/shared";

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const FACTS = { now: "2026-12-05T10:00:00.000Z", oldestMergedAt: "2026-12-05T09:00:00.000Z", changeCount: 1, mergeLineCount: 4, runnerNeed: "not_needed" as const };
const ASKS = "Boss Man will ask you when 3 or fewer tickets are in the merge queue, as soon as an urgent fix is merged, or by 5 Dec, 17:00 UTC at the latest.";
const WHY = "Nothing in it is urgent (1 change) and 4 tickets are in the merge queue. Updating now would hold them up for at least 15 minutes.";

const card = (over: Partial<Decision> = {}): Decision => ({
  id: "d1",
  companyId: "c1",
  kind: "approval",
  question: "Update Boss Man now?",
  options: [DEPLOY, LEAVE_FOR_NOW],
  recommendedOption: LEAVE_FOR_NOW,
  recommendedWhy: WHY,
  tier: "owner",
  createdAt: "2026-12-05T09:00:00.000Z",
  companyName: "App Co",
  agentName: "CEO",
  blocks: [],
  score: 10,
  parts: { blocking: 0, urgency: 0, age: 10, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
  context: { type: "self_deploy", target: "server", ruleFacts: FACTS },
  ...over,
});

const page = (d: Decision) => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => undefined} />);
  return host;
};

describe("BOS-3850 deploy-rule words on cards and Settings", () => {
  it("shows the asks-again line only under Leave it for now, linked to its recommended button", () => {
    const host = page(card());
    const why = host.querySelector(".rec-why") as HTMLElement;
    const again = host.querySelector(".rec-again") as HTMLElement;
    expect(why.textContent).toBe(`Why: ${WHY}`);
    expect(again.textContent).toBe(ASKS);
    expect(again.previousElementSibling).toBe(why);
    const button = host.querySelector("button.primary") as HTMLElement;
    expect(button.textContent).toContain(LEAVE_FOR_NOW);
    expect(button.getAttribute("aria-describedby")).toContain(why.id);
    expect(button.getAttribute("aria-describedby")).toContain(again.id);

    const deploy = page(
      card({
        options: [DEPLOY, LEAVE_FOR_NOW],
        recommendedOption: DEPLOY,
        recommendedWhy: "Only 2 tickets are in the merge queue, so this is a good time to update.",
        context: { type: "self_deploy", target: "server", ruleFacts: { ...FACTS, mergeLineCount: 2 } },
      }),
    );
    expect(deploy.querySelector(".rec-why")?.textContent).toBe("Why: Only 2 tickets are in the merge queue, so this is a good time to update.");
    expect(deploy.querySelector(".rec-again")).toBeNull();
  });

  it("gives every deploy-rule option its plain effect line, with the runners note when that button is there", () => {
    expect(effectOf(card(), DEPLOY)).toBe("Switches Boss Man to the new version, then runs its 15-minute trial.");
    expect(effectOf(card({ options: [DEPLOY_AND_RUNNERS, DEPLOY, LEAVE_FOR_NOW] }), DEPLOY)).toBe(
      "Switches Boss Man to the new version, then runs its 15-minute trial. The runners stay on the old version until you update them.",
    );
    expect(effectOf(card(), DEPLOY_AND_RUNNERS)).toBe("Switches Boss Man to the new version. Once its 15-minute trial is over, Boss Man updates the runners for you.");
    expect(effectOf(card(), APPROVE_HAND_APPLY)).toBe("Gives you the commands to run yourself. Nothing changes until you run them.");
    expect(effectOf(card({ options: [APPROVE_HAND_APPLY_AND_RUNNERS, APPROVE_HAND_APPLY, LEAVE_FOR_NOW] }), APPROVE_HAND_APPLY)).toBe(
      "Gives you the commands to run yourself. Nothing changes until you run them. The runners stay on the old version until you update them.",
    );
    expect(effectOf(card(), APPROVE_HAND_APPLY_AND_RUNNERS)).toBe("Gives you the commands to run yourself. Once the update is live, Boss Man updates the runners for you.");
    expect(effectOf(card(), LEAVE_FOR_NOW)).toBe("Boss Man stays on the version it runs now.");
    expect(effectOf(card({ recommendedOption: DEPLOY }), LEAVE_FOR_NOW)).toBe("Boss Man stays on the version it runs now and asks again later.");
  });

  it("reads the asks-again line from saved facts only when the rule says Leave it for now", () => {
    expect(asksAgainOf(card())).toBe(ASKS);
    expect(asksAgainOf(card({ recommendedOption: DEPLOY, context: { type: "self_deploy", target: "server", ruleFacts: { ...FACTS, mergeLineCount: 2 } } }))).toBeNull();
    expect(asksAgainOf(card({ context: { type: "question" } }))).toBeNull();
  });

  it("has Settings say what is waiting, the Why line, and when Boss Man asks again", () => {
    const view: SelfDeployView = {
      enabled: true,
      pending: false,
      status: null,
      available: { tip: "bbbbbbb2", deployed: "aaaaaaa1", checkedAt: "2026-12-05T09:59:00Z", commits: [{ sha: "b", subject: 'Merge "A change" (00000000-0000-4000-8000-000000000001)' }] },
      deployer: { reportedAt: "2026-12-05T09:59:00Z", late: false },
      deployRule: { row: 8, action: "leave", button: LEAVE_FOR_NOW, why: WHY, asksAgain: ASKS, changeCount: 1 },
    };
    const s = updateStatus(view, null, null, Date.parse("2026-12-05T10:00:00Z"));
    expect(s.tag).toBe("Update ready");
    expect(s.deployWaiting).toEqual({ say: "Boss Man recommends leaving it for now.", why: `Why: ${WHY}`, asksAgain: ASKS });
    // A Deploy recommendation has no waiting block.
    const deploy = updateStatus({ ...view, deployRule: { row: 7, action: "deploy", button: DEPLOY, why: "quiet", asksAgain: null, changeCount: 1 } }, null, null, Date.parse("2026-12-05T10:00:00Z"));
    expect(deploy.deployWaiting).toBeUndefined();
    // After a failed update the panel already explains the hold, so the waiting block is left out too.
    const failed = updateStatus({ ...view, deployRule: { row: 1, action: "leave", button: LEAVE_FOR_NOW, why: "The last update failed and nobody has confirmed the cause yet.", asksAgain: "Boss Man won't ask again until the cause is known.", changeCount: 1 } }, null, null, Date.parse("2026-12-05T10:00:00Z"));
    expect(failed.deployWaiting).toBeUndefined();
  });
});
