import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Page } from "./real-page";

// BOS-3891: the .table-wrap boxes on Runs, Agents, Funding, Secrets, Engagements and Features scroll sideways on a
// phone, so a keyboard user must be able to focus them (axe: scrollable-region-focusable). Part 1 reads each page's
// source and requires every .table-wrap to carry tabIndex, role="region" and a name. Part 2 mounts each REAL page
// (Vite, the real styles.css, seeded /api answers with long unbreakable cells) in Chromium at 390 px and checks every
// .table-wrap that really overflows sideways is a named region, Tab reaches it, the ring is drawn and ArrowRight
// scrolls it. axe-core is not installed here, so the rule is checked by hand: scrollWidth > clientWidth, focusable,
// named (axe's scrollable-region-focusable asks for exactly that). Skipped, not failed, where no browser is installed.

const here = (p: string) => new URL(p, import.meta.url);

// Every page that had tables when BOS-3891 added the keyboard reach. A page may have any number of table blocks: this
// list only says which pages are checked and what each one's first block is called (the browser part below needs it),
// so a new Funding fold (BOS-4144) adds a block without failing here — the rule is checked on whatever blocks exist.
const PAGES = ["Runs", "Agents", "Funding", "Secrets", "Engagements", "Features"];

describe("every .table-wrap on the six pages is a named, focusable region", () => {
  for (const page of PAGES) {
    it(page, () => {
      const src = readFileSync(here(`../src/pages/${page}.tsx`), "utf8");
      const tags = src.match(/<div className="table-wrap"[^>]*>/g) ?? [];
      // Each page must have at least one table block (0 would make the rule below vacuous).
      expect(tags.length, `${page} has a .table-wrap`).toBeGreaterThan(0);
      for (const tag of tags) {
        expect(tag).toContain("tabIndex={0}");
        expect(tag).toContain('role="region"');
        expect(tag).toMatch(/aria-label=("[^"]+"|\{[^}]+\})/);
      }
      // No block may be written without the className the regex looks for (e.g. className={'table-wrap'}).
      expect(src.match(/className="table-wrap"/g)?.length).toBe(tags.length);
    });
  }
});

const browser = await launch({ scrollbars: true });
const server = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const LONG = "Unbreakable-name-that-does-not-wrap-".repeat(3);
const iso = new Date().toISOString();
const agent = (id: string, name: string) => ({ id, name, role: "worker", status: "idle", agentKind: "claude", companyId: "c1", model: "opus", fundingSourceId: null, paused: false, starred: false, duty: "Builds", instructions: "", funding: null, fundingKind: null, retiredAt: null, current: null, openTickets: 0, pa: null, month: { costMicros: 1000, runs: 1, tokens: 10 } });
const run = (id: string, finished: boolean) => ({ id, companyId: "c1", agent: LONG, agentId: "a1", ticketId: "t1", ticket: LONG, model: "claude-opus-5-5-20261201", startedAt: iso, endedAt: finished ? iso : null, outcome: finished ? "done" : null, costMicros: 1234, purpose: "work", reason: "assigned", runTicketRef: "BOS-1", inputTokens: 1000, outputTokens: 2000, account: LONG });
const reasonRows = [{ reason: "assigned", runs: 40, costMicros: 5000000, share: 0.5 }];
const wake = { id: "w1", agentId: "a1", agent: LONG, ticketId: "t1", ticket: LONG, ticketRef: "BOS-1", reason: "assigned", status: "queued", statusReason: null, notBefore: null, createdAt: iso };
const engagement = { id: "e1", title: LONG, status: "in_progress", requester: LONG, provider: LONG, budgetCapUsd: 20, stateSince: iso, summary: null };
const feature = { id: "f1", companyId: "c1", areaId: null, parentId: null, title: LONG, description: "A feature", status: "in_progress", effort: 3, driverScores: {}, milestoneId: null, objectiveId: null, horizon: null, rank: null, portalVisible: false, keepOffPortal: false, publicSummary: null, publicTitle: null, showPublicly: false, createdAt: iso, updatedAt: iso, releasedAt: null, demand: 3, insightCount: 0, customerCount: 0, value: 2.4, demandPart: 0, priority: 2.4, lastMovedAt: null, tickets: { total: 1, done: 0, items: [{ id: "t1", title: "Task", state: "backlog", outcome: null, assignee: null }] } };

const company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, ticketPrefix: "BOS", nextTicketNumber: 12, agents: [agent("a1", "Bramble")], projects: [] };
const api: Record<string, unknown> = {
  ...API,
  "/api/companies": [company],
  "/api/health": { role: "leader", version: "1.2.0", commit: "aaaaaaaaaaaa", colour: null, startedAt: iso },
  "/api/bluegreen": { enabled: false },
  "/api/self-deploy": { enabled: false },
  "/api/kill-switch": { paused: false },
  "/api/runner-report": { live: [], update: null },
  "/api/release-watch": { active: false },
  "/api/devices": [],
  "/api/funding-sources": [],
  "/api/companies/c1/funding-sources": [],
  "/api/companies/c1/projects": [],
  "/api/companies/c1/grants": [],
  "/api/companies/c1/deploy-targets": [],
  "/api/notifications/unseen": { count: 0 },
  "/api/runs": [run("r1", false)],
  "/api/runs/recent": [run("r2", true)],
  "/api/runs/reasons": reasonRows,
  "/api/companies/c1/wakes/waiting": [wake],
  "/api/companies/c1/agents": [agent("a1", LONG)],
  "/api/companies/c1/agent-records": { agents: [{ agentId: "a1", name: LONG, finished: 12, runs: 30, failedRuns: 2, passedFirstTime: 9, sendBacks: 3, medianMergeMs: 3600000, costPerFinishedMicros: 2500000 }] },
  "/api/companies/c1/models": { runner: {}, api: [] },
  "/api/agent-templates": { templates: [] },
  "/api/budgets": [{ policy: { id: "b1", scopeKind: "company", scopeId: "c1", windowKind: "calendar_month", limitMicros: 50000000, onLimit: "pause" }, status: { usedMicros: 1000000, limitMicros: 50000000, fractionUsed: 0.02, state: "ok", unpriced: { runs: 4, models: [LONG] } } }],
  "/api/secrets": [{ id: "s1", name: LONG, kind: "generic", hint: null, version: 1, createdAt: iso, updatedAt: iso, expiresAt: null }],
  "/api/secrets/s1/grants": [],
  "/api/secrets/s1/access-log": { entries: [{ id: "l1", at: iso, company: LONG, runId: "r1", purpose: "run" }], summary: { total: 1, byCompany: [{ company: "Boss Man Co", reads: 1 }], byPurpose: { run: 1, deploy: 0, merge: 0, other: 0 }, perDay: Array(30).fill(0) } },
  "/api/engagements": [engagement],
  "/api/engagements/e1": { ...engagement, scope: "Do it", deliverables: null, acceptanceCriteria: [], spentUsd: 1, tickets: [{ id: "t1", ref: "BOS-1", title: LONG, state: "done", assignee: LONG, spentUsd: 1 }], counterTerms: null, delivery: null, thread: [] },
  "/api/companies/c1/features": { settings: { demandWeight: 1, ceoTriage: false }, drivers: [], maxDemand: 5, features: [feature] },
  "/api/companies/c1/feedback-settings": { demandWeight: 1, ceoTriage: false, portalEnabled: true, portalToken: null, portalTitle: null, portalIntro: null, hasLogo: false, drivers: [], areas: [] },
};

