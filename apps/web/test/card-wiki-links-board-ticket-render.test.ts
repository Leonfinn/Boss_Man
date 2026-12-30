import { afterAll, describe, expect, it } from "vitest";
import { API, launch, openApp, startVite, stubApi, type Browser, type Server } from "./real-page";
import { contentEdgeProblems } from "./content-edge";

// BOS-4167: the same page links Decision cards show also open from the Board's "Your review" lane and from the
// ticket page's open-card box. This drives the real app (Vite + Chromium) with live states seeded on both screens:
//  - Your review: the "is done" report card (page written as [[slug]]) and an agent's question naming a page both
//    ways ([[slug]] and a written #/wiki/... address), plus the real BOS-3455 reference.
//  - Ticket page: the open-card box on a ticket waiting on those two decision cards, including a standalone BOS-3455.
// It checks each page link opens the page, no ticket link comes from inside a slug, and the Board card has no link
// nested inside another link. Screenshots at laptop (1550) and phone (380) widths land in BOSSMAN_SCRATCH.
// Skipped, not failed, where no browser or Vite is installed (the runner and CI have both).

const browser: Browser | null = await launch();
const server: Server | null = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const COMPANY = "c1";
const SLUG = "engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes";
const ARCH = "engineering/architecture/cock-ups-answer-3-dec-2026";
const now = Date.now();

const reportQuestion = `BOS-3455 "Where the 253 GB on the data disk goes" is done. The report: [Where the 253 GB goes](#/wiki/${COMPANY}/${SLUG}). Please read both pages before you answer so the whole plan and the notes are in front of you while you decide, and check the disk figures against the report.`;
const legacyQuestion = `BOS-3455 "Where the 253 GB on the data disk goes" is done. The report: "Where the 253 GB goes" (page ${SLUG}). Please read the report before you answer so the disk figures are in front of you.`;
const agentQuestion = `The plan is on [[${SLUG}]] and the notes are at #/wiki/${COMPANY}/${ARCH}. Shall I go ahead? Please read them both and check the figures against the latest report before you answer this card.`;

const boardTicket = (id: string, number: number, title: string, over: Record<string, unknown> = {}) => ({
  id,
  number,
  title,
  systemState: "review",
  outcome: null,
  assigneeAgentId: "a1",
  assignedToOwner: false,
  dueDate: null,
  blockedBy: [],
  branch: "bossman/t",
  risk: "low",
  size: 2,
  planFirst: false,
  plan: null,
  planApprovedAt: null,
  featureId: null,
  milestoneId: null,
  body: null,
  lastActivityAt: new Date(now - 600_000).toISOString(),
  waitingOnOwner: true,
  reviewStage: null,
  ...over,
});

const reportCard = boardTicket("t-report", 4167, "Where the 253 GB on the data disk goes", { ownerQuestion: reportQuestion, ownerQuestionId: "d-done" });
const legacyCard = boardTicket("t-old", 4169, "Older saved report card", { ownerQuestion: legacyQuestion, ownerQuestionId: "d-old" });
const agentCard = boardTicket("t-agent", 4168, "Plan the importer", { ownerQuestion: agentQuestion, ownerQuestionId: "d-agent" });
const referenced = boardTicket("t3455", 3455, "Where the 253 GB on the data disk goes", { systemState: "done", outcome: "completed", waitingOnOwner: false, ownerQuestion: null, ownerQuestionId: null });

const board = {
  project: { id: "p1", companyId: COMPANY, name: "Development" },
  workingAgents: 0,
  withoutTicket: [],
  doneTotal: 1,
  columns: [
    { id: "col-ready", name: "Ready", systemState: "ready", wipLimit: null, tickets: [] },
    { id: "col-progress", name: "In progress", systemState: "in_progress", wipLimit: null, tickets: [] },
    { id: "col-blocked", name: "Blocked", systemState: "blocked", wipLimit: null, tickets: [] },
    { id: "col-review", name: "Review", systemState: "review", wipLimit: null, tickets: [reportCard, legacyCard, agentCard] },
    { id: "col-done", name: "Done", systemState: "done", wipLimit: null, tickets: [referenced] },
  ],
};

