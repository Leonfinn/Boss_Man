import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

// BOS-3944: the Merge queue page has one search box at the top that filters whichever tab is open (Merges, Quick checks)
// as the owner types: ticket reference ("BOS-3379" or "3379"), any word of the title, or the agent's name. This mounts
// the real page in Chromium (playwright, through ./real-page, which loads the app and its styles.css over Vite) at the
// owner's screens, types in the box, and checks the rows it keeps, that the tab counts stay the unfiltered totals
// (BOS-1800), that each section says "x of y" while a filter is on, and that the box fits the window (geometry:
// boundingBox, scrollWidth against the viewport). With BOSSMAN_SCRATCH set it saves before and after screenshots.
// Skipped, not failed, where no browser or Vite is installed.

const browser = await launch();
const server = browser ? await startVite() : null;
const can = !!(browser && server);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const out = process.env.BOSSMAN_SCRATCH;

const base = { stuck: false, risk: "low", urgent: false, failedCheck: false, actor: "system" as const, decisionId: null, minutes: 4 };
const waiting = [
  { ...base, ticketId: "t1", ref: "BOS-3401", title: "Fix the ticket page layout", state: "waiting_for_slot" as const, label: "next in line for a check", next: null },
  { ...base, ticketId: "t2", ref: "BOS-3410", title: "Search box on the runs page", state: "waiting_for_slot" as const, label: "next in line for a check", next: null },
  { ...base, ticketId: "t3", ref: "BOS-3379", title: "Search the merge queue", state: "waiting_for_slot" as const, label: "next in line for a check", next: null },
];
const mergeQueue = {
  companyId: "c1",
  slots: 2,
  running: [{ ticketId: "r1", ref: "BOS-3420", title: "Running merge for the quiet ticket", phase: "checking", startedAt: new Date().toISOString(), startedBy: "George - Developer", minutes: 3, what: "merge_check", slot: 1, overLimit: false }],
  waiting,
  recent: [],
  waitingCount: waiting.length,
  lineCount: waiting.length + 1,
};
const checkRows = [
  { id: "c1", ticketId: "q1", ref: "BOS-3430", title: "Quick check for the search work", kind: "quick" as const, requestedBy: "George - Developer", state: "waiting" as const, position: 1, minutes: 2, fixesMain: false, why: null, heldBy: null, heldByMain: false },
  { id: "c2", ticketId: "q2", ref: "BOS-3431", title: "Quick check for the layout work", kind: "quick" as const, requestedBy: "Zippy - Developer", state: "waiting" as const, position: 2, minutes: 1, fixesMain: false, why: null, heldBy: null, heldByMain: false },
  { id: "c3", ticketId: "q3", ref: "BOS-3432", title: "A merge check, on the other tab", kind: "merge" as const, requestedBy: "the merge gate", state: "running" as const, position: null, minutes: 1, fixesMain: false, why: null, heldBy: null, heldByMain: false },
];
const checkQueue = { slots: 2, running: 1, rows: checkRows, finished: [] };

const api = { ...API, "/api/companies/c1/merge-queue": mergeQueue, "/api/companies/c1/check-queue": checkQueue };

const PROFILES = [
  { name: "phone-390", width: 390, height: 800, touch: true, ratio: 2 },
  { name: "brave-1667", width: 1667, height: 724, touch: true, ratio: 1 },
  { name: "safari-1550", width: 1550, height: 1000, touch: false, ratio: 1 },
];

const waitTitles = async (page: any) => page.evaluate(() => [...document.querySelectorAll("#mq-panel-merges [data-waiting-list] article.mq-item")].map((a: Element) => a.textContent ?? ""));

