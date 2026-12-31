// A rendering check of the plan card's plain-words summary (BOS-3339, DR-086). On 2 Dec the owner had to ask
// what Dougal's plan card meant, because it showed only the ticket's title and the raw plan. A plan card now
// opens with the planner's own "What it does for you" paragraph. This renders the real Decisions page with the
// real styles.css in a headless browser at the owner's two devices (Safari 1550, the Brave foldable 1667×724)
// and a 390 px phone, with the longest summary the server accepts (3 sentences, 450 characters), and measures
// the boxes: the summary sits above the question and the plan, inside the card, wraps instead of widening it,
// and nothing scrolls sideways. A card with no summary (an older one) has no such block.
//
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, describe, expect, it } from "vitest";
import type { Company, Decision } from "../src/api";
import { Decisions } from "../src/pages/Decisions";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number }; deviceScaleFactor?: number; hasTouch?: boolean; isMobile?: boolean }) => Promise<Page>;
  close: () => Promise<void>;
};

async function launch(): Promise<Browser | null> {
  let chromium: { launch: (opts?: { executablePath?: string }) => Promise<Browser> };
  try {
    chromium = createRequire(import.meta.url)("playwright").chromium;
  } catch {
    return null;
  }
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await chromium.launch(executablePath ? { executablePath } : {});
    } catch {
      // try the next one
    }
  }
  return null;
}

const browser = await launch();
afterAll(async () => {
  await browser?.close();
});

// Opt-in proof: with BOSSMAN_SCRATCH set, a full-page screenshot per device. Never a repo file.
const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `plan-owner-summary-${name}.png`) : null);

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };

const SUMMARY =
  "Stuck jobs are noticed within a minute and the person who can fix them is woken. You will see one plain card per stuck job instead of finding it by chance hours later. If the check itself breaks, no stuck job is reported until it is fixed, so a quiet week is not proof that nothing stuck.";