const ticket = {
  id: "t-page",
  ref: "BOS-4167",
  title: "Wiki pages named on decision cards aren't links",
  number: 4167,
  systemState: "review",
  outcome: null,
  assigneeAgentId: "a1",
  assignee: "Parsley - Web Developer",
  assignedToOwner: false,
  dueDate: null,
  blockedBy: [],
  blockedUntil: null,
  blockedUntilReason: null,
  branch: "bossman/t",
  risk: "low",
  size: 2,
  planFirst: false,
  plan: null,
  planApprovedAt: null,
  featureId: null,
  milestoneId: null,
  body: "A ticket waiting on the owner's decision card.",
  lastActivityAt: new Date(now - 600_000).toISOString(),
  createdAt: new Date(now - 3_600_000).toISOString(),
  waitingOnOwner: true,
  reviewStage: null,
  projectId: "p1",
  project: "Development",
  companyId: COMPANY,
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
};

const ticketApi = {
  ...API,
  "/api/tickets/t-page": ticket,
  "/api/tickets/t-page/reviews": [],
  "/api/tickets/t-page/links": {
    waitsOn: [
      {
        dependencyId: "d1",
        kind: "decision",
        id: "d-done",
        title: reportQuestion,
        state: "open",
        open: true,
        link: "#/decisions/d-done",
        refs: { "BOS-3455": { ticketId: "t3455", ref: "BOS-3455", title: "Where the 253 GB on the data disk goes" } },
      },
      {
        dependencyId: "d3",
        kind: "decision",
        id: "d-old",
        title: legacyQuestion,
        state: "open",
        open: true,
        link: "#/decisions/d-old",
        refs: { "BOS-3455": { ticketId: "t3455", ref: "BOS-3455", title: "Where the 253 GB on the data disk goes" } },
      },
      { dependencyId: "d2", kind: "decision", id: "d-agent", title: agentQuestion, state: "open", open: true, link: "#/decisions/d-agent" },
    ],
    blocks: [],
  },
  "/api/tickets/t-page/record": { runs: { total: 0, errored: 0 }, spendMicros: 0, capMicros: null, lastCheck: null },
  "/api/tickets/t-page/checks": { checks: [] },
  "/api/tickets/t-page/state-history": { state: "review", complete: true, transitions: [] },
  "/api/tickets/t-page/artifacts": [],
  "/api/tickets/t-page/images": [],
  "/api/tickets/t-page/messages": { items: [], hasMore: false, live: null },
  "/api/tickets/t-page/runs": [],
  "/api/companies/c1/start-block": { items: [], noFunding: [] },
  "/api/companies/c1/objectives": [],
};

const SIZES = [
  { name: "laptop-1550", width: 1550, height: 1000, hasTouch: false },
  { name: "phone-380", width: 380, height: 844, hasTouch: true },
];