// Each case: the page's hash, how wide, the names of the wrappers that must show up, and (where the last wrapper only
// renders after a request) the `ready` endpoint whose answer that wrapper waits on. "Features" is checked at 660 px,
// just over the 640 px line where the page swaps its table for cards: on a real phone it has no table to scroll.
//
// BOS-4340: each page is a lazy-loaded chunk and Vite transforms it on first visit, so on a busy machine
// `goto(..., networkidle)` can return while the page is still blank (both 16 Dec failures, and the local squeeze
// that reproduced it, showed this: "Wrappers on the page:" was empty). The waiting clock below therefore starts only
// once the page has mounted and drawn its data — we wait for the request the last wrapper needs (`ready`) first — and
// the per-wrapper wait that follows still catches a real regression (a wrapper that is never drawn, or drawn nameless).
const CASES: Array<{ page: string; hash: string; width: number; names: string[]; open?: string; ready?: string }> = [
  // The reasons table only renders after /api/runs/reasons answers (`{reasons.data ? <ReasonSummary/> : null}` in Runs.tsx).
  { page: "Runs", hash: "#/runs", width: 390, names: ["Runs in progress", "Finished runs", "Waiting run starts", "Why runs started, last 7 days"], open: "details > summary", ready: "/api/runs/reasons" },
  { page: "Agents", hash: "#/agents?recordSort=name", width: 390, names: ["Team record"] },
  { page: "Funding", hash: "#/settings/c1/funding", width: 390, names: ["Caps for companies"] },
  { page: "Secrets", hash: "#/settings/c1/secrets", width: 390, names: ["Recent use of secrets"], open: ".secret-head" },
  { page: "Engagements", hash: "#/engagements", width: 390, names: ["Engagements"] },
  { page: "Engagement", hash: "#/engagements/e1", width: 390, names: ["Tickets in this engagement"] },
  { page: "Features", hash: "#/features/c1", width: 660, names: ["Features"] },
];