const plan = (over: Partial<Decision> = {}): Decision => ({
  id: "d1",
  companyId: "c1",
  kind: "approval",
  question: `Approve Dougal's plan for "Stuck-work ledger: job heartbeats and a watcher"?`,
  options: ["Approve plan", "Keep planning"],
  recommendedOption: "Approve plan",
  tier: "owner",
  createdAt: new Date().toISOString(),
  companyName: "App Co",
  agentName: "Dougal",
  blocks: [],
  score: 10,
  parts: { blocking: 0, urgency: 0, age: 0, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
  context: {
    type: "permission",
    ownerSummary: SUMMARY,
    planText: `For the owner: ${SUMMARY}\n\n1. Add a heartbeat column to the job table.\n2. Add a watcher that reads it every minute.\n3. Raise a card when a job misses three beats.`,
  },
  ...over,
});

/** What the owner sees in the card, measured from the rendered page. */
const read = () => {
  const card = document.querySelector("li.decision") as HTMLElement | null;
  if (!card) return null;
  const body = (card.querySelector(".body") as HTMLElement | null) ?? card;
  const bodyBox = body.getBoundingClientRect();
  const block = card.querySelector('[data-testid="plan-owner-summary"]') as HTMLElement | null;
  const costLine = card.querySelector('[data-testid="plan-cost-range"]') as HTMLElement | null;
  const heading = card.querySelector("h2") as HTMLElement | null;
  const r = block?.getBoundingClientRect();
  const c = costLine?.getBoundingClientRect();
  const h = heading?.getBoundingClientRect();
  return {
    hasBlock: !!block,
    text: block?.innerText ?? null,
    hasCostLine: !!costLine,
    costText: costLine?.innerText ?? null,
    // The cost line sits below the summary block (BOS-3766), and inside the card's body.
    costBelowSummary: !!c && !!r && c.top >= r.bottom - 0.5,
    costInside: !c || (c.left >= bodyBox.left - 0.5 && c.right <= bodyBox.right + 0.5),
    // The summary sits above the question's heading, and inside the card's body.
    above: !!r && !!h && r.bottom <= h.top + 0.5,
    inside: !r || (r.left >= bodyBox.left - 0.5 && r.right <= bodyBox.right + 0.5),
    visible: !!r && r.width > 0 && r.height > 0,
    blockOverflow: block ? block.scrollWidth - block.clientWidth : 0,
    overflow: card.scrollWidth - card.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

const { renderToStaticMarkup } = await import("react-dom/server");
const page = (d: Decision) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(
    <Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />,
  )}</main></body></html>`;
const withSummary = page(plan());
const withOutcomeWarning = page(
  plan({
    context: {
      type: "permission",
      ownerSummary: SUMMARY,
      outcomeLine: 'When this works, the owner sees, in one CEO card per affected agent, "this model is paid from X, which can\'t run it: pick Y".',
      outcomeWarning:
        'Check the Outcome line before approving: it names a card as the outcome and it has the owner see a failure message ("this model is paid from X, which can\'t run it: pick Y"). Does this remove the problem, or only report it?',
      planText: `For the owner: ${SUMMARY}\n\n1. Add a card.`,
    },
  }),
);
const without = page(plan({ context: { type: "permission", planText: "1. Do it." } }));
// BOS-3766: a plan card with the past-work cost range line, and one without it.
const withCost = page(plan({ context: { type: "permission", ownerSummary: SUMMARY, planText: "1. Do it.", planCostRange: { lowMicros: 4_000_000, highMicros: 11_000_000 } } }));

describe.skipIf(!browser)("plan card summary in a real browser (BOS-3339)", () => {
  for (const d of devices) {
    it(`${d.name}: the summary opens the card, inside it, and nothing scrolls sideways`, async () => {
      const p = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await p.setContent(withSummary, { waitUntil: "load" });
        const g = await p.evaluate(read);
        expect(g).not.toBeNull();
        expect(g!.hasBlock).toBe(true);
        expect(g!.visible).toBe(true);
        expect(g!.text).toContain("What it does for you");
        expect(g!.text).toContain("Stuck jobs are noticed within a minute");
        expect(g!.above).toBe(true);
        expect(g!.inside).toBe(true);
        expect(g!.blockOverflow).toBeLessThanOrEqual(1);
        expect(g!.overflow).toBeLessThanOrEqual(1);
        const path = await shotPath(d.name);
        if (path) await p.screenshot({ path, fullPage: true });
      } finally {
        await p.close();
      }
    });
  }

  it("shows the Outcome line and warning box above the heading with no overflow (BOS-4428)", async () => {
    const p = await browser!.newPage({ viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 });
    try {
      await p.setContent(withOutcomeWarning, { waitUntil: "load" });
      const res = await p.evaluate(() => {
        const card = document.querySelector("li.decision") as HTMLElement | null;
        const body = (card?.querySelector(".body") as HTMLElement | null) ?? card;
        const sum = card?.querySelector('[data-testid="plan-owner-summary"]') as HTMLElement | null;
        const outcome = card?.querySelector('[data-testid="plan-outcome-line"]') as HTMLElement | null;
        const warn = card?.querySelector('[data-testid="plan-outcome-warning"]') as HTMLElement | null;
        const heading = card?.querySelector("h2") as HTMLElement | null;
        if (!card || !body || !sum || !outcome || !warn || !heading) return null;
        const b = body.getBoundingClientRect();
        const s = sum.getBoundingClientRect();
        const w = warn.getBoundingClientRect();
        const h = heading.getBoundingClientRect();
        return {
          outcomeText: outcome.innerText,
          warnText: warn.innerText,
          between: s.bottom <= w.top + 0.5 && w.bottom <= h.top + 0.5,
          inside: w.left >= b.left - 0.5 && w.right <= b.right + 0.5,
          visible: w.width > 0 && w.height > 0,
          overflow: card.scrollWidth - card.clientWidth,
        };
      });
      expect(res).not.toBeNull();
      expect(res!.outcomeText).toContain("Outcome:");
      expect(res!.warnText).toContain("Outcome check");
      expect(res!.warnText).toContain("names a card as the outcome");
      expect(res!.between).toBe(true);
      expect(res!.inside).toBe(true);
      expect(res!.visible).toBe(true);
      expect(res!.overflow).toBeLessThanOrEqual(1);
      const path = await shotPath("outcome-warning-safari-1550");
      if (path) await p.screenshot({ path, fullPage: true });
    } finally {
      await p.close();
    }
  });

  it("a card with no summary (one raised before this) shows no summary block", async () => {
    const p = await browser!.newPage({ viewport: { width: 1550, height: 900 } });
    try {
      await p.setContent(without, { waitUntil: "load" });
      const g = await p.evaluate(read);
      expect(g).not.toBeNull();
      expect(g!.hasBlock).toBe(false);
      expect(g!.hasCostLine).toBe(false);
    } finally {
      await p.close();
    }
  });

  it("a plan card with a cost range shows one plain line below the summary, inside the card (BOS-3766)", async () => {
    const p = await browser!.newPage({ viewport: { width: 1550, height: 900 } });
    try {
      await p.setContent(withCost, { waitUntil: "load" });
      const g = await p.evaluate(read);
      expect(g).not.toBeNull();
      expect(g!.hasCostLine).toBe(true);
      expect(g!.costText).toBe("Similar work cost about $4 to $11");
      expect(g!.costBelowSummary).toBe(true);
      expect(g!.costInside).toBe(true);
      const path = scratch ? (await import("node:path")).join(scratch, "plan-cost-range.png") : null;
      if (path) await p.screenshot({ path, fullPage: true });
    } finally {
      await p.close();
    }
  });
});