const read = (root: string) => {
  const boxes = [...document.querySelectorAll(root)];
  const links = boxes.flatMap((box) =>
    [...box.querySelectorAll("a")].map((a) => {
      const r = a.getBoundingClientRect();
      return { href: a.getAttribute("href") ?? "", text: (a as HTMLElement).innerText, visible: r.width > 0 && r.height > 0 };
    }),
  );
  return {
    links,
    nested: document.querySelectorAll("a a").length,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

describe.skipIf(!browser || !server)("BOS-4167 page links on the Board's Your review lane and the ticket page", () => {
  for (const s of SIZES) {
    it(`${s.name}: Your review cards link their pages, with no link inside a link and no ticket from a slug`, async () => {
      const page = await openApp(browser!, server!, {
        width: s.width,
        height: s.height,
        pixelRatio: 2,
        hasTouch: s.hasTouch,
        hash: "#board/p1",
        api: { "/api/projects/p1/board": board },
      });
      try {
        await page.waitForSelector("a[href^='#/wiki/']", { timeout: 30_000 });
        // A clamped card's hover tooltip shows the card's words, never raw Markdown or a page address (BOS-4167).
        const tooltips = (await page.evaluate(() =>
          [...document.querySelectorAll("article.ticket.mine .note")].map((el) => el.getAttribute("title")),
        )) as Array<string | null>;
        expect(tooltips.every((t) => typeof t === "string" && t.length > 0), JSON.stringify(tooltips)).toBe(true);
        expect(tooltips[0]).toContain("Where the 253 GB");
        for (const tip of tooltips) {
          expect(tip).not.toContain("](#/wiki/");
          expect(tip).not.toContain("[[");
          expect(tip).not.toContain("]]");
        }
        // The cards start clamped when their note is long; open them so a screenshot shows the whole note and its links.
        for (const label of ["Show all of BOS-4167", "Show all of BOS-4169", "Show all of BOS-4168"]) {
          const button = page.getByRole("button", { name: label }).first();
          if (await button.count()) await button.click();
        }
        const got = (await page.evaluate(read, "article.ticket.mine .note")) as { links: Array<{ href: string; text: string; visible: boolean }>; nested: number; overflow: number };
        const hrefs = got.links.map((l) => l.href);
        expect(hrefs).toContain(`#/wiki/${COMPANY}/${SLUG}`);
        expect(got.links.find((l) => l.text === `(page ${SLUG})`)?.href).toBe(`#/wiki/${COMPANY}/${SLUG}`);
        expect(hrefs, JSON.stringify(got.links)).toContain(`#/wiki/${COMPANY}/${ARCH}`);
        // The one ticket link is the real BOS-3455 reference; no ticket link is built from the "bos-3455" in the slug.
        expect(new Set(hrefs.filter((h) => h.startsWith("#/tickets/")))).toEqual(new Set(["#/tickets/t3455"]));
        expect(got.nested).toBe(0);
        for (const l of got.links.filter((x) => x.href.startsWith("#/wiki/"))) expect(l.visible, l.href).toBe(true);
        expect(got.overflow).toBeLessThanOrEqual(1);
        const edges = await page.evaluate(contentEdgeProblems, { boxSelector: "article.ticket.mine" });
        expect(edges, JSON.stringify(edges)).toEqual([]);
        const dir = process.env.BOSSMAN_SCRATCH;
        if (dir) await page.screenshot({ path: `${dir}/bos-4167-board-${s.name}.png`, fullPage: true });
      } finally {
        await page.close();
      }
    }, 60_000);

    it(`${s.name}: the ticket page's open-card box links its pages and has no ticket link from a slug`, async () => {
      const page = await browser!.newPage({ viewport: { width: s.width, height: s.height }, deviceScaleFactor: 2, hasTouch: s.hasTouch, isMobile: s.hasTouch });
      try {
        await stubApi(page, ticketApi);
        await page.goto(`${server!.resolvedUrls.local[0]}#/tickets/t-page`, { waitUntil: "domcontentloaded", timeout: 60_000 });
        await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
        await page.waitForSelector("[data-testid='ticket-open-cards'] a[href^='#/wiki/']", { timeout: 30_000 });
        const got = (await page.evaluate(read, "[data-testid='ticket-open-cards']")) as { links: Array<{ href: string; text: string; visible: boolean }>; nested: number; overflow: number };
        const hrefs = got.links.map((l) => l.href);
        expect(hrefs).toContain(`#/wiki/${COMPANY}/${SLUG}`);
        expect(got.links.find((l) => l.text === `(page ${SLUG})`)?.href).toBe(`#/wiki/${COMPANY}/${SLUG}`);
        expect(hrefs, JSON.stringify(got.links)).toContain(`#/wiki/${COMPANY}/${ARCH}`);
        // A standalone BOS-3455 links its ticket; the "bos-3455" inside the page address never becomes another ticket link.
        expect(new Set(hrefs.filter((h) => h.startsWith("#/tickets/")))).toEqual(new Set(["#/tickets/t3455"]));
        expect(got.nested).toBe(0);
        for (const l of got.links.filter((x) => x.href.startsWith("#/wiki/"))) expect(l.visible, l.href).toBe(true);
        expect(got.overflow).toBeLessThanOrEqual(1);
        const edges = await page.evaluate(contentEdgeProblems, { boxSelector: "[data-testid='ticket-open-cards']" });
        expect(edges, JSON.stringify(edges)).toEqual([]);
        const dir = process.env.BOSSMAN_SCRATCH;
        if (dir) await page.screenshot({ path: `${dir}/bos-4167-ticket-${s.name}.png`, fullPage: true });
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