describe.skipIf(!browser || !server)("the real pages' sideways-scrolling .table-wrap work from the keyboard", () => {
  for (const c of CASES) {
    it(`${c.page} at ${c.width} px: each overflowing wrapper is named, focusable, reached by Tab and scrolls`, async () => {
      const page = (await browser!.newPage({ viewport: { width: c.width, height: 900 } })) as Page;
      try {
        const errors: string[] = [];
        let loads = 0;
        page.on("pageerror", (e: Error) => errors.push(e.message));
        page.on("load", () => loads++);
        await stubApi(page, api);
        // Register the wait for the request the page needs BEFORE navigating: networkidle can return while the lazy
        // chunk is still blank, and the request may not have started yet. This is the event, not a fixed sleep: the
        // wrapper's table cannot render until this answer is in. What it still catches is the whole chain the page
        // owes — the chunk loading, the component mounting and the request answering — within the 30 s budget.
        const ready = c.ready ? page.waitForResponse((r: any) => new URL(r.url()).pathname === c.ready, { timeout: 25_000 }) : null;
        await page.goto(`${server!.resolvedUrls.local[0]}${c.hash}`, { waitUntil: "networkidle" });
        if (ready) await ready;
        if (c.open) {
          // Open every closed <details> / the first secret, so the table inside is drawn. The page may not have drawn
          // the control yet on a slow machine, so open again until it is there; each try only opens what is still closed.
          // Keep going until EVERY named wrapper is drawn, not just the last: a reload or remount after the first open
          // (a lazy page chunk, Vite's cold start) closes the <details> again, and on GitHub that left "Why runs
          // started" shut for good after the loop had already stopped (BOS-3536, run 48568397320).
          const deadline = Date.now() + 30_000;
          let opened = false;
          while (!opened && Date.now() < deadline) {
            await page.evaluate((sel: string) => {
              if (sel === "details > summary") document.querySelectorAll("details:not([open]) > summary").forEach((s) => (s as HTMLElement).click());
              else {
                const b = document.querySelector(sel) as HTMLElement | null;
                if (b && b.getAttribute("aria-expanded") !== "true") b.click();
              }
            }, c.open);
            opened = await page.evaluate((ns: string[]) => ns.every((n) => !!document.querySelector(`.table-wrap[aria-label="${n}"]`)), c.names);
            if (!opened) await page.waitForTimeout(250);
          }
        }
        for (const name of c.names) {
          try {
            await page.waitForFunction((n: string) => Array.from(document.querySelectorAll(".table-wrap")).some((w) => w.getAttribute("aria-label") === n), name, { timeout: 15_000 });
          } catch (e) {
            // Say what the page did show, so a failure is not just "timed out".
            const shown = await page.evaluate(() => document.body.innerText.slice(0, 600));
            // Which wrappers were drawn, how many <details> are still shut and how often the page loaded say whether it
            // reloaded, remounted or never fetched its data; the visible text alone is cut before the part that shows it.
            const drawn = await page.evaluate(() => ({ wraps: Array.from(document.querySelectorAll(".table-wrap")).map((w) => w.getAttribute("aria-label")), shut: document.querySelectorAll("details:not([open])").length }));
            throw new Error(`${name} never appeared on ${c.hash}: ${(e as Error).message.split("\n")[0]}. Drawn: ${JSON.stringify(drawn.wraps)}; closed details: ${drawn.shut}; page loads: ${loads}. The page showed: ${shown} | console: ${errors.join(" | ").slice(0, 600)}`);
          }
        }
        const wraps: Array<{ name: string | null; role: string | null; tab: string | null; overflows: boolean }> = await page.evaluate(() =>
          Array.from(document.querySelectorAll(".table-wrap")).map((w) => ({ name: w.getAttribute("aria-label"), role: w.getAttribute("role"), tab: w.getAttribute("tabindex"), overflows: w.scrollWidth > w.clientWidth })),
        );
        // The rule: every wrapper on the page that scrolls sideways is focusable, a region and named.
        for (const w of wraps.filter((x) => x.overflows)) {
          expect(w.tab).toBe("0");
          expect(w.role).toBe("region");
          expect(w.name).toBeTruthy();
        }
        // The seeded rows are wide enough that each table this page draws really overflows (so the rule above is not vacuous).
        for (const name of c.names) {
          const w = wraps.find((x) => x.name === name);
          expect(w, `${name} on the page`).toBeTruthy();
          expect(w!.overflows, `${name} overflows at ${c.width} px`).toBe(true);
        }
        // One wrapper per page: Tab to it, see the ring, scroll it with ArrowRight.
        const name = c.names[0];
        await page.evaluate((n: string) => (document.querySelector(`.table-wrap[aria-label="${n}"]`) as HTMLElement).focus(), name);
        const state = await page.evaluate(() => {
          const w = document.activeElement as HTMLElement;
          const cs = getComputedStyle(w);
          return { isWrap: w.classList.contains("table-wrap"), outline: cs.outlineStyle, width: parseFloat(cs.outlineWidth) };
        });
        expect(state.isWrap).toBe(true);
        expect(state.outline).not.toBe("none");
        expect(state.width).toBeGreaterThan(0);
        // Real Tab reaches it: walk forward from the page start until a .table-wrap is the active element.
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        let reached = false;
        for (let i = 0; i < 400 && !reached; i++) {
          await page.keyboard.press("Tab");
          reached = await page.evaluate((n: string) => (document.activeElement as HTMLElement | null)?.getAttribute("aria-label") === n, name);
        }
        expect(reached, `Tab reaches ${name}`).toBe(true);
        await page.keyboard.press("ArrowRight");
        // Scrolling is smooth or instant depending on the browser: wait for the position to move, with a deadline.
        const deadline = Date.now() + 5000;
        let left = 0;
        while (Date.now() < deadline) {
          left = await page.evaluate(() => (document.activeElement as HTMLElement).scrollLeft);
          if (left > 0) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(left).toBeGreaterThan(0);
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
