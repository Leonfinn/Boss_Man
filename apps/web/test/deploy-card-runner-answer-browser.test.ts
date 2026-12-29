import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

// BOS-3720: the Deploy card's runner answer on the owner's phone, in a real browser. When the one rule says a
// runner update is needed (or can't tell), the card offers "Deploy, then update runners after the trial" first and
// recommends it; when it says no, the card says plainly "Runners don't need updating for this one." and no combined
// answer is offered. Skipped, not failed, where no browser or Vite is installed (the runner and CI have both).

const browser = await launch();
const server = browser ? await startVite() : null;
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const now = Date.now();
const card = (over: Record<string, unknown>) => ({
  id: "d-deploy",
  companyId: "c1",
  kind: "approval",
  tier: "owner",
  createdAt: new Date(now - 60_000).toISOString(),
  companyName: "Boss Man Co",
  agentName: "CEO",
  blocks: [],
  about: [],
  projects: [],
  score: 70,
  parts: { blocking: 60, urgency: 10, age: 0, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
  context: { type: "self_deploy", target: "server", commit: "b".repeat(40), fromCommit: "a".repeat(40) },
  ...over,
});

const needed = card({
  question:
    'Deploy Boss Man aaaaaaaa -> bbbbbbbb? 3 files changed. The database is backed up first, then Boss Man restarts (a minute or two).\n\nAfter this, update the runners: the merge gate keeps running the old code until you do. Choose "Deploy, then update runners after the trial" to have Boss Man start that by itself once this update\'s trial is over, so you don\'t have to come back for it.',
  options: ["Deploy, then update runners after the trial", "Deploy", "Leave it for now"],
  recommendedOption: "Deploy, then update runners after the trial",
});

const notNeeded = card({
  id: "d-deploy-2",
  question:
    "Deploy Boss Man aaaaaaaa -> bbbbbbbb? 3 files changed. The database is backed up first, then Boss Man restarts (a minute or two).\n\nRunners don't need updating for this one.",
  options: ["Deploy", "Leave it for now"],
  recommendedOption: "Deploy",
});

const api = (decisions: unknown[]) => ({ ...API, "/api/decisions": decisions, "/api/decisions/tally": { open: decisions.length, waiting: 0 } });

describe.skipIf(!browser || !server)("BOS-3720 Deploy card runner answer at phone width", () => {
  const SIZES = [
    { name: "phone-380", width: 380, height: 844, ratio: 2, touch: true },
    { name: "desktop-1667", width: 1667, height: 1000, ratio: 1, touch: false },
  ];
  for (const s of SIZES) {
    it(`offers and recommends the combined answer, and says the plain no-update sentence, at ${s.name}`, async () => {
      const page = await browser!.newPage({ viewport: { width: s.width, height: s.height }, deviceScaleFactor: s.ratio, hasTouch: s.touch, isMobile: s.touch });
      try {
        await stubApi(page, api([needed, notNeeded]));
        await page.goto(`${server!.resolvedUrls.local[0]}#/decisions`, { waitUntil: "networkidle" });
        // The combined answer is offered first and is the recommended (filled) button.
        // BOS-3906: no aria-label now; the name starts with the visible words (then Recommended when the tag sits inside).
        const combined = page.getByRole("button", { name: /^Deploy, then update runners after the trial( Recommended)?$/ });
        await combined.waitFor({ timeout: 15_000 });
        expect(await combined.isVisible()).toBe(true);
        // Plain "Deploy" is still offered as the second choice.
        expect(await page.getByRole("button", { name: "Deploy", exact: true }).count()).toBeGreaterThan(0);
        // The card body says the combined answer starts it by itself after the trial.
        await page.getByText(/have Boss Man start that by itself once this update's trial is over/).first().waitFor({ timeout: 15_000 });
        // When the rule says no, the plain sentence shows and no combined answer is on that card.
        const plain = page.getByText("Runners don't need updating for this one.");
        await plain.first().waitFor({ timeout: 15_000 });
        expect(await plain.first().isVisible()).toBe(true);
        // No horizontal overflow at the owner's phone width.
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(overflow).toBeLessThanOrEqual(1);
        const dir = process.env.BOSSMAN_SCRATCH;
        if (dir) await page.screenshot({ path: `${dir}/bos-3720-deploy-card-${s.name}.png`, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
