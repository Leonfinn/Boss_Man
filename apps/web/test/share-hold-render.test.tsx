import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { shareHeldReason, shareHoldLine, type ShareHold } from "@boss-man/shared";
import { API, launch, startVite, stubApi, type Page } from "./real-page";

// BOS-4676 (DR-099): work held by its company's share of a subscription. The Board card and the ticket page say the cause
// and what ends it, with Run now beside it, inside their card at every width the owner uses. Mounted in the real app
// (Vite in-process, real styles.css) in headless Chromium. Skipped, not failed, where no browser or Vite is installed.
// Screenshots go to BOSSMAN_SCRATCH, never the repo.

const browser = await launch();
const server = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

// Long names on purpose: a company and two subscriptions named in one line is the widest these words get.
const hold: ShareHold = { company: "Northwind Garden Supplies", plan: "Claude Max and Claude Max for the workshop", why: "over_share", lending: true };
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const agent = { id: "a1", name: "Penfold", role: "engineer", status: "idle", agentKind: "developer", companyId: "c1", model: null, fundingSourceId: null, paused: false, starred: false, duty: null };
const company = { id: "c1", name: hold.company, mission: null, paused: false, ticketPrefix: "NOR", agents: [agent] };
const held = {
  id: "t1", ref: "NOR-1", title: "Tidy the stock page", number: 1, systemState: "ready", outcome: null, assigneeAgentId: "a1", assignee: "Penfold", assignedToOwner: false,
  dueDate: null, blockedBy: [], blockedUntil: null, blockedUntilReason: null, branch: null, risk: "low", size: 2, planFirst: false, plan: null, planApprovedAt: null, featureId: null,
  milestoneId: null, body: "A short description of the work.", lastActivityAt: at(-60_000), createdAt: at(-3_600_000), waitingOnOwner: false, reviewStage: null, projectId: "p1",
  project: "Development", companyId: "c1", repoUrl: null, defaultBranch: "main", mergeCommit: null, landing: "merge", verifyCommand: null, ownerSignoff: false, pullRequestUrl: null,
  pullRequestNumber: null, pullRequestNote: null, watcherAgentId: null, watchEveryMinutes: null, watchedAt: null, monitorAt: null, monitorNote: null, monitorAttempts: 0, monitorMax: 0,
  acceptanceCriteria: [], ownerSetup: null, noCode: false, urgent: false, stateNote: null,
  quotaHeldUntil: at(2 * 86_400_000), quotaHeldReason: shareHeldReason(hold), quotaHeldSource: "Claude Max", quotaHeldAgent: false,
};
const base = API["/api/projects/p1/board"] as { columns: Array<{ systemState: string; tickets: unknown[] }> };
const api = {
  ...API,
  "/api/companies": [company],
  "/api/projects/p1/board": { ...base, columns: base.columns.map((c) => ({ ...c, tickets: c.systemState === "ready" ? [held] : [] })) },
  "/api/tickets/t1": held,
  "/api/tickets/t1/reviews": [],
  "/api/tickets/t1/links": { waitsOn: [], blocks: [], blockedBy: [] },
  "/api/tickets/t1/record": { runs: { total: 0, errored: 0 }, spendMicros: 0, capMicros: null, lastCheck: null },
  "/api/tickets/t1/checks": { checks: [] },
  "/api/tickets/t1/state-history": { state: "ready", complete: true, transitions: [] },
  "/api/tickets/t1/artifacts": [],
  "/api/tickets/t1/images": [],
  "/api/tickets/t1/messages": { items: [], hasMore: false, live: null },
  "/api/tickets/t1/runs": [],
  "/api/companies/c1/start-block": { items: [], noFunding: [] },
  "/api/companies/c1/objectives": [],
};

const devices = [
  { name: "desktop-1550", viewport: { width: 1550, height: 1000 } },
  { name: "foldable-1667x724", viewport: { width: 1667, height: 724 }, hasTouch: true },
  { name: "tablet-724", viewport: { width: 724, height: 1000 }, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
];

async function open(d: (typeof devices)[number], route: string, wait: string): Promise<Page> {
  const page = (await browser!.newPage(d)) as Page;
  await stubApi(page, api);
  await page.goto(`${server!.resolvedUrls.local[0]}${route}`, { waitUntil: "networkidle" });
  await page.waitForSelector(wait, { timeout: 15_000 });
  return page;
}

/** The notice's words, and whether it and each of its buttons sit inside `box` with nothing cut off. */
const measure = (page: Page, notice: string, box: string) =>
  page.evaluate(
    ([n, b]: [string, string]) => {
      const el = document.querySelector(n) as HTMLElement;
      const outer = el.closest(b) as HTMLElement;
      const o = outer.getBoundingClientRect();
      const inside = (r: DOMRect) => r.width > 0 && r.height > 0 && r.left >= o.left - 0.5 && r.right <= o.right + 0.5 && r.top >= o.top - 0.5 && r.bottom <= o.bottom + 0.5;
      return {
        text: el.innerText.replace(/\s+/g, " ").trim(),
        inside: inside(el.getBoundingClientRect()),
        overflow: Math.max(el.scrollWidth - el.clientWidth, outer.scrollWidth - outer.clientWidth),
        buttons: [...el.querySelectorAll("button")].map((x) => ({ text: x.innerText, inside: inside(x.getBoundingClientRect()) })),
        pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    },
    [notice, box] as [string, string],
  );

const shot = async (page: Page, name: string) => {
  if (process.env.BOSSMAN_SCRATCH) await page.screenshot({ path: path.join(process.env.BOSSMAN_SCRATCH, `share-hold-${name}.png`) });
};

describe.skipIf(!browser || !server)("work held by its company's share, in a real browser (BOS-4676)", () => {
  for (const d of devices) {
    it(`${d.name}: the Board card says why, with Run now, inside the card`, async () => {
      const page = await open(d, "#board/p1", '[data-ticket-id="t1"] [data-testid="board-quota-hold"]');
      try {
        const r = await measure(page, '[data-ticket-id="t1"] [data-testid="board-quota-hold"]', "[data-ticket-id]");
        expect(r.text).toBe(`${shareHoldLine(hold)} Run now`);
        expect(r.inside).toBe(true);
        expect(r.overflow).toBeLessThanOrEqual(1);
        expect(r.buttons).toEqual([{ text: "Run now", inside: true }]);
        await shot(page, `board-${d.name}`);
      } finally {
        await page.close();
      }
    }, 60_000);

    it(`${d.name}: the ticket page says the cause and what ends it, with its buttons inside the notice`, async () => {
      const page = await open(d, "#tickets/t1", ".quota-hold");
      try {
        const r = await measure(page, ".quota-hold", ".quota-hold");
        expect(r.text).toContain("Penfold is waiting for spare allowance. Northwind Garden Supplies has used its share of Claude Max and Claude Max for the workshop for this week");
        expect(r.text).toMatch(/This starts by itself when there is, or at the reset on \w{3} \d{1,2} \w+ at \d\d:\d\d UTC\./);
        expect(r.overflow).toBeLessThanOrEqual(1);
        expect(r.pageOverflow).toBeLessThanOrEqual(1);
        expect(r.buttons).toEqual([{ text: "Run now", inside: true }, { text: "Make Priority 1", inside: true }]);
        await shot(page, `ticket-${d.name}`);
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
