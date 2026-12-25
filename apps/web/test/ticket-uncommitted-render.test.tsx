import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { UncommittedFiles } from "@boss-man/shared";
import { API, launch, startVite, stubApi } from "./real-page";
import { contentEdgeProblems } from "./content-edge";

// BOS-4619: the ticket page's Changes view shows the same diff the review tool does, including files from the ticket's
// working copy that aren't on its branch. This mounts the real ticket page (Vite in-process, real styles.css) in headless
// Chromium at the owner's two recorded screens and a 390 px phone, opens Changes, and checks from geometry that the
// warning sits at the top of the diff, names every file, stays inside the card with its text inside the padding, and
// never runs the page sideways. It loops every wording the notice has (uncommitted, foreign, unclear undo/behind, both)
// at the narrowest width with long file names. Skipped, not failed, where no browser or Vite is installed.

const styles = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

const browser = await launch();
const server = browser ? await startVite() : null;
const can = !!(browser && server);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;

const agent = { id: "a1", name: "Penfold", role: "engineer", status: "idle", agentKind: "developer", companyId: "c1", model: null, fundingSourceId: null, paused: false, starred: false, duty: null };
const company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, ticketPrefix: "BOS", standingRules: "", agents: [agent] };
const ticket = {
  id: "t1", ref: "BOS-1", title: "Keep the rate limiter honest", number: 1, systemState: "review", outcome: null, assigneeAgentId: "a1", assignee: "Penfold", assignedToOwner: false,
  dueDate: null, blockedBy: [], blockedUntil: null, blockedUntilReason: null, branch: "bossman/fix-rate-limit", risk: "low", size: 2, planFirst: false, plan: null, planApprovedAt: null,
  featureId: null, milestoneId: null, body: "A short description of the work.", lastActivityAt: new Date(Date.now() - 3_600_000).toISOString(), createdAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
  waitingOnOwner: false, reviewStage: "awaiting_review", projectId: "p1", project: "Development", companyId: "c1", repoUrl: "https://github.com/example/example.git", defaultBranch: "main",
  mergeCommit: null, landing: "merge", verifyCommand: null, ownerSignoff: false, pullRequestUrl: null, pullRequestNumber: null, pullRequestNote: null, watcherAgentId: null,
  watchEveryMinutes: null, watchedAt: null, monitorAt: null, monitorNote: null, monitorAttempts: 0, monitorMax: 0, acceptanceCriteria: [], ownerSetup: null, noCode: false, urgent: false, stateNote: null,
};

