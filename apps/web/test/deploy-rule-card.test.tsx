// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Company, Decision } from "../src/api";
import { Decisions, asksAgainOf, effectOf } from "../src/pages/Decisions";
import { updateStatus, type SelfDeployView } from "../src/pages/settings/updates";
import { APPROVE_HAND_APPLY, APPROVE_HAND_APPLY_AND_RUNNERS, DEPLOY, DEPLOY_AND_RUNNERS, LEAVE_FOR_NOW } from "@boss-man/shared";

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const FACTS = { now: "2026-12-05T10:00:00.000Z", oldestMergedAt: "2026-12-05T09:00:00.000Z", changeCount: 1, mergeLineCount: 4, runnerNeed: "not_needed" as const };
const ASKS = "Boss Man asks again when 3 or fewer are in the merge line, at once when an urgent fix merges, or by 17:00 at the latest.";
const WHY = "Nothing in it is urgent (1 change) and 4 are in the merge line; deploying now holds them at least 15 minutes.";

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
        recommendedWhy: "The merge line is quiet (2 in it), so this is the cheapest moment. 1 change goes live.",
        context: { type: "self_deploy", target: "server", ruleFacts: { ...FACTS, mergeLineCount: 2 } },
      }),
    );
    expect(deploy.querySelector(".rec-why")?.textContent).toContain("The merge line is quiet");
    expect(deploy.querySelector(".rec-again")).toBeNull();
  });

  it("gives every deploy-rule option its plain effect line", () => {
    expect(effectOf(card(), DEPLOY)).toContain("Switches Boss Man to the new version");
    expect(effectOf(card(), DEPLOY_AND_RUNNERS)).toContain("then updates the runners by themselves");
    expect(effectOf(card(), APPROVE_HAND_APPLY)).toContain("Gives you the commands to apply it by hand");
    expect(effectOf(card(), APPROVE_HAND_APPLY_AND_RUNNERS)).toContain("after the 15-minute trial the runners update by themselves");
    expect(effectOf(card(), LEAVE_FOR_NOW)).toBe("Nothing changes now; Boss Man asks again when the rule says it is worth deploying.");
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
      deployRule: { action: "leave", button: LEAVE_FOR_NOW, why: WHY, asksAgain: ASKS, changeCount: 1 },
    };
    const s = updateStatus(view, null, null, Date.parse("2026-12-05T10:00:00Z"));
    expect(s.tag).toBe("Update ready");
    expect(s.deployWaiting).toEqual({ say: "Waiting to update: 1 change.", why: `Why: ${WHY}`, asksAgain: ASKS });
    // A Deploy recommendation has no waiting block.
    const deploy = updateStatus({ ...view, deployRule: { action: "deploy", button: DEPLOY, why: "quiet", asksAgain: null, changeCount: 1 } }, null, null, Date.parse("2026-12-05T10:00:00Z"));
    expect(deploy.deployWaiting).toBeUndefined();
  });
});
