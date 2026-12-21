import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Browser, type Server } from "./real-page";
import { contentEdgeProblems } from "./content-edge";

// BOS-3845: on the owner's installed-app screen (1667x724) a ticket page showed its title and status, but the
// reply box started about 3px past the fold, and on a ticket in review the approve and reply controls were well
// below it. This mounts the real app (loading the real styles.css) through Vite in a headless chromium via
// playwright (real-page.ts) and measures where the reply box and the approve buttons sit against the 724px fold,
// for a plain ticket and one in review waiting on the owner.
// Skipped, not failed, where no browser or Vite is installed. Screenshots go to BOSSMAN_SCRATCH, never the repo.

const browser: Browser | null = await launch();
const server: Server | null = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;
const agent = { id: "a1", name: "Radagast", role: "ceo", status: "idle", agentKind: "ceo", companyId: "c1", model: null, fundingSourceId: null, paused: false, starred: false, duty: null };
const company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, ticketPrefix: "BOS", agents: [agent] };
const ticket = (state: string) => ({
  id: "t1",
  ref: "BOS-1",
  title: "A ticket title",
  number: 1,
  systemState: state,
  outcome: null,
  assigneeAgentId: "a1",
  assignee: "Radagast",
  assignedToOwner: false,
  dueDate: null,
  blockedBy: [],
  blockedUntil: null,
  blockedUntilReason: null,
  branch: "b",
  risk: "low",
  size: 2,
  planFirst: false,
  plan: null,
  planApprovedAt: null,
  featureId: null,
  milestoneId: null,
  body: "A short description of the work.",
  lastActivityAt: new Date().toISOString(),
  createdAt: new Date(Date.now() - 3_600_000).toISOString(),
  waitingOnOwner: state === "review",
  reviewStage: state === "review" ? "awaiting_review" : null,
  projectId: "p1",
  project: "Development",
  companyId: "c1",
  repoUrl: null,
  defaultBranch: "main",
  mergeCommit: null,
  landing: "merge",
  verifyCommand: null,
  ownerSignoff: false,
  pullRequestUrl: null,
  pullRequestNumber: null,
  pullRequestNote: null,
  watcherAgentId: null,
  watchEveryMinutes: null,
  watchedAt: null,
  monitorAt: null,
  monitorNote: null,
  monitorAttempts: 0,
  monitorMax: 0,
  acceptanceCriteria: [],
  ownerSetup: null,
  noCode: false,
  urgent: false,
  stateNote: null,
});
const api = (state: string) => ({
  ...API,
  "/api/companies": [company],
  "/api/tickets/t1": ticket(state),
  "/api/tickets/t1/reviews": [],
  "/api/tickets/t1/links": { waitsOn: [], blocks: [] },
  "/api/tickets/t1/record": { runs: { total: 0, errored: 0 }, spendMicros: 0, capMicros: null, lastCheck: null },
  "/api/tickets/t1/checks": { checks: [] },
  "/api/tickets/t1/state-history": { state, complete: true, transitions: [] },
  "/api/tickets/t1/artifacts": [],
  "/api/tickets/t1/images": [],
  "/api/tickets/t1/messages": { items: [], hasMore: false, live: null },
  "/api/tickets/t1/runs": [],
  "/api/companies/c1/start-block": { items: [], noFunding: [] },
  "/api/companies/c1/objectives": [],
});

const longFeed = Array.from({ length: 18 }, (_, i) => ({
  id: `m${i}`,
  author: "agent",
  agent: "Radagast",
  runId: null,
  text: `Reply number ${i + 1}: a message long enough to take a couple of lines in the conversation, so the feed really grows.`,
  delivery: null,
  createdAt: new Date(Date.now() - (18 - i) * 60_000).toISOString(),
}));

const openDecisionLink = {
  dependencyId: "d1",
  kind: "decision" as const,
  id: "c1",
  title: "Shall we put the new ticket page live now?",
  state: "open",
  open: true,
  link: "#/decisions/c1",
};

async function open(state: string, opts: { width?: number; height?: number; touch?: boolean; feed?: boolean; openCard?: boolean } = {}) {
  const touch = opts.touch ?? true;
  const page = await browser!.newPage({ viewport: { width: opts.width ?? 1667, height: opts.height ?? 724 }, deviceScaleFactor: touch ? 3 : 1, hasTouch: touch, isMobile: touch });
  const fixtures: Record<string, unknown> = api(state);
  if (opts.feed) fixtures["/api/tickets/t1/messages"] = { items: longFeed, hasMore: false, live: null };
  if (opts.openCard) fixtures["/api/tickets/t1/links"] = { waitsOn: [openDecisionLink], blocks: [] };
  await stubApi(page, fixtures);
  await page.goto(`${server!.resolvedUrls.local[0]}#/tickets/t1`, { waitUntil: "networkidle" });
  await page.waitForSelector(".activity .activity-compose textarea", { timeout: 15_000 });
  return page;
}