const LONG = "src/features/rate-limiting/middlewares/a-very-long-file-name-that-cannot-break-easily.ts";
const variants: Array<{ name: string; uncommitted: UncommittedFiles; expect: RegExp[]; absent?: RegExp[] }> = [
  { name: "files", uncommitted: { files: [LONG, "notes/todo.md"] }, expect: [/uncommitted changes/, /commits or removes them/] },
  { name: "foreign", uncommitted: { files: [], foreign: ["src/other-ticket-work.ts", LONG] }, expect: [/newer commits on the branch, not this ticket/], absent: [/commit or remove/, /commits or removes/] },
  { name: "overlap", uncommitted: { files: [LONG], foreign: [LONG] }, expect: [/differ from its branch/], absent: [/commit or remove/, /commits or removes/] },
  { name: "files-and-foreign", uncommitted: { files: [LONG], foreign: ["src/other-ticket-work.ts"] }, expect: [/older commit than its branch/, /don't commit them/] },
];

const makeApi = (uncommitted: UncommittedFiles | undefined) => ({
  ...API,
  "/api/companies": [company],
  "/api/tickets/t1": ticket,
  "/api/tickets/t1/reviews": [],
  "/api/tickets/t1/links": { waitsOn: [], blocks: [] },
  "/api/tickets/t1/record": { runs: { total: 0, errored: 0 }, spendMicros: 0, capMicros: null, lastCheck: null },
  "/api/tickets/t1/checks": { checks: [] },
  "/api/tickets/t1/state-history": { state: "review", complete: true, transitions: [] },
  "/api/tickets/t1/artifacts": [],
  "/api/tickets/t1/images": [],
  "/api/tickets/t1/messages": { items: [], hasMore: false, live: null },
  "/api/tickets/t1/runs": [],
  "/api/companies/c1/start-block": { items: [], noFunding: [] },
  "/api/companies/c1/objectives": [],
  "/api/tickets/t1/diff": {
    baseCommit: "a".repeat(40), head: "b".repeat(40), commits: [{ sha: "b".repeat(40), subject: "Add the rate limiter" }],
    files: [{ path: LONG, added: 12, removed: 2 }], diff: `diff --git a/${LONG} b/${LONG}\n+export const limit = 10;\n`, truncated: false,
    ...(uncommitted ? { uncommitted } : {}),
  },
});

const devices = [
  { name: "brave-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "safari-1550x1611", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

async function openChanges(d: (typeof devices)[number], uncommitted: UncommittedFiles | undefined) {
  const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
  await stubApi(page, makeApi(uncommitted));
  await page.goto(`${server!.resolvedUrls.local[0]}#/tickets/t1`, { waitUntil: "networkidle" });
  await page.waitForSelector(".activity .activity-compose textarea", { timeout: 15_000 });
  await page.evaluate(() => {
    const row = [...document.querySelectorAll("details.detail-row")].find((r) => r.querySelector("summary .detail-title")?.textContent?.trim() === "Changes") as HTMLElement | undefined;
    if (!row) throw new Error("the Changes row is missing");
    (row.querySelector("summary") as HTMLElement).click();
  });
  await page.locator('button:has-text("All changes")').waitFor({ timeout: 15_000 });
  await page.locator('button:has-text("All changes")').click();
  await page.waitForSelector(".diff", { timeout: 15_000 });
  return page;
}

const read = () =>
  (() => {
    const notice = document.querySelector('[data-testid="diff-uncommitted"]') as HTMLElement | null;
    const wrap = notice?.closest("details.detail-row") as HTMLElement | null;
    const below = notice?.nextElementSibling as HTMLElement | null;
    const n = notice?.getBoundingClientRect();
    const w = wrap?.getBoundingClientRect();
    const b = below?.getBoundingClientRect();
    return {
      text: (notice?.innerText ?? "").replace(/\s+/g, " ").trim(),
      inside: !!(n && w && n.width > 0 && n.height > 0 && n.left >= w.left - 0.5 && n.right <= w.right + 0.5),
      aboveSummary: !!(n && b && n.bottom <= b.top + 0.5),
      overflow: notice ? notice.scrollWidth - notice.clientWidth : 0,
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      height: n?.height ?? 0,
    };
  })();

describe.skipIf(!can)("ticket page Changes view marks uncommitted files (BOS-4619)", () => {
  it("is styled by the real stylesheet", () => {
    expect(styles).toMatch(/\.banner\s*\{/);
  });

  for (const d of devices) {
    it(`${d.name}: a clean folder (or an older runner with no list) shows no warning`, async () => {
      const page = await openChanges(d, { files: [] });
      try {
        expect(await page.locator('[data-testid="diff-uncommitted"]').count()).toBe(0);
        expect(await page.locator(".diff").count()).toBe(1);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
        if (scratch) await page.screenshot({ path: path.join(scratch, `bos4619-clean-${d.name}.png`), fullPage: false });
      } finally {
        await page.close();
      }
    }, 60_000);

    it(`${d.name}: uncommitted files are named at the top of the diff and fit the Changes card`, async () => {
      const page = await openChanges(d, variants[0]!.uncommitted);
      try {
        const got = await page.evaluate(read);
        expect(got.height).toBeGreaterThan(0);
        expect(got.inside).toBe(true);
        expect(got.aboveSummary).toBe(true);
        expect(got.overflow).toBeLessThanOrEqual(1);
        expect(got.pageOverflow).toBeLessThanOrEqual(1);
        expect(got.text).toContain(LONG);
        expect(got.text).toContain('"notes/todo.md"');
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: '[data-testid="diff-uncommitted"]' })).toEqual([]);
        if (scratch) await page.screenshot({ path: path.join(scratch, `bos4619-warning-${d.name}.png`), fullPage: false });
      } finally {
        await page.close();
      }
    }, 60_000);
  }

  for (const v of variants) {
    it(`phone-390: the ${v.name} wording stays inside its box with long file names`, async () => {
      const d = devices[2]!;
      const page = await openChanges(d, v.uncommitted);
      try {
        const got = await page.evaluate(read);
        expect(got.height).toBeGreaterThan(0);
        expect(got.inside).toBe(true);
        expect(got.aboveSummary).toBe(true);
        expect(got.overflow).toBeLessThanOrEqual(1);
        expect(got.pageOverflow).toBeLessThanOrEqual(1);
        for (const re of v.expect) expect(got.text).toMatch(re);
        for (const re of v.absent ?? []) expect(got.text).not.toMatch(re);
        if (v.name !== "files") {
          expect(got.text).toContain(LONG);
          expect(await page.evaluate(contentEdgeProblems, { boxSelector: '[data-testid="diff-uncommitted"]' })).toEqual([]);
        }
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