describe.skipIf(!can)("Merge queue search box (BOS-3944, real page)", () => {
  for (const p of PROFILES) {
    it(`${p.name}: filters rows as you type, keeps the counts, says "x of y", fits the window`, async () => {
      const page = await browser!.newPage({ viewport: { width: p.width, height: p.height }, deviceScaleFactor: p.ratio, hasTouch: p.touch, isMobile: p.touch });
      try {
        await stubApi(page, api);
        await page.goto(`${server!.resolvedUrls.local[0]}#merge-queue/c1`, { waitUntil: "networkidle" });
        const box = page.locator("[data-merge-queue-search]");
        await box.waitFor({ timeout: 15_000 });
        await page.getByText("Search the merge queue").first().waitFor({ timeout: 15_000 });

        const boxBox = await box.boundingBox();
        expect(boxBox!.x).toBeGreaterThanOrEqual(0);
        expect(boxBox!.x + boxBox!.width).toBeLessThanOrEqual(p.width);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

        // Before: every waiting row shows.
        let titles = await waitTitles(page);
        expect(titles).toHaveLength(3);
        if (out) {
          mkdirSync(out, { recursive: true });
          await page.locator("#mq-panel-merges").screenshot({ path: path.join(out, `merge-queue-search-before-${p.name}.png`) });
        }

        // A bare number matches the reference. 3379 is third in line, so it keeps its real place (3 waiting + 1 running = 4),
        // not "1" as if it were first in the filtered list (Rex's review: the place in line must not be renumbered).
        await box.fill("3379");
        titles = await waitTitles(page);
        expect(titles).toHaveLength(1);
        expect(titles[0]).toContain("BOS-3379");
        const place3379 = await page.evaluate(() => {
          const row = [...document.querySelectorAll("#mq-panel-merges [data-waiting-list] article.mq-item")].find((a) => (a.textContent ?? "").includes("BOS-3379"));
          return row?.querySelector(".mq-pos")?.textContent ?? null;
        });
        expect(place3379).toBe("4");
        // The section says "1 of 3", and the tab count reads "x of y" too while the search is on.
        expect(await page.getByText("1 of 3").count()).toBeGreaterThanOrEqual(1);
        const mergesTabCount = await page.locator("#mq-tab-merges .tab-count").textContent();
        expect(mergesTabCount).toBe("1 of 4");

        // Clearing the box shows every row again.
        await box.fill("");
        await page.waitForFunction(() => document.querySelectorAll("#mq-panel-merges [data-waiting-list] article.mq-item").length === 3, undefined, { timeout: 10_000 });
        titles = await waitTitles(page);
        expect(titles).toHaveLength(3);

        // A title word, case-insensitive, matches every row with it.
        await box.fill("SEARCH");
        titles = await waitTitles(page);
        expect(titles).toHaveLength(2);

        // An agent's name matches the running row.
        await box.fill("george");
        expect(await page.getByText("Running merge for the quiet ticket").count()).toBe(1);
        if (out) await page.locator("#mq-panel-merges").screenshot({ path: path.join(out, `merge-queue-search-after-${p.name}.png`) });

        // Nothing matches: a plain line with a way to clear it, and the tab counts keep the full totals in "x of y".
        await box.fill("zzz-no-such-thing");
        await page.getByText("Nothing here matches your search.").first().waitFor();
        expect(await page.locator("#mq-tab-merges .tab-count").textContent()).toBe("0 of 4");
        expect(await page.locator("#mq-tab-checks .tab-count").textContent()).toBe("0 of 2");

        // The search is kept in the address and follows to the other tab. The address is written on the change
        // event, so wait for it rather than reading it the instant the keystroke lands (a fix for a flake).
        await box.fill("george");
        await page.waitForFunction(() => location.hash.includes("q=george"), undefined, { timeout: 10_000 });
        expect(page.url()).toContain("q=george");
        await page.getByRole("tab", { name: /Quick checks/ }).click();
        await page.locator("#mq-panel-checks").waitFor();
        expect(await page.locator("#mq-panel-checks [data-merge-queue-search]").count()).toBe(0);
        await page.waitForFunction(() => location.hash.includes("checks") && location.hash.includes("q=george"), undefined, { timeout: 10_000 });
        expect(page.url()).toContain("checks");
        expect(page.url()).toContain("q=george");
        const checkItems = await page.evaluate(() => [...document.querySelectorAll("#mq-panel-checks article.mq-item")].map((a: Element) => a.textContent ?? ""));
        expect(checkItems).toHaveLength(1);
        expect(checkItems[0]).toContain("BOS-3430");
        if (out) await page.locator("#mq-panel-checks").screenshot({ path: path.join(out, `merge-queue-search-checks-${p.name}.png`) });
      } finally {
        await page.close();
      }
    });
  }
});