/** The top of the review card and its first approve button, and the top of the reply box, each from the page's top. */
const measure = (page: any) =>
  page.evaluate(() => {
    const top = (el: Element | null) => (el ? Math.round(el.getBoundingClientRect().top) : null);
    const send = document.querySelector(".activity-compose .compose-actions .btn.primary") as HTMLElement | null;
    return {
      winH: window.innerHeight,
      scrollY: Math.round(window.scrollY),
      reply: top(document.querySelector(".activity-compose")),
      openCards: top(document.querySelector('[data-testid="ticket-open-cards"]')),
      review: top(document.querySelector(".review-card")),
      approve: top(document.querySelector(".review-card .btn.primary")),
      // The Send button is the last thing the reply box needs on screen; if it fits, nothing in the box is clipped.
      send: send ? Math.round(send.getBoundingClientRect().bottom) : null,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });

describe.skipIf(!browser || !server)("ticket page fits the 724px fold (BOS-3845)", () => {
  it("a ticket in review: the review controls and the reply box are above the fold", async () => {
    const page = await open("review");
    try {
      const m = await measure(page);
      if (scratch) await page.screenshot({ path: `${scratch}/bos-3845-review-1667x724.png` });
      expect(m.winH).toBe(724);
      expect(m.scrollY, `the page must stay at the top on load; ${JSON.stringify(m)}`).toBe(0);
      expect(m.review, `the Review card must start above the fold, not scrolled off the top; ${JSON.stringify(m)}`).toBeGreaterThanOrEqual(0);
      expect(m.review, `the Review card must start above the fold; ${JSON.stringify(m)}`).toBeLessThan(m.winH);
      expect(m.approve, `the approve button must start above the fold, not scrolled off the top; ${JSON.stringify(m)}`).toBeGreaterThanOrEqual(0);
      expect(m.approve, `the approve button must start above the fold; ${JSON.stringify(m)}`).toBeLessThan(m.winH);
      expect(m.reply, `the reply box must start above the fold, not scrolled off the top; ${JSON.stringify(m)}`).toBeGreaterThanOrEqual(0);
      expect(m.reply, `the reply box must start above the fold; ${JSON.stringify(m)}`).toBeLessThan(m.winH);
      expect(m.send, `the Send button must be on screen, not clipped; ${JSON.stringify(m)}`).toBeLessThanOrEqual(m.winH);
      expect(m.overflow, `no sideways scroll; ${JSON.stringify(m)}`).toBeLessThanOrEqual(1);
      const edges = await page.evaluate(contentEdgeProblems, { boxSelector: ".activity, .review-card" });
      expect(edges, `text must stay inside its card's padding; ${JSON.stringify(edges)}`).toEqual([]);
    } finally {
      await page.close();
    }
  }, 60_000);

  it("a ticket in progress: the reply box and its Send button are above the fold", async () => {
    const page = await open("in_progress");
    try {
      const m = await measure(page);
      if (scratch) await page.screenshot({ path: `${scratch}/bos-3845-in-progress-1667x724.png` });
      expect(m.scrollY, `the page must stay at the top on load; ${JSON.stringify(m)}`).toBe(0);
      expect(m.reply, `the reply box must start above the fold, not scrolled off the top; ${JSON.stringify(m)}`).toBeGreaterThanOrEqual(0);
      expect(m.reply, `the reply box must start above the fold; ${JSON.stringify(m)}`).toBeLessThan(m.winH);
      expect(m.send, `the Send button must be on screen, not clipped; ${JSON.stringify(m)}`).toBeLessThanOrEqual(m.winH);
      expect(m.overflow, `no sideways scroll; ${JSON.stringify(m)}`).toBeLessThanOrEqual(1);
      const edges = await page.evaluate(contentEdgeProblems, { boxSelector: ".activity" });
      expect(edges, `text must stay inside its card's padding; ${JSON.stringify(edges)}`).toEqual([]);
    } finally {
      await page.close();
    }
  }, 60_000);

  // BOS-1159: the pending-decision box is the owner's main action, so it stays above the conversation and the fold.
  it("a ticket waiting on the owner's decision: the box starts above the fold", async () => {
    const page = await open("review", { openCard: true });
    try {
      const m = await measure(page);
      if (scratch) await page.screenshot({ path: `${scratch}/bos-3845-open-card-1667x724.png` });
      expect(m.openCards, `the decision box must render; ${JSON.stringify(m)}`).not.toBeNull();
      expect(m.scrollY, `the page must stay at the top on load; ${JSON.stringify(m)}`).toBe(0);
      expect(m.openCards, `the decision box must start above the fold, not scrolled off the top; ${JSON.stringify(m)}`).toBeGreaterThanOrEqual(0);
      expect(m.openCards, `the decision box must start above the fold; ${JSON.stringify(m)}`).toBeLessThan(m.winH);
      expect(m.reply, `the decision box comes above the conversation; ${JSON.stringify(m)}`).toBeGreaterThan(m.openCards!);
    } finally {
      await page.close();
    }
  }, 60_000);

  // A long conversation must not push the reply box or the decision box down: both sit above the feed.
  it("a ticket with a long conversation: the reply box and decision box stay above it", async () => {
    const page = await open("review", { feed: true, openCard: true });
    try {
      const m = await measure(page);
      if (scratch) await page.screenshot({ path: `${scratch}/bos-3845-long-feed-1667x724.png` });
      expect(m.scrollY, `the page must stay at the top on load; ${JSON.stringify(m)}`).toBe(0);
      expect(m.reply, `the reply box must start above the fold, not scrolled off the top; ${JSON.stringify(m)}`).toBeGreaterThanOrEqual(0);
      expect(m.reply, `the reply box must start above the fold; ${JSON.stringify(m)}`).toBeLessThan(m.winH);
      expect(m.send, `the Send button must be on screen; ${JSON.stringify(m)}`).toBeLessThanOrEqual(m.winH);
      expect(m.openCards, `the decision box must stay above the fold, not scrolled off the top; ${JSON.stringify(m)}`).toBeGreaterThanOrEqual(0);
      expect(m.openCards, `the decision box must stay above the fold; ${JSON.stringify(m)}`).toBeLessThan(m.winH);
    } finally {
      await page.close();
    }
  }, 60_000);
});
